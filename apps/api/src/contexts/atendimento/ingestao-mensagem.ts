import { randomUUID } from 'node:crypto'
import { normalizarTelefone } from '@geracrm/shared'
import type { MensagemEntrante } from './canais/porta.js'
import { confirmarPedidoPorResposta } from '../pedido/confirmacao-pedido.js'
import { consumirCodigoOrigem } from '../aquisicao/consumo-codigo.js'
import { emSavepoint, type Sql } from '../../db/index.js'
import { notificarMensagemEntrante, notificarConfirmacaoSemPedido } from './notificacao.js'
import { agendarTurno } from './agente/fila.js'
import { cancelarRetornosDaConversa } from './agente/retorno.js'
import {
  cancelarDescarteEReativacaoDoContato, reabrirContatoDescartadoSemResposta, travarConversaEContato,
} from './agente/descarte-reativacao.js'
import { midiaHabilitada } from './midia/armazenamento.js'
import { marcarRespostaDeCampanha, registrarStatusDestinatario } from '../crm/campanha-destinatario.js'
import { atribuirCarteiraNaEntrada } from './rodizio-entrada.js'

/**
 * Ingestão de mensagem ENTRANTE — o nosso fluxo (INV-12), não o do ERP.
 *
 * ⚠️ Contato-lead + conversa + mensagem nascem na MESMA transação. Se algo
 * falhar, o rollback não deixa lead fantasma nem conversa órfã — o Inbox nunca
 * mostra uma conversa sem mensagem nem um contato que não existe.
 *
 * ⚠️ Idempotente por id externo da mensagem (INV-38): o provedor reenvia o
 * webhook, e a mesma mensagem não pode aparecer duas vezes na thread.
 */

/**
 * Mídia de ENTRADA que ainda aponta para o provedor (a copiar). `url` é uma URL
 * http(s) (não-oficial) OU o placeholder `meta:media:<id>` (oficial — a Meta
 * não dá URL no webhook; baixar é outro passo com o token).
 */
export interface MidiaExterna {
  readonly mensagemId: string
  readonly mensagemCriadoEm: Date
  readonly tipo: 'imagem' | 'audio'
  readonly url: string
  readonly mime: string | null
}

export type ResultadoIngestaoMensagem =
  | {
      ok: true; conversaId: string; contatoId: string; duplicada: boolean; leadNovo: boolean
      /** Presente só quando é mídia nova apontando para URL externa (E5-14). */
      midiaExterna?: MidiaExterna
      /** Erro ao agendar a pós-ingestão (ausência/mídia não sairão) — quem chama loga. */
      posIngestaoFalhou?: string
      /** Erro no rodízio na entrada (o lead ficou órfão) — já logado aqui, com o tenant. */
      rodizioFalhou?: string
    }
  | { ok: false; motivo: string }

/** Ordem numérica dos tiques — para não REGREDIR com webhook fora de ordem. */
const ORDEM_STATUS: Record<string, number> = { enviada: 1, entregue: 2, lida: 3 }

/**
 * Atualiza o status (os dois tiques) de uma mensagem NOSSA pelo id externo.
 *
 * ⚠️ Só avança: os webhooks de status chegam FORA DE ORDEM (lido pode vir antes
 * de entregue). Sem o `status_ordem <` a mensagem regride de lida para entregue
 * na tela. Gera evento de tempo real para o tique atualizar sozinho.
 */
export async function registrarStatusMensagem(
  tx: Sql,
  idExterno: string,
  status: 'enviada' | 'entregue' | 'lida',
  em: Date = new Date(),
): Promise<{ atualizada: boolean }> {
  const ordem = ORDEM_STATUS[status] ?? 0
  // Campanha v2 (F1): o destinatário do wamid avança junto (entregue/lida). Antes do
  // retorno abaixo — o destinatário tem a própria régua de "só avança", e o tique da
  // mensagem já estar adiante não pode impedir o funil da campanha de contar.
  await registrarStatusDestinatario(tx, idExterno, status, em)
  const [m] = await tx<{ conversa_id: string }[]>`
    UPDATE mensagem SET status = ${status}, status_ordem = ${ordem}
     WHERE tenant_id = tenant_atual() AND id_externo = ${idExterno} AND direcao = 'saliente'
       AND (status_ordem IS NULL OR status_ordem < ${ordem})
     RETURNING conversa_id
  `
  if (!m) return { atualizada: false }

  const [conv] = await tx<{ versao: string }[]>`
    UPDATE conversa SET versao = versao + 1
     WHERE tenant_id = tenant_atual() AND id = ${m.conversa_id} RETURNING versao`
  await tx`
    INSERT INTO outbox (tenant_id, tipo, agregado, agregado_id, payload)
    VALUES (tenant_atual(), 'mensagem.status', 'conversa', ${m.conversa_id},
            ${JSON.stringify({ conversaId: m.conversa_id, versao: Number(conv?.versao ?? 0) })}::text::jsonb)`
  return { atualizada: true }
}

/**
 * A Meta avisou que a mensagem NOSSA falhou depois de aceita (`failed` no webhook): a
 * mensagem da thread vira `falhou` — o inbox mostra o tique de falha e o Consumo não a
 * cobra. Só sai de `pendente`/`enviada`: entregue/lida não regridem. Idempotente.
 */
export async function registrarFalhaMensagem(tx: Sql, idExterno: string): Promise<{ atualizada: boolean }> {
  const [m] = await tx<{ conversa_id: string }[]>`
    UPDATE mensagem SET status = 'falhou'
     WHERE tenant_id = tenant_atual() AND id_externo = ${idExterno} AND direcao = 'saliente'
       AND status IN ('pendente', 'enviada')
     RETURNING conversa_id`
  if (!m) return { atualizada: false }
  const [conv] = await tx<{ versao: string }[]>`
    UPDATE conversa SET versao = versao + 1
     WHERE tenant_id = tenant_atual() AND id = ${m.conversa_id} RETURNING versao`
  await tx`
    INSERT INTO outbox (tenant_id, tipo, agregado, agregado_id, payload)
    VALUES (tenant_atual(), 'mensagem.status', 'conversa', ${m.conversa_id},
            ${JSON.stringify({ conversaId: m.conversa_id, versao: Number(conv?.versao ?? 0) })}::text::jsonb)`
  return { atualizada: true }
}

/** Monta o `conteudo` (jsonb) da mensagem entrante conforme o tipo. */
function conteudoEntrante(msg: MensagemEntrante): Record<string, unknown> {
  if (msg.tipo === 'imagem') {
    return { imagem: msg.midiaUrl ?? '', ...(msg.mime ? { mime: msg.mime } : {}), ...(msg.texto ? { legenda: msg.texto } : {}) }
  }
  if (msg.tipo === 'audio') {
    return { audio: msg.midiaUrl ?? '', ...(msg.mime ? { mime: msg.mime } : {}) }
  }
  return { texto: msg.texto ?? '' }
}

export async function ingerirMensagemEntrante(
  tx: Sql,
  canalId: string,
  msg: MensagemEntrante,
): Promise<ResultadoIngestaoMensagem> {
  const tel = normalizarTelefone(msg.deE164)
  if (!tel) return { ok: false, motivo: 'telefone inválido' }

  // 1. Dedup ANTES de tudo: reentrega não recria nada.
  const [jaExiste] = await tx<{ mensagem_id: string; conversa_id: string }[]>`
    SELECT mie.mensagem_id, m.conversa_id
      FROM mensagem_id_externo mie
      JOIN mensagem m ON m.tenant_id = mie.tenant_id
                     AND m.criado_em = mie.mensagem_criado_em AND m.id = mie.mensagem_id
     WHERE mie.tenant_id = tenant_atual() AND mie.id_externo = ${msg.idExterno}
  `
  if (jaExiste) {
    const [c] = await tx<{ contato_id: string }[]>`
      SELECT contato_id FROM conversa WHERE id = ${jaExiste.conversa_id}`
    return { ok: true, conversaId: jaExiste.conversa_id, contatoId: c?.contato_id ?? '', duplicada: true, leadNovo: false }
  }

  // 2. Resolve o contato pelo telefone (chave de bloqueio: 55+DDD+8 dígitos).
  //    ⚠️ Aqui NÃO aplicamos o limiar de documento (é WhatsApp, sem CNPJ): o
  //    telefone é a identidade. Mas só vincula se for principal — número
  //    secundário pode ser outra pessoa na mesma linha.
  const [achado] = await tx<{ contato_id: string }[]>`
    SELECT contato_id FROM contato_telefone
     WHERE tenant_id = tenant_atual() AND chave_bloqueio = ${tel.chaveBloqueio} AND principal
     LIMIT 1
  `

  let contatoId: string
  let leadNovo = false
  if (achado) {
    contatoId = achado.contato_id
  } else {
    // Lead novo: o WhatsApp trouxe alguém que o ERP não tem. Nasce como contato.
    contatoId = randomUUID()
    leadNovo = true
    await tx`
      INSERT INTO contato (tenant_id, id, nome, origem_carga, ativo)
      VALUES (tenant_atual(), ${contatoId}, ${msg.nomeRemetente ?? msg.deE164}, 'whatsapp', true)
    `
    await tx`
      INSERT INTO contato_telefone (tenant_id, contato_id, seq, e164, chave_bloqueio, principal, whatsapp, fonte)
      VALUES (tenant_atual(), ${contatoId}, 1, ${tel.e164}, ${tel.chaveBloqueio}, true, true, 'whatsapp')
      ON CONFLICT DO NOTHING
    `
  }

  // 3. Conversa (canal, contato) — uma só (chave natural). Cria se não houver.
  const [convExistente] = await tx<{ id: string }[]>`
    SELECT id FROM conversa WHERE tenant_id = tenant_atual() AND canal_id = ${canalId} AND contato_id = ${contatoId}
  `
  let conversaId: string
  if (convExistente) {
    conversaId = convExistente.id
  } else {
    conversaId = randomUUID()
    await tx`
      INSERT INTO conversa (tenant_id, id, canal_id, contato_id, ultima_mensagem_em, ultima_entrante_em, ultima_direcao, versao)
      VALUES (tenant_atual(), ${conversaId}, ${canalId}, ${contatoId}, ${msg.recebidaEm}, ${msg.recebidaEm}, 'entrante', 1)
    `
  }

  // 4. A mensagem + a guardiã do dedup, no mesmo commit.
  const mensagemId = randomUUID()
  await tx`
    INSERT INTO mensagem (tenant_id, id, conversa_id, id_externo, direcao, tipo, conteudo, criado_em)
    VALUES (tenant_atual(), ${mensagemId}, ${conversaId}, ${msg.idExterno}, 'entrante', ${msg.tipo},
            ${JSON.stringify(conteudoEntrante(msg))}::text::jsonb, ${msg.recebidaEm})
  `
  await tx`
    INSERT INTO mensagem_id_externo (tenant_id, id_externo, mensagem_id, mensagem_criado_em)
    VALUES (tenant_atual(), ${msg.idExterno}, ${mensagemId}, ${msg.recebidaEm})
  `

  // 5. Atualiza a conversa: é o que ordena o Inbox e vira o estado da janela.
  const [conv] = await tx<{ versao: string }[]>`
    UPDATE conversa SET
      ultima_mensagem_em = ${msg.recebidaEm},
      ultima_entrante_em = ${msg.recebidaEm},
      ultima_direcao = 'entrante',
      versao = versao + 1
     WHERE tenant_id = tenant_atual() AND id = ${conversaId}
     RETURNING versao
  `
  const versao = Number(conv?.versao ?? 0)

  // 6. ⚠️ Evento no OUTBOX, no MESMO commit do dado (INV-40). Se a transação
  //    reverter, o evento some junto — nunca avisamos de mensagem que não existe.
  //    A TRIGGER do outbox (0026) dispara o NOTIFY no commit; payload só com ids.
  await tx`
    INSERT INTO outbox (tenant_id, tipo, agregado, agregado_id, payload)
    VALUES (tenant_atual(), 'mensagem.recebida', 'conversa', ${conversaId},
            ${JSON.stringify({ conversaId, canalId, versao })}::text::jsonb)
  `

  // 6.5 ⚠️ Cliente respondeu SIM ao resumo? Confirma o pedido pendente da conversa
  //     (vinculado ao cliente), no MESMO commit. Conservador: só resposta curta e
  //     claramente afirmativa. Falha aqui não derruba a ingestão da mensagem.
  //
  //     ⚠️ E os dois passos acessórios abaixo correm em SAVEPOINT, não só em
  //     try/catch: no Postgres um comando que falha aborta a transação INTEIRA,
  //     então o `catch` engoliria o erro e o COMMIT falharia depois — perdendo a
  //     MENSAGEM DO CLIENTE por causa de um passo secundário. Com o savepoint, o
  //     rollback é só do trecho.
  if (msg.texto) {
    const texto = msg.texto
    try {
      const r = await emSavepoint(tx, (sp) => confirmarPedidoPorResposta(sp, conversaId, texto, msg.recebidaEm))
      // ⚠️ Cliente dizendo SIM sem nada para confirmar precisa de OLHO HUMANO.
      //    Em 27/08 ele mandou "EU QUERO", "CONFIRME", "SIM SIM SIM", "FINALIZE"
      //    e o produto ficou mudo — e cada repetição confirmava um pedido antigo
      //    da pilha. Não respondemos ao cliente de propósito: pode ser que ele
      //    queira MESMO um segundo pedido, e um robô dizendo "já confirmado"
      //    encerraria a venda. Quem fala aqui é gente.
      //    `proposta_desatualizada` (ADR-027) é o mesmo caso: o "sim" chegou
      //    para um resumo que já não descreve o pedido.
      if (r.tipo === 'sem_pendente' || r.tipo === 'fora_da_janela' || r.tipo === 'proposta_desatualizada') {
        await emSavepoint(tx, (sp) => notificarConfirmacaoSemPedido(sp, conversaId))
      }
    } catch { /* não bloqueia a mensagem */ }

    // 6.6 ⚠️ Veio da landing page? A primeira mensagem carrega o código de origem
    //     (AQ-45) e é ele que liga esta conversa ao anúncio que a pagou. Mesmo
    //     commit da mensagem: origem sem conversa seria lead fantasma no relatório.
    try {
      await emSavepoint(tx, (sp) => consumirCodigoOrigem(sp, contatoId, texto))
    } catch { /* atribuição é acessório; a mensagem não pode se perder por ela */ }
  }

  // 6.65 RODÍZIO NA ENTRADA (RN-04, G4): o lead que acabou de nascer, sem dono,
  //      ganha carteira pelo rodízio da filial roteada — só com a chave do número
  //      ligada. Depois da origem (6.6), que pode decidir a filial. O vendedor
  //      escolhido recebe UM aviso ("novo cliente na sua carteira") e a fila não
  //      é acordada de novo no passo 7. Savepoint: a mensagem nunca se perde por ele.
  let avisadoPeloRodizio = false
  let rodizioFalhou: string | undefined
  if (leadNovo) {
    try {
      const r = await emSavepoint(tx, (sp) => atribuirCarteiraNaEntrada(sp, { contatoId, conversaId, canalId }))
      avisadoPeloRodizio = r.tipo === 'atribuido'
    } catch (erro) {
      // Rodízio é acessório: o contato fica órfão (e a fila é avisada no passo 7), mas não em silêncio.
      rodizioFalhou = erro instanceof Error ? erro.message : String(erro)
      const [t] = await tx<{ tenant: string | null }[]>`SELECT tenant_atual()::text AS tenant`
      console.warn(JSON.stringify({
        nivel: 'warn', contexto: 'roteamento', evento: 'rodizio_entrada_falhou',
        tenantId: t?.tenant ?? null, canalId, conversaId, erro: rodizioFalhou.slice(0, 200),
      }))
    }
  }

  // 6.7 ⚠️ AGENDA o turno do agente no MESMO commit (ADR-024, INV-40): se a
  //     mensagem reverter, a tarefa some junto. Mensagem nova numa tarefa ainda
  //     pendente REAGENDA (debounce) em vez de criar outra. Só quando o agente
  //     deste canal não está desligado — a leitura é um SELECT por chave.
  try {
    await emSavepoint(tx, async (sp) => {
      const [cfg] = await sp<{ modo: string }[]>`
        SELECT modo FROM agente_config WHERE tenant_id = tenant_atual() AND canal_id = ${canalId}`
      if (cfg && cfg.modo !== 'desligado') {
        await agendarTurno(sp, { conversaId, canalId, mensagemId, agora: msg.recebidaEm })
      }
    })
  } catch { /* agendar é acessório; a mensagem não pode se perder por ele */ }

  // 6.8 O cliente escreveu: os retornos agendados (R5) perdem o motivo — quem
  //     responde agora é o turno do agente, não a cutucada programada. E o
  //     descarte/reativação (G5) do CONTATO, em qualquer número dele.
  //     ⚠️ Trava conversa (já travada pelo UPDATE do passo 5) e contato ANTES — as
  //     mesmas linhas, na mesma ordem, que o worker do descarte trava: ou ele já
  //     descartou (e o 6.9 reabre), ou espera este commit e vê a resposta.
  try {
    await emSavepoint(tx, async (sp) => {
      await travarConversaEContato(sp, conversaId)
      // O pós-venda (G3) NÃO é cancelado: é adiado até a conversa assentar (ver a função).
      await cancelarRetornosDaConversa(sp, conversaId, undefined, msg.recebidaEm)
      await cancelarDescarteEReativacaoDoContato(sp, conversaId)
    })
  } catch { /* cancelar retorno é acessório; a mensagem não pode se perder por ele */ }

  // 6.9 Quem o robô deu por perdido (`sem_resposta`) e voltou a escrever está vivo: o
  //     contato volta a "novo" (G5). O descarte manual nunca é reaberto aqui, nem
  //     quem escreveu para PARAR (ou já está na lista de bloqueio).
  try {
    await emSavepoint(tx, (sp) => reabrirContatoDescartadoSemResposta(sp, conversaId, msg.recebidaEm, msg.texto ?? null))
  } catch { /* reabrir é acessório; a mensagem não pode se perder por ele */ }

  // 6.10 Resposta a uma campanha (F1, #78): o cliente escreveu neste número em até 7
  //      dias do envio → o destinatário vira `respondeu`. Acessório: a mensagem não
  //      pode se perder por ele.
  try {
    await emSavepoint(tx, (sp) => marcarRespostaDeCampanha(sp, { contatoId, canalId, recebidaEm: msg.recebidaEm }))
  } catch { /* atribuição é acessória */ }

  // 7. Notifica o atendente que assumiu esta conversa (PLT-07), no mesmo commit.
  //    Só entrante NOVA chega aqui — a duplicada já retornou lá em cima.
  //    O lead que o rodízio (6.65) acabou de dar a alguém já avisou o dono.
  if (!avisadoPeloRodizio) await notificarMensagemEntrante(tx, { conversaId })

  // 8. Mídia externa a copiar (E5-14): imagem/áudio que ainda aponta para a URL
  //    do provedor ou para uma referência de adaptador (Meta, WAHA). A cópia é rede — vai para o worker, nunca no request.
  const midiaExterna: MidiaExterna | undefined =
    (msg.tipo === 'imagem' || msg.tipo === 'audio') && msg.midiaUrl && /^(https?:\/\/|meta:media:|waha:media:)/i.test(msg.midiaUrl)
      ? { mensagemId, mensagemCriadoEm: msg.recebidaEm, tipo: msg.tipo, url: msg.midiaUrl, mime: msg.mime ?? null }
      : undefined

  // 9. ⚠️ PÓS-INGESTÃO AGENDADA NO MESMO COMMIT (raia P11). Resposta automática
  //    (ausência) e mídia fazem REDE; no request do webhook, um provedor lento
  //    segurava o 2xx — e com a entrega sequencial da Meta, a fila de TODOS os
  //    clientes. Aqui só agendamos; `workers/pos-ingestao.ts` executa com retry.
  //    Se a mensagem reverter, as tarefas somem junto. A chave (mensagem, tipo)
  //    é única: reprocessar não manda duas ausências.
  //    ⚠️ Falhar aqui não perde a mensagem (savepoint), mas a ausência e a mídia
  //    dela não sairão: o resultado diz isso e o webhook registra um warn com a
  //    conversa — senão o silêncio seria indistinguível de "não era o caso".
  let posIngestaoFalhou: string | undefined
  try {
    await emSavepoint(tx, (sp) => agendarPosIngestao(sp, { conversaId, canalId, mensagemId, mensagemCriadoEm: msg.recebidaEm, midiaExterna }))
  } catch (erro) { posIngestaoFalhou = erro instanceof Error ? erro.message : String(erro) }

  return {
    ok: true, conversaId, contatoId, duplicada: false, leadNovo,
    ...(midiaExterna ? { midiaExterna } : {}),
    ...(posIngestaoFalhou ? { posIngestaoFalhou } : {}),
    ...(rodizioFalhou ? { rodizioFalhou } : {}),
  }
}

/**
 * Agenda os passos pós-ingestão de uma mensagem NOVA (dentro da transação da
 * ingestão, tenant setado): sempre a resposta automática; a mídia só quando há
 * bucket configurado (sem bucket, ela fica na URL/placeholder — degrada como antes).
 */
export async function agendarPosIngestao(
  tx: Sql,
  p: { conversaId: string; canalId: string; mensagemId: string; mensagemCriadoEm: Date; midiaExterna?: MidiaExterna | undefined },
): Promise<void> {
  await tx`
    INSERT INTO tarefa_pos_ingestao (tenant_id, id, tipo, conversa_id, canal_id, mensagem_id, mensagem_criado_em)
    VALUES (tenant_atual(), ${randomUUID()}, 'automatica', ${p.conversaId}, ${p.canalId}, ${p.mensagemId}, ${p.mensagemCriadoEm})
    ON CONFLICT (tenant_id, mensagem_id, tipo) DO NOTHING`
  if (p.midiaExterna && midiaHabilitada()) {
    const m = p.midiaExterna
    await tx`
      INSERT INTO tarefa_pos_ingestao (tenant_id, id, tipo, conversa_id, canal_id, mensagem_id, mensagem_criado_em, dados)
      VALUES (tenant_atual(), ${randomUUID()}, 'midia', ${p.conversaId}, ${p.canalId}, ${p.mensagemId}, ${p.mensagemCriadoEm},
              ${JSON.stringify({ tipo: m.tipo, url: m.url, mime: m.mime })}::text::jsonb)
      ON CONFLICT (tenant_id, mensagem_id, tipo) DO NOTHING`
  }
}

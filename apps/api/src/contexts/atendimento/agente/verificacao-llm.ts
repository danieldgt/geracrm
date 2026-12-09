import { randomUUID } from 'node:crypto'
import { comTenantServico, type Sql } from '../../../db/index.js'
import { conduzirTurnoVendedor, type DepsTurno, type ResultadoTurnoVendedor } from './vendedor.js'
import { adquirirTravaSimulacao, ligacoesDoSandbox, liberarTravaSimulacao } from './playbook/simulacao.js'
import type { PortaLlmFerramentas } from './porta-llm.js'

/**
 * VERIFICAÇÃO AUTOMÁTICA DA IA — o turno de teste que diz se o alerta
 * `agente_llm_indisponivel` ainda vale (quem agenda é `workers/verificacao-llm.ts`).
 *
 * Por que existe: o alerta só fechava num turno REAL bem-sucedido. Número com pouco
 * tráfego ficava com o aviso de um problema já resolvido — ou, pior, sem saber se
 * estava resolvido (caso de 08/12: prazo de 20 s cortando um modelo gratuito).
 *
 * O teste é o turno de VERDADE em modo simulação (o mesmo do playground): mesma
 * configuração do número, mesmo modelo, reserva, prazo, prompt e ferramentas de
 * leitura do catálogo. ⚠️ Nada é enviado nem gravado fora da decisão (modo
 * 'simulacao'), que fica no painel como trilha da verificação.
 *
 * ⚠️ Conversa PRÓPRIA (`verificacao:<canal>`), separada do "Cliente de simulação"
 *    do playground — zerar o contexto a cada verificação não pode apagar o teste de
 *    alguém. O contato tem `origem_carga = 'simulacao'`: fora da caixa de entrada,
 *    dos relatórios e das campanhas, como o do playground.
 * ⚠️ Pega a MESMA trava do playground (uma simulação por tenant): com alguém
 *    testando, esta verificação fica para a próxima rodada.
 */

/** Pergunta de produto: faz o modelo consultar o catálogo — é o caminho que estoura prazo. */
export const MENSAGEM_DE_VERIFICACAO = 'Bom dia! Vocês têm produtos a pronta entrega? Queria saber os preços.'
export const NOME_CONTATO_VERIFICACAO = 'Verificação automática da IA'

export type ResultadoVerificacao =
  | { readonly tipo: 'ok' }
  | { readonly tipo: 'falhou'; readonly detalhe: string; readonly prazoEstourado: boolean }
  /** O turno não chegou ao modelo (trava ocupada, número sem configuração, resposta fixa): não prova nada. */
  | { readonly tipo: 'inconclusivo'; readonly motivo: string }

/**
 * O que o turno de teste prova, PURO. "ok" é a mesma régua de quem fecha o alerta
 * no turno real: o modelo foi chamado E o turno não terminou em falha (a falha de
 * formato também é 'falha'). Sem rastro, o modelo nem foi chamado: inconclusivo.
 */
export function classificarVerificacao(t: Pick<ResultadoTurnoVendedor, 'desfecho' | 'rastro' | 'detalhe' | 'motivo'>): ResultadoVerificacao {
  if (t.desfecho === 'falha') {
    return { tipo: 'falhou', detalhe: t.detalhe ?? String(t.motivo ?? 'falha'), prazoEstourado: t.rastro?.parouPor === 'prazo' }
  }
  if (t.rastro) return { tipo: 'ok' }
  return { tipo: 'inconclusivo', motivo: String(t.motivo ?? t.desfecho) }
}

export interface DepsVerificacao {
  readonly ligacoes: DepsTurno['ligacoes']
  /** Modelo falso (testes). Produção: o do número, como no turno real. */
  readonly llm?: PortaLlmFerramentas | undefined
}

/** Roda o turno de teste no número e diz o que ele provou. Nunca lança por falha do modelo. */
export async function verificarNumero(tenantId: string, canalId: string, deps: DepsVerificacao, agora: Date = new Date()): Promise<ResultadoVerificacao> {
  const trava = await adquirirTravaSimulacao(tenantId)
  if (!trava) return { tipo: 'inconclusivo', motivo: 'simulacao_em_andamento' }
  try {
    const preparo = await comTenantServico(tenantId, (tx) => prepararConversa(tx, canalId, agora))
    if (!preparo) return { tipo: 'inconclusivo', motivo: 'canal_inexistente' }
    const t = await conduzirTurnoVendedor(
      { tenant_id: tenantId, id: randomUUID(), conversa_id: preparo.conversaId, canal_id: canalId, mensagens_ids: [preparo.mensagemId], tentativas: 1, executar_em: agora },
      { ligacoes: ligacoesDoSandbox(deps.ligacoes, canalId, null), simulacao: true, agora, ...(deps.llm ? { llm: deps.llm } : {}) },
    )
    return classificarVerificacao(t)
  } finally {
    await liberarTravaSimulacao(tenantId, trava).catch(() => undefined)
  }
}

/**
 * A conversa da verificação, com o contexto ZERADO e a pergunta de teste. Cada
 * verificação começa do zero: histórico acumulado bateria no teto de idas e vindas
 * e mediria outra coisa. As decisões ficam (são a trilha).
 */
async function prepararConversa(tx: Sql, canalId: string, agora: Date): Promise<{ conversaId: string; mensagemId: string } | null> {
  const [canal] = await tx<{ id: string }[]>`SELECT id FROM canal_conectado WHERE tenant_id = tenant_atual() AND id = ${canalId}`
  if (!canal) return null
  const chave = `verificacao:${canalId}`
  const [existente] = await tx<{ contato_id: string }[]>`
    SELECT ie.contato_id FROM contato_identidade_externa ie
     WHERE ie.tenant_id = tenant_atual() AND ie.sistema = 'simulacao' AND ie.id_externo = ${chave}`
  let contatoId = existente?.contato_id
  if (!contatoId) {
    contatoId = randomUUID()
    await tx`INSERT INTO contato (tenant_id, id, nome, origem_carga, ativo, recebe_campanhas, recebe_automacoes)
             VALUES (tenant_atual(), ${contatoId}, ${NOME_CONTATO_VERIFICACAO}, 'simulacao', true, false, false)`
    await tx`INSERT INTO contato_identidade_externa (tenant_id, contato_id, sistema, id_externo)
             VALUES (tenant_atual(), ${contatoId}, 'simulacao', ${chave})`
  }
  const [c] = await tx<{ id: string }[]>`
    SELECT id FROM conversa WHERE tenant_id = tenant_atual() AND canal_id = ${canalId} AND contato_id = ${contatoId}`
  const conversaId = c?.id ?? randomUUID()
  if (!c) {
    await tx`INSERT INTO conversa (tenant_id, id, canal_id, contato_id, versao, ultima_entrante_em)
             VALUES (tenant_atual(), ${conversaId}, ${canalId}, ${contatoId}, 1, ${agora})`
  }
  await tx`DELETE FROM agente_sessao WHERE tenant_id = tenant_atual() AND conversa_id = ${conversaId}`
  await tx`DELETE FROM pedido WHERE tenant_id = tenant_atual() AND conversa_id = ${conversaId}`
  await tx`DELETE FROM mensagem WHERE tenant_id = tenant_atual() AND conversa_id = ${conversaId}`
  const mensagemId = randomUUID()
  await tx`
    INSERT INTO mensagem (tenant_id, id, conversa_id, direcao, tipo, conteudo, criado_em)
    VALUES (tenant_atual(), ${mensagemId}, ${conversaId}, 'entrante', 'texto',
            ${JSON.stringify({ texto: MENSAGEM_DE_VERIFICACAO, simulacao: true, verificacao: true })}::text::jsonb, ${agora})`
  await tx`UPDATE conversa SET ultima_entrante_em = ${agora}, ultima_mensagem_em = ${agora}, ultima_direcao = 'entrante'
            WHERE tenant_id = tenant_atual() AND id = ${conversaId}`
  return { conversaId, mensagemId }
}

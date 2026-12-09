import postgres from 'postgres'
import { criarApp } from './app.js'
import { encerrarBanco } from './db/index.js'
import { APLICACAO_WORKERS } from './db/servidor-no-banco.js'
import { iniciarBarramento } from './contexts/atendimento/eventos/barramento.js'
import { despacharTodos, type FetchFn } from './contexts/integracao/webhook-saida.js'
import { varrerAgendado, encerrarDonoAutomacao } from './contexts/crm/automacao-motor.js'
import {
  varrerSincronizacaoMidia, varrerConversoes,
  INTERVALO_SINCRONIZACAO_MS, INTERVALO_CONVERSOES_MS,
} from './contexts/aquisicao/worker.js'
import { vigiarTodos } from './contexts/aquisicao/vigia.js'
import { varrerResumoDiario, HORA_RESUMO_LOCAL } from './contexts/aquisicao/entrega-resumo.js'
import { despacharPush, configVapid, envioReal } from './contexts/plataforma/push.js'
import { despacharEmails, emailPorLog } from './contexts/plataforma/email-notificacao.js'
import { enviarLembretesAgenda, INTERVALO_LEMBRETE_AGENDA_MS } from './contexts/crm/agenda-lembrete.js'
import { processarAvisosDeReuniao, INTERVALO_AVISOS_REUNIAO_MS } from './workers/reuniao-avisos.js'
import { processarVerificacaoLlm, INTERVALO_VERIFICACAO_LLM_MS } from './workers/verificacao-llm.js'
import { despacharCampanhas } from './contexts/crm/despachante-campanha.js'
import { vigiarConexaoCanais } from './contexts/atendimento/vigia-canal.js'
import { processarTarefasDoAgente, INTERVALO_WORKER_MS } from './workers/agente.js'
import { processarTranscricoes, INTERVALO_TRANSCRICAO_MS } from './workers/transcricao.js'
import { transcricaoDoAmbiente } from './contexts/atendimento/midia/transcricao/fabrica.js'
import { processarRetornos, INTERVALO_RETORNOS_MS } from './contexts/atendimento/agente/retorno.js'
import { passadaDeEmbedding } from './contexts/atendimento/agente/conhecimento/embutir-pendentes.js'
import { embeddingDoAmbiente, faltaParaEmbedding } from './contexts/catalogo/porta-embedding.js'
import { ligacoesPadrao } from './contexts/atendimento/agente/ferramentas/ligacoes.js'
import { batimento } from './contexts/plataforma/batimento.js'
import { processarQualidade, INTERVALO_QUALIDADE_MS } from './workers/qualidade.js'
import { processarSla, INTERVALO_SLA_MS } from './workers/sla.js'
import { processarPosIngestao, INTERVALO_POS_INGESTAO_MS } from './workers/pos-ingestao.js'
import { processarImportacoes, INTERVALO_IMPORTACAO_MS } from './workers/importacao.js'
import {
  processarParticoes, ALERTA_PARTICOES, ATRASO_PRIMEIRA_PASSADA_PARTICOES_MS, INTERVALO_PARTICOES_MS,
} from './workers/particoes.js'
import { atualizarConsumoDiario, ATRASO_PRIMEIRA_PASSADA_CONSUMO_MS, INTERVALO_CONSUMO_MS } from './workers/consumo.js'
import { codigoDoErro, processarLgpd, INTERVALO_LGPD_MS, ATRASO_PRIMEIRA_PASSADA_LGPD_MS } from './workers/lgpd.js'
import { processarMidiaLgpd, INTERVALO_LGPD_MIDIA_MS, ATRASO_PRIMEIRA_PASSADA_LGPD_MIDIA_MS } from './workers/lgpd-midia.js'

const porta = Number(process.env.PORT ?? 3000)

const app = await criarApp()

// ⚠️ Uma ÚNICA conexão LISTEN por instância (ADR-007). Fica fora do criarApp()
//    para os testes (app.inject) não abrirem um LISTEN nem competir por conexão.
await iniciarBarramento()

// Despachante de webhooks de saída (INT-07). Roda como DONO (worker) e é guardado
// por advisory lock, então várias instâncias não entregam em dobro. Intervalo
// fora do criarApp() para os testes não dispararem entrega de rede.
let despachoWebhook: ReturnType<typeof setInterval> | undefined
let donoWebhook: ReturnType<typeof postgres> | undefined
if (process.env.DATABASE_ADMIN_URL) {
  // ⚠️ max:1 de propósito: o despacho é serial e o advisory lock precisa de
  //    lock+unlock na MESMA conexão. Uma pool maior vazaria o lock entre
  //    conexões e somaria conexões ociosas ao pool principal + ao LISTEN.
  donoWebhook = postgres(process.env.DATABASE_ADMIN_URL, { max: 1, onnotice: () => {}, connection: { application_name: APLICACAO_WORKERS } })
  const entregar: FetchFn = (url, init) =>
    fetch(url, init as RequestInit).then((r) => ({ ok: r.ok, status: r.status }))
  // ⚠️ Guarda anti-sobreposição: se uma passada demora (fetch lento), a próxima
  //    tick NÃO empilha — senão conexões e trabalho se acumulam sem teto.
  let despachando = false
  despachoWebhook = setInterval(() => {
    if (despachando) return
    despachando = true
    void despacharTodos(donoWebhook as never, entregar, new Date())
      .catch((e) => app.log.warn({ erro: e }, 'despacho de webhooks de saída falhou'))
      .finally(() => { despachando = false; batimento('webhookSaida') })
  }, 20_000)
}

// Motor de automações (varredura AGENDADA, ações internas — docs/automacoes.md).
// Roda como DONO, guardado por advisory lock (várias instâncias não varrem em
// dobro). Ciclo folgado: automação de recompra é por tempo, não precisa ser fina.
let varreduraAutomacao: ReturnType<typeof setInterval> | undefined
if (process.env.DATABASE_ADMIN_URL) {
  let varrendo = false
  varreduraAutomacao = setInterval(() => {
    if (varrendo) return
    varrendo = true
    void varrerAgendado(new Date())
      .catch((e) => app.log.warn({ erro: e }, 'varredura de automações falhou'))
      .finally(() => { varrendo = false; batimento('automacao') })
  }, 300_000) // 5 min
}

// ─────────────────────────────────────────────────────────────────────────────
// Camada de aquisição (agencia-mkt) — DUAS varreduras, e a cota decide a cadência
// ─────────────────────────────────────────────────────────────────────────────
// ⚠️ A cota do developer token do Google é COMPARTILHADA entre todos os clientes.
//    Sincronizar de meia em meia hora não traria nada — métrica do Google fecha
//    por DIA — e custaria uma ordem de grandeza em contas atendidas (~15 contas
//    em vez de ~180). Por isso a sincronização é folgada (6h) e as conversões,
//    que não tocam essa cota, correm a cada 15 min.
// ⚠️ Sem as variáveis do Google configuradas, nada quebra: a fábrica devolve
//    adaptador com capacidades em `false` e a passada não faz nada de rede.
let donoAquisicao: ReturnType<typeof postgres> | undefined
const intervalosAquisicao: ReturnType<typeof setInterval>[] = []
if (process.env.DATABASE_ADMIN_URL) {
  let sincronizacaoMidia: ReturnType<typeof setInterval>
  let conversoesMidia: ReturnType<typeof setInterval>
  // max:1 pelo mesmo motivo do despachante de webhooks: advisory lock exige
  // lock+unlock na MESMA conexão.
  donoAquisicao = postgres(process.env.DATABASE_ADMIN_URL, { max: 1, onnotice: () => {}, connection: { application_name: APLICACAO_WORKERS } })

  let sincronizando = false
  sincronizacaoMidia = setInterval(() => {
    if (sincronizando) return
    sincronizando = true
    void varrerSincronizacaoMidia(donoAquisicao as never, { agora: new Date() })
      .then((r) => {
        if (r.contas > 0 || r.ignoradasPorSeremGerenciador > 0) {
          // ⚠️ `chamadas` é o número que diz quantas contas cabem na cota.
          app.log.info({ ...r, porConta: undefined }, 'sincronização de mídia')
        }
      })
      .catch((e) => app.log.warn({ erro: e }, 'sincronização de mídia falhou'))
      .finally(() => { sincronizando = false; batimento('sincronizacaoMidia') })
  }, INTERVALO_SINCRONIZACAO_MS)

  let convertendo = false
  conversoesMidia = setInterval(() => {
    if (convertendo) return
    convertendo = true
    void varrerConversoes(donoAquisicao as never, { agora: new Date() })
      .then((r) => {
        if (r.criadas > 0 || r.despacho.enviadas > 0 || r.despacho.falhadas > 0) {
          app.log.info(r, 'conversões de mídia')
        }
      })
      .catch((e) => app.log.warn({ erro: e }, 'varredura de conversões falhou'))
      .finally(() => { convertendo = false; batimento('conversoesMidia') })
  }, INTERVALO_CONVERSOES_MS)
  intervalosAquisicao.push(sincronizacaoMidia, conversoesMidia)


  // Vigia de anomalia da mídia (AQ-07). ⚠️ De hora em hora, não a cada 6h como a
  // sincronização: o que ele vigia é gasto disparado e lead que parou de chegar —
  // e nesses dois, cada hora de atraso é dinheiro. Não gasta cota do Google: lê
  // só o que já está no nosso banco.
  let vigiaMidia: ReturnType<typeof setInterval> | undefined
  let vigiando = false
  vigiaMidia = setInterval(() => {
    if (vigiando) return
    vigiando = true
    void vigiarTodos(donoAquisicao as never, new Date())
      .then((r) => {
        if (r.abertos > 0 || r.resolvidos > 0) app.log.info(r, 'vigia de mídia')
      })
      .catch((e) => app.log.warn({ erro: e }, 'vigia de mídia falhou'))
      .finally(() => { vigiando = false; batimento('vigiaMidia') })
  }, 60 * 60 * 1000)
  intervalosAquisicao.push(vigiaMidia)

  // ⚠️ VIGIA DE CONEXÃO DO CANAL — nasceu de um incidente real (24/ago): o número
  //    não-oficial caiu e o produto NÃO AVISOU. O painel seguia "conectado",
  //    porque o estado só era atualizado quando alguém tentava enviar.
  //    5 min: número fora do ar é o produto parado, e cada minuto é conversa
  //    perdida. Custa uma chamada HTTP por canal não-oficial.
  let vigiaCanal: ReturnType<typeof setInterval>
  let vigiandoCanal = false
  vigiaCanal = setInterval(() => {
    if (vigiandoCanal) return
    vigiandoCanal = true
    void vigiarConexaoCanais(donoAquisicao as never, new Date())
      .then((r) => {
        if (r.caiu > 0 || r.voltou > 0) app.log.warn(r, 'conexão de canal mudou')
      })
      .catch((e) => app.log.warn({ erro: e }, 'vigia de conexão de canal falhou'))
      .finally(() => { vigiandoCanal = false; batimento('vigiaCanal') })
  }, 5 * 60 * 1000)
  intervalosAquisicao.push(vigiaCanal)

  // Resumo diário da mídia (AQ-08). ⚠️ 15 min NÃO é a frequência do resumo — é a
  // frequência com que se PERGUNTA se já passou das HORA_RESUMO_LOCAL h no fuso
  // de cada tenant. A entrega é uma por tenant por dia, travada pela chave
  // (tenant_id, dia) do `0061`; a passada frequente é o que faz o resumo sair
  // perto da hora certa mesmo com o processo tendo reiniciado às 19h59.
  let resumoMidia: ReturnType<typeof setInterval>
  let resumindo = false
  resumoMidia = setInterval(() => {
    if (resumindo) return
    resumindo = true
    void varrerResumoDiario(donoAquisicao as never, new Date())
      .then((r) => {
        if (r.entregues > 0) app.log.info({ ...r, hora: HORA_RESUMO_LOCAL }, 'resumo diário de mídia entregue')
      })
      .catch((e) => app.log.warn({ erro: e }, 'resumo diário de mídia falhou'))
      .finally(() => { resumindo = false; batimento('resumoMidia') })
  }, 15 * 60 * 1000)
  intervalosAquisicao.push(resumoMidia)

  // ⚠️ DESPACHANTE DE CAMPANHA. Sem ele, "disparar" só enfileirava: a tela dizia
  //    "disparando", os destinatários apareciam no painel e NENHUMA mensagem
  //    saía. 30s é ritmo de disparo, não de conversa — e o teto de aquecimento
  //    (0037) é quem realmente limita o volume do dia.
  let despachandoCampanha = false
  const campanhaIntervalo = setInterval(() => {
    if (despachandoCampanha) return
    despachandoCampanha = true
    void despacharCampanhas(donoAquisicao as never, new Date())
      .then((r) => {
        if (r.enviados > 0 || r.falhas > 0 || r.campanhasConcluidas > 0
            || r.v2.enviados > 0 || r.v2.falhas > 0 || r.v2.pausadas > 0 || r.v2.concluidas > 0 || r.v2.interrompidos > 0 || r.tenantsComErro > 0) {
          app.log.info(r, 'despacho de campanha')
        }
      })
      .catch((e) => app.log.warn({ erro: e }, 'despacho de campanha falhou'))
      .finally(() => { despachandoCampanha = false; batimento('campanha') })
  }, 30_000)
  intervalosAquisicao.push(campanhaIntervalo)

  // ⚠️ WORKER DO AGENTE VENDEDOR (ADR-024). O webhook só agenda; é AQUI que o
  //    turno roda — serial por conversa, com debounce. 1 s de varredura num
  //    índice parcial é barato; o que custa é a chamada de IA, e ela nunca
  //    mais segura o 200 do webhook.
  let processandoAgente = false
  const agenteIntervalo = setInterval(() => {
    if (processandoAgente) return
    processandoAgente = true
    void processarTarefasDoAgente(donoAquisicao as never, { ligacoes: ligacoesPadrao }, new Date())
      .then((r) => {
        if (r.processadas > 0 || r.recuperadas > 0) app.log.info(r, 'turnos do agente')
      })
      .catch((e) => app.log.warn({ erro: e }, 'worker do agente falhou'))
      .finally(() => { processandoAgente = false; batimento('workerAgente') })
  }, INTERVALO_WORKER_MS)
  intervalosAquisicao.push(agenteIntervalo)

  // ⚠️ TRANSCRIÇÃO DE ÁUDIO (IA-03, R5): em worker, nunca na requisição. Só
  //    liga com provedor configurado (GROQ_API_KEY); sem ele, avisa UMA vez e o
  //    áudio continua tocável sem texto — degrada, não quebra.
  const transcricao = transcricaoDoAmbiente()
  if (transcricao.capacidades.transcreve) {
    let transcrevendo = false
    const transcricaoIntervalo = setInterval(() => {
      if (transcrevendo) return
      transcrevendo = true
      void processarTranscricoes(donoAquisicao as never, { porta: transcricao }, new Date())
        .then((r) => {
          if (r.candidatas > 0) app.log.info(r, 'transcrição de áudio')
        })
        .catch((e) => app.log.warn({ erro: e }, 'worker de transcrição falhou'))
        .finally(() => { transcrevendo = false; batimento('transcricao') })
    }, INTERVALO_TRANSCRICAO_MS)
    intervalosAquisicao.push(transcricaoIntervalo)
  } else {
    app.log.info('transcrição de áudio desligada (sem GROQ_API_KEY)')
  }

  // RETORNO DO AGENTE (follow-up, R5): proposta sem resposta e carrinho
  // abandonado — 1h/24h/72h pelo gateway único, só em modo autônomo.
  let retornando = false
  const retornoIntervalo = setInterval(() => {
    if (retornando) return
    retornando = true
    void processarRetornos(donoAquisicao as never, {}, new Date())
      .then((r) => {
        if (r.vencidos > 0) app.log.info(r, 'retornos do agente')
      })
      .catch((e) => app.log.warn({ erro: e }, 'worker de retorno falhou'))
      .finally(() => { retornando = false; batimento('retornos') })
  }, INTERVALO_RETORNOS_MS)
  intervalosAquisicao.push(retornoIntervalo)

  // ⚠️ WORKERS DAS RAIAS do plano-port-playbook-am, agendados pela P0 e vazios
  //    até a raia dona preencher: pós-ingestão do webhook (P11), qualidade em
  //    produção (P12) e SLA do handoff (P18). Mesmo molde dos de cima: guarda
  //    anti-sobreposição, log só quando há trabalho, batimento a cada passada.
  for (const [nome, intervalo, passada] of [
    ['posIngestao', INTERVALO_POS_INGESTAO_MS, () => processarPosIngestao(donoAquisicao as never, {}, new Date())],
    ['qualidade', INTERVALO_QUALIDADE_MS, () => processarQualidade(donoAquisicao as never, {}, new Date())],
    ['sla', INTERVALO_SLA_MS, () => processarSla(donoAquisicao as never, {}, new Date())],
    ['importacao', INTERVALO_IMPORTACAO_MS, () => processarImportacoes(donoAquisicao as never, {}, new Date())],
    ['agendaLembrete', INTERVALO_LEMBRETE_AGENDA_MS, async () => {
      const r = await enviarLembretesAgenda(donoAquisicao as never, new Date())
      return { processadas: r.avisados, ...r }
    }],
    // C3: lembretes H-24/H-2 e no-show ao CLIENTE das reuniões marcadas pela conversa.
    ['reuniaoAvisos', INTERVALO_AVISOS_REUNIAO_MS, async () => {
      const r = await processarAvisosDeReuniao(donoAquisicao as never, new Date())
      return { processadas: r.lembretes + r.desfechos + r.noShows + r.handoffs + r.reagendados, ...r }
    }],
    // Alerta de IA aberto: turno de teste a cada 15 min — fecha quando o agente volta, fica enquanto não volta.
    ['verificacaoLlm', INTERVALO_VERIFICACAO_LLM_MS, () => processarVerificacaoLlm(donoAquisicao as never, { ligacoes: ligacoesPadrao }, new Date())],
  ] as const) {
    let rodando = false
    intervalosAquisicao.push(setInterval(() => {
      if (rodando) return
      rodando = true
      void passada()
        .then((r) => { if (r.processadas > 0) app.log.info({ ...r, worker: nome }, 'worker das raias do agente') })
        .catch((e) => app.log.warn({ erro: e, worker: nome }, 'worker das raias do agente falhou'))
        .finally(() => { rodando = false; batimento(nome) })
    }, intervalo))
  }

  // ⚠️ PARTIÇÕES MENSAIS (0110): sem a partição do mês seguinte, o INSERT em
  //    `mensagem` falha no dia 1º e o inbox para. Mantém 12 meses à frente em
  //    toda tabela particionada por mês. 1×/dia basta (a folga é de meses) — mas
  //    a 1ª passada roda logo após o boot: com deploy mais de 1×/dia, um
  //    intervalo de 24 h nunca chegaria a disparar.
  let particionando = false
  const passadaParticoes = () => {
    if (particionando) return
    particionando = true
    void processarParticoes(donoAquisicao as never, {}, new Date())
      .then((r) => {
        const log = { contexto: 'plataforma.particoes', criadas: r.criadas, ocupadas: r.ocupadas, falhas: r.falhas, horizontes: r.horizontes }
        if (r.curtas.length > 0) {
          // Alerta DE PROCESSO (sem tenant): log com o campo "alerta" + motivo
          // `particoes_curtas` no /saude/detalhada. Ação: docs/agente-runbook.md.
          app.log.error({ ...log, alerta: ALERTA_PARTICOES, curtas: r.curtas }, 'partições mensais acabando')
        } else if (r.processadas > 0 || r.falhas.length > 0) {
          app.log.info(log, 'manutenção de partições mensais')
        }
      })
      .catch((e) => app.log.warn({ erro: e, contexto: 'plataforma.particoes' }, 'worker de partições falhou'))
      .finally(() => { particionando = false; batimento('particoes') })
  }
  intervalosAquisicao.push(setTimeout(passadaParticoes, ATRASO_PRIMEIRA_PASSADA_PARTICOES_MS))
  intervalosAquisicao.push(setInterval(passadaParticoes, INTERVALO_PARTICOES_MS))

  // ⚠️ CONSUMO (0124): atualiza a MV diária da tela de Consumo a cada 15 min, com guarda
  //    anti-sobreposição. 1ª passada logo após o boot (deploy frequente não esperaria 15 min).
  let atualizandoConsumo = false
  const passadaConsumo = () => {
    if (atualizandoConsumo) return
    atualizandoConsumo = true
    void atualizarConsumoDiario(donoAquisicao as never)
      .catch((e) => app.log.warn({ erro: e, contexto: 'atendimento.consumo' }, 'atualização do consumo falhou'))
      .finally(() => { atualizandoConsumo = false })
  }
  intervalosAquisicao.push(setTimeout(passadaConsumo, ATRASO_PRIMEIRA_PASSADA_CONSUMO_MS))
  intervalosAquisicao.push(setInterval(passadaConsumo, INTERVALO_CONSUMO_MS))
  // RETENÇÃO LGPD (H2): SÓ nos tenants com `lgpd_auto` ligado (desligado por padrão), anonimiza
  // descartados além de `tenant.retencao_meses` e opt-outs com mais de 15 dias, em lotes por tenant
  // (sob RLS), contato a contato. 1×/dia; o que passar do orçamento retoma na passada seguinte.
  // ⚠️ Log só com contagens e códigos — nunca dado de contato nem o erro cru.
  let anonimizando = false
  const passadaLgpd = () => {
    if (anonimizando) return
    anonimizando = true
    void processarLgpd(donoAquisicao as never, {}, new Date())
      .then((r) => { if (r.processadas > 0) app.log.info({ ...r, contexto: 'crm.lgpd' }, 'retenção LGPD') })
      .catch((e) => app.log.warn({ codigo: codigoDoErro(e), contexto: 'crm.lgpd' }, 'worker de retenção LGPD falhou'))
      .finally(() => { anonimizando = false; batimento('lgpd') })
  }
  intervalosAquisicao.push(setTimeout(passadaLgpd, ATRASO_PRIMEIRA_PASSADA_LGPD_MS))
  intervalosAquisicao.push(setInterval(passadaLgpd, INTERVALO_LGPD_MS))

  // MÍDIA LGPD (H2): apaga do bucket os objetos anotados pela anonimização (fora de transação, com
  // backoff). Sem bucket configurado, não faz nada.
  let removendoMidiaLgpd = false
  const passadaMidiaLgpd = () => {
    if (removendoMidiaLgpd) return
    removendoMidiaLgpd = true
    void processarMidiaLgpd(donoAquisicao as never, {}, new Date())
      .then((r) => { if (r.removidas + r.falhas > 0) app.log.info({ ...r, contexto: 'crm.lgpd_midia' }, 'remoção de mídia LGPD') })
      .catch((e) => app.log.warn({ codigo: codigoDoErro(e), contexto: 'crm.lgpd_midia' }, 'worker de mídia LGPD falhou'))
      .finally(() => { removendoMidiaLgpd = false; batimento('lgpdMidia') })
  }
  intervalosAquisicao.push(setTimeout(passadaMidiaLgpd, ATRASO_PRIMEIRA_PASSADA_LGPD_MIDIA_MS))
  intervalosAquisicao.push(setInterval(passadaMidiaLgpd, INTERVALO_LGPD_MIDIA_MS))

  // Push nativo (PLT-07) — a notificação que chega com o navegador fechado.
  // ⚠️ 20s: é a mesma ordem de grandeza do despachante de webhooks. Push de
  //    atendimento tem que chegar em segundos; de minutos, o cliente já
  //    desistiu de esperar.
  // ⚠️ Sem chaves VAPID no ambiente, nem agenda: o produto segue com o sino, que
  //    é onde a notificação de fato está garantida.
  const vapid = configVapid()
  if (vapid) {
    const enviar = envioReal(vapid)
    let empurrando = false
    const pushIntervalo = setInterval(() => {
      if (empurrando) return
      empurrando = true
      void despacharPush(donoAquisicao as never, enviar)
        .then((r) => {
          if (r.enviados > 0 || r.removidos > 0) app.log.info(r, 'push nativo')
        })
        .catch((e) => app.log.warn({ erro: e }, 'despacho de push falhou'))
        .finally(() => { empurrando = false; batimento('push') })
    }, 20_000)
    intervalosAquisicao.push(pushIntervalo)
  } else {
    app.log.info('push nativo desligado (sem VAPID_PUBLIC_KEY/VAPID_PRIVATE_KEY)')
  }

  // E-mail de notificação (D4): SLA estourado e menção. Adaptador de LOG por padrão — nada sai da
  // máquina até um provedor ser ligado atrás da porta `PortaEmail`.
  const portaEmail = emailPorLog(app.log)
  let enviandoEmail = false
  intervalosAquisicao.push(setInterval(() => {
    if (enviandoEmail) return
    enviandoEmail = true
    void despacharEmails(donoAquisicao as never, portaEmail, app.log)
      .catch((e) => app.log.warn({ codigo: codigoDoErro(e), contexto: 'plataforma.email' }, 'despacho de e-mail falhou'))
      .finally(() => { enviandoEmail = false })
  }, 60_000))
}

// PERNA SEMÂNTICA (ADR-026): embute trechos de conhecimento e produtos pendentes.
// Como dono, com advisory lock (instâncias não pagam em dobro), em pool `max: 1`
// (lock e unlock na mesma conexão). ⚠️ Só liga com provedor de embedding configurado
// (Cloudflare ou Voyage); sem ele, ou
// sem pgvector no servidor, a busca segue lexical e a tela diz por quê.
// Cadência folgada e lotes pequenos: a faixa gratuita da Voyage é apertada.
let donoEmbedding: ReturnType<typeof postgres> | undefined
let embeddingIntervalo: ReturnType<typeof setInterval> | undefined
if (process.env.DATABASE_ADMIN_URL) {
  const portaEmbedding = embeddingDoAmbiente()
  if (portaEmbedding.capacidades.buscaSemantica) {
    donoEmbedding = postgres(process.env.DATABASE_ADMIN_URL, { max: 1, onnotice: () => {}, connection: { application_name: APLICACAO_WORKERS } })
    let embutindo = false
    embeddingIntervalo = setInterval(() => {
      if (embutindo) return
      embutindo = true
      void passadaDeEmbedding(donoEmbedding as never, portaEmbedding)
        .then((r) => {
          if (typeof r === 'object' && (r.produtos > 0 || r.trechos > 0 || r.parou)) app.log.info(r, 'embeddings pendentes')
        })
        .catch((e) => app.log.warn({ erro: e }, 'worker de embeddings falhou'))
        .finally(() => { embutindo = false; batimento('embeddings') })
    }, 60_000)
  } else {
    app.log.info({ falta: faltaParaEmbedding() }, 'busca semântica desligada — falta variável de embedding')
  }
}

// Graceful shutdown: para de aceitar requisição, termina as que estão em voo,
// e só então fecha o banco. Encerrar o pool antes derruba transação aberta.
for (const sinal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(sinal, async () => {
    app.log.info({ sinal }, 'encerrando')
    if (despachoWebhook) clearInterval(despachoWebhook)
    for (const i of intervalosAquisicao) clearInterval(i)
    if (donoAquisicao) await donoAquisicao.end()
    if (varreduraAutomacao) clearInterval(varreduraAutomacao)
    if (embeddingIntervalo) clearInterval(embeddingIntervalo)
    await app.close()
    if (donoWebhook) await donoWebhook.end()
    await encerrarDonoAutomacao()
    await donoEmbedding?.end()
    await encerrarBanco()
    process.exit(0)
  })
}

await app.listen({ port: porta, host: '0.0.0.0' })

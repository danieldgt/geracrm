import { comTenantServico, type Sql } from '../db/index.js'
import {
  JANELA_SEGUIDA_MS, MODOS_SEM_EFEITO, TIPO_ALERTA_LLM, VERIFICAR_ALERTA_LLM_MS, mensagemDaVerificacaoLlm,
} from '../contexts/atendimento/agente/pipeline/falha-llm.js'
import { verificarNumero, type DepsVerificacao } from '../contexts/atendimento/agente/verificacao-llm.js'

/**
 * VERIFICAÇÃO DO ALERTA DE IA — agendado em `server.ts` (a cada 60 s, com guarda).
 *
 * O alerta `agente_llm_indisponivel` FICA enquanto o problema existir e SAI quando ele
 * acaba — sem depender de um cliente escrever. A cada `VERIFICAR_ALERTA_LLM_MS` (15 min)
 * de alerta aberto, roda um turno de teste (`verificarNumero`) nos números afetados:
 *
 *   todos os testados responderam  → fecha o alerta
 *   algum ainda falha              → reescreve o texto com a falha da verificação e o horário
 *   nada conclusivo                → não mexe (tenta de novo na próxima rodada)
 *
 * Números testados: os que tiveram falha REAL desde que o alerta abriu (o mesmo critério
 * de `resolverAlertaLlm`); sem nenhum, todos os números com o agente ligado. Agente
 * desligado no número (ou kill switch da conta) não é testado — e o alerta fica: ninguém
 * provou que voltou.
 *
 * ⚠️ Vale entre instâncias sem trava de sessão: `alerta.verificado_em` é a concessão —
 *    o UPDATE condicional deixa UMA instância ficar com a rodada (skill de observabilidade).
 * ⚠️ O turno de teste roda FORA de transação (chamada de IA de até 60 s).
 * ⚠️ Falha real durante a verificação vence: nem o fechamento nem o texto da verificação
 *    passam por cima de uma decisão real com falha gravada depois que a rodada começou.
 */
export const INTERVALO_VERIFICACAO_LLM_MS = 60_000
/** Alertas por passada. Cada um custa até um turno de IA por número. */
const LOTE = 10

export interface DepsVerificacaoLlm extends DepsVerificacao {
  readonly somenteTenant?: string | undefined
  /** Troca o turno de teste (testes). Produção: `verificarNumero`. */
  readonly verificar?: typeof verificarNumero | undefined
}

export interface RelatorioVerificacaoLlm {
  readonly processadas: number
  readonly resolvidos: number
  readonly aindaFalham: number
  readonly inconclusivos: number
  readonly semNumeroAtivo: number
}

interface NumeroVerificavel {
  readonly canal_id: string
  readonly nome: string
  readonly prazo_turno_ms: number
  readonly afetado: boolean
}

type Desfecho = 'resolvido' | 'ainda_falha' | 'inconclusivo' | 'sem_numero_ativo' | 'outra_instancia'

export async function processarVerificacaoLlm(dono: Sql, deps: DepsVerificacaoLlm, agora: Date): Promise<RelatorioVerificacaoLlm> {
  const limite = new Date(agora.getTime() - VERIFICAR_ALERTA_LLM_MS)
  const candidatos = await dono<{ tenant_id: string; id: string }[]>`
    SELECT tenant_id, id FROM alerta
     WHERE tipo = ${TIPO_ALERTA_LLM} AND resolvido_em IS NULL
       AND coalesce(verificado_em, criado_em) <= ${limite}
       AND ${deps.somenteTenant ? dono`tenant_id = ${deps.somenteTenant}` : dono`true`}
     ORDER BY coalesce(verificado_em, criado_em)
     LIMIT ${LOTE}`
  const contagem: Record<Desfecho, number> = { resolvido: 0, ainda_falha: 0, inconclusivo: 0, sem_numero_ativo: 0, outra_instancia: 0 }
  for (const c of candidatos) {
    contagem[await verificarAlerta(c.tenant_id, c.id, deps, agora, limite)] += 1
  }
  return {
    processadas: candidatos.length - contagem.outra_instancia,
    resolvidos: contagem.resolvido, aindaFalham: contagem.ainda_falha,
    inconclusivos: contagem.inconclusivo, semNumeroAtivo: contagem.sem_numero_ativo,
  }
}

async function verificarAlerta(tenantId: string, alertaId: string, deps: DepsVerificacaoLlm, agora: Date, limite: Date): Promise<Desfecho> {
  // 1. A rodada (concessão) e os números, numa transação curta.
  const rodada = await comTenantServico(tenantId, async (tx) => {
    const [a] = await tx<{ criado_em: Date }[]>`
      UPDATE alerta SET verificado_em = ${agora}
       WHERE tenant_id = tenant_atual() AND id = ${alertaId} AND resolvido_em IS NULL
         AND coalesce(verificado_em, criado_em) <= ${limite}
      RETURNING criado_em`
    if (!a) return null
    const desde = new Date(a.criado_em.getTime() - JANELA_SEGUIDA_MS)
    const numeros = await tx<NumeroVerificavel[]>`
      SELECT ac.canal_id, cc.nome_amigavel AS nome, ac.prazo_turno_ms,
             EXISTS (SELECT 1 FROM agente_decisao d
                      WHERE d.tenant_id = ac.tenant_id AND d.canal_id = ac.canal_id
                        AND d.falha_tipo IS NOT NULL AND d.modo NOT IN ${tx([...MODOS_SEM_EFEITO])}
                        AND d.criado_em >= ${desde}) AS afetado
        FROM agente_config ac
        JOIN canal_conectado cc ON cc.tenant_id = ac.tenant_id AND cc.id = ac.canal_id
       WHERE ac.tenant_id = tenant_atual() AND ac.modo <> 'desligado'
         AND coalesce((SELECT t.modo_maximo FROM agente_tenant t WHERE t.tenant_id = tenant_atual()), 'autonomo') <> 'desligado'
       ORDER BY cc.nome_amigavel, ac.canal_id`
    return { numeros }
  })
  if (!rodada) return 'outra_instancia'
  const afetados = rodada.numeros.filter((n) => n.afetado)
  const alvos = afetados.length > 0 ? afetados : rodada.numeros
  if (alvos.length === 0) return 'sem_numero_ativo'

  // 2. Os turnos de teste, fora de transação. Para no primeiro que falha: já basta para o alerta ficar.
  const verificar = deps.verificar ?? verificarNumero
  let oks = 0
  for (const n of alvos) {
    const r = await verificar(tenantId, n.canal_id, deps, agora)
    if (r.tipo === 'ok') { oks += 1; continue }
    if (r.tipo === 'inconclusivo') continue
    const mensagem = mensagemDaVerificacaoLlm({ agora, numero: n.nome, detalhe: r.detalhe, prazoMs: r.prazoEstourado ? n.prazo_turno_ms : null })
    await comTenantServico(tenantId, (tx) => tx`
      UPDATE alerta SET mensagem = ${mensagem}
       WHERE tenant_id = tenant_atual() AND id = ${alertaId} AND resolvido_em IS NULL
         AND NOT EXISTS (${falhaRealDepois(tx, agora)})`)
    return 'ainda_falha'
  }
  if (oks === 0) return 'inconclusivo'

  // 3. Todos os testados que concluíram responderam: o alerta sai — salvo falha real no meio do caminho.
  const fechou = await comTenantServico(tenantId, (tx) => tx`
    UPDATE alerta SET resolvido_em = ${agora}
     WHERE tenant_id = tenant_atual() AND id = ${alertaId} AND resolvido_em IS NULL
       AND NOT EXISTS (${falhaRealDepois(tx, agora)})`)
  return fechou.count > 0 ? 'resolvido' : 'ainda_falha'
}

/** Decisão REAL com falha gravada depois que a rodada começou: ela vence a verificação. */
function falhaRealDepois(tx: Sql, agora: Date) {
  return tx`
    SELECT 1 FROM agente_decisao d
     WHERE d.tenant_id = tenant_atual() AND d.falha_tipo IS NOT NULL
       AND d.modo NOT IN ${tx([...MODOS_SEM_EFEITO])} AND d.criado_em >= ${agora}`
}

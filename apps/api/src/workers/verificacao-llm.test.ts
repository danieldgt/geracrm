import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import postgres from 'postgres'
import { encerrarBanco } from '../db/index.js'
import { TIPO_ALERTA_LLM, VERIFICAR_ALERTA_LLM_MS } from '../contexts/atendimento/agente/pipeline/falha-llm.js'
import { NOME_CONTATO_VERIFICACAO, classificarVerificacao, verificarNumero } from '../contexts/atendimento/agente/verificacao-llm.js'
import type { PortaLlmFerramentas, ResultadoLaco } from '../contexts/atendimento/agente/porta-llm.js'
import type { Ligacoes } from '../contexts/atendimento/agente/ferramentas/ligacoes-porta.js'
import { processarVerificacaoLlm } from './verificacao-llm.js'

/**
 * VERIFICAÇÃO DO ALERTA DE IA (incidente de 2026-12-08): o alerta `agente_llm_indisponivel`
 * fica enquanto o problema existe e sai quando ele acaba — sem depender de cliente escrevendo.
 * Banco real, turno de verdade em modo simulação, modelo falso. Nenhum fornecedor é chamado.
 */
const T = '7e1f0000-0000-4000-8000-000000000001'
const PV = '7e1f0000-1111-4000-8000-000000000001'
const PLANO = '7e1f0000-3333-4000-8000-000000000001'
const MODELO = '7e1f0000-4444-4000-8000-000000000001'
const CANAL = '7e1f0000-5555-4000-8000-000000000001'
const CANAL_B = '7e1f0000-5555-4000-8000-000000000002'
const CONVERSA_REAL = '7e1f0000-7777-4000-8000-000000000001'
const CONTATO_REAL = '7e1f0000-6666-4000-8000-000000000001'
const OUTRO_TENANT = '7e1f0000-9999-4000-8000-000000000001'

const dono = postgres(process.env.DATABASE_ADMIN_URL!, { max: 2, onnotice: () => {} })
const SEMPRE_FECHADO = { seg: null, ter: null, qua: null, qui: null, sex: null, sab: null, dom: null }
const ligacoes = async (): Promise<Ligacoes> => ({ conhecimento: { async buscar() { return { trechos: [] } } } })
const AGORA = new Date()
const depois = (ms: number) => new Date(AGORA.getTime() + ms)

/** Modelo falso: responde no formato, ou é cortado pelo prazo do turno. Conta as chamadas. */
function modelo(passo: 'ok' | 'prazo') {
  const contagem = { chamadas: 0 }
  const porta: PortaLlmFerramentas = {
    nome: 'falso-verificacao', capacidades: { ferramentas: true, saidaEstruturada: true, cacheDePrefixo: false },
    async rodar(): Promise<ResultadoLaco> {
      contagem.chamadas += 1
      const rastro = (parouPor: 'fim' | 'prazo') => ({ chamadas: [], rodadas: 1, uso: { entrada: 1, saida: 1, cacheLeitura: 0, cacheEscrita: 0 }, modelo: 'falso', latenciaMs: 1, parouPor })
      return passo === 'ok'
        ? { ok: true, saida: { mensagens: ['Temos sim! Qual produto você procura?'], confianca: 0.9 }, rastro: rastro('fim') }
        : { ok: false, motivo: 'indisponivel', detalhe: 'prazo do turno estourado', rastro: rastro('prazo') }
    },
  }
  return { porta, contagem }
}

const configurar = (modo: string, canal = CANAL, prazoMs = 20_000) => dono`
  INSERT INTO agente_config (tenant_id, canal_id, ativo, modo, politicas, so_quando_ninguem_disponivel, exigir_ausencia_antes, persona, alcada, prazo_turno_ms)
  VALUES (${T}, ${canal}, ${modo !== 'desligado'}, ${modo}, 'Atendimento cordial.', false, false, '{"nome":"Lia","loja":"Loja Verif"}'::jsonb, '{}'::jsonb, ${prazoMs})
  ON CONFLICT (tenant_id, canal_id) DO UPDATE SET modo = EXCLUDED.modo, ativo = EXCLUDED.ativo, prazo_turno_ms = EXCLUDED.prazo_turno_ms`
/** Alerta aberto `idadeMs` antes de AGORA, como o turno real o abre. */
const abrirAlerta = (idadeMs: number) => dono`
  INSERT INTO alerta (tenant_id, id, tipo, severidade, mensagem, criado_em)
  VALUES (${T}, gen_random_uuid(), ${TIPO_ALERTA_LLM}, 'critico', 'IA do agente falhou (transitoria: indisponivel)', ${new Date(AGORA.getTime() - idadeMs)})`
/** Decisão REAL com falha no número (o que o turno do cliente grava). */
const falhaReal = (canal: string, em: Date) => dono`
  INSERT INTO agente_decisao (tenant_id, id, conversa_id, canal_id, modo, desfecho, falha_tipo, criado_em)
  VALUES (${T}, gen_random_uuid(), ${CONVERSA_REAL}, ${canal}, 'autonomo', 'falha', 'transitoria', ${em})`
const alerta = async () => (await dono<{ mensagem: string; resolvido_em: Date | null; verificado_em: Date | null }[]>`
  SELECT mensagem, resolvido_em, verificado_em FROM alerta WHERE tenant_id = ${T} AND tipo = ${TIPO_ALERTA_LLM}`)[0]!
const rodar = (deps: Parameters<typeof processarVerificacaoLlm>[1], agora = AGORA) =>
  processarVerificacaoLlm(dono as never, { somenteTenant: T, ...deps }, agora)

beforeAll(async () => {
  await dono`INSERT INTO plano (id, codigo, nome) VALUES (${PLANO}, 'plano-verificacao-llm', 'Pro') ON CONFLICT DO NOTHING`
  await dono`INSERT INTO perfil_vertical_modelo (id, codigo, nome) VALUES (${MODELO}, 'modelo-verificacao-llm', 'Varejo') ON CONFLICT DO NOTHING`
  await dono.begin(async (tx) => {
    await tx`SET CONSTRAINTS ALL DEFERRED`
    await tx`INSERT INTO tenant (id, nome, plano_id, perfil_vertical_id) VALUES (${T}, 'Verificação LLM', ${PLANO}, ${PV}) ON CONFLICT DO NOTHING`
    await tx`INSERT INTO perfil_vertical (tenant_id, id, modelo_id, nome) VALUES (${T}, ${PV}, ${MODELO}, 'Varejo') ON CONFLICT DO NOTHING`
  })
  for (const [canal, nome] of [[CANAL, 'Loja Verif'], [CANAL_B, 'Loja Verif B']] as const) {
    await dono`INSERT INTO canal_conectado (tenant_id, id, tipo, nome_amigavel, estado) VALUES (${T}, ${canal}, 'whatsapp_nao_oficial', ${nome}, 'conectado') ON CONFLICT DO NOTHING`
    await dono`INSERT INTO canal_configuracao (tenant_id, canal_id, horario_atendimento) VALUES (${T}, ${canal}, ${JSON.stringify(SEMPRE_FECHADO)}::jsonb) ON CONFLICT DO NOTHING`
  }
  await dono`INSERT INTO contato (tenant_id, id, nome, ativo) VALUES (${T}, ${CONTATO_REAL}, 'Cliente real', true) ON CONFLICT DO NOTHING`
  await dono`INSERT INTO conversa (tenant_id, id, canal_id, contato_id, versao) VALUES (${T}, ${CONVERSA_REAL}, ${CANAL}, ${CONTATO_REAL}, 1) ON CONFLICT DO NOTHING`
})
beforeEach(async () => {
  for (const t of ['agente_decisao', 'agente_sessao', 'agente_config', 'agente_tenant', 'agente_simulacao_trava', 'atendimento', 'mensagem', 'alerta', 'outbox']) {
    await dono.unsafe(`DELETE FROM ${t} WHERE tenant_id = '${T}'`)
  }
  await dono`DELETE FROM alerta WHERE tenant_id = ${OUTRO_TENANT}`
})
afterAll(async () => {
  for (const t of ['agente_decisao', 'agente_sessao', 'agente_config', 'agente_tenant', 'agente_simulacao_trava', 'atendimento', 'mensagem', 'alerta', 'outbox', 'conversa', 'contato_identidade_externa', 'contato', 'canal_configuracao', 'canal_conectado']) {
    await dono.unsafe(`DELETE FROM ${t} WHERE tenant_id = '${T}'`)
  }
  await dono`DELETE FROM alerta WHERE tenant_id = ${OUTRO_TENANT}`
  await dono`UPDATE tenant SET perfil_vertical_id = NULL WHERE id = ${T}`
  await dono`DELETE FROM perfil_vertical WHERE tenant_id = ${T}`
  await dono`DELETE FROM tenant WHERE id = ${T}`
  await dono`DELETE FROM plano WHERE id = ${PLANO}`
  await dono`DELETE FROM perfil_vertical_modelo WHERE id = ${MODELO}`
  await encerrarBanco(); await dono.end()
})

describe('Classificação do turno de teste (pura)', () => {
  const rastro = (parouPor: 'fim' | 'prazo') => ({ chamadas: [], rodadas: 1, uso: { entrada: 0, saida: 0, cacheLeitura: 0, cacheEscrita: 0 }, modelo: 'm', latenciaMs: 1, parouPor })
  it('modelo chamado e turno sem falha → ok (mesma régua de quem fecha no turno real)', () => {
    expect(classificarVerificacao({ desfecho: 'sugeriu', rastro: rastro('fim') })).toEqual({ tipo: 'ok' })
  })
  it('turno em falha → falhou, dizendo se foi o prazo', () => {
    expect(classificarVerificacao({ desfecho: 'falha', rastro: rastro('prazo'), detalhe: 'IA fora do ar — prazo do turno estourado' }))
      .toEqual({ tipo: 'falhou', detalhe: 'IA fora do ar — prazo do turno estourado', prazoEstourado: true })
  })
  it('⚠️ sem rastro o modelo nem foi chamado (resposta fixa, silêncio): inconclusivo — não fecha nem segura', () => {
    expect(classificarVerificacao({ desfecho: 'respondeu' })).toMatchObject({ tipo: 'inconclusivo' })
  })
})

describe('Verificação do alerta de IA', () => {
  it('dado alerta aberto há mais de 15 min e o modelo respondendo, então fecha o alerta — sem enviar nada nem abrir atendimento', async () => {
    await configurar('autonomo')
    await abrirAlerta(VERIFICAR_ALERTA_LLM_MS + 60_000)
    const m = modelo('ok')
    const r = await rodar({ ligacoes, llm: m.porta })
    expect(r).toMatchObject({ processadas: 1, resolvidos: 1 })
    expect(m.contagem.chamadas).toBe(1)
    expect((await alerta()).resolvido_em).not.toBeNull()
    // A trilha: uma decisão de SIMULAÇÃO na conversa da verificação, com contato fora da caixa de entrada.
    const [d] = await dono<{ modo: string; enviada: boolean; nome: string; origem_carga: string }[]>`
      SELECT d.modo, d.enviada, ct.nome, ct.origem_carga FROM agente_decisao d
        JOIN conversa cv ON cv.tenant_id = d.tenant_id AND cv.id = d.conversa_id
        JOIN contato ct ON ct.tenant_id = cv.tenant_id AND ct.id = cv.contato_id
       WHERE d.tenant_id = ${T}`
    expect(d).toEqual({ modo: 'simulacao', enviada: false, nome: NOME_CONTATO_VERIFICACAO, origem_carga: 'simulacao' })
    expect(await dono`SELECT 1 FROM atendimento WHERE tenant_id = ${T}`).toHaveLength(0)
  })

  it('⚠️ dado o modelo ainda cortado pelo prazo (caso de 08/12), então o alerta FICA, com o texto da verificação apontando o prazo do número', async () => {
    await configurar('autonomo')
    await abrirAlerta(VERIFICAR_ALERTA_LLM_MS + 60_000)
    const r = await rodar({ ligacoes, llm: modelo('prazo').porta })
    expect(r).toMatchObject({ processadas: 1, aindaFalham: 1, resolvidos: 0 })
    const a = await alerta()
    expect(a.resolvido_em).toBeNull()
    expect(a.verificado_em).not.toBeNull()
    expect(a.mensagem).toContain('ainda falha no número «Loja Verif»')
    expect(a.mensagem).toContain('20 s')
    expect(a.mensagem).toContain('nada foi enviado')
  })

  it('alerta aberto há menos de 15 min não é verificado — o modelo nem é chamado', async () => {
    await configurar('autonomo')
    await abrirAlerta(VERIFICAR_ALERTA_LLM_MS - 60_000)
    const m = modelo('ok')
    expect(await rodar({ ligacoes, llm: m.porta })).toMatchObject({ processadas: 0 })
    expect(m.contagem.chamadas).toBe(0)
    expect((await alerta()).resolvido_em).toBeNull()
  })

  it('a rodada vale 15 min: logo depois não verifica de novo; vencida, verifica — e cada teste começa do zero', async () => {
    await configurar('autonomo')
    await abrirAlerta(VERIFICAR_ALERTA_LLM_MS + 60_000)
    const m = modelo('prazo')
    await rodar({ ligacoes, llm: m.porta })
    await rodar({ ligacoes, llm: m.porta }, depois(60_000))
    expect(m.contagem.chamadas).toBe(1)
    await rodar({ ligacoes, llm: m.porta }, depois(VERIFICAR_ALERTA_LLM_MS + 1_000))
    expect(m.contagem.chamadas).toBe(2)
    // O contexto da conversa de verificação é zerado: só a pergunta de teste da última rodada.
    const [n] = await dono<{ n: number }[]>`
      SELECT count(*)::int AS n FROM mensagem m
        JOIN conversa cv ON cv.tenant_id = m.tenant_id AND cv.id = m.conversa_id
        JOIN contato ct ON ct.tenant_id = cv.tenant_id AND ct.id = cv.contato_id
       WHERE m.tenant_id = ${T} AND ct.nome = ${NOME_CONTATO_VERIFICACAO}`
    expect(n!.n).toBe(1)
  })

  it('agente desligado no número (ou kill switch da conta) → não testa, e o alerta fica: ninguém provou que voltou', async () => {
    await abrirAlerta(VERIFICAR_ALERTA_LLM_MS + 60_000)
    const m = modelo('ok')
    await configurar('desligado')
    expect(await rodar({ ligacoes, llm: m.porta })).toMatchObject({ semNumeroAtivo: 1 })
    await configurar('autonomo')
    await dono`INSERT INTO agente_tenant (tenant_id, modo_maximo) VALUES (${T}, 'desligado')`
    expect(await rodar({ ligacoes, llm: m.porta }, depois(VERIFICAR_ALERTA_LLM_MS + 1_000))).toMatchObject({ semNumeroAtivo: 1 })
    expect(m.contagem.chamadas).toBe(0)
    expect((await alerta()).resolvido_em).toBeNull()
  })

  it('testa só o número com falha REAL desde a abertura; sem nenhum, todos os ligados', async () => {
    await configurar('autonomo')
    await configurar('autonomo', CANAL_B)
    await abrirAlerta(VERIFICAR_ALERTA_LLM_MS + 60_000)
    await falhaReal(CANAL_B, new Date(AGORA.getTime() - VERIFICAR_ALERTA_LLM_MS - 30_000))
    const testados: string[] = []
    const verificar = async (_t: string, canalId: string) => { testados.push(canalId); return { tipo: 'ok' as const } }
    await rodar({ ligacoes, verificar })
    expect(testados).toEqual([CANAL_B])

    await dono`DELETE FROM agente_decisao WHERE tenant_id = ${T}`
    await dono`DELETE FROM alerta WHERE tenant_id = ${T}`
    await abrirAlerta(VERIFICAR_ALERTA_LLM_MS + 60_000)
    testados.length = 0
    await rodar({ ligacoes, verificar })
    expect(testados.sort()).toEqual([CANAL, CANAL_B].sort())
  })

  it('⚠️ falha REAL gravada enquanto a verificação rodava vence: o alerta não fecha', async () => {
    await configurar('autonomo')
    await abrirAlerta(VERIFICAR_ALERTA_LLM_MS + 60_000)
    const verificar = async () => { await falhaReal(CANAL, depois(1_000)); return { tipo: 'ok' as const } }
    expect(await rodar({ ligacoes, verificar })).toMatchObject({ resolvidos: 0, aindaFalham: 1 })
    expect((await alerta()).resolvido_em).toBeNull()
  })

  it('isolamento: com `somenteTenant`, o alerta de outro tenant não é tocado', async () => {
    await configurar('autonomo')
    await dono`INSERT INTO alerta (tenant_id, id, tipo, severidade, mensagem, criado_em)
               VALUES (${OUTRO_TENANT}, gen_random_uuid(), ${TIPO_ALERTA_LLM}, 'critico', 'outro', ${new Date(AGORA.getTime() - 3_600_000)})`
    await rodar({ ligacoes, llm: modelo('ok').porta })
    const [o] = await dono<{ verificado_em: Date | null }[]>`SELECT verificado_em FROM alerta WHERE tenant_id = ${OUTRO_TENANT}`
    expect(o!.verificado_em).toBeNull()
  })

  it('com alguém usando o playground (trava da simulação), a verificação fica para a próxima rodada', async () => {
    await configurar('autonomo')
    await dono`INSERT INTO agente_simulacao_trava (tenant_id, token, ate) VALUES (${T}, gen_random_uuid(), ${depois(120_000)})`
    expect(await verificarNumero(T, CANAL, { ligacoes, llm: modelo('ok').porta }, AGORA)).toEqual({ tipo: 'inconclusivo', motivo: 'simulacao_em_andamento' })
  })
})

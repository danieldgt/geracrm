import { createHmac } from 'node:crypto'
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { encerrarBanco } from '../../db/index.js'
import { chaveHmacDoCanal, sessaoDoCanal, type ConfigWaha } from './canais/waha.js'
import { rotasWebhookWaha } from './rotas-webhook-waha.js'

/**
 * Webhook do WAHA (ADR-035): assinatura por canal, ingestão idempotente, aviso
 * de conexão em tempo real e isolamento entre tenants. Fixtures exclusivas
 * deste arquivo — a suíte roda em paralelo.
 */
const T = 'b3a41000-0000-4000-8000-000000000001'
const T2 = 'b3a41000-0000-4000-8000-000000000002'
const PV = 'b3a41000-1111-4000-8000-000000000001'
const PV2 = 'b3a41000-1111-4000-8000-000000000002'
const PLANO = 'b3a41000-3333-4000-8000-000000000001'
const MODELO = 'b3a41000-4444-4000-8000-000000000001'
const CANAL = 'b3a41000-5555-4000-8000-000000000001'
const CANAL_T2 = 'b3a41000-5555-4000-8000-000000000002'
const CANAL_PLUGZAPI = 'b3a41000-5555-4000-8000-000000000003'

const config: ConfigWaha = {
  base: 'http://waha.interno:3000', chave: 'chave-api', webhookBase: 'http://api.interno', hmacSegredo: 'segredo-do-teste-waha',
}
const dono = postgres(process.env.DATABASE_ADMIN_URL!, { max: 2, onnotice: () => {} })
let app: FastifyInstance
let lid: { ok: true; telefone: string | null } | { ok: false } = { ok: true, telefone: '5585977776666' }

const envelope = (canal: string, event: string, payload: Record<string, unknown>) => ({
  id: 'evt_teste', timestamp: 1_797_963_011_639, event, session: sessaoDoCanal(canal), me: null, payload, engine: 'GOWS',
})
const mensagem = (over: Record<string, unknown> = {}, canal = CANAL) => envelope(canal, 'message', {
  id: 'false_5585999990000@c.us_3EB0WH01', timestamp: 1_797_963_000, from: '5585999990000@c.us', fromMe: false,
  body: 'Oi, tem a camisa gola V?', hasMedia: false, _data: { Info: { PushName: 'Maria Cliente' } }, ...over,
})
const status = (s: string, data: unknown = null, canal = CANAL) => envelope(canal, 'session.status', { status: s, data })

/** Envia como o WAHA: corpo cru assinado com a chave DO CANAL `assinarComo`. */
const webhook = (corpo: unknown, canal = CANAL, assinarComo = canal, assinatura?: string) => {
  const cru = JSON.stringify(corpo)
  const mac = assinatura ?? createHmac('sha512', chaveHmacDoCanal(config.hmacSegredo, assinarComo)).update(cru).digest('hex')
  return app.inject({
    method: 'POST', url: `/webhooks/waha/${canal}`, payload: cru,
    headers: { 'content-type': 'application/json', 'x-webhook-hmac': mac, 'x-webhook-hmac-algorithm': 'sha512' },
  })
}

const contar = async (tabela: 'mensagem' | 'conversa', tenant = T) =>
  (await dono<{ n: number }[]>`SELECT count(*)::int AS n FROM ${dono(tabela)} WHERE tenant_id = ${tenant}`)[0]!.n
const estadoDoCanal = async (canal = CANAL) =>
  (await dono<{ estado: string; ultimo_erro: string | null }[]>`SELECT estado, ultimo_erro FROM canal_conectado WHERE id = ${canal}`)[0]!
const alertasAbertos = async (tenant = T) =>
  (await dono<{ n: number }[]>`SELECT count(*)::int AS n FROM alerta
     WHERE tenant_id = ${tenant} AND tipo = 'canal_desconectado' AND resolvido_em IS NULL`)[0]!.n

async function limpar(): Promise<void> {
  for (const t of [T, T2]) {
    await dono`DELETE FROM outbox WHERE tenant_id = ${t}`
    await dono`DELETE FROM alerta WHERE tenant_id = ${t}`
    await dono`DELETE FROM tarefa_pos_ingestao WHERE tenant_id = ${t}`
    await dono`DELETE FROM mensagem_id_externo WHERE tenant_id = ${t}`
    await dono`DELETE FROM mensagem WHERE tenant_id = ${t}`
    await dono`DELETE FROM conversa WHERE tenant_id = ${t}`
    await dono`DELETE FROM contato_telefone WHERE tenant_id = ${t}`
    await dono`DELETE FROM contato WHERE tenant_id = ${t}`
  }
}

beforeAll(async () => {
  process.env.CREDENCIAL_CHAVE ??= 'chave-de-teste-com-mais-de-32-caracteres-aqui'
  await dono`INSERT INTO plano (id, codigo, nome) VALUES (${PLANO}, 'plano-webhook-waha', 'Pro') ON CONFLICT DO NOTHING`
  await dono`INSERT INTO perfil_vertical_modelo (id, codigo, nome) VALUES (${MODELO}, 'modelo-webhook-waha', 'Varejo') ON CONFLICT DO NOTHING`
  for (const [tenant, perfil, nome] of [[T, PV, 'Loja WAHA'], [T2, PV2, 'Vizinha WAHA']] as const) {
    await dono.begin(async (tx) => {
      await tx`SET CONSTRAINTS ALL DEFERRED`
      await tx`INSERT INTO tenant (id, nome, plano_id, perfil_vertical_id) VALUES (${tenant}, ${nome}, ${PLANO}, ${perfil}) ON CONFLICT DO NOTHING`
      await tx`INSERT INTO perfil_vertical (tenant_id, id, modelo_id, nome) VALUES (${tenant}, ${perfil}, ${MODELO}, 'Varejo') ON CONFLICT DO NOTHING`
    })
  }
  await dono`INSERT INTO canal_conectado (tenant_id, id, tipo, provedor, nome_amigavel, estado) VALUES
    (${T}, ${CANAL}, 'whatsapp_nao_oficial', 'waha', 'Loja', 'conectado'),
    (${T2}, ${CANAL_T2}, 'whatsapp_nao_oficial', 'waha', 'Vizinha', 'conectado'),
    (${T}, ${CANAL_PLUGZAPI}, 'whatsapp_nao_oficial', 'plugzapi', 'Legado', 'conectado')
    ON CONFLICT DO NOTHING`
  app = Fastify()
  await app.register(rotasWebhookWaha, { config: () => config, telefoneDoLid: async () => lid })
  await app.ready()
})

beforeEach(async () => {
  await limpar()
  await dono`UPDATE canal_conectado SET estado = 'conectado', ultimo_erro = NULL, arquivado_em = NULL WHERE tenant_id IN (${T}, ${T2})`
  lid = { ok: true, telefone: '5585977776666' }
})

afterAll(async () => {
  await app.close(); await encerrarBanco()
  await limpar()
  await dono`DELETE FROM canal_conectado WHERE tenant_id IN (${T}, ${T2})`
  await dono`UPDATE tenant SET perfil_vertical_id = NULL WHERE id IN (${T}, ${T2})`
  await dono`DELETE FROM perfil_vertical WHERE tenant_id IN (${T}, ${T2})`
  await dono`DELETE FROM tenant WHERE id IN (${T}, ${T2})`
  await dono`DELETE FROM plano WHERE id = ${PLANO}`
  await dono`DELETE FROM perfil_vertical_modelo WHERE id = ${MODELO}`
  await dono.end()
})

describe('Webhook WAHA — autenticidade', () => {
  it('dado evento sem assinatura válida, então 401 e nada é ingerido', async () => {
    const r = await webhook(mensagem(), CANAL, CANAL, 'ab'.repeat(64))
    expect(r.statusCode).toBe(401)
    expect(await contar('mensagem')).toBe(0)
  })

  it('⚠️ a chave do canal de OUTRO tenant não assina para este: 401', async () => {
    const r = await webhook(mensagem(), CANAL, CANAL_T2)
    expect(r.statusCode).toBe(401)
    expect(await contar('mensagem')).toBe(0)
  })

  it('⚠️ evento bem assinado, mas de OUTRA sessão, é descartado', async () => {
    const r = await webhook(mensagem({}, CANAL_T2), CANAL, CANAL)
    expect(r.statusCode).toBe(200)
    expect(r.json()).toMatchObject({ descartado: 'sessao_divergente' })
    expect(await contar('mensagem')).toBe(0)
  })

  it('canal que não é WAHA, ou que não existe, descarta com 200 (falha permanente não reenvia)', async () => {
    const legado = await webhook(mensagem({}, CANAL_PLUGZAPI), CANAL_PLUGZAPI)
    expect([legado.statusCode, (legado.json() as { descartado: string }).descartado]).toEqual([200, 'canal_inexistente'])
    const fantasma = 'b3a41000-5555-4000-8000-00000000dead'
    expect((await webhook(mensagem({}, fantasma), fantasma)).statusCode).toBe(200)
  })

  it('sem o serviço configurado, o webhook é recusado', async () => {
    const semConfig = Fastify()
    await semConfig.register(rotasWebhookWaha, { config: () => null })
    const r = await semConfig.inject({ method: 'POST', url: `/webhooks/waha/${CANAL}`, payload: {} })
    expect(r.statusCode).toBe(401)
    await semConfig.close()
  })
})

describe('Webhook WAHA — mensagem entrante', () => {
  it('dado texto de um cliente, então cria contato, conversa e mensagem no tenant do canal', async () => {
    const r = await webhook(mensagem())
    expect(r.statusCode).toBe(200)
    expect([await contar('conversa'), await contar('mensagem')]).toEqual([1, 1])
    const [m] = await dono<{ id_externo: string; direcao: string }[]>`SELECT id_externo, direcao FROM mensagem WHERE tenant_id = ${T}`
    expect(m).toEqual({ id_externo: '3EB0WH01', direcao: 'entrante' })
  })

  it('⚠️ isolamento: a mensagem do canal de A não aparece no tenant B', async () => {
    await webhook(mensagem())
    expect([await contar('conversa', T2), await contar('mensagem', T2)]).toEqual([0, 0])
  })

  it('⚠️ reentrega do mesmo id não duplica (o WAHA reenvia quando demoramos)', async () => {
    await webhook(mensagem())
    await webhook(mensagem())
    expect(await contar('mensagem')).toBe(1)
  })

  it('⚠️ o outbox avisa a conversa SEM carregar o texto', async () => {
    await webhook(mensagem())
    const [ob] = await dono<{ payload: Record<string, unknown> }[]>`
      SELECT payload FROM outbox WHERE tenant_id = ${T} AND tipo = 'mensagem.recebida'`
    expect(ob!.payload['conversaId']).toBeTruthy()
    expect(JSON.stringify(ob!.payload)).not.toContain('gola V')
  })

  it('mensagem de grupo responde 200 sem criar nada', async () => {
    const r = await webhook(mensagem({ from: '120363000000000000@g.us' }))
    expect(r.statusCode).toBe(200)
    expect(await contar('conversa')).toBe(0)
  })

  it('canal ARQUIVADO descarta com 200', async () => {
    await dono`UPDATE canal_conectado SET arquivado_em = now() WHERE id = ${CANAL}`
    const r = await webhook(mensagem())
    expect(r.json()).toMatchObject({ descartado: 'canal_arquivado' })
    expect(await contar('conversa')).toBe(0)
  })

  it('recibo de mensagem desconhecida responde 200 (não há o que atualizar)', async () => {
    const r = await webhook(envelope(CANAL, 'message.ack', { id: 'true_5585999990000@c.us_NAOEXISTE', fromMe: true, ack: 3 }))
    expect(r.statusCode).toBe(200)
  })
})

describe('Webhook WAHA — remetente como @lid', () => {
  const deLid = () => mensagem({ from: '111222333444@lid', id: 'false_111222333444@lid_3EB0LID1', _data: {} })

  it('dado o telefone resolvido no serviço, então ingere com ELE', async () => {
    expect((await webhook(deLid())).statusCode).toBe(200)
    const [t] = await dono<{ e164: string }[]>`SELECT e164 FROM contato_telefone WHERE tenant_id = ${T}`
    expect(t!.e164).toContain('5585977776666')
  })

  it('⚠️ serviço fora na resolução → 503, para o WAHA reenviar (a mensagem não se perde)', async () => {
    lid = { ok: false }
    expect((await webhook(deLid())).statusCode).toBe(503)
    expect(await contar('mensagem')).toBe(0)
  })

  it('serviço não conhece o telefone → 200 e descarta (reenviar não resolveria)', async () => {
    lid = { ok: true, telefone: null }
    const r = await webhook(deLid())
    expect([r.statusCode, (r.json() as { descartado: string }).descartado]).toEqual([200, 'remetente_sem_telefone'])
  })
})

describe('Webhook WAHA — conexão em tempo real', () => {
  it('dado número de pé, quando a sessão cai, então marca desconectado e abre UM alerta crítico', async () => {
    const r = await webhook(status('FAILED', { reason: { event: 'LoggedOut' } }))
    expect(r.json()).toMatchObject({ conexao: 'caiu' })
    const c = await estadoDoCanal()
    expect(c.estado).toBe('desconectado')
    expect(c.ultimo_erro).toContain('QR')
    await webhook(status('FAILED')) // reentrega não abre outro
    expect(await alertasAbertos()).toBe(1)
    const [ob] = await dono<{ n: number }[]>`SELECT count(*)::int AS n FROM outbox WHERE tenant_id = ${T} AND tipo = 'alerta.novo'`
    expect(ob!.n).toBe(1)
  })

  it('quando a sessão volta, então marca conectado e fecha o alerta', async () => {
    await webhook(status('FAILED'))
    const r = await webhook(status('WORKING'))
    expect(r.json()).toMatchObject({ conexao: 'conectou' })
    expect((await estadoDoCanal()).estado).toBe('conectado')
    expect(await alertasAbertos()).toBe(0)
  })

  it('⚠️ pareamento em curso: QR que expira NÃO vira alerta de número caído', async () => {
    await dono`UPDATE canal_conectado SET estado = 'conectando' WHERE id = ${CANAL}`
    expect((await webhook(status('FAILED'))).json()).toMatchObject({ conexao: 'sem_mudanca' })
    expect((await estadoDoCanal()).estado).toBe('conectando')
    expect(await alertasAbertos()).toBe(0)
    // …e o primeiro WORKING é o que conecta o número.
    await webhook(status('WORKING'))
    expect((await estadoDoCanal()).estado).toBe('conectado')
  })

  it('⚠️ número SUSPENSO não é religado pelo aviso do serviço (decisão humana)', async () => {
    await dono`UPDATE canal_conectado SET estado = 'suspenso' WHERE id = ${CANAL}`
    await webhook(status('WORKING'))
    expect((await estadoDoCanal()).estado).toBe('suspenso')
  })

  it('⚠️ isolamento: a queda do canal de A não mexe no canal nem nos alertas de B', async () => {
    await webhook(status('FAILED'))
    expect((await estadoDoCanal(CANAL_T2)).estado).toBe('conectado')
    expect(await alertasAbertos(T2)).toBe(0)
  })
})

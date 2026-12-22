import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import type { FastifyInstance } from 'fastify'
import postgres from 'postgres'
import { criarApp } from '../../app.js'
import { encerrarBanco } from '../../db/index.js'
import { cifrar, decifrar } from '../integracao/cofre.js'
import { sessaoDoCanal } from './canais/waha.js'

/**
 * Cadastro e pareamento de um número WAHA (ADR-035): o cliente não preenche
 * credencial — o servidor deriva a sessão do id do canal — e o código de
 * pareamento é a alternativa ao QR, com a mesma guarda de papel.
 *
 * Em dev (header x-tenant-id) o sub é `dev-<tenant>` e, sem outro admin, vale
 * o modo fundador. Fixtures exclusivas deste arquivo.
 */
const T = 'b3a42000-0000-4000-8000-000000000001'
const T2 = 'b3a42000-0000-4000-8000-000000000002'
const PV = 'b3a42000-1111-4000-8000-000000000001'
const PV2 = 'b3a42000-1111-4000-8000-000000000002'
const PLANO = 'b3a42000-3333-4000-8000-000000000001'
const MODELO = 'b3a42000-4444-4000-8000-000000000001'
const LEGADO = 'b3a42000-5555-4000-8000-000000000001'
const CANAL_T2 = 'b3a42000-5555-4000-8000-000000000002'

const dono = postgres(process.env.DATABASE_ADMIN_URL!, { max: 2, onnotice: () => {} })
let app: FastifyInstance

const chamar = (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object, tenant = T) =>
  app.inject({ method, url, headers: { 'x-tenant-id': tenant }, ...(payload ? { payload } : {}) })

// ⚠️ Porta 1 em loopback: recusa na hora. Nenhum teste fala com um WAHA real.
const configurar = () => {
  process.env.WAHA_URL = 'http://127.0.0.1:1'
  process.env.WAHA_CHAVE = 'chave-de-teste'
  process.env.WAHA_WEBHOOK_BASE = 'http://api.teste'
  process.env.WAHA_HMAC_SEGREDO = 'segredo-de-teste'
}
const desconfigurar = () => { delete process.env.WAHA_URL }

beforeAll(async () => {
  process.env.DEV_TENANT_HEADER = 'on'
  process.env.CREDENCIAL_CHAVE ??= 'chave-de-teste-com-mais-de-32-caracteres-aqui'
  await dono`INSERT INTO plano (id, codigo, nome) VALUES (${PLANO}, 'plano-canais-waha', 'Pro') ON CONFLICT DO NOTHING`
  await dono`INSERT INTO perfil_vertical_modelo (id, codigo, nome) VALUES (${MODELO}, 'modelo-canais-waha', 'Varejo') ON CONFLICT DO NOTHING`
  for (const [tenant, perfil, nome] of [[T, PV, 'Loja'], [T2, PV2, 'Vizinha']] as const) {
    await dono.begin(async (tx) => {
      await tx`SET CONSTRAINTS ALL DEFERRED`
      await tx`INSERT INTO tenant (id, nome, plano_id, perfil_vertical_id) VALUES (${tenant}, ${nome}, ${PLANO}, ${perfil}) ON CONFLICT DO NOTHING`
      await tx`INSERT INTO perfil_vertical (tenant_id, id, modelo_id, nome) VALUES (${tenant}, ${perfil}, ${MODELO}, 'Varejo') ON CONFLICT DO NOTHING`
    })
  }
  await dono`INSERT INTO canal_conectado (tenant_id, id, tipo, provedor, nome_amigavel, estado, credenciais_cifradas) VALUES
    (${T}, ${LEGADO}, 'whatsapp_nao_oficial', 'plugzapi', 'Legado', 'conectado', ${cifrar({ instancia: 'i', token: 't' })}),
    (${T2}, ${CANAL_T2}, 'whatsapp_nao_oficial', 'waha', 'Vizinha', 'conectando',
     ${cifrar({ canalId: CANAL_T2, sessao: sessaoDoCanal(CANAL_T2) })})
    ON CONFLICT DO NOTHING`
  app = await criarApp(); await app.ready()
})

beforeEach(configurar)

afterAll(async () => {
  for (const t of [T, T2]) {
    await dono`DELETE FROM auditoria WHERE tenant_id = ${t}`
    await dono`DELETE FROM usuario_filial WHERE tenant_id = ${t}`
    await dono`DELETE FROM canal_conectado WHERE tenant_id = ${t}`
    await dono`DELETE FROM usuario WHERE tenant_id = ${t}`
  }
  await dono`UPDATE tenant SET perfil_vertical_id = NULL WHERE id IN (${T}, ${T2})`
  await dono`DELETE FROM perfil_vertical WHERE tenant_id IN (${T}, ${T2})`
  await dono`DELETE FROM tenant WHERE id IN (${T}, ${T2})`
  await dono`DELETE FROM plano WHERE id = ${PLANO}`
  await dono`DELETE FROM perfil_vertical_modelo WHERE id = ${MODELO}`
  await app.close(); await encerrarBanco(); await dono.end()
})

describe('Catálogo — o WAHA só é oferecido onde funciona', () => {
  it('dado o serviço configurado, então aparece SEM campo de credencial e com o aviso de risco', async () => {
    const lista = (await chamar('GET', '/v1/canais/provedores')).json() as
      { codigo: string; aviso: string | null; esquemaCredencial: { campos: unknown[] }; capacidades: { riscoBanimento: boolean } }[]
    const waha = lista.find((p) => p.codigo === 'waha')!
    expect(waha.esquemaCredencial.campos).toEqual([])
    expect(waha.capacidades.riscoBanimento).toBe(true)
    expect(waha.aviso).toContain('BANIMENTO')
    // ⚠️ É o primeiro não-oficial da lista: o caminho padrão.
    expect(lista.filter((p) => p.codigo === 'waha' || p.codigo === 'plugzapi').map((p) => p.codigo)).toEqual(['waha', 'plugzapi'])
  })

  it('⚠️ sem o serviço configurado, não aparece — e o cadastro recusa com motivo', async () => {
    desconfigurar()
    const lista = (await chamar('GET', '/v1/canais/provedores')).json() as { codigo: string }[]
    expect(lista.some((p) => p.codigo === 'waha')).toBe(false)
    const r = await chamar('POST', '/v1/canais', { provedor: 'waha', nomeAmigavel: 'Loja' })
    expect([r.statusCode, (r.json() as { erro: string }).erro]).toEqual([422, 'canal.provedor_indisponivel'])
  })
})

describe('Cadastro de número WAHA', () => {
  it('dado só o nome, então cria o canal com a sessão derivada do id — ninguém digita credencial', async () => {
    const r = await chamar('POST', '/v1/canais', { provedor: 'waha', nomeAmigavel: 'Loja Centro' })
    expect(r.statusCode).toBe(201)
    const { id } = r.json() as { id: string }
    const [c] = await dono<{ tenant_id: string; tipo: string; estado: string; credenciais_cifradas: Buffer }[]>`
      SELECT tenant_id, tipo, estado, credenciais_cifradas FROM canal_conectado WHERE id = ${id}`
    expect([c!.tenant_id, c!.tipo, c!.estado]).toEqual([T, 'whatsapp_nao_oficial', 'conectando'])
    expect(decifrar(Buffer.from(c!.credenciais_cifradas))).toEqual({ canalId: id, sessao: sessaoDoCanal(id) })
  })

  it('⚠️ campo de credencial vindo do cliente é recusado (a sessão não é escolha de quem chama)', async () => {
    const r = await chamar('POST', '/v1/canais', {
      provedor: 'waha', nomeAmigavel: 'Loja', credencial: { sessao: sessaoDoCanal(CANAL_T2) },
    })
    expect([r.statusCode, (r.json() as { erro: string }).erro]).toEqual([422, 'canal.credencial_invalida'])
  })

  it('remover o número responde mesmo com o serviço fora (encerrar a sessão é best-effort)', async () => {
    const { id } = (await chamar('POST', '/v1/canais', { provedor: 'waha', nomeAmigavel: 'Temporário' })).json() as { id: string }
    const r = await chamar('DELETE', `/v1/canais/${id}`)
    expect([r.statusCode, (r.json() as { estado: string }).estado]).toEqual([200, 'removido'])
  })
})

describe('Código de pareamento — alternativa ao QR', () => {
  it('telefone inválido → 422 no campo', async () => {
    const r = await chamar('POST', `/v1/canais/${LEGADO}/codigo-pareamento`, { telefone: '123' })
    expect(r.statusCode).toBe(422)
    expect(r.json()).toMatchObject({ erro: 'pareamento.telefone_invalido', detalhe: { campo: 'telefone' } })
  })

  it('provedor que só pareia por QR → 409 com o motivo nomeado', async () => {
    const r = await chamar('POST', `/v1/canais/${LEGADO}/codigo-pareamento`, { telefone: '5585999990000' })
    expect([r.statusCode, (r.json() as { erro: string }).erro]).toEqual([409, 'pareamento.sem_codigo'])
  })

  it('serviço fora → 409 tipificado, não 500', async () => {
    const { id } = (await chamar('POST', '/v1/canais', { provedor: 'waha', nomeAmigavel: 'Loja 2' })).json() as { id: string }
    const r = await chamar('POST', `/v1/canais/${id}/codigo-pareamento`, { telefone: '5585999990000' })
    expect([r.statusCode, (r.json() as { erro: string }).erro]).toEqual([409, 'pareamento.indisponivel'])
  })

  it('⚠️ canal de OUTRO tenant: 404 (RLS) — nunca o código do vizinho', async () => {
    const r = await chamar('POST', `/v1/canais/${CANAL_T2}/codigo-pareamento`, { telefone: '5585999990000' })
    expect(r.statusCode).toBe(404)
  })

  it('⚠️ quem não é admin recebe 403 antes de qualquer leitura do canal', async () => {
    const [dev] = await dono<{ id: string }[]>`SELECT id FROM usuario WHERE tenant_id = ${T} AND cognito_sub = ${`dev-${T}`}`
    const ADMIN = 'b3a42000-6666-4000-8000-000000000001'
    await dono`INSERT INTO usuario (tenant_id, id, cognito_sub, nome, email)
               VALUES (${T}, ${ADMIN}, 'sub-admin-canais-waha', 'Ada', 'ada@waha.test') ON CONFLICT DO NOTHING`
    for (const [u, p] of [[ADMIN, 'admin'], [dev!.id, 'gestor']] as const) {
      await dono`INSERT INTO usuario_filial (tenant_id, usuario_id, filial_id, papel) VALUES (${T}, ${u}, NULL, ${p})
                 ON CONFLICT (tenant_id, usuario_id) WHERE filial_id IS NULL DO UPDATE SET papel = EXCLUDED.papel`
    }
    const r = await chamar('POST', `/v1/canais/${LEGADO}/codigo-pareamento`, { telefone: '5585999990000' })
    expect(r.statusCode).toBe(403)
  })
})

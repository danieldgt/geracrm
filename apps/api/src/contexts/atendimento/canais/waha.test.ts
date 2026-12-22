import { describe, it, expect } from 'vitest'
import {
  CanalWaha, chaveHmacDoCanal, credencialWaha, idNu, lerConfigWaha, parseWebhookWaha, sessaoDoCanal,
  verificarAssinaturaWaha, PREFIXO_MIDIA_WAHA, type ConfigWaha,
} from './waha.js'

/**
 * Adaptador WAHA (ADR-035). O serviço é mockado PELO CONTRATO: as respostas de
 * erro (401, 404, 422), o envelope do webhook, o `session.status` e a
 * assinatura são cópias do que o WAHA 2026.11.1 (GOWS) devolveu de verdade.
 * ⚠️ `message`, `message.ack` e a resposta do `sendText` seguem o código-fonte
 * do WAHA — a validação ao vivo com número pareado ainda fecha esses três.
 */
const CANAL = 'b3a40000-5555-4000-8000-000000000001'
const SESSAO = 'geracrm_b3a4000055554000800000000000000' + '1'
const config: ConfigWaha = {
  base: 'http://waha.interno:3000', chave: 'chave-api', webhookBase: 'http://api.interno:8080', hmacSegredo: 'segredo-hmac',
}
const cred = credencialWaha(CANAL)

interface Chamada { metodo: string; caminho: string; corpo: Record<string, unknown> | null; cabecalhos: Record<string, string> }
type Resposta = { status: number; corpo?: unknown } | 'pendura'

/** Um WAHA de mentira: responde por rota e guarda o que recebeu. */
function wahaFalso(rotas: (c: Chamada) => Resposta) {
  const chamadas: Chamada[] = []
  const buscar = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url))
    const c: Chamada = {
      metodo: init?.method ?? 'GET', caminho: `${u.pathname}${u.search}`,
      corpo: init?.body ? JSON.parse(init.body as string) as Record<string, unknown> : null,
      cabecalhos: (init?.headers ?? {}) as Record<string, string>,
    }
    chamadas.push(c)
    const r = rotas(c)
    if (r === 'pendura') {
      return new Promise<Response>((_, rej) => {
        init?.signal?.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })))
      })
    }
    return new Response(JSON.stringify(r.corpo ?? {}), { status: r.status, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
  return { buscar, chamadas }
}

const sessaoEm = (status: string, cfg: unknown = {}) => ({ status: 200, corpo: { name: SESSAO, status, config: cfg } })
// Respostas REAIS do serviço.
const NAO_AUTORIZADO = { status: 401, corpo: { message: 'Unauthorized', statusCode: 401 } }
const SESSAO_INEXISTENTE = { status: 404, corpo: { message: 'Session not found', error: 'Not Found', statusCode: 404 } }

const canalCom = (rotas: (c: Chamada) => Resposta, timeoutMs = 15_000) => {
  const w = wahaFalso(rotas)
  return { canal: new CanalWaha(cred, config, { buscar: w.buscar, timeoutMs, esperar: async () => {} }), chamadas: w.chamadas }
}

describe('WAHA — configuração e identidade do canal', () => {
  it('a sessão é derivada do canal, e a credencial só carrega isso', () => {
    expect(sessaoDoCanal(CANAL)).toBe(SESSAO)
    expect(cred).toEqual({ canalId: CANAL, sessao: SESSAO })
  })

  it('faltando qualquer variável, o WAHA está "não configurado"', () => {
    const completo = { WAHA_URL: 'http://w:3000/', WAHA_CHAVE: 'k', WAHA_WEBHOOK_BASE: 'http://a:1/', WAHA_HMAC_SEGREDO: 's' }
    expect(lerConfigWaha(completo)).toEqual({ base: 'http://w:3000', chave: 'k', webhookBase: 'http://a:1', hmacSegredo: 's' })
    for (const falta of Object.keys(completo)) {
      expect(lerConfigWaha({ ...completo, [falta]: ' ' })).toBeNull()
    }
  })

  it('sem configuração, o envio recusa TIPIFICADO (não lança)', async () => {
    const canal = new CanalWaha(cred, null)
    expect(await canal.enviarTexto('5585999990000', 'oi')).toMatchObject({ ok: false, motivo: 'indisponivel' })
    expect(await canal.qrCode()).toMatchObject({ ok: false })
  })

  it('declara capacidades de canal NÃO-oficial, com o risco de banimento', () => {
    const canal = new CanalWaha(cred, config)
    expect(canal.tipo).toBe('whatsapp_nao_oficial')
    expect(canal.capacidades).toMatchObject({ janela24h: false, riscoBanimento: true, sessaoPodeCair: true, textoLivreSempre: true })
  })
})

describe('WAHA — assinatura do webhook', () => {
  // Evento e assinatura REAIS, capturados do serviço com a chave `chave-de-teste`.
  const corpo = '{"id":"evt_01maff4nhqx0mp6njzazh1nmgs","timestamp":1797963011639,"event":"session.status","session":"sonda","me":null,"payload":{"name":"sonda","status":"STARTING","statuses":[{"status":"STARTING","timestamp":1797963011639}],"data":null},"engine":"GOWS","environment":{"version":"2026.11.1","engine":"GOWS","tier":"CORE","browser":null,"platform":"linux/x64","worker":{"id":null}}}'
  const assinatura = '08d4ecb1c7c189d00c77bd73bd3ba2be634ddad709c085ec4baa7c6a4e766cee3b050005d114b310ca94c0ab104d866a6eab01b41456d5860dee0ff3a0c7d50e'

  it('aceita a assinatura real do serviço', () => {
    expect(verificarAssinaturaWaha(Buffer.from(corpo), assinatura, 'chave-de-teste')).toBe(true)
  })

  it('recusa chave errada, corpo alterado, assinatura ausente ou malformada', () => {
    expect(verificarAssinaturaWaha(Buffer.from(corpo), assinatura, 'outra-chave')).toBe(false)
    expect(verificarAssinaturaWaha(Buffer.from(corpo.replace('sonda', 'outra')), assinatura, 'chave-de-teste')).toBe(false)
    expect(verificarAssinaturaWaha(Buffer.from(corpo), undefined, 'chave-de-teste')).toBe(false)
    expect(verificarAssinaturaWaha(Buffer.from(corpo), 'nao-e-hex', 'chave-de-teste')).toBe(false)
  })

  it('⚠️ a chave é POR CANAL: a de um canal não assina para outro', () => {
    const outro = 'b3a40000-5555-4000-8000-000000000002'
    expect(chaveHmacDoCanal('s', CANAL)).not.toBe(chaveHmacDoCanal('s', outro))
    expect(chaveHmacDoCanal('s', CANAL)).toBe(chaveHmacDoCanal('s', CANAL.toUpperCase()))
  })
})

describe('parseWebhookWaha', () => {
  const envelope = (event: string, payload: Record<string, unknown>) => ({
    id: 'evt_x', timestamp: 1_797_963_011_639, event, session: SESSAO, me: null, payload, engine: 'GOWS',
  })
  const mensagem = (over: Record<string, unknown> = {}) => envelope('message', {
    id: 'false_5585999990000@c.us_3EB0AAAA1111', timestamp: 1_797_963_000, from: '5585999990000@c.us', fromMe: false,
    source: 'app', to: null, body: 'Oi, tem a camisa gola V?', hasMedia: false, ack: 1,
    _data: { Info: { PushName: 'Maria Cliente' } }, ...over,
  })

  it('session.status WORKING → conectou', () => {
    expect(parseWebhookWaha(envelope('session.status', { name: SESSAO, status: 'WORKING', data: null })))
      .toEqual({ tipo: 'conexao', conectado: true })
  })

  it('session.status FAILED com LoggedOut → caiu, com a ação no detalhe', () => {
    const e = parseWebhookWaha(envelope('session.status', { status: 'FAILED', data: { reason: { event: 'LoggedOut' } } }))
    expect(e).toMatchObject({ tipo: 'conexao', conectado: false })
    expect((e as { detalhe: string }).detalhe).toContain('QR')
  })

  it('STARTING e SCAN_QR_CODE são passagem, não desfecho (payload real)', () => {
    for (const status of ['STARTING', 'SCAN_QR_CODE']) {
      expect(parseWebhookWaha(envelope('session.status', { name: 'sonda', status, statuses: [], data: null })).tipo).toBe('ignorado')
    }
  })

  it('mensagem de texto de um telefone vira mensagem entrante, com o id NU', () => {
    const e = parseWebhookWaha(mensagem())
    expect(e).toEqual({
      tipo: 'mensagem_entrante',
      mensagem: {
        deE164: '5585999990000', idExterno: '3EB0AAAA1111', recebidaEm: new Date(1_797_963_000_000),
        nomeRemetente: 'Maria Cliente', tipo: 'texto', texto: 'Oi, tem a camisa gola V?',
      },
    })
  })

  it('remetente @lid com o telefone no SenderAlt resolve sem rede', () => {
    const e = parseWebhookWaha(mensagem({
      from: '111222333444@lid', id: 'false_111222333444@lid_3EB0BBBB',
      _data: { Info: { SenderAlt: '5585999990000:7@s.whatsapp.net' } },
    }))
    expect(e).toMatchObject({ tipo: 'mensagem_entrante', mensagem: { deE164: '5585999990000', idExterno: '3EB0BBBB' } })
  })

  it('remetente @lid sem telefone pede resolução — e monta a mensagem depois', () => {
    const e = parseWebhookWaha(mensagem({ from: '111222333444@lid', _data: {} }))
    expect(e.tipo).toBe('mensagem_de_lid')
    if (e.tipo !== 'mensagem_de_lid') return
    expect(e.lid).toBe('111222333444@lid')
    expect(e.montar('5585988887777')).toMatchObject({ deE164: '5585988887777', tipo: 'texto' })
  })

  it('imagem e áudio guardam só o CAMINHO do arquivo, atrás do prefixo do adaptador', () => {
    const img = parseWebhookWaha(mensagem({
      body: 'olha essa', hasMedia: true,
      media: { url: 'http://localhost:3000/api/files/geracrm_x/3EB0.jpg', mimetype: 'image/jpeg', filename: null },
    }))
    expect(img).toMatchObject({
      tipo: 'mensagem_entrante',
      mensagem: { tipo: 'imagem', texto: 'olha essa', mime: 'image/jpeg', midiaUrl: `${PREFIXO_MIDIA_WAHA}/api/files/geracrm_x/3EB0.jpg` },
    })
    const aud = parseWebhookWaha(mensagem({
      body: '', hasMedia: true, media: { url: 'http://localhost:3000/api/files/geracrm_x/3EB0.oga', mimetype: 'audio/ogg; codecs=opus' },
    }))
    expect(aud).toMatchObject({ tipo: 'mensagem_entrante', mensagem: { tipo: 'audio' } })
  })

  it('⚠️ URL de mídia fora de /api/files não vira referência (nada de buscar endereço arbitrário)', () => {
    const e = parseWebhookWaha(mensagem({ body: '', hasMedia: true, media: { url: 'http://outro.host/segredo', mimetype: 'image/png' } }))
    expect(e.tipo).toBe('ignorado')
  })

  it('mensagem própria, de grupo, de canal e evento desconhecido são ignorados com motivo', () => {
    expect(parseWebhookWaha(mensagem({ fromMe: true })).tipo).toBe('ignorado')
    expect(parseWebhookWaha(mensagem({ from: '120363000000000000@g.us' })).tipo).toBe('ignorado')
    expect(parseWebhookWaha(mensagem({ from: 'status@broadcast' })).tipo).toBe('ignorado')
    expect(parseWebhookWaha(envelope('presence.update', {})).tipo).toBe('ignorado')
    expect(parseWebhookWaha(null).tipo).toBe('ignorado')
  })

  it('recibo: 1 enviada, 2 entregue, 3 e 4 lida — com o mesmo id nu do envio', () => {
    const recibo = (ack: number) => parseWebhookWaha(envelope('message.ack', {
      id: 'true_5585999990000@c.us_3EB0CCCC', from: '5585999990000@c.us', fromMe: true, ack,
    }))
    expect(recibo(1)).toEqual({ tipo: 'status_mensagem', idExterno: '3EB0CCCC', status: 'enviada' })
    expect(recibo(2)).toMatchObject({ status: 'entregue' })
    expect(recibo(3)).toMatchObject({ status: 'lida' })
    expect(recibo(4)).toMatchObject({ status: 'lida' })
    expect(recibo(0).tipo).toBe('ignorado')
    expect(recibo(-1).tipo).toBe('ignorado')
  })

  it('idNu aceita o id serializado, o id solto e o objeto', () => {
    expect(idNu('true_5585@c.us_ABC')).toBe('ABC')
    expect(idNu('ABC')).toBe('ABC')
    expect(idNu({ _serialized: 'false_1@lid_XYZ' })).toBe('XYZ')
    expect(idNu(undefined)).toBe('')
  })
})

describe('CanalWaha — envio', () => {
  const existe = { status: 200, corpo: { numberExists: true, chatId: '558599990000@c.us' } }

  it('pergunta o chat ao WhatsApp e envia para ELE (nono dígito), devolvendo o id nu', async () => {
    const { canal, chamadas } = canalCom((c) =>
      c.caminho.startsWith('/api/contacts/check-exists') ? existe
        : { status: 201, corpo: { id: 'true_558599990000@c.us_3EB0DDDD', _data: {} } })
    expect(await canal.enviarTexto('+5585999990000', 'oi')).toEqual({ ok: true, idExterno: '3EB0DDDD' })
    expect(chamadas[0]!.caminho).toBe(`/api/contacts/check-exists?phone=5585999990000&session=${SESSAO}`)
    expect(chamadas[1]).toMatchObject({
      metodo: 'POST', caminho: '/api/sendText', corpo: { session: SESSAO, chatId: '558599990000@c.us', text: 'oi' },
    })
    expect(chamadas[1]!.cabecalhos['x-api-key']).toBe('chave-api')
  })

  it('⚠️ número sem WhatsApp → destino_invalido, e nada é enviado', async () => {
    const { canal, chamadas } = canalCom(() => ({ status: 200, corpo: { numberExists: false } }))
    expect(await canal.enviarTexto('5585000000000', 'oi')).toEqual({ ok: false, motivo: 'destino_invalido' })
    expect(chamadas).toHaveLength(1)
  })

  it('⚠️ sessão não pareada PENDURA o envio (medido): vira canal_desconectado, não "indisponível"', async () => {
    const { canal } = canalCom((c) =>
      c.caminho.startsWith('/api/sessions/') ? sessaoEm('SCAN_QR_CODE') : 'pendura', 30)
    expect(await canal.enviarTexto('5585999990000', 'oi'))
      .toMatchObject({ ok: false, motivo: 'canal_desconectado', detalhe: 'aguardando a leitura do QR' })
  })

  it('sessão que nem existe (404 real) → canal_desconectado', async () => {
    const { canal } = canalCom(() => SESSAO_INEXISTENTE)
    expect(await canal.enviarTexto('5585999990000', 'oi')).toMatchObject({ ok: false, motivo: 'canal_desconectado' })
  })

  it('chave recusada (401 real) → credencial_invalida', async () => {
    const { canal } = canalCom(() => NAO_AUTORIZADO)
    expect(await canal.enviarTexto('5585999990000', 'oi')).toMatchObject({ ok: false, motivo: 'credencial_invalida' })
  })

  it('serviço fora com a sessão de pé → indisponivel (a ação é esperar)', async () => {
    const { canal } = canalCom((c) =>
      c.caminho.startsWith('/api/sessions/') ? sessaoEm('WORKING')
        : c.caminho.startsWith('/api/contacts') ? existe : { status: 503, corpo: {} })
    expect(await canal.enviarTexto('5585999990000', 'oi')).toMatchObject({ ok: false, motivo: 'indisponivel' })
  })

  it('imagem em data URL vai como base64; áudio pede conversão para voz', async () => {
    const { canal, chamadas } = canalCom((c) =>
      c.caminho.startsWith('/api/contacts') ? existe : { status: 201, corpo: { id: 'true_x@c.us_ID1' } })
    await canal.enviarImagem('5585999990000', 'data:image/png;base64,QUJD', 'legenda')
    await canal.enviarAudio('5585999990000', 'https://bucket/a.mp3')
    expect(chamadas[1]).toMatchObject({
      caminho: '/api/sendImage', corpo: { caption: 'legenda', file: { mimetype: 'image/png', data: 'QUJD' } },
    })
    expect(chamadas[3]).toMatchObject({ caminho: '/api/sendVoice', corpo: { convert: true, file: { url: 'https://bucket/a.mp3' } } })
  })
})

describe('CanalWaha — conexão e pareamento', () => {
  it('WORKING → conectado; aguardando QR → desconectado com o motivo', async () => {
    expect(await canalCom(() => sessaoEm('WORKING')).canal.verificarConexao()).toEqual({ conectado: true })
    expect(await canalCom(() => sessaoEm('SCAN_QR_CODE')).canal.verificarConexao())
      .toEqual({ conectado: false, detalhe: 'aguardando a leitura do QR' })
    expect(await canalCom(() => SESSAO_INEXISTENTE).canal.verificarConexao()).toMatchObject({ conectado: false })
  })

  it('⚠️ sessão PARADA é religada na própria verificação (continua pareada)', async () => {
    const { canal, chamadas } = canalCom((c) => c.metodo === 'GET' ? sessaoEm('STOPPED') : { status: 201, corpo: {} })
    expect(await canal.verificarConexao()).toMatchObject({ conectado: false })
    expect(chamadas[1]).toMatchObject({ metodo: 'POST', caminho: `/api/sessions/${SESSAO}/start` })
  })

  it('⚠️ serviço sem resposta LANÇA: o vigia não carimba nem abre alerta por engano', async () => {
    await expect(canalCom(() => ({ status: 502, corpo: {} })).canal.verificarConexao()).rejects.toThrow()
    await expect(canalCom(() => 'pendura', 30).canal.verificarConexao()).rejects.toThrow()
  })

  it('primeiro QR: cria a sessão com o webhook assinado deste canal e devolve a imagem', async () => {
    let criada = false
    const { canal, chamadas } = canalCom((c) => {
      if (c.metodo === 'POST' && c.caminho === '/api/sessions') { criada = true; return { status: 201, corpo: { name: SESSAO, status: 'STARTING' } } }
      if (c.caminho === `/api/${SESSAO}/auth/qr`) return { status: 200, corpo: { mimetype: 'image/png', data: 'iVBORw0KGgo' } }
      return criada ? sessaoEm('SCAN_QR_CODE') : SESSAO_INEXISTENTE
    })
    expect(await canal.qrCode()).toEqual({ ok: true, imagemDataUrl: 'data:image/png;base64,iVBORw0KGgo' })
    const criacao = chamadas.find((c) => c.metodo === 'POST' && c.caminho === '/api/sessions')!
    expect(criacao.corpo).toMatchObject({
      name: SESSAO, start: true,
      config: { webhooks: [{
        url: `http://api.interno:8080/webhooks/waha/${CANAL}`,
        events: ['message', 'message.ack', 'session.status'],
        hmac: { key: chaveHmacDoCanal('segredo-hmac', CANAL) },
      }] },
    })
  })

  it('sessão já conectada não devolve QR — e isso não é erro de rede', async () => {
    expect(await canalCom(() => sessaoEm('WORKING')).canal.qrCode()).toEqual({ ok: false, motivo: 'este número já está conectado' })
  })

  it('sessão que falhou é reiniciada; webhook desatualizado é corrigido antes', async () => {
    let reiniciada = false
    const { canal, chamadas } = canalCom((c) => {
      if (c.caminho.endsWith('/restart')) { reiniciada = true; return { status: 201, corpo: {} } }
      if (c.metodo === 'PUT') return { status: 200, corpo: {} }
      if (c.caminho.endsWith('/auth/qr')) return { status: 200, corpo: { mimetype: 'image/png', data: 'QQ' } }
      return sessaoEm(reiniciada ? 'SCAN_QR_CODE' : 'FAILED', { webhooks: [{ url: 'http://endereco-antigo/webhooks/waha/x' }] })
    })
    expect(await canal.qrCode()).toMatchObject({ ok: true })
    expect(chamadas.map((c) => `${c.metodo} ${c.caminho}`)).toEqual(expect.arrayContaining([
      `PUT /api/sessions/${SESSAO}`, `POST /api/sessions/${SESSAO}/restart`,
    ]))
  })

  it('código de pareamento: prepara a sessão e devolve o código', async () => {
    const { canal, chamadas } = canalCom((c) =>
      c.caminho.endsWith('/auth/request-code') ? { status: 200, corpo: { code: 'ABCD-EFGH' } } : sessaoEm('SCAN_QR_CODE'))
    expect(await canal.codigoPareamento('+55 (85) 99999-0000')).toEqual({ ok: true, codigo: 'ABCD-EFGH' })
    expect(chamadas.at(-1)!.corpo).toEqual({ phoneNumber: '5585999990000' })
  })

  it('código de pareamento recusado pelo WhatsApp (500 real) → motivo que aponta o QR', async () => {
    const { canal } = canalCom((c) => c.caminho.endsWith('/auth/request-code')
      ? { status: 500, corpo: { statusCode: 500, exception: { message: '2 UNKNOWN: phone number too short' } } }
      : sessaoEm('SCAN_QR_CODE'))
    const r = await canal.codigoPareamento('5585999990000')
    expect(r).toMatchObject({ ok: false })
    expect(await canal.codigoPareamento('123')).toMatchObject({ ok: false })
  })

  it('encerrar desconecta o aparelho e apaga a sessão — sem lançar se o serviço cair', async () => {
    const { canal, chamadas } = canalCom(() => ({ status: 200, corpo: {} }))
    await canal.encerrar()
    expect(chamadas.map((c) => `${c.metodo} ${c.caminho}`)).toEqual([
      `POST /api/sessions/${SESSAO}/logout`, `DELETE /api/sessions/${SESSAO}`,
    ])
    await expect(canalCom(() => 'pendura', 20).canal.encerrar()).resolves.toBeUndefined()
  })

  it('telefone do @lid: resolve, e distingue "não sei" de "não consegui perguntar"', async () => {
    const com = (r: Resposta) => canalCom(() => r).canal.telefoneDoLid('111@lid')
    expect(await com({ status: 200, corpo: { lid: '111@lid', pn: '5585999990000@c.us' } })).toEqual({ ok: true, telefone: '5585999990000' })
    expect(await com({ status: 200, corpo: { lid: '111@lid', pn: null } })).toEqual({ ok: true, telefone: null })
    expect(await com({ status: 503, corpo: {} })).toEqual({ ok: false })
  })
})

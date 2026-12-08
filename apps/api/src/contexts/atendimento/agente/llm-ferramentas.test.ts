import { describe, it, expect, vi } from 'vitest'
import { LlmOpenRouterFerramentas, interpretarSaida, urlCloudflare } from './openrouter-ferramentas.js'
import { paraMensagens } from './claude-ferramentas.js'
import { faltaParaLlmFerramentas, llmFerramentasDoAmbiente } from './fabrica-ferramentas.js'
import type { PedidoDeLaco } from './porta-llm.js'

/** Os adaptadores com laço: fio, rodadas, mapeamento de erro — com fetch falso. */
const pedidoBase = (executar: PedidoDeLaco['executar']): PedidoDeLaco => ({
  sistema: [{ texto: 'global', cachear: true }, { texto: 'tenant', cachear: true }],
  mensagens: [{ papel: 'cliente', texto: 'tem camiseta?' }, { papel: 'operador', texto: 'agora: 10h' }],
  ferramentas: [{ nome: 'catalogo_buscar', descricao: 'busca', esquema: { type: 'object', properties: { consulta: { type: 'string' } }, required: ['consulta'], additionalProperties: false } }],
  executar,
  esquemaSaida: { type: 'object', properties: { mensagens: { type: 'array' }, confianca: { type: 'number' } }, required: ['mensagens', 'confianca'] },
  limites: { maxRodadas: 4, maxTokensSaida: 800, prazoMs: 5000 },
})

/** Pedido sem ferramentas (juiz, extração): o JSON vai desde a 1ª chamada. */
const semFerramentas = (executar: PedidoDeLaco['executar']): PedidoDeLaco => ({ ...pedidoBase(executar), ferramentas: [] })

function fetchDeRespostas(respostas: unknown[], capturar: Record<string, unknown>[] = []): typeof fetch {
  let i = 0
  return (async (_url: unknown, init?: RequestInit) => {
    capturar.push(JSON.parse(String(init?.body)))
    const r = respostas[i++]
    if (r instanceof Response) return r
    return new Response(JSON.stringify(r), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch
}

describe('OpenRouter com ferramentas', () => {
  it('roda uma rodada de ferramenta e devolve a saída JSON final, com rastro e uso', async () => {
    const corpos: Record<string, unknown>[] = []
    const llm = new LlmOpenRouterFerramentas({ apiKey: 'k', modelos: ['a/x', 'b/y'], buscar: fetchDeRespostas([
      { model: 'a/x', usage: { prompt_tokens: 100, completion_tokens: 10 }, choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'catalogo_buscar', arguments: '{"consulta":"camiseta"}' } }] } }] },
      { model: 'a/x', usage: { prompt_tokens: 150, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 50 } }, choices: [{ finish_reason: 'stop', message: { content: '{"mensagens":["Temos!"],"confianca":0.9}' } }] },
    ], corpos) })
    const executadas: string[] = []
    const r = await llm.rodar(pedidoBase(async (nome) => { executadas.push(nome); return { ok: true, saida: { itens: [] } } }))
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.saida).toEqual({ mensagens: ['Temos!'], confianca: 0.9 })
    expect(executadas).toEqual(['catalogo_buscar'])
    expect(r.rastro.chamadas[0]).toMatchObject({ nome: 'catalogo_buscar', entrada: { consulta: 'camiseta' } })
    expect(r.rastro.uso).toEqual({ entrada: 250, saida: 30, cacheLeitura: 50, cacheEscrita: 0 })
    expect(r.rastro.rodadas).toBe(2)
    // O fio: models (cadeia), tools strict, operador como system — e SEM response_format enquanto
    // há ferramenta (ver "dois tempos" abaixo). JSON já estruturado não gasta chamada extra.
    expect(corpos).toHaveLength(2)
    expect(corpos[0]).toMatchObject({ model: 'a/x', models: ['a/x', 'b/y'], route: 'fallback' })
    expect(corpos[0]!['response_format']).toBeUndefined()
    expect((corpos[0]!['tools'] as { function: { strict: boolean } }[])[0]!.function.strict).toBe(true)
    const msgs = corpos[0]!['messages'] as { role: string; content: string }[]
    expect(msgs[0]!.role).toBe('system')
    expect(msgs[msgs.length - 1]).toMatchObject({ role: 'system', content: 'agora: 10h' })
    // Segunda chamada leva o tool result embrulhado em dados_externos.
    const msgs2 = corpos[1]!['messages'] as { role: string; content: string }[]
    expect(msgs2.find((m) => m.role === 'tool')?.content).toContain('<dados_externos>')
  })

  it('mapeia 401 → credencial_invalida, 402 → limite_de_custo, 429 → limite_de_taxa, 503 → indisponivel', async () => {
    for (const [status, motivo] of [[401, 'credencial_invalida'], [402, 'limite_de_custo'], [429, 'limite_de_taxa'], [503, 'indisponivel']] as const) {
      // 429 e 503 são repetidos uma vez (ver "Repetição"): a repetição falha igual.
      const llm = new LlmOpenRouterFerramentas({ apiKey: 'k', modelos: ['a/x'], esperaRepeticaoMs: 0, buscar: fetchDeRespostas([new Response('erro', { status }), new Response('erro', { status })]) })
      const r = await llm.rodar(pedidoBase(async () => ({ ok: true, saida: {} })))
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.motivo).toBe(motivo)
    }
  })

  it('resposta que não é JSON (e o pedido de formato também não) vira UMA mensagem com confiança baixa', async () => {
    const llm = new LlmOpenRouterFerramentas({ apiKey: 'k', modelos: ['a/x'], buscar: fetchDeRespostas([
      { choices: [{ finish_reason: 'stop', message: { content: 'Olá! Temos sim.' } }] },
      { choices: [{ finish_reason: 'stop', message: { content: 'Olá! Temos sim, viu?' } }] },
    ]) })
    const r = await llm.rodar(pedidoBase(async () => ({ ok: true, saida: {} })))
    // Fica o texto que o modelo deu no laço — o pedido de formato não acrescentou estrutura.
    expect(r).toMatchObject({ ok: true, saida: { mensagens: ['Olá! Temos sim.'], confianca: 0.6 } })
  })

  it('no teto de rodadas pede a resposta final sem ferramentas (tool_choice none)', async () => {
    const corpos: Record<string, unknown>[] = []
    const chamada = { id: 'c', type: 'function', function: { name: 'catalogo_buscar', arguments: '{}' } }
    const llm = new LlmOpenRouterFerramentas({ apiKey: 'k', modelos: ['a/x'], buscar: fetchDeRespostas([
      { choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [chamada] } }] },
      { choices: [{ finish_reason: 'stop', message: { content: '{"mensagens":["ok"],"confianca":0.5}' } }] },
    ], corpos) })
    const p = { ...pedidoBase(async () => ({ ok: true, saida: {} })), limites: { maxRodadas: 2, maxTokensSaida: 100, prazoMs: 5000 } }
    const r = await llm.rodar(p)
    expect(r.ok).toBe(true)
    expect(corpos[1]!['tool_choice']).toBe('none')
    if (r.ok) expect(r.rastro.parouPor).toBe('max_rodadas')
  })
})

describe('OpenRouter — modelos gratuitos que não seguem o formato', () => {
  it('texto cru vira uma mensagem com confiança baixa; JSON com outro nome de campo é mapeado; cerca markdown é removida', () => {
    expect(interpretarSaida('Oi! Temos camisetas sim.')).toEqual({ mensagens: ['Oi! Temos camisetas sim.'], confianca: 0.6 })
    expect(interpretarSaida('```json\n{"resposta":"Temos sim","confianca":0.8}\n```')).toMatchObject({ mensagens: ['Temos sim'], confianca: 0.8 })
    expect(interpretarSaida('Claro: {"mensagens":["A","B"],"confianca":0.9} fim')).toMatchObject({ mensagens: ['A', 'B'], confianca: 0.9 })
    expect(interpretarSaida('   ')).toBeNull()
  })
  it('normaliza mensagens que vêm como objetos, nulos, string única ou "messages"; confiança em texto ou em %', () => {
    expect(interpretarSaida('{"mensagens":[{"texto":"Oi"},null,{"content":"Tudo bem?"}],"confianca":"0,8"}')).toMatchObject({ mensagens: ['Oi', 'Tudo bem?'], confianca: 0.8 })
    expect(interpretarSaida('{"mensagens":"Só uma","confianca":85}')).toMatchObject({ mensagens: ['Só uma'], confianca: 0.85 })
    expect(interpretarSaida('{"messages":["a","b","c","d"]}')).toMatchObject({ mensagens: ['a', 'b', 'c'], confianca: 0.7 })
    expect(interpretarSaida('["x","y"]')).toMatchObject({ mensagens: ['x', 'y'] })
  })
  it('slots: {} some; nulo, chave inventada e vazio caem fora; número vira texto', () => {
    expect(interpretarSaida('{"mensagens":["Oi"],"confianca":0.9,"slots":{}}')).not.toHaveProperty('slots')
    expect(interpretarSaida('{"mensagens":["Oi"],"confianca":0.9,"slots":{"tipoCompra":null,"cidade":" Fortaleza ","volume":120,"inventada":"x","prazo":""}}'))
      .toMatchObject({ slots: { cidade: 'Fortaleza', volume: '120' } })
    expect(interpretarSaida('{"mensagens":["Oi"],"confianca":0.9,"slots":"nenhum"}')).not.toHaveProperty('slots')
  })

  it('erro de gramática do fornecedor de trás (200 com `error`, "Unimplemented keys: propertyNames") desce o formato em vez de falhar', async () => {
    const corpos: Record<string, unknown>[] = []
    const llm = new LlmOpenRouterFerramentas({ apiKey: 'k', modelos: ['openrouter/free'], buscar: fetchDeRespostas([
      { error: { message: 'Upstream error from Nvidia: ValueError: Grammar error: Unimplemented keys: ["propertyNames"]', code: 502 } },
      { choices: [{ finish_reason: 'stop', message: { content: '{"mensagens":["Temos camisas sim"],"confianca":0.8,"slots":{}}' } }] },
    ], corpos) })
    const r = await llm.rodar(semFerramentas(async () => ({ ok: true, saida: {} })))
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.saida).toMatchObject({ mensagens: ['Temos camisas sim'], confianca: 0.8 })
      expect(r.rastro.rodadas).toBe(1)
    }
    expect((corpos[0]!['response_format'] as { type: string }).type).toBe('json_schema')
    expect((corpos[1]!['response_format'] as { type: string }).type).toBe('json_object')
  })

  it('400 por response_format desce para json_object e depois para nenhum, sem gastar rodada', async () => {
    const corpos: Record<string, unknown>[] = []
    const llm = new LlmOpenRouterFerramentas({ apiKey: 'k', modelos: ['x/free'], buscar: fetchDeRespostas([
      new Response('{"error":{"message":"response_format json_schema is not supported"}}', { status: 400 }),
      new Response('{"error":{"message":"response_format not supported by this model"}}', { status: 400 }),
      { choices: [{ finish_reason: 'stop', message: { content: 'Olá, posso ajudar?' } }] },
    ], corpos) })
    const r = await llm.rodar(semFerramentas(async () => ({ ok: true, saida: {} })))
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.saida).toEqual({ mensagens: ['Olá, posso ajudar?'], confianca: 0.6 })
      expect(r.rastro.rodadas).toBe(1)
    }
    expect((corpos[0]!['response_format'] as { type: string }).type).toBe('json_schema')
    expect((corpos[1]!['response_format'] as { type: string }).type).toBe('json_object')
    expect(corpos[2]!['response_format']).toBeUndefined()
    // O esquema também foi escrito no system, para o modelo que ignora o parâmetro.
    const sys = (corpos[2]!['messages'] as { role: string; content: string }[])[0]!
    expect(sys.content).toContain('formato_obrigatorio')
  })

  it('preset groq: URL do Groq, sem cadeia models e sem strict', async () => {
    const corpos: Record<string, unknown>[] = []
    const urls: string[] = []
    const buscar = (async (url: unknown, init?: RequestInit) => {
      urls.push(String(url)); corpos.push(JSON.parse(String(init?.body)))
      return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '{"mensagens":["ok"],"confianca":0.9}' } }] }), { status: 200 })
    }) as unknown as typeof fetch
    const llm = new LlmOpenRouterFerramentas({ preset: 'groq', apiKey: 'k', modelos: ['openai/gpt-oss-120b', 'outro'], buscar })
    expect(llm.nome).toBe('groq')
    const r = await llm.rodar(pedidoBase(async () => ({ ok: true, saida: {} })))
    expect(r.ok).toBe(true)
    expect(urls[0]).toContain('api.groq.com')
    expect(corpos[0]!['models']).toBeUndefined()
    expect((corpos[0]!['tools'] as { function: { strict?: boolean } }[])[0]!.function.strict).toBeUndefined()
  })

  it('preset cloudflare: URL da conta do Workers AI, sem cadeia models e sem strict', async () => {
    const urls: string[] = []
    const corpos: Record<string, unknown>[] = []
    const buscar = (async (url: unknown, init?: RequestInit) => {
      urls.push(String(url)); corpos.push(JSON.parse(String(init?.body)))
      return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '{"mensagens":["ok"],"confianca":0.9}' } }] }), { status: 200 })
    }) as unknown as typeof fetch
    const llm = new LlmOpenRouterFerramentas({ preset: 'cloudflare', url: urlCloudflare('conta 1'), apiKey: 'k', modelos: ['@cf/zai-org/glm-4.7-flash', 'outro'], buscar })
    expect(llm.nome).toBe('cloudflare')
    expect((await llm.rodar(pedidoBase(async () => ({ ok: true, saida: {} })))).ok).toBe(true)
    expect(urls[0]).toBe('https://api.cloudflare.com/client/v4/accounts/conta%201/ai/v1/chat/completions')
    expect(corpos[0]).toMatchObject({ model: '@cf/zai-org/glm-4.7-flash' })
    expect(corpos[0]!['models']).toBeUndefined()
    expect((corpos[0]!['tools'] as { function: { strict?: boolean } }[])[0]!.function.strict).toBeUndefined()
  })

  it('preset cloudflare sem URL é erro de montagem, não chamada para lugar nenhum', () => {
    expect(() => new LlmOpenRouterFerramentas({ preset: 'cloudflare', apiKey: 'k', modelos: ['m'] })).toThrow(/url/)
  })
})

/**
 * ⚠️ Medido em 2026-12-08 (docs/estudo-modelos-llm.md §0): com ferramentas E `json_schema` strict
 * na MESMA chamada, os gratuitos do OpenRouter respondem o JSON na hora ("vou verificar para você")
 * e nunca chamam ferramenta — 0/3 no Nemotron de produção. Em dois tempos, o mesmo modelo acertou 3/3.
 */
describe('Dois tempos: ferramentas primeiro, JSON depois', () => {
  const chamada = { id: 'c1', type: 'function', function: { name: 'catalogo_buscar', arguments: '{"consulta":"camiseta"}' } }
  const ferramenta = { choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [chamada] } }] }
  const texto = (t: string) => ({ choices: [{ finish_reason: 'stop', message: { content: t } }] })

  it('dado pedido com ferramentas, quando sai a 1ª chamada, então vai sem response_format', async () => {
    const corpos: Record<string, unknown>[] = []
    const llm = new LlmOpenRouterFerramentas({ apiKey: 'k', modelos: ['a/x'], buscar: fetchDeRespostas([
      ferramenta, texto('{"mensagens":["Temos!"],"confianca":0.9}'),
    ], corpos) })
    expect((await llm.rodar(pedidoBase(async () => ({ ok: true, saida: {} })))).ok).toBe(true)
    expect(corpos.map((c) => c['response_format'])).toEqual([undefined, undefined])
    expect(corpos.every((c) => Array.isArray(c['tools']))).toBe(true)
  })

  it('dado texto cru depois das ferramentas, quando o modelo para, então pede o JSON numa chamada sem ferramentas', async () => {
    const corpos: Record<string, unknown>[] = []
    const llm = new LlmOpenRouterFerramentas({ apiKey: 'k', modelos: ['a/x'], buscar: fetchDeRespostas([
      ferramenta,
      { usage: { prompt_tokens: 10, completion_tokens: 5 }, ...texto('Temos sim! A camiseta sai por R$ 39,90.') },
      { usage: { prompt_tokens: 20, completion_tokens: 7 }, ...texto('{"mensagens":["Temos sim!","A camiseta sai por R$ 39,90."],"confianca":0.9}') },
    ], corpos) })
    const r = await llm.rodar(pedidoBase(async () => ({ ok: true, saida: { itens: [] } })))
    expect(r).toMatchObject({ ok: true, saida: { mensagens: ['Temos sim!', 'A camiseta sai por R$ 39,90.'], confianca: 0.9 } })
    expect(corpos).toHaveLength(3)
    const final = corpos[2]!
    expect(final['tools']).toBeUndefined()
    expect(final['tool_choice']).toBeUndefined()
    expect((final['response_format'] as { type: string }).type).toBe('json_schema')
    // A conversa segue inteira: resultado da ferramenta, o texto do modelo e o pedido de formato.
    const msgs = final['messages'] as { role: string; content: string | null }[]
    expect(msgs.some((m) => m.role === 'tool')).toBe(true)
    expect(msgs.at(-2)).toEqual({ role: 'assistant', content: 'Temos sim! A camiseta sai por R$ 39,90.' })
    expect(msgs.at(-1)!.content).toContain('JSON')
    if (r.ok) {
      expect(r.rastro.rodadas).toBe(3)
      expect(r.rastro.uso.entrada).toBe(30)
      expect(r.rastro.chamadas).toHaveLength(1)
    }
  })

  it('dado o pedido de formato recusando json_schema, então desce para json_object sem perder o turno', async () => {
    const corpos: Record<string, unknown>[] = []
    const llm = new LlmOpenRouterFerramentas({ preset: 'groq', apiKey: 'k', modelos: ['openai/gpt-oss-120b'], buscar: fetchDeRespostas([
      texto('Bom dia! Já verifico.'),
      new Response('{"error":{"message":"invalid JSON schema for response_format: /required must include every key"}}', { status: 400 }),
      texto('{"mensagens":["Bom dia! Já verifico."],"confianca":0.8}'),
    ], corpos) })
    const r = await llm.rodar(pedidoBase(async () => ({ ok: true, saida: {} })))
    expect(r).toMatchObject({ ok: true, saida: { mensagens: ['Bom dia! Já verifico.'], confianca: 0.8 } })
    expect((corpos[1]!['response_format'] as { type: string }).type).toBe('json_schema')
    expect((corpos[2]!['response_format'] as { type: string }).type).toBe('json_object')
  })

  it('dado tool_use_failed do Groq (o modelo chamou uma ferramenta "json" que não existe), então pede o JSON sem ferramentas', async () => {
    const corpos: Record<string, unknown>[] = []
    const llm = new LlmOpenRouterFerramentas({ preset: 'groq', apiKey: 'k', modelos: ['openai/gpt-oss-120b'], buscar: fetchDeRespostas([
      ferramenta,
      new Response(JSON.stringify({ error: { message: "Tool call validation failed: attempted to call tool 'json' which was not in request.tools", type: 'invalid_request_error', code: 'tool_use_failed' } }), { status: 400 }),
      texto('{"mensagens":["Temos a camiseta."],"confianca":0.85}'),
    ], corpos) })
    const r = await llm.rodar(pedidoBase(async () => ({ ok: true, saida: { itens: [] } })))
    expect(r).toMatchObject({ ok: true, saida: { mensagens: ['Temos a camiseta.'], confianca: 0.85 } })
    expect(corpos[2]!['tools']).toBeUndefined()
    if (r.ok) expect(r.rastro.chamadas).toHaveLength(1)
  })

  it('dado 400 que não é de ferramenta nem de formato, então continua falhando como requisição inválida', async () => {
    const llm = new LlmOpenRouterFerramentas({ preset: 'groq', apiKey: 'k', modelos: ['m'], buscar: fetchDeRespostas([
      new Response(JSON.stringify({ error: { message: 'context too long', code: 'context_length_exceeded' } }), { status: 400 }),
    ]) })
    expect(await llm.rodar(pedidoBase(async () => ({ ok: true, saida: {} })))).toMatchObject({ ok: false, motivo: 'requisicao_invalida' })
  })

  it('dado o pedido de formato fora do ar (503, e a repetição também), então entrega o texto que já tinha em vez de derrubar o turno', async () => {
    const llm = new LlmOpenRouterFerramentas({ apiKey: 'k', modelos: ['a/x'], esperaRepeticaoMs: 0, buscar: fetchDeRespostas([
      ferramenta, texto('Temos sim, em três cores.'), new Response('fora', { status: 503 }), new Response('fora', { status: 503 }),
    ]) })
    const r = await llm.rodar(pedidoBase(async () => ({ ok: true, saida: { itens: [] } })))
    expect(r).toMatchObject({ ok: true, saida: { mensagens: ['Temos sim, em três cores.'], confianca: 0.6 } })
  })

  it('dado tool_use_failed e o pedido de formato também fora do ar, então falha com o motivo do fornecedor (não há texto para entregar)', async () => {
    const llm = new LlmOpenRouterFerramentas({ preset: 'groq', apiKey: 'k', modelos: ['m'], esperaRepeticaoMs: 0, buscar: fetchDeRespostas([
      new Response(JSON.stringify({ error: { message: 'Parsing failed', code: 'output_parse_failed' } }), { status: 400 }),
      new Response('fora', { status: 503 }), new Response('fora', { status: 503 }),
    ]) })
    expect(await llm.rodar(pedidoBase(async () => ({ ok: true, saida: {} })))).toMatchObject({ ok: false, motivo: 'indisponivel' })
  })
})

describe('Repetição: a chamada que falhou de passagem é refeita UMA vez', () => {
  const chamada = { id: 'c1', type: 'function', function: { name: 'catalogo_buscar', arguments: '{"consulta":"camiseta"}' } }
  const ferramenta = { choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [chamada] } }] }
  const final = { choices: [{ finish_reason: 'stop', message: { content: '{"mensagens":["Temos!"],"confianca":0.9}' } }] }
  const vazio = () => new Response('', { status: 200 })
  const status = (s: number) => new Response('fora', { status: s })

  it('dado corpo vazio DEPOIS de a ferramenta rodar, quando repete a chamada, então responde sem rodar a ferramenta de novo', async () => {
    // O caso real de 2026-12-08: o resumo do pedido saiu, a chamada seguinte veio vazia e o turno virou handoff.
    const corpos: Record<string, unknown>[] = []
    const llm = new LlmOpenRouterFerramentas({ apiKey: 'k', modelos: ['a/x'], esperaRepeticaoMs: 0, buscar: fetchDeRespostas([ferramenta, vazio(), final], corpos) })
    const executadas: string[] = []
    const r = await llm.rodar(pedidoBase(async (nome) => { executadas.push(nome); return { ok: true, saida: { itens: [] } } }))
    expect(r).toMatchObject({ ok: true, saida: { mensagens: ['Temos!'] } })
    expect(executadas).toEqual(['catalogo_buscar'])
    expect(corpos).toHaveLength(3)
    // A repetição é a MESMA chamada: mesma conversa, com o resultado da ferramenta que já rodou.
    expect(corpos[2]!['messages']).toEqual(corpos[1]!['messages'])
    if (r.ok) {
      expect(r.rastro.rodadas).toBe(2)
      expect(r.rastro.chamadas).toHaveLength(1)
    }
  })

  it.each([429, 500, 502, 503, 504])('dado %i numa chamada, então repete e segue', async (s) => {
    const corpos: Record<string, unknown>[] = []
    const llm = new LlmOpenRouterFerramentas({ apiKey: 'k', modelos: ['a/x'], esperaRepeticaoMs: 0, buscar: fetchDeRespostas([status(s), final], corpos) })
    expect(await llm.rodar(pedidoBase(async () => ({ ok: true, saida: {} })))).toMatchObject({ ok: true, saida: { mensagens: ['Temos!'] } })
    expect(corpos).toHaveLength(2)
  })

  it('dado 200 com `error` de fornecedor de trás (502 no OpenRouter), então repete', async () => {
    const llm = new LlmOpenRouterFerramentas({ apiKey: 'k', modelos: ['a/x'], esperaRepeticaoMs: 0, buscar: fetchDeRespostas([
      { error: { message: 'Provider returned error', code: 502 } }, final,
    ]) })
    expect(await llm.rodar(pedidoBase(async () => ({ ok: true, saida: {} })))).toMatchObject({ ok: true })
  })

  it('dado erro de rede (fetch lança), então repete', async () => {
    let n = 0
    const buscar = (async () => {
      n += 1
      if (n === 1) throw new TypeError('fetch failed')
      return new Response(JSON.stringify(final), { status: 200 })
    }) as unknown as typeof fetch
    const llm = new LlmOpenRouterFerramentas({ apiKey: 'k', modelos: ['a/x'], esperaRepeticaoMs: 0, buscar })
    expect(await llm.rodar(pedidoBase(async () => ({ ok: true, saida: {} })))).toMatchObject({ ok: true })
    expect(n).toBe(2)
  })

  it('dado a repetição também falhar, então desiste com o motivo da falha — sem terceira tentativa', async () => {
    const corpos: Record<string, unknown>[] = []
    const llm = new LlmOpenRouterFerramentas({ apiKey: 'k', modelos: ['a/x'], esperaRepeticaoMs: 0, buscar: fetchDeRespostas([status(503), vazio(), final], corpos) })
    expect(await llm.rodar(pedidoBase(async () => ({ ok: true, saida: {} })))).toMatchObject({ ok: false, motivo: 'indisponivel', detalhe: 'corpo vazio' })
    expect(corpos).toHaveLength(2)
  })

  it('dado uma falha passageira em cada chamada do turno, então cada chamada tem a sua repetição', async () => {
    const corpos: Record<string, unknown>[] = []
    const llm = new LlmOpenRouterFerramentas({ apiKey: 'k', modelos: ['a/x'], esperaRepeticaoMs: 0, buscar: fetchDeRespostas([status(503), ferramenta, vazio(), final], corpos) })
    expect(await llm.rodar(pedidoBase(async () => ({ ok: true, saida: {} })))).toMatchObject({ ok: true })
    expect(corpos).toHaveLength(4)
  })

  it.each([
    [401, 'credencial_invalida'], [402, 'limite_de_custo'], [403, 'acesso_negado'], [404, 'acesso_negado'], [400, 'requisicao_invalida'],
  ] as const)('dado %i (não é passageiro), então NÃO repete', async (s, motivo) => {
    const corpos: Record<string, unknown>[] = []
    const llm = new LlmOpenRouterFerramentas({ apiKey: 'k', modelos: ['a/x'], esperaRepeticaoMs: 0, buscar: fetchDeRespostas([status(s), final], corpos) })
    expect(await llm.rodar(pedidoBase(async () => ({ ok: true, saida: {} })))).toMatchObject({ ok: false, motivo })
    expect(corpos).toHaveLength(1)
  })

  it('dado 429 de cota esgotada (fatal, não taxa), então NÃO repete', async () => {
    const corpos: Record<string, unknown>[] = []
    const llm = new LlmOpenRouterFerramentas({ apiKey: 'k', modelos: ['a/x'], esperaRepeticaoMs: 0, buscar: fetchDeRespostas([
      new Response(JSON.stringify({ error: { code: 'insufficient_quota', message: 'x' } }), { status: 429 }), final,
    ], corpos) })
    expect(await llm.rodar(pedidoBase(async () => ({ ok: true, saida: {} })))).toMatchObject({ ok: false, motivo: 'limite_de_custo' })
    expect(corpos).toHaveLength(1)
  })

  it('dado o prazo do turno estourado, então NÃO repete', async () => {
    let n = 0
    const buscar = ((_u: unknown, init?: RequestInit) => {
      n += 1
      return new Promise((_ok, falha) => init!.signal!.addEventListener('abort', () => falha(new DOMException('aborted', 'AbortError'))))
    }) as unknown as typeof fetch
    const llm = new LlmOpenRouterFerramentas({ apiKey: 'k', modelos: ['a/x'], esperaRepeticaoMs: 0, buscar })
    const r = await llm.rodar({ ...pedidoBase(async () => ({ ok: true, saida: {} })), limites: { maxRodadas: 4, maxTokensSaida: 800, prazoMs: 50 } })
    expect(r).toMatchObject({ ok: false, motivo: 'indisponivel', detalhe: 'prazo do turno estourado' })
    expect(n).toBe(1)
  })

  it('dado o prazo estourar enquanto a resposta ainda chega, então falha por PRAZO (não "corpo vazio") e não repete', async () => {
    // Evals de 2026-12-08: o turno de 20 s cortava a leitura do corpo e o rastro dizia "corpo
    // vazio" — parecia o fornecedor, era o prazo do número.
    let n = 0
    const buscar = ((_u: unknown, init?: RequestInit) => {
      n += 1
      const corpo = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"choices":[')); init!.signal!.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError'))) } })
      return Promise.resolve(new Response(corpo, { status: 200 }))
    }) as unknown as typeof fetch
    const llm = new LlmOpenRouterFerramentas({ apiKey: 'k', modelos: ['a/x'], esperaRepeticaoMs: 0, buscar })
    const r = await llm.rodar({ ...pedidoBase(async () => ({ ok: true, saida: {} })), limites: { maxRodadas: 4, maxTokensSaida: 800, prazoMs: 50 } })
    expect(r).toMatchObject({ ok: false, motivo: 'indisponivel', detalhe: 'prazo do turno estourado' })
    if (!r.ok) expect(r.rastro?.parouPor).toBe('prazo')
    expect(n).toBe(1)
  })

  it('dado o prazo de 60 s do número, então vale inteiro — sem teto escondido de 45 s no adaptador', async () => {
    vi.useFakeTimers()
    try {
      const inicio = Date.now()
      let abortouEm: number | null = null
      const buscar = ((_u: unknown, init?: RequestInit) => new Promise((_ok, falha) => init!.signal!.addEventListener('abort', () => {
        abortouEm = Date.now() - inicio
        falha(new DOMException('aborted', 'AbortError'))
      }))) as unknown as typeof fetch
      const llm = new LlmOpenRouterFerramentas({ apiKey: 'k', modelos: ['a/x'], esperaRepeticaoMs: 0, buscar })
      const r = llm.rodar({ ...pedidoBase(async () => ({ ok: true, saida: {} })), limites: { maxRodadas: 4, maxTokensSaida: 800, prazoMs: 60_000 } })
      await vi.advanceTimersByTimeAsync(50_000)
      expect(abortouEm).toBeNull()
      await vi.advanceTimersByTimeAsync(10_001)
      expect(abortouEm).toBe(60_000)
      expect(await r).toMatchObject({ ok: false, detalhe: 'prazo do turno estourado' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('dado a espera da repetição maior que o prazo que sobra, então desiste no prazo em vez de esperar', async () => {
    const corpos: Record<string, unknown>[] = []
    const llm = new LlmOpenRouterFerramentas({ apiKey: 'k', modelos: ['a/x'], esperaRepeticaoMs: 10_000, buscar: fetchDeRespostas([status(503), final], corpos) })
    const t0 = Date.now()
    const r = await llm.rodar({ ...pedidoBase(async () => ({ ok: true, saida: {} })), limites: { maxRodadas: 4, maxTokensSaida: 800, prazoMs: 100 } })
    expect(Date.now() - t0).toBeLessThan(2_000)
    expect(r).toMatchObject({ ok: false, motivo: 'indisponivel' })
    expect(corpos).toHaveLength(1)
  })
})

describe('Esquema que não é o do vendedor (juiz, sugestão do playbook): o esquema decide', () => {
  // Antes: o adaptador tratava TODA chamada como resposta do vendedor — o system mandava
  // `{"mensagens":[…]}` e a saída sem `mensagens` virava uma mensagem de texto. O juiz e a
  // sugestão do playbook nunca recebiam o objeto que pediram (só o Claude funcionava).
  const rubrica = {
    type: 'object', additionalProperties: false, required: ['aderencia'],
    properties: { aderencia: { type: 'object', properties: { nota: { type: 'integer' }, justificativa: { type: 'string' } } } },
  }
  const pedidoJuiz = (): PedidoDeLaco => ({
    sistema: [{ texto: 'Você é o juiz.', cachear: true }],
    mensagens: [{ papel: 'cliente', texto: '<transcricao>…</transcricao>' }],
    ferramentas: [], executar: async () => ({ ok: false, erro: 'sem ferramentas' }),
    esquemaSaida: rubrica, limites: { maxRodadas: 1, maxTokensSaida: 4000, prazoMs: 5000 },
  })
  const texto = (t: string) => ({ choices: [{ finish_reason: 'stop', message: { content: t } }] })

  it('dado o esquema da rubrica, então o system descreve ESSE esquema, não o formato do vendedor', async () => {
    const corpos: Record<string, unknown>[] = []
    const llm = new LlmOpenRouterFerramentas({ apiKey: 'k', modelos: ['a/x'], buscar: fetchDeRespostas([texto('{"aderencia":{"nota":4,"justificativa":"ok"}}')], corpos) })
    await llm.rodar(pedidoJuiz())
    const system = (corpos[0]!['messages'] as { role: string; content: string }[])[0]!.content
    expect(system).toContain('"aderencia"')
    expect(system).not.toContain('"mensagens"')
  })

  it('dado o JSON do esquema (até com cerca markdown), então devolve o objeto como veio, sem virar `mensagens`', async () => {
    const llm = new LlmOpenRouterFerramentas({ apiKey: 'k', modelos: ['a/x'], buscar: fetchDeRespostas([texto('```json\n{"aderencia":{"nota":4,"justificativa":"ok"}}\n```')]) })
    expect(await llm.rodar(pedidoJuiz())).toMatchObject({ ok: true, saida: { aderencia: { nota: 4, justificativa: 'ok' } } })
  })

  it('dado texto sem JSON, então devolve o texto para quem chamou validar (não inventa `mensagens`)', async () => {
    const llm = new LlmOpenRouterFerramentas({ apiKey: 'k', modelos: ['a/x'], buscar: fetchDeRespostas([texto('Nota 4 em aderência.')]) })
    expect(await llm.rodar(pedidoJuiz())).toMatchObject({ ok: true, saida: 'Nota 4 em aderência.' })
  })

  it('dado resposta vazia, então falha como resposta inesperada', async () => {
    const llm = new LlmOpenRouterFerramentas({ apiKey: 'k', modelos: ['a/x'], buscar: fetchDeRespostas([texto('   ')]) })
    expect(await llm.rodar(pedidoJuiz())).toMatchObject({ ok: false, motivo: 'resposta_inesperada' })
  })
})

describe('Claude — tradução das mensagens', () => {
  it('junta falas consecutivas, garante user primeiro e põe o operador como system no fim', () => {
    const m = paraMensagens([
      { papel: 'nos', texto: 'Voltamos às 9h.' },
      { papel: 'cliente', texto: 'oi' }, { papel: 'cliente', texto: 'tem camiseta?' },
      { papel: 'operador', texto: 'agora: 10h' },
    ])
    expect(m[0]).toEqual({ role: 'user', content: '[início da conversa]' })
    expect(m[1]).toEqual({ role: 'assistant', content: 'Voltamos às 9h.' })
    expect(m[2]).toEqual({ role: 'user', content: 'oi\ntem camiseta?' })
    expect(m[3]).toEqual({ role: 'system', content: 'agora: 10h' })
  })
})

describe('Fábrica', () => {
  it('sem chave → diz o que falta; simulado fora de produção → ok; openrouter exige IA_MODELO', () => {
    expect(faltaParaLlmFerramentas({})).toEqual(['ANTHROPIC_API_KEY (ou IA_PROVEDOR=simulado fora de produção)'])
    expect(faltaParaLlmFerramentas({ IA_PROVEDOR: 'simulado' })).toEqual([])
    expect(faltaParaLlmFerramentas({ IA_PROVEDOR: 'simulado', NODE_ENV: 'production' })).toHaveLength(1)
    expect(faltaParaLlmFerramentas({ IA_PROVEDOR: 'openrouter', OPENROUTER_API_KEY: 'k' })).toEqual(['IA_MODELO'])
    expect(faltaParaLlmFerramentas({ IA_PROVEDOR: 'openrouter', OPENROUTER_API_KEY: 'k', IA_MODELO: 'a/x' })).toEqual([])
    expect(llmFerramentasDoAmbiente({ IA_PROVEDOR: 'openrouter', OPENROUTER_API_KEY: 'k', IA_MODELO: 'a/x,b/y' }).nome).toBe('openrouter')
    expect(llmFerramentasDoAmbiente({ ANTHROPIC_API_KEY: 'k' }).nome).toBe('claude')
    expect(llmFerramentasDoAmbiente({ IA_PROVEDOR: 'simulado' }).nome).toBe('simulado')
    expect(faltaParaLlmFerramentas({ IA_PROVEDOR: 'groq' })).toEqual(['GROQ_API_KEY'])
    expect(llmFerramentasDoAmbiente({ IA_PROVEDOR: 'groq', GROQ_API_KEY: 'k' }).nome).toBe('groq')
    expect(llmFerramentasDoAmbiente({ IA_PROVEDOR: 'gemini', GEMINI_API_KEY: 'k' }).nome).toBe('gemini')
  })

  it('cloudflare exige o token E a conta; com os dois, monta o adaptador na URL da conta', async () => {
    expect(faltaParaLlmFerramentas({ IA_PROVEDOR: 'cloudflare' })).toEqual(['CLOUDFLARE_AI_TOKEN'])
    expect(faltaParaLlmFerramentas({ IA_PROVEDOR: 'cloudflare', CLOUDFLARE_AI_TOKEN: 't' })).toEqual(['CLOUDFLARE_ACCOUNT_ID'])
    const env = { IA_PROVEDOR: 'cloudflare', CLOUDFLARE_AI_TOKEN: 't', CLOUDFLARE_ACCOUNT_ID: 'conta' }
    expect(faltaParaLlmFerramentas(env)).toEqual([])
    expect(llmFerramentasDoAmbiente(env).nome).toBe('cloudflare')
  })
})

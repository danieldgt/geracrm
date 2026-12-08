import { describe, it, expect } from 'vitest'
import { CRITERIOS_RUBRICA } from '@geracrm/shared'
import { LlmOpenRouterFerramentas } from '../openrouter-ferramentas.js'
import { julgarTranscricao } from './juiz.js'

/**
 * O juiz contra um modelo que RACIOCINA antes de responder (Nemotron, GPT-OSS): o
 * raciocínio conta como saída, então o teto de tokens tem de caber raciocínio + rubrica.
 * Evals de 2026-12-08: com teto 900 o juiz real reprovou 2 de 2 com "estourou o teto
 * de tokens de saída" — e é o mesmo juiz da amostragem de qualidade em produção.
 */
const RACIOCINIO = 2_500
const RUBRICA = 300

const rubrica = Object.fromEntries(CRITERIOS_RUBRICA.map((c) => [c, { nota: 4, justificativa: 'ok' }]))

/** Fornecedor falso que gasta `RACIOCINIO` tokens pensando: abaixo disso + a rubrica, para por `length`. */
function modeloQueRaciocina(tetos: number[]): typeof fetch {
  return (async (_url: unknown, init?: RequestInit) => {
    const teto = Number(JSON.parse(String(init?.body))['max_tokens'])
    tetos.push(teto)
    const corpo = teto < RACIOCINIO + RUBRICA
      ? { usage: { prompt_tokens: 900, completion_tokens: teto }, choices: [{ finish_reason: 'length', message: { content: '' } }] }
      : { usage: { prompt_tokens: 900, completion_tokens: RACIOCINIO + RUBRICA }, choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(rubrica) } }] }
    return new Response(JSON.stringify(corpo), { status: 200 })
  }) as unknown as typeof fetch
}

describe('Juiz de qualidade com modelo que raciocina', () => {
  it('dado um modelo que gasta ~2,5 mil tokens pensando, quando julga, então a rubrica cabe no teto e sai a nota', async () => {
    const tetos: number[] = []
    const porta = new LlmOpenRouterFerramentas({ apiKey: 'k', modelos: ['nvidia/nemotron-3.5-super-vl:free'], buscar: modeloQueRaciocina(tetos) })
    const r = await julgarTranscricao(porta, { transcricao: 'CLIENTE: oi\nAGENTE (Lia): Olá! Como posso ajudar?' })
    expect(r, JSON.stringify(r)).toMatchObject({ ok: true, notaMedia: 4 })
    expect(tetos).toHaveLength(1)
  })
})

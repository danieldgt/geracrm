import type {
  PedidoDeLaco, PortaLlmFerramentas, ResultadoLaco, CapacidadesLlmFerramentas, ChamadaRegistrada, RastroDoLaco,
} from './porta-llm.js'
import { classeDaFalhaLlm, type MotivoFalhaLlm } from './porta.js'
import { SLOTS_QUALIFICACAO } from '@geracrm/shared'

/**
 * Adaptador OPENROUTER com laço de ferramentas — a RESERVA DE DISPONIBILIDADE
 * (ADR-023): mesma porta do Claude, fio OpenAI-compatível (`tool_calls` com
 * argumentos em string JSON, `response_format: json_schema`). Só este arquivo
 * conhece esse formato.
 *
 * ⚠️ `IA_MODELO` aceita lista separada por vírgula; o OpenRouter aceita no
 * máximo 3 em `models` (cadeia de fallback do PROVEDOR). O prefixo de cache
 * não migra entre fornecedores: usar isto por custo é ilusão; é para quando a
 * Anthropic está fora.
 */
const URL_COMPLETIONS = 'https://openrouter.ai/api/v1/chat/completions'
const MODELOS_POR_CHAMADA = 3

/**
 * PRESETS de fornecedores OpenAI-compatíveis. O fio é o mesmo; o que muda é
 * URL, chave, e o que cada um aceita (cadeia `models`, `strict`).
 *
 * ⚠️ Modelos GRATUITOS costumam ignorar `response_format` e devolver texto cru,
 * ou recusar `strict`. O adaptador DEGRADA em vez de falhar: tenta json_schema,
 * depois json_object, depois sem formato — e texto cru vira uma mensagem.
 *
 * ⚠️ DOIS TEMPOS (2026-12-08, docs/estudo-modelos-llm.md §0): com ferramentas E
 * `json_schema` strict na mesma chamada, os gratuitos respondem o JSON na hora
 * ("vou verificar para você") e NUNCA chamam ferramenta. Por isso, enquanto há
 * ferramenta, a chamada vai sem `response_format`; se o modelo parar com texto
 * que não está no esquema, uma chamada final SEM ferramentas pede o JSON.
 *
 * ⚠️ REPETIÇÃO (2026-12-08): falha PASSAGEIRA de uma chamada (corpo vazio, 429, 5xx,
 * rede) refaz a MESMA chamada uma vez, depois de `ESPERA_REPETICAO_MS`. É seguro mesmo
 * depois de ferramenta: o resultado dela já está na conversa e nada roda de novo —
 * diferente de refazer o TURNO, que a política de falha proíbe quando há efeito
 * (`pipeline/falha-llm.ts`). Caso real: o resumo do pedido saiu, a chamada seguinte
 * veio vazia do OpenRouter gratuito e o turno virou handoff.
 */
export const PRESETS = {
  openrouter: { url: URL_COMPLETIONS, cadeia: true, strict: true },
  groq: { url: 'https://api.groq.com/openai/v1/chat/completions', cadeia: false, strict: false },
  gemini: { url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', cadeia: false, strict: false },
  cerebras: { url: 'https://api.cerebras.ai/v1/chat/completions', cadeia: false, strict: false },
  maritaca: { url: 'https://chat.maritaca.ai/api/chat/completions', cadeia: false, strict: false },
  // Workers AI: the URL carries the account id, so the caller passes `url` (see `urlCloudflare`).
  cloudflare: { url: '', cadeia: false, strict: false },
} as const
export type PresetCompat = keyof typeof PRESETS

/** Endpoint OpenAI-compatível do Workers AI de uma conta Cloudflare. */
export function urlCloudflare(contaId: string): string {
  return `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(contaId.trim())}/ai/v1/chat/completions`
}

/**
 * Pedido da chamada final, quando o modelo terminou com texto fora do esquema.
 * ⚠️ Vai como `user`: system no meio da conversa é recusado por alguns fornecedores
 *    compatíveis, e o teste de 2026-12-08 validou este texto em Groq e OpenRouter.
 */
const PEDIDO_DE_FORMATO = '[sistema] Agora devolva a resposta final ao cliente SOMENTE no JSON do <formato_obrigatorio>, sem texto fora dele.'

/** Espera antes de repetir a chamada que falhou de passagem (ver PRESETS). Curta: o turno tem prazo. */
export const ESPERA_REPETICAO_MS = 1_000

export interface ConfigOpenRouterFerramentas {
  readonly apiKey: string
  readonly modelos: readonly string[]
  readonly buscar?: typeof fetch | undefined
  /**
   * Teto EXTRA, além do prazo do pedido. Ausente = só o prazo do pedido vale.
   * ⚠️ Havia um padrão de 45 s aqui: cortava em silêncio o prazo de 60 s do número e os 90 s
   *    da sugestão do playbook — e o corte no meio da leitura aparecia como "corpo vazio".
   */
  readonly timeoutMs?: number | undefined
  /** Fornecedor OpenAI-compatível. Padrão: openrouter. */
  readonly preset?: PresetCompat | undefined
  /** URL alternativa (qualquer endpoint `chat/completions` compatível). */
  readonly url?: string | undefined
  /** Espera antes de repetir uma chamada. Padrão: `ESPERA_REPETICAO_MS` (testes: 0). */
  readonly esperaRepeticaoMs?: number | undefined
}

type MensagemFio =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: ChamadaFio[] }
  | { role: 'tool'; tool_call_id: string; content: string }
interface ChamadaFio { id: string; type: 'function'; function: { name: string; arguments: string } }

export class LlmOpenRouterFerramentas implements PortaLlmFerramentas {
  readonly nome: string
  readonly capacidades: CapacidadesLlmFerramentas = { ferramentas: true, saidaEstruturada: true, cacheDePrefixo: false }
  readonly #modelos: readonly string[]
  readonly #buscar: typeof fetch
  readonly #timeoutMs: number | undefined
  readonly #preset: (typeof PRESETS)[PresetCompat]
  readonly #url: string
  readonly #esperaRepeticaoMs: number
  constructor(private readonly cfg: ConfigOpenRouterFerramentas) {
    const preset = cfg.preset ?? 'openrouter'
    this.nome = preset
    this.#preset = PRESETS[preset]
    this.#url = cfg.url?.trim() || this.#preset.url
    if (!this.#url) throw new Error(`preset ${preset} exige url`)
    this.#modelos = cfg.modelos.map((m) => m.trim()).filter(Boolean).slice(0, this.#preset.cadeia ? MODELOS_POR_CHAMADA : 1)
    this.#buscar = cfg.buscar ?? fetch
    this.#timeoutMs = cfg.timeoutMs
    this.#esperaRepeticaoMs = cfg.esperaRepeticaoMs ?? ESPERA_REPETICAO_MS
  }

  async rodar(pedido: PedidoDeLaco): Promise<ResultadoLaco> {
    const inicio = Date.now()
    const chamadas: ChamadaRegistrada[] = []
    const uso = { entrada: 0, saida: 0, cacheLeitura: 0, cacheEscrita: 0 }
    let rodadas = 0
    let modeloUsado = pedido.modelo?.trim() || this.#modelos[0] || ''
    const rastro = (parouPor: RastroDoLaco['parouPor']): RastroDoLaco => ({ chamadas, rodadas, uso, modelo: modeloUsado, latenciaMs: Date.now() - inicio, parouPor })
    const prazo = new AbortController()
    const timer = setTimeout(() => prazo.abort(), Math.min(pedido.limites.prazoMs, this.#timeoutMs ?? Infinity))

    const tools = pedido.ferramentas.map((f) => ({
      type: 'function' as const,
      function: { name: f.nome, description: f.descricao, parameters: f.esquema, ...(this.#preset.strict ? { strict: true } : {}) },
    }))
    // ⚠️ O ESQUEMA DECIDE. O do vendedor (tem `mensagens`) leva o formato do turno e a
    //    normalização dos gratuitos (`interpretarSaida`); qualquer outro (juiz, sugestão do
    //    playbook) vai descrito como veio e volta como objeto, para quem chamou validar.
    //    Antes, toda chamada era tratada como do vendedor e o juiz nunca recebia a rubrica.
    const doVendedor = esquemaDoVendedor(pedido.esquemaSaida)
    const interpretar = doVendedor ? interpretarSaida : saidaDoEsquema
    const estruturada = doVendedor ? respostaEstruturada : (t: string): boolean => objetoJson(t) !== null
    // ⚠️ O esquema vai ESCRITO no system também: modelo gratuito que ignora
    //    `response_format` ainda sabe o que devolver.
    const formatoObrigatorio = doVendedor
      ? `Responda SOMENTE com um objeto JSON válido, sem texto fora dele, neste formato: {"mensagens":["texto da primeira bolha","(opcional) segunda bolha"],"confianca":0.9,"fase":"descoberta|recomendacao|proposta|fechamento|handoff","handoff":{"motivo":"...","resumo":"..."} (opcional),"slots":{"cidade":"..."} (opcional; só chaves ${SLOTS_QUALIFICACAO.join('|')} e só o que o cliente disse)}`
      : `Responda SOMENTE com um objeto JSON válido, sem texto fora dele, que siga este JSON Schema: ${JSON.stringify(pedido.esquemaSaida)}`
    const mensagens: MensagemFio[] = [
      { role: 'system', content: pedido.sistema.map((b) => b.texto).join('\n\n') + `\n\n<formato_obrigatorio>${formatoObrigatorio}</formato_obrigatorio>` },
      ...paraFio(pedido.mensagens),
    ]
    const modelos = pedido.modelo?.trim() ? [pedido.modelo.trim()] : this.#modelos
    // Formato: json_schema → json_object → nenhum (cada 400 por formato desce um degrau).
    // ⚠️ Com ferramenta, o laço vai SEM formato (dois tempos, ver PRESETS); o formato só
    //    entra na chamada final, sem ferramentas.
    let formato: 'json_schema' | 'json_object' | 'nenhum' = tools.length ? 'nenhum' : 'json_schema'
    // `as`: it changes inside `pedirFormato`, which control-flow narrowing does not see.
    let fase = 'laco' as 'laco' | 'formatar'
    // O texto que o modelo deu no laço, antes do pedido de formato: é o que se entrega
    // se a chamada final falhar ou não trouxer estrutura (degrada em vez de derrubar o turno).
    let textoDoLaco = ''
    // O laço chegou ao teto de rodadas (vale para o rastro mesmo que a resposta saia na chamada de formato).
    let bateuTeto = false
    const pedirFormato = (texto: string): void => {
      textoDoLaco = texto
      if (texto) mensagens.push({ role: 'assistant', content: texto })
      mensagens.push({ role: 'user', content: PEDIDO_DE_FORMATO })
      fase = 'formatar'
      formato = 'json_schema'
    }
    const falhar = (f: { motivo: MotivoFalhaLlm; detalhe?: string }, parouPor: RastroDoLaco['parouPor'] = 'fim'): ResultadoLaco => {
      if (fase === 'formatar' && textoDoLaco) {
        const saida = interpretar(textoDoLaco)
        if (saida) return { ok: true, saida, rastro: rastro('fim') }
      }
      return { ok: false, ...f, rastro: rastro(parouPor) }
    }
    // A chamada em curso já foi repetida? Volta a false quando uma resposta chega (uma repetição POR chamada).
    let repetiu = false
    const repetir = async (motivo: MotivoFalhaLlm): Promise<boolean> => {
      if (repetiu || prazo.signal.aborted || classeDaFalhaLlm(motivo) !== 'transitoria') return false
      repetiu = true
      await esperar(this.#esperaRepeticaoMs, prazo.signal)
      return !prazo.signal.aborted
    }

    try {
      while (true) {
        rodadas += 1
        const ultima = rodadas >= pedido.limites.maxRodadas
        const comFerramentas = tools.length > 0 && fase === 'laco'
        const corpo = {
          model: modelos[0],
          ...(this.#preset.cadeia && modelos.length > 1 ? { models: modelos, route: 'fallback' } : {}),
          max_tokens: pedido.limites.maxTokensSaida,
          messages: mensagens,
          ...(comFerramentas ? { tools, tool_choice: ultima ? 'none' : 'auto' } : {}),
          ...(formato === 'json_schema' ? { response_format: { type: 'json_schema', json_schema: { name: 'resposta_do_agente', strict: true, schema: pedido.esquemaSaida } } }
            : formato === 'json_object' ? { response_format: { type: 'json_object' } } : {}),
        }
        let r: Response
        try {
          r = await this.#buscar(this.#url, {
            method: 'POST', signal: prazo.signal,
            headers: { authorization: `Bearer ${this.cfg.apiKey}`, 'content-type': 'application/json', 'x-title': 'GeraCRM' },
            body: JSON.stringify(corpo),
          })
        } catch (e) {
          // Rede (conexão caiu, DNS): passageira. Prazo estourado não repete (`repetir` confere).
          if (await repetir('indisponivel')) { rodadas -= 1; continue }
          throw e
        }
        if (!r.ok) {
          const texto = await r.text().catch(() => '')
          // Fornecedor recusou o FORMATO (ou o strict/tools): desce um degrau e repete a rodada.
          if (formato !== 'nenhum' && recusouFormato(texto)) {
            formato = formato === 'json_schema' ? 'json_object' : 'nenhum'
            rodadas -= 1
            continue
          }
          // O modelo errou o FIO da ferramenta (Groq: chamou uma "json" que não existe, ou a
          // saída não parseou). Refazer igual repete o erro; pedir o JSON sem ferramentas resolve.
          if (comFerramentas && r.status === 400 && chamadaDeFerramentaMalformada(texto)) {
            pedirFormato('')
            continue
          }
          const f = mapearStatus(r.status, texto)
          if (await repetir(f.motivo)) { rodadas -= 1; continue }
          return falhar(f)
        }
        const json = await r.json().catch(() => null) as RespostaFio | null
        if (json?.error) {
          // OpenRouter devolve 200 com `error` quando o fornecedor de trás recusa — inclusive o
          // schema ("Grammar error: Unimplemented keys"). Mesmo tratamento: desce o formato.
          if (formato !== 'nenhum' && recusouFormato(json.error.message ?? '')) {
            formato = formato === 'json_schema' ? 'json_object' : 'nenhum'
            rodadas -= 1
            continue
          }
          // O OpenRouter repassa o status do fornecedor de trás em `error.code`: 403 lá é acesso negado aqui.
          const codigo = typeof json.error.code === 'number' ? json.error.code : null
          const f = codigo !== null && codigo >= 400
            ? mapearStatus(codigo, json.error.message ?? '')
            : { motivo: 'indisponivel' as const, detalhe: json.error.message ?? 'erro do fornecedor' }
          if (await repetir(f.motivo)) { rodadas -= 1; continue }
          return falhar(f)
        }
        // Prazo estourado no meio da leitura do corpo: é prazo, não fornecedor (nem "corpo vazio").
        if (!json && prazo.signal.aborted) return falhar({ motivo: 'indisponivel', detalhe: 'prazo do turno estourado' }, 'prazo')
        if (!json) {
          if (await repetir('indisponivel')) { rodadas -= 1; continue }
          return falhar({ motivo: 'indisponivel', detalhe: 'corpo vazio' })
        }
        repetiu = false
        modeloUsado = json.model ?? modeloUsado
        const u = json.usage
        if (u) {
          uso.entrada += u.prompt_tokens ?? 0; uso.saida += u.completion_tokens ?? 0
          uso.cacheLeitura += u.prompt_tokens_details?.cached_tokens ?? 0
        }
        const escolha = json.choices?.[0]
        const msg = escolha?.message
        if (!msg) return falhar({ motivo: 'resposta_inesperada', detalhe: 'sem choices' })
        if (escolha.finish_reason === 'length') return falhar({ motivo: 'resposta_inesperada', detalhe: 'estourou o teto de tokens de saída' }, 'max_tokens')
        if (escolha.finish_reason === 'content_filter') return falhar({ motivo: 'conteudo_recusado' })

        const chamadasFio = msg.tool_calls ?? []
        if (comFerramentas && chamadasFio.length > 0 && !ultima) {
          mensagens.push({ role: 'assistant', content: msg.content ?? null, tool_calls: chamadasFio })
          for (const c of chamadasFio) {
            const t0 = Date.now()
            let entrada: unknown = {}
            try { entrada = c.function.arguments ? JSON.parse(c.function.arguments) : {} } catch { entrada = { _argumentos_invalidos: c.function.arguments } }
            const res = await pedido.executar(c.function.name, entrada)
            chamadas.push({ nome: c.function.name, entrada, saida: res.ok ? res.saida : null, ms: Date.now() - t0, ...(res.ok ? {} : { erro: res.erro }) })
            mensagens.push({ role: 'tool', tool_call_id: c.id, content: `<dados_externos>${JSON.stringify(res.ok ? res.saida : { erro: res.erro })}</dados_externos>` })
          }
          continue
        }
        const texto = (msg.content ?? '').trim()
        // Segundo tempo: o modelo parou de chamar ferramenta com texto fora do esquema.
        if (fase === 'laco' && ultima) bateuTeto = true
        if (fase === 'laco' && tools.length > 0 && !estruturada(texto)) {
          pedirFormato(texto)
          continue
        }
        // Na chamada final, se o JSON não veio, vale o texto do laço (o pedido de formato não acrescentou nada).
        const saida = fase === 'formatar' && textoDoLaco && !estruturada(texto)
          ? interpretar(textoDoLaco)
          : interpretar(texto) ?? (textoDoLaco ? interpretar(textoDoLaco) : null)
        if (!saida) return { ok: false, motivo: 'resposta_inesperada', detalhe: 'resposta vazia', rastro: rastro('fim') }
        return { ok: true, saida, rastro: rastro(bateuTeto ? 'max_rodadas' : 'fim') }
      }
    } catch (e) {
      const detalhe = e instanceof Error ? e.message : String(e)
      return falhar({ motivo: 'indisponivel', detalhe: prazo.signal.aborted ? 'prazo do turno estourado' : detalhe }, prazo.signal.aborted ? 'prazo' : 'fim')
    } finally {
      clearTimeout(timer)
    }
  }
}

/**
 * O que o modelo devolveu → a saída que o domínio valida.
 *
 * ⚠️ Modelo gratuito: às vezes JSON com cerca de markdown, às vezes JSON com
 * outro nome de campo, às vezes TEXTO CRU. Tudo isso vira `{mensagens:[…]}` —
 * o guardrail numérico e a validação de confiança continuam valendo no turno.
 * Devolve null só para resposta vazia.
 */
export function interpretarSaida(texto: string): unknown {
  const limpo = texto.replace(/^```(?:json)?\s*|\s*```$/g, '').trim()
  if (!limpo) return null
  const candidato = extrairJson(limpo)
  if (candidato && typeof candidato === 'object' && !Array.isArray(candidato)) {
    const o = { ...(candidato as Record<string, unknown>) }
    if ('slots' in o) {
      const slots = normalizarSlots(o['slots'])
      if (slots) o['slots'] = slots
      else delete o['slots']
    }
    const brutas = o['mensagens'] ?? o['messages'] ?? o['respostas']
    const mensagens = normalizarMensagens(Array.isArray(brutas) ? brutas : brutas !== undefined ? [brutas] : [])
    if (mensagens.length > 0) return { ...o, mensagens, confianca: normalizarConfianca(o['confianca']) }
    const texto1 = ['texto', 'resposta', 'mensagem', 'message', 'content', 'reply', 'answer'].map((k) => o[k]).find((v) => typeof v === 'string' && v.trim())
    if (typeof texto1 === 'string') return { ...o, mensagens: [texto1.trim()], confianca: normalizarConfianca(o['confianca'], 0.6) }
  }
  if (Array.isArray(candidato)) {
    const mensagens = normalizarMensagens(candidato)
    if (mensagens.length > 0) return { mensagens, confianca: 0.6 }
  }
  // Texto cru: vira UMA mensagem com confiança baixa (o modelo não seguiu o formato).
  return { mensagens: [limpo.slice(0, 1200)], confianca: 0.6 }
}

/**
 * O fornecedor recusou o FORMATO (response_format, strict, ou o próprio JSON Schema —
 * "Grammar error", "Unimplemented keys", "schema"), e não a requisição em si.
 */
function recusouFormato(texto: string): boolean {
  // ⚠️ "requested parameters": o OpenRouter responde 404 "No endpoints found that can handle the
  //    requested parameters" quando nenhum fornecedor aceita o formato pedido — é degrau de formato,
  //    não modelo inexistente (sem isto o 404 bloquearia o modelo por 1 h à toa).
  return /response_format|json_schema|json_object|strict|structured|grammar|schema|propertyNames|unimplemented keys|requested parameters/i.test(texto)
}

/** Espera `ms`, ou menos se o prazo do turno estourar antes. */
function esperar(ms: number, sinal: AbortSignal): Promise<void> {
  if (ms <= 0 || sinal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const fim = (): void => {
      clearTimeout(t)
      sinal.removeEventListener('abort', fim)
      resolve()
    }
    const t = setTimeout(fim, ms)
    sinal.addEventListener('abort', fim, { once: true })
  })
}

/** O esquema pedido é o da resposta do vendedor (`respostaDoAgente`: tem `mensagens`)? */
function esquemaDoVendedor(esquema: Record<string, unknown>): boolean {
  const props = esquema['properties']
  return !!props && typeof props === 'object' && 'mensagens' in props
}

/** O objeto JSON do texto (sem cerca markdown), ou null. */
function objetoJson(texto: string): Record<string, unknown> | null {
  const c = extrairJson(texto.replace(/^```(?:json)?\s*|\s*```$/g, '').trim())
  return c && typeof c === 'object' && !Array.isArray(c) ? c as Record<string, unknown> : null
}

/**
 * Saída de um esquema que NÃO é o do vendedor: o objeto JSON como veio, ou o texto cru —
 * quem chamou valida com o próprio esquema (Zod na borda). Null só para resposta vazia.
 */
function saidaDoEsquema(texto: string): unknown {
  const limpo = texto.replace(/^```(?:json)?\s*|\s*```$/g, '').trim()
  if (!limpo) return null
  return objetoJson(limpo) ?? limpo
}

/**
 * O texto já é a resposta no esquema (objeto com `mensagens`, ou o `messages` que os
 * gratuitos trocam)? Se não for, o segundo tempo pede o JSON.
 */
function respostaEstruturada(texto: string): boolean {
  const c = extrairJson(texto.replace(/^```(?:json)?\s*|\s*```$/g, '').trim())
  if (!c || typeof c !== 'object' || Array.isArray(c)) return false
  const o = c as Record<string, unknown>
  const brutas = o['mensagens'] ?? o['messages'] ?? o['respostas']
  return normalizarMensagens(Array.isArray(brutas) ? brutas : brutas !== undefined ? [brutas] : []).length > 0
}

/**
 * 400 porque o modelo errou o fio da ferramenta, não porque o pedido estava errado.
 * Lê o `error.code` do corpo (Groq: `tool_use_failed`, `output_parse_failed`).
 */
function chamadaDeFerramentaMalformada(texto: string): boolean {
  return codigosDoErro(texto).some((c) => /^(tool_use_failed|output_parse_failed)$/.test(c))
}

/**
 * `slots` como o modelo gratuito manda: `{}`, nulos, chave inventada, número.
 * Fica só chave conhecida com texto não vazio — o resto é como se não tivesse vindo.
 */
function normalizarSlots(bruto: unknown): Record<string, string> | undefined {
  if (!bruto || typeof bruto !== 'object' || Array.isArray(bruto)) return undefined
  const out: Record<string, string> = {}
  for (const chave of SLOTS_QUALIFICACAO) {
    const v = (bruto as Record<string, unknown>)[chave]
    const t = typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : ''
    if (t) out[chave] = t.slice(0, 120)
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * `mensagens` como o modelo gratuito manda: strings, objetos {texto|text|content},
 * números, nulos no meio. Fica só o que é texto não vazio, no máximo 3.
 */
function normalizarMensagens(brutas: readonly unknown[]): string[] {
  const out: string[] = []
  for (const m of brutas) {
    let t: string | null = null
    if (typeof m === 'string') t = m
    else if (typeof m === 'number') t = String(m)
    else if (m && typeof m === 'object') {
      const o = m as Record<string, unknown>
      const v = ['texto', 'text', 'content', 'mensagem', 'message', 'body'].map((k) => o[k]).find((x) => typeof x === 'string')
      if (typeof v === 'string') t = v
    }
    if (t && t.trim()) out.push(t.trim().slice(0, 1200))
    if (out.length === 3) break
  }
  return out
}

function normalizarConfianca(v: unknown, padrao = 0.7): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v.replace(',', '.')) : NaN
  if (!Number.isFinite(n)) return padrao
  return n > 1 ? Math.min(n / 100, 1) : Math.max(n, 0)
}

function extrairJson(texto: string): unknown {
  try { return JSON.parse(texto) } catch { /* segue */ }
  const ini = texto.indexOf('{'), fim = texto.lastIndexOf('}')
  if (ini >= 0 && fim > ini) {
    try { return JSON.parse(texto.slice(ini, fim + 1)) } catch { /* segue */ }
  }
  return null
}

interface RespostaFio {
  model?: string
  error?: { message?: string; code?: number | string }
  usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } }
  choices?: { finish_reason?: string; message?: { content?: string | null; tool_calls?: ChamadaFio[] } }[]
}

function paraFio(falas: PedidoDeLaco['mensagens']): MensagemFio[] {
  const out: MensagemFio[] = []
  for (const f of falas) {
    if (f.papel === 'operador') { out.push({ role: 'system', content: f.texto }); continue }
    const role = f.papel === 'cliente' ? 'user' : 'assistant'
    const ultimo = out[out.length - 1]
    if (ultimo && ultimo.role === role && typeof ultimo.content === 'string') ultimo.content = `${ultimo.content}\n${f.texto}`
    else out.push(role === 'user' ? { role, content: f.texto } : { role, content: f.texto })
  }
  return out
}

/**
 * Status HTTP (+ corpo) de um fornecedor OpenAI-compatível → motivo do domínio.
 * Vale para openrouter, groq, gemini, cerebras e maritaca (mesmo fio; tabela do
 * ADR-030, teste em `falha-llm.test.ts`).
 *
 * ⚠️ 403/404 = `acesso_negado` (modelo não liberado ou inexistente para a
 *    chave); 401 é a chave. ⚠️ 429 com `insufficient_quota` (código do corpo,
 *    não do texto) é cota/crédito esgotado — fatal, não passageiro.
 */
export function mapearStatus(status: number, texto: string): { motivo: MotivoFalhaLlm; detalhe: string } {
  const detalhe = `${status} ${texto.slice(0, 160)}`.trim()
  if (status === 401) return { motivo: 'credencial_invalida', detalhe }
  if (status === 403 || status === 404) return { motivo: 'acesso_negado', detalhe }
  if (status === 402) return { motivo: 'limite_de_custo', detalhe }
  if (status === 429) return { motivo: cotaEsgotada(texto) ? 'limite_de_custo' : 'limite_de_taxa', detalhe }
  if (status === 408 || status >= 500) return { motivo: 'indisponivel', detalhe }
  return { motivo: 'requisicao_invalida', detalhe }
}

/**
 * 429 de cota/crédito esgotado (fatal) × de taxa (passageiro). Lê `error.code`/`error.type`/
 * `error.status` do corpo — inclusive o Gemini, que manda o erro dentro de um ARRAY — e, por
 * fim, o texto: fornecedor compatível não padroniza o código, e "quota"/"billing"/"credit"/
 * `RESOURCE_EXHAUSTED` são o que de fato aparece.
 */
function cotaEsgotada(texto: string): boolean {
  const codigos = codigosDoErro(texto)
  if (codigos.some((c) => /insufficient_quota|billing|credit|quota|RESOURCE_EXHAUSTED/i.test(c))) return true
  if (codigos.some((c) => /rate_limit/i.test(c))) return false
  return /quota|billing|credit|RESOURCE_EXHAUSTED/i.test(texto)
}

/** `code`, `type` e `status` do erro no corpo JSON (objeto ou array de objetos). */
function codigosDoErro(texto: string): string[] {
  let j: unknown
  try { j = JSON.parse(texto) } catch { return [] }
  const corpos = Array.isArray(j) ? j : [j]
  return corpos.flatMap((c) => {
    const e = (c as { error?: Record<string, unknown> } | null)?.error
    return e ? [e['code'], e['type'], e['status']].filter((x): x is string => typeof x === 'string') : []
  })
}

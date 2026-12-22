import { createHmac, timingSafeEqual } from 'node:crypto'
import type { Credencial } from '@geracrm/conectores'
import { LIMITE_BYTES } from '../midia/dataurl.js'
import type {
  PortaCanal, CapacidadesCanal, ResultadoEnvio, EventoWebhook, MensagemEntrante,
  ResultadoAcaoMensagem, ResultadoMidiaBaixada, ResultadoCodigoPareamento,
} from './porta.js'

/**
 * Adaptador WAHA — canal WhatsApp NÃO-OFICIAL auto-hospedado (ADR-035).
 *
 * ⚠️ O WAHA é um serviço NOSSO, na rede privada (`geracrm-waha`), que mantém a
 * sessão do WhatsApp Web (motor GOWS/whatsmeow). Para o adaptador ele é um
 * fornecedor HTTP + webhook como qualquer outro — por isso a `PortaCanal` não muda
 * e a API continua stateless. A diferença é de quem é a instância: aqui não há
 * credencial do cliente. A "credencial" guardada no cofre é só o nome da SESSÃO
 * deste canal; endereço e chave do serviço vêm do ambiente.
 *
 * ⚠️ O WAHA NÃO conhece tenant: uma chave de API abre todas as sessões. O
 * isolamento é nosso — sessão derivada do `canal_id`, serviço sem domínio
 * público e webhook assinado com chave POR CANAL.
 *
 * ⚠️ O risco de banimento NÃO diminui por o serviço ser nosso: a origem é o
 * protocolo não-oficial, não quem opera (ADR-021).
 *
 * Formatos conferidos contra o serviço real (WAHA 2026.11.1, GOWS): envelope e
 * assinatura do webhook, `session.status`, QR, erros 401/404/422. ⚠️ O payload
 * de `message`/`message.ack` e a resposta do `sendText` vêm do código-fonte do
 * WAHA e ainda precisam da validação ao vivo com um número pareado.
 */

export interface ConfigWaha {
  /** Endereço do serviço na rede privada, sem barra final. */
  readonly base: string
  /** Chave da API do WAHA (header `X-Api-Key`). */
  readonly chave: string
  /** Endereço pelo qual o WAHA alcança a NOSSA API (para o webhook). */
  readonly webhookBase: string
  /** Segredo de onde sai a chave HMAC de cada canal. */
  readonly hmacSegredo: string
}

/** Lê a configuração do ambiente. `null` = WAHA não configurado neste ambiente. */
export function lerConfigWaha(env: Record<string, string | undefined> = process.env): ConfigWaha | null {
  const base = env['WAHA_URL']?.trim().replace(/\/+$/, '')
  const chave = env['WAHA_CHAVE']?.trim()
  const webhookBase = env['WAHA_WEBHOOK_BASE']?.trim().replace(/\/+$/, '')
  const hmacSegredo = env['WAHA_HMAC_SEGREDO']?.trim()
  if (!base || !chave || !webhookBase || !hmacSegredo) return null
  return { base, chave, webhookBase, hmacSegredo }
}

/** Nome da sessão no WAHA — derivado do canal, nunca digitado por ninguém. */
export function sessaoDoCanal(canalId: string): string {
  return `geracrm_${canalId.replace(/-/g, '').toLowerCase()}`
}

/** A credencial que o servidor monta para um canal WAHA (vai cifrada ao cofre). */
export function credencialWaha(canalId: string): Credencial {
  return { canalId, sessao: sessaoDoCanal(canalId) }
}

/**
 * Chave HMAC do webhook DESTE canal. ⚠️ Derivada, não global: a chave fica na
 * configuração da sessão dentro do WAHA, e uma chave única permitiria a quem a
 * lesse forjar evento para o canal de outro tenant.
 */
export function chaveHmacDoCanal(hmacSegredo: string, canalId: string): string {
  return createHmac('sha256', hmacSegredo).update(`waha-webhook:${canalId.toLowerCase()}`).digest('hex')
}

/** Confere `X-Webhook-Hmac` (HMAC-SHA512 em hex do corpo CRU). */
export function verificarAssinaturaWaha(corpoCru: Buffer, assinatura: string | undefined, chave: string): boolean {
  if (!assinatura) return false
  const esperado = createHmac('sha512', chave).update(corpoCru).digest()
  const recebido = Buffer.from(assinatura, 'hex')
  if (recebido.length !== esperado.length) return false
  return timingSafeEqual(recebido, esperado)
}

/** Mídia de entrada do WAHA: o arquivo só sai do serviço com a chave da API. */
export const PREFIXO_MIDIA_WAHA = 'waha:media:'

/**
 * O WAHA serializa o id como `<fromMe>_<chat>_<ID>`. Guardamos só o `<ID>`:
 * é o que o WhatsApp gera, é igual no envio, no recibo e na entrada, e não
 * muda quando o chat aparece como `@lid` num evento e `@c.us` em outro.
 */
export function idNu(id: unknown): string {
  const texto = typeof id === 'string' ? id
    : typeof (id as { _serialized?: unknown } | null)?._serialized === 'string'
      ? (id as { _serialized: string })._serialized
      : typeof (id as { id?: unknown } | null)?.id === 'string' ? (id as { id: string }).id : ''
  const partes = texto.split('_')
  return partes.length >= 3 ? partes[2]! : texto
}

/**
 * O que o webhook do WAHA pode conter, além do que a porta já conhece:
 * - `conexao`: a sessão mudou de estado — é o aviso em segundos que o vigia de
 *   5 min não dá;
 * - `mensagem_de_lid`: o remetente veio como identificador interno (`@lid`) e o
 *   telefone precisa ser resolvido no serviço antes de ingerir.
 */
export type EventoWaha =
  | EventoWebhook
  | { tipo: 'conexao'; conectado: boolean; detalhe?: string | undefined }
  | { tipo: 'mensagem_de_lid'; lid: string; montar: (deE164: string) => MensagemEntrante }

const MOTIVO_QUEDA: Record<string, string> = {
  LoggedOut: 'o aparelho foi desconectado no celular — leia o QR de novo',
  TemporaryBan: 'o WhatsApp bloqueou este número temporariamente',
  ClientOutdated: 'o WhatsApp recusou a versão do serviço — avise o suporte',
  StreamReplaced: 'a sessão foi aberta em outro lugar',
  ConnectFailure: 'o WhatsApp recusou a conexão',
}

function texto(v: unknown): string | undefined {
  return typeof v === 'string' && v !== '' ? v : undefined
}

function telefoneDoJid(v: unknown): string | undefined {
  const s = texto(v)
  if (!s || !/@(c\.us|s\.whatsapp\.net)$/.test(s)) return undefined
  // `5585...:12@s.whatsapp.net` — o sufixo `:N` é o aparelho, não o número.
  const digitos = s.split('@')[0]!.split(':')[0]!.replace(/\D/g, '')
  return digitos || undefined
}

/**
 * Traduz o webhook cru do WAHA para o nosso evento. ⚠️ Função pura: todo o
 * formato do fornecedor mora aqui.
 */
export function parseWebhookWaha(corpo: unknown): EventoWaha {
  const c = (corpo ?? {}) as Record<string, unknown>
  const evento = texto(c['event']) ?? ''
  const p = (c['payload'] ?? {}) as Record<string, unknown>

  if (evento === 'session.status') {
    const status = texto(p['status']) ?? ''
    if (status === 'WORKING') return { tipo: 'conexao', conectado: true }
    if (status === 'FAILED' || status === 'STOPPED') {
      const razao = texto(((p['data'] ?? {}) as { reason?: { event?: unknown } }).reason?.event)
      const detalhe = razao ? (MOTIVO_QUEDA[razao] ?? `sessão caiu (${razao})`)
        : status === 'STOPPED' ? 'a sessão foi parada' : 'a sessão caiu'
      return { tipo: 'conexao', conectado: false, detalhe }
    }
    // STARTING / SCAN_QR_CODE: passagem, não desfecho.
    return { tipo: 'ignorado', motivo: `sessão ${status || 'sem status'}` }
  }

  if (evento === 'message.ack') {
    const idExterno = idNu(p['id'])
    const ack = Number(p['ack'])
    // 1 SERVER = enviada · 2 DEVICE = entregue · 3 READ / 4 PLAYED = lida.
    const status = ack >= 3 ? 'lida' : ack === 2 ? 'entregue' : ack === 1 ? 'enviada' : null
    if (!idExterno || !status || p['fromMe'] === false) {
      return { tipo: 'ignorado', motivo: `recibo ${Number.isFinite(ack) ? ack : 'sem valor'}` }
    }
    return { tipo: 'status_mensagem', idExterno, status }
  }

  if (evento !== 'message') return { tipo: 'ignorado', motivo: `event=${evento || 'ausente'}` }
  if (p['fromMe'] === true) return { tipo: 'ignorado', motivo: 'mensagem própria (fromMe)' }

  const de = texto(p['from']) ?? ''
  if (de.endsWith('@g.us')) return { tipo: 'ignorado', motivo: 'mensagem de grupo' }
  if (/@(newsletter|broadcast)$/.test(de)) return { tipo: 'ignorado', motivo: 'canal ou status' }

  const idExterno = idNu(p['id'])
  if (!de || !idExterno) return { tipo: 'ignorado', motivo: 'sem remetente ou id' }

  const info = (((p['_data'] ?? {}) as Record<string, unknown>)['Info'] ?? {}) as Record<string, unknown>
  const segundos = Number(p['timestamp'])
  const recebidaEm = Number.isFinite(segundos) && segundos > 0 ? new Date(segundos * 1000) : new Date()
  const nomeRemetente = texto(info['PushName'])
  const corpoTexto = texto(p['body'])

  const midia = (p['media'] ?? null) as { url?: unknown; mimetype?: unknown } | null
  const mime = texto(midia?.mimetype)?.toLowerCase()
  const caminhoMidia = caminhoDoArquivo(midia?.url)

  let conteudo: Pick<MensagemEntrante, 'tipo' | 'texto' | 'midiaUrl' | 'mime'>
  if (p['hasMedia'] === true && caminhoMidia && mime?.startsWith('image/')) {
    conteudo = { tipo: 'imagem', midiaUrl: `${PREFIXO_MIDIA_WAHA}${caminhoMidia}`, mime, texto: corpoTexto }
  } else if (p['hasMedia'] === true && caminhoMidia && mime?.startsWith('audio/')) {
    conteudo = { tipo: 'audio', midiaUrl: `${PREFIXO_MIDIA_WAHA}${caminhoMidia}`, mime }
  } else if (corpoTexto) {
    conteudo = { tipo: 'texto', texto: corpoTexto }
  } else {
    return { tipo: 'ignorado', motivo: 'tipo de mídia ainda não suportado' }
  }

  const montar = (deE164: string): MensagemEntrante => ({
    deE164, idExterno, recebidaEm, ...(nomeRemetente ? { nomeRemetente } : {}), ...conteudo,
  })

  // `@c.us` traz o telefone. `@lid` é identificador interno do WhatsApp: o
  // telefone vem no `SenderAlt` quando o motor sabe, senão é resolvido depois.
  const telefone = telefoneDoJid(de) ?? telefoneDoJid(info['SenderAlt'])
  if (telefone) return { tipo: 'mensagem_entrante', mensagem: montar(telefone) }
  if (de.endsWith('@lid')) return { tipo: 'mensagem_de_lid', lid: de, montar }
  return { tipo: 'ignorado', motivo: 'remetente em formato desconhecido' }
}

/** Só o caminho do arquivo: o host que o WAHA escreve na URL não é confiável. */
function caminhoDoArquivo(url: unknown): string | undefined {
  const s = texto(url)
  if (!s) return undefined
  try {
    const u = new URL(s)
    return u.pathname.startsWith('/api/files/') ? `${u.pathname}${u.search}` : undefined
  } catch {
    return undefined
  }
}

export const CAPACIDADES_WAHA: CapacidadesCanal = {
  janela24h: false,
  aceitaTemplate: false,
  riscoBanimento: true,     // ⚠️ o risco é do protocolo, não de quem opera
  sessaoPodeCair: true,
  textoLivreSempre: true,
  // ⚠️ O WAHA tem `startTyping`, mas ainda não foi exercitado com número real.
  //    Declarado FALSE até a validação ao vivo: degradar é melhor que prometer.
  indicaDigitacao: false,
  mensagensInterativas: false,
}

interface Resposta {
  readonly status: number
  readonly corpo: Record<string, unknown> | null
  /** Sem resposta HTTP: estourou o prazo ou a rede falhou. */
  readonly semResposta?: 'tempo' | 'rede' | undefined
  readonly detalhe?: string | undefined
}

export interface OpcoesCanalWaha {
  readonly buscar?: typeof fetch | undefined
  readonly timeoutMs?: number | undefined
  /** Espera entre consultas enquanto a sessão sobe (injetável no teste). */
  readonly esperar?: ((ms: number) => Promise<void>) | undefined
}

const EVENTOS_WEBHOOK = ['message', 'message.ack', 'session.status'] as const

export class CanalWaha implements PortaCanal {
  readonly tipo = 'whatsapp_nao_oficial' as const
  readonly capacidades = CAPACIDADES_WAHA

  readonly #sessao: string
  readonly #canalId: string
  readonly #config: ConfigWaha | null
  readonly #buscar: typeof fetch
  readonly #timeout: number
  readonly #esperar: (ms: number) => Promise<void>

  constructor(cred: Credencial, config: ConfigWaha | null, opcoes: OpcoesCanalWaha = {}) {
    this.#sessao = cred['sessao'] ?? ''
    this.#canalId = cred['canalId'] ?? ''
    this.#config = config
    this.#buscar = opcoes.buscar ?? fetch
    this.#timeout = opcoes.timeoutMs ?? 15_000
    this.#esperar = opcoes.esperar ?? ((ms) => new Promise((ok) => setTimeout(ok, ms)))
  }

  async #chamar(metodo: string, caminho: string, corpo?: unknown, prazoMs?: number, aceitar = 'application/json'): Promise<Resposta> {
    if (!this.#config || !this.#sessao) {
      return { status: 0, corpo: null, semResposta: 'rede', detalhe: 'serviço de WhatsApp não configurado neste ambiente' }
    }
    const controle = new AbortController()
    const relogio = setTimeout(() => controle.abort(), prazoMs ?? this.#timeout)
    try {
      const resp = await this.#buscar(`${this.#config.base}${caminho}`, {
        method: metodo,
        signal: controle.signal,
        headers: {
          'x-api-key': this.#config.chave, accept: aceitar,
          ...(corpo === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(corpo === undefined ? {} : { body: JSON.stringify(corpo) }),
      })
      const json = (await resp.json().catch(() => null)) as Record<string, unknown> | null
      return { status: resp.status, corpo: json }
    } catch (erro) {
      if (erro instanceof Error && erro.name === 'AbortError') {
        return { status: 0, corpo: null, semResposta: 'tempo', detalhe: 'sem resposta no tempo' }
      }
      return { status: 0, corpo: null, semResposta: 'rede', detalhe: erro instanceof Error ? erro.message : String(erro) }
    } finally {
      clearTimeout(relogio)
    }
  }

  #s(): string { return encodeURIComponent(this.#sessao) }

  /** Prazo de uma chamada curta, nunca maior que o limite do adaptador. */
  #prazo(ms: number): number { return Math.min(ms, this.#timeout) }

  /** Estado da sessão no serviço; `null` quando ela ainda não existe. */
  async #estado(prazoMs?: number): Promise<{ status: string | null; config: Record<string, unknown> | null; resposta: Resposta }> {
    const r = await this.#chamar('GET', `/api/sessions/${this.#s()}`, undefined, prazoMs)
    if (r.status === 200 && r.corpo) {
      return { status: texto(r.corpo['status']) ?? '', config: (r.corpo['config'] ?? null) as Record<string, unknown> | null, resposta: r }
    }
    return { status: null, config: null, resposta: r }
  }

  /**
   * Traduz uma falha em motivo. ⚠️ Envio para sessão não pareada NÃO devolve
   * erro: fica pendurado até o prazo (medido). Por isso, quando a resposta é
   * ambígua, pergunta o estado da sessão — "o celular caiu" e "o serviço está
   * fora" pedem ações opostas de quem opera.
   */
  async #falha(r: Resposta): Promise<{ ok: false; motivo: 'canal_desconectado' | 'credencial_invalida' | 'indisponivel' | 'resposta_inesperada'; detalhe?: string | undefined }> {
    if (r.status === 401 || r.status === 403) return { ok: false, motivo: 'credencial_invalida', detalhe: 'chave do serviço de WhatsApp recusada' }
    if (r.semResposta === 'rede') return { ok: false, motivo: 'indisponivel', detalhe: r.detalhe }
    if (r.status === 404) return { ok: false, motivo: 'canal_desconectado', detalhe: 'número ainda não pareado — leia o QR' }

    const e = await this.#estado(this.#prazo(4_000))
    if (e.status !== null && e.status !== 'WORKING') {
      return { ok: false, motivo: 'canal_desconectado', detalhe: detalheDoEstado(e.status) }
    }
    if (e.status === null && e.resposta.status === 404) {
      return { ok: false, motivo: 'canal_desconectado', detalhe: 'número ainda não pareado — leia o QR' }
    }
    if (r.semResposta === 'tempo' || r.status >= 500) {
      return { ok: false, motivo: 'indisponivel', detalhe: r.detalhe ?? `HTTP ${r.status}` }
    }
    return { ok: false, motivo: 'resposta_inesperada', detalhe: mensagemDeErro(r.corpo) ?? `HTTP ${r.status}` }
  }

  /**
   * O chat do destino, perguntado ao WhatsApp. ⚠️ Número brasileiro pode estar
   * registrado com ou sem o nono dígito; montar `<telefone>@c.us` na mão entrega
   * no vazio. A resposta também separa "não tem WhatsApp" de falha de envio.
   */
  async #destino(paraE164: string): Promise<{ ok: true; chatId: string } | { ok: false; falha: ResultadoEnvio & { ok: false } }> {
    const telefone = paraE164.replace(/\D/g, '')
    const r = await this.#chamar(
      'GET', `/api/contacts/check-exists?phone=${encodeURIComponent(telefone)}&session=${this.#s()}`, undefined, this.#prazo(10_000))
    if (r.status !== 200 || !r.corpo) return { ok: false, falha: await this.#falha(r) }
    const chatId = texto(r.corpo['chatId'])
    if (r.corpo['numberExists'] !== true || !chatId) return { ok: false, falha: { ok: false, motivo: 'destino_invalido' } }
    return { ok: true, chatId }
  }

  async #enviar(caminho: string, paraE164: string, corpo: Record<string, unknown>): Promise<ResultadoEnvio> {
    const destino = await this.#destino(paraE164)
    if (!destino.ok) return destino.falha
    const r = await this.#chamar('POST', caminho, { session: this.#sessao, chatId: destino.chatId, ...corpo })
    if (r.status < 200 || r.status >= 300 || !r.corpo) return this.#falha(r)
    const idExterno = idNu(r.corpo['id'])
    if (!idExterno) return { ok: false, motivo: 'resposta_inesperada', detalhe: 'envio sem id' }
    return { ok: true, idExterno }
  }

  async enviarTexto(paraE164: string, mensagem: string): Promise<ResultadoEnvio> {
    return this.#enviar('/api/sendText', paraE164, { text: mensagem })
  }

  async enviarImagem(paraE164: string, imagem: string, legenda?: string): Promise<ResultadoEnvio> {
    return this.#enviar('/api/sendImage', paraE164, {
      file: arquivoDe(imagem, 'image/jpeg'), ...(legenda ? { caption: legenda } : {}),
    })
  }

  /** ⚠️ `convert: true`: o WhatsApp só toca como voz o que chega em ogg/opus. */
  async enviarAudio(paraE164: string, audio: string): Promise<ResultadoEnvio> {
    return this.#enviar('/api/sendVoice', paraE164, { file: arquivoDe(audio, 'audio/ogg; codecs=opus'), convert: true })
  }

  #mensagem(paraE164: string, idExterno: string): string {
    const chat = `${paraE164.replace(/\D/g, '')}@c.us`
    return `/api/${this.#s()}/chats/${encodeURIComponent(chat)}/messages/${encodeURIComponent(`true_${chat}_${idNu(idExterno)}`)}`
  }

  async apagarMensagem(paraE164: string, idExterno: string): Promise<ResultadoAcaoMensagem> {
    const r = await this.#chamar('DELETE', this.#mensagem(paraE164, idExterno))
    if (r.status >= 200 && r.status < 300) return { ok: true }
    return semIndefinido(await this.#falha(r))
  }

  async editarMensagem(paraE164: string, idExterno: string, novoTexto: string): Promise<ResultadoAcaoMensagem> {
    const r = await this.#chamar('PUT', this.#mensagem(paraE164, idExterno), { text: novoTexto })
    if (r.status >= 200 && r.status < 300) return { ok: true }
    return semIndefinido(await this.#falha(r))
  }

  /**
   * A sessão está de pé? ⚠️ Sessão PARADA (serviço reiniciou sem religar, alguém
   * parou) é religada aqui mesmo: ela continua pareada, só precisa subir — e
   * este método é o que o vigia chama a cada 5 min. Sessão que FALHOU não é
   * religada sozinha: se o aparelho foi desconectado, religar só geraria QR
   * que ninguém lê.
   */
  async verificarConexao(): Promise<{ conectado: boolean; detalhe?: string | undefined }> {
    const e = await this.#estado(this.#prazo(8_000))
    if (e.status === 'WORKING') return { conectado: true }
    if (e.status === 'STOPPED') {
      await this.#chamar('POST', `/api/sessions/${this.#s()}/start`, undefined, this.#prazo(8_000))
      return { conectado: false, detalhe: 'a sessão estava parada — religando' }
    }
    if (e.status !== null) return { conectado: false, detalhe: detalheDoEstado(e.status) }
    if (e.resposta.status === 404) return { conectado: false, detalhe: 'número ainda não pareado — leia o QR' }
    if (e.resposta.status === 401 || e.resposta.status === 403) return { conectado: false, detalhe: 'chave do serviço de WhatsApp recusada' }
    // ⚠️ Sem resposta do serviço NÃO é "sessão caiu": lança para o vigia não
    //    carimbar uma observação que não houve nem abrir alerta por engano.
    throw new Error(e.resposta.detalhe ?? `serviço de WhatsApp respondeu HTTP ${e.resposta.status}`)
  }

  #configDaSessao(): Record<string, unknown> {
    const cfg = this.#config!
    return {
      webhooks: [{
        url: `${cfg.webhookBase}/webhooks/waha/${this.#canalId}`,
        events: [...EVENTOS_WEBHOOK],
        hmac: { key: chaveHmacDoCanal(cfg.hmacSegredo, this.#canalId) },
        // ⚠️ Nossa API responde 500 quando a falha é NOSSA (banco fora): o WAHA
        //    tenta de novo, com espaço crescente, em vez de perder a mensagem.
        retries: { policy: 'exponential', delaySeconds: 2, attempts: 8 },
      }],
    }
  }

  /**
   * Deixa a sessão pronta para parear: cria na primeira vez, religa se parou e
   * corrige o webhook se o endereço mudou. Devolve quando ela está pedindo QR.
   */
  async #prepararPareamento(): Promise<{ ok: true } | { ok: false; motivo: string }> {
    if (!this.#config || !this.#sessao || !this.#canalId) {
      return { ok: false, motivo: 'serviço de WhatsApp não configurado neste ambiente' }
    }
    let e = await this.#estado(this.#prazo(8_000))
    if (e.status === null && e.resposta.status !== 404) {
      return { ok: false, motivo: 'não foi possível falar com o serviço de WhatsApp' }
    }
    if (e.status === 'WORKING') return { ok: false, motivo: 'este número já está conectado' }

    const config = this.#configDaSessao()
    if (e.status === null) {
      const r = await this.#chamar('POST', '/api/sessions', { name: this.#sessao, start: true, config })
      if (r.status < 200 || r.status >= 300) return { ok: false, motivo: 'o serviço de WhatsApp recusou criar a sessão' }
    } else {
      if (!mesmoWebhook(e.config, config)) {
        await this.#chamar('PUT', `/api/sessions/${this.#s()}`, { config })
      }
      if (e.status === 'STOPPED') await this.#chamar('POST', `/api/sessions/${this.#s()}/start`)
      else if (e.status === 'FAILED') await this.#chamar('POST', `/api/sessions/${this.#s()}/restart`)
    }

    // A sessão leva alguns segundos para sair de STARTING.
    for (let i = 0; i < 12; i++) {
      e = await this.#estado(this.#prazo(8_000))
      if (e.status === 'SCAN_QR_CODE') return { ok: true }
      if (e.status === 'WORKING') return { ok: false, motivo: 'este número já está conectado' }
      await this.#esperar(750)
    }
    return { ok: false, motivo: 'a sessão ainda está subindo — tente de novo em alguns segundos' }
  }

  async qrCode(): Promise<{ ok: true; imagemDataUrl: string } | { ok: false; motivo: string }> {
    const pronta = await this.#prepararPareamento()
    if (!pronta.ok) return pronta
    const r = await this.#chamar('GET', `/api/${this.#s()}/auth/qr`)
    const dados = texto(r.corpo?.['data'])
    if (r.status !== 200 || !dados) return { ok: false, motivo: 'qr indisponível — tente gerar outro' }
    return { ok: true, imagemDataUrl: `data:${texto(r.corpo?.['mimetype']) ?? 'image/png'};base64,${dados}` }
  }

  /** Alternativa ao QR: código de 8 caracteres digitado no celular. */
  async codigoPareamento(telefoneE164: string): Promise<ResultadoCodigoPareamento> {
    const telefone = telefoneE164.replace(/\D/g, '')
    if (telefone.length < 10) return { ok: false, motivo: 'informe o número com DDI e DDD' }
    const pronta = await this.#prepararPareamento()
    if (!pronta.ok) return pronta
    const r = await this.#chamar('POST', `/api/${this.#s()}/auth/request-code`, { phoneNumber: telefone })
    const codigo = texto(r.corpo?.['code'])
    if (r.status < 200 || r.status >= 300 || !codigo) {
      return { ok: false, motivo: 'o WhatsApp não gerou o código — confira o número ou use o QR' }
    }
    return { ok: true, codigo }
  }

  /**
   * O número saiu da frota: desconecta o aparelho no WhatsApp e apaga a sessão.
   * ⚠️ Sem isto o WhatsApp do cliente continuaria ligado a um serviço que não
   * mostra mais nada para ninguém. Best-effort: nunca lança.
   */
  async encerrar(): Promise<void> {
    await this.#chamar('POST', `/api/sessions/${this.#s()}/logout`, undefined, this.#prazo(8_000))
    await this.#chamar('DELETE', `/api/sessions/${this.#s()}`, undefined, this.#prazo(8_000))
  }

  /** Telefone de um remetente que chegou como `@lid`. `null` = o serviço não sabe. */
  async telefoneDoLid(lid: string): Promise<{ ok: true; telefone: string | null } | { ok: false }> {
    const r = await this.#chamar('GET', `/api/${this.#s()}/lids/${encodeURIComponent(lid)}`, undefined, this.#prazo(5_000))
    if (r.status !== 200 || !r.corpo) return { ok: false }
    return { ok: true, telefone: telefoneDoJid(r.corpo['pn']) ?? null }
  }

  /** Baixa uma mídia de entrada (`/api/files/...`) — só sai com a chave da API. */
  async baixarMidia(caminho: string): Promise<ResultadoMidiaBaixada> {
    if (!this.#config) return { ok: false, motivo: 'indisponivel', detalhe: 'serviço de WhatsApp não configurado neste ambiente' }
    if (!caminho.startsWith('/api/files/')) return { ok: false, motivo: 'nao_encontrada' }
    const controle = new AbortController()
    const relogio = setTimeout(() => controle.abort(), this.#timeout)
    try {
      const resp = await this.#buscar(`${this.#config.base}${caminho}`, {
        method: 'GET', signal: controle.signal, headers: { 'x-api-key': this.#config.chave },
      })
      if (resp.status === 401 || resp.status === 403) return { ok: false, motivo: 'credencial_invalida' }
      if (resp.status === 404) return { ok: false, motivo: 'nao_encontrada' }
      if (!resp.ok) return { ok: false, motivo: 'indisponivel', detalhe: `HTTP ${resp.status}` }
      const bytes = Buffer.from(await resp.arrayBuffer())
      if (bytes.length === 0) return { ok: false, motivo: 'resposta_inesperada', detalhe: 'mídia vazia' }
      if (bytes.length > LIMITE_BYTES) return { ok: false, motivo: 'muito_grande' }
      return { ok: true, bytes, mime: resp.headers.get('content-type') ?? 'application/octet-stream' }
    } catch (erro) {
      if (erro instanceof Error && erro.name === 'AbortError') return { ok: false, motivo: 'indisponivel', detalhe: 'sem resposta no tempo' }
      return { ok: false, motivo: 'indisponivel', detalhe: erro instanceof Error ? erro.message : String(erro) }
    } finally {
      clearTimeout(relogio)
    }
  }
}

function detalheDoEstado(status: string): string {
  if (status === 'SCAN_QR_CODE') return 'aguardando a leitura do QR'
  if (status === 'STARTING') return 'a sessão está subindo'
  if (status === 'STOPPED') return 'a sessão está parada'
  if (status === 'FAILED') return 'a sessão caiu — leia o QR de novo'
  return `sessão em ${status || 'estado desconhecido'}`
}

function mensagemDeErro(corpo: Record<string, unknown> | null): string | undefined {
  const excecao = (corpo?.['exception'] ?? null) as { message?: unknown } | null
  return texto(excecao?.message) ?? texto(corpo?.['message']) ?? texto(corpo?.['error'])
}

/** Data URL vira `{ mimetype, data }`; URL vira `{ mimetype, url }`. */
function arquivoDe(valor: string, mimePadrao: string): Record<string, string> {
  const m = /^data:([^;,]+)[^,]*;base64,(.+)$/i.exec(valor)
  if (m) return { mimetype: m[1]!.toLowerCase(), filename: 'arquivo', data: m[2]! }
  return { mimetype: mimePadrao, url: valor }
}

function mesmoWebhook(atual: Record<string, unknown> | null, desejada: Record<string, unknown>): boolean {
  const de = ((atual?.['webhooks'] ?? []) as { url?: unknown; hmac?: { key?: unknown } }[])[0]
  const para = (desejada['webhooks'] as { url: string; hmac: { key: string } }[])[0]!
  return de?.url === para.url && de?.hmac?.key === para.hmac.key
}

function semIndefinido(f: { ok: false; motivo: 'canal_desconectado' | 'credencial_invalida' | 'indisponivel' | 'resposta_inesperada'; detalhe?: string | undefined }): ResultadoAcaoMensagem {
  return f.detalhe === undefined ? { ok: false, motivo: f.motivo } : { ok: false, motivo: f.motivo, detalhe: f.detalhe }
}

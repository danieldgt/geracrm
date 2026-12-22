import type { FastifyInstance } from 'fastify'
import { sql, comTenantServico } from '../../db/index.js'
import {
  CanalWaha, chaveHmacDoCanal, credencialWaha, lerConfigWaha, parseWebhookWaha, sessaoDoCanal,
  verificarAssinaturaWaha, type ConfigWaha,
} from './canais/waha.js'
import { ingerirMensagemEntrante, registrarStatusMensagem } from './ingestao-mensagem.js'
import { aplicarConexaoObservada } from './vigia-canal.js'

/**
 * Webhook do WAHA — o serviço NOSSO de WhatsApp não-oficial (ADR-035).
 *
 * ⚠️ Sem o nosso JWT, como todo webhook: quem chama é o serviço. A autenticidade
 * vem da ASSINATURA (`X-Webhook-Hmac`, HMAC-SHA512 do corpo cru) com chave POR
 * CANAL — por isso o parser de buffer encapsulado, igual ao da Meta. Sem
 * assinatura válida, 401: o WAHA legítimo sempre assina.
 *
 * ⚠️ O código HTTP é INSTRUÇÃO: 2xx encerra; 5xx faz o WAHA tentar de novo (a
 * sessão é configurada com reenvio exponencial). Só falha NOSSA devolve 5xx.
 */
export interface DepsWebhookWaha {
  readonly config?: (() => ConfigWaha | null) | undefined
  /** Resolve `@lid` → telefone. Injetável: no teste não há serviço. */
  readonly telefoneDoLid?: ((canalId: string, lid: string, config: ConfigWaha) =>
    Promise<{ ok: true; telefone: string | null } | { ok: false }>) | undefined
}

export async function rotasWebhookWaha(app: FastifyInstance, deps: DepsWebhookWaha = {}): Promise<void> {
  const lerConfig = deps.config ?? (() => lerConfigWaha())
  const telefoneDoLid = deps.telefoneDoLid
    ?? ((canalId, lid, config) => new CanalWaha(credencialWaha(canalId), config).telefoneDoLid(lid))

  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => {
    const buf = body as Buffer
    ;(_req as unknown as { rawBody?: Buffer }).rawBody = buf
    try { done(null, buf.length ? JSON.parse(buf.toString('utf8')) : {}) }
    catch (e) { done(e as Error, undefined) }
  })

  app.post<{ Params: { canalId: string } }>('/webhooks/waha/:canalId', async (req, reply) => {
    const canalId = req.params.canalId.toLowerCase()
    if (!/^[0-9a-f-]{36}$/.test(canalId)) return reply.code(400).send({ erro: 'canal.id_invalido' })

    const config = lerConfig()
    if (!config) {
      req.log.error('WAHA não configurado — webhook recusado')
      return reply.code(401).send({ erro: 'nao_configurado' })
    }
    const raw = (req as unknown as { rawBody?: Buffer }).rawBody
    const assinatura = req.headers['x-webhook-hmac'] as string | undefined
    if (!raw || !verificarAssinaturaWaha(raw, assinatura, chaveHmacDoCanal(config.hmacSegredo, canalId))) {
      return reply.code(401).send({ erro: 'assinatura_invalida' })
    }

    const [canal] = await sql<{ tenant_id: string; provedor: string | null; arquivado_em: Date | null }[]>`
      SELECT tenant_id, provedor, arquivado_em FROM tenant_do_canal(${canalId}::uuid)`
    // ⚠️ 200 e descarta, nos dois casos: canal apagado ou arquivado é falha
    //    PERMANENTE — devolver erro só faria o serviço reenviar para sempre.
    if (!canal || canal.provedor !== 'waha') {
      req.log.warn({ canalId }, 'webhook WAHA de canal inexistente descartado')
      return reply.code(200).send({ ok: true, descartado: 'canal_inexistente' })
    }
    if (canal.arquivado_em) {
      req.log.warn({ canalId }, 'webhook de canal arquivado descartado')
      return reply.code(200).send({ ok: true, descartado: 'canal_arquivado' })
    }
    // Defesa em profundidade: o evento tem de ser da sessão DESTE canal.
    if ((req.body as { session?: unknown } | null)?.session !== sessaoDoCanal(canalId)) {
      req.log.warn({ canalId }, 'webhook WAHA de outra sessão descartado')
      return reply.code(200).send({ ok: true, descartado: 'sessao_divergente' })
    }

    const evento = parseWebhookWaha(req.body)
    if (evento.tipo === 'ignorado') {
      req.log.debug({ canalId, motivo: evento.motivo }, 'webhook ignorado')
      return reply.code(200).send({ ok: true, ignorado: evento.motivo })
    }

    try {
      if (evento.tipo === 'conexao') {
        const desfecho = await comTenantServico(canal.tenant_id, (tx) =>
          aplicarConexaoObservada(tx, canal.tenant_id, canalId, evento, new Date()))
        req.log.info({ canalId, conectado: evento.conectado, desfecho }, 'conexão do canal avisada pelo serviço')
        return reply.code(200).send({ ok: true, conexao: desfecho })
      }

      if (evento.tipo === 'status_mensagem') {
        await comTenantServico(canal.tenant_id, (tx) =>
          registrarStatusMensagem(tx, evento.idExterno, evento.status))
        return reply.code(200).send({ ok: true, status: evento.status })
      }

      let mensagem
      if (evento.tipo === 'mensagem_de_lid') {
        // ⚠️ Única rede antes do 2xx, e é para o NOSSO serviço: sem o telefone
        //    não há contato para a conversa. Falhou → 503 e o WAHA reenvia.
        const r = await telefoneDoLid(canalId, evento.lid, config)
        if (!r.ok) return reply.code(503).send({ erro: 'lid.indisponivel' })
        if (!r.telefone) {
          req.log.warn({ canalId }, 'remetente sem telefone conhecido — mensagem descartada')
          return reply.code(200).send({ ok: true, descartado: 'remetente_sem_telefone' })
        }
        mensagem = evento.montar(r.telefone)
      } else {
        mensagem = evento.mensagem
      }

      const r = await comTenantServico(canal.tenant_id, (tx) => ingerirMensagemEntrante(tx, canalId, mensagem))
      if (!r.ok) {
        req.log.warn({ canalId, motivo: r.motivo }, 'mensagem entrante descartada')
        return reply.code(200).send({ ok: true, descartado: r.motivo })
      }
      req.log.info(
        { canalId, conversaId: r.conversaId, duplicada: r.duplicada, leadNovo: r.leadNovo },
        'mensagem entrante ingerida',
      )
      if (r.posIngestaoFalhou) {
        req.log.warn({ canalId, conversaId: r.conversaId, erro: r.posIngestaoFalhou },
          'pós-ingestão NÃO agendada: ausência e mídia desta mensagem não sairão')
      }
      return reply.code(200).send({ ok: true })
    } catch (erro) {
      req.log.error({ erro, canalId }, 'falha ao processar webhook WAHA')
      return reply.code(500).send({ erro: 'erro.interno' })
    }
  })
}

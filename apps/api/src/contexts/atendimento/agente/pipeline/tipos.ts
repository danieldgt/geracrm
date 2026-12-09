import {
  MAX_TRECHO_GUARDRAIL,
  type AcaoGuardrail, type GravidadeGuardrail, type MarcaGuardrail, type ModoAgente, type ModoDoTurno,
  type MotivoHandoff, type PersonaResolvida,
} from '@geracrm/shared'
import type { Sql } from '../../../../db/index.js'
import type { Fala } from '../porta.js'
import type { EstadoAgente } from '../estado-agente.js'

/**
 * CONTRATOS DO PIPELINE DO TURNO (plano-port-playbook-am, raia P0; ADR-029).
 *
 * O turno do vendedor é uma sequência FIXA de etapas determinísticas em volta
 * do modelo. A ordem é código, não configuração:
 *
 *   modoEfetivo → [portão] → gatilhos → slots → teto(pré) → devolução → LLM →
 *   [guardrail R$] → números → filtro → pergunta → qualidade → objeções → envio → teto(pós)
 *
 * Os colchetes são etapas que já existiam em `vendedor.ts` e continuam lá. As
 * demais são pontos de extensão com dono (uma raia por arquivo em `pipeline/`).
 * A tela só ACRESCENTA restrição; nenhuma etapa é desligável pela interface.
 *
 * ⚠️ Etapa nunca lança para controlar fluxo: devolve uma decisão tipada. Se
 *    lançar, é bug — o worker devolve a tarefa à fila com backoff.
 */

export type { MarcaGuardrail, GravidadeGuardrail, AcaoGuardrail, EstadoAgente }

/** Uma mensagem entrante coberta por este turno (as da tarefa). */
export interface EntranteDoTurno {
  readonly id: string
  readonly tipo: string
  /** Texto como o modelo veria (`[áudio] …`, `[imagem] …`). */
  readonly texto: string
  /** Áudio ainda sem transcrição, com tentativas sobrando. */
  readonly transcricaoPendente: boolean
  /** Áudio cuja transcrição desistiu (teto de tentativas ou formato). */
  readonly transcricaoFalhou: boolean
}

/** O que toda etapa recebe. Imutável: etapa devolve, não altera. */
export interface ContextoPipeline {
  readonly tenantId: string
  readonly conversaId: string
  readonly canalId: string
  readonly contatoId: string
  /** Sessão ATIVA do agente nesta conversa; null quando o turno abrirá uma. */
  readonly sessaoId: string | null
  readonly modo: ModoDoTurno
  readonly agora: Date
  /**
   * A linha inteira de `agente_config` (`to_jsonb(ac.*)`): cada raia lê daqui
   * as SUAS colunas novas, com leitura tolerante (ausente → padrão).
   */
  readonly cfgExtra: Readonly<Record<string, unknown>>
  readonly persona: PersonaResolvida
  /** `agente_sessao.estado_agente` — uma chave por raia. `{}` sem sessão. */
  readonly estado: EstadoAgente
  /** Últimas falas (cliente e nós), em ordem cronológica. */
  readonly historico: readonly Fala[]
  readonly entrantes: readonly EntranteDoTurno[]
  /** O agente ainda não falou nesta conversa (no histórico carregado). */
  readonly primeiraResposta: boolean
  readonly foraDoExpediente: boolean
}

/** Patch raso em `estado_agente`: `{ [chaveDaRaia]: valor }`. */
export type PatchEstado = Readonly<Record<string, unknown>>

// ── antes do modelo ─────────────────────────────────────────────────────────

export type DecisaoPreLlm =
  /** Segue para a próxima etapa; `instrucoes` vão para a instrução do turno (operador). */
  | {
    readonly tipo: 'segue'; readonly instrucoes?: readonly string[] | undefined; readonly estado?: PatchEstado | undefined; readonly guardrails?: readonly MarcaGuardrail[] | undefined
    /**
     * Texto fixo que o RABO COMUM envia ANTES da resposta deste turno (ex.: a
     * abertura que identifica a assistente). Passa pelo filtro de saída e pela
     * rede final de R$, e fica registrado na decisão. Só sai se o turno chegar
     * ao envio (falha do modelo ou handoff sem modelo descartam o prefixo).
     */
    readonly prefixo?: readonly string[] | undefined
    readonly efeitos?: readonly EfeitoPosEnvio[] | undefined
  }
  /** Responde com texto fixo, SEM chamar o modelo (abertura, "sou uma assistente"…). */
  | { readonly tipo: 'resposta_fixa'; readonly mensagens: readonly string[]; readonly handoff?: { readonly motivo: MotivoHandoff; readonly resumo: string } | undefined; readonly estado?: PatchEstado | undefined; readonly guardrails?: readonly MarcaGuardrail[] | undefined; readonly efeitos?: readonly EfeitoPosEnvio[] | undefined }
  /** Entrega ao humano sem modelo; `avisoCliente` só sai em autônomo. */
  | { readonly tipo: 'handoff'; readonly motivo: MotivoHandoff; readonly resumo: string; readonly avisoCliente: string | null; readonly guardrails?: readonly MarcaGuardrail[] | undefined }
  /** Não responde (áudio ainda transcrevendo, opt-out já registrado…). */
  | { readonly tipo: 'silencio'; readonly motivo: string }

/** Uma mensagem que o rabo do turno efetivamente entregou ao gateway com sucesso. */
export interface EnvioDoTurno { readonly texto: string; readonly mensagemId: string }

/**
 * EFEITO PÓS-ENVIO de uma etapa pré-modelo (ex.: registrar o opt-out DEPOIS da
 * confirmação; registrar o aviso de privacidade SÓ se a abertura saiu).
 *
 * Roda dentro da transação de persistência do rabo comum, DEPOIS da tentativa
 * de envio, em TODA saída do rabo — enviado, envio recusado, turno superado,
 * sombra/assistido (nada enviado). Nunca em simulação/copiloto. As marcas que
 * devolve entram na decisão do turno. `enviadas` só tem o que o gateway aceitou.
 */
export interface EfeitoPosEnvio {
  readonly nome: string
  executar(tx: Sql, r: { readonly enviadas: readonly EnvioDoTurno[]; readonly sessaoId: string | null }): Promise<readonly MarcaGuardrail[]>
}

export interface EtapaPreLlm {
  readonly nome: string
  executar(ctx: ContextoPipeline): Promise<DecisaoPreLlm>
}

/** Modo efetivo: o mais restritivo entre tenant, número e recorte (P14). */
export interface EntradaModoEfetivo {
  readonly tenantId: string
  readonly canalId: string
  readonly contatoId: string
  /** `agente_config.modo` do número. */
  readonly modoDoNumero: ModoAgente
  readonly cfgExtra: Readonly<Record<string, unknown>>
  readonly agora: Date
}
export interface DecisaoModoEfetivo {
  readonly modo: ModoAgente
  /** Por que ficou mais restritivo que o do número (auditoria); null = igual. */
  readonly motivo: string | null
}
export interface EtapaModoEfetivo {
  readonly nome: string
  decidir(entrada: EntradaModoEfetivo): Promise<DecisaoModoEfetivo>
}

// ── depois do modelo ────────────────────────────────────────────────────────

export interface EntradaPosResposta {
  readonly mensagens: readonly string[]
  readonly handoff: { readonly motivo: string; readonly resumo: string } | null
  /** Centavos que vieram de ferramenta neste turno (guardrail R$). */
  readonly centavosVistos: ReadonlySet<number>
  /**
   * Números de negócio (%, quantidade, prazo) que vieram de fonte (P7): as
   * ferramentas do turno e, como fonte GERAL (nunca de %), as quantidades do
   * pedido aberto (P0c-a).
   */
  readonly numerosVistos: ReadonlySet<number>
  /**
   * Números com peso de FALA DO CLIENTE, vindos de fora das mensagens do turno:
   * a memória do contato (P0c-a). ⚠️ A memória é escrita pelo modelo
   * (`memoria_anotar`), então nunca é fonte geral — só abona número NÃO
   * bloqueante e nunca percentual, como o que o cliente escreveu. Ausente = vazio.
   */
  readonly numerosDoCliente?: ReadonlySet<number> | undefined
  /**
   * Uma ferramenta de catálogo/estoque devolveu saldo BAIXO apurado neste turno
   * (0 < saldo ≤ `LIMIAR_ESCASSEZ`, registro de ferramentas). Só isso abona escassez ("restam poucas
   * unidades") no filtro de saída. Ausente = false (fail-closed).
   */
  readonly saldoBaixoVisto?: boolean | undefined
  /**
   * TODO texto fixo do turno — escrito pelo código, não pelo modelo: o prefixo
   * das etapas pré-modelo (a abertura da P4) e, quando há, as respostas fixas
   * de etapa. Quem acrescentar texto fixo ao turno o acrescenta aqui também. Vai
   * junto para que as regras de qualidade (P12) o tratem como isento — avaliar
   * a abertura como se fosse fala do modelo puniria o texto aprovado. Ausente = [].
   */
  readonly mensagensFixas?: readonly string[] | undefined
  readonly falasAnterioresDoAgente: readonly string[]
  /**
   * As mensagens são o PREFIXO fixo do sistema (abertura com identificação e aviso
   * de privacidade), não a resposta do modelo: o filtro não aplica os limites de
   * estilo do playbook — cortar o aviso para caber no estilo seria desligar um
   * guardrail pela tela (revisão P17). Isenção pela ORIGEM, nunca pelo texto.
   */
  readonly prefixo?: boolean | undefined
  /**
   * Objeções que `registrar_objecao` registrou NESTE turno, na ordem (G2). A
   * etapa `objecoes-seguidas` as acumula no estado e decide a entrega; as regras
   * de qualidade sabem se o turno registrou. Ausente = nenhuma.
   */
  readonly objecoesDoTurno?: readonly { readonly codigo: string; readonly revertida: boolean }[] | undefined
}

export interface ResultadoPosResposta {
  readonly mensagens: readonly string[]
  readonly guardrails: readonly MarcaGuardrail[]
  /**
   * Barra a resposta: a cadeia para, a resposta vira `mensagensSubstitutas`
   * (ou nada) e o turno entrega ao humano com este motivo.
   */
  readonly bloquear?: { readonly motivo: MotivoHandoff; readonly resumo: string; readonly mensagensSubstitutas?: readonly string[] | undefined } | undefined
  readonly estado?: PatchEstado | undefined
}

export interface EtapaPosResposta {
  readonly nome: string
  executar(ctx: ContextoPipeline, entrada: EntradaPosResposta): Promise<ResultadoPosResposta>
}

// ── teto por conversa (P6) ──────────────────────────────────────────────────

export type DecisaoPosTurno =
  | { readonly tipo: 'segue' }
  /** Responde (já respondeu) e transfere EM SILÊNCIO — sem aviso ao cliente. */
  | { readonly tipo: 'handoff'; readonly motivo: MotivoHandoff; readonly resumo: string }

export interface EtapaTetoConversa {
  readonly nome: string
  /** Pré-LLM: sessão que já passou do teto nem chama o modelo. */
  antes(ctx: ContextoPipeline): Promise<DecisaoPreLlm>
  /**
   * Pós-envio e ANTES da persistência: a decisão gravada já sai com o handoff.
   * ⚠️ `custoCentavos` é o custo DESTE turno; o `custo_centavos` da sessão
   *    ainda NÃO o inclui — some os dois.
   */
  depois(ctx: ContextoPipeline, turno: { readonly custoCentavos: number }): Promise<DecisaoPosTurno>
}

// ── falha do provedor (P5) ──────────────────────────────────────────────────

export const CLASSES_FALHA = ['fatal', 'transitoria', 'requisicao', 'formato'] as const
export type ClasseFalha = (typeof CLASSES_FALHA)[number]

export interface EntradaFalha {
  /** `MotivoFalhaLlm` do laço, ou 'formato' quando a saída não passou no schema. */
  readonly motivo: string
  readonly detalhe: string
  readonly executouFerramentas: boolean
  readonly estado: EstadoAgente
  /**
   * Quantas vezes ESTA tarefa já foi pega pelo worker (1 na primeira). A fila
   * desiste em `MAX_TENTATIVAS` (fila.ts): `aviso_e_reagendar` na última
   * tentativa não reagenda — o worker conclui a tarefa.
   */
  readonly tentativas: number
  /**
   * The turn deadline (`agente_config.prazo_turno_ms`) cut the model off (`rastro.parouPor === 'prazo'`).
   * ⚠️ It is OUR limit, not the provider: the alert must point at the number's deadline (2026-12-08:
   *    a free model needing 20–45 s against a 20 s deadline showed up as "provider unstable").
   */
  readonly prazoEstourado?: boolean | undefined
}

export interface DecisaoFalha {
  readonly acao: 'handoff' | 'aviso_e_reagendar' | 'registrar'
  readonly classe: ClasseFalha
  /** Texto ao cliente — só sai em autônomo. null = nenhum aviso. */
  readonly avisoCliente: string | null
  readonly reagendarEmMs?: number | undefined
  /** Patch em `estado_agente` (ex.: contagem de falhas), gravado depois de garantir a sessão. */
  readonly estado?: PatchEstado | undefined
}

export interface PoliticaFalha {
  readonly nome: string
  decidir(ctx: ContextoPipeline, entrada: EntradaFalha): Promise<DecisaoFalha>
}

// ── o pipeline montado ──────────────────────────────────────────────────────

/** As etapas na ordem fixa. Testes trocam uma por uma etapa falsa via `DepsTurno.pipeline`. */
export interface PipelineDoTurno {
  readonly modoEfetivo: EtapaModoEfetivo
  readonly gatilhos: EtapaPreLlm
  readonly slots: EtapaPreLlm
  readonly teto: EtapaTetoConversa
  /** Recado de "Devolver ao agente" (G1): última etapa pré-modelo, só acrescenta instrução. */
  readonly devolucao: EtapaPreLlm
  /** Roteiro do pós-venda aberto na sessão (G3): depois da devolução, só acrescenta instrução. */
  readonly posVenda: EtapaPreLlm
  /** C3: só registra o efeito pós-envio da agenda (oferta enviada, evento sem confirmação). Última pré-modelo. */
  readonly reuniaoPosEnvio: EtapaPreLlm
  readonly numeros: EtapaPosResposta
  /** C3: horário/marcação de reunião só com fonte no turno (depois dos números). */
  readonly reuniao: EtapaPosResposta
  readonly filtro: EtapaPosResposta
  readonly pergunta: EtapaPosResposta
  readonly qualidade: EtapaPosResposta
  /** 3ª objeção não revertida seguida → entrega ao humano (G2). Última etapa depois do modelo. */
  readonly objecoes: EtapaPosResposta
  readonly falha: PoliticaFalha
}

// ── marcas ─────────────────────────────────────────────────────────────────

/** Mascara CPF/CNPJ/telefone num texto antes de gravar. */
export function mascararTexto(v: string): string {
  return v.replace(/\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/g, '***')
    .replace(/\b\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2}\b/g, '***')
    .replace(/\b55\d{10,11}\b/g, '55***')
}

/** Cria uma marca com o trecho mascarado e cortado em 160 — o único jeito de criar uma. */
export function marca(
  etapa: string, codigo: string, gravidade: GravidadeGuardrail, acao: AcaoGuardrail, trecho?: string,
): MarcaGuardrail {
  return {
    etapa, codigo, gravidade, acao,
    ...(trecho ? { trecho: mascararTexto(trecho).slice(0, MAX_TRECHO_GUARDRAIL) } : {}),
  }
}

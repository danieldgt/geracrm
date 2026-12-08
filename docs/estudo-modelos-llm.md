# Estudo — modelos de IA para o vendedor: o que serve, o que é grátis, e como o cliente escolhe

> 2026-10-04. Pergunta do dono: "quais LLMs gratuitas dão conta do nosso escopo, e como deixar o
> cliente do CRM escolher o modelo — com a Gera3 controlando o que cada cliente pode usar?"

## 0. Revisão de 2026-12-08 — teste prático dos gratuitos (substitui a tabela do §2)

> Motivo: alerta "IA do agente falhou (transitoria: indisponivel)" em produção (principal só com
> `:free` do OpenRouter, sem reserva) e pedido do dono para reavaliar os modelos gratuitos.

### 0.1 O que mudou desde outubro

- **Groq desligou o Llama 3.3 70B e o Llama 3.1 8B em 16/08/2026** — a nossa chave recebe 404.
  Restam GPT-OSS 120B, GPT-OSS 20B e Qwen 3.8 27B. ⚠️ `llama-3.3-70b-versatile` ainda é o
  `modeloPadrao` do Groq em `fabrica-ferramentas.ts`: reserva `groq` sem `IA_RESERVA_MODELO` cai no 404.
  Limite medido na nossa chave (cabeçalhos): **1.000 req/dia e 8.000 tokens/min** (a documentação
  fala em 200 mil tokens/dia).
- **Cerebras não tem mais plano gratuito permanente**: só um crédito de teste de US$ 5 por 30 dias, com cartão.
- **Gemini**: o 2.5 Flash saiu do plano gratuito; hoje são gratuitos o 3.8/3.6 Flash, o 3.5/3.1 Flash-Lite e
  o 4 Hydrogen — mas a tabela oficial diz que, **no plano gratuito, os dados são usados para melhorar os
  produtos do Google**. Para conversa de cliente (LGPD): não.
- **OpenRouter**: o `qwen/qwen3-coder:free` do catálogo não existe mais; sobram 12 gratuitos. A conta
  já comprou crédito, então tem **1.000 chamadas gratuitas/dia** e 20/min. Os gratuitos mais
  procurados (Gemma 4, Particle) devolveram 429 do fornecedor em todas as tentativas. Alguns
  fornecedores gratuitos treinam com os dados — conferir na conta a opção de privacidade dos
  modelos gratuitos.
- **Cloudflare Workers AI (candidato novo)**: 10 mil neurons/dia grátis, **não treina com o conteúdo
  do cliente**, e já temos conta e token (embeddings). Qwen3 30B e Nemotron 3 120B foram
  descontinuados em 20/11; DeepSeek V4.1 Flash e GLM 5.3 exigem o plano Workers Paid.
- **Mistral (Experiment)** continua treinando com os dados, a menos que se desligue a opção, e
  aceita 1 req/s. **NVIDIA build.nvidia.com** é para avaliação, não para produção.

### 0.2 O teste

Um turno de vendedor em pt-BR — *"Bom dia! Vocês têm detergente neutro de 5 litros? Quanto fica
10 unidades?"* — com duas ferramentas (`buscar_produto`, `cotar`) e o esquema da resposta, 3 vezes
por modelo. **Passa** quem chama as duas ferramentas, devolve JSON válido, dá o total certo
(R$ 189,00) e não inventa número. Dois jeitos de chamar:

- **A — como o adaptador faz hoje** (`openrouter-ferramentas.ts`): ferramentas e
  `response_format: json_schema` com `strict`, juntos, desde a 1ª rodada.
- **B — em dois tempos**: rodadas de ferramenta sem `response_format`; o JSON é pedido numa chamada
  final sem ferramentas (json_schema → json_object → nada).

| Modelo | Onde | A (hoje) | B | Tempo/turno (B) | Nota |
|---|---|---|---|---|---|
| **Nemotron 3.5 Super VL** (o de produção) | OpenRouter `:free` | **0/3** — "vou verificar" e para | **3/3** | ~10 s | |
| **Nemotron 3 Ultra 550B** | OpenRouter `:free` | 0/3 | **3/3** | 15–20 s | respostas mais completas |
| Nemotron 3.5 Lightning | OpenRouter `:free` | 0/3 (1× disse preço sem consultar) | 3/3 | 14–17 s | |
| `openrouter/free` | OpenRouter | 0/3 | 3/3 | 20–41 s | lento; muda de modelo a cada chamada |
| Gemma 4 31B / 26B, Particle 1 | OpenRouter `:free` | 429 | 429 | — | fornecedor saturado |
| Flint 1.1, Nemotron Nano Omni | OpenRouter `:free` | 0/3 | — | — | |
| ScaleDown toolcall | OpenRouter `:free` | falha | — | — | só devolve chamada de ferramenta |
| GPT-OSS 120B | Groq | 0/3 (erro do Groq) | 3/3¹ | 7–14 s | ¹ o Groq recusa `strict` com campo opcional; passou com json_object |
| GPT-OSS 20B | Groq | 1/3 | 1/3 | 2–3 s | sem esquema, troca `mensagens` por `messages` |
| Qwen 3.8 27B | Groq | 0/3 | 0/3 | < 2 s | não chama ferramenta |
| **GLM 4.7 Flash** | Cloudflare | **3/3** | — | 6–8 s | o mais barato em neurons |
| **GPT-OSS 120B** | Cloudflare | **3/3** | — | 9–13 s | |
| GPT-OSS 20B | Cloudflare | 3/3 | — | 4–27 s | latência irregular |
| Qwen 3.8 27B | Cloudflare | 0/3 — **inventou o preço nas 3** | — | — | perigoso |
| Mistral Small 3.1, Llama 3.3 70B, Gemma 4 26B | Cloudflare | 0/3 | — | — | não chamam ferramenta |

O que o teste mostra: **com o adaptador de hoje, nenhum gratuito do OpenRouter chama ferramenta** —
o `json_schema` com `strict` na mesma chamada força a resposta final na hora. O mesmo modelo, em dois
tempos, acerta 3/3. A Cloudflare respeita ferramentas e esquema juntos.

⚠️ Limites do teste: 3 execuções por modelo, cenário curto (~1,5 mil tokens; o prompt real tem
3–5 mil), uma única janela de horário (8/12, ~13h UTC). Serve para **eliminar**, não para aprovar:
antes de liberar um modelo, rodar as conversas douradas (`IA_E2E=1`) com ele.

### 0.3 Quanto cabe no gratuito (turno real ≈ 3 chamadas × 5 mil tokens)

| Onde | Limite | Turnos/dia, mais ou menos |
|---|---|---|
| OpenRouter `:free` | 1.000 chamadas/dia na conta, 20/min | ~300 — o limite de verdade é o 429 do fornecedor |
| Groq | 8.000 tokens/min, 200 mil/dia | ~13; e uma chamada de 5 mil tokens por minuto |
| Cloudflare (10 mil neurons/dia, divididos com os embeddings) | GLM 4.7 Flash / GPT-OSS 20B / GPT-OSS 120B | ~90 / ~34 / ~19 |

### 0.4 Lista recomendada

**Usar** (depois das ações de engenharia em 0.5):
1. **Principal:** OpenRouter `nvidia/nemotron-3.5-super-vl:free`, com
   `nvidia/nemotron-3-ultra-550b-a55b:free` como 2º da cadeia (`IA_MODELO` com os dois).
2. **Reserva:** Cloudflare `@cf/zai-org/glm-4.7-flash` — passa no jeito atual de chamar, não treina
   com dados, ~90 turnos/dia grátis e outro fornecedor (cai junto só se a Cloudflare cair).
   Alternativa na mesma conta: `@cf/openai/gpt-oss-120b` (melhor, mas ~19 turnos/dia).

**Com cautela:** `openrouter/free` (lento), Nemotron 3.5 Lightning, GPT-OSS 120B no Groq (os
8 mil tokens/min não aguentam conversa simultânea), GPT-OSS 20B na Cloudflare.

**Não usar:** Qwen 3.8 27B (não chama ferramenta no Groq; inventa preço na Cloudflare), Mistral
Small 3.1, Llama 3.3 70B, Gemma 4, Particle, ScaleDown; Gemini gratuito e Mistral Experiment
(treinam com os dados); Cerebras (sem gratuito); NVIDIA build (não é produção).

### 0.5 Ações

Engenharia — **feito em 2026-12-08** (branch `fix/agente-llm-dois-tempos`):
1. **Adaptador OpenAI-compatível em dois tempos** (`openrouter-ferramentas.ts`): sem
   `response_format` enquanto houver ferramenta; quando o modelo para de chamar ferramenta e o texto
   não passa no esquema, uma chamada final sem ferramentas pede o JSON (json_schema → json_object →
   nada). O `tool_use_failed`/`output_parse_failed` do Groq vai pelo mesmo caminho. Custa +1 chamada
   só quando o modelo não devolve o JSON sozinho; se essa chamada falhar, vale o texto que o modelo
   já tinha dado (degrada em vez de derrubar o turno). Pedido sem ferramenta (juiz, extração) segue
   com `json_schema` desde a 1ª chamada.
2. **Preset `cloudflare`** (URL com `CLOUDFLARE_ACCOUNT_ID`, chave `CLOUDFLARE_AI_TOKEN`) na fábrica,
   na reserva e no console.
3. `COMPAT.groq.modeloPadrao` → `openai/gpt-oss-120b`.
4. Migration `0148`: desativa `groq-llama-3-3-70b`, `groq-llama-3-1-8b`, `cerebras-llama-3-3-70b`,
   `gemini-2-5-flash` e `openrouter-qwen3-coder-free` (número que tinha escolhido um deles cai no
   `IA_MODELO`); inclui os dois Nemotron e os dois da Cloudflare, todos fora do padrão — o staff
   libera por cliente.

Prova com o adaptador novo contra os fornecedores reais (mesmo cenário, esquema real do vendedor,
3 execuções): Nemotron 3.5 Super `:free` **3/3** (10–33 s); cadeia Nemotron Super + Ultra **3/3**
(~10 s); GPT-OSS 120B no Groq **3/3** (~4 s); GLM 4.7 Flash na Cloudflare chamou as ferramentas nas
3, mas numa delas deu só o preço unitário, sem o total.

Dono (Railway), depois do deploy: `IA_MODELO` com a cadeia de 0.4,
`IA_RESERVA_PROVEDOR=cloudflare`, `IA_RESERVA_MODELO=@cf/zai-org/glm-4.7-flash` (**feito em
2026-12-08**); e, no OpenRouter, desligar os modelos gratuitos que treinam com os dados.

#### 0.6 Pedido de ponta a ponta com o modelo real (2026-12-08, tarde)

Os cenários de pedido dos evals (`IA_E2E=1`, Nemotron `:free` + reserva Cloudflare, banco real)
montaram, propuseram e confirmaram o pedido — e acharam quatro defeitos, corrigidos na branch
`fix/agente-llm-repetir-chamada`:

1. **Prazo do turno curto para modelo gratuito.** O padrão do número é **20 s**
   (`agente_config.prazo_turno_ms`); um pedido com busca + 3 itens + proposta faz 4–5 chamadas e
   passa disso no Nemotron gratuito (20–45 s). O corte no meio da leitura aparecia como "corpo
   vazio" — parecia o fornecedor, era o prazo. Agora o rastro diz "prazo do turno estourado".
   ⚠️ Com modelo gratuito, subir o "Prazo do turno" do número para 60 000 ms (tela do agente,
   avançado); com 60 s, 2 de 3 pedidos em grade passaram.
2. **Teto escondido de 45 s no adaptador** OpenAI-compatível: cortava o prazo de 60 s do número e
   os 90 s da sugestão do playbook. Agora vale o prazo do pedido.
3. **Teto de saída baixo para modelo que raciocina** (o raciocínio conta como saída): juiz com 900 e
   turno do vendedor com 1 500 paravam por `length` antes da resposta. Agora 4 000 nos dois.
4. **O adaptador tratava toda chamada como resposta do vendedor**: o system pedia
   `{"mensagens":…}` e a saída sem `mensagens` virava texto. O juiz de qualidade e a sugestão do
   playbook nunca funcionaram pelo OpenRouter/Groq/Cloudflare (só pelo Claude). Agora o esquema
   pedido decide.

E uma proteção: falha passageira de UMA chamada (corpo vazio de verdade, 429, 5xx, rede) é repetida
uma vez — seguro depois de ferramenta, porque nada roda de novo. Com o juiz corrigido, a média do
juiz real nos cenários de pedido foi 4,3/5.

Fontes da revisão: [OpenRouter — limites](https://openrouter.ai/docs/api/reference/limits) ·
[OpenRouter — privacidade](https://openrouter.ai/docs/guides/privacy/logging) ·
[Groq — limites](https://console.groq.com/docs/rate-limits) · [Groq — descontinuados](https://console.groq.com/docs/deprecations) ·
[Gemini — preços](https://ai.google.dev/gemini-api/docs/pricing) · [Cerebras — limites](https://inference-docs.cerebras.ai/support/rate-limits) ·
[Cloudflare Workers AI — preços](https://developers.cloudflare.com/workers-ai/platform/pricing/) ·
[Cloudflare — uso de dados](https://developers.cloudflare.com/workers-ai/platform/data-usage/) ·
[Mistral — dados do Experiment](https://help.mistral.ai/en/articles/323757-do-you-use-my-user-data-to-train-your-artificial-intelligence-models) ·
[NVIDIA — limites do build](https://forums.developer.nvidia.com/t/api-rate-limit-increase-is-not-granted-by-requesting-it-here/368420).
Números da nossa conta: API `/models` e `/key` do OpenRouter, `/models` e cabeçalhos do Groq,
catálogo da Cloudflare — todos consultados em 2026-12-08.

## 1. O que o nosso escopo exige do modelo

O vendedor (ADR-023) não é um chatbot de texto: a cada turno ele precisa **chamar ferramentas**
(buscar catálogo, cotar, montar pedido, propor), **devolver JSON no esquema** `respostaDoAgente`,
escrever **português brasileiro natural** e **respeitar regras** ("número só se veio de ferramenta").
Isso elimina a maioria dos modelos pequenos: sem tool calling confiável, o agente não vende — só
conversa. Critérios, em ordem:

1. Tool calling estável (chama a ferramenta certa com argumentos válidos, várias rodadas).
2. Saída estruturada (ou pelo menos obedece "responda só JSON" — o adaptador já tolera texto cru).
3. Português do Brasil sem sotaque de tradução.
4. Latência compatível com chat (< 5 s por chamada).
5. Limite gratuito que caiba numa loja pequena (dezenas de conversas/dia ≈ 300–600 chamadas).

## 2. Levantamento (out/2026) — desatualizado, ver §0

| Fornecedor / modelo | Grátis? | Limite gratuito | Ferramentas | pt-BR | Veredito para vender |
|---|---|---|---|---|---|
| **Groq · GPT-OSS 120B** | sim | 30 req/min, 1 000 req/dia, 8k tokens/min | sim | bom | **melhor gratuito** |
| **Groq · Llama 3.3 70B** | sim | 30 req/min, 1 000 req/dia, 12k tokens/min | sim | bom | ótimo para começar |
| Groq · GPT-OSS 20B | sim | 30 req/min, 1 000 req/dia | sim | ok | loja pequena |
| Groq · Llama 3.1 8B | sim | 14 400 req/dia | fraco | fraco | só triagem |
| Cerebras · Llama 3.3 70B / Qwen3 235B | sim | 30 req/min, 1 M tokens/dia, **contexto 8k** | sim | bom | reserva do Groq (8k aperta com histórico) |
| Gemini 2.5 Flash (AI Studio) | sim | ~5 req/min, ~100 req/dia desde abr/2026 | sim | muito bom | cota pequena demais |
| Mistral (Experiment) | sim | ~1 bi tokens/mês | sim | bom | **exige opt-in de treinar com os dados** — LGPD: não |
| OpenRouter `openrouter/free` | sim | varia | filtra quem aceita | varia | funciona; qualidade oscila a cada chamada |
| OpenRouter `qwen/qwen3-coder:free` | sim | varia | sim | ok | razoável |
| OpenRouter `cohere/north-mini-code:free` | sim | varia | diz que sim | ok | **ignorou o formato em produção** — não usar |
| Maritaca · Sabiá 3.1 | não (barato) | R$ 5 / R$ 10 por 1 M tokens | verificar | **o melhor pt-BR** | ótimo custo/benefício nacional |
| Claude Sonnet 5.5 | não | US$ 2 / 10 por 1 M | excelente | excelente | operação diária |
| Claude Opus 5.5 | não | US$ 4 / 20 por 1 M (cache -60%) | excelente | excelente | autônomo sem susto |

Observações que mudam a decisão:
- O limite que morde no Groq é **tokens por minuto**, não req/dia: um turno do vendedor tem ~3–5k
  tokens de prompt (persona + políticas + histórico). Com 8–12k TPM, cabem 2–3 turnos por minuto
  por chave — suficiente para uma loja, insuficiente para dez. A chave é por organização.
- Modelo gratuito **não garante formato**: por isso o adaptador escreve o esquema no prompt,
  tenta `json_schema` → `json_object` → nada, e aceita texto cru como uma mensagem (confiança
  baixa). O guardrail numérico e a alçada continuam valendo — a segurança não depende do modelo.
- LGPD: conversa de cliente vai para o fornecedor. Groq, Cerebras e OpenRouter (modelos pagos)
  não treinam com dados por padrão; Mistral Experiment e vários `:free` do OpenRouter **podem**.
  O catálogo registra isso na observação, e a tela mostra.

## 3. A pergunta de produto: quem escolhe o quê

Três camadas, cada uma com um dono:

| Camada | Quem decide | Onde mora | Exemplo |
|---|---|---|---|
| **Catálogo** — o que o produto sabe operar | Gera3 (engenharia) | `modelo_ia` (global, 0093) | "Groq GPT-OSS 120B, grátis, ferramentas, qualidade 4" |
| **Permissão** — o que este cliente pode escolher | Gera3 (comercial/staff), por cliente ou plano | `tenant_modelo_ia` | "Loja X: só os gratuitos"; "Loja Y: + Sonnet" |
| **Escolha** — qual modelo este número usa | O cliente, na tela do agente | `agente_config.modelo` (código do catálogo) | "WhatsApp Loja Centro: Llama 3.3 70B" |

Regras:
- A **chave do fornecedor é nossa**, uma por fornecedor, no ambiente. O cliente escolhe o modelo,
  nunca vê credencial. Fornecedor sem chave no servidor aparece como **indisponível**, com o nome
  da variável — nunca some em silêncio (ADR-008).
- Sem permissão explícita, o cliente vê os modelos marcados `padrao_novos_tenants` (hoje: os
  gratuitos do Groq + Opus/Sonnet). Comercial restringe ou amplia por cliente.
- Trocar de modelo vale na próxima mensagem; a decisão de cada turno grava qual modelo respondeu
  (`agente_decisao.modelo`), então custo e qualidade são comparáveis por modelo no painel.
- Cobrança: o plano pode incluir um modelo gratuito e cobrar excedente dos pagos; o custo
  estimado por turno já existe (`custo_centavos`) para isso.

## 4. Como ficou implementado

- `modelo_ia` + `tenant_modelo_ia` (0093), catálogo inicial com 12 entradas.
- API: `GET /v1/agente/modelos` (o que este tenant pode escolher, com `disponivel` e
  `motivoIndisponivel`); PUT do agente valida `modelo` contra a permissão; staff:
  `GET/PUT /v1/plataforma/clientes/:id/modelos`.
- Fábrica: o código do catálogo resolve `{provedor, modelo}` e monta o adaptador certo
  (Claude, OpenRouter, Groq, Gemini, Cerebras, Maritaca — os cinco últimos pelo fio OpenAI).
- Console: seletor de modelo na tela do agente (grátis/pago, ferramentas, qualidade, custo,
  indisponível com motivo); na Plataforma → Clientes, a lista de modelos permitidos por cliente.

## 5. Recomendação de operação

1. **Hoje, sem orçamento:** `GROQ_API_KEY` no servidor; catálogo libera `groq-gpt-oss-120b` e
   `groq-llama-3-3-70b` para todos; `openrouter-free` como reserva.
2. **Primeiro cliente pagante:** Sonnet 5.5 permitido para ele; medir custo por conversa no painel.
3. **Quando o volume passar de uma loja por chave Groq:** chave paga do Groq (centavos por
   conversa) ou Maritaca para pt-BR.
4. Rodar as conversas douradas (`IA_E2E=1`) **por modelo** antes de liberar no catálogo — o juiz
   diz se o modelo vende ou só conversa.

Fontes: [Free LLM APIs 2026 (OpenRouter)](https://openrouter.ai/blog/tutorials/free-llm-apis-compared/) ·
[Free tiers Groq/Cerebras/Mistral](https://ianlpaterson.com/blog/free-llm-api-2026/) ·
[Groq free plan](https://costbench.com/software/llm-api-providers/groq/free-plan/) ·
[Groq models](https://console.groq.com/docs/models.md) · [Gemini free tier 2026](https://agentdeals.dev/gemini-api-pricing-changes) ·
[OpenRouter free router](https://openrouter.ai/docs/guides/routing/routers/free-router) ·
[Maritaca API](https://www.maritaca.ai/en/api) · [LLMs em pt-BR](https://www.promptquorum.com/pt/local-llms/best-local-llms-portuguese-language-2026).

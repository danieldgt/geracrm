-- 0148_modelo_ia_revisao_dezembro.sql
--
-- REVISÃO DO CATÁLOGO DE MODELOS (docs/estudo-modelos-llm.md §0, teste de 2026-12-08).
-- ⚠️ ADITIVA: a versão anterior continua funcionando durante o deploy.
--
-- • Sai do catálogo (ativo = false) o que o fornecedor desligou ou deixou de dar de graça:
--   Groq Llama 3.3 70B e 3.1 8B (404 desde 16/08/2026), Cerebras Llama 3.3 70B (sem plano
--   gratuito), Gemini 2.5 Flash (fora do gratuito) e OpenRouter qwen3-coder:free (não existe
--   mais). As linhas ficam: decisão antiga ainda precisa do preço (`custo.ts` lê inativos).
--   Número que tinha escolhido um deles cai no IA_MODELO do ambiente (`resolverModelo` só
--   resolve modelo ativo e permitido).
-- • Entra o fornecedor `cloudflare` (Workers AI) no CHECK: DROP + ADD NOT VALID + VALIDATE.
-- • Entram os gratuitos que passaram no teste (ferramentas chamadas, JSON válido, preço certo).
--   ⚠️ As linhas da Cloudflare nascem com padrao_novos_tenants = false: a versão ANTERIOR não
--   conhece o fornecedor e quebraria ao montar a lista de um tenant que a visse. O staff libera
--   por cliente depois do deploy.

SET LOCAL lock_timeout = '5s';

ALTER TABLE modelo_ia DROP CONSTRAINT modelo_ia_provedor_valido;
ALTER TABLE modelo_ia ADD CONSTRAINT modelo_ia_provedor_valido
    CHECK (provedor IN ('claude', 'openrouter', 'groq', 'gemini', 'cerebras', 'maritaca', 'cloudflare')) NOT VALID;
ALTER TABLE modelo_ia VALIDATE CONSTRAINT modelo_ia_provedor_valido;

UPDATE modelo_ia SET ativo = false, padrao_novos_tenants = false,
       observacao = 'Desligado pelo Groq em 16/08/2026 (404). Substituto: GPT-OSS 120B.'
 WHERE codigo IN ('groq-llama-3-3-70b', 'groq-llama-3-1-8b');
UPDATE modelo_ia SET ativo = false, padrao_novos_tenants = false,
       observacao = 'A Cerebras encerrou o plano gratuito (só crédito de teste com cartão).'
 WHERE codigo = 'cerebras-llama-3-3-70b';
UPDATE modelo_ia SET ativo = false, padrao_novos_tenants = false,
       observacao = 'Saiu do plano gratuito do Google; no gratuito atual os dados treinam os modelos (LGPD).'
 WHERE codigo = 'gemini-2-5-flash';
UPDATE modelo_ia SET ativo = false, padrao_novos_tenants = false,
       observacao = 'Removido do OpenRouter.'
 WHERE codigo = 'openrouter-qwen3-coder-free';

UPDATE modelo_ia
   SET observacao = 'Grátis: 1 000 req/dia e 8 000 tokens/min por chave — cerca de uma chamada por minuto com o prompt do vendedor.'
 WHERE codigo = 'groq-gpt-oss-120b';
UPDATE modelo_ia
   SET observacao = 'Grátis, mas lento (20–40 s por turno no teste) e muda de modelo a cada chamada.'
 WHERE codigo = 'openrouter-free';

-- Custos em US$/milhão de tokens (preço depois da cota grátis), dez/2026.
INSERT INTO modelo_ia (codigo, provedor, modelo, nome, descricao, gratuito, ferramentas, saida_estruturada, qualidade,
                       custo_entrada_usd_milhao, custo_saida_usd_milhao, janela_contexto, observacao, padrao_novos_tenants, ordem) VALUES
  ('openrouter-nemotron-3-5-super', 'openrouter', 'nvidia/nemotron-3.5-super-vl:free', 'Nemotron 3.5 Super (OpenRouter, grátis)',
   'Aberto, da NVIDIA. Chamou as ferramentas e acertou o preço em todos os testes; ~10 s por turno.',
   true, true, true, 3, 0, 0, 1000000,
   'Grátis: 1 000 chamadas/dia na conta e 20/min. O fornecedor gratuito oscila (429/5xx) e pode registrar os dados.', false, 95),
  ('openrouter-nemotron-3-ultra', 'openrouter', 'nvidia/nemotron-3-ultra-550b-a55b:free', 'Nemotron 3 Ultra 550B (OpenRouter, grátis)',
   'O mais completo dos gratuitos no teste (estoque, SKU, próximo passo); mais lento, 15–20 s por turno.',
   true, true, true, 4, 0, 0, 1000000,
   'Grátis: divide as 1 000 chamadas/dia da conta. O fornecedor gratuito pode registrar os dados.', false, 96),
  ('cloudflare-glm-4-7-flash', 'cloudflare', '@cf/zai-org/glm-4.7-flash', 'GLM 4.7 Flash (Cloudflare)',
   'Rápido e barato; chamou as ferramentas e respeitou o formato em todos os testes. Bom como reserva.',
   true, true, true, 3, 0.06, 0.40, 131072,
   'Grátis até ~90 turnos/dia (10 mil neurons, divididos com os embeddings). A Cloudflare não treina com os dados.', false, 97),
  ('cloudflare-gpt-oss-120b', 'cloudflare', '@cf/openai/gpt-oss-120b', 'GPT-OSS 120B (Cloudflare)',
   'O GPT-OSS 120B sem o limite de tokens/min do Groq; 9–13 s por turno.',
   true, true, true, 4, 0.35, 0.75, 128000,
   'Grátis até ~19 turnos/dia (10 mil neurons, divididos com os embeddings). A Cloudflare não treina com os dados.', false, 98)
ON CONFLICT (codigo) DO NOTHING;

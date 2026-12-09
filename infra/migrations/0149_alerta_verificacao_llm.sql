-- 0149_alerta_verificacao_llm.sql
--
-- ALERTA DE IA QUE SE VERIFICA SOZINHO (incidente de 2026-12-08). ⚠️ ADITIVA: a versão anterior
-- ignora a coluna nova e continua gravando `prazo_turno_ms` explícito.
--
-- • alerta.verificado_em: quando o alerta aberto foi VERIFICADO pela última vez com um turno de
--   teste (`workers/verificacao-llm.ts`). É também a concessão entre instâncias: o UPDATE
--   condicional nela deixa uma só instância ficar com cada rodada de 15 min. NULL = nunca
--   verificado (conta a partir de `criado_em`). Só o tipo `agente_llm_indisponivel` usa hoje.
-- • agente_config.prazo_turno_ms passa a nascer com 60 s (era 20 s). Modelo gratuito ou que
--   raciocina leva 20–45 s quando consulta o catálogo (docs/estudo-modelos-llm.md §0): com 20 s o
--   turno era cortado, virava handoff e o alerta culpava o fornecedor. ⚠️ Só o DEFAULT muda —
--   números já configurados mantêm o prazo que têm (a tela avisa quando ele é curto).

SET LOCAL lock_timeout = '5s';

ALTER TABLE alerta ADD COLUMN IF NOT EXISTS verificado_em timestamptz;
COMMENT ON COLUMN alerta.verificado_em IS
  'Última verificação automática do alerta aberto (turno de teste). Concessão da rodada entre instâncias.';

ALTER TABLE agente_config ALTER COLUMN prazo_turno_ms SET DEFAULT 60000;

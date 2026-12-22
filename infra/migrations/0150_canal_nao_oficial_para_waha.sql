-- 0150_canal_nao_oficial_para_waha.sql
--
-- O NÃO-OFICIAL TROCA DE PROVEDOR (ADR-035): todo número que caminhava pelo fornecedor antigo passa
-- a ser um número WAHA, o serviço nosso de WhatsApp por QR.
--
-- ⚠️ ESTA MIGRATION DESCONECTA esses números. A sessão do WhatsApp vivia no fornecedor e não tem
--    como ser transportada: o número precisa ser PAREADO DE NOVO, lendo o QR em Números. Até lá ele
--    não envia nem recebe. O que se preserva é o canal — mesmo id, então conversas, atendimentos,
--    campanhas e a configuração do agente continuam ligados a ele.
--
-- • provedor → 'waha'; estado → 'desconectado', com o motivo em `ultimo_erro` (a tela mostra).
-- • credenciais_cifradas → NULL: a credencial antiga (instância e tokens do fornecedor) não serve
--   mais e não deve ficar guardada. A do WAHA é só o nome da sessão, derivado do id do canal; como
--   é cifrada com a chave da aplicação, quem a grava é a API, no primeiro pedido de QR.
-- • Um alerta crítico por tenant afetado, para a faixa acender na tela de quem opera. Fecha sozinho
--   quando o número voltar (webhook de conexão, vigia ou "Testar conexão").
--
-- Número `suspenso` muda de provedor mas continua suspenso (decisão humana); arquivado também
-- muda, sem alerta. Idempotente: rodar de novo não encontra mais nada para converter.

SET LOCAL lock_timeout = '5s';

WITH convertidos AS (
    UPDATE canal_conectado
       SET provedor = 'waha',
           credenciais_cifradas = NULL,
           estado = CASE WHEN estado = 'suspenso' THEN estado ELSE 'desconectado' END,
           ultimo_erro = 'Este número mudou para a conexão por QR. Leia o QR em Números para reconectar.',
           verificado_em = now()
     WHERE provedor = 'plugzapi'
 RETURNING tenant_id, nome_amigavel, estado, arquivado_em
),
alertas AS (
    INSERT INTO alerta (tenant_id, id, tipo, severidade, mensagem)
    SELECT c.tenant_id, gen_random_uuid(), 'canal_desconectado', 'critico',
           'WhatsApp desconectado (' || string_agg(c.nome_amigavel, ', ' ORDER BY c.nome_amigavel) || '): '
           || 'o número não envia nem recebe. A conexão mudou para QR — releia o QR code em Números para reconectar.'
      FROM convertidos c
     WHERE c.arquivado_em IS NULL AND c.estado = 'desconectado'
     GROUP BY c.tenant_id
    ON CONFLICT (tenant_id, tipo) WHERE resolvido_em IS NULL DO NOTHING
    RETURNING tenant_id
)
INSERT INTO outbox (tenant_id, tipo, agregado, agregado_id, payload)
SELECT tenant_id, 'alerta.novo', 'tenant', tenant_id, '{}'::jsonb FROM alertas;

COMMENT ON COLUMN canal_conectado.provedor IS
    '⚠️ Qual integração opera o canal (meta_oficial | waha | …). O TIPO diz a família; o PROVEDOR diz o adaptador.';

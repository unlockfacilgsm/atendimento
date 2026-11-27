-- Fase 9: API pública (tokens por empresa), webhooks assinados com fila de entrega e índices para relatórios.

CREATE TABLE api_tokens (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name          text NOT NULL,
  token_hash    text NOT NULL UNIQUE,       -- SHA-256 do token; o token em si só aparece uma vez
  prefix        text NOT NULL,              -- começo do token, para identificar na lista
  scopes        text[] NOT NULL,
  last_used_at  timestamptz,
  last_used_ip  text,
  expires_at    timestamptz,
  revoked_at    timestamptz,
  created_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX api_tokens_tenant_idx ON api_tokens (tenant_id, created_at DESC);

CREATE TABLE webhooks (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name             text NOT NULL,
  url              text NOT NULL,
  secret_enc       text NOT NULL,            -- segredo da assinatura HMAC (cifrado)
  events           text[] NOT NULL,
  active           boolean NOT NULL DEFAULT true,
  failure_streak   integer NOT NULL DEFAULT 0,
  disabled_reason  text,
  created_by       uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX webhooks_tenant_idx ON webhooks (tenant_id) WHERE active;
CREATE TRIGGER webhooks_touch BEFORE UPDATE ON webhooks FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- Fila de entrega (gravada na mesma transação do acontecimento: nada se perde se o envio falhar).
CREATE TABLE webhook_deliveries (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  webhook_id       uuid NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
  event_id         uuid NOT NULL DEFAULT gen_random_uuid(),
  event            text NOT NULL,
  payload          jsonb NOT NULL,
  status           text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','success','failed')),
  attempts         integer NOT NULL DEFAULT 0,
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  response_status  integer,
  response_body    text,
  error            text,
  duration_ms      integer,
  created_at       timestamptz NOT NULL DEFAULT clock_timestamp(),
  delivered_at     timestamptz
);
CREATE INDEX webhook_deliveries_due_idx ON webhook_deliveries (next_attempt_at) WHERE status = 'pending';
CREATE INDEX webhook_deliveries_hook_idx ON webhook_deliveries (webhook_id, id DESC);

-- Relatórios por período.
CREATE INDEX IF NOT EXISTS conversations_tenant_created_idx ON conversations (tenant_id, created_at);
CREATE INDEX IF NOT EXISTS conversations_tenant_closed_idx ON conversations (tenant_id, closed_at) WHERE closed_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS messages_tenant_created_idx ON messages (tenant_id, created_at);
CREATE INDEX IF NOT EXISTS messages_conv_dir_idx ON messages (conversation_id, direction, created_at);

-- ================================================================ permissões e RLS
GRANT SELECT, INSERT, UPDATE, DELETE ON api_tokens, webhooks TO plataforma_app;
GRANT SELECT, INSERT, UPDATE ON webhook_deliveries TO plataforma_app;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['api_tokens','webhooks','webhook_deliveries'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant())', t);
    EXECUTE format('CREATE POLICY owner_all ON %I TO plataforma_owner USING (true) WITH CHECK (true)', t);
  END LOOP;
END $$;

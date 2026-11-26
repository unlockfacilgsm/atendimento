-- Fase 3: conexões de WhatsApp (Baileys), sessão cifrada, contatos, conversas,
-- mensagens e mídias. Tudo isolado por empresa (RLS).

-- ---------------------------------------------------------------- conexões (números)
CREATE TABLE wa_connections (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name           text NOT NULL,
  phone          text,                       -- número conectado (preenchido ao conectar)
  status         text NOT NULL DEFAULT 'disconnected'
                 CHECK (status IN ('disconnected','connecting','qr','connected','logged_out','error')),
  -- O que a empresa quer: o worker persegue este estado.
  desired_state  text NOT NULL DEFAULT 'connected' CHECK (desired_state IN ('connected','stopped','logout')),
  worker_id      text,                       -- worker dono da sessão (lease)
  lease_until    timestamptz,
  last_error     text,
  connected_at   timestamptz,
  settings       jsonb NOT NULL DEFAULT '{}',
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX wa_connections_tenant_idx ON wa_connections (tenant_id);
CREATE INDEX wa_connections_claim_idx ON wa_connections (desired_state, lease_until);
CREATE TRIGGER wa_connections_touch BEFORE UPDATE ON wa_connections FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- Sessão do Baileys (credenciais + chaves Signal), cifrada com AES-256-GCM.
-- Nunca acessível pelo papel da aplicação: só o worker (papel de sistema) lê.
CREATE TABLE wa_auth (
  connection_id  uuid NOT NULL REFERENCES wa_connections(id) ON DELETE CASCADE,
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  key            text NOT NULL,
  value_enc      text NOT NULL,
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (connection_id, key)
);

CREATE TABLE wa_events (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  connection_id  uuid NOT NULL REFERENCES wa_connections(id) ON DELETE CASCADE,
  type           text NOT NULL,              -- connecting, qr, connected, closed, logged_out, error...
  detail         jsonb NOT NULL DEFAULT '{}',
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX wa_events_conn_idx ON wa_events (connection_id, id DESC);

-- ---------------------------------------------------------------- arquivos
CREATE TABLE media_files (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  storage_key  text NOT NULL,
  mime         text NOT NULL,
  size_bytes   bigint NOT NULL,
  filename     text,
  sha256       text,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX media_files_tenant_idx ON media_files (tenant_id);

-- ---------------------------------------------------------------- contatos
CREATE TABLE contacts (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  -- Identidade no WhatsApp: telefone (só dígitos) quando conhecido, senão "lid:<id>".
  wa_id               text NOT NULL,
  phone               text,
  lid                 text,
  name                text,                  -- nome dado pela empresa
  push_name           text,                  -- nome que a pessoa usa no WhatsApp
  avatar_media_id     uuid REFERENCES media_files(id) ON DELETE SET NULL,
  avatar_checked_at   timestamptz,
  source              text NOT NULL DEFAULT 'whatsapp',
  last_interaction_at timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, wa_id)
);
CREATE INDEX contacts_phone_idx ON contacts (tenant_id, phone);
CREATE INDEX contacts_lid_idx ON contacts (tenant_id, lid);
CREATE TRIGGER contacts_touch BEFORE UPDATE ON contacts FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- ---------------------------------------------------------------- conversas
CREATE TABLE conversations (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  connection_id         uuid REFERENCES wa_connections(id) ON DELETE SET NULL,
  contact_id            uuid NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  status                text NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  last_message_at       timestamptz,
  last_message_preview  text,
  last_message_direction text,
  unread_count          integer NOT NULL DEFAULT 0,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now()
);
-- Uma conversa aberta por contato e número.
CREATE UNIQUE INDEX conversations_open_uq ON conversations (connection_id, contact_id) WHERE status = 'open';
CREATE INDEX conversations_list_idx ON conversations (tenant_id, last_message_at DESC NULLS LAST);
CREATE TRIGGER conversations_touch BEFORE UPDATE ON conversations FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- ---------------------------------------------------------------- mensagens
CREATE TABLE messages (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  conversation_id  uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  connection_id    uuid REFERENCES wa_connections(id) ON DELETE SET NULL,
  direction        text NOT NULL CHECK (direction IN ('in','out')),
  -- Quem escreveu: cliente, funcionário (painel), robô, sistema ou alguém no celular.
  sender_type      text NOT NULL CHECK (sender_type IN ('contact','agent','bot','system','phone')),
  sender_user_id   uuid REFERENCES users(id) ON DELETE SET NULL,
  type             text NOT NULL CHECK (type IN ('text','image','video','audio','document','sticker','location','contact','unsupported')),
  body             text,
  media_id         uuid REFERENCES media_files(id) ON DELETE SET NULL,
  quoted_message_id uuid REFERENCES messages(id) ON DELETE SET NULL,
  quoted_wa_id     text,
  quoted_preview   text,
  wa_message_id    text,
  status           text NOT NULL DEFAULT 'received'
                   CHECK (status IN ('received','queued','sending','sent','delivered','read','failed')),
  error            text,
  wa_timestamp     timestamptz,
  metadata         jsonb NOT NULL DEFAULT '{}',
  created_at       timestamptz NOT NULL DEFAULT now()
);
-- Idempotência: a mesma mensagem do WhatsApp nunca é gravada duas vezes.
CREATE UNIQUE INDEX messages_wa_uq ON messages (connection_id, wa_message_id) WHERE wa_message_id IS NOT NULL;
CREATE INDEX messages_conv_idx ON messages (conversation_id, created_at DESC);
CREATE INDEX messages_tenant_month_idx ON messages (tenant_id, created_at) WHERE direction = 'out';
CREATE INDEX messages_body_search_idx ON messages USING gin (to_tsvector('portuguese', coalesce(body, '')));

-- ================================================================ permissões e RLS
GRANT SELECT, INSERT, UPDATE (name, desired_state, settings), DELETE ON wa_connections TO plataforma_app;
GRANT SELECT ON wa_events TO plataforma_app;
GRANT SELECT, INSERT ON media_files TO plataforma_app;
GRANT SELECT, INSERT, UPDATE ON contacts, conversations, messages TO plataforma_app;
-- wa_auth: nenhum grant para plataforma_app.

ALTER TABLE wa_connections ENABLE ROW LEVEL SECURITY; ALTER TABLE wa_connections FORCE ROW LEVEL SECURITY;
ALTER TABLE wa_auth ENABLE ROW LEVEL SECURITY;        ALTER TABLE wa_auth FORCE ROW LEVEL SECURITY;
ALTER TABLE wa_events ENABLE ROW LEVEL SECURITY;      ALTER TABLE wa_events FORCE ROW LEVEL SECURITY;
ALTER TABLE media_files ENABLE ROW LEVEL SECURITY;    ALTER TABLE media_files FORCE ROW LEVEL SECURITY;
ALTER TABLE contacts ENABLE ROW LEVEL SECURITY;       ALTER TABLE contacts FORCE ROW LEVEL SECURITY;
ALTER TABLE conversations ENABLE ROW LEVEL SECURITY;  ALTER TABLE conversations FORCE ROW LEVEL SECURITY;
ALTER TABLE messages ENABLE ROW LEVEL SECURITY;       ALTER TABLE messages FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON wa_connections USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
CREATE POLICY tenant_isolation ON wa_auth USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
CREATE POLICY tenant_isolation ON wa_events USING (tenant_id = app_tenant());
CREATE POLICY tenant_isolation ON media_files USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
CREATE POLICY tenant_isolation ON contacts USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
CREATE POLICY tenant_isolation ON conversations USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
CREATE POLICY tenant_isolation ON messages USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());

CREATE POLICY owner_all ON wa_connections TO plataforma_owner USING (true) WITH CHECK (true);
CREATE POLICY owner_all ON wa_auth TO plataforma_owner USING (true) WITH CHECK (true);
CREATE POLICY owner_all ON wa_events TO plataforma_owner USING (true) WITH CHECK (true);
CREATE POLICY owner_all ON media_files TO plataforma_owner USING (true) WITH CHECK (true);
CREATE POLICY owner_all ON contacts TO plataforma_owner USING (true) WITH CHECK (true);
CREATE POLICY owner_all ON conversations TO plataforma_owner USING (true) WITH CHECK (true);
CREATE POLICY owner_all ON messages TO plataforma_owner USING (true) WITH CHECK (true);

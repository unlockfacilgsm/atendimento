-- Fase 6: chatbots (fluxos visuais), versões publicadas, execuções e avaliações.

CREATE TABLE chatbots (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name                  text NOT NULL,
  description           text NOT NULL DEFAULT '',
  category              text NOT NULL DEFAULT '',
  active                boolean NOT NULL DEFAULT false,
  -- {"type":"new_conversation"|"keyword"|"any_message"|"manual","keywords":"oi, menu","match":"contains"|"exact"}
  trigger               jsonb NOT NULL DEFAULT '{"type":"manual"}',
  connection_ids        uuid[] NOT NULL DEFAULT '{}',     -- vazio = todos os números
  department_id         uuid REFERENCES departments(id) ON DELETE SET NULL,
  priority              integer NOT NULL DEFAULT 100,     -- menor = avaliado primeiro
  draft                 jsonb NOT NULL,                   -- rascunho em edição (não executa)
  draft_updated_at      timestamptz NOT NULL DEFAULT now(),
  published_version_id  uuid,
  created_by            uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX chatbots_tenant_idx ON chatbots (tenant_id, active, priority);
CREATE TRIGGER chatbots_touch BEFORE UPDATE ON chatbots FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- Cada publicação vira uma versão imutável (dá para restaurar).
CREATE TABLE chatbot_versions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  chatbot_id   uuid NOT NULL REFERENCES chatbots(id) ON DELETE CASCADE,
  version      integer NOT NULL,
  graph        jsonb NOT NULL,
  note         text NOT NULL DEFAULT '',
  created_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (chatbot_id, version)
);
ALTER TABLE chatbots ADD CONSTRAINT chatbots_published_fk FOREIGN KEY (published_version_id) REFERENCES chatbot_versions(id) ON DELETE SET NULL;

-- Execução do robô em uma conversa (uma ativa por conversa).
CREATE TABLE bot_sessions (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  conversation_id  uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  chatbot_id       uuid REFERENCES chatbots(id) ON DELETE SET NULL,
  version_id       uuid REFERENCES chatbot_versions(id) ON DELETE SET NULL,
  status           text NOT NULL CHECK (status IN ('running','waiting_input','waiting_timer','finished','transferred','closed','cancelled','error')),
  state            jsonb NOT NULL DEFAULT '{}',   -- posição no fluxo, variáveis, tentativas
  wait_until       timestamptz,
  trigger          text,
  error            text,
  steps            integer NOT NULL DEFAULT 0,
  started_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  finished_at      timestamptz
);
CREATE UNIQUE INDEX bot_sessions_active_uq ON bot_sessions (conversation_id) WHERE status IN ('running','waiting_input','waiting_timer');
CREATE INDEX bot_sessions_timer_idx ON bot_sessions (wait_until) WHERE status IN ('waiting_input','waiting_timer');
CREATE INDEX bot_sessions_chatbot_idx ON bot_sessions (chatbot_id, started_at DESC);
CREATE TRIGGER bot_sessions_touch BEFORE UPDATE ON bot_sessions FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- Histórico de execução (cada bloco executado).
CREATE TABLE bot_steps (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  session_id  uuid NOT NULL REFERENCES bot_sessions(id) ON DELETE CASCADE,
  node_id     text,
  node_type   text,
  outcome     text,              -- saída tomada, "waiting", "error"...
  detail      jsonb NOT NULL DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX bot_steps_session_idx ON bot_steps (session_id, id);

-- Avaliações de atendimento (bloco "Solicitar avaliação").
CREATE TABLE conversation_ratings (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  conversation_id  uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  contact_id       uuid NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  agent_user_id    uuid REFERENCES users(id) ON DELETE SET NULL,
  score            integer NOT NULL CHECK (score BETWEEN 1 AND 5),
  comment          text,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX conversation_ratings_tenant_idx ON conversation_ratings (tenant_id, created_at DESC);

-- ================================================================ permissões e RLS
GRANT SELECT, INSERT, UPDATE, DELETE ON chatbots TO plataforma_app;
GRANT SELECT, INSERT ON chatbot_versions, conversation_ratings TO plataforma_app;
GRANT SELECT, INSERT, UPDATE ON bot_sessions TO plataforma_app;
GRANT SELECT ON bot_steps TO plataforma_app;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['chatbots','chatbot_versions','bot_sessions','bot_steps','conversation_ratings'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant())', t);
    EXECUTE format('CREATE POLICY owner_all ON %I TO plataforma_owner USING (true) WITH CHECK (true)', t);
  END LOOP;
END $$;

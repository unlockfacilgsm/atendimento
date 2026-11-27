-- Fase 7: agentes de IA, provedores (chave própria de cada empresa), base de conhecimento e consumo.

-- Provedor de IA da empresa. A chave fica cifrada (AES-256-GCM, AAD = empresa + provedor)
-- e nunca volta para o navegador; só os 4 últimos caracteres para identificação.
CREATE TABLE ai_providers (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name           text NOT NULL,
  type           text NOT NULL CHECK (type IN ('gemini','openai_compat','anthropic','mock')),
  base_url       text,
  api_key_enc    text,
  key_hint       text,
  default_model  text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ai_providers_tenant_idx ON ai_providers (tenant_id);
CREATE TRIGGER ai_providers_touch BEFORE UPDATE ON ai_providers FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE ai_knowledge_bases (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name         text NOT NULL,
  description  text NOT NULL DEFAULT '',
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ai_kb_tenant_idx ON ai_knowledge_bases (tenant_id);
CREATE TRIGGER ai_kb_touch BEFORE UPDATE ON ai_knowledge_bases FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE ai_documents (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  kb_id        uuid NOT NULL REFERENCES ai_knowledge_bases(id) ON DELETE CASCADE,
  kind         text NOT NULL CHECK (kind IN ('text','qa','file','url')),
  title        text NOT NULL,
  source       text,                -- URL ou nome do arquivo
  content      text NOT NULL DEFAULT '',
  chars        integer NOT NULL DEFAULT 0,
  status       text NOT NULL DEFAULT 'ready' CHECK (status IN ('ready','error')),
  error        text,
  created_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ai_documents_kb_idx ON ai_documents (kb_id, created_at DESC);
CREATE TRIGGER ai_documents_touch BEFORE UPDATE ON ai_documents FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- Remove acentos para a busca (translate é imutável, pode ir numa coluna gerada).
CREATE FUNCTION ai_fold(t text) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT lower(translate(t, 'áàâãäéèêëíìîïóòôõöúùûüçñÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑ', 'aaaaaeeeeiiiiooooouuuucnAAAAAEEEEIIIIOOOOOUUUUCN'))
$$;

-- Trechos pesquisáveis (busca textual em português; vetores podem entrar depois com pgvector).
CREATE TABLE ai_chunks (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  kb_id        uuid NOT NULL REFERENCES ai_knowledge_bases(id) ON DELETE CASCADE,
  document_id  uuid NOT NULL REFERENCES ai_documents(id) ON DELETE CASCADE,
  ord          integer NOT NULL,
  content      text NOT NULL,
  tsv          tsvector GENERATED ALWAYS AS (to_tsvector('portuguese', ai_fold(content))) STORED
);
CREATE INDEX ai_chunks_tsv_idx ON ai_chunks USING gin (tsv);
CREATE INDEX ai_chunks_doc_idx ON ai_chunks (document_id, ord);

CREATE TABLE ai_agents (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name                 text NOT NULL,
  description          text NOT NULL DEFAULT '',
  active               boolean NOT NULL DEFAULT true,
  provider_id          uuid REFERENCES ai_providers(id) ON DELETE SET NULL,
  model                text NOT NULL DEFAULT '',          -- vazio = modelo padrão do provedor
  temperature          numeric(3,2) NOT NULL DEFAULT 0.4,
  max_output_tokens    integer NOT NULL DEFAULT 600,
  personality          text NOT NULL DEFAULT '',
  tone                 text NOT NULL DEFAULT 'cordial',
  language             text NOT NULL DEFAULT 'português do Brasil',
  objective            text NOT NULL DEFAULT '',
  instructions         text NOT NULL DEFAULT '',
  restrictions         text NOT NULL DEFAULT '',
  max_replies          integer NOT NULL DEFAULT 20,       -- por conversa; depois passa para pessoas
  reply_delay_seconds  integer NOT NULL DEFAULT 4,        -- agrupa mensagens seguidas do cliente
  hours_mode           text NOT NULL DEFAULT 'always' CHECK (hours_mode IN ('always','inside','outside')),
  business_hours       jsonb,
  knowledge_base_ids   uuid[] NOT NULL DEFAULT '{}',
  -- {"keywords":"atendente, humano","departmentId":null,"userId":null,"message":"...","onUnknown":true}
  handoff              jsonb NOT NULL DEFAULT '{}',
  auto_start           boolean NOT NULL DEFAULT false,    -- assume conversas novas sem chatbot
  connection_ids       uuid[] NOT NULL DEFAULT '{}',
  created_by           uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ai_agents_tenant_idx ON ai_agents (tenant_id, active);
CREATE TRIGGER ai_agents_touch BEFORE UPDATE ON ai_agents FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

ALTER TABLE conversations ADD COLUMN ai_agent_id uuid REFERENCES ai_agents(id) ON DELETE SET NULL;
ALTER TABLE conversations ADD COLUMN ai_replies integer NOT NULL DEFAULT 0;

-- Respostas a gerar (uma por conversa; mensagens seguidas do cliente empurram o prazo).
CREATE TABLE ai_pending (
  conversation_id  uuid PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id         uuid NOT NULL REFERENCES ai_agents(id) ON DELETE CASCADE,
  due_at           timestamptz NOT NULL,
  first_at         timestamptz NOT NULL DEFAULT now(),
  attempts         integer NOT NULL DEFAULT 0
);
CREATE INDEX ai_pending_due_idx ON ai_pending (due_at);

CREATE TABLE ai_usage (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  agent_id         uuid REFERENCES ai_agents(id) ON DELETE SET NULL,
  conversation_id  uuid REFERENCES conversations(id) ON DELETE SET NULL,
  provider_type    text NOT NULL,
  model            text NOT NULL,
  kind             text NOT NULL CHECK (kind IN ('reply','test')),
  input_tokens     integer NOT NULL DEFAULT 0,
  output_tokens    integer NOT NULL DEFAULT 0,
  latency_ms       integer NOT NULL DEFAULT 0,
  status           text NOT NULL CHECK (status IN ('ok','error')),
  action           text,
  error            text,
  created_at       timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX ai_usage_tenant_idx ON ai_usage (tenant_id, created_at DESC);

-- ================================================================ permissões e RLS
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_providers, ai_knowledge_bases, ai_documents, ai_agents, ai_pending TO plataforma_app;
GRANT SELECT, INSERT, DELETE ON ai_chunks TO plataforma_app;
GRANT SELECT, INSERT ON ai_usage TO plataforma_app;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ai_providers','ai_knowledge_bases','ai_documents','ai_chunks','ai_agents','ai_pending','ai_usage'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant())', t);
    EXECUTE format('CREATE POLICY owner_all ON %I TO plataforma_owner USING (true) WITH CHECK (true)', t);
  END LOOP;
END $$;

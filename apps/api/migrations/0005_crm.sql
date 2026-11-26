-- Fase 5: CRM — ficha do contato, etiquetas, campos personalizados, pipelines,
-- oportunidades e histórico.

-- ---------------------------------------------------------------- ficha do contato
ALTER TABLE contacts
  ADD COLUMN last_name      text,
  ADD COLUMN email          citext,
  ADD COLUMN company        text,
  ADD COLUMN city           text,
  ADD COLUMN state          text,
  ADD COLUMN observations   text,
  ADD COLUMN owner_user_id  uuid REFERENCES users(id) ON DELETE SET NULL,   -- vendedor/responsável (carteira)
  ADD COLUMN department_id  uuid REFERENCES departments(id) ON DELETE SET NULL,
  ADD COLUMN custom_fields  jsonb NOT NULL DEFAULT '{}',
  -- Não quer receber campanhas (descadastro / LGPD). Usado na Fase 8.
  ADD COLUMN opt_out        boolean NOT NULL DEFAULT false,
  ADD COLUMN opt_out_at     timestamptz;
CREATE INDEX contacts_owner_idx ON contacts (tenant_id, owner_user_id);
CREATE INDEX contacts_email_idx ON contacts (tenant_id, email);
CREATE INDEX contacts_created_idx ON contacts (tenant_id, created_at DESC);
CREATE INDEX contacts_name_trgm_idx ON contacts (tenant_id, lower(coalesce(name, push_name, '')));

-- ---------------------------------------------------------------- etiquetas
CREATE TABLE tags (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name        text NOT NULL,
  color       text NOT NULL DEFAULT '#6366f1',
  description text NOT NULL DEFAULT '',
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX tags_name_uq ON tags (tenant_id, lower(name));

CREATE TABLE contact_tags (
  contact_id  uuid NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  tag_id      uuid NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  added_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (contact_id, tag_id)
);
CREATE INDEX contact_tags_tag_idx ON contact_tags (tag_id);

-- ---------------------------------------------------------------- campos personalizados
CREATE TABLE custom_fields (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  entity      text NOT NULL CHECK (entity IN ('contact','deal')),
  key         text NOT NULL CHECK (key ~ '^[a-z][a-z0-9_]{0,39}$'),
  label       text NOT NULL,
  type        text NOT NULL CHECK (type IN ('text','number','currency','date','select','boolean')),
  options     jsonb NOT NULL DEFAULT '[]',     -- opções do tipo "select"
  sort_order  integer NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, entity, key)
);

-- Linha do tempo do contato (edições, etiquetas, mesclagem, importação...).
CREATE TABLE contact_events (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  contact_id    uuid NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  type          text NOT NULL,
  actor_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  data          jsonb NOT NULL DEFAULT '{}',
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX contact_events_contact_idx ON contact_events (contact_id, id DESC);

-- ---------------------------------------------------------------- pipelines e oportunidades
CREATE TABLE pipelines (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name        text NOT NULL,
  description text NOT NULL DEFAULT '',
  sort_order  integer NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name)
);

CREATE TABLE pipeline_stages (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  pipeline_id  uuid NOT NULL REFERENCES pipelines(id) ON DELETE CASCADE,
  name         text NOT NULL,
  color        text NOT NULL DEFAULT '#64748b',
  -- open: em andamento · won: venda realizada · lost: perdido
  kind         text NOT NULL DEFAULT 'open' CHECK (kind IN ('open','won','lost')),
  sort_order   integer NOT NULL DEFAULT 0,
  -- Ao entrar na etapa: {"addTagIds":[], "removeTagIds":[], "message": "texto com {{variaveis}}"}
  automation   jsonb NOT NULL DEFAULT '{}',
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX pipeline_stages_pipeline_idx ON pipeline_stages (pipeline_id, sort_order);

CREATE TABLE deals (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  pipeline_id      uuid NOT NULL REFERENCES pipelines(id) ON DELETE CASCADE,
  stage_id         uuid NOT NULL REFERENCES pipeline_stages(id),
  contact_id       uuid NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  title            text NOT NULL,
  value_cents      bigint NOT NULL DEFAULT 0 CHECK (value_cents >= 0),
  product          text,
  owner_user_id    uuid REFERENCES users(id) ON DELETE SET NULL,
  department_id    uuid REFERENCES departments(id) ON DELETE SET NULL,
  notes            text,
  custom_fields    jsonb NOT NULL DEFAULT '{}',
  status           text NOT NULL DEFAULT 'open' CHECK (status IN ('open','won','lost')),
  closed_at        timestamptz,
  lost_reason      text,
  position         double precision NOT NULL DEFAULT 0,   -- ordem dentro da coluna do Kanban
  created_by       uuid REFERENCES users(id) ON DELETE SET NULL,
  stage_entered_at timestamptz NOT NULL DEFAULT now(),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX deals_board_idx ON deals (pipeline_id, stage_id, position);
CREATE INDEX deals_contact_idx ON deals (contact_id);
CREATE INDEX deals_closed_idx ON deals (tenant_id, status, closed_at);
CREATE TRIGGER deals_touch BEFORE UPDATE ON deals FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE deal_tags (
  deal_id    uuid NOT NULL REFERENCES deals(id) ON DELETE CASCADE,
  tag_id     uuid NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  tenant_id  uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  PRIMARY KEY (deal_id, tag_id)
);

CREATE TABLE deal_events (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  deal_id       uuid NOT NULL REFERENCES deals(id) ON DELETE CASCADE,
  type          text NOT NULL,
  actor_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  data          jsonb NOT NULL DEFAULT '{}',
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX deal_events_deal_idx ON deal_events (deal_id, id DESC);

-- ================================================================ permissões e RLS
GRANT DELETE ON contacts, conversations, messages, media_files TO plataforma_app;   -- exclusão de contato (LGPD)
GRANT SELECT, INSERT, UPDATE, DELETE ON tags, contact_tags, custom_fields, pipelines, pipeline_stages, deals, deal_tags TO plataforma_app;
GRANT SELECT, INSERT ON contact_events, deal_events TO plataforma_app;
GRANT UPDATE (contact_id) ON conversation_notes TO plataforma_app;   -- mesclar contatos

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['tags','contact_tags','custom_fields','contact_events','pipelines','pipeline_stages','deals','deal_tags','deal_events'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant())', t);
    EXECUTE format('CREATE POLICY owner_all ON %I TO plataforma_owner USING (true) WITH CHECK (true)', t);
  END LOOP;
END $$;

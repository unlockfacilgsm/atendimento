-- Fase 4: atendimento (departamentos, atribuição, estados, eventos, notas,
-- respostas rápidas, disponibilidade dos atendentes).

-- ---------------------------------------------------------------- departamentos
CREATE TABLE departments (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name             text NOT NULL,
  description      text NOT NULL DEFAULT '',
  color            text NOT NULL DEFAULT '#6366f1',
  manager_user_id  uuid REFERENCES users(id) ON DELETE SET NULL,
  -- manual: fica na fila do departamento · least_busy: quem tem menos conversas · round_robin: rodízio
  distribution     text NOT NULL DEFAULT 'least_busy' CHECK (distribution IN ('manual','least_busy','round_robin')),
  max_per_agent    integer CHECK (max_per_agent > 0),
  -- {"0":[["09:00","18:00"]], ... "6":[]}  (0 = domingo). Vazio/NULL = sempre aberto.
  business_hours   jsonb,
  waiting_message  text,      -- enviada ao cair na fila sem atendente disponível
  away_message     text,      -- enviada fora do horário
  active           boolean NOT NULL DEFAULT true,
  sort_order       integer NOT NULL DEFAULT 0,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name)
);
CREATE TRIGGER departments_touch BEFORE UPDATE ON departments FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE department_members (
  department_id    uuid NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
  user_id          uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  last_assigned_at timestamptz,
  PRIMARY KEY (department_id, user_id)
);
CREATE INDEX department_members_user_idx ON department_members (tenant_id, user_id);

-- Disponibilidade escolhida pelo atendente (online/offline vem da conexão em tempo real).
CREATE TABLE agent_status (
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  availability text NOT NULL DEFAULT 'available' CHECK (availability IN ('available','paused')),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id)
);

-- ---------------------------------------------------------------- estado das conversas
ALTER TABLE conversations
  -- bot = robô atendendo · waiting = aguardando humano · human = funcionário atendendo
  ADD COLUMN handler            text NOT NULL DEFAULT 'waiting' CHECK (handler IN ('bot','waiting','human')),
  ADD COLUMN assigned_user_id   uuid REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN assigned_at        timestamptz,
  ADD COLUMN department_id      uuid REFERENCES departments(id) ON DELETE SET NULL,
  ADD COLUMN priority           boolean NOT NULL DEFAULT false,
  ADD COLUMN on_hold            boolean NOT NULL DEFAULT false,
  ADD COLUMN is_private         boolean NOT NULL DEFAULT false,
  -- Transferida e o novo responsável ainda não respondeu.
  ADD COLUMN transfer_pending   boolean NOT NULL DEFAULT false,
  ADD COLUMN transferred_at     timestamptz,
  ADD COLUMN first_response_at  timestamptz,
  ADD COLUMN waiting_since      timestamptz,
  ADD COLUMN last_inbound_at    timestamptz,
  ADD COLUMN closed_at          timestamptz,
  ADD COLUMN closed_by          uuid REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN waiting_notified_at timestamptz;
CREATE INDEX conversations_assignee_idx ON conversations (tenant_id, assigned_user_id) WHERE status = 'open';
CREATE INDEX conversations_dept_idx ON conversations (tenant_id, department_id) WHERE status = 'open';
CREATE INDEX conversations_queue_idx ON conversations (tenant_id, handler, waiting_since) WHERE status = 'open';

-- Linha do tempo: quem assumiu, transferiu, finalizou...
CREATE TABLE conversation_events (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  conversation_id  uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  type             text NOT NULL,
  actor_user_id    uuid REFERENCES users(id) ON DELETE SET NULL,
  data             jsonb NOT NULL DEFAULT '{}',
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX conversation_events_conv_idx ON conversation_events (conversation_id, id);

CREATE TABLE conversation_notes (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  conversation_id  uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  contact_id       uuid NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  author_user_id   uuid REFERENCES users(id) ON DELETE SET NULL,
  body             text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz
);
CREATE INDEX conversation_notes_contact_idx ON conversation_notes (tenant_id, contact_id, created_at DESC);

-- ---------------------------------------------------------------- respostas rápidas
CREATE TABLE quick_replies (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  shortcut       text NOT NULL CHECK (shortcut ~ '^[a-z0-9_-]{1,40}$'),
  title          text NOT NULL DEFAULT '',
  body           text NOT NULL,
  category       text NOT NULL DEFAULT '',
  -- team: toda a equipe · department: só um departamento · personal: só quem criou
  scope          text NOT NULL CHECK (scope IN ('team','department','personal')),
  owner_user_id  uuid REFERENCES users(id) ON DELETE CASCADE,
  department_id  uuid REFERENCES departments(id) ON DELETE CASCADE,
  media_id       uuid REFERENCES media_files(id) ON DELETE SET NULL,
  created_by     uuid REFERENCES users(id) ON DELETE SET NULL,
  use_count      integer NOT NULL DEFAULT 0,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CHECK ((scope = 'personal') = (owner_user_id IS NOT NULL)),
  CHECK ((scope = 'department') = (department_id IS NOT NULL))
);
CREATE UNIQUE INDEX quick_replies_shortcut_uq ON quick_replies
  (tenant_id, shortcut, scope, COALESCE(owner_user_id, '00000000-0000-0000-0000-000000000000'::uuid), COALESCE(department_id, '00000000-0000-0000-0000-000000000000'::uuid));
CREATE TRIGGER quick_replies_touch BEFORE UPDATE ON quick_replies FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- ================================================================ permissões e RLS
GRANT SELECT, INSERT, UPDATE, DELETE ON departments, department_members, agent_status, conversation_notes, quick_replies TO plataforma_app;
GRANT SELECT, INSERT ON conversation_events TO plataforma_app;

ALTER TABLE departments ENABLE ROW LEVEL SECURITY;          ALTER TABLE departments FORCE ROW LEVEL SECURITY;
ALTER TABLE department_members ENABLE ROW LEVEL SECURITY;   ALTER TABLE department_members FORCE ROW LEVEL SECURITY;
ALTER TABLE agent_status ENABLE ROW LEVEL SECURITY;         ALTER TABLE agent_status FORCE ROW LEVEL SECURITY;
ALTER TABLE conversation_events ENABLE ROW LEVEL SECURITY;  ALTER TABLE conversation_events FORCE ROW LEVEL SECURITY;
ALTER TABLE conversation_notes ENABLE ROW LEVEL SECURITY;   ALTER TABLE conversation_notes FORCE ROW LEVEL SECURITY;
ALTER TABLE quick_replies ENABLE ROW LEVEL SECURITY;        ALTER TABLE quick_replies FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON departments USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
CREATE POLICY tenant_isolation ON department_members USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
CREATE POLICY tenant_isolation ON agent_status USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
CREATE POLICY tenant_isolation ON conversation_events USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
CREATE POLICY tenant_isolation ON conversation_notes USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
CREATE POLICY tenant_isolation ON quick_replies USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());

CREATE POLICY owner_all ON departments TO plataforma_owner USING (true) WITH CHECK (true);
CREATE POLICY owner_all ON department_members TO plataforma_owner USING (true) WITH CHECK (true);
CREATE POLICY owner_all ON agent_status TO plataforma_owner USING (true) WITH CHECK (true);
CREATE POLICY owner_all ON conversation_events TO plataforma_owner USING (true) WITH CHECK (true);
CREATE POLICY owner_all ON conversation_notes TO plataforma_owner USING (true) WITH CHECK (true);
CREATE POLICY owner_all ON quick_replies TO plataforma_owner USING (true) WITH CHECK (true);

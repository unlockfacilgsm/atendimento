-- Chat interno da equipe: canal geral da empresa, grupos e conversas diretas entre funcionários.

CREATE TABLE team_channels (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  kind         text NOT NULL CHECK (kind IN ('general','group','direct')),
  name         text NOT NULL DEFAULT '',
  direct_key   text,                       -- "<menor userId>:<maior userId>" (uma conversa direta por par)
  created_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_message_at timestamptz
);
CREATE UNIQUE INDEX team_channels_general_uq ON team_channels (tenant_id) WHERE kind = 'general';
CREATE UNIQUE INDEX team_channels_direct_uq ON team_channels (tenant_id, direct_key) WHERE kind = 'direct';

-- Participantes de grupos e conversas diretas (o canal geral é de todos os funcionários ativos).
CREATE TABLE team_channel_members (
  channel_id  uuid NOT NULL REFERENCES team_channels(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  added_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (channel_id, user_id)
);
CREATE INDEX team_channel_members_user_idx ON team_channel_members (tenant_id, user_id);

CREATE TABLE team_messages (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  channel_id       uuid NOT NULL REFERENCES team_channels(id) ON DELETE CASCADE,
  user_id          uuid REFERENCES users(id) ON DELETE SET NULL,
  body             text NOT NULL,
  conversation_id  uuid REFERENCES conversations(id) ON DELETE SET NULL,   -- "veja esta conversa"
  created_at       timestamptz NOT NULL DEFAULT clock_timestamp(),
  edited_at        timestamptz,
  deleted_at       timestamptz
);
CREATE INDEX team_messages_channel_idx ON team_messages (channel_id, id DESC);

-- Até onde cada pessoa leu cada canal.
CREATE TABLE team_reads (
  channel_id    uuid NOT NULL REFERENCES team_channels(id) ON DELETE CASCADE,
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id     uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  last_read_id  bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (channel_id, user_id)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON team_channels, team_channel_members, team_reads TO plataforma_app;
GRANT SELECT, INSERT, UPDATE ON team_messages TO plataforma_app;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['team_channels','team_channel_members','team_messages','team_reads'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant())', t);
    EXECUTE format('CREATE POLICY owner_all ON %I TO plataforma_owner USING (true) WITH CHECK (true)', t);
  END LOOP;
END $$;

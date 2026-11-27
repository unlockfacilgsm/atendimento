-- Fase 8: campanhas, mensagens agendadas e acompanhamentos automáticos (follow-up).

-- Mensagens enviadas por campanha ou agendamento ficam identificadas.
ALTER TABLE messages DROP CONSTRAINT IF EXISTS messages_sender_type_check;
ALTER TABLE messages ADD CONSTRAINT messages_sender_type_check CHECK (sender_type IN ('contact','agent','bot','system','phone','campaign'));

CREATE TABLE campaigns (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name             text NOT NULL,
  status           text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','scheduled','running','paused','completed','cancelled')),
  connection_id    uuid REFERENCES wa_connections(id) ON DELETE SET NULL,
  body             text NOT NULL DEFAULT '',
  media_id         uuid REFERENCES media_files(id) ON DELETE SET NULL,
  -- {"tagIds":[],"tagMatch":"any"|"all","excludeTagIds":[],"ownerUserId":null,"stageId":null,"createdFrom":null,"createdTo":null,"contactIds":[]}
  audience         jsonb NOT NULL DEFAULT '{}',
  -- intervalo aleatório entre envios, limite diário por número e janela de horário (fuso da empresa)
  min_delay_sec    integer NOT NULL DEFAULT 15,
  max_delay_sec    integer NOT NULL DEFAULT 45,
  daily_limit      integer NOT NULL DEFAULT 300,
  window_start     text NOT NULL DEFAULT '08:00',
  window_end       text NOT NULL DEFAULT '20:00',
  scheduled_at     timestamptz,
  next_send_at     timestamptz,
  pause_reason     text,
  total            integer NOT NULL DEFAULT 0,
  created_by       uuid REFERENCES users(id) ON DELETE SET NULL,
  launched_at      timestamptz,                -- quando foi disparada/agendada (conta no limite mensal)
  started_at       timestamptz,
  finished_at      timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX campaigns_tenant_idx ON campaigns (tenant_id, created_at DESC);
CREATE INDEX campaigns_due_idx ON campaigns (next_send_at) WHERE status = 'running';
CREATE INDEX campaigns_sched_idx ON campaigns (scheduled_at) WHERE status = 'scheduled';
CREATE TRIGGER campaigns_touch BEFORE UPDATE ON campaigns FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE campaign_recipients (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  campaign_id  uuid NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  contact_id   uuid NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  status       text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','skipped','failed')),
  message_id   uuid REFERENCES messages(id) ON DELETE SET NULL,
  error        text,
  sent_at      timestamptz,
  UNIQUE (campaign_id, contact_id)
);
CREATE INDEX campaign_recipients_pending_idx ON campaign_recipients (campaign_id, id) WHERE status = 'pending';
CREATE INDEX campaign_recipients_msg_idx ON campaign_recipients (message_id);

CREATE TABLE scheduled_messages (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  contact_id       uuid NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  connection_id    uuid REFERENCES wa_connections(id) ON DELETE SET NULL,
  body             text NOT NULL DEFAULT '',
  media_id         uuid REFERENCES media_files(id) ON DELETE SET NULL,
  send_at          timestamptz NOT NULL,
  recurrence       text NOT NULL DEFAULT 'none' CHECK (recurrence IN ('none','daily','weekly','monthly')),
  status           text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','failed','cancelled')),
  last_message_id  uuid REFERENCES messages(id) ON DELETE SET NULL,
  sent_count       integer NOT NULL DEFAULT 0,
  error            text,
  note             text NOT NULL DEFAULT '',
  created_by       uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX scheduled_messages_due_idx ON scheduled_messages (send_at) WHERE status = 'pending';
CREATE INDEX scheduled_messages_tenant_idx ON scheduled_messages (tenant_id, send_at);
CREATE TRIGGER scheduled_messages_touch BEFORE UPDATE ON scheduled_messages FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- Acompanhamento automático: "cliente não respondeu em N horas" ou "N horas depois de finalizar".
CREATE TABLE followup_rules (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name             text NOT NULL,
  active           boolean NOT NULL DEFAULT true,
  trigger          text NOT NULL CHECK (trigger IN ('no_reply','after_close')),
  delay_minutes    integer NOT NULL CHECK (delay_minutes BETWEEN 5 AND 43200),
  body             text NOT NULL,
  connection_ids   uuid[] NOT NULL DEFAULT '{}',
  department_ids   uuid[] NOT NULL DEFAULT '{}',
  respect_opt_out  boolean NOT NULL DEFAULT true,
  only_in_hours    boolean NOT NULL DEFAULT false,   -- só envia no horário de funcionamento do departamento
  created_by       uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX followup_rules_tenant_idx ON followup_rules (tenant_id) WHERE active;
CREATE TRIGGER followup_rules_touch BEFORE UPDATE ON followup_rules FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- Cada envio de acompanhamento (evita repetir a mesma regra no mesmo silêncio/fechamento).
CREATE TABLE followup_log (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  rule_id          uuid NOT NULL REFERENCES followup_rules(id) ON DELETE CASCADE,
  conversation_id  uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  message_id       uuid REFERENCES messages(id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX followup_log_idx ON followup_log (rule_id, conversation_id, created_at DESC);

-- ================================================================ permissões e RLS
GRANT SELECT, INSERT, UPDATE, DELETE ON campaigns, scheduled_messages, followup_rules TO plataforma_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON campaign_recipients TO plataforma_app;
GRANT SELECT ON followup_log TO plataforma_app;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['campaigns','campaign_recipients','scheduled_messages','followup_rules','followup_log'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant())', t);
    EXECUTE format('CREATE POLICY owner_all ON %I TO plataforma_owner USING (true) WITH CHECK (true)', t);
  END LOOP;
END $$;

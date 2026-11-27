-- Autenticação por e-mail (cadastro verificado, código no login, recuperação de senha,
-- convites) e endurecimento de login (F-05, F-08, F-11, F-12). Tudo aditivo.

-- E-mail confirmado (contas antigas ficam NULL e continuam funcionando).
ALTER TABLE users ADD COLUMN email_verified_at timestamptz;

-- F-08: último passo TOTP aceito, para recusar o mesmo código duas vezes.
ALTER TABLE platform_admins ADD COLUMN totp_last_step bigint;

-- Códigos enviados por e-mail. Só o HMAC do código fica no banco.
-- Sem tenant_id de propósito: a tabela é global e só o papel de sistema a acessa.
CREATE TABLE email_codes (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  purpose       text NOT NULL CHECK (purpose IN ('signup', 'login', 'reset')),
  email         citext NOT NULL,
  user_id       uuid REFERENCES users(id) ON DELETE CASCADE,
  code_hash     text NOT NULL,
  payload       jsonb NOT NULL DEFAULT '{}',
  attempts      integer NOT NULL DEFAULT 0,
  max_attempts  integer NOT NULL DEFAULT 5,
  expires_at    timestamptz NOT NULL,
  consumed_at   timestamptz,
  consumed_reason text,
  ip            text,
  user_agent    text,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX email_codes_email_idx ON email_codes (email, purpose, created_at DESC);
CREATE INDEX email_codes_ip_idx ON email_codes (ip, created_at DESC);

-- Dispositivos confiáveis (pulam o código de e-mail no login até expirar).
CREATE TABLE trusted_devices (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash   text NOT NULL UNIQUE,
  ip           text,
  user_agent   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  revoked_at   timestamptz
);
CREATE INDEX trusted_devices_user_idx ON trusted_devices (user_id);

-- F-11: tentativas de login erradas por e-mail + IP (bloqueio por origem, sem
-- permitir que um atacante tranque a conta da vítima com poucas tentativas).
CREATE TABLE auth_failures (
  id         bigserial PRIMARY KEY,
  email      citext NOT NULL,
  ip         text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX auth_failures_email_idx ON auth_failures (email, created_at DESC);

-- Convites de funcionários (por empresa, com RLS).
CREATE TABLE invites (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  email             citext NOT NULL,
  name              text,
  role_id           uuid NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  extra_permissions text[] NOT NULL DEFAULT '{}',
  token_hash        text NOT NULL UNIQUE,
  invited_by        uuid REFERENCES users(id) ON DELETE SET NULL,
  expires_at        timestamptz NOT NULL,
  accepted_at       timestamptz,
  accepted_user_id  uuid REFERENCES users(id) ON DELETE SET NULL,
  revoked_at        timestamptz,
  send_count        integer NOT NULL DEFAULT 1,
  last_sent_at      timestamptz NOT NULL DEFAULT now(),
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX invites_open_email_idx ON invites (tenant_id, email) WHERE accepted_at IS NULL AND revoked_at IS NULL;

ALTER TABLE invites ENABLE ROW LEVEL SECURITY;
ALTER TABLE invites FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON invites USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
CREATE POLICY owner_all ON invites TO plataforma_owner USING (true) WITH CHECK (true);

GRANT SELECT, INSERT, UPDATE ON invites TO plataforma_app;
GRANT ALL ON email_codes, trusted_devices, auth_failures, invites TO plataforma_system;
GRANT USAGE ON SEQUENCE auth_failures_id_seq TO plataforma_system;

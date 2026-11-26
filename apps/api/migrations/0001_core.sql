-- Núcleo multiempresa: empresas, identidades, vínculos, papéis, sessões,
-- planos, assinaturas, pagamentos e auditoria.
--
-- Regra de isolamento: toda tabela com tenant_id tem RLS FORÇADO. O papel
-- plataforma_app (usado pelas rotas de empresa) só enxerga linhas da empresa
-- definida em app.tenant_id para a transação (ver db/pool.ts: withTenant).

CREATE OR REPLACE FUNCTION app_tenant() RETURNS uuid
  LANGUAGE sql STABLE AS $$ SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid $$;

CREATE OR REPLACE FUNCTION touch_updated_at() RETURNS trigger
  LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at := now(); RETURN NEW; END $$;

-- ---------------------------------------------------------------- planos (global)
CREATE TABLE plans (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  key           citext NOT NULL UNIQUE,
  name          text NOT NULL,
  description   text NOT NULL DEFAULT '',
  price_cents   integer NOT NULL DEFAULT 0 CHECK (price_cents >= 0),
  currency      text NOT NULL DEFAULT 'BRL',
  billing_interval text NOT NULL DEFAULT 'month' CHECK (billing_interval IN ('month','year')),
  trial_days    integer NOT NULL DEFAULT 0 CHECK (trial_days >= 0),
  limits        jsonb NOT NULL DEFAULT '{}',
  features      jsonb NOT NULL DEFAULT '{}',
  is_public     boolean NOT NULL DEFAULT true,
  active        boolean NOT NULL DEFAULT true,
  sort_order    integer NOT NULL DEFAULT 0,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER plans_touch BEFORE UPDATE ON plans FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- ---------------------------------------------------------------- empresas
CREATE TABLE tenants (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name             text NOT NULL,
  slug             citext NOT NULL UNIQUE,
  status           text NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','cancelled')),
  settings         jsonb NOT NULL DEFAULT '{}',
  logo_path        text,
  suspended_at     timestamptz,
  suspended_reason text,
  deleted_at       timestamptz,
  retention_until  timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER tenants_touch BEFORE UPDATE ON tenants FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- ---------------------------------------------------------------- identidades (global)
-- Uma pessoa = um login, podendo trabalhar em mais de uma empresa (memberships).
CREATE TABLE users (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email                citext NOT NULL UNIQUE,
  name                 text NOT NULL,
  password_hash        text NOT NULL,
  must_change_password boolean NOT NULL DEFAULT false,
  disabled             boolean NOT NULL DEFAULT false,
  failed_logins        integer NOT NULL DEFAULT 0,
  locked_until         timestamptz,
  last_login_at        timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER users_touch BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE platform_admins (
  user_id         uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  totp_secret_enc text,
  totp_enabled    boolean NOT NULL DEFAULT false,
  created_at      timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------- papéis e vínculos
CREATE TABLE roles (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  key         text NOT NULL,
  name        text NOT NULL,
  description text NOT NULL DEFAULT '',
  permissions text[] NOT NULL DEFAULT '{}',
  is_system   boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, key)
);
CREATE TRIGGER roles_touch BEFORE UPDATE ON roles FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE memberships (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id             uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role_id             uuid NOT NULL REFERENCES roles(id),
  status              text NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  -- Ajuste individual sobre o papel: concede ou retira permissões específicas.
  extra_permissions   text[] NOT NULL DEFAULT '{}',
  revoked_permissions text[] NOT NULL DEFAULT '{}',
  is_owner            boolean NOT NULL DEFAULT false,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, user_id)
);
CREATE INDEX memberships_user_idx ON memberships (user_id);
CREATE TRIGGER memberships_touch BEFORE UPDATE ON memberships FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

-- ---------------------------------------------------------------- sessões
CREATE TABLE sessions (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id      uuid REFERENCES tenants(id) ON DELETE CASCADE,  -- NULL = sessão do painel do SaaS
  kind           text NOT NULL CHECK (kind IN ('tenant','platform')),
  refresh_hash   text NOT NULL UNIQUE,
  -- Token anterior aceito por poucos segundos após a troca (duas abas renovando juntas).
  prev_refresh_hash text,
  rotated_at     timestamptz,
  ip             text,
  user_agent     text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  last_used_at   timestamptz NOT NULL DEFAULT now(),
  expires_at     timestamptz NOT NULL,
  revoked_at     timestamptz,
  revoked_reason text,
  CHECK ((kind = 'tenant') = (tenant_id IS NOT NULL))
);
CREATE INDEX sessions_user_idx ON sessions (user_id);
CREATE INDEX sessions_tenant_idx ON sessions (tenant_id) WHERE revoked_at IS NULL;

-- ---------------------------------------------------------------- assinaturas
CREATE TABLE subscriptions (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             uuid NOT NULL UNIQUE REFERENCES tenants(id) ON DELETE CASCADE,
  plan_id               uuid NOT NULL REFERENCES plans(id),
  status                text NOT NULL CHECK (status IN ('trialing','active','past_due','suspended','cancelled')),
  trial_ends_at         timestamptz,
  current_period_start  timestamptz NOT NULL DEFAULT now(),
  current_period_end    timestamptz,
  cancel_at_period_end  boolean NOT NULL DEFAULT false,
  cancelled_at          timestamptz,
  -- Plano "Personalizado": sobrescreve limites/recursos/preço do plano base.
  custom_limits         jsonb NOT NULL DEFAULT '{}',
  custom_features       jsonb NOT NULL DEFAULT '{}',
  price_cents_override  integer CHECK (price_cents_override >= 0),
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER subscriptions_touch BEFORE UPDATE ON subscriptions FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE subscription_events (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  subscription_id uuid NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
  type            text NOT NULL,  -- created, plan_changed, status_changed, renewed, cancelled...
  from_value      text,
  to_value        text,
  actor_user_id   uuid,
  metadata        jsonb NOT NULL DEFAULT '{}',
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX subscription_events_tenant_idx ON subscription_events (tenant_id, created_at DESC);

CREATE TABLE payments (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  subscription_id uuid REFERENCES subscriptions(id) ON DELETE SET NULL,
  amount_cents    integer NOT NULL CHECK (amount_cents >= 0),
  currency        text NOT NULL DEFAULT 'BRL',
  status          text NOT NULL CHECK (status IN ('pending','paid','failed','refunded','cancelled')),
  method          text NOT NULL DEFAULT 'manual',  -- manual, pix, boleto, cartao (gateway futuro)
  provider        text,                             -- NULL = lançado à mão no painel
  provider_ref    text,
  reference       text,
  due_date        date,
  paid_at         timestamptz,
  notes           text,
  recorded_by     uuid REFERENCES users(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, provider_ref)
);
CREATE INDEX payments_tenant_idx ON payments (tenant_id, created_at DESC);

-- ---------------------------------------------------------------- auditoria
CREATE TABLE audit_logs (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     uuid REFERENCES tenants(id) ON DELETE CASCADE,  -- NULL = ação global do SaaS
  actor_user_id uuid,
  actor_kind    text NOT NULL CHECK (actor_kind IN ('user','platform','system','api')),
  action        text NOT NULL,
  target_type   text,
  target_id     text,
  ip            text,
  user_agent    text,
  metadata      jsonb NOT NULL DEFAULT '{}',
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_logs_tenant_idx ON audit_logs (tenant_id, created_at DESC);
CREATE INDEX audit_logs_created_idx ON audit_logs (created_at DESC);

-- ================================================================ permissões do banco
GRANT USAGE ON SCHEMA app TO plataforma_app, plataforma_system;
GRANT ALL ON ALL TABLES IN SCHEMA app TO plataforma_system;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA app TO plataforma_app, plataforma_system;

GRANT SELECT ON plans TO plataforma_app;
GRANT SELECT, UPDATE (name, settings, logo_path) ON tenants TO plataforma_app;
-- Identidade: a empresa lê nome/e-mail de quem é dela e não troca e-mail nem senha
-- por aqui (reset de senha passa por uma regra no serviço, com o papel de sistema).
GRANT SELECT (id, email, name, disabled, last_login_at, must_change_password, created_at) ON users TO plataforma_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON roles, memberships TO plataforma_app;
GRANT SELECT, UPDATE (revoked_at, revoked_reason) ON sessions TO plataforma_app;
GRANT SELECT ON subscriptions, subscription_events, payments TO plataforma_app;
GRANT SELECT, INSERT ON audit_logs TO plataforma_app;

-- ================================================================ Row-Level Security
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;            ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
ALTER TABLE users ENABLE ROW LEVEL SECURITY;              ALTER TABLE users FORCE ROW LEVEL SECURITY;
ALTER TABLE roles ENABLE ROW LEVEL SECURITY;              ALTER TABLE roles FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships ENABLE ROW LEVEL SECURITY;        ALTER TABLE memberships FORCE ROW LEVEL SECURITY;
ALTER TABLE sessions ENABLE ROW LEVEL SECURITY;           ALTER TABLE sessions FORCE ROW LEVEL SECURITY;
ALTER TABLE subscriptions ENABLE ROW LEVEL SECURITY;      ALTER TABLE subscriptions FORCE ROW LEVEL SECURITY;
ALTER TABLE subscription_events ENABLE ROW LEVEL SECURITY; ALTER TABLE subscription_events FORCE ROW LEVEL SECURITY;
ALTER TABLE payments ENABLE ROW LEVEL SECURITY;           ALTER TABLE payments FORCE ROW LEVEL SECURITY;
ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;         ALTER TABLE audit_logs FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_self ON tenants USING (id = app_tenant()) WITH CHECK (id = app_tenant());
-- Pessoa visível só se trabalha na empresa atual.
CREATE POLICY users_in_tenant ON users USING (
  EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = users.id AND m.tenant_id = app_tenant())
);
CREATE POLICY tenant_isolation ON roles USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
CREATE POLICY tenant_isolation ON memberships USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
CREATE POLICY tenant_isolation ON sessions USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
CREATE POLICY tenant_isolation ON subscriptions USING (tenant_id = app_tenant());
CREATE POLICY tenant_isolation ON subscription_events USING (tenant_id = app_tenant());
CREATE POLICY tenant_isolation ON payments USING (tenant_id = app_tenant());
CREATE POLICY tenant_isolation ON audit_logs USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());

-- O papel de sistema ignora RLS (BYPASSRLS), mas FORCE vale para o dono:
-- deixamos o dono passar para as migrations conseguirem manipular dados.
CREATE POLICY owner_all ON tenants TO plataforma_owner USING (true) WITH CHECK (true);
CREATE POLICY owner_all ON users TO plataforma_owner USING (true) WITH CHECK (true);
CREATE POLICY owner_all ON roles TO plataforma_owner USING (true) WITH CHECK (true);
CREATE POLICY owner_all ON memberships TO plataforma_owner USING (true) WITH CHECK (true);
CREATE POLICY owner_all ON sessions TO plataforma_owner USING (true) WITH CHECK (true);
CREATE POLICY owner_all ON subscriptions TO plataforma_owner USING (true) WITH CHECK (true);
CREATE POLICY owner_all ON subscription_events TO plataforma_owner USING (true) WITH CHECK (true);
CREATE POLICY owner_all ON payments TO plataforma_owner USING (true) WITH CHECK (true);
CREATE POLICY owner_all ON audit_logs TO plataforma_owner USING (true) WITH CHECK (true);

-- Tabelas criadas em migrations futuras: o papel de sistema recebe acesso total
-- automaticamente; o papel da aplicação recebe grants explícitos em cada migration.
ALTER DEFAULT PRIVILEGES IN SCHEMA app GRANT ALL ON TABLES TO plataforma_system;
ALTER DEFAULT PRIVILEGES IN SCHEMA app GRANT USAGE ON SEQUENCES TO plataforma_system, plataforma_app;

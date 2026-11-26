-- Operações de identidade que a empresa precisa fazer sem ter acesso direto à
-- tabela global de usuários. SECURITY DEFINER = rodam como dono, mas cada uma
-- valida a empresa da transação (app_tenant()) antes de agir.

-- Adicionar funcionário: devolve a pessoa existente com aquele e-mail ou cria uma
-- nova (com troca de senha obrigatória no 1º acesso). Nunca altera senha/nome de
-- quem já existe.
CREATE OR REPLACE FUNCTION find_or_create_user(p_email citext, p_name text, p_hash text)
RETURNS TABLE (user_id uuid, created boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, public AS $$
BEGIN
  IF app_tenant() IS NULL THEN RAISE EXCEPTION 'empresa não definida'; END IF;
  SELECT u.id INTO user_id FROM users u WHERE u.email = p_email;
  IF FOUND THEN
    created := false;
  ELSE
    INSERT INTO users (email, name, password_hash, must_change_password)
    VALUES (p_email, p_name, p_hash, true) RETURNING id INTO user_id;
    created := true;
  END IF;
  RETURN NEXT;
END $$;

-- Redefinir senha de um funcionário. Só vale para quem trabalha APENAS nesta
-- empresa e não é administrador do SaaS: um administrador de empresa não pode
-- tomar a conta de alguém que também acessa outra empresa.
-- Retorna: 'ok' | 'not_member' | 'shared_identity'.
CREATE OR REPLACE FUNCTION admin_reset_password(p_user uuid, p_hash text)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, public AS $$
BEGIN
  IF app_tenant() IS NULL THEN RAISE EXCEPTION 'empresa não definida'; END IF;
  IF NOT EXISTS (SELECT 1 FROM memberships WHERE user_id = p_user AND tenant_id = app_tenant()) THEN
    RETURN 'not_member';
  END IF;
  IF EXISTS (SELECT 1 FROM memberships WHERE user_id = p_user AND tenant_id <> app_tenant())
     OR EXISTS (SELECT 1 FROM platform_admins WHERE user_id = p_user) THEN
    RETURN 'shared_identity';
  END IF;
  UPDATE users SET password_hash = p_hash, must_change_password = true, failed_logins = 0, locked_until = NULL
   WHERE id = p_user;
  UPDATE sessions SET revoked_at = now(), revoked_reason = 'password_reset_by_admin'
   WHERE user_id = p_user AND revoked_at IS NULL;
  RETURN 'ok';
END $$;

REVOKE ALL ON FUNCTION find_or_create_user(citext, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_reset_password(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION find_or_create_user(citext, text, text) TO plataforma_app;
GRANT EXECUTE ON FUNCTION admin_reset_password(uuid, text) TO plataforma_app;

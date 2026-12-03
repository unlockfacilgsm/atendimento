-- Aceitar convite passa a exigir um código enviado por e-mail: só ter o link não prova a posse do e-mail.
ALTER TABLE email_codes DROP CONSTRAINT email_codes_purpose_check;
ALTER TABLE email_codes ADD CONSTRAINT email_codes_purpose_check CHECK (purpose IN ('signup', 'login', 'reset', 'invite'));

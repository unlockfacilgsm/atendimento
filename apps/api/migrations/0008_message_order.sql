-- Ordem das mensagens: now() é o horário do INÍCIO da transação, então a mensagem
-- do cliente e a resposta do robô gravadas na mesma transação ficavam com o mesmo
-- horário (ordem aleatória no histórico). clock_timestamp() é o horário real de cada linha.
ALTER TABLE messages ALTER COLUMN created_at SET DEFAULT clock_timestamp();
ALTER TABLE conversation_events ALTER COLUMN created_at SET DEFAULT clock_timestamp();
ALTER TABLE bot_steps ALTER COLUMN created_at SET DEFAULT clock_timestamp();

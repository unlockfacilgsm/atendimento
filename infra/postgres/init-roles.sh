#!/bin/sh
# Papéis do banco (rodado só na criação do volume):
#  - plataforma_owner : dono das tabelas, usado SOMENTE pelas migrations.
#  - plataforma_app   : usado pela API nas rotas de empresa. Sem BYPASSRLS:
#                       o Row-Level Security vale sempre para ele.
#  - plataforma_system: usado em login, painel do SaaS e workers. BYPASSRLS,
#                       nunca exposto a uma rota de empresa.
set -e
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<SQL
CREATE ROLE plataforma_app LOGIN PASSWORD '${APP_USER_PASSWORD}' NOBYPASSRLS;
CREATE ROLE plataforma_system LOGIN PASSWORD '${APP_SYSTEM_PASSWORD}' BYPASSRLS;
GRANT CONNECT ON DATABASE ${POSTGRES_DB} TO plataforma_app, plataforma_system;
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS vector;
SQL

# Banco separado para os testes automáticos (nunca rodam no banco de dev).
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" -c "CREATE DATABASE ${POSTGRES_DB}_test OWNER $POSTGRES_USER"
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "${POSTGRES_DB}_test" <<SQL
GRANT CONNECT ON DATABASE ${POSTGRES_DB}_test TO plataforma_app, plataforma_system;
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS vector;
SQL

#!/bin/sh
# Produção: mesmos papéis do desenvolvimento, sem o banco de testes.
#  - plataforma_owner : dono das tabelas, usado SOMENTE pelas migrations.
#  - plataforma_app   : rotas de empresa, sem BYPASSRLS (o Row-Level Security vale sempre).
#  - plataforma_system: login, painel do SaaS e workers (BYPASSRLS), nunca numa rota de empresa.
set -e
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<SQL
CREATE ROLE plataforma_app LOGIN PASSWORD '${APP_USER_PASSWORD}' NOBYPASSRLS;
CREATE ROLE plataforma_system LOGIN PASSWORD '${APP_SYSTEM_PASSWORD}' BYPASSRLS;
GRANT CONNECT ON DATABASE ${POSTGRES_DB} TO plataforma_app, plataforma_system;
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS vector;
SQL

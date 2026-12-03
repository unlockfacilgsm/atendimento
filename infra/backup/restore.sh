#!/usr/bin/env bash
# Restaura um backup gerado por backup.sh. APAGA os dados atuais do banco e dos arquivos.
# Uso: infra/backup/restore.sh /var/backups/jarvis/db-AAAAMMDD-HHMM.dump /var/backups/jarvis/arquivos-AAAAMMDD-HHMM.tgz
# Use a MESMA ENCRYPTION_KEY da época do backup no infra/.env.prod.
set -euo pipefail
DUMP="${1:?informe o arquivo db-*.dump}"
FILES="${2:-}"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
COMPOSE=(docker compose -f "$ROOT/infra/docker-compose.prod.yml" --env-file "$ROOT/infra/.env.prod")

read -r -p "Isto substitui TODOS os dados atuais. Digite RESTAURAR para continuar: " ok
[ "$ok" = "RESTAURAR" ] || { echo "cancelado"; exit 1; }

echo "[restore] parando API, worker e painel…"
"${COMPOSE[@]}" stop web worker api

echo "[restore] banco…"
"${COMPOSE[@]}" exec -T postgres psql -U jarvis_owner -d postgres -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'jarvis' AND pid <> pg_backend_pid();" > /dev/null
"${COMPOSE[@]}" exec -T postgres psql -U jarvis_owner -d postgres -c "DROP DATABASE jarvis;" -c "CREATE DATABASE jarvis OWNER jarvis_owner;"
"${COMPOSE[@]}" exec -T postgres psql -U jarvis_owner -d jarvis -c "GRANT CONNECT ON DATABASE jarvis TO jarvis_app, jarvis_system; CREATE EXTENSION IF NOT EXISTS citext; CREATE EXTENSION IF NOT EXISTS pgcrypto; CREATE EXTENSION IF NOT EXISTS vector;"
"${COMPOSE[@]}" exec -T postgres pg_restore -U jarvis_owner -d jarvis --no-owner --exit-on-error < "$DUMP"

if [ -n "$FILES" ]; then
  echo "[restore] arquivos…"
  "${COMPOSE[@]}" run --rm -T --entrypoint sh api -c "rm -rf /data/storage/* && tar -C /data -xzf -" < "$FILES"
fi

echo "[restore] subindo de novo…"
"${COMPOSE[@]}" up -d api worker web
echo "[restore] ok. Confira em https://\$DOMAIN/api/health e no painel do SaaS → Sistema."

#!/usr/bin/env bash
# Backup completo (banco + arquivos) do ambiente de produção em docker compose.
# Uso (na raiz do projeto):  infra/backup/backup.sh
# Agendar diariamente (crontab -e):
#   30 3 * * * cd /opt/plataforma && infra/backup/backup.sh >> /var/log/plataforma-backup.log 2>&1
#
# Gera em $BACKUP_DIR:
#   db-AAAAMMDD-HHMM.dump       pg_dump formato custom (restaura com pg_restore)
#   arquivos-AAAAMMDD-HHMM.tgz  mídias e arquivos das empresas
# e apaga os mais velhos que $BACKUP_KEEP_DAYS dias.
#
# IMPORTANTE: a ENCRYPTION_KEY do .env.prod NÃO vai no backup (de propósito). Sem ela não dá para ler
# as sessões de WhatsApp, chaves de IA e segredos de webhook do backup. Guarde-a num cofre separado.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
ENV_FILE="$ROOT/infra/.env.prod"
COMPOSE=(docker compose -f "$ROOT/infra/docker-compose.prod.yml" --env-file "$ENV_FILE")
# shellcheck disable=SC1090
set -a; source "$ENV_FILE"; set +a
BACKUP_DIR="${BACKUP_DIR:-/var/backups/plataforma}"
KEEP="${BACKUP_KEEP_DAYS:-14}"
STAMP="$(date +%Y%m%d-%H%M)"
mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

echo "[backup] $(date -Is) banco…"
"${COMPOSE[@]}" exec -T postgres pg_dump -U plataforma_owner -d plataforma -Fc --no-owner > "$BACKUP_DIR/db-$STAMP.dump.part"
mv "$BACKUP_DIR/db-$STAMP.dump.part" "$BACKUP_DIR/db-$STAMP.dump"

echo "[backup] arquivos…"
"${COMPOSE[@]}" exec -T api tar -C /data -czf - storage > "$BACKUP_DIR/arquivos-$STAMP.tgz.part"
mv "$BACKUP_DIR/arquivos-$STAMP.tgz.part" "$BACKUP_DIR/arquivos-$STAMP.tgz"

# Confere que o dump abre (lista o conteúdo sem restaurar).
"${COMPOSE[@]}" exec -T postgres pg_restore --list < "$BACKUP_DIR/db-$STAMP.dump" > /dev/null

find "$BACKUP_DIR" -name 'db-*.dump' -mtime +"$KEEP" -delete
find "$BACKUP_DIR" -name 'arquivos-*.tgz' -mtime +"$KEEP" -delete
echo "[backup] ok: $(du -h "$BACKUP_DIR/db-$STAMP.dump" | cut -f1) banco, $(du -h "$BACKUP_DIR/arquivos-$STAMP.tgz" | cut -f1) arquivos"
# Recomendado: copiar $BACKUP_DIR para fora do servidor (rclone/rsync para outro provedor).

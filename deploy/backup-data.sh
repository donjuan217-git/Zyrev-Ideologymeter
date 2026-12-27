#!/usr/bin/env bash
# Script de copia de seguridad atomica y acotada para los archivos JSON del bot.
# Respalda obligatoriamente ideologies.json, pending.json, guild-config.json y audit-log.json
# (y jobs.json si existe), con validacion JSON previa, suma SHA-256 y politica de retencion.

set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

DATA_DIR="${DATA_DIR:-${PROJECT_DIR}/data}"
BACKUP_DIR="${BACKUP_DIR:-${PROJECT_DIR}/backups}"
MAX_BACKUPS="${MAX_BACKUPS:-14}"
RETENTION_DAYS="${RETENTION_DAYS:-30}"

REQUIRED_FILES=(
  "ideologies.json"
  "pending.json"
  "guild-config.json"
  "audit-log.json"
)
OPTIONAL_FILES=(
  "jobs.json"
)

if [[ ! -d "${DATA_DIR}" ]]; then
  echo "Error: data directory not found at ${DATA_DIR}" >&2
  exit 1
fi

mkdir -p "${BACKUP_DIR}"
chmod 700 "${BACKUP_DIR}"

FILES_TO_ARCHIVE=()
for filename in "${REQUIRED_FILES[@]}"; do
  filepath="${DATA_DIR}/${filename}"
  if [[ ! -f "${filepath}" ]]; then
    echo "Error: required data file missing: ${filepath}" >&2
    exit 1
  fi
  # Valida integridad JSON antes de empaquetar
  node --input-type=module -e "import fs from 'node:fs'; JSON.parse(fs.readFileSync(process.argv[1], 'utf8'));" "${filepath}"
  FILES_TO_ARCHIVE+=("${filename}")
done

for filename in "${OPTIONAL_FILES[@]}"; do
  filepath="${DATA_DIR}/${filename}"
  if [[ -f "${filepath}" ]]; then
    node --input-type=module -e "import fs from 'node:fs'; JSON.parse(fs.readFileSync(process.argv[1], 'utf8'));" "${filepath}"
    FILES_TO_ARCHIVE+=("${filename}")
  fi
done

TIMESTAMP="$(date -u +%Y%m%dT%H%M%SZ)"
ARCHIVE_NAME="zyrev-data-${TIMESTAMP}.tar.gz"
ARCHIVE_PATH="${BACKUP_DIR}/${ARCHIVE_NAME}"
TMP_ARCHIVE="${ARCHIVE_PATH}.tmp"
CHECKSUM_PATH="${ARCHIVE_PATH}.sha256"
TMP_CHECKSUM="${CHECKSUM_PATH}.tmp"

cleanup() {
  rm -f "${TMP_ARCHIVE}" "${TMP_CHECKSUM}"
}
trap cleanup EXIT

# Crea archivo comprimido de forma atomica
tar -czf "${TMP_ARCHIVE}" -C "${DATA_DIR}" "${FILES_TO_ARCHIVE[@]}"
chmod 600 "${TMP_ARCHIVE}"
mv "${TMP_ARCHIVE}" "${ARCHIVE_PATH}"

# Genera checksum SHA-256 para verificar integridad al restaurar
(
  cd "${BACKUP_DIR}"
  sha256sum "${ARCHIVE_NAME}" > "${TMP_CHECKSUM}"
)
chmod 600 "${TMP_CHECKSUM}"
mv "${TMP_CHECKSUM}" "${CHECKSUM_PATH}"

# Limpieza por antiguedad (RETENTION_DAYS)
if [[ "${RETENTION_DAYS}" =~ ^[0-9]+$ ]] && [[ "${RETENTION_DAYS}" -gt 0 ]]; then
  find "${BACKUP_DIR}" -maxdepth 1 -type f -name "zyrev-data-*.tar.gz" -mtime +"${RETENTION_DAYS}" -print0 | while IFS= read -r -d '' old_file; do
    rm -f "${old_file}" "${old_file}.sha256"
  done
fi

# Limpieza por cantidad maxima (MAX_BACKUPS) para evitar crecimiento indefinido en disco
if [[ "${MAX_BACKUPS}" =~ ^[0-9]+$ ]] && [[ "${MAX_BACKUPS}" -gt 0 ]]; then
  mapfile -t archives < <(find "${BACKUP_DIR}" -maxdepth 1 -type f -name "zyrev-data-*.tar.gz" | sort -r)
  if (( ${#archives[@]} > MAX_BACKUPS )); then
    for (( i=MAX_BACKUPS; i<${#archives[@]}; i++ )); do
      rm -f "${archives[$i]}" "${archives[$i]}.sha256"
    done
  fi
fi

echo "Backup created: ${ARCHIVE_PATH}"
echo "Checksum created: ${CHECKSUM_PATH}"

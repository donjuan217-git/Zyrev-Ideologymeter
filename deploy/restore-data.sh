#!/usr/bin/env bash
# Script de restauracion segura para copias generadas por deploy/backup-data.sh.
# Verifica checksum SHA-256 y sintaxis JSON antes de reemplazar archivos en data/.
# Nota: detener el servicio discordbot antes de restaurar en produccion.

set -euo pipefail
umask 077

if [[ $# -lt 1 ]]; then
  echo "Usage: bash deploy/restore-data.sh <path-to-backup.tar.gz>" >&2
  exit 1
fi

ARCHIVE_PATH="$1"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
DATA_DIR="${DATA_DIR:-${PROJECT_DIR}/data}"

if [[ ! -f "${ARCHIVE_PATH}" || -L "${ARCHIVE_PATH}" || ! -r "${ARCHIVE_PATH}" ]]; then
  echo "Error: backup archive not found, is a symlink, or is unreadable: ${ARCHIVE_PATH}" >&2
  exit 1
fi

# Exige obligatoriamente el archivo .sha256 regular y no vacio junto a la copia seleccionada
CHECKSUM_PATH="${ARCHIVE_PATH}.sha256"
if [[ ! -f "${CHECKSUM_PATH}" || -L "${CHECKSUM_PATH}" || ! -r "${CHECKSUM_PATH}" ]]; then
  echo "Error: required SHA-256 checksum file is missing, is a symlink, or is unreadable: ${CHECKSUM_PATH}" >&2
  exit 1
fi

if [[ ! -s "${CHECKSUM_PATH}" ]]; then
  echo "Error: SHA-256 checksum file is empty: ${CHECKSUM_PATH}" >&2
  exit 1
fi

# Lee el checksum como datos planos (nunca source, eval ni sha256sum -c sobre nombres no confiables)
LC_ALL=C mapfile -t CHECKSUM_LINES < "${CHECKSUM_PATH}"
if (( ${#CHECKSUM_LINES[@]} != 1 )); then
  echo "Error: SHA-256 checksum file must contain exactly one line: ${CHECKSUM_PATH}" >&2
  exit 1
fi

CHECKSUM_LINE="${CHECKSUM_LINES[0]}"
CHECKSUM_FILE_BYTES="$(wc -c < "${CHECKSUM_PATH}")"
CHECKSUM_FILE_BYTES="${CHECKSUM_FILE_BYTES//[[:space:]]/}"
CHECKSUM_LINE_BYTES="$(LC_ALL=C printf '%s' "${CHECKSUM_LINE}" | wc -c)"
CHECKSUM_LINE_BYTES="${CHECKSUM_LINE_BYTES//[[:space:]]/}"

# Rechaza bytes NUL ocultos (incluido NUL final sin salto de linea) o retornos de carro (\r)
CHECKSUM_NO_NUL_BYTES="$(LC_ALL=C tr -d '\0' < "${CHECKSUM_PATH}" | wc -c)"
CHECKSUM_NO_NUL_BYTES="${CHECKSUM_NO_NUL_BYTES//[[:space:]]/}"
if [[ "${CHECKSUM_LINE}" == *$'\r'* ]] || (( CHECKSUM_NO_NUL_BYTES != CHECKSUM_FILE_BYTES )) || (( CHECKSUM_FILE_BYTES != CHECKSUM_LINE_BYTES && CHECKSUM_FILE_BYTES != CHECKSUM_LINE_BYTES + 1 )); then
  echo "Error: SHA-256 checksum file contains invalid bytes or unexpected trailing data: ${CHECKSUM_PATH}" >&2
  exit 1
fi

# Acepta exclusivamente formato estandar de GNU sha256sum: "<64 hex>  <archivo>" o "<64 hex> *<archivo>"
if [[ ! "${CHECKSUM_LINE}" =~ ^([0-9a-fA-F]{64})(\ \ |\ \*)(.+)$ ]]; then
  echo "Error: malformed SHA-256 checksum format in: ${CHECKSUM_PATH}" >&2
  exit 1
fi

EXPECTED_HASH="${BASH_REMATCH[1],,}"
LISTED_NAME="${BASH_REMATCH[3]}"
ARCHIVE_BASENAME="$(basename -- "${ARCHIVE_PATH}")"

# Exige que el nombre listado coincida exactamente con la copia seleccionada (sin rutas)
if [[ "${LISTED_NAME}" == *"/"* || "${LISTED_NAME}" == *"\\"* || "${LISTED_NAME}" == ".." || "${LISTED_NAME}" != "${ARCHIVE_BASENAME}" ]]; then
  echo "Error: checksum filename (${LISTED_NAME}) does not match selected archive (${ARCHIVE_BASENAME})." >&2
  exit 1
fi

STAGING_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "${STAGING_DIR}"
}
trap cleanup EXIT

# Copia el archivo al staging y verifica el SHA-256 sobre esa copia exacta antes de extraer (evita TOCTOU)
STAGING_ARCHIVE="${STAGING_DIR}/archive.tar.gz"
cp -- "${ARCHIVE_PATH}" "${STAGING_ARCHIVE}"

ACTUAL_LINE="$(sha256sum < "${STAGING_ARCHIVE}")"
ACTUAL_HASH="${ACTUAL_LINE%% *}"
ACTUAL_HASH="${ACTUAL_HASH,,}"

if [[ ! "${ACTUAL_HASH}" =~ ^[0-9a-f]{64}$ ]]; then
  echo "Error: failed to compute a valid SHA-256 checksum for archive: ${ARCHIVE_PATH}" >&2
  exit 1
fi

if [[ "${ACTUAL_HASH}" != "${EXPECTED_HASH}" ]]; then
  echo "Error: SHA-256 checksum mismatch for ${ARCHIVE_PATH} (expected ${EXPECTED_HASH}, got ${ACTUAL_HASH})." >&2
  exit 1
fi

# Verifica que el archivo comprimido solo contenga archivos regulares JSON esperados (sin rutas, enlaces ni extras)
ALLOWED_FILES=(
  "ideologies.json"
  "pending.json"
  "guild-config.json"
  "audit-log.json"
  "jobs.json"
)
is_allowed_entry() {
  local candidate="$1"
  local allowed
  for allowed in "${ALLOWED_FILES[@]}"; do
    if [[ "${candidate}" == "${allowed}" ]]; then
      return 0
    fi
  done
  return 1
}

TAR_VERBOSE_RAW="$(tar -tvzf "${STAGING_ARCHIVE}")"
TAR_NAMES_RAW="$(tar -tzf "${STAGING_ARCHIVE}")"
mapfile -t TAR_VERBOSE_LINES <<< "${TAR_VERBOSE_RAW}"
mapfile -t TAR_ENTRY_NAMES <<< "${TAR_NAMES_RAW}"

if [[ -z "${TAR_NAMES_RAW}" ]] || (( ${#TAR_ENTRY_NAMES[@]} == 0 || ${#TAR_ENTRY_NAMES[@]} != ${#TAR_VERBOSE_LINES[@]} )); then
  echo "Error: backup archive is empty or unreadable." >&2
  exit 1
fi

declare -A SEEN_ENTRIES=()
for i in "${!TAR_ENTRY_NAMES[@]}"; do
  entry_name="${TAR_ENTRY_NAMES[$i]}"
  verbose_line="${TAR_VERBOSE_LINES[$i]}"

  if [[ "${verbose_line}" != -* ]]; then
    echo "Error: backup archive contains non-regular file entry (${entry_name})." >&2
    exit 1
  fi
  if ! is_allowed_entry "${entry_name}"; then
    echo "Error: backup archive contains unexpected entry (${entry_name})." >&2
    exit 1
  fi
  if [[ -n "${SEEN_ENTRIES[${entry_name}]:-}" ]]; then
    echo "Error: backup archive contains duplicate entry (${entry_name})." >&2
    exit 1
  fi
  SEEN_ENTRIES["${entry_name}"]=1
done

tar -xzf "${STAGING_ARCHIVE}" -C "${STAGING_DIR}" -- "${TAR_ENTRY_NAMES[@]}"

REQUIRED_FILES=(
  "ideologies.json"
  "pending.json"
  "guild-config.json"
  "audit-log.json"
)

for filename in "${REQUIRED_FILES[@]}"; do
  if [[ ! -f "${STAGING_DIR}/${filename}" || -L "${STAGING_DIR}/${filename}" ]]; then
    echo "Error: archive is missing required file ${filename}" >&2
    exit 1
  fi
done

# Valida todos los JSON extraidos antes de tocar data/
for filename in "${TAR_ENTRY_NAMES[@]}"; do
  extracted="${STAGING_DIR}/${filename}"
  node --input-type=module -e "import fs from 'node:fs'; JSON.parse(fs.readFileSync(process.argv[1], 'utf8'));" "${extracted}"
done

mkdir -p "${DATA_DIR}"

# Genera una copia de seguridad previa antes de sobrescribir si data/ ya tiene los archivos base
if [[ -f "${DATA_DIR}/ideologies.json" && -f "${DATA_DIR}/pending.json" && -f "${DATA_DIR}/guild-config.json" && -f "${DATA_DIR}/audit-log.json" ]]; then
  DATA_DIR="${DATA_DIR}" bash "${SCRIPT_DIR}/backup-data.sh"
fi

# Reemplaza cada archivo de forma atomica mediante archivo temporal en DATA_DIR y mv
for filename in "${TAR_ENTRY_NAMES[@]}"; do
  extracted="${STAGING_DIR}/${filename}"
  tmp_target="${DATA_DIR}/.${filename}.restore.tmp"
  cp -- "${extracted}" "${tmp_target}"
  chmod 600 "${tmp_target}"
  mv -- "${tmp_target}" "${DATA_DIR}/${filename}"
done

echo "Restore completed successfully into ${DATA_DIR}"

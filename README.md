# Zyrev-Ideologymeter

Bot de Discord desarrollado con **Node.js (ES Modules)**, **Discord.js 14** e integración con **Ollama local** y **Ollama Cloud** para registrar, investigar, clasificar y administrar ideologías políticas.

## Arquitectura y entorno objetivo

- **Plataforma prevista:** Oracle Cloud Always Free
- **Sistema operativo:** Ubuntu Server 24.04 ARM64 (AArch64)
- **Recursos:** 2 OCPU, 12 GB de RAM, hasta 200 GB de almacenamiento, sin GPU dedicada
- **Runtime:** Node.js 24 LTS (compatible con ARM64; `package.json` admite `>=22.0.0`)
- **Dependencias:** `discord.js`, `dotenv`, `zod` (100% JavaScript puro, sin módulos nativos ni requisitos de GPU)
- **Almacenamiento principal:** [`data/ideologies.json`](data/ideologies.json) (registro persistente único con **31 entradas precargadas**: 6 brújulas principales, 19 ideologías políticas y 6 sistemas de creencias)

> **Advertencia de verificación en producción:** Las pruebas automatizadas de este repositorio se ejecutaron en una VM Linux **x86_64** de desarrollo con **Node.js 22** (`v22.23.5`) y respuestas simuladas para Discord y Ollama. **Antes de declarar el rendimiento adecuado para producción**, repite las pruebas de memoria, latencia y carga directamente en la instancia Oracle Cloud **ARM64** real con **Node.js 24 LTS**, `qwen3.5:4b` cargado y credenciales activas.

## Comandos principales

```bash
# Instalar dependencias
npm install

# Registrar comandos slash en DISCORD_GUILD_ID (o globalmente si no se define)
npm run deploy:commands

# Registrar comandos slash globalmente
npm run deploy:global

# Iniciar el bot
npm start

# Ejecutar copia de seguridad manual de los JSON
npm run backup

# Ejecutar la suite completa de pruebas unitarias, funcionales y de seguridad
npm test
```

## 1. Instalación de Node.js 24 LTS (Ubuntu 24.04 ARM64)

```bash
sudo apt-get update && sudo apt-get install -y curl ca-certificates gnupg tar jq
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt-get install -y nodejs
node -v
npm -v
```

## 2. Despliegue del proyecto y permisos (usuario sin root)

```bash
sudo useradd --system --home-dir /opt/zyrev-ideologymeter --shell /usr/sbin/nologin discordbot
sudo mkdir -p /opt/zyrev-ideologymeter/backups
sudo cp -a . /opt/zyrev-ideologymeter/
sudo chown -R discordbot:discordbot /opt/zyrev-ideologymeter
sudo chmod 700 /opt/zyrev-ideologymeter/backups
sudo chmod 600 /opt/zyrev-ideologymeter/data/*.json

sudo -u discordbot bash -c "cd /opt/zyrev-ideologymeter && npm install --omit=dev"
```

## 3. Instalación de Ollama local y descarga de `qwen3.5:4b`

```bash
curl -fsSL https://ollama.com/install.sh | sh

# Instala el archivo de servicio endurecido del repositorio (escucha solo en 127.0.0.1:11434)
sudo cp /opt/zyrev-ideologymeter/deploy/systemd/ollama.service /etc/systemd/system/ollama.service
sudo systemctl daemon-reload
sudo systemctl enable --now ollama

# Verifica que Ollama no este expuesto publicamente (solo 127.0.0.1:11434)
ss -ltnp | grep 11434

# Descarga manualmente el modelo antes de usar el bot (el bot nunca descarga modelos automaticamente)
ollama pull qwen3.5:4b
ollama list
```

## 4. Configuración en Discord Developer Portal

1. Entra al [Discord Developer Portal](https://discord.com/developers/applications) y pulsa **New Application**.
2. En **Bot**:
   - Crea o restablece el bot y copia el token para `DISCORD_TOKEN` (guárdalo únicamente en `.env`).
   - En **Privileged Gateway Intents**, activa obligatoriamente **Message Content Intent** (indispensable para comandos con prefijo `!` en servidores y lectura de DMs).
3. En **General Information**, copia el **Application ID** para `DISCORD_CLIENT_ID`.
4. En **OAuth2 → URL Generator**:
   - Scopes: `bot`, `applications.commands`.
   - Permisos del bot: `Manage Roles`, `View Channels`, `Send Messages`, `Embed Links`, `Read Message History`, `Add Reactions`.
5. Invita el bot al servidor y, tras unirlo, **coloca el rol del bot por encima** de los roles de ideologías que deba crear, asignar o eliminar en la jerarquía de roles de Discord.

## 5. Variables de entorno (`.env`)

Crea el archivo privado a partir de [`.env.example`](.env.example):

```bash
sudo -u discordbot cp /opt/zyrev-ideologymeter/.env.example /opt/zyrev-ideologymeter/.env
sudo chmod 600 /opt/zyrev-ideologymeter/.env
sudo -u discordbot nano /opt/zyrev-ideologymeter/.env
```

Variables principales:

| Variable | Uso | Valor predeterminado |
| --- | --- | --- |
| `DISCORD_TOKEN` | Token del bot de Discord | Obligatoria |
| `DISCORD_CLIENT_ID` | ID de la aplicación en Discord | Obligatoria para `deploy:commands` |
| `DISCORD_GUILD_ID` | Servidor para despliegue rápido de comandos slash | Opcional |
| `OLLAMA_LOCAL_URL` | Endpoint local de inferencia (sin API key) | `http://127.0.0.1:11434/api` |
| `OLLAMA_CLOUD_BASE_URL` | Endpoint base para Web Search y Web Fetch | `https://ollama.com/api` |
| `OLLAMA_API_KEY` | Clave API exclusiva para servicios remotos de Ollama Cloud | Vacía por defecto |
| `OLLAMA_MODEL` | Modelo local preinstalado | `qwen3.5:4b` |
| `OLLAMA_CONTEXT_LENGTH` | Ventana de contexto inicial (tokens) | `4096` |
| `OLLAMA_CONCURRENCY` | Máximo de inferencias simultáneas | `1` |
| `OLLAMA_TIMEOUT_MS` | Timeout por inferencia local (ms) | `120000` |
| `OLLAMA_MAX_OUTPUT_TOKENS` | Límite de tokens generados | `1200` |
| `OLLAMA_KEEP_ALIVE` | Tiempo con el modelo cargado en memoria | `5m` |
| `OLLAMA_MAX_RETRIES` | Reintentos ante errores temporales locales | `2` |
| `WEB_SEARCH_MAX_QUERIES` | Máximo de búsquedas por ideología | `3` |
| `WEB_SEARCH_RESULTS_PER_QUERY` | Resultados máximos por búsqueda | `4` |
| `WEB_FETCH_MAX_PAGES` | Máximo de páginas leídas con Web Fetch | `3` |
| `WEB_RESEARCH_TIMEOUT_MS` | Timeout por solicitud remota (ms) | `25000` |
| `PREFIX` | Prefijo para comandos de texto | `!` |
| `LOG_LEVEL` | Nivel de log (`debug`, `info`, `warn`, `error`) | `info` |

### Obtención de `OLLAMA_API_KEY`

1. Inicia sesión en [ollama.com](https://ollama.com) y abre **Settings → Keys**.
2. Genera una clave API y colócala en `OLLAMA_API_KEY` dentro de `.env`.
3. La clave **nunca** se envía a `OLLAMA_LOCAL_URL`: solo se utiliza como `Authorization: Bearer` hacia `OLLAMA_CLOUD_BASE_URL` (`https://ollama.com/api`). La inferencia local funciona aunque no definas `OLLAMA_API_KEY`.

## 6. Registro de comandos y servicios `systemd`

Registra primero los comandos slash:

```bash
sudo -u discordbot bash -c "cd /opt/zyrev-ideologymeter && npm run deploy:commands"
```

Instala y habilita el servicio del bot (definido en [`deploy/systemd/discordbot.service`](deploy/systemd/discordbot.service)):

```bash
sudo cp /opt/zyrev-ideologymeter/deploy/systemd/discordbot.service /etc/systemd/system/discordbot.service
sudo systemctl daemon-reload
sudo systemctl enable --now discordbot
```

> `discordbot.service` declara `After=ollama.service` y `Wants=ollama.service` (no `Requires=`), de modo que si Ollama falla temporalmente el bot continúa funcionando y guarda las propuestas como `Pending`.

### Comprobar estado y registros

```bash
sudo systemctl status ollama
sudo systemctl status discordbot

journalctl -u ollama -n 100 --no-pager
journalctl -u discordbot -n 100 --no-pager

# Seguimiento en tiempo real
journalctl -u discordbot -f
```

### Apagado y reinicio ordenado

```bash
sudo systemctl restart discordbot
sudo systemctl stop discordbot
```

## 7. Copias de seguridad periódicas y restauración

El script [`deploy/backup-data.sh`](deploy/backup-data.sh) respalda obligatoriamente:

- `data/ideologies.json`
- `data/pending.json`
- `data/guild-config.json`
- `data/audit-log.json`
- (y `data/jobs.json` si está presente)

Valida que cada archivo sea JSON íntegro, genera un archivo `.tar.gz` con permisos `600` y su suma `.sha256`, y aplica retención acotada (`MAX_BACKUPS=14` y `RETENTION_DAYS=30`) para evitar crecimiento indefinido en disco.

### Activar temporizador diario con `systemd`

```bash
sudo cp /opt/zyrev-ideologymeter/deploy/systemd/discordbot-backup.service /etc/systemd/system/
sudo cp /opt/zyrev-ideologymeter/deploy/systemd/discordbot-backup.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now discordbot-backup.timer
sudo systemctl list-timers discordbot-backup.timer
```

### Restaurar una copia de seguridad

```bash
sudo systemctl stop discordbot
sudo -u discordbot bash /opt/zyrev-ideologymeter/deploy/restore-data.sh /opt/zyrev-ideologymeter/backups/zyrev-data-YYYYMMDDTHHMMSSZ.tar.gz
sudo systemctl start discordbot
```

## 8. Comandos del bot (interfaz al usuario en inglés)

- **Públicos:**
  - `/create <name>` y `!create <name>`: envía un DM (texto o `.txt` ≤ 64 KB, 10 min, `cancel`), normaliza (250–500 chars), investiga, evalúa y ejecuta `Accepted` / `Rejected` / `Pending`.
  - `/list` y `!list`: lista ideologías aprobadas ordenadas alfabéticamente (3 por página, botones `Previous` / `Page X/Y` con modal / `Next`, restringidos al autor).
- **Administrativos** (requieren `Administrator`, `Manage Server` o rol en `adminRoleIds`):
  - `/create-admin <name>` y `!createadmin <name>`: alta directa vía DM sin puerta editorial `Accepted`/`Rejected`/`Pending`.
  - `/delete <name>` y `!delete <name>`: confirmación `❌`/`✅` (60 s, solo iniciador), snapshot previo, reserva `pending_deletion` si falla Discord (impidiendo duplicados y permitiendo reintentos) y aviso honesto ante limpieza parcial.
  - `/edit <name>` y `!edit <name>`: confirmación `❌`/`✅` (60 s), DM para nueva descripción, actualización del embed existente y preservación de `roleId` y `roleColor`.
  - `/set-channel <type> <channel>` y `!setchannel <type> <channel>`: configura `Moderate` y `Reaction Role` por servidor.

## 9. Estructura de almacenamiento (`data/`)

- `data/ideologies.json`: registro persistente único de ideologías, brújulas y creencias (UUID interno, `category`, `entryType`, estado de existencia, fuentes, color, metadatos de Discord y estado opcional `deletionStatus: "pending_deletion"` durante limpieza pendiente). Precargado con 31 entradas.
- `data/pending.json`: propuestas esperando moderación.
- `data/guild-config.json`: canales y roles administrativos por servidor.
- `data/audit-log.json`: auditoría administrativa (límite de retención configurable).
- `data/jobs.json`: tareas persistentes de procesamiento (sesiones DM, confirmaciones, colas de evaluación, borrados y moderación) separadas de `pending.json`. Política de retención automática: conserva siempre trabajos `queued`/`processing` y trabajos `failed` recuperables (`pendingCleanup` no vacío o `recoverablePublication: true`), y retiene hasta `500` trabajos terminados más recientes (`completed`, `failed`, `cancelled`, configurable con `maxTerminalJobs`), además de un resguardo al `90%` de `maxFileBytes` (10 MB por defecto).

## 10. Seguridad y requisitos de idioma

- Credenciales cargadas exclusivamente desde `process.env`; `.env` y `backups/` están excluidos en [`.gitignore`](.gitignore).
- Censura automática de secretos en [`src/utils/logger.js`](src/utils/logger.js) y en las salidas hacia Discord (`safeRespond`, `safeMessageReply`, `sendSafeDm`, confirmaciones y moderación), junto con `allowedMentions: { parse: [] }` para evitar menciones masivas.
- Protección SSRF con verificación DNS, bloqueo de puntos finales y rangos IPv6 reservados en [`src/services/ai/web-research.js`](src/services/ai/web-research.js), política `redirect: "manual"` en Ollama local, Ollama Cloud y descargas `.txt`, y aislamiento `<UNTRUSTED_DATA>` insensible a mayúsculas contra inyección de prompts.
- Autorización verificada en tiempo de ejecución (*fail-closed* si no puede resolverse el servidor), aislamiento *cross-guild* en moderación y confirmaciones, validación estricta de UUID/Snowflake en `customId`, y permisos `0600` en `data/*.json`.
- Validación estricta con **Zod** y límite máximo estricto de `1` inferencia local simultánea (`OLLAMA_CONCURRENCY=1`).
- **Idiomas:** mensajes al usuario, embeds, botones, modales, DMs e identificadores en inglés; comentarios en el código fuente y documentación técnica en español.
import crypto from 'node:crypto';

// Estados validos de existencia para una ideologia
export const VALID_EXISTENCE_STATUSES = Object.freeze([
  'documented',
  'online_only',
  'fictional',
  'unverified',
]);

// Estados validos de eliminacion logica para preservar el nombre y los IDs durante limpieza pendiente
export const VALID_DELETION_STATUSES = Object.freeze([
  'active',
  'pending_deletion',
]);

// Tipos validos de entrada dentro del registro ideologies.json
export const VALID_IDEOLOGY_ENTRY_TYPES = Object.freeze([
  'compass',
  'ideology',
  'belief',
]);

// Estados validos para propuestas pendientes de moderacion
export const VALID_PENDING_STATUSES = Object.freeze([
  'pending',
  'under_review',
  'approved',
  'rejected',
]);

// Estados validos para tareas persistentes en jobs.json
export const VALID_JOB_STATUSES = Object.freeze([
  'queued',
  'processing',
  'completed',
  'failed',
  'cancelled',
]);

// Limites de tamano para proteger memoria y almacenamiento en instancias con recursos limitados
export const LIMITS = Object.freeze({
  MAX_NAME_LENGTH: 100,
  MAX_CATEGORY_LENGTH: 100,
  MAX_DESCRIPTION_LENGTH: 4000,
  MAX_STATUS_EXPLANATION_LENGTH: 1000,
  MAX_SOURCES_COUNT: 20,
  MAX_URL_LENGTH: 2048,
  MAX_SOURCE_TITLE_LENGTH: 300,
  MAX_REASON_LENGTH: 500,
  MAX_REASONS_COUNT: 20,
  MAX_PREFIX_LENGTH: 5,
  MAX_AUDIT_DETAILS_BYTES: 8192,
  MAX_JOB_PAYLOAD_BYTES: 32768,
  MAX_ERROR_LENGTH: 1000,
  MIN_CONTEXT_LENGTH: 512,
  MAX_CONTEXT_LENGTH: 32768,
});

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SNOWFLAKE_REGEX = /^\d{17,20}$/;
const HEX_COLOR_REGEX = /^#[0-9a-fA-F]{6}$/;

/**
 * Genera un identificador UUID v4 para registros internos.
 * @returns {string}
 */
export function generateUuid() {
  return crypto.randomUUID();
}

/**
 * Comprueba si una cadena es un UUID valido.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidUuid(value) {
  return typeof value === 'string' && UUID_REGEX.test(value);
}

/**
 * Comprueba si un valor es un Snowflake valido de Discord.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidSnowflake(value) {
  return typeof value === 'string' && SNOWFLAKE_REGEX.test(value);
}

/**
 * Comprueba si un valor es un color hexadecimal de 6 digitos (#RRGGBB).
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidHexColor(value) {
  return typeof value === 'string' && HEX_COLOR_REGEX.test(value);
}

/**
 * Comprueba si un valor es una fecha ISO 8601 parseable.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidIsoDate(value) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    return false;
  }
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp);
}

/**
 * Comprueba si un objeto es un objeto plano valido (ni null ni array).
 * @param {unknown} value
 * @returns {boolean}
 */
export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Normaliza un nombre de ideologia para comparaciones y busquedas sin duplicados.
 * @param {string} name
 * @returns {string}
 */
export function normalizeName(name) {
  if (typeof name !== 'string') {
    return '';
  }

  return name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

/**
 * Limpia espacios extremos y verifica un limite de longitud.
 * @param {unknown} value
 * @param {number} maxLength
 * @returns {string}
 */
export function sanitizeText(value, maxLength) {
  if (typeof value !== 'string') {
    return '';
  }

  const trimmed = value.trim();
  return trimmed.length > maxLength ? trimmed.slice(0, maxLength) : trimmed;
}

/**
 * Valida que una URL utilice protocolo HTTP o HTTPS y respete el limite de longitud.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidHttpUrl(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > LIMITS.MAX_URL_LENGTH) {
    return false;
  }

  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Valida una lista de fuentes de investigacion (cadena URL u objeto con url/title).
 * @param {unknown} sources
 * @param {string} fieldName
 * @returns {string[]} Lista de errores encontrados.
 */
function validateSources(sources, fieldName) {
  const errors = [];

  if (!Array.isArray(sources)) {
    return [`${fieldName} must be an array.`];
  }

  if (sources.length > LIMITS.MAX_SOURCES_COUNT) {
    errors.push(`${fieldName} exceeds maximum count of ${LIMITS.MAX_SOURCES_COUNT}.`);
  }

  sources.forEach((source, index) => {
    if (typeof source === 'string') {
      if (!isValidHttpUrl(source)) {
        errors.push(`${fieldName}[${index}] must be a valid http/https URL.`);
      }
      return;
    }

    if (isPlainObject(source)) {
      if (!isValidHttpUrl(source.url)) {
        errors.push(`${fieldName}[${index}].url must be a valid http/https URL.`);
      }
      if (
        source.title !== undefined &&
        (typeof source.title !== 'string' || source.title.length > LIMITS.MAX_SOURCE_TITLE_LENGTH)
      ) {
        errors.push(
          `${fieldName}[${index}].title must be a string up to ${LIMITS.MAX_SOURCE_TITLE_LENGTH} characters.`
        );
      }
      return;
    }

    errors.push(`${fieldName}[${index}] must be a URL string or an object with a url property.`);
  });

  return errors;
}

/**
 * Valida la estructura completa de una ideologia aprobada en ideologies.json.
 * @param {unknown} entry
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateIdeologyEntry(entry) {
  const errors = [];

  if (!isPlainObject(entry)) {
    return { valid: false, errors: ['Ideology entry must be a plain object.'] };
  }

  if (!isValidUuid(entry.id)) {
    errors.push('id must be a valid UUID.');
  }
  if (typeof entry.name !== 'string' || entry.name.trim().length === 0 || entry.name.length > LIMITS.MAX_NAME_LENGTH) {
    errors.push(`name must be a non-empty string up to ${LIMITS.MAX_NAME_LENGTH} characters.`);
  }
  if (typeof entry.normalizedName !== 'string' || entry.normalizedName.trim().length === 0) {
    errors.push('normalizedName must be a non-empty string.');
  }
  if (typeof entry.description !== 'string' || entry.description.trim().length === 0 || entry.description.length > LIMITS.MAX_DESCRIPTION_LENGTH) {
    errors.push(`description must be a non-empty string up to ${LIMITS.MAX_DESCRIPTION_LENGTH} characters.`);
  }
  if (!VALID_EXISTENCE_STATUSES.includes(entry.existenceStatus)) {
    errors.push(`existenceStatus must be one of: ${VALID_EXISTENCE_STATUSES.join(', ')}.`);
  }
  if (
    typeof entry.statusExplanation !== 'string' ||
    entry.statusExplanation.length > LIMITS.MAX_STATUS_EXPLANATION_LENGTH
  ) {
    errors.push(`statusExplanation must be a string up to ${LIMITS.MAX_STATUS_EXPLANATION_LENGTH} characters.`);
  }

  errors.push(...validateSources(entry.sources, 'sources'));

  if (!isValidHexColor(entry.roleColor)) {
    errors.push('roleColor must be a valid 6-digit hex color (e.g. #4A90E2).');
  }
  if (entry.roleId !== null && !isValidSnowflake(entry.roleId)) {
    errors.push('roleId must be a valid Discord snowflake or null.');
  }
  if (entry.reactionMessageId !== null && !isValidSnowflake(entry.reactionMessageId)) {
    errors.push('reactionMessageId must be a valid Discord snowflake or null.');
  }
  if (entry.reactionChannelId !== null && !isValidSnowflake(entry.reactionChannelId)) {
    errors.push('reactionChannelId must be a valid Discord snowflake or null.');
  }
  if (typeof entry.createdBy !== 'string' || (!isValidSnowflake(entry.createdBy) && entry.createdBy !== 'system')) {
    errors.push('createdBy must be a valid Discord snowflake or "system".');
  }
  if (!isValidIsoDate(entry.createdAt)) {
    errors.push('createdAt must be a valid ISO date string.');
  }
  if (!isValidIsoDate(entry.updatedAt)) {
    errors.push('updatedAt must be a valid ISO date string.');
  }
  if (typeof entry.createdByAdmin !== 'boolean') {
    errors.push('createdByAdmin must be a boolean.');
  }
  if (
    entry.category !== undefined &&
    entry.category !== null &&
    (typeof entry.category !== 'string' ||
      entry.category.trim().length === 0 ||
      entry.category.length > LIMITS.MAX_CATEGORY_LENGTH)
  ) {
    errors.push(`category must be a non-empty string up to ${LIMITS.MAX_CATEGORY_LENGTH} characters or null.`);
  }
  if (
    entry.entryType !== undefined &&
    entry.entryType !== null &&
    !VALID_IDEOLOGY_ENTRY_TYPES.includes(entry.entryType)
  ) {
    errors.push(`entryType must be one of: ${VALID_IDEOLOGY_ENTRY_TYPES.join(', ')}.`);
  }
  if (
    entry.deletionStatus !== undefined &&
    entry.deletionStatus !== null &&
    !VALID_DELETION_STATUSES.includes(entry.deletionStatus)
  ) {
    errors.push(`deletionStatus must be one of: ${VALID_DELETION_STATUSES.join(', ')}.`);
  }
  if (
    entry.pendingDeleteJobId !== undefined &&
    entry.pendingDeleteJobId !== null &&
    !isValidUuid(entry.pendingDeleteJobId)
  ) {
    errors.push('pendingDeleteJobId must be a valid UUID or null.');
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Valida una propuesta pendiente de moderacion en pending.json.
 * @param {unknown} entry
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validatePendingEntry(entry) {
  const errors = [];

  if (!isPlainObject(entry)) {
    return { valid: false, errors: ['Pending entry must be a plain object.'] };
  }

  if (!isValidUuid(entry.id)) {
    errors.push('id must be a valid UUID.');
  }
  if (entry.guildId !== null && !isValidSnowflake(entry.guildId)) {
    errors.push('guildId must be a valid Discord snowflake or null.');
  }

  if (!isPlainObject(entry.ideology)) {
    errors.push('ideology must be a plain object.');
  } else {
    const { ideology } = entry;
    if (
      typeof ideology.name !== 'string' ||
      ideology.name.trim().length === 0 ||
      ideology.name.length > LIMITS.MAX_NAME_LENGTH
    ) {
      errors.push(`ideology.name must be a non-empty string up to ${LIMITS.MAX_NAME_LENGTH} characters.`);
    }
    if (typeof ideology.normalizedName !== 'string' || ideology.normalizedName.trim().length === 0) {
      errors.push('ideology.normalizedName must be a non-empty string.');
    }
    if (typeof ideology.description !== 'string' || ideology.description.length > LIMITS.MAX_DESCRIPTION_LENGTH) {
      errors.push(`ideology.description must be a string up to ${LIMITS.MAX_DESCRIPTION_LENGTH} characters.`);
    }
    if (
      ideology.existenceStatus !== undefined &&
      ideology.existenceStatus !== null &&
      !VALID_EXISTENCE_STATUSES.includes(ideology.existenceStatus)
    ) {
      errors.push(`ideology.existenceStatus must be one of: ${VALID_EXISTENCE_STATUSES.join(', ')}.`);
    }
    if (
      ideology.statusExplanation !== undefined &&
      ideology.statusExplanation !== null &&
      (typeof ideology.statusExplanation !== 'string' ||
        ideology.statusExplanation.length > LIMITS.MAX_STATUS_EXPLANATION_LENGTH)
    ) {
      errors.push(
        `ideology.statusExplanation must be a string up to ${LIMITS.MAX_STATUS_EXPLANATION_LENGTH} characters.`
      );
    }
    if (ideology.roleColor !== undefined && ideology.roleColor !== null && !isValidHexColor(ideology.roleColor)) {
      errors.push('ideology.roleColor must be a valid 6-digit hex color or null.');
    }
    if (
      ideology.category !== undefined &&
      ideology.category !== null &&
      (typeof ideology.category !== 'string' ||
        ideology.category.trim().length === 0 ||
        ideology.category.length > LIMITS.MAX_CATEGORY_LENGTH)
    ) {
      errors.push(
        `ideology.category must be a non-empty string up to ${LIMITS.MAX_CATEGORY_LENGTH} characters or null.`
      );
    }
    if (
      ideology.entryType !== undefined &&
      ideology.entryType !== null &&
      !VALID_IDEOLOGY_ENTRY_TYPES.includes(ideology.entryType)
    ) {
      errors.push(`ideology.entryType must be one of: ${VALID_IDEOLOGY_ENTRY_TYPES.join(', ')}.`);
    }
  }

  if (!isValidSnowflake(entry.authorId)) {
    errors.push('authorId must be a valid Discord snowflake.');
  }
  if (entry.analysisResult !== null && !isPlainObject(entry.analysisResult)) {
    errors.push('analysisResult must be a plain object or null.');
  }
  if (!Array.isArray(entry.reviewReasons)) {
    errors.push('reviewReasons must be an array.');
  } else {
    if (entry.reviewReasons.length > LIMITS.MAX_REASONS_COUNT) {
      errors.push(`reviewReasons exceeds maximum count of ${LIMITS.MAX_REASONS_COUNT}.`);
    }
    entry.reviewReasons.forEach((reason, index) => {
      if (typeof reason !== 'string' || reason.length > LIMITS.MAX_REASON_LENGTH) {
        errors.push(`reviewReasons[${index}] must be a string up to ${LIMITS.MAX_REASON_LENGTH} characters.`);
      }
    });
  }

  errors.push(...validateSources(entry.sources, 'sources'));

  if (entry.moderationMessageId !== null && !isValidSnowflake(entry.moderationMessageId)) {
    errors.push('moderationMessageId must be a valid Discord snowflake or null.');
  }
  if (entry.moderationChannelId !== null && !isValidSnowflake(entry.moderationChannelId)) {
    errors.push('moderationChannelId must be a valid Discord snowflake or null.');
  }
  if (!VALID_PENDING_STATUSES.includes(entry.status)) {
    errors.push(`status must be one of: ${VALID_PENDING_STATUSES.join(', ')}.`);
  }
  if (!isValidIsoDate(entry.createdAt)) {
    errors.push('createdAt must be a valid ISO date string.');
  }
  if (!isValidIsoDate(entry.updatedAt)) {
    errors.push('updatedAt must be a valid ISO date string.');
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Valida la configuracion de un servidor en guild-config.json.
 * @param {unknown} entry
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateGuildConfigEntry(entry) {
  const errors = [];

  if (!isPlainObject(entry)) {
    return { valid: false, errors: ['Guild config entry must be a plain object.'] };
  }

  if (!isValidSnowflake(entry.guildId)) {
    errors.push('guildId must be a valid Discord snowflake.');
  }
  if (entry.moderationChannelId !== null && !isValidSnowflake(entry.moderationChannelId)) {
    errors.push('moderationChannelId must be a valid Discord snowflake or null.');
  }
  if (entry.reactionChannelId !== null && !isValidSnowflake(entry.reactionChannelId)) {
    errors.push('reactionChannelId must be a valid Discord snowflake or null.');
  }
  if (!Array.isArray(entry.adminRoleIds)) {
    errors.push('adminRoleIds must be an array.');
  } else {
    entry.adminRoleIds.forEach((roleId, index) => {
      if (!isValidSnowflake(roleId)) {
        errors.push(`adminRoleIds[${index}] must be a valid Discord snowflake.`);
      }
    });
  }
  if (entry.prefix !== undefined && entry.prefix !== null) {
    if (
      typeof entry.prefix !== 'string' ||
      entry.prefix.trim().length === 0 ||
      entry.prefix.length > LIMITS.MAX_PREFIX_LENGTH ||
      /\s/.test(entry.prefix)
    ) {
      errors.push(`prefix must be a non-empty string without spaces up to ${LIMITS.MAX_PREFIX_LENGTH} characters.`);
    }
  }
  if (!isValidIsoDate(entry.updatedAt)) {
    errors.push('updatedAt must be a valid ISO date string.');
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Valida una entrada del registro de auditoria en audit-log.json.
 * @param {unknown} entry
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateAuditLogEntry(entry) {
  const errors = [];

  if (!isPlainObject(entry)) {
    return { valid: false, errors: ['Audit log entry must be a plain object.'] };
  }

  if (!isValidUuid(entry.id)) {
    errors.push('id must be a valid UUID.');
  }
  if (entry.guildId !== null && !isValidSnowflake(entry.guildId)) {
    errors.push('guildId must be a valid Discord snowflake or null.');
  }
  if (typeof entry.actorId !== 'string' || (!isValidSnowflake(entry.actorId) && entry.actorId !== 'system')) {
    errors.push('actorId must be a valid Discord snowflake or "system".');
  }
  if (typeof entry.action !== 'string' || entry.action.trim().length === 0 || entry.action.length > 100) {
    errors.push('action must be a non-empty string up to 100 characters.');
  }
  if (typeof entry.targetType !== 'string' || entry.targetType.trim().length === 0 || entry.targetType.length > 50) {
    errors.push('targetType must be a non-empty string up to 50 characters.');
  }
  if (entry.targetId !== null && typeof entry.targetId !== 'string') {
    errors.push('targetId must be a string or null.');
  }
  if (!isPlainObject(entry.details)) {
    errors.push('details must be a plain object.');
  } else {
    const detailsBytes = Buffer.byteLength(JSON.stringify(entry.details), 'utf8');
    if (detailsBytes > LIMITS.MAX_AUDIT_DETAILS_BYTES) {
      errors.push(`details exceeds maximum size of ${LIMITS.MAX_AUDIT_DETAILS_BYTES} bytes.`);
    }
  }
  if (!isValidIsoDate(entry.createdAt)) {
    errors.push('createdAt must be a valid ISO date string.');
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Valida una tarea persistente en jobs.json.
 * @param {unknown} entry
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validateJobEntry(entry) {
  const errors = [];

  if (!isPlainObject(entry)) {
    return { valid: false, errors: ['Job entry must be a plain object.'] };
  }

  if (!isValidUuid(entry.id)) {
    errors.push('id must be a valid UUID.');
  }
  if (typeof entry.type !== 'string' || entry.type.trim().length === 0 || entry.type.length > 80) {
    errors.push('type must be a non-empty string up to 80 characters.');
  }
  if (!VALID_JOB_STATUSES.includes(entry.status)) {
    errors.push(`status must be one of: ${VALID_JOB_STATUSES.join(', ')}.`);
  }
  if (!isPlainObject(entry.payload)) {
    errors.push('payload must be a plain object.');
  } else {
    const payloadBytes = Buffer.byteLength(JSON.stringify(entry.payload), 'utf8');
    if (payloadBytes > LIMITS.MAX_JOB_PAYLOAD_BYTES) {
      errors.push(`payload exceeds maximum size of ${LIMITS.MAX_JOB_PAYLOAD_BYTES} bytes.`);
    }
  }
  if (!Number.isInteger(entry.attempts) || entry.attempts < 0) {
    errors.push('attempts must be a non-negative integer.');
  }
  if (!Number.isInteger(entry.maxAttempts) || entry.maxAttempts < 1) {
    errors.push('maxAttempts must be a positive integer.');
  }
  if (entry.lastError !== null && (typeof entry.lastError !== 'string' || entry.lastError.length > LIMITS.MAX_ERROR_LENGTH)) {
    errors.push(`lastError must be a string up to ${LIMITS.MAX_ERROR_LENGTH} characters or null.`);
  }
  if (!isValidIsoDate(entry.createdAt)) {
    errors.push('createdAt must be a valid ISO date string.');
  }
  if (!isValidIsoDate(entry.updatedAt)) {
    errors.push('updatedAt must be a valid ISO date string.');
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Valida las variables de entorno requeridas sin incluir valores confidenciales en los errores.
 * @param {object} [options]
 * @param {boolean} [options.requireDiscord] Si debe exigirse DISCORD_TOKEN.
 * @param {boolean} [options.requireClientId] Si debe exigirse DISCORD_CLIENT_ID.
 * @param {boolean} [options.requireGuildId] Si debe exigirse DISCORD_GUILD_ID.
 * @param {NodeJS.ProcessEnv} [options.env] Objeto de entorno (permite inyeccion en pruebas).
 * @returns {{ valid: boolean, errors: string[], config: object }}
 */
export function validateEnvironment({
  requireDiscord = true,
  requireClientId = false,
  requireGuildId = false,
  env = process.env,
} = {}) {
  const errors = [];

  const discordToken = typeof env.DISCORD_TOKEN === 'string' ? env.DISCORD_TOKEN.trim() : '';
  const discordClientId = typeof env.DISCORD_CLIENT_ID === 'string' ? env.DISCORD_CLIENT_ID.trim() : '';
  const discordGuildId = typeof env.DISCORD_GUILD_ID === 'string' ? env.DISCORD_GUILD_ID.trim() : '';

  const ollamaLocalUrl = (env.OLLAMA_LOCAL_URL || 'http://127.0.0.1:11434/api').trim();
  const ollamaCloudBaseUrl = (env.OLLAMA_CLOUD_BASE_URL || 'https://ollama.com/api').trim();
  const ollamaModel = (env.OLLAMA_MODEL || 'qwen3.5:4b').trim();
  const rawContextLength = (env.OLLAMA_CONTEXT_LENGTH || '4096').trim();
  const prefix = (env.PREFIX || '!').trim();

  if (requireDiscord && discordToken.length === 0) {
    errors.push('Missing required environment variable: DISCORD_TOKEN.');
  }

  if (requireClientId && discordClientId.length === 0) {
    errors.push('Missing required environment variable: DISCORD_CLIENT_ID.');
  } else if (discordClientId.length > 0 && !isValidSnowflake(discordClientId)) {
    errors.push('Invalid format for environment variable: DISCORD_CLIENT_ID (expected a Discord snowflake).');
  }

  if (requireGuildId && discordGuildId.length === 0) {
    errors.push('Missing required environment variable: DISCORD_GUILD_ID.');
  } else if (discordGuildId.length > 0 && !isValidSnowflake(discordGuildId)) {
    errors.push('Invalid format for environment variable: DISCORD_GUILD_ID (expected a Discord snowflake).');
  }

  if (!isValidHttpUrl(ollamaLocalUrl)) {
    errors.push('Invalid format for environment variable: OLLAMA_LOCAL_URL (expected a valid http/https URL).');
  }

  if (!isValidHttpUrl(ollamaCloudBaseUrl)) {
    errors.push('Invalid format for environment variable: OLLAMA_CLOUD_BASE_URL (expected a valid http/https URL).');
  }

  if (ollamaModel.length === 0) {
    errors.push('Invalid format for environment variable: OLLAMA_MODEL (must not be empty).');
  }

  const contextLength = Number.parseInt(rawContextLength, 10);
  if (
    !Number.isInteger(contextLength) ||
    contextLength < LIMITS.MIN_CONTEXT_LENGTH ||
    contextLength > LIMITS.MAX_CONTEXT_LENGTH
  ) {
    errors.push(
      `Invalid format for environment variable: OLLAMA_CONTEXT_LENGTH (expected an integer between ${LIMITS.MIN_CONTEXT_LENGTH} and ${LIMITS.MAX_CONTEXT_LENGTH}).`
    );
  }

  if (prefix.length === 0 || prefix.length > LIMITS.MAX_PREFIX_LENGTH || /\s/.test(prefix)) {
    errors.push(
      `Invalid format for environment variable: PREFIX (expected 1-${LIMITS.MAX_PREFIX_LENGTH} non-whitespace characters).`
    );
  }

  // OLLAMA_API_KEY es opcional: la inferencia local no debe depender de ella.
  const hasOllamaApiKey = typeof env.OLLAMA_API_KEY === 'string' && env.OLLAMA_API_KEY.trim().length > 0;

  // Parametros configurables para optimizar recursos en Oracle Cloud Always Free
  const parseBoundedInt = (rawValue, fallback, min, max, varName) => {
    if (rawValue === undefined || rawValue === null || String(rawValue).trim() === '') {
      return fallback;
    }
    const parsed = Number.parseInt(String(rawValue).trim(), 10);
    if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
      errors.push(`Invalid format for environment variable: ${varName} (expected an integer between ${min} and ${max}).`);
      return fallback;
    }
    return parsed;
  };

  // El proyecto exige como maximo 1 inferencia local simultanea en Ollama
  const ollamaConcurrency = parseBoundedInt(env.OLLAMA_CONCURRENCY, 1, 1, 1, 'OLLAMA_CONCURRENCY');
  const ollamaTimeoutMs = parseBoundedInt(env.OLLAMA_TIMEOUT_MS, 120000, 5000, 600000, 'OLLAMA_TIMEOUT_MS');
  const ollamaMaxOutputTokens = parseBoundedInt(
    env.OLLAMA_MAX_OUTPUT_TOKENS,
    1200,
    128,
    8192,
    'OLLAMA_MAX_OUTPUT_TOKENS'
  );
  const ollamaMaxRetries = parseBoundedInt(env.OLLAMA_MAX_RETRIES, 2, 0, 5, 'OLLAMA_MAX_RETRIES');
  const ollamaKeepAlive = (env.OLLAMA_KEEP_ALIVE || '5m').trim();
  if (!/^(?:-1|0|\d+(?:ns|us|µs|ms|s|m|h))$/.test(ollamaKeepAlive)) {
    errors.push('Invalid format for environment variable: OLLAMA_KEEP_ALIVE (expected e.g. 5m, 30s, 0, or -1).');
  }

  const webSearchMaxQueries = parseBoundedInt(env.WEB_SEARCH_MAX_QUERIES, 3, 1, 5, 'WEB_SEARCH_MAX_QUERIES');
  const webSearchResultsPerQuery = parseBoundedInt(
    env.WEB_SEARCH_RESULTS_PER_QUERY,
    4,
    1,
    10,
    'WEB_SEARCH_RESULTS_PER_QUERY'
  );
  const webFetchMaxPages = parseBoundedInt(env.WEB_FETCH_MAX_PAGES, 3, 0, 6, 'WEB_FETCH_MAX_PAGES');
  const webResearchTimeoutMs = parseBoundedInt(
    env.WEB_RESEARCH_TIMEOUT_MS,
    25000,
    3000,
    120000,
    'WEB_RESEARCH_TIMEOUT_MS'
  );

  return {
    valid: errors.length === 0,
    errors,
    config: {
      discordToken,
      discordClientId,
      discordGuildId,
      ollamaLocalUrl,
      ollamaCloudBaseUrl,
      ollamaModel,
      ollamaContextLength: contextLength,
      ollamaConcurrency,
      ollamaTimeoutMs,
      ollamaMaxOutputTokens,
      ollamaKeepAlive,
      ollamaMaxRetries,
      webSearchMaxQueries,
      webSearchResultsPerQuery,
      webFetchMaxPages,
      webResearchTimeoutMs,
      hasOllamaApiKey,
      prefix,
    },
  };
}

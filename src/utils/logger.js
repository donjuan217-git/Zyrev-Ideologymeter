// Niveles de registro ordenados por severidad
const LOG_LEVELS = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

// Patrones de claves de objeto sensibles cuyos valores siempre deben ocultarse
const SENSITIVE_KEY_PATTERN = /(token|api[-_]?key|secret|password|authorization|cookie)/i;

// Patrones regex para detectar posibles credenciales incrustadas en texto libre
const SECRET_TEXT_PATTERNS = [
  /Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi,
  // Formato tipico de tokens de bot de Discord (tres segmentos separados por puntos)
  /\b[MNO][A-Za-z\d_-]{23,28}\.[A-Za-z\d_-]{6}\.[A-Za-z\d_-]{27,45}\b/g,
  /((?:api[_-]?key|token|secret|password|authorization)\s*[=:]\s*)(["']?)[^\s"',;]+(\2)/gi,
];

const MAX_STRING_LENGTH = 2000;
const MAX_STACK_LENGTH = 2500;

/**
 * Obtiene los valores actuales de variables de entorno sensibles para censurarlos si aparecen en texto.
 * @returns {string[]}
 */
function getActiveEnvSecrets() {
  const secretEnvNames = ['DISCORD_TOKEN', 'OLLAMA_API_KEY'];
  const values = [];

  for (const name of secretEnvNames) {
    const value = process.env[name];
    if (typeof value === 'string' && value.trim().length >= 6) {
      values.push(value.trim());
    }
  }

  return values;
}

/**
 * Censura credenciales, tokens y claves API en una cadena de texto.
 * @param {string} input
 * @returns {string}
 */
export function redactSecrets(input) {
  if (typeof input !== 'string') {
    return String(input);
  }

  let output = input;

  // Primero reemplaza coincidencias exactas con secretos activos en entorno
  for (const secret of getActiveEnvSecrets()) {
    if (output.includes(secret)) {
      output = output.split(secret).join('[REDACTED]');
    }
  }

  // Luego aplica patrones genericos para tokens y parametros sensibles
  output = output.replace(SECRET_TEXT_PATTERNS[0], 'Bearer [REDACTED]');
  output = output.replace(SECRET_TEXT_PATTERNS[1], '[REDACTED_DISCORD_TOKEN]');
  output = output.replace(SECRET_TEXT_PATTERNS[2], '$1$2[REDACTED]$3');

  if (output.length > MAX_STRING_LENGTH) {
    output = `${output.slice(0, MAX_STRING_LENGTH)}...[truncated]`;
  }

  return output;
}

/**
 * Sanitiza de forma recursiva objetos y errores antes de serializarlos en el registro.
 * Evita ciclos infinitos y oculta propiedades sensibles.
 * @param {unknown} value
 * @param {WeakSet<object>} [seen]
 * @returns {unknown}
 */
function sanitizeValue(value, seen = new WeakSet()) {
  if (value === null || value === undefined) {
    return value;
  }

  if (typeof value === 'string') {
    return redactSecrets(value);
  }

  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }

  if (typeof value === 'bigint') {
    return value.toString();
  }

  if (value instanceof Error) {
    return formatError(value);
  }

  if (typeof value !== 'object') {
    return redactSecrets(String(value));
  }

  if (seen.has(value)) {
    return '[Circular]';
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => sanitizeValue(item, seen));
  }

  const sanitized = {};
  for (const [key, entryValue] of Object.entries(value)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      sanitized[key] = '[REDACTED]';
    } else {
      sanitized[key] = sanitizeValue(entryValue, seen);
    }
  }

  return sanitized;
}

/**
 * Convierte un objeto Error en un resumen seguro sin exponer credenciales.
 * @param {unknown} error
 * @returns {{ name: string, message: string, code?: string | number, stack?: string }}
 */
export function formatError(error) {
  if (!(error instanceof Error)) {
    return {
      name: 'NonError',
      message: redactSecrets(typeof error === 'string' ? error : String(error)),
    };
  }

  const formatted = {
    name: error.name || 'Error',
    message: redactSecrets(error.message || 'Unknown error'),
  };

  if (error.code !== undefined && error.code !== null) {
    formatted.code = error.code;
  }

  if (typeof error.stack === 'string' && error.stack.length > 0) {
    const cleanStack = redactSecrets(error.stack);
    formatted.stack =
      cleanStack.length > MAX_STACK_LENGTH
        ? `${cleanStack.slice(0, MAX_STACK_LENGTH)}...[truncated]`
        : cleanStack;
  }

  return formatted;
}

/**
 * Determina si el nivel solicitado debe emitirse segun LOG_LEVEL.
 * @param {'debug' | 'info' | 'warn' | 'error'} level
 * @returns {boolean}
 */
function shouldLog(level) {
  const configuredName = (process.env.LOG_LEVEL || 'info').trim().toLowerCase();
  const configuredLevel = LOG_LEVELS[configuredName] ?? LOG_LEVELS.info;
  return (LOG_LEVELS[level] ?? LOG_LEVELS.info) >= configuredLevel;
}

/**
 * Emite una linea de registro estructurada por stdout/stderr.
 * @param {'debug' | 'info' | 'warn' | 'error'} level
 * @param {string} message
 * @param {Record<string, unknown>} [meta]
 */
function writeLog(level, message, meta) {
  if (!shouldLog(level)) {
    return;
  }

  const timestamp = new Date().toISOString();
  const safeMessage = redactSecrets(message);
  let suffix = '';

  if (meta !== undefined) {
    try {
      const sanitizedMeta = sanitizeValue(meta);
      suffix = ` ${JSON.stringify(sanitizedMeta)}`;
    } catch {
      suffix = ' {"meta":"[unserializable]"}';
    }
  }

  const line = `[${timestamp}] [${level.toUpperCase()}] ${safeMessage}${suffix}`;

  if (level === 'error') {
    console.error(line);
  } else if (level === 'warn') {
    console.warn(line);
  } else {
    console.log(line);
  }
}

/**
 * Logger principal del bot con censura automatica de secretos.
 */
export const logger = {
  debug(message, meta) {
    writeLog('debug', message, meta);
  },
  info(message, meta) {
    writeLog('info', message, meta);
  },
  warn(message, meta) {
    writeLog('warn', message, meta);
  },
  error(message, meta) {
    writeLog('error', message, meta);
  },
};

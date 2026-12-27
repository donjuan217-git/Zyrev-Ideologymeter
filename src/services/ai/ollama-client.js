import { TaskQueue } from '../../handlers/interaction-handler.js';
import { logger } from '../../utils/logger.js';
import { isValidHttpUrl } from '../../utils/validators.js';

// Limite de bytes leidos desde la respuesta HTTP de Ollama para proteger la RAM
const DEFAULT_MAX_RESPONSE_BYTES = 512 * 1024; // 512 KB
// Limite de caracteres aceptado en message.content antes de considerar la respuesta excesiva
const DEFAULT_MAX_CONTENT_CHARS = 32000;
const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const TRANSIENT_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
]);
const UNAVAILABLE_NETWORK_CODES = new Set([
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
]);

/**
 * Error tipado para distinguir fallos de conexion, modelo ausente, timeout o respuesta invalida.
 */
export class OllamaError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{ retryable?: boolean, status?: number, cause?: unknown }} [options]
   */
  constructor(code, message, options = {}) {
    super(message);
    this.name = 'OllamaError';
    this.code = code;
    this.retryable = Boolean(options.retryable);
    if (options.status !== undefined) {
      this.status = options.status;
    }
    if (options.cause !== undefined) {
      this.cause = options.cause;
    }
  }
}

/**
 * Normaliza la URL base de Ollama local eliminando barras finales redundantes.
 * @param {string} baseUrl
 * @returns {string}
 */
function normalizeBaseUrl(baseUrl) {
  const trimmed = typeof baseUrl === 'string' ? baseUrl.trim() : '';
  if (!isValidHttpUrl(trimmed)) {
    throw new OllamaError(
      'INVALID_CONFIG',
      'Invalid OLLAMA_LOCAL_URL. Expected a valid http or https URL.'
    );
  }
  return trimmed.replace(/\/+$/, '');
}

/**
 * Lee el cuerpo HTTP en fragmentos respetando un maximo de bytes para evitar picos de memoria.
 * @param {Response} response
 * @param {number} maxBytes
 * @returns {Promise<string>}
 */
async function readBoundedResponseText(response, maxBytes) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new OllamaError(
        'RESPONSE_TOO_LARGE',
        `Ollama response exceeded maximum allowed size of ${maxBytes} bytes.`
      );
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new OllamaError(
          'RESPONSE_TOO_LARGE',
          `Ollama response exceeded maximum allowed size of ${maxBytes} bytes.`
        );
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks, totalBytes).toString('utf8');
}

/**
 * Pausa cancelable para backoff entre reintentos.
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Cliente HTTP para inferencia exclusivamente local mediante la API oficial de Ollama.
 * Nunca envia OLLAMA_API_KEY ni encabezados Authorization a la instancia local.
 */
export class OllamaClient {
  /**
   * @param {object} [options]
   * @param {string} [options.baseUrl] URL local de Ollama (por defecto process.env.OLLAMA_LOCAL_URL o http://127.0.0.1:11434/api).
   * @param {string} [options.model] Nombre del modelo instalado localmente (por defecto qwen3.5:4b).
   * @param {number} [options.contextLength] Tamano de contexto en tokens (por defecto 4096).
   * @param {number} [options.maxOutputTokens] Limite de tokens de salida (por defecto 1200).
   * @param {number} [options.timeoutMs] Timeout por solicitud en ms (por defecto 120000).
   * @param {string} [options.keepAlive] Tiempo que Ollama mantiene el modelo en memoria (por defecto '5m').
   * @param {number} [options.maxRetries] Reintentos maximos ante fallos transitorios (por defecto 2).
   * @param {number} [options.retryDelayMs] Retardo base entre reintentos en ms (por defecto 750).
   * @param {number} [options.concurrency] Concurrencia maxima si se crea cola interna (por defecto 1).
   * @param {number} [options.maxResponseBytes] Maximo de bytes permitidos por respuesta HTTP.
   * @param {number} [options.maxContentChars] Maximo de caracteres permitidos en la respuesta generada.
   * @param {TaskQueue} [options.queue] Cola dedicada opcional para inferencia (debe ser distinta de context.aiQueue para evitar interbloqueos).
   * @param {typeof fetch} [options.fetchImpl] Implementacion fetch inyectable para pruebas.
   */
  constructor({
    baseUrl = process.env.OLLAMA_LOCAL_URL || 'http://127.0.0.1:11434/api',
    model = process.env.OLLAMA_MODEL || 'qwen3.5:4b',
    contextLength = Number.parseInt(process.env.OLLAMA_CONTEXT_LENGTH || '4096', 10),
    maxOutputTokens = Number.parseInt(process.env.OLLAMA_MAX_OUTPUT_TOKENS || '1200', 10),
    timeoutMs = Number.parseInt(process.env.OLLAMA_TIMEOUT_MS || '120000', 10),
    keepAlive = process.env.OLLAMA_KEEP_ALIVE || '5m',
    maxRetries = Number.parseInt(process.env.OLLAMA_MAX_RETRIES || '2', 10),
    retryDelayMs = 750,
    concurrency = Number.parseInt(process.env.OLLAMA_CONCURRENCY || '1', 10),
    maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
    maxContentChars = DEFAULT_MAX_CONTENT_CHARS,
    queue = null,
    fetchImpl = globalThis.fetch,
  } = {}) {
    this.baseUrl = normalizeBaseUrl(baseUrl);
    this.model = String(model || '').trim();
    if (!this.model) {
      throw new OllamaError('INVALID_CONFIG', 'OLLAMA_MODEL must not be empty.');
    }

    this.contextLength = Number.isInteger(contextLength) && contextLength >= 512 ? contextLength : 4096;
    this.maxOutputTokens = Number.isInteger(maxOutputTokens) && maxOutputTokens >= 128 ? maxOutputTokens : 1200;
    this.timeoutMs = Number.isInteger(timeoutMs) && timeoutMs >= 1000 ? timeoutMs : 120000;
    this.keepAlive = String(keepAlive || '5m').trim();
    this.maxRetries = Number.isInteger(maxRetries) && maxRetries >= 0 ? Math.min(maxRetries, 5) : 2;
    this.retryDelayMs = Math.max(0, retryDelayMs);
    this.maxResponseBytes = Math.max(1024, maxResponseBytes);
    this.maxContentChars = Math.max(256, maxContentChars);

    if (queue) {
      if (queue.concurrency > 1) {
        throw new OllamaError(
          'INVALID_CONFIG',
          `OllamaClient queue concurrency must not exceed 1 (received ${queue.concurrency}).`
        );
      }
      this.queue = queue;
    } else {
      if (concurrency !== 1) {
        logger.warn('Clamping invalid Ollama concurrency setting to safe maximum of 1.', {
          requestedConcurrency: Number.isNaN(concurrency) ? 'NaN' : concurrency,
        });
      }
      this.queue = new TaskQueue({ concurrency: 1, maxQueueSize: 50 });
    }

    this.fetchImpl = fetchImpl;

    if (typeof this.fetchImpl !== 'function') {
      throw new OllamaError('INVALID_CONFIG', 'A valid fetch implementation is required.');
    }
  }

  /**
   * Traduce errores HTTP de Ollama a OllamaError diferenciando modelo inexistente vs fallo temporal.
   * @param {number} status
   * @param {string} bodyText
   * @returns {OllamaError}
   */
  classifyHttpError(status, bodyText) {
    let errorMessage = '';
    try {
      const parsed = JSON.parse(bodyText);
      if (typeof parsed?.error === 'string') {
        errorMessage = parsed.error;
      }
    } catch {
      errorMessage = bodyText.slice(0, 300);
    }

    const lower = errorMessage.toLowerCase();
    const isModelMissing =
      (lower.includes('model') && (status === 404 || lower.includes('not found'))) ||
      lower.includes('try pulling');

    if (isModelMissing) {
      return new OllamaError(
        'MODEL_NOT_FOUND',
        `Local Ollama model "${this.model}" is not installed. Automatic model downloads are disabled.`,
        { status, retryable: false }
      );
    }

    return new OllamaError(
      'HTTP_ERROR',
      `Ollama local endpoint returned HTTP ${status}${errorMessage ? `: ${errorMessage.slice(0, 200)}` : ''}.`,
      { status, retryable: RETRYABLE_HTTP_STATUSES.has(status) }
    );
  }

  /**
   * Traduce errores de red o timeout de fetch a OllamaError.
   * @param {unknown} error
   * @param {boolean} timedOut
   * @returns {OllamaError}
   */
  classifyNetworkError(error, timedOut) {
    if (error instanceof OllamaError) {
      return error;
    }

    if (timedOut || error?.name === 'AbortError' || error?.name === 'TimeoutError') {
      return new OllamaError(
        'TIMEOUT',
        `Ollama local request timed out after ${this.timeoutMs} ms.`,
        { retryable: true, cause: error }
      );
    }

    const causeCode = error?.cause?.code || error?.code;
    if (UNAVAILABLE_NETWORK_CODES.has(causeCode)) {
      return new OllamaError(
        'SERVER_UNAVAILABLE',
        `Local Ollama server is unreachable at ${this.baseUrl} (${causeCode}).`,
        { retryable: false, cause: error }
      );
    }

    if (TRANSIENT_NETWORK_CODES.has(causeCode)) {
      return new OllamaError(
        'CONNECTION_RESET',
        `Transient connection error with local Ollama server (${causeCode}).`,
        { retryable: true, cause: error }
      );
    }

    return new OllamaError(
      'SERVER_UNAVAILABLE',
      `Unable to reach local Ollama server: ${error?.message || 'network failure'}.`,
      { retryable: false, cause: error }
    );
  }

  /**
   * Ejecuta una solicitud HTTP hacia Ollama local con timeout y sin encabezados de autenticacion.
   * @param {string} pathSuffix
   * @param {object} fetchOptions
   * @returns {Promise<object>}
   */
  async requestLocalJson(pathSuffix, fetchOptions) {
    const url = `${this.baseUrl}${pathSuffix}`;
    const controller = new AbortController();
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);

    try {
      // Intencionalmente no se envia Authorization ni OLLAMA_API_KEY a Ollama local
      const response = await this.fetchImpl(url, {
        ...fetchOptions,
        headers: {
          'Content-Type': 'application/json',
          ...(fetchOptions.headers ?? {}),
        },
        // Evita seguir redirecciones inesperadas hacia otros hosts o puertos
        redirect: 'manual',
        signal: controller.signal,
      });

      if ((response.status >= 300 && response.status < 400) || response.redirected) {
        await response.body?.cancel?.().catch(() => {});
        throw new OllamaError(
          'REDIRECT_BLOCKED',
          `Ollama local endpoint returned an unexpected redirect (HTTP ${response.status}).`,
          { status: response.status, retryable: false }
        );
      }

      const bodyText = await readBoundedResponseText(response, this.maxResponseBytes);

      if (!response.ok) {
        throw this.classifyHttpError(response.status, bodyText);
      }

      if (!bodyText.trim()) {
        throw new OllamaError(
          'EMPTY_RESPONSE',
          'Ollama local server returned an empty response.',
          { retryable: false }
        );
      }

      try {
        const parsed = JSON.parse(bodyText);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new OllamaError(
            'INVALID_RESPONSE',
            'Ollama local server returned a JSON value that is not an object.',
            { retryable: false }
          );
        }
        return parsed;
      } catch (error) {
        if (error instanceof OllamaError) {
          throw error;
        }
        throw new OllamaError(
          'INVALID_RESPONSE',
          'Ollama local server returned malformed JSON.',
          { retryable: false, cause: error }
        );
      }
    } catch (error) {
      throw this.classifyNetworkError(error, timedOut);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Envia una conversacion a POST /chat en Ollama local respetando la cola secuencial y reintentos limitados.
   * @param {object} params
   * @param {Array<{ role: 'system' | 'user' | 'assistant', content: string }>} params.messages
   * @param {'json' | object | undefined} [params.format]
   * @param {number} [params.temperature]
   * @param {number} [params.numPredict]
   * @param {string} [params.label]
   * @returns {Promise<{ content: string, model: string, evalCount: number | null, promptEvalCount: number | null, totalDuration: number | null }>}
   */
  async chat({ messages, format = undefined, temperature = 0.1, numPredict = undefined, label = 'ollama-chat' }) {
    if (!Array.isArray(messages) || messages.length === 0) {
      throw new OllamaError('INVALID_INPUT', 'messages must be a non-empty array.');
    }

    return this.queue.enqueue(async () => {
      const effectivePredict =
        Number.isInteger(numPredict) && numPredict > 0
          ? Math.min(numPredict, this.maxOutputTokens)
          : this.maxOutputTokens;

      const payload = {
        model: this.model,
        messages,
        stream: false,
        keep_alive: this.keepAlive,
        options: {
          num_ctx: this.contextLength,
          num_predict: effectivePredict,
          temperature,
        },
      };

      if (format !== undefined) {
        payload.format = format;
      }

      let lastError = null;
      for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
        try {
          const data = await this.requestLocalJson('/chat', {
            method: 'POST',
            body: JSON.stringify(payload),
          });

          const content = data?.message?.content;
          if (typeof content !== 'string' || content.trim().length === 0) {
            throw new OllamaError(
              'INVALID_RESPONSE',
              'Ollama /chat response did not include a non-empty message.content string.'
            );
          }

          if (content.length > this.maxContentChars) {
            throw new OllamaError(
              'RESPONSE_TOO_LARGE',
              `Ollama response content (${content.length} chars) exceeded limit (${this.maxContentChars} chars).`
            );
          }

          return {
            content,
            model: typeof data.model === 'string' ? data.model : this.model,
            evalCount: Number.isInteger(data.eval_count) ? data.eval_count : null,
            promptEvalCount: Number.isInteger(data.prompt_eval_count) ? data.prompt_eval_count : null,
            totalDuration: typeof data.total_duration === 'number' ? data.total_duration : null,
          };
        } catch (error) {
          lastError = error;
          const canRetry = error instanceof OllamaError && error.retryable && attempt < this.maxRetries;
          if (!canRetry) {
            throw error;
          }

          const delay = this.retryDelayMs * 2 ** attempt;
          logger.warn(`Retrying local Ollama /chat request (attempt ${attempt + 2}/${this.maxRetries + 1}).`, {
            code: error.code,
            delayMs: delay,
            model: this.model,
          });
          await sleep(delay);
        }
      }

      throw lastError;
    }, label);
  }

  /**
   * Comprueba de forma ligera si Ollama local esta activo y si el modelo configurado esta instalado.
   * Nunca descarga modelos automaticamente.
   * @returns {Promise<{ available: boolean, modelInstalled: boolean, models: string[], errorCode: string | null, errorMessage: string | null }>}
   */
  async checkHealth() {
    try {
      const data = await this.requestLocalJson('/tags', { method: 'GET' });
      const models = Array.isArray(data?.models)
        ? data.models.map((item) => item?.name).filter((name) => typeof name === 'string')
        : [];

      const configured = this.model.trim();
      const hasExplicitTag = configured.includes(':');
      const modelInstalled = models.some((installed) => {
        const cleanInstalled = installed.trim();
        if (cleanInstalled === configured) {
          return true;
        }
        // Un nombre sin etiqueta en Ollama equivale exclusivamente a :latest
        return !hasExplicitTag && cleanInstalled === `${configured}:latest`;
      });

      const availableSummary =
        models.length > 0 ? ` Available models: ${models.slice(0, 8).join(', ')}.` : '';

      return {
        available: true,
        modelInstalled,
        models,
        errorCode: modelInstalled ? null : 'MODEL_NOT_FOUND',
        errorMessage: modelInstalled
          ? null
          : `Model "${this.model}" is not present in local Ollama. Pull it manually before running evaluations.${availableSummary}`,
      };
    } catch (error) {
      const code = error instanceof OllamaError ? error.code : 'SERVER_UNAVAILABLE';
      return {
        available: false,
        modelInstalled: false,
        models: [],
        errorCode: code,
        errorMessage: error?.message || 'Local Ollama server is unavailable.',
      };
    }
  }
}

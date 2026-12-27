import dns from 'node:dns/promises';
import net from 'node:net';
import { logger } from '../../utils/logger.js';
import { isValidHttpUrl, sanitizeText } from '../../utils/validators.js';

// Limites conservadores para no saturar cuotas, RAM ni ventana de contexto (4096 tokens)
const DEFAULT_MAX_QUERIES = 3;
const DEFAULT_RESULTS_PER_QUERY = 4;
const DEFAULT_MAX_FETCH_PAGES = 3;
const DEFAULT_TIMEOUT_MS = 25000;
const DEFAULT_MAX_RESPONSE_BYTES = 512 * 1024;
const DEFAULT_MAX_EXCERPT_CHARS = 1800;
const DEFAULT_MAX_TOTAL_CHARS = 6500;

// Sufijos y nombres de host bloqueados por seguridad contra SSRF
const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
]);

const BLOCKED_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa', '.localdomain'];

/**
 * Error tipado del modulo de investigacion web remota.
 */
export class WebResearchError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{ status?: number, cause?: unknown }} [options]
   */
  constructor(code, message, options = {}) {
    super(message);
    this.name = 'WebResearchError';
    this.code = code;
    if (options.status !== undefined) {
      this.status = options.status;
    }
    if (options.cause !== undefined) {
      this.cause = options.cause;
    }
  }
}

/**
 * Comprueba si una direccion IPv4 pertenece a un rango privado, local o reservado.
 * @param {string} ip
 * @returns {boolean}
 */
function isPrivateOrReservedIpv4(ip) {
  const parts = ip.split('.').map((part) => Number.parseInt(part, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }

  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8 ("esta red")
  if (a === 10) return true; // 10.0.0.0/8 (privada RFC 1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (privada RFC 1918)
  if (a === 192 && b === 0 && parts[2] === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && parts[2] === 2) return true; // TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (privada RFC 1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51 && parts[2] === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && parts[2] === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast y reservadas
  return false;
}

/**
 * Comprueba si una direccion IPv6 (o IPv4 mapeada) pertenece a un rango privado, local o reservado.
 * @param {string} rawIp
 * @returns {boolean}
 */
function isPrivateOrReservedIpv6(rawIp) {
  const ip = rawIp.toLowerCase().split('%')[0];

  // Maneja direcciones IPv4 mapeadas en IPv6 (ej. ::ffff:127.0.0.1 o ::ffff:7f00:1)
  if (ip.includes('.')) {
    const lastColon = ip.lastIndexOf(':');
    const embeddedIpv4 = ip.slice(lastColon + 1);
    return isPrivateOrReservedIpv4(embeddedIpv4);
  }

  if (ip === '::' || ip === '::1') return true;
  if (ip.startsWith('::ffff:')) {
    const hexPart = ip.slice('::ffff:'.length);
    const segments = hexPart.split(':');
    if (segments.length === 2) {
      const high = Number.parseInt(segments[0], 16);
      const low = Number.parseInt(segments[1], 16);
      if (Number.isInteger(high) && Number.isInteger(low)) {
        const ipv4 = `${(high >> 8) & 0xff}.${high & 0xff}.${(low >> 8) & 0xff}.${low & 0xff}`;
        return isPrivateOrReservedIpv4(ipv4);
      }
    }
    return true;
  }

  // ULA fc00::/7, link-local fe80::/10, site-local fec0::/10, multicast ff00::/8, NAT64 64:ff9b::/96, 6to4 2002::/16
  const firstSegment = ip.split(':')[0] || '0';
  const firstValue = Number.parseInt(firstSegment, 16);
  if (!Number.isInteger(firstValue)) return true;
  if ((firstValue & 0xfe00) === 0xfc00) return true;
  if ((firstValue & 0xffc0) === 0xfe80) return true;
  if ((firstValue & 0xffc0) === 0xfec0) return true;
  if ((firstValue & 0xff00) === 0xff00) return true;
  if (firstValue === 0x2002) return true;
  if (ip.startsWith('64:ff9b:')) return true;
  if (ip.startsWith('2001:db8:')) return true; // documentacion

  return false;
}

/**
 * Determina si una direccion IP (v4 o v6) es privada, loopback o reservada.
 * @param {string} ip
 * @returns {boolean}
 */
export function isPrivateOrReservedIp(ip) {
  const version = net.isIP(ip);
  if (version === 4) return isPrivateOrReservedIpv4(ip);
  if (version === 6) return isPrivateOrReservedIpv6(ip);
  return true;
}

/**
 * Valida estrictamente una URL externa contra SSRF antes de solicitarla mediante Web Fetch.
 * @param {string} rawUrl
 * @param {object} [options]
 * @param {boolean} [options.checkDns] Verifica que los registros DNS no resuelvan a IPs privadas.
 * @param {Function} [options.dnsLookup] Funcion lookup inyectable para pruebas.
 * @returns {Promise<{ valid: boolean, url?: string, reason?: string }>}
 */
export async function validateResearchUrl(
  rawUrl,
  { checkDns = true, dnsLookup = dns.lookup } = {}
) {
  if (!isValidHttpUrl(rawUrl)) {
    return { valid: false, reason: 'URL must use http or https protocol and valid length.' };
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { valid: false, reason: 'URL could not be parsed.' };
  }

  if (parsed.username || parsed.password) {
    return { valid: false, reason: 'URLs containing embedded credentials are blocked.' };
  }

  const rawHostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!rawHostname) {
    return { valid: false, reason: 'URL hostname is empty.' };
  }

  if (
    BLOCKED_HOSTNAMES.has(rawHostname) ||
    BLOCKED_HOST_SUFFIXES.some((suffix) => rawHostname.endsWith(suffix))
  ) {
    return { valid: false, reason: `Hostname "${rawHostname}" is blocked for security reasons.` };
  }

  // Si es IP literal, valida directamente que sea publica
  if (net.isIP(rawHostname) !== 0) {
    if (isPrivateOrReservedIp(rawHostname)) {
      return { valid: false, reason: 'Private, loopback, or reserved IP addresses are blocked.' };
    }
    return { valid: true, url: parsed.toString() };
  }

  // Bloquea nombres simples sin dominio publico (ej. intranet, db, ollama)
  if (!rawHostname.includes('.')) {
    return { valid: false, reason: 'Single-label internal hostnames are blocked.' };
  }

  if (checkDns) {
    try {
      const addresses = await dnsLookup(rawHostname, { all: true, verbatim: true });
      if (!Array.isArray(addresses) || addresses.length === 0) {
        return { valid: false, reason: `Hostname "${rawHostname}" did not resolve to any IP address.` };
      }

      for (const entry of addresses) {
        if (isPrivateOrReservedIp(entry.address)) {
          return { valid: false, reason: `Hostname "${rawHostname}" resolves to a blocked private/reserved IP.` };
        }
      }
    } catch {
      return { valid: false, reason: `DNS resolution failed for hostname "${rawHostname}".` };
    }
  }

  return { valid: true, url: parsed.toString() };
}

/**
 * Lee el cuerpo HTTP en fragmentos respetando un limite maximo de bytes.
 * @param {Response} response
 * @param {number} maxBytes
 * @returns {Promise<string>}
 */
async function readBoundedText(response, maxBytes) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new WebResearchError('RESPONSE_TOO_LARGE', 'Remote web research response exceeded size limit.');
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
        throw new WebResearchError('RESPONSE_TOO_LARGE', 'Remote web research response exceeded size limit.');
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks, totalBytes).toString('utf8');
}

/**
 * Limpia y recorta texto extraido de paginas web para no inflar el consumo de memoria ni el contexto.
 * @param {unknown} rawText
 * @param {number} maxChars
 * @returns {string}
 */
function compactExcerpt(rawText, maxChars) {
  if (typeof rawText !== 'string' || maxChars <= 0) {
    return '';
  }

  const collapsed = rawText
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (collapsed.length <= maxChars) {
    return collapsed;
  }

  const suffix = '...[truncated]';
  if (maxChars <= suffix.length) {
    return collapsed.slice(0, maxChars);
  }
  return `${collapsed.slice(0, maxChars - suffix.length).trim()}${suffix}`;
}

/**
 * Genera una clave canonica sin fragmento #hash para evitar resultados y descargas duplicadas.
 * @param {string} rawUrl
 * @returns {string}
 */
function canonicalizeSourceUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return String(rawUrl || '').trim();
  }
}

/**
 * Extrae una clave de dominio para priorizar diversidad de fuentes al seleccionar resultados.
 * @param {string} url
 * @returns {string}
 */
function extractDomain(url) {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

/**
 * Construye consultas focalizadas a partir del nombre y principios de la ideologia.
 * Nunca acepta ni incorpora URLs enviadas por usuarios.
 * @param {string} ideologyName
 * @param {string} [principles]
 * @param {number} maxQueries
 * @returns {string[]}
 */
export function buildResearchQueries(ideologyName, principles = '', maxQueries = DEFAULT_MAX_QUERIES) {
  const cleanName = sanitizeText(ideologyName, 100);
  if (!cleanName) {
    return [];
  }

  const queries = [`"${cleanName}" political ideology`];

  const cleanPrinciples = sanitizeText(principles, 160).replace(/https?:\/\/\S+/gi, '').trim();
  if (cleanPrinciples.length > 0) {
    queries.push(`"${cleanName}" ${cleanPrinciples}`);
  } else {
    queries.push(`"${cleanName}" core principles theory`);
  }

  queries.push(`"${cleanName}" history philosophy organization publication`);

  return [...new Set(queries)].slice(0, Math.max(1, maxQueries));
}

/**
 * Cliente para investigacion web remota mediante Ollama Cloud (Web Search y Web Fetch).
 * Completamente separado de la inferencia local; la API key solo se envia a cloudBaseUrl.
 */
export class WebResearchClient {
  /**
   * @param {object} [options]
   * @param {string} [options.cloudBaseUrl] URL base remota (por defecto process.env.OLLAMA_CLOUD_BASE_URL o https://ollama.com/api).
   * @param {string} [options.apiKey] Clave API exclusiva para Ollama Cloud (por defecto process.env.OLLAMA_API_KEY).
   * @param {number} [options.maxQueries] Maximo de consultas por investigacion.
   * @param {number} [options.resultsPerQuery] Maximo de resultados solicitados por consulta.
   * @param {number} [options.maxFetchPages] Maximo de paginas descargadas con Web Fetch.
   * @param {number} [options.timeoutMs] Timeout por solicitud HTTP.
   * @param {number} [options.maxExcerptChars] Limite de caracteres por extracto.
   * @param {number} [options.maxTotalChars] Limite agregado de texto enviado al modelo local.
   * @param {boolean} [options.checkDns] Activa resolucion DNS anti-SSRF al validar URLs.
   * @param {Function} [options.dnsLookup] Resolutor DNS inyectable para pruebas.
   * @param {typeof fetch} [options.fetchImpl] Implementacion fetch inyectable para pruebas.
   * @param {boolean} [options.allowInsecureCloudUrl] Solo para pruebas locales controladas.
   */
  constructor({
    cloudBaseUrl = process.env.OLLAMA_CLOUD_BASE_URL || 'https://ollama.com/api',
    apiKey = process.env.OLLAMA_API_KEY || '',
    maxQueries = Number.parseInt(process.env.WEB_SEARCH_MAX_QUERIES || String(DEFAULT_MAX_QUERIES), 10),
    resultsPerQuery = Number.parseInt(
      process.env.WEB_SEARCH_RESULTS_PER_QUERY || String(DEFAULT_RESULTS_PER_QUERY),
      10
    ),
    maxFetchPages = Number.parseInt(process.env.WEB_FETCH_MAX_PAGES || String(DEFAULT_MAX_FETCH_PAGES), 10),
    timeoutMs = Number.parseInt(process.env.WEB_RESEARCH_TIMEOUT_MS || String(DEFAULT_TIMEOUT_MS), 10),
    maxExcerptChars = DEFAULT_MAX_EXCERPT_CHARS,
    maxTotalChars = DEFAULT_MAX_TOTAL_CHARS,
    maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
    checkDns = true,
    dnsLookup = dns.lookup,
    fetchImpl = globalThis.fetch,
    allowInsecureCloudUrl = false,
  } = {}) {
    this.cloudBaseUrl = String(cloudBaseUrl || '').trim().replace(/\/+$/, '');
    this.apiKey = typeof apiKey === 'string' ? apiKey.trim() : '';
    this.maxQueries = Math.max(1, Math.min(Number.isInteger(maxQueries) ? maxQueries : DEFAULT_MAX_QUERIES, 5));
    this.resultsPerQuery = Math.max(
      1,
      Math.min(Number.isInteger(resultsPerQuery) ? resultsPerQuery : DEFAULT_RESULTS_PER_QUERY, 10)
    );
    this.maxFetchPages = Math.max(
      0,
      Math.min(Number.isInteger(maxFetchPages) ? maxFetchPages : DEFAULT_MAX_FETCH_PAGES, 6)
    );
    this.timeoutMs = Math.max(1000, Number.isInteger(timeoutMs) ? timeoutMs : DEFAULT_TIMEOUT_MS);
    this.maxExcerptChars = Math.max(200, maxExcerptChars);
    this.maxTotalChars = Math.max(500, maxTotalChars);
    this.maxResponseBytes = Math.max(1024, maxResponseBytes);
    this.checkDns = checkDns;
    this.dnsLookup = dnsLookup;
    this.fetchImpl = fetchImpl;
    this.allowInsecureCloudUrl = allowInsecureCloudUrl;

    this.configError = this.validateCloudEndpoint();
  }

  /**
   * Asegura estaticamente que la API key nunca se envie a un endpoint local, interno o sin cifrar.
   * @returns {string | null}
   */
  validateCloudEndpoint() {
    if (!isValidHttpUrl(this.cloudBaseUrl)) {
      return 'Invalid OLLAMA_CLOUD_BASE_URL configuration.';
    }

    const parsed = new URL(this.cloudBaseUrl);
    const host = parsed.hostname.toLowerCase();
    const cleanHost = host.replace(/^\[|\]$/g, '').replace(/\.+$/, '');

    if (parsed.username || parsed.password) {
      return 'OLLAMA_CLOUD_BASE_URL must not contain embedded credentials.';
    }

    if (!this.allowInsecureCloudUrl) {
      if (parsed.protocol !== 'https:') {
        return 'OLLAMA_CLOUD_BASE_URL must use HTTPS when sending OLLAMA_API_KEY.';
      }
      if (!cleanHost) {
        return 'OLLAMA_CLOUD_BASE_URL hostname is empty.';
      }
      if (
        BLOCKED_HOSTNAMES.has(cleanHost) ||
        BLOCKED_HOST_SUFFIXES.some((suffix) => cleanHost.endsWith(suffix)) ||
        (net.isIP(cleanHost) !== 0 && isPrivateOrReservedIp(cleanHost))
      ) {
        return 'Refusing to send OLLAMA_API_KEY to a local or private address.';
      }
      if (net.isIP(cleanHost) === 0 && !cleanHost.includes('.')) {
        return 'Refusing to send OLLAMA_API_KEY to a single-label internal hostname.';
      }
    }

    return null;
  }

  /**
   * Verifica mediante DNS que el endpoint Cloud no resuelva a direcciones privadas, locales o reservadas.
   * @returns {Promise<{ valid: boolean, reason: string | null }>}
   */
  async validateCloudEndpointDns() {
    if (this.configError) {
      return { valid: false, reason: this.configError };
    }

    if (this.allowInsecureCloudUrl || !this.checkDns) {
      return { valid: true, reason: null };
    }

    const parsed = new URL(this.cloudBaseUrl);
    const cleanHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');

    if (net.isIP(cleanHost) !== 0) {
      if (isPrivateOrReservedIp(cleanHost)) {
        return {
          valid: false,
          reason: 'Refusing to send OLLAMA_API_KEY to a private, loopback, or reserved IP.',
        };
      }
      return { valid: true, reason: null };
    }

    try {
      const addresses = await this.dnsLookup(cleanHost, { all: true, verbatim: true });
      if (!Array.isArray(addresses) || addresses.length === 0) {
        return {
          valid: false,
          reason: `OLLAMA_CLOUD_BASE_URL hostname "${cleanHost}" did not resolve to any IP address.`,
        };
      }

      for (const entry of addresses) {
        if (isPrivateOrReservedIp(entry?.address)) {
          return {
            valid: false,
            reason: `OLLAMA_CLOUD_BASE_URL hostname "${cleanHost}" resolved to a blocked private or reserved IP.`,
          };
        }
      }

      return { valid: true, reason: null };
    } catch {
      return {
        valid: false,
        reason: `DNS resolution failed for OLLAMA_CLOUD_BASE_URL hostname "${cleanHost}".`,
      };
    }
  }

  /**
   * Indica si la investigacion remota dispone de endpoint valido y clave API configurada.
   * @returns {boolean}
   */
  isConfigured() {
    return this.configError === null && this.apiKey.length > 0;
  }

  /**
   * Envia una solicitud autenticada Bearer a Ollama Cloud con verificacion DNS previa
   * y politica explicita redirect: "manual" para impedir fugas de OLLAMA_API_KEY.
   * @param {'/web_search' | '/web_fetch'} endpoint
   * @param {object} payload
   * @returns {Promise<object>}
   */
  async postCloudJson(endpoint, payload) {
    if (this.configError) {
      throw new WebResearchError('INVALID_CONFIG', this.configError);
    }
    if (!this.apiKey) {
      throw new WebResearchError('MISSING_API_KEY', 'OLLAMA_API_KEY is not configured for remote web research.');
    }

    const dnsCheck = await this.validateCloudEndpointDns();
    if (!dnsCheck.valid) {
      throw new WebResearchError('INVALID_CONFIG', dnsCheck.reason);
    }

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);

    try {
      const response = await this.fetchImpl(`${this.cloudBaseUrl}${endpoint}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(payload),
        // Impide seguir redirecciones que podrian reenviar OLLAMA_API_KEY a un destino no autorizado
        redirect: 'manual',
        signal: controller.signal,
      });

      if ((response.status >= 300 && response.status < 400) || response.redirected) {
        await response.body?.cancel?.().catch(() => {});
        throw new WebResearchError(
          'REDIRECT_BLOCKED',
          `Ollama Cloud endpoint ${endpoint} attempted an HTTP redirect (HTTP ${response.status}); blocked to protect credentials.`,
          { status: response.status }
        );
      }

      const bodyText = await readBoundedText(response, this.maxResponseBytes);

      if (!response.ok) {
        if (response.status === 401 || response.status === 403) {
          throw new WebResearchError('AUTH_FAILED', `Ollama Cloud authentication failed (HTTP ${response.status}).`, {
            status: response.status,
          });
        }
        if (response.status === 429) {
          throw new WebResearchError('RATE_LIMITED', 'Ollama Cloud web research rate limit reached (HTTP 429).', {
            status: 429,
          });
        }
        throw new WebResearchError('HTTP_ERROR', `Ollama Cloud endpoint ${endpoint} returned HTTP ${response.status}.`, {
          status: response.status,
        });
      }

      if (!bodyText.trim()) {
        throw new WebResearchError('EMPTY_RESPONSE', `Ollama Cloud endpoint ${endpoint} returned an empty response.`);
      }

      try {
        return JSON.parse(bodyText);
      } catch (error) {
        throw new WebResearchError('INVALID_RESPONSE', `Ollama Cloud endpoint ${endpoint} returned malformed JSON.`, {
          cause: error,
        });
      }
    } catch (error) {
      if (error instanceof WebResearchError) {
        throw error;
      }
      if (timedOut || error?.name === 'AbortError' || error?.name === 'TimeoutError') {
        throw new WebResearchError('TIMEOUT', `Ollama Cloud request to ${endpoint} timed out after ${this.timeoutMs} ms.`, {
          cause: error,
        });
      }
      throw new WebResearchError(
        'NETWORK_ERROR',
        `Unable to contact Ollama Cloud endpoint ${endpoint}: ${error?.message || 'network failure'}.`,
        { cause: error }
      );
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Ejecuta una busqueda web mediante POST /web_search y filtra URLs inseguras o invalidas.
   * @param {string} query
   * @returns {Promise<{ results: Array<{ title: string, url: string, snippet: string }>, warnings: string[] }>}
   */
  async webSearch(query) {
    const cleanQuery = sanitizeText(query, 240);
    if (!cleanQuery) {
      return { results: [], warnings: [] };
    }

    const data = await this.postCloudJson('/web_search', {
      query: cleanQuery,
      max_results: this.resultsPerQuery,
    });

    const rawResults = Array.isArray(data?.results) ? data.results : [];
    const results = [];
    const warnings = [];
    const seenCanonicalUrls = new Set();

    for (const item of rawResults.slice(0, this.resultsPerQuery)) {
      const candidateUrl = typeof item?.url === 'string' ? item.url.trim() : '';
      const check = await validateResearchUrl(candidateUrl, {
        checkDns: this.checkDns,
        dnsLookup: this.dnsLookup,
      });

      if (!check.valid) {
        warnings.push(`Skipped search result URL due to validation: ${check.reason}`);
        continue;
      }

      const canonicalKey = canonicalizeSourceUrl(check.url);
      if (seenCanonicalUrls.has(canonicalKey)) {
        continue;
      }
      seenCanonicalUrls.add(canonicalKey);

      results.push({
        title: sanitizeText(item?.title || check.url, 300),
        url: check.url,
        snippet: compactExcerpt(item?.content || item?.snippet || '', 500),
      });
    }

    return { results, warnings };
  }

  /**
   * Obtiene el contenido de una pagina mediante POST /web_fetch tras validar su URL contra SSRF.
   * @param {string} rawUrl
   * @returns {Promise<{ title: string, url: string, excerpt: string } | null>}
   */
  async webFetch(rawUrl) {
    const check = await validateResearchUrl(rawUrl, {
      checkDns: this.checkDns,
      dnsLookup: this.dnsLookup,
    });

    if (!check.valid) {
      throw new WebResearchError('SSRF_BLOCKED', `Blocked Web Fetch target: ${check.reason}`);
    }

    const data = await this.postCloudJson('/web_fetch', { url: check.url });
    const rawContent =
      typeof data?.content === 'string'
        ? data.content
        : typeof data?.text === 'string'
          ? data.text
          : '';

    const excerpt = compactExcerpt(rawContent, this.maxExcerptChars);
    if (!excerpt) {
      return null;
    }

    return {
      title: sanitizeText(data?.title || check.url, 300),
      url: check.url,
      excerpt,
    };
  }

  /**
   * Realiza investigacion completa y acotada para una ideologia sin usar URLs arbitrarias del usuario.
   * Nunca inventa fuentes si los servicios remotos fallan o no estan configurados.
   * @param {string} ideologyName
   * @param {{ principles?: string }} [options]
   * @returns {Promise<{ status: string, queriesExecuted: string[], sources: Array<{ title: string, url: string, snippet: string, excerpt: string }>, warnings: string[] }>}
   */
  async researchIdeology(ideologyName, { principles = '' } = {}) {
    if (this.configError) {
      return {
        status: 'unavailable',
        queriesExecuted: [],
        sources: [],
        warnings: [this.configError],
      };
    }

    if (!this.apiKey) {
      return {
        status: 'skipped_no_api_key',
        queriesExecuted: [],
        sources: [],
        warnings: ['Remote web research was skipped because OLLAMA_API_KEY is not configured.'],
      };
    }

    const queries = buildResearchQueries(ideologyName, principles, this.maxQueries);
    if (queries.length === 0) {
      return {
        status: 'insufficient',
        queriesExecuted: [],
        sources: [],
        warnings: ['Ideology name was empty after sanitization; web research could not run.'],
      };
    }

    const warnings = [];
    const queriesExecuted = [];
    const candidatesByUrl = new Map();
    let searchFailures = 0;

    for (const query of queries) {
      try {
        queriesExecuted.push(query);
        const { results, warnings: searchWarnings } = await this.webSearch(query);
        warnings.push(...searchWarnings);

        for (const result of results) {
          const canonicalKey = canonicalizeSourceUrl(result.url);
          if (!candidatesByUrl.has(canonicalKey)) {
            candidatesByUrl.set(canonicalKey, {
              ...result,
              excerpt: '',
            });
          }
        }
      } catch (error) {
        searchFailures += 1;
        logger.warn('Web search query failed during ideology research.', {
          code: error instanceof WebResearchError ? error.code : 'UNKNOWN',
          status: error?.status ?? null,
          error,
        });
        warnings.push(`Web search query failed: ${error?.message || 'temporary error'}`);

        // Si la clave fallo, hay limite de tasa, endpoint invalido o redireccion bloqueada, evita insistir
        if (
          error instanceof WebResearchError &&
          (error.code === 'AUTH_FAILED' ||
            error.code === 'RATE_LIMITED' ||
            error.code === 'INVALID_CONFIG' ||
            error.code === 'REDIRECT_BLOCKED')
        ) {
          break;
        }
      }
    }

    if (candidatesByUrl.size === 0) {
      return {
        status: searchFailures > 0 ? 'unavailable' : 'insufficient',
        queriesExecuted,
        sources: [],
        warnings:
          warnings.length > 0
            ? warnings
            : ['No verifiable web search results were found for this ideology.'],
      };
    }

    // Prioriza dominios distintos para obtener perspectivas variadas con pocas llamadas
    const orderedCandidates = [...candidatesByUrl.values()];
    const selectedForFetch = [];
    const seenDomains = new Set();

    for (const candidate of orderedCandidates) {
      if (selectedForFetch.length >= this.maxFetchPages) break;
      const domain = extractDomain(candidate.url);
      if (domain && !seenDomains.has(domain)) {
        seenDomains.add(domain);
        selectedForFetch.push(candidate);
      }
    }
    for (const candidate of orderedCandidates) {
      if (selectedForFetch.length >= this.maxFetchPages) break;
      if (!selectedForFetch.includes(candidate)) {
        selectedForFetch.push(candidate);
      }
    }

    let totalChars = 0;
    let fetchedCount = 0;

    for (const candidate of selectedForFetch) {
      if (totalChars >= this.maxTotalChars) {
        break;
      }

      try {
        const fetched = await this.webFetch(candidate.url);
        if (fetched) {
          const remainingBudget = this.maxTotalChars - totalChars;
          const boundedExcerpt = compactExcerpt(fetched.excerpt, Math.min(this.maxExcerptChars, remainingBudget));
          candidate.excerpt = boundedExcerpt;
          // Conserva el titulo original de la fuente si el fetch devolvio uno mas completo
          if (fetched.title && (!candidate.title || candidate.title === candidate.url)) {
            candidate.title = fetched.title;
          }
          totalChars += boundedExcerpt.length;
          fetchedCount += 1;
        }
      } catch (error) {
        warnings.push(`Web fetch skipped for "${candidate.url}": ${error?.message || 'fetch error'}`);
        if (
          error instanceof WebResearchError &&
          (error.code === 'AUTH_FAILED' ||
            error.code === 'RATE_LIMITED' ||
            error.code === 'INVALID_CONFIG' ||
            error.code === 'REDIRECT_BLOCKED')
        ) {
          break;
        }
      }
    }

    // Conserva las fuentes respetando maxTotalChars incluso para fragmentos de respaldo
    const finalSources = [];
    let finalTotalChars = 0;
    for (const entry of orderedCandidates) {
      if (finalSources.length >= 8) break;
      const rawText = entry.excerpt || entry.snippet;
      if (!rawText) continue;
      const remaining = this.maxTotalChars - finalTotalChars;
      if (remaining <= 0) break;
      const bounded = compactExcerpt(rawText, Math.min(this.maxExcerptChars, remaining));
      if (!bounded) continue;
      finalSources.push({
        title: entry.title,
        url: entry.url,
        snippet: entry.snippet,
        excerpt: bounded,
      });
      finalTotalChars += bounded.length;
    }

    let status = 'ok';
    if (finalSources.length === 0) {
      status = 'insufficient';
    } else if (searchFailures > 0 || fetchedCount === 0) {
      status = 'partial';
    }

    return {
      status,
      queriesExecuted,
      sources: finalSources,
      warnings: [...new Set(warnings)].slice(0, 10),
    };
  }
}

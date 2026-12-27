import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { logger } from '../utils/logger.js';
import {
  generateUuid,
  isPlainObject,
  isValidIsoDate,
  isValidSnowflake,
  isValidUuid,
  normalizeName,
  validateAuditLogEntry,
  validateGuildConfigEntry,
  validateIdeologyEntry,
  validateJobEntry,
  validatePendingEntry,
} from '../utils/validators.js';

// Version actual del esquema JSON para soportar futuras migraciones
export const SCHEMA_VERSION = 1;

// Limites predeterminados para proteger disco y memoria en Oracle Cloud Always Free
const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024; // 10 MB por archivo
const DEFAULT_MAX_AUDIT_ENTRIES = 5000;
// Politica de retencion de jobs.json: conserva siempre jobs activos y recuperables,
// y retiene hasta 500 jobs terminados recientes (ademas de un resguardo al 90% del limite de archivo).
const DEFAULT_MAX_TERMINAL_JOBS = 500;
const TERMINAL_JOB_STATUSES = new Set(['completed', 'failed', 'cancelled']);

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_DATA_DIR = path.resolve(MODULE_DIR, '../../data');

// Definicion de archivos gestionados y sus validadores de entrada
const STORE_DEFINITIONS = Object.freeze({
  ideologies: {
    filename: 'ideologies.json',
    containerKey: 'items',
    containerType: 'array',
    validateItem: validateIdeologyEntry,
  },
  pending: {
    filename: 'pending.json',
    containerKey: 'items',
    containerType: 'array',
    validateItem: validatePendingEntry,
  },
  guildConfig: {
    filename: 'guild-config.json',
    containerKey: 'guilds',
    containerType: 'object',
    validateItem: validateGuildConfigEntry,
  },
  auditLog: {
    filename: 'audit-log.json',
    containerKey: 'items',
    containerType: 'array',
    validateItem: validateAuditLogEntry,
  },
  jobs: {
    filename: 'jobs.json',
    containerKey: 'items',
    containerType: 'array',
    validateItem: validateJobEntry,
  },
});

/**
 * Error tipado del sistema de almacenamiento para diferenciar causas controladas.
 */
export class StoreError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {object} [details]
   */
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'StoreError';
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

/**
 * Construye un documento JSON inicial vacio con la version de esquema actual.
 * @param {keyof typeof STORE_DEFINITIONS} storeKey
 * @returns {object}
 */
function createEmptyDocument(storeKey) {
  const def = STORE_DEFINITIONS[storeKey];
  return {
    schemaVersion: SCHEMA_VERSION,
    updatedAt: new Date().toISOString(),
    [def.containerKey]: def.containerType === 'array' ? [] : {},
  };
}

/**
 * Valida la estructura general y cada registro de un documento JSON.
 * @param {keyof typeof STORE_DEFINITIONS} storeKey
 * @param {unknown} doc
 */
function assertValidDocument(storeKey, doc) {
  const def = STORE_DEFINITIONS[storeKey];

  if (!isPlainObject(doc)) {
    throw new StoreError('SCHEMA_ERROR', `Store "${def.filename}" root must be a JSON object.`);
  }

  if (doc.schemaVersion !== SCHEMA_VERSION) {
    throw new StoreError(
      'SCHEMA_ERROR',
      `Store "${def.filename}" has unsupported schemaVersion "${doc.schemaVersion}". Expected ${SCHEMA_VERSION}.`
    );
  }

  if (!isValidIsoDate(doc.updatedAt)) {
    throw new StoreError('SCHEMA_ERROR', `Store "${def.filename}" must contain a valid ISO updatedAt string.`);
  }

  const container = doc[def.containerKey];
  if (def.containerType === 'array') {
    if (!Array.isArray(container)) {
      throw new StoreError('SCHEMA_ERROR', `Store "${def.filename}" field "${def.containerKey}" must be an array.`);
    }

    const seenIds = new Set();
    const seenIdeologyNames = new Set();
    const seenActivePendingKeys = new Set();
    const activePendingStatuses = new Set(['pending', 'under_review']);

    container.forEach((item, index) => {
      const result = def.validateItem(item);
      if (!result.valid) {
        throw new StoreError(
          'VALIDATION_ERROR',
          `Invalid entry at ${def.filename}[${index}]: ${result.errors.join(' ')}`,
          { errors: result.errors }
        );
      }

      if (seenIds.has(item.id)) {
        throw new StoreError(
          'DUPLICATE_ENTRY',
          `Duplicate ID "${item.id}" detected in ${def.filename}[${index}].`
        );
      }
      seenIds.add(item.id);

      if (storeKey === 'ideologies') {
        if (seenIdeologyNames.has(item.normalizedName)) {
          throw new StoreError(
            'DUPLICATE_ENTRY',
            `Duplicate ideology normalizedName "${item.normalizedName}" detected in ${def.filename}[${index}].`
          );
        }
        seenIdeologyNames.add(item.normalizedName);
      }

      if (storeKey === 'pending' && activePendingStatuses.has(item.status)) {
        const key = `${item.guildId ?? 'global'}::${item.ideology.normalizedName}`;
        if (seenActivePendingKeys.has(key)) {
          throw new StoreError(
            'DUPLICATE_ENTRY',
            `Duplicate active pending proposal "${item.ideology.normalizedName}" for guild "${item.guildId}" detected in ${def.filename}[${index}].`
          );
        }
        seenActivePendingKeys.add(key);
      }
    });
    return;
  }

  if (!isPlainObject(container)) {
    throw new StoreError('SCHEMA_ERROR', `Store "${def.filename}" field "${def.containerKey}" must be an object.`);
  }

  for (const [key, item] of Object.entries(container)) {
    const result = def.validateItem(item);
    if (!result.valid) {
      throw new StoreError(
        'VALIDATION_ERROR',
        `Invalid entry at ${def.filename}.${key}: ${result.errors.join(' ')}`,
        { errors: result.errors }
      );
    }
    if (storeKey === 'guildConfig' && item.guildId !== key) {
      throw new StoreError(
        'SCHEMA_ERROR',
        `Key mismatch in ${def.filename}: key "${key}" does not match guildId "${item.guildId}".`
      );
    }
  }
}

/**
 * Determina si una tarea en jobs.json es activa o contiene informacion necesaria para recuperacion.
 * Estas entradas nunca deben eliminarse por la politica de retencion automatica.
 * @param {object} job
 * @returns {boolean}
 */
function isRecoverableOrActiveJob(job) {
  if (!job || !TERMINAL_JOB_STATUSES.has(job.status)) {
    return true;
  }

  // Preserva eliminaciones fallidas que aun tienen limpieza pendiente en Discord o BD
  if (
    job.type === 'delete_ideology' &&
    job.status === 'failed' &&
    Array.isArray(job.payload?.pendingCleanup) &&
    job.payload.pendingCleanup.length > 0
  ) {
    return true;
  }

  // Preserva registros fallidos de publicacion recuperable
  if (job.status === 'failed' && job.payload?.recoverablePublication === true) {
    return true;
  }

  return false;
}

// Almacenes de alta lectura y bajo tamano candidatos a cache en memoria con invalidacion estricta
const CACHED_STORE_KEYS = new Set(['guildConfig', 'ideologies']);

/**
 * Almacenamiento JSON atomico y serializado para evitar corrupcion y condiciones de carrera.
 */
export class JsonStore {
  /**
   * @param {object} [options]
   * @param {string} [options.dataDir] Directorio donde residen los archivos JSON.
   * @param {number} [options.maxFileBytes] Tamano maximo permitido por archivo JSON.
   * @param {number} [options.maxAuditEntries] Limite maximo de registros retenidos en audit-log.json.
   * @param {number} [options.maxTerminalJobs] Limite maximo de trabajos terminados retenidos en jobs.json.
   */
  constructor({
    dataDir = DEFAULT_DATA_DIR,
    maxFileBytes = DEFAULT_MAX_FILE_BYTES,
    maxAuditEntries = DEFAULT_MAX_AUDIT_ENTRIES,
    maxTerminalJobs = DEFAULT_MAX_TERMINAL_JOBS,
  } = {}) {
    this.dataDir = path.resolve(dataDir);
    this.maxFileBytes = maxFileBytes;
    this.maxAuditEntries = maxAuditEntries;
    this.maxTerminalJobs = Math.max(0, maxTerminalJobs);
    // Cola de promesas por archivo para serializar operaciones concurrentes de lectura/escritura
    this.locks = new Map();
    // Cache en memoria para guild-config.json e ideologies.json (invalida/actualiza tras cada escritura)
    this.cache = new Map();
    this.initialized = false;
  }

  /**
   * Resuelve la ruta absoluta de un archivo gestionado.
   * @param {keyof typeof STORE_DEFINITIONS} storeKey
   * @returns {string}
   */
  getFilePath(storeKey) {
    const def = STORE_DEFINITIONS[storeKey];
    if (!def) {
      throw new StoreError('SCHEMA_ERROR', `Unknown store key: ${String(storeKey)}`);
    }
    return path.join(this.dataDir, def.filename);
  }

  /**
   * Ejecuta una funcion asincrona bajo un bloqueo exclusivo por archivo.
   * Garantiza que dos operaciones simultaneas sobre el mismo JSON no se sobrescriban.
   * @template T
   * @param {keyof typeof STORE_DEFINITIONS} storeKey
   * @param {() => Promise<T>} task
   * @returns {Promise<T>}
   */
  async runLocked(storeKey, task) {
    const previous = this.locks.get(storeKey) ?? Promise.resolve();
    let releaseCurrent;
    const current = new Promise((resolve) => {
      releaseCurrent = resolve;
    });

    // Encadena la nueva promesa incluso si la anterior fallo
    const chained = previous.then(() => current);
    this.locks.set(storeKey, chained);

    await previous;
    try {
      return await task();
    } finally {
      releaseCurrent();
      if (this.locks.get(storeKey) === chained) {
        this.locks.delete(storeKey);
      }
    }
  }

  /**
   * Espera a que finalicen todas las operaciones de lectura/escritura JSON en curso.
   * @returns {Promise<void>}
   */
  async waitForIdle() {
    while (this.locks.size > 0) {
      await Promise.allSettled([...this.locks.values()]);
    }
  }

  /**
   * Escribe un documento JSON de forma atomica mediante archivo temporal, fsync y rename.
   * @param {keyof typeof STORE_DEFINITIONS} storeKey
   * @param {object} document
   */
  async writeAtomicUnsafe(storeKey, document) {
    assertValidDocument(storeKey, document);

    const filePath = this.getFilePath(storeKey);
    const dirPath = path.dirname(filePath);
    const baseName = path.basename(filePath);
    const serialized = `${JSON.stringify(document, null, 2)}\n`;
    const byteLength = Buffer.byteLength(serialized, 'utf8');

    if (byteLength > this.maxFileBytes) {
      throw new StoreError(
        'SIZE_LIMIT_EXCEEDED',
        `Store "${baseName}" payload (${byteLength} bytes) exceeds max allowed size (${this.maxFileBytes} bytes).`
      );
    }

    await fs.mkdir(dirPath, { recursive: true });

    // Archivo temporal en el mismo directorio para garantizar un rename atomico dentro del mismo filesystem
    const randomToken = crypto.randomBytes(6).toString('hex');
    const tempPath = path.join(dirPath, `.${baseName}.${process.pid}.${Date.now()}.${randomToken}.tmp`);
    let fileHandle = null;

    try {
      fileHandle = await fs.open(tempPath, 'w', 0o600);
      await fileHandle.writeFile(serialized, 'utf8');
      await fileHandle.sync();
      await fileHandle.close();
      fileHandle = null;

      await fs.rename(tempPath, filePath);
    } catch (error) {
      if (fileHandle) {
        await fileHandle.close().catch(() => {});
      }
      await fs.unlink(tempPath).catch(() => {});
      throw error;
    }
  }

  /**
   * Lee y valida un archivo JSON directamente desde disco (usar dentro de runLocked si se va a modificar).
   * @param {keyof typeof STORE_DEFINITIONS} storeKey
   * @returns {Promise<object>}
   */
  async readDocumentUnsafe(storeKey) {
    const def = STORE_DEFINITIONS[storeKey];
    const filePath = this.getFilePath(storeKey);

    let stats;
    try {
      stats = await fs.stat(filePath);
    } catch (error) {
      if (error.code === 'ENOENT') {
        const emptyDoc = createEmptyDocument(storeKey);
        await this.writeAtomicUnsafe(storeKey, emptyDoc);
        return emptyDoc;
      }
      throw error;
    }

    if (stats.size > this.maxFileBytes) {
      throw new StoreError(
        'SIZE_LIMIT_EXCEEDED',
        `Store "${def.filename}" (${stats.size} bytes) exceeds max allowed size (${this.maxFileBytes} bytes).`
      );
    }

    const raw = await fs.readFile(filePath, 'utf8');
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new StoreError(
        'CORRUPT_FILE',
        `Store "${def.filename}" contains invalid JSON: ${error.message}`
      );
    }

    assertValidDocument(storeKey, parsed);
    return parsed;
  }

  /**
   * Obtiene la firma del archivo en disco para detectar modificaciones o restauraciones externas.
   * @param {keyof typeof STORE_DEFINITIONS} storeKey
   * @returns {Promise<{ ino: number, size: number, mtimeMs: number, ctimeMs: number } | null>}
   */
  async getFileSignatureUnsafe(storeKey) {
    try {
      const stats = await fs.stat(this.getFilePath(storeKey));
      return {
        ino: stats.ino,
        size: stats.size,
        mtimeMs: stats.mtimeMs,
        ctimeMs: stats.ctimeMs,
      };
    } catch {
      return null;
    }
  }

  /**
   * Comprueba si dos firmas de archivo coinciden exactamente.
   * @param {object | null} a
   * @param {object | null} b
   * @returns {boolean}
   */
  isSameFileSignature(a, b) {
    return (
      a !== null &&
      b !== null &&
      a.ino === b.ino &&
      a.size === b.size &&
      a.mtimeMs === b.mtimeMs &&
      a.ctimeMs === b.ctimeMs
    );
  }

  /**
   * Guarda un documento y su firma actual en el cache en memoria.
   * @param {keyof typeof STORE_DEFINITIONS} storeKey
   * @param {object} doc
   */
  async setCacheEntryUnsafe(storeKey, doc) {
    if (!CACHED_STORE_KEYS.has(storeKey)) {
      return;
    }
    const signature = await this.getFileSignatureUnsafe(storeKey);
    if (!signature) {
      this.cache.delete(storeKey);
      return;
    }
    this.cache.set(storeKey, {
      signature,
      doc: structuredClone(doc),
    });
  }

  /**
   * Invalida el cache en memoria de un almacen especifico o de todos los almacenes cacheados.
   * @param {keyof typeof STORE_DEFINITIONS | undefined} [storeKey]
   */
  invalidateCache(storeKey = undefined) {
    if (storeKey) {
      this.cache.delete(storeKey);
      return;
    }
    this.cache.clear();
  }

  /**
   * Inicializa el directorio data/, crea archivos faltantes y valida todos los esquemas JSON.
   */
  async initialize() {
    await fs.mkdir(this.dataDir, { recursive: true });
    this.cache.clear();

    for (const storeKey of Object.keys(STORE_DEFINITIONS)) {
      await this.runLocked(storeKey, async () => {
        const filePath = this.getFilePath(storeKey);
        try {
          await fs.access(filePath);
          const doc = await this.readDocumentUnsafe(storeKey);
          await this.setCacheEntryUnsafe(storeKey, doc);
        } catch (error) {
          if (error.code === 'ENOENT') {
            const initialDoc = createEmptyDocument(storeKey);
            await this.writeAtomicUnsafe(storeKey, initialDoc);
            await this.setCacheEntryUnsafe(storeKey, initialDoc);
            logger.info(`Created missing data store file: ${STORE_DEFINITIONS[storeKey].filename}`);
          } else {
            this.cache.delete(storeKey);
            throw error;
          }
        }
      });
    }

    this.initialized = true;
    logger.info('JSON storage initialized and validated.', {
      dataDir: this.dataDir,
      schemaVersion: SCHEMA_VERSION,
      stores: Object.values(STORE_DEFINITIONS).map((def) => def.filename),
    });
  }

  /**
   * Lee una copia validada del documento completo de un almacen.
   * Para almacenes en CACHED_STORE_KEYS sirve desde cache en memoria bajo lock
   * siempre que la firma del archivo en disco no haya cambiado externamente.
   * @param {keyof typeof STORE_DEFINITIONS} storeKey
   * @returns {Promise<object>}
   */
  async readStore(storeKey) {
    return this.runLocked(storeKey, async () => {
      if (CACHED_STORE_KEYS.has(storeKey) && this.cache.has(storeKey)) {
        const cached = this.cache.get(storeKey);
        const currentSig = await this.getFileSignatureUnsafe(storeKey);
        if (this.isSameFileSignature(cached.signature, currentSig)) {
          return structuredClone(cached.doc);
        }
        this.cache.delete(storeKey);
      }
      const doc = await this.readDocumentUnsafe(storeKey);
      await this.setCacheEntryUnsafe(storeKey, doc);
      return structuredClone(doc);
    });
  }

  /**
   * Reemplaza un documento completo de forma atomica y validada.
   * @param {keyof typeof STORE_DEFINITIONS} storeKey
   * @param {object} document
   * @returns {Promise<object>}
   */
  async writeStore(storeKey, document) {
    return this.runLocked(storeKey, async () => {
      const nextDoc = structuredClone(document);
      nextDoc.updatedAt = new Date().toISOString();
      try {
        await this.writeAtomicUnsafe(storeKey, nextDoc);
        await this.setCacheEntryUnsafe(storeKey, nextDoc);
      } catch (error) {
        this.cache.delete(storeKey);
        throw error;
      }
      return structuredClone(nextDoc);
    });
  }

  /**
   * Realiza una operacion atomica de lectura-modificacion-escritura bajo bloqueo exclusivo.
   * Mantiene el JSON en disco como fuente de verdad e invalida/actualiza el cache tras escribir.
   * @template T
   * @param {keyof typeof STORE_DEFINITIONS} storeKey
   * @param {(doc: object) => Promise<T> | T} updater
   * @returns {Promise<T>}
   */
  async updateStore(storeKey, updater) {
    return this.runLocked(storeKey, async () => {
      try {
        const doc = await this.readDocumentUnsafe(storeKey);
        const result = await updater(doc);
        doc.updatedAt = new Date().toISOString();
        await this.writeAtomicUnsafe(storeKey, doc);
        await this.setCacheEntryUnsafe(storeKey, doc);
        return structuredClone(result);
      } catch (error) {
        this.cache.delete(storeKey);
        throw error;
      }
    });
  }

  // =========================================================================
  // IDEOLOGIES (ideologies.json)
  // =========================================================================

  /**
   * Devuelve todas las ideologias aprobadas.
   * @returns {Promise<object[]>}
   */
  async getAllIdeologies() {
    const doc = await this.readStore('ideologies');
    return doc.items;
  }

  /**
   * Busca una ideologia aprobada por su UUID interno.
   * @param {string} id
   * @returns {Promise<object | null>}
   */
  async findIdeologyById(id) {
    if (!isValidUuid(id)) {
      return null;
    }
    const items = await this.getAllIdeologies();
    return items.find((item) => item.id === id) ?? null;
  }

  /**
   * Busca una ideologia aprobada por nombre (insensible a mayusculas y acentos).
   * @param {string} name
   * @returns {Promise<object | null>}
   */
  async findIdeologyByName(name) {
    const normalized = normalizeName(name);
    if (!normalized) {
      return null;
    }
    const items = await this.getAllIdeologies();
    return items.find((item) => item.normalizedName === normalized) ?? null;
  }

  /**
   * Busca una ideologia por UUID interno o por nombre normalizado.
   * @param {string} query
   * @returns {Promise<object | null>}
   */
  async findIdeologyByIdOrName(query) {
    if (typeof query !== 'string' || query.trim().length === 0) {
      return null;
    }
    const trimmed = query.trim();
    if (isValidUuid(trimmed)) {
      return this.findIdeologyById(trimmed);
    }
    return this.findIdeologyByName(trimmed);
  }

  /**
   * Registra una nueva ideologia aprobada evitando duplicados por ID o nombre normalizado.
   * @param {object} data
   * @returns {Promise<object>}
   */
  async addIdeology(data) {
    return this.updateStore('ideologies', (doc) => {
      const now = new Date().toISOString();
      const entry = {
        id: data.id ?? generateUuid(),
        name: typeof data.name === 'string' ? data.name.trim() : data.name,
        normalizedName: normalizeName(data.name ?? ''),
        category:
          data.category !== undefined && data.category !== null && String(data.category).trim().length > 0
            ? String(data.category).trim()
            : null,
        entryType: data.entryType !== undefined && data.entryType !== null ? data.entryType : 'ideology',
        description: data.description,
        existenceStatus: data.existenceStatus,
        statusExplanation: data.statusExplanation ?? '',
        sources: Array.isArray(data.sources) ? data.sources : [],
        roleColor: data.roleColor,
        roleId: data.roleId ?? null,
        reactionMessageId: data.reactionMessageId ?? null,
        reactionChannelId: data.reactionChannelId ?? null,
        createdBy: data.createdBy,
        createdAt: data.createdAt ?? now,
        updatedAt: now,
        createdByAdmin: Boolean(data.createdByAdmin),
      };

      const validation = validateIdeologyEntry(entry);
      if (!validation.valid) {
        throw new StoreError('VALIDATION_ERROR', `Invalid ideology entry: ${validation.errors.join(' ')}`, {
          errors: validation.errors,
        });
      }

      const duplicate = doc.items.find(
        (item) => item.id === entry.id || item.normalizedName === entry.normalizedName
      );
      if (duplicate) {
        throw new StoreError(
          'DUPLICATE_ENTRY',
          `An ideology with the name "${entry.name}" or ID "${entry.id}" already exists.`,
          { existingId: duplicate.id }
        );
      }

      doc.items.push(entry);
      return entry;
    });
  }

  /**
   * Actualiza campos de una ideologia aprobada identificada por UUID.
   * @param {string} id
   * @param {object} patch
   * @returns {Promise<object>}
   */
  async updateIdeology(id, patch) {
    if (!isValidUuid(id)) {
      throw new StoreError('VALIDATION_ERROR', 'Ideology id must be a valid UUID.');
    }

    return this.updateStore('ideologies', (doc) => {
      const index = doc.items.findIndex((item) => item.id === id);
      if (index === -1) {
        throw new StoreError('NOT_FOUND', `Ideology with ID "${id}" was not found.`);
      }

      const current = doc.items[index];
      const nextName = patch.name !== undefined ? String(patch.name).trim() : current.name;
      const nextCategory =
        patch.category !== undefined
          ? patch.category !== null && String(patch.category).trim().length > 0
            ? String(patch.category).trim()
            : null
          : current.category;
      const updated = {
        ...current,
        ...patch,
        // El UUID interno, la fecha original y la autoria de creacion son inmutables
        id: current.id,
        createdAt: current.createdAt,
        createdBy: current.createdBy,
        createdByAdmin: current.createdByAdmin,
        name: nextName,
        normalizedName: normalizeName(nextName),
        ...(nextCategory !== undefined ? { category: nextCategory } : {}),
        updatedAt: new Date().toISOString(),
      };

      const validation = validateIdeologyEntry(updated);
      if (!validation.valid) {
        throw new StoreError('VALIDATION_ERROR', `Invalid ideology update: ${validation.errors.join(' ')}`, {
          errors: validation.errors,
        });
      }

      const nameConflict = doc.items.find(
        (item, itemIndex) => itemIndex !== index && item.normalizedName === updated.normalizedName
      );
      if (nameConflict) {
        throw new StoreError(
          'DUPLICATE_ENTRY',
          `Another ideology named "${updated.name}" already exists.`,
          { existingId: nameConflict.id }
        );
      }

      doc.items[index] = updated;
      return updated;
    });
  }

  /**
   * Elimina una ideologia aprobada por UUID y devuelve el registro eliminado.
   * @param {string} id
   * @returns {Promise<object>}
   */
  async deleteIdeology(id) {
    if (!isValidUuid(id)) {
      throw new StoreError('VALIDATION_ERROR', 'Ideology id must be a valid UUID.');
    }

    return this.updateStore('ideologies', (doc) => {
      const index = doc.items.findIndex((item) => item.id === id);
      if (index === -1) {
        throw new StoreError('NOT_FOUND', `Ideology with ID "${id}" was not found.`);
      }
      const [removed] = doc.items.splice(index, 1);
      return removed;
    });
  }

  // =========================================================================
  // PENDING PROPOSALS (pending.json)
  // =========================================================================

  /**
   * Devuelve todas las propuestas pendientes de moderacion (opcionalmente filtradas por estado o servidor).
   * @param {{ guildId?: string, status?: string }} [filters]
   * @returns {Promise<object[]>}
   */
  async getAllPending(filters = {}) {
    const doc = await this.readStore('pending');
    return doc.items.filter((item) => {
      if (filters.guildId !== undefined && item.guildId !== filters.guildId) {
        return false;
      }
      if (filters.status !== undefined && item.status !== filters.status) {
        return false;
      }
      return true;
    });
  }

  /**
   * Busca una propuesta pendiente por su UUID.
   * @param {string} id
   * @returns {Promise<object | null>}
   */
  async findPendingById(id) {
    if (!isValidUuid(id)) {
      return null;
    }
    const items = await this.getAllPending();
    return items.find((item) => item.id === id) ?? null;
  }

  /**
   * Busca una propuesta pendiente activa por nombre normalizado y servidor opcional.
   * @param {string} name
   * @param {string | null} [guildId]
   * @returns {Promise<object | null>}
   */
  async findPendingByName(name, guildId = undefined) {
    const normalized = normalizeName(name);
    if (!normalized) {
      return null;
    }
    const items = await this.getAllPending();
    return (
      items.find(
        (item) =>
          item.ideology.normalizedName === normalized &&
          (guildId === undefined || item.guildId === guildId)
      ) ?? null
    );
  }

  /**
   * Agrega una nueva propuesta pendiente evitando duplicados activos en el mismo servidor.
   * @param {object} data
   * @returns {Promise<object>}
   */
  async addPending(data) {
    return this.updateStore('pending', (doc) => {
      const now = new Date().toISOString();
      const rawName = typeof data.ideology?.name === 'string' ? data.ideology.name.trim() : '';

      const entry = {
        id: data.id ?? generateUuid(),
        guildId: data.guildId ?? null,
        ideology: {
          name: rawName,
          normalizedName: normalizeName(rawName),
          ...(data.ideology?.category !== undefined
            ? {
                category:
                  data.ideology.category !== null && String(data.ideology.category).trim().length > 0
                    ? String(data.ideology.category).trim()
                    : null,
              }
            : {}),
          ...(data.ideology?.entryType !== undefined && data.ideology.entryType !== null
            ? { entryType: data.ideology.entryType }
            : {}),
          description: data.ideology?.description ?? '',
          existenceStatus: data.ideology?.existenceStatus ?? null,
          statusExplanation: data.ideology?.statusExplanation ?? '',
          roleColor: data.ideology?.roleColor ?? null,
        },
        authorId: data.authorId,
        authorTag: data.authorTag ?? null,
        analysisResult: data.analysisResult ?? null,
        reviewReasons: Array.isArray(data.reviewReasons) ? data.reviewReasons : [],
        sources: Array.isArray(data.sources) ? data.sources : [],
        moderationMessageId: data.moderationMessageId ?? null,
        moderationChannelId: data.moderationChannelId ?? null,
        status: data.status ?? 'pending',
        createdAt: data.createdAt ?? now,
        updatedAt: now,
      };

      const validation = validatePendingEntry(entry);
      if (!validation.valid) {
        throw new StoreError('VALIDATION_ERROR', `Invalid pending entry: ${validation.errors.join(' ')}`, {
          errors: validation.errors,
        });
      }

      const activeStatuses = new Set(['pending', 'under_review']);
      const duplicate = doc.items.find(
        (item) =>
          item.id === entry.id ||
          (activeStatuses.has(item.status) &&
            item.guildId === entry.guildId &&
            item.ideology.normalizedName === entry.ideology.normalizedName)
      );

      if (duplicate) {
        throw new StoreError(
          'DUPLICATE_ENTRY',
          `A pending proposal for "${entry.ideology.name}" already exists.`,
          { existingId: duplicate.id }
        );
      }

      doc.items.push(entry);
      return entry;
    });
  }

  /**
   * Actualiza una propuesta pendiente existente por UUID.
   * @param {string} id
   * @param {object} patch
   * @returns {Promise<object>}
   */
  async updatePending(id, patch) {
    if (!isValidUuid(id)) {
      throw new StoreError('VALIDATION_ERROR', 'Pending entry id must be a valid UUID.');
    }

    return this.updateStore('pending', (doc) => {
      const index = doc.items.findIndex((item) => item.id === id);
      if (index === -1) {
        throw new StoreError('NOT_FOUND', `Pending entry with ID "${id}" was not found.`);
      }

      const current = doc.items[index];
      const nextIdeology = patch.ideology
        ? {
            ...current.ideology,
            ...patch.ideology,
          }
        : current.ideology;

      if (patch.ideology?.name !== undefined) {
        nextIdeology.name = String(patch.ideology.name).trim();
        nextIdeology.normalizedName = normalizeName(nextIdeology.name);
      }

      const updated = {
        ...current,
        ...patch,
        // Impide reasignar una propuesta a otro servidor o autor por accidente
        id: current.id,
        createdAt: current.createdAt,
        guildId: current.guildId,
        authorId: current.authorId,
        ideology: nextIdeology,
        updatedAt: new Date().toISOString(),
      };

      const validation = validatePendingEntry(updated);
      if (!validation.valid) {
        throw new StoreError('VALIDATION_ERROR', `Invalid pending update: ${validation.errors.join(' ')}`, {
          errors: validation.errors,
        });
      }

      const activeStatuses = new Set(['pending', 'under_review']);
      if (activeStatuses.has(updated.status)) {
        const conflict = doc.items.find(
          (item, itemIndex) =>
            itemIndex !== index &&
            activeStatuses.has(item.status) &&
            item.guildId === updated.guildId &&
            item.ideology.normalizedName === updated.ideology.normalizedName
        );
        if (conflict) {
          throw new StoreError(
            'DUPLICATE_ENTRY',
            `Another active pending proposal for "${updated.ideology.name}" already exists.`,
            { existingId: conflict.id }
          );
        }
      }

      doc.items[index] = updated;
      return updated;
    });
  }

  /**
   * Elimina una propuesta pendiente por UUID.
   * @param {string} id
   * @returns {Promise<object>}
   */
  async deletePending(id) {
    if (!isValidUuid(id)) {
      throw new StoreError('VALIDATION_ERROR', 'Pending entry id must be a valid UUID.');
    }

    return this.updateStore('pending', (doc) => {
      const index = doc.items.findIndex((item) => item.id === id);
      if (index === -1) {
        throw new StoreError('NOT_FOUND', `Pending entry with ID "${id}" was not found.`);
      }
      const [removed] = doc.items.splice(index, 1);
      return removed;
    });
  }

  // =========================================================================
  // GUILD CONFIG (guild-config.json)
  // =========================================================================

  /**
   * Devuelve la configuracion de un servidor especifico o null si no existe.
   * @param {string} guildId
   * @returns {Promise<object | null>}
   */
  async getGuildConfig(guildId) {
    if (!isValidSnowflake(guildId)) {
      return null;
    }
    const doc = await this.readStore('guildConfig');
    return doc.guilds[guildId] ?? null;
  }

  /**
   * Devuelve todas las configuraciones de servidores.
   * @returns {Promise<Record<string, object>>}
   */
  async getAllGuildConfigs() {
    const doc = await this.readStore('guildConfig');
    return doc.guilds;
  }

  /**
   * Crea o actualiza la configuracion de un servidor de forma independiente.
   * @param {string} guildId
   * @param {object} patch
   * @returns {Promise<object>}
   */
  async upsertGuildConfig(guildId, patch) {
    if (!isValidSnowflake(guildId)) {
      throw new StoreError('VALIDATION_ERROR', 'guildId must be a valid Discord snowflake.');
    }

    return this.updateStore('guildConfig', (doc) => {
      const existing = doc.guilds[guildId] ?? {
        guildId,
        moderationChannelId: null,
        reactionChannelId: null,
        adminRoleIds: [],
        updatedAt: new Date().toISOString(),
      };

      const adminRoleIds = Array.isArray(patch.adminRoleIds)
        ? [...new Set(patch.adminRoleIds)]
        : existing.adminRoleIds;

      const updated = {
        ...existing,
        ...patch,
        guildId,
        adminRoleIds,
        updatedAt: new Date().toISOString(),
      };

      const validation = validateGuildConfigEntry(updated);
      if (!validation.valid) {
        throw new StoreError('VALIDATION_ERROR', `Invalid guild config: ${validation.errors.join(' ')}`, {
          errors: validation.errors,
        });
      }

      doc.guilds[guildId] = updated;
      return updated;
    });
  }

  /**
   * Elimina la configuracion almacenada de un servidor.
   * @param {string} guildId
   * @returns {Promise<object | null>}
   */
  async deleteGuildConfig(guildId) {
    if (!isValidSnowflake(guildId)) {
      throw new StoreError('VALIDATION_ERROR', 'guildId must be a valid Discord snowflake.');
    }

    return this.updateStore('guildConfig', (doc) => {
      const removed = doc.guilds[guildId] ?? null;
      if (removed) {
        delete doc.guilds[guildId];
      }
      return removed;
    });
  }

  // =========================================================================
  // AUDIT LOG (audit-log.json)
  // =========================================================================

  /**
   * Consulta registros de auditoria administrativa ordenados del mas reciente al mas antiguo.
   * @param {{ guildId?: string, limit?: number }} [options]
   * @returns {Promise<object[]>}
   */
  async getAuditLogs({ guildId = undefined, limit = 100 } = {}) {
    const doc = await this.readStore('auditLog');
    const filtered = guildId ? doc.items.filter((entry) => entry.guildId === guildId) : doc.items;
    const safeLimit = Math.max(1, Math.min(limit, this.maxAuditEntries));
    return filtered.slice(-safeLimit).reverse();
  }

  /**
   * Registra una operacion administrativa en audit-log.json respetando el limite de retencion.
   * @param {object} data
   * @returns {Promise<object>}
   */
  async addAuditLog(data) {
    return this.updateStore('auditLog', (doc) => {
      const entry = {
        id: data.id ?? generateUuid(),
        guildId: data.guildId ?? null,
        actorId: data.actorId ?? 'system',
        action: data.action,
        targetType: data.targetType ?? 'system',
        targetId: data.targetId ?? null,
        details: isPlainObject(data.details) ? data.details : {},
        createdAt: data.createdAt ?? new Date().toISOString(),
      };

      const validation = validateAuditLogEntry(entry);
      if (!validation.valid) {
        throw new StoreError('VALIDATION_ERROR', `Invalid audit log entry: ${validation.errors.join(' ')}`, {
          errors: validation.errors,
        });
      }

      doc.items.push(entry);

      // Conserva solo los registros mas recientes para evitar crecimiento ilimitado en disco
      if (doc.items.length > this.maxAuditEntries) {
        doc.items = doc.items.slice(-this.maxAuditEntries);
      }

      return entry;
    });
  }

  // =========================================================================
  // PERSISTENT JOBS (jobs.json)
  // =========================================================================

  /**
   * Devuelve tareas persistentes opcionalmente filtradas por estado.
   * @param {{ status?: string | string[] }} [filters]
   * @returns {Promise<object[]>}
   */
  async getAllJobs(filters = {}) {
    const doc = await this.readStore('jobs');
    if (!filters.status) {
      return doc.items;
    }
    const allowedStatuses = Array.isArray(filters.status) ? filters.status : [filters.status];
    return doc.items.filter((job) => allowedStatuses.includes(job.status));
  }

  /**
   * Devuelve las tareas que quedaron en cola o en ejecucion y pueden recuperarse tras un reinicio.
   * @returns {Promise<object[]>}
   */
  async getRecoverableJobs() {
    return this.getAllJobs({ status: ['queued', 'processing'] });
  }

  /**
   * Busca una tarea persistente por su UUID.
   * @param {string} id
   * @returns {Promise<object | null>}
   */
  async findJobById(id) {
    if (!isValidUuid(id)) {
      return null;
    }
    const jobs = await this.getAllJobs();
    return jobs.find((job) => job.id === id) ?? null;
  }

  /**
   * Poda los trabajos terminados mas antiguos de jobs.json sin tocar tareas activas ni recuperables.
   * Aplica primero el limite maxTerminalJobs y luego un resguardo al 90% del limite de tamano de archivo.
   * @param {{ items: object[] }} doc
   * @returns {number} Cantidad de registros eliminados.
   */
  pruneJobsUnsafe(doc) {
    const prunableEntries = [];
    doc.items.forEach((job, index) => {
      if (!isRecoverableOrActiveJob(job)) {
        const ts = Date.parse(job.updatedAt || job.createdAt || '');
        prunableEntries.push({
          index,
          timestamp: Number.isNaN(ts) ? 0 : ts,
        });
      }
    });

    // Ordena del mas antiguo al mas reciente (desempata por orden de insercion)
    prunableEntries.sort((a, b) => a.timestamp - b.timestamp || a.index - b.index);

    const dropIndices = new Set();
    const excessCount = Math.max(0, prunableEntries.length - this.maxTerminalJobs);
    for (let i = 0; i < excessCount; i += 1) {
      dropIndices.add(prunableEntries[i].index);
    }

    if (dropIndices.size > 0) {
      doc.items = doc.items.filter((_, idx) => !dropIndices.has(idx));
    }

    let removed = dropIndices.size;

    // Resguardo adicional por tamano: evita alcanzar maxFileBytes (10 MB por defecto)
    const sizeTarget = Math.floor(this.maxFileBytes * 0.9);
    const measureBytes = () => Buffer.byteLength(`${JSON.stringify(doc, null, 2)}\n`, 'utf8');

    while (measureBytes() > sizeTarget) {
      let oldestPrunableIdx = -1;
      let oldestTs = Infinity;

      for (let i = 0; i < doc.items.length; i += 1) {
        const job = doc.items[i];
        if (isRecoverableOrActiveJob(job)) {
          continue;
        }
        const ts = Date.parse(job.updatedAt || job.createdAt || '');
        const safeTs = Number.isNaN(ts) ? 0 : ts;
        if (safeTs < oldestTs) {
          oldestTs = safeTs;
          oldestPrunableIdx = i;
        }
      }

      if (oldestPrunableIdx === -1) {
        break;
      }

      doc.items.splice(oldestPrunableIdx, 1);
      removed += 1;
    }

    return removed;
  }

  /**
   * Ejecuta manualmente la politica de retencion sobre jobs.json de forma atomica.
   * @returns {Promise<{ removed: number, remaining: number }>}
   */
  async pruneJobs() {
    return this.updateStore('jobs', (doc) => {
      const removed = this.pruneJobsUnsafe(doc);
      return { removed, remaining: doc.items.length };
    });
  }

  /**
   * Registra una nueva tarea persistente en jobs.json.
   * @param {object} data
   * @returns {Promise<object>}
   */
  async addJob(data) {
    return this.updateStore('jobs', (doc) => {
      const now = new Date().toISOString();
      const entry = {
        id: data.id ?? generateUuid(),
        type: data.type,
        status: data.status ?? 'queued',
        payload: isPlainObject(data.payload) ? data.payload : {},
        attempts: data.attempts ?? 0,
        maxAttempts: data.maxAttempts ?? 3,
        lastError: data.lastError ?? null,
        createdAt: data.createdAt ?? now,
        updatedAt: now,
      };

      const validation = validateJobEntry(entry);
      if (!validation.valid) {
        throw new StoreError('VALIDATION_ERROR', `Invalid job entry: ${validation.errors.join(' ')}`, {
          errors: validation.errors,
        });
      }

      if (doc.items.some((job) => job.id === entry.id)) {
        throw new StoreError('DUPLICATE_ENTRY', `A job with ID "${entry.id}" already exists.`);
      }

      doc.items.push(entry);
      this.pruneJobsUnsafe(doc);
      return entry;
    });
  }

  /**
   * Actualiza el estado o informacion de recuperacion de una tarea persistente.
   * @param {string} id
   * @param {object} patch
   * @returns {Promise<object>}
   */
  async updateJob(id, patch) {
    if (!isValidUuid(id)) {
      throw new StoreError('VALIDATION_ERROR', 'Job id must be a valid UUID.');
    }

    return this.updateStore('jobs', (doc) => {
      const index = doc.items.findIndex((job) => job.id === id);
      if (index === -1) {
        throw new StoreError('NOT_FOUND', `Job with ID "${id}" was not found.`);
      }

      const current = doc.items[index];
      const updated = {
        ...current,
        ...patch,
        id: current.id,
        type: current.type,
        createdAt: current.createdAt,
        updatedAt: new Date().toISOString(),
      };

      const validation = validateJobEntry(updated);
      if (!validation.valid) {
        throw new StoreError('VALIDATION_ERROR', `Invalid job update: ${validation.errors.join(' ')}`, {
          errors: validation.errors,
        });
      }

      doc.items[index] = updated;
      if (TERMINAL_JOB_STATUSES.has(updated.status)) {
        this.pruneJobsUnsafe(doc);
      }
      return updated;
    });
  }

  /**
   * Elimina una tarea persistente por UUID.
   * @param {string} id
   * @returns {Promise<object>}
   */
  async deleteJob(id) {
    if (!isValidUuid(id)) {
      throw new StoreError('VALIDATION_ERROR', 'Job id must be a valid UUID.');
    }

    return this.updateStore('jobs', (doc) => {
      const index = doc.items.findIndex((job) => job.id === id);
      if (index === -1) {
        throw new StoreError('NOT_FOUND', `Job with ID "${id}" was not found.`);
      }
      const [removed] = doc.items.splice(index, 1);
      return removed;
    });
  }
}

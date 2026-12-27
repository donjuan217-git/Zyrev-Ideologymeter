import { normalizeName } from '../utils/validators.js';

// Etiquetas en ingles para mostrar el estado de existencia a los usuarios del bot
export const EXISTENCE_STATUS_LABELS = Object.freeze({
  documented: 'Documented',
  online_only: 'Primarily Used Online',
  fictional: 'Fictional',
  unverified: 'Unverified',
});

/**
 * Convierte un codigo interno de estado de existencia en una etiqueta legible en ingles.
 * @param {string | null | undefined} status
 * @returns {string}
 */
export function formatExistenceStatus(status) {
  return EXISTENCE_STATUS_LABELS[status] ?? EXISTENCE_STATUS_LABELS.unverified;
}

/**
 * Comprueba que el servidor tenga configurados tanto el canal de moderacion como el de reaccion.
 * @param {import('../storage/json-store.js').JsonStore} store
 * @param {string} guildId
 * @returns {Promise<{ configured: boolean, missing: string[], guildConfig: object | null }>}
 */
export async function checkRequiredChannelsConfigured(store, guildId) {
  const guildConfig = guildId ? await store.getGuildConfig(guildId) : null;
  const missing = [];

  if (!guildConfig?.moderationChannelId) {
    missing.push('moderation channel');
  }
  if (!guildConfig?.reactionChannelId) {
    missing.push('reaction role channel');
  }

  return {
    configured: missing.length === 0,
    missing,
    guildConfig,
  };
}

/**
 * Devuelve todas las ideologias aprobadas ordenadas alfabeticamente por nombre.
 * @param {import('../storage/json-store.js').JsonStore} store
 * @returns {Promise<object[]>}
 */
export async function getSortedIdeologies(store) {
  const all = await store.getAllIdeologies();
  return all
    .filter((item) => item.deletionStatus !== 'pending_deletion')
    .sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));
}

/**
 * Busca una ideologia aprobada por UUID interno o nombre normalizado.
 * @param {import('../storage/json-store.js').JsonStore} store
 * @param {string} query
 * @returns {Promise<object | null>}
 */
export async function findApprovedIdeology(store, query) {
  return store.findIdeologyByIdOrName(query);
}

/**
 * Verifica si un nombre ya existe como ideologia aprobada o propuesta pendiente activa.
 * @param {import('../storage/json-store.js').JsonStore} store
 * @param {string} name
 * @param {string} guildId
 * @returns {Promise<{ conflict: boolean, type: 'approved' | 'pending' | null, existing: object | null }>}
 */
export async function checkDuplicateName(store, name, guildId) {
  const normalized = normalizeName(name);
  if (!normalized) {
    return { conflict: false, type: null, existing: null };
  }

  const approved = await store.findIdeologyByName(name);
  if (approved) {
    return { conflict: true, type: 'approved', existing: approved };
  }

  const pendingItems = await store.getAllPending({ guildId });
  const activePending = pendingItems.find(
    (entry) =>
      (entry.status === 'pending' || entry.status === 'under_review') &&
      entry.ideology?.normalizedName === normalized
  );
  if (activePending) {
    return { conflict: true, type: 'pending', existing: activePending };
  }

  return { conflict: false, type: null, existing: null };
}

/**
 * Persiste una ideologia aprobada en ideologies.json y devuelve el registro creado.
 * @param {import('../storage/json-store.js').JsonStore} store
 * @param {object} data
 * @returns {Promise<object>}
 */
export async function createApprovedIdeology(store, data) {
  return store.addIdeology(data);
}

/**
 * Asocia los IDs de rol, mensaje y canal de reaccion de Discord a una ideologia ya almacenada.
 * @param {import('../storage/json-store.js').JsonStore} store
 * @param {string} id UUID interno de la ideologia.
 * @param {{ roleId?: string | null, reactionMessageId?: string | null, reactionChannelId?: string | null }} metadata
 * @returns {Promise<object>}
 */
export async function attachDiscordMetadata(store, id, metadata) {
  const patch = {};
  if (metadata.roleId !== undefined) patch.roleId = metadata.roleId;
  if (metadata.reactionMessageId !== undefined) patch.reactionMessageId = metadata.reactionMessageId;
  if (metadata.reactionChannelId !== undefined) patch.reactionChannelId = metadata.reactionChannelId;
  return store.updateIdeology(id, patch);
}

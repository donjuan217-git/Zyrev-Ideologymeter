import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
} from 'discord.js';
import { isValidSnowflake, sanitizeText } from '../utils/validators.js';
import { formatExistenceStatus } from './ideology-service.js';

// Cantidad estricta de ideologias mostradas por pagina
export const ITEMS_PER_PAGE = 3;

/**
 * Calcula los metadatos y el subconjunto exacto de ideologias para la pagina solicitada.
 * @param {object[]} sortedIdeologies
 * @param {number} requestedPage
 * @returns {{ page: number, totalPages: number, totalItems: number, items: object[] }}
 */
export function getPageSlice(sortedIdeologies, requestedPage = 1) {
  const totalItems = Array.isArray(sortedIdeologies) ? sortedIdeologies.length : 0;
  const totalPages = Math.max(1, Math.ceil(totalItems / ITEMS_PER_PAGE));
  const parsed = Number.isInteger(requestedPage) ? requestedPage : 1;
  const page = Math.min(Math.max(1, parsed), totalPages);

  const start = (page - 1) * ITEMS_PER_PAGE;
  const items = totalItems > 0 ? sortedIdeologies.slice(start, start + ITEMS_PER_PAGE) : [];

  return { page, totalPages, totalItems, items };
}

/**
 * Construye el embed de listado mostrando hasta 3 ideologias aprobadas con nombre, descripcion y estado.
 * @param {object[]} sortedIdeologies
 * @param {number} [requestedPage]
 * @returns {{ embed: EmbedBuilder, components: ActionRowBuilder[], page: number, totalPages: number, totalItems: number }}
 */
export function buildListPagePayload({
  ideologies,
  ownerId,
  requestedPage = 1,
}) {
  const { page, totalPages, totalItems, items } = getPageSlice(ideologies, requestedPage);

  if (totalItems === 0) {
    const emptyEmbed = new EmbedBuilder()
      .setColor('#64748B')
      .setTitle('Registered Political Ideologies')
      .setDescription('There are no approved ideologies registered yet. Use `/create` or `!create` to propose one.')
      .setFooter({ text: 'Page 1 of 1 • 0 total ideologies' });

    return {
      embed: emptyEmbed,
      components: [],
      page: 1,
      totalPages: 1,
      totalItems: 0,
    };
  }

  const embed = new EmbedBuilder()
    .setColor('#3B82F6')
    .setTitle('Registered Political Ideologies')
    .setDescription('Approved ideologies sorted alphabetically.')
    .setFooter({
      text: `Page ${page} of ${totalPages} • ${totalItems} total ${totalItems === 1 ? 'ideology' : 'ideologies'}`,
    });

  for (const ideology of items) {
    const statusLabel = formatExistenceStatus(ideology.existenceStatus);
    const description = sanitizeText(ideology.description || 'No description provided.', 800);
    embed.addFields({
      name: sanitizeText(ideology.name, 256),
      value: `${description}\n**Existence Status:** ${statusLabel}`,
      inline: false,
    });
  }

  // Exactamente tres controles: anterior, ir a pagina (modal) y siguiente.
  // Se codifica el propietario y la pagina en customId para sobrevivir reinicios sin consumir memoria.
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`list:prev:${ownerId}:${page}`)
      .setLabel('Previous')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(page <= 1),
    new ButtonBuilder()
      .setCustomId(`list:goto:${ownerId}:${page}`)
      .setLabel(`Page ${page}/${totalPages}`)
      .setStyle(ButtonStyle.Primary)
      .setDisabled(totalPages <= 1),
    new ButtonBuilder()
      .setCustomId(`list:next:${ownerId}:${page}`)
      .setLabel('Next')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(page >= totalPages)
  );

  return {
    embed,
    components: [row],
    page,
    totalPages,
    totalItems,
  };
}

/**
 * Construye el modal de Discord para introducir manualmente un numero de pagina.
 * @param {string} ownerId
 * @param {number} totalPages
 * @returns {ModalBuilder}
 */
export function buildPageJumpModal(ownerId, totalPages) {
  const modal = new ModalBuilder()
    .setCustomId(`list:modal:${ownerId}`)
    .setTitle('Go to Page');

  const input = new TextInputBuilder()
    .setCustomId('page_number')
    .setLabel(`Enter a page number (1 to ${totalPages})`)
    .setStyle(TextInputStyle.Short)
    .setPlaceholder(`1-${totalPages}`)
    .setRequired(true)
    .setMinLength(1)
    .setMaxLength(6);

  modal.addComponents(new ActionRowBuilder().addComponents(input));
  return modal;
}

/**
 * Parsea un customId generado por el paginador de /list.
 * @param {string} customId
 * @returns {{ action: string, ownerId: string, currentPage: number } | null}
 */
export function parseListCustomId(customId) {
  if (typeof customId !== 'string') {
    return null;
  }

  const parts = customId.split(':');
  if (parts[0] !== 'list' || (parts.length !== 3 && parts.length !== 4)) {
    return null;
  }

  const action = parts[1];
  const ownerId = parts[2];

  if (!isValidSnowflake(ownerId) || !['prev', 'goto', 'next', 'modal'].includes(action)) {
    return null;
  }

  if (action === 'modal') {
    if (parts.length !== 3) {
      return null;
    }
    return { action, ownerId, currentPage: 1 };
  }

  if (parts.length !== 4 || !/^\d+$/.test(parts[3])) {
    return null;
  }

  const currentPage = Number.parseInt(parts[3], 10);
  if (!Number.isInteger(currentPage) || currentPage < 1) {
    return null;
  }

  return { action, ownerId, currentPage };
}

/**
 * Valida estrictamente el numero de pagina introducido en el modal.
 * @param {string} rawInput
 * @param {number} totalPages
 * @returns {{ valid: boolean, page?: number, error?: string }}
 */
export function validatePageInput(rawInput, totalPages) {
  const trimmed = String(rawInput || '').trim();
  if (!/^\d+$/.test(trimmed)) {
    return {
      valid: false,
      error: `Please enter a valid whole number between 1 and ${totalPages}.`,
    };
  }

  const page = Number.parseInt(trimmed, 10);
  if (page < 1 || page > totalPages) {
    return {
      valid: false,
      error: `Page number must be between 1 and ${totalPages}.`,
    };
  }

  return { valid: true, page };
}

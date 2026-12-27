import { SlashCommandBuilder } from 'discord.js';
import {
  isExpiredInteractionError,
  safeDeferReply,
  safeRespond,
} from '../../handlers/interaction-handler.js';
import { getSortedIdeologies } from '../../services/ideology-service.js';
import {
  buildListPagePayload,
  buildPageJumpModal,
  getPageSlice,
  parseListCustomId,
  validatePageInput,
} from '../../services/pagination-service.js';
import { logger } from '../../utils/logger.js';

/**
 * Construye la pagina solicitada de ideologias aprobadas usando el servicio compartido.
 * @param {import('../../storage/json-store.js').JsonStore} store
 * @param {string} ownerId
 * @param {number} requestedPage
 */
async function renderListPage(store, ownerId, requestedPage = 1) {
  const sorted = await getSortedIdeologies(store);
  return buildListPagePayload({
    ideologies: sorted,
    ownerId,
    requestedPage,
  });
}

export default {
  data: new SlashCommandBuilder()
    .setName('list')
    .setDescription('List all approved political ideologies with pagination.'),
  prefix: 'list',
  adminOnly: false,
  guildOnly: false,
  checkBotPermissions: false,

  /**
   * Ejecuta /list mostrando la primera pagina en el mismo canal de invocacion.
   */
  async execute(interaction, context) {
    const deferred = await safeDeferReply(interaction);
    if (!deferred && !interaction.replied) {
      return;
    }

    const payload = await renderListPage(context.store, interaction.user.id, 1);
    await safeRespond(interaction, {
      embeds: [payload.embed],
      components: payload.components,
    });
  },

  /**
   * Ejecuta !list compartiendo exactamente la misma logica que /list.
   */
  async executePrefix(message, _args, context) {
    const payload = await renderListPage(context.store, message.author.id, 1);
    await message.reply({
      embeds: [payload.embed],
      components: payload.components,
      allowedMentions: { repliedUser: false },
    });
  },

  /**
   * Gestiona los tres botones de navegacion restringidos al autor del listado.
   */
  async handleButton(interaction, context) {
    const parsed = parseListCustomId(interaction.customId);
    if (!parsed) {
      await safeRespond(interaction, 'This pagination control is no longer valid.', { ephemeral: true });
      return;
    }

    // Restringe la navegacion exclusivamente al usuario que ejecuto el comando
    if (interaction.user.id !== parsed.ownerId) {
      await safeRespond(
        interaction,
        'Only the user who ran this command can navigate these pages.',
        { ephemeral: true }
      );
      return;
    }

    const sorted = await getSortedIdeologies(context.store);
    const { totalPages } = getPageSlice(sorted, parsed.currentPage);

    if (parsed.action === 'goto') {
      const modal = buildPageJumpModal(parsed.ownerId, totalPages);
      try {
        await interaction.showModal(modal);
      } catch (error) {
        if (isExpiredInteractionError(error)) {
          logger.warn('Skipped showModal for expired list interaction.', {
            interactionId: interaction.id,
            code: error.code,
          });
          return;
        }
        throw error;
      }
      return;
    }

    const targetPage = parsed.action === 'prev' ? parsed.currentPage - 1 : parsed.currentPage + 1;
    const payload = buildListPagePayload({
      ideologies: sorted,
      ownerId: parsed.ownerId,
      requestedPage: targetPage,
    });

    try {
      await interaction.update({
        embeds: [payload.embed],
        components: payload.components,
      });
    } catch (error) {
      if (isExpiredInteractionError(error)) {
        logger.warn('Skipped pagination update for expired list interaction.', {
          interactionId: interaction.id,
          code: error.code,
        });
        return;
      }
      if (error?.code === 10008) {
        logger.warn('List message was deleted before pagination update.', {
          interactionId: interaction.id,
          code: error.code,
        });
        await safeRespond(
          interaction,
          'This ideology list message was deleted. Please run `/list` or `!list` again.',
          { ephemeral: true }
        );
        return;
      }
      throw error;
    }
  },

  /**
   * Procesa el modal de salto directo a pagina validando rango entre 1 y la ultima pagina.
   */
  async handleModal(interaction, context) {
    const parsed = parseListCustomId(interaction.customId);
    if (!parsed || parsed.action !== 'modal') {
      await safeRespond(interaction, 'This page navigation form is no longer valid.', { ephemeral: true });
      return;
    }

    if (interaction.user.id !== parsed.ownerId) {
      await safeRespond(
        interaction,
        'Only the user who ran this command can navigate these pages.',
        { ephemeral: true }
      );
      return;
    }

    const sorted = await getSortedIdeologies(context.store);
    const { totalPages } = getPageSlice(sorted, 1);
    const rawValue = interaction.fields.getTextInputValue('page_number');
    const check = validatePageInput(rawValue, totalPages);

    if (!check.valid) {
      await safeRespond(interaction, check.error, { ephemeral: true });
      return;
    }

    const payload = buildListPagePayload({
      ideologies: sorted,
      ownerId: parsed.ownerId,
      requestedPage: check.page,
    });

    try {
      if (interaction.message && typeof interaction.message.edit === 'function') {
        await interaction.update({
          embeds: [payload.embed],
          components: payload.components,
        });
        return;
      }
    } catch (error) {
      if (isExpiredInteractionError(error)) {
        logger.warn('Skipped modal list update for expired interaction.', {
          interactionId: interaction.id,
          code: error.code,
        });
        return;
      }
      logger.warn('Failed to update list message directly from modal; sending fallback reply.', { error });
    }

    await safeRespond(interaction, {
      embeds: [payload.embed],
      components: payload.components,
    });
  },
};

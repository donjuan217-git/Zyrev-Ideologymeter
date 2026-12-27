import { safeDeferReply, safeRespond } from './interaction-handler.js';
import { processModerationDecision } from '../services/moderation-service.js';
import { logger } from '../utils/logger.js';
import { isValidUuid } from '../utils/validators.js';

/**
 * Parsea el customId de los botones de moderacion ("moderation:<approve|reject>:<pendingId>").
 * @param {string} customId
 * @returns {{ action: 'approve' | 'reject', pendingId: string } | null}
 */
export function parseModerationCustomId(customId) {
  if (typeof customId !== 'string') {
    return null;
  }
  const parts = customId.split(':');
  if (parts.length !== 3 || parts[0] !== 'moderation') {
    return null;
  }
  const action = parts[1];
  const pendingId = parts[2];
  if ((action !== 'approve' && action !== 'reject') || !isValidUuid(pendingId)) {
    return null;
  }
  return { action, pendingId };
}

/**
 * Procesa clics en los botones Approve y Reject publicados en el canal de moderacion.
 * @param {import('discord.js').ButtonInteraction} interaction
 * @param {object} context
 */
export async function handleModerationButton(interaction, context) {
  if (!interaction?.inGuild?.() || !interaction.guild) {
    await safeRespond(interaction, 'Moderation actions can only be used inside a server.', {
      ephemeral: true,
    });
    return;
  }

  const parsed = parseModerationCustomId(interaction.customId);
  if (!parsed) {
    await safeRespond(interaction, 'Invalid moderation button action.', { ephemeral: true });
    return;
  }

  const deferred = await safeDeferReply(interaction, { ephemeral: true });
  if (!deferred && !interaction.replied) {
    return;
  }

  try {
    const result = await processModerationDecision({
      action: parsed.action,
      pendingId: parsed.pendingId,
      guild: interaction.guild,
      actorId: interaction.user.id,
      context,
    });

    await safeRespond(interaction, result.message, { ephemeral: true });
  } catch (error) {
    logger.error('Unhandled error while processing moderation button.', {
      customId: interaction.customId,
      actorId: interaction.user.id,
      error,
    });
    await safeRespond(
      interaction,
      'An unexpected error occurred while processing this moderation action.',
      { ephemeral: true }
    );
  }
}

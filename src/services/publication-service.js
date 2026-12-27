import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  PermissionFlagsBits,
} from 'discord.js';
import { checkBotPermissions } from '../utils/admin-check.js';
import { logger, redactSecrets } from '../utils/logger.js';
import { isValidHexColor, isValidHttpUrl, sanitizeText } from '../utils/validators.js';
import { formatExistenceStatus } from './ideology-service.js';

export const REACTION_ROLE_EMOJI = '✅';

/**
 * Escapa caracteres especiales de Markdown en etiquetas de enlaces para evitar formato roto o engañoso.
 * @param {string} rawLabel
 * @param {number} [maxLength]
 * @returns {string}
 */
export function escapeMarkdownLinkLabel(rawLabel, maxLength = 80) {
  const clean = sanitizeText(rawLabel, maxLength).replace(/[\r\n]+/g, ' ');
  return clean.replace(/[\\[\]()*_`~|<>]/g, (ch) => `\\${ch}`);
}

/**
 * Valida y codifica caracteres conflictivos en una URL HTTP/HTTPS antes de incrustarla en un enlace Markdown.
 * @param {unknown} rawUrl
 * @returns {string | null}
 */
export function formatSafeMarkdownUrl(rawUrl) {
  if (typeof rawUrl !== 'string') {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (!isValidHttpUrl(trimmed)) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed
      .toString()
      .replace(/\\/g, '%5C')
      .replace(/\(/g, '%28')
      .replace(/\)/g, '%29')
      .replace(/</g, '%3C')
      .replace(/>/g, '%3E')
      .replace(/\s/g, '%20');
  } catch {
    return null;
  }
}

/**
 * Formatea una lista de fuentes de investigacion respetando el limite de 1024 caracteres de un campo embed.
 * Escapa titulos y valida/codifica URLs para impedir enlaces malformados o protocolos no seguros.
 * @param {Array<string | { title?: string, url?: string }>} sources
 * @returns {string}
 */
export function formatSourcesField(sources) {
  if (!Array.isArray(sources) || sources.length === 0) {
    return 'No external sources available.';
  }

  const lines = [];
  let totalLength = 0;

  for (const source of sources.slice(0, 6)) {
    let line = null;
    if (typeof source === 'string') {
      const safeUrl = formatSafeMarkdownUrl(source);
      if (safeUrl) {
        line = `• <${safeUrl}>`;
      }
    } else if (source && typeof source === 'object') {
      const safeUrl = formatSafeMarkdownUrl(source.url);
      if (safeUrl) {
        const label = escapeMarkdownLinkLabel(source.title || source.url, 80) || 'Source';
        line = `• [${label}](<${safeUrl}>)`;
      }
    }

    if (!line) {
      continue;
    }

    if (totalLength + line.length + 1 > 1000) {
      break;
    }
    lines.push(line);
    totalLength += line.length + 1;
  }

  return lines.length > 0 ? lines.join('\n') : 'No external sources available.';
}

/**
 * Formatea las posibles coincidencias detectadas para mostrarlas al moderador.
 * @param {Array<{ name?: string, reason?: string }>} matches
 * @returns {string}
 */
function formatMatchesField(matches) {
  if (!Array.isArray(matches) || matches.length === 0) {
    return 'No close matches detected.';
  }

  return matches
    .slice(0, 5)
    .map((m) => `• **${sanitizeText(m.name || 'Unknown', 80)}**: ${sanitizeText(m.reason || 'Potential overlap.', 160)}`)
    .join('\n')
    .slice(0, 1000);
}

/**
 * Construye el embed publico del canal Reaction Role para una ideologia aprobada.
 * Deja claramente indicado su estado de existencia y como solicitar el rol.
 * @param {object} ideology
 * @returns {EmbedBuilder}
 */
export function buildReactionRoleEmbed(ideology) {
  const color = isValidHexColor(ideology.roleColor) ? ideology.roleColor : '#3B82F6';
  const statusLabel = formatExistenceStatus(ideology.existenceStatus);
  const explanation =
    sanitizeText(ideology.statusExplanation || '', 1000) ||
    'No additional status explanation provided.';

  const embed = new EmbedBuilder()
    .setColor(color)
    .setTitle(sanitizeText(ideology.name, 256))
    .setDescription(sanitizeText(ideology.description, 4000))
    .addFields(
      { name: 'Existence Status', value: statusLabel, inline: true },
      { name: 'Status Details', value: explanation, inline: false }
    )
    .setFooter({
      text: `React with ${REACTION_ROLE_EMOJI} to claim this role • ID: ${String(ideology.id).slice(0, 8)}`,
    })
    .setTimestamp(ideology.updatedAt ? new Date(ideology.updatedAt) : new Date());

  if (Array.isArray(ideology.sources) && ideology.sources.length > 0) {
    embed.addFields({
      name: 'Research Sources',
      value: formatSourcesField(ideology.sources),
      inline: false,
    });
  }

  return embed;
}

/**
 * Construye el embed de moderacion para una propuesta en estado Pending.
 * Incluye nombre, descripcion, estado de existencia, explicacion, posibles coincidencias, motivo y fuentes.
 * @param {object} pendingEntry
 * @returns {EmbedBuilder}
 */
export function buildModerationEmbed(pendingEntry) {
  const { ideology, analysisResult, reviewReasons, sources, authorId, id } = pendingEntry;
  const color = isValidHexColor(ideology?.roleColor) ? ideology.roleColor : '#F59E0B';
  const statusLabel = formatExistenceStatus(ideology?.existenceStatus);
  const statusExplanation =
    sanitizeText(ideology?.statusExplanation || '', 1000) ||
    'No status explanation available.';

  const checks = analysisResult?.editorialChecks;
  const checksSummary = checks
    ? [
        `Structure: \`${checks.structure}\``,
        `Originality: \`${checks.originality}\``,
        `Consistency: \`${checks.consistency}\``,
        `Server Rules: \`${checks.serverRules}\``,
      ].join('\n')
    : 'Automated checks unavailable.';

  const reasonsText =
    Array.isArray(reviewReasons) && reviewReasons.length > 0
      ? reviewReasons.map((r) => `• ${sanitizeText(r, 200)}`).join('\n').slice(0, 1000)
      : 'Flagged for manual moderator review.';

  const embed = new EmbedBuilder()
    .setColor(color)
    .setTitle(`Pending Review: ${sanitizeText(ideology?.name || 'Unnamed Ideology', 240)}`)
    .setDescription(sanitizeText(ideology?.description || 'No description provided.', 4000))
    .addFields(
      { name: 'Submitted By', value: `<@${authorId}>`, inline: true },
      { name: 'Existence Status', value: statusLabel, inline: true },
      {
        name: 'Duplicate Assessment',
        value: `\`${analysisResult?.duplicateAssessment || 'possible'}\``,
        inline: true,
      },
      { name: 'Status Details', value: statusExplanation, inline: false },
      { name: 'Possible Matches', value: formatMatchesField(analysisResult?.matches), inline: false },
      { name: 'Editorial Checks', value: checksSummary, inline: false },
      { name: 'Review Reasons', value: reasonsText, inline: false },
      { name: 'Research Sources', value: formatSourcesField(sources), inline: false }
    )
    .setFooter({ text: `Proposal ID: ${id}` })
    .setTimestamp(pendingEntry.createdAt ? new Date(pendingEntry.createdAt) : new Date());

  return embed;
}

/**
 * Construye la fila de botones de moderacion (Aprobar / Rechazar).
 * @param {string} pendingId
 * @param {{ disabled?: boolean }} [options]
 * @returns {ActionRowBuilder<ButtonBuilder>}
 */
export function buildModerationActionRow(pendingId, { disabled = false } = {}) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`moderation:approve:${pendingId}`)
      .setLabel('Approve')
      .setStyle(ButtonStyle.Success)
      .setDisabled(disabled),
    new ButtonBuilder()
      .setCustomId(`moderation:reject:${pendingId}`)
      .setLabel('Reject')
      .setStyle(ButtonStyle.Danger)
      .setDisabled(disabled)
  );
}

/**
 * Obtiene un canal de texto valido del servidor y verifica los permisos efectivos del bot.
 * @param {import('discord.js').Guild} guild
 * @param {string} channelId
 * @param {bigint[]} requiredPermissions
 */
async function resolveSendableChannel(guild, channelId, requiredPermissions) {
  if (!guild || !channelId) {
    return { ok: false, channel: null, error: 'Configured channel ID is missing.' };
  }

  const channel = guild.channels.cache.get(channelId) ?? (await guild.channels.fetch(channelId).catch(() => null));
  if (!channel || typeof channel.send !== 'function') {
    return { ok: false, channel: null, error: `Configured channel (${channelId}) was not found or is not a text channel.` };
  }

  const permCheck = checkBotPermissions(guild, channel, requiredPermissions);
  if (!permCheck.ok) {
    return { ok: false, channel: null, error: permCheck.reason };
  }

  return { ok: true, channel, error: null };
}

/**
 * Publica el mensaje de reaccion de rol para una ideologia aprobada y agrega "✅".
 * @param {object} params
 * @param {import('discord.js').Guild} params.guild
 * @param {string} params.channelId
 * @param {object} params.ideology
 * @returns {Promise<{ ok: boolean, messageId: string | null, channelId: string | null, error: string | null }>}
 */
export async function publishReactionRoleMessage({ guild, channelId, ideology }) {
  const resolved = await resolveSendableChannel(guild, channelId, [
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.EmbedLinks,
    PermissionFlagsBits.AddReactions,
  ]);

  if (!resolved.ok) {
    return { ok: false, messageId: null, channelId: null, error: resolved.error };
  }

  try {
    const embed = buildReactionRoleEmbed(ideology);
    const message = await resolved.channel.send({ embeds: [embed] });
    await message.react(REACTION_ROLE_EMOJI);

    return {
      ok: true,
      messageId: message.id,
      channelId: resolved.channel.id,
      error: null,
    };
  } catch (error) {
    logger.error('Failed to publish reaction role embed.', {
      guildId: guild.id,
      channelId,
      ideologyId: ideology.id,
      error,
    });
    return {
      ok: false,
      messageId: null,
      channelId: null,
      error: `Failed to publish reaction role message: ${error?.message || 'unknown Discord error'}.`,
    };
  }
}

/**
 * Actualiza un mensaje de reaccion de rol existente sin recrearlo ni alterar el rol.
 * @param {object} params
 * @param {import('discord.js').Guild} params.guild
 * @param {string} params.channelId
 * @param {string} params.messageId
 * @param {object} params.ideology
 * @returns {Promise<{ ok: boolean, error: string | null }>}
 */
export async function updateReactionRoleMessage({ guild, channelId, messageId, ideology }) {
  if (!guild || !channelId || !messageId) {
    return { ok: false, error: 'Missing guild, channel ID, or reaction message ID.' };
  }

  const resolved = await resolveSendableChannel(guild, channelId, [
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.EmbedLinks,
  ]);
  if (!resolved.ok) {
    return { ok: false, error: resolved.error };
  }

  try {
    const message = await resolved.channel.messages.fetch(messageId);
    const embed = buildReactionRoleEmbed(ideology);
    await message.edit({ embeds: [embed] });
    return { ok: true, error: null };
  } catch (error) {
    logger.error('Failed to update reaction role message.', {
      guildId: guild.id,
      channelId,
      messageId,
      ideologyId: ideology.id,
      error,
    });
    return {
      ok: false,
      error: `Failed to update reaction role message: ${error?.message || 'unknown Discord error'}.`,
    };
  }
}

/**
 * Elimina un mensaje de reaccion de rol existente diferenciando si ya no existia.
 * @param {object} params
 * @param {import('discord.js').Guild} params.guild
 * @param {string} params.channelId
 * @param {string} params.messageId
 * @returns {Promise<{ ok: boolean, alreadyMissing?: boolean, error: string | null }>}
 */
export async function deleteReactionRoleMessage({ guild, channelId, messageId }) {
  if (!guild || !channelId || !messageId) {
    return { ok: true, alreadyMissing: true, error: null };
  }

  let channel;
  try {
    channel =
      guild.channels.cache.get(channelId) ??
      (await guild.channels.fetch(channelId).catch((err) => {
        if (err?.code === 10003) return null;
        throw err;
      }));
  } catch (error) {
    logger.error('Failed to fetch channel before deleting reaction role message.', {
      guildId: guild.id,
      channelId,
      messageId,
      error,
    });
    return {
      ok: false,
      error: `Failed to fetch channel before deleting reaction role message: ${error?.message || 'unknown Discord error'}.`,
    };
  }
  if (!channel || !channel.messages?.fetch) {
    return { ok: true, alreadyMissing: true, error: null };
  }

  try {
    const message = await channel.messages.fetch(messageId).catch((err) => {
      if (err?.code === 10008) return null;
      throw err;
    });

    if (!message) {
      return { ok: true, alreadyMissing: true, error: null };
    }

    await message.delete();
    return { ok: true, alreadyMissing: false, error: null };
  } catch (error) {
    logger.error('Failed to delete reaction role message.', {
      guildId: guild.id,
      channelId,
      messageId,
      error,
    });
    return {
      ok: false,
      error: `Failed to delete reaction role message: ${error?.message || 'unknown Discord error'}.`,
    };
  }
}

/**
 * Publica el embed de moderacion en el canal configurado con botones de aprobacion y rechazo.
 * @param {object} params
 * @param {import('discord.js').Guild} params.guild
 * @param {string} params.channelId
 * @param {object} params.pendingEntry
 * @returns {Promise<{ ok: boolean, messageId: string | null, channelId: string | null, error: string | null }>}
 */
export async function publishModerationMessage({ guild, channelId, pendingEntry }) {
  const resolved = await resolveSendableChannel(guild, channelId, [
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.EmbedLinks,
  ]);

  if (!resolved.ok) {
    return { ok: false, messageId: null, channelId: null, error: resolved.error };
  }

  try {
    const embed = buildModerationEmbed(pendingEntry);
    const row = buildModerationActionRow(pendingEntry.id);
    const message = await resolved.channel.send({ embeds: [embed], components: [row] });

    return {
      ok: true,
      messageId: message.id,
      channelId: resolved.channel.id,
      error: null,
    };
  } catch (error) {
    logger.error('Failed to publish moderation embed.', {
      guildId: guild.id,
      channelId,
      pendingId: pendingEntry.id,
      error,
    });
    return {
      ok: false,
      messageId: null,
      channelId: null,
      error: `Failed to publish moderation message: ${error?.message || 'unknown Discord error'}.`,
    };
  }
}

/**
 * Envia un DM seguro a un usuario de Discord tolerando DMs cerrados (codigo 50007).
 * @param {import('discord.js').User} user
 * @param {string | import('discord.js').MessageCreateOptions} payload
 * @returns {Promise<{ ok: boolean, dmClosed?: boolean, error: string | null }>}
 */
export async function sendSafeDm(user, payload) {
  if (!user || typeof user.send !== 'function') {
    return { ok: false, error: 'Invalid Discord user for direct message.' };
  }

  const normalizedPayload =
    typeof payload === 'string'
      ? redactSecrets(payload)
      : payload && typeof payload === 'object'
        ? {
            ...payload,
            ...(typeof payload.content === 'string' ? { content: redactSecrets(payload.content) } : {}),
            allowedMentions: payload.allowedMentions ?? { parse: [] },
          }
        : payload;

  try {
    await user.send(normalizedPayload);
    return { ok: true, error: null };
  } catch (error) {
    const dmClosed = error?.code === 50007;
    if (!dmClosed) {
      logger.warn('Failed to send DM to user.', {
        userId: user.id,
        code: error?.code ?? null,
        error,
      });
    }
    return {
      ok: false,
      dmClosed,
      error: dmClosed
        ? 'Could not send you a direct message. Please enable DMs from server members and try again.'
        : 'Unable to send direct message right now.',
    };
  }
}

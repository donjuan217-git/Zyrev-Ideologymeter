import {
  ChannelType,
  PermissionFlagsBits,
  SlashCommandBuilder,
} from 'discord.js';
import { safeDeferReply, safeRespond } from '../../handlers/interaction-handler.js';
import { checkBotPermissions, hasAdminPermission } from '../../utils/admin-check.js';
import { isValidSnowflake } from '../../utils/validators.js';

const CHANNEL_TYPE_CHOICES = Object.freeze({
  moderate: {
    field: 'moderationChannelId',
    label: 'Moderate',
    requiredPermissions: [
      PermissionFlagsBits.ViewChannel,
      PermissionFlagsBits.SendMessages,
      PermissionFlagsBits.EmbedLinks,
    ],
  },
  reaction_role: {
    field: 'reactionChannelId',
    label: 'Reaction Role',
    requiredPermissions: [
      PermissionFlagsBits.ViewChannel,
      PermissionFlagsBits.SendMessages,
      PermissionFlagsBits.EmbedLinks,
      PermissionFlagsBits.AddReactions,
    ],
  },
});

/**
 * Normaliza el tipo de canal indicado por prefijo o slash command.
 * @param {string} rawType
 * @returns {'moderate' | 'reaction_role' | null}
 */
export function parseChannelType(rawType) {
  const normalized = String(rawType || '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');

  if (normalized === 'moderate' || normalized === 'moderation') {
    return 'moderate';
  }
  if (normalized === 'reaction_role' || normalized === 'reactionrole' || normalized === 'reaction') {
    return 'reaction_role';
  }
  return null;
}

/**
 * Extrae el ID de canal desde una mencion (<#123...>) o un snowflake sin formato.
 * @param {string} rawChannel
 * @returns {string | null}
 */
export function parseChannelId(rawChannel) {
  const trimmed = String(rawChannel || '').trim();
  const mentionMatch = trimmed.match(/^<#(\d{17,20})>$/);
  if (mentionMatch) {
    return mentionMatch[1];
  }
  if (isValidSnowflake(trimmed)) {
    return trimmed;
  }
  return null;
}

/**
 * Servicio compartido por /set-channel y !setchannel para validar canal, permisos y persistir por servidor.
 * @param {object} params
 */
export async function configureGuildChannel({
  guild,
  actorId,
  rawType,
  channelId,
  context,
}) {
  const guildConfig = await context.store.getGuildConfig(guild.id);
  const member = await guild.members.fetch(actorId).catch(() => null);
  const adminCheck = hasAdminPermission({ member, guildConfig });
  if (!adminCheck.allowed) {
    return { ok: false, message: adminCheck.reason };
  }

  const typeKey = parseChannelType(rawType);
  if (!typeKey) {
    return {
      ok: false,
      message: 'Invalid channel type. Allowed types are `Moderate` and `Reaction Role`.',
    };
  }

  if (!isValidSnowflake(channelId)) {
    return {
      ok: false,
      message: 'Please provide a valid text channel mention or channel ID.',
    };
  }

  const channel = guild.channels.cache.get(channelId) ?? (await guild.channels.fetch(channelId).catch(() => null));
  if (!channel) {
    return {
      ok: false,
      message: `Channel \`${channelId}\` could not be found in this server.`,
    };
  }

  const isSupportedTextChannel =
    channel.type === ChannelType.GuildText ||
    channel.type === ChannelType.GuildAnnouncement ||
    (typeof channel.isTextBased === 'function' && channel.isTextBased() && typeof channel.send === 'function' && !channel.isDMBased?.());

  if (!isSupportedTextChannel) {
    return {
      ok: false,
      message: `Channel <#${channel.id}> is not a supported server text channel.`,
    };
  }

  const typeMeta = CHANNEL_TYPE_CHOICES[typeKey];
  const permCheck = checkBotPermissions(guild, channel, typeMeta.requiredPermissions);
  if (!permCheck.ok) {
    return {
      ok: false,
      message: `Cannot configure <#${channel.id}> as **${typeMeta.label}**: ${permCheck.reason}`,
    };
  }

  await context.store.upsertGuildConfig(guild.id, {
    [typeMeta.field]: channel.id,
  });

  await context.store.addAuditLog({
    guildId: guild.id,
    actorId,
    action: 'CHANNEL_CONFIGURED',
    targetType: 'channel',
    targetId: channel.id,
    details: {
      channelType: typeMeta.label,
      configField: typeMeta.field,
    },
  });

  return {
    ok: true,
    message: `The **${typeMeta.label}** channel has been set to <#${channel.id}>.`,
  };
}

export default {
  data: new SlashCommandBuilder()
    .setName('set-channel')
    .setDescription('Configure the moderation or reaction role channel for this server.')
    .addStringOption((option) =>
      option
        .setName('type')
        .setDescription('The channel purpose to configure.')
        .setRequired(true)
        .addChoices(
          { name: 'Moderate', value: 'moderate' },
          { name: 'Reaction Role', value: 'reaction_role' }
        )
    )
    .addChannelOption((option) =>
      option
        .setName('channel')
        .setDescription('The text channel to assign.')
        .setRequired(true)
        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
    ),
  aliases: ['setchannel'],
  adminOnly: true,
  guildOnly: true,
  checkBotPermissions: false,

  /**
   * Ejecuta /set-channel [type] [channel].
   */
  async execute(interaction, context) {
    const deferred = await safeDeferReply(interaction, { ephemeral: true });
    if (!deferred && !interaction.replied) {
      return;
    }

    const rawType = interaction.options.getString('type', true);
    const channel = interaction.options.getChannel('channel', true);
    const result = await configureGuildChannel({
      guild: interaction.guild,
      actorId: interaction.user.id,
      rawType,
      channelId: channel.id,
      context,
    });

    await safeRespond(interaction, result.message, { ephemeral: true });
  },

  /**
   * Ejecuta !setchannel <Type> <#channel|channelId> admitiendo "Reaction Role" con espacio.
   */
  async executePrefix(message, args, context) {
    if (!Array.isArray(args) || args.length < 2) {
      await message.reply({
        content: `Usage: \`${context.prefix}setchannel <Moderate | Reaction Role> <#channel or channel ID>\``,
        allowedMentions: { repliedUser: false },
      });
      return;
    }

    // Ultimo token = mencion o ID del canal; tokens previos = tipo ("Moderate" o "Reaction Role")
    const rawChannel = args[args.length - 1];
    const rawType = args.slice(0, -1).join(' ');
    const channelId = parseChannelId(rawChannel);

    const result = await configureGuildChannel({
      guild: message.guild,
      actorId: message.author.id,
      rawType,
      channelId,
      context,
    });

    await message.reply({
      content: result.message,
      allowedMentions: { repliedUser: false },
    });
  },
};

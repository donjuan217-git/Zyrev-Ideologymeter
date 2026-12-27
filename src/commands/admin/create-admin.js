import { PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import { safeDeferReply, safeRespond } from '../../handlers/interaction-handler.js';
import { initiateAdminCreateFlow } from '../../services/submission-service.js';
import { LIMITS } from '../../utils/validators.js';

export default {
  data: new SlashCommandBuilder()
    .setName('create-admin')
    .setDescription('Register a political ideology directly without ordinary approval review.')
    .addStringOption((option) =>
      option
        .setName('name')
        .setDescription('The name of the political ideology to register.')
        .setRequired(true)
        .setMaxLength(LIMITS.MAX_NAME_LENGTH)
    ),
  aliases: ['createadmin'],
  adminOnly: true,
  guildOnly: true,
  checkBotPermissions: true,
  // La creacion de roles, embeds y reacciones se valida en los canales configurados al publicar
  requiredBotPermissions: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages],

  /**
   * Ejecuta /create-admin [name] (los permisos admin ya fueron validados por interaction-handler).
   */
  async execute(interaction, context) {
    const deferred = await safeDeferReply(interaction, { ephemeral: true });
    if (!deferred && !interaction.replied) {
      return;
    }

    const ideologyName = interaction.options.getString('name', true);
    const result = await initiateAdminCreateFlow({
      user: interaction.user,
      guildId: interaction.guildId,
      ideologyName,
      context,
    });

    await safeRespond(interaction, result.message, { ephemeral: true });
  },

  /**
   * Ejecuta !createadmin [Name] compartiendo exactamente el mismo servicio que /create-admin.
   */
  async executePrefix(message, _args, context) {
    const ideologyName = context.rawArgs || '';
    if (!ideologyName.trim()) {
      await message.reply({
        content: `Usage: \`${context.prefix}createadmin <Ideology Name>\``,
        allowedMentions: { repliedUser: false },
      });
      return;
    }

    const result = await initiateAdminCreateFlow({
      user: message.author,
      guildId: message.guildId,
      ideologyName,
      context,
    });

    await message.reply({
      content: result.message,
      allowedMentions: { repliedUser: false },
    });
  },
};

import { PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import { safeDeferReply, safeRespond } from '../../handlers/interaction-handler.js';
import { initiateCreateFlow } from '../../services/submission-service.js';
import { LIMITS } from '../../utils/validators.js';

export default {
  data: new SlashCommandBuilder()
    .setName('create')
    .setDescription('Propose a new political ideology via direct message.')
    .addStringOption((option) =>
      option
        .setName('name')
        .setDescription('The name of the political ideology to propose.')
        .setRequired(true)
        .setMaxLength(LIMITS.MAX_NAME_LENGTH)
    ),
  prefix: 'create',
  adminOnly: false,
  guildOnly: true,
  checkBotPermissions: true,
  // La creacion de roles, embeds y reacciones se valida en los canales configurados al publicar
  requiredBotPermissions: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages],

  /**
   * Ejecuta /create [name] difiriendo primero la interaccion para evitar timeouts.
   */
  async execute(interaction, context) {
    const deferred = await safeDeferReply(interaction, { ephemeral: true });
    if (!deferred && !interaction.replied) {
      return;
    }

    const ideologyName = interaction.options.getString('name', true);
    const result = await initiateCreateFlow({
      user: interaction.user,
      guildId: interaction.guildId,
      ideologyName,
      context,
    });

    await safeRespond(interaction, result.message, { ephemeral: true });
  },

  /**
   * Ejecuta !create [Name] compartiendo exactamente el mismo servicio que /create.
   */
  async executePrefix(message, _args, context) {
    const ideologyName = context.rawArgs || '';
    if (!ideologyName.trim()) {
      await message.reply({
        content: `Usage: \`${context.prefix}create <Ideology Name>\``,
        allowedMentions: { repliedUser: false },
      });
      return;
    }

    const result = await initiateCreateFlow({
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

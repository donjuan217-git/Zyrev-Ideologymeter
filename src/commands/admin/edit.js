import { SlashCommandBuilder } from 'discord.js';
import { safeDeferReply, safeRespond } from '../../handlers/interaction-handler.js';
import { initiateEditFlow } from '../../services/editing-service.js';
import { LIMITS } from '../../utils/validators.js';

export default {
  data: new SlashCommandBuilder()
    .setName('edit')
    .setDescription('Edit the description of an existing political ideology via DM.')
    .addStringOption((option) =>
      option
        .setName('name')
        .setDescription('The exact name or internal UUID of the ideology to edit.')
        .setRequired(true)
        .setMaxLength(LIMITS.MAX_NAME_LENGTH)
    ),
  prefix: 'edit',
  adminOnly: true,
  guildOnly: true,
  checkBotPermissions: true,

  /**
   * Ejecuta /edit [name] publicando confirmacion ❌ / ✅ antes de abrir sesion DM.
   */
  async execute(interaction, context) {
    const deferred = await safeDeferReply(interaction, { ephemeral: true });
    if (!deferred && !interaction.replied) {
      return;
    }

    const query = interaction.options.getString('name', true);
    const result = await initiateEditFlow({
      guild: interaction.guild,
      channel: interaction.channel,
      actorId: interaction.user.id,
      query,
      context,
    });

    await safeRespond(interaction, result.message, { ephemeral: true });
  },

  /**
   * Ejecuta !edit [Name] compartiendo exactamente el mismo servicio que /edit.
   */
  async executePrefix(message, _args, context) {
    const query = context.rawArgs || '';
    if (!query.trim()) {
      await message.reply({
        content: `Usage: \`${context.prefix}edit <Ideology Name>\``,
        allowedMentions: { repliedUser: false },
      });
      return;
    }

    const result = await initiateEditFlow({
      guild: message.guild,
      channel: message.channel,
      actorId: message.author.id,
      query,
      context,
    });

    if (!result.ok) {
      await message.reply({
        content: result.message,
        allowedMentions: { repliedUser: false },
      });
    }
  },
};

import { SlashCommandBuilder } from 'discord.js';
import { safeDeferReply, safeRespond } from '../../handlers/interaction-handler.js';
import { initiateDeleteFlow } from '../../services/deletion-service.js';
import { LIMITS } from '../../utils/validators.js';

export default {
  data: new SlashCommandBuilder()
    .setName('delete')
    .setDescription('Delete a registered political ideology after confirmation.')
    .addStringOption((option) =>
      option
        .setName('name')
        .setDescription('The exact name or internal UUID of the ideology to delete.')
        .setRequired(true)
        .setMaxLength(LIMITS.MAX_NAME_LENGTH)
    ),
  prefix: 'delete',
  adminOnly: true,
  guildOnly: true,
  checkBotPermissions: true,

  /**
   * Ejecuta /delete [name] publicando confirmacion ❌ / ✅ por 60 segundos.
   */
  async execute(interaction, context) {
    const deferred = await safeDeferReply(interaction, { ephemeral: true });
    if (!deferred && !interaction.replied) {
      return;
    }

    const query = interaction.options.getString('name', true);
    const result = await initiateDeleteFlow({
      guild: interaction.guild,
      channel: interaction.channel,
      actorId: interaction.user.id,
      query,
      context,
    });

    await safeRespond(interaction, result.message, { ephemeral: true });
  },

  /**
   * Ejecuta !delete [Name] compartiendo exactamente el mismo servicio que /delete.
   */
  async executePrefix(message, _args, context) {
    const query = context.rawArgs || '';
    if (!query.trim()) {
      await message.reply({
        content: `Usage: \`${context.prefix}delete <Ideology Name>\``,
        allowedMentions: { repliedUser: false },
      });
      return;
    }

    const result = await initiateDeleteFlow({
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

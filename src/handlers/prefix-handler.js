import { checkBotPermissions, hasAdminPermission } from '../utils/admin-check.js';
import { logger, redactSecrets } from '../utils/logger.js';

/**
 * Construye un mapa de disparadores por prefijo a partir de los mismos modulos cargados para slash.
 * De esta forma ambos formatos comparten exactamente los mismos servicios internos.
 * @param {import('discord.js').Collection<string, object>} commands
 * @returns {Map<string, object>}
 */
export function buildPrefixCommandMap(commands) {
  const prefixMap = new Map();
  if (!commands) {
    return prefixMap;
  }

  for (const command of commands.values()) {
    if (typeof command.executePrefix !== 'function') {
      continue;
    }

    const triggers = new Set();

    if (typeof command.prefix === 'string' && command.prefix.trim().length > 0) {
      triggers.add(command.prefix.trim().toLowerCase());
    } else if (typeof command.data?.name === 'string') {
      const baseName = command.data.name.trim().toLowerCase();
      triggers.add(baseName);
      // Permite equivalencias sin guiones (ej. create-admin -> createadmin, set-channel -> setchannel)
      triggers.add(baseName.replaceAll('-', ''));
    }

    if (Array.isArray(command.aliases)) {
      for (const alias of command.aliases) {
        if (typeof alias === 'string' && alias.trim().length > 0) {
          triggers.add(alias.trim().toLowerCase());
        }
      }
    }

    for (const trigger of triggers) {
      if (!prefixMap.has(trigger)) {
        prefixMap.set(trigger, command);
      }
    }
  }

  return prefixMap;
}

/**
 * Analiza un mensaje para comprobar si inicia con el prefijo activo y extraer comando y argumentos.
 * @param {string} content
 * @param {string} prefix
 * @returns {{ commandName: string, args: string[], rawArgs: string } | null}
 */
export function parsePrefixMessage(content, prefix) {
  if (typeof content !== 'string' || typeof prefix !== 'string' || prefix.length === 0) {
    return null;
  }

  if (!content.startsWith(prefix)) {
    return null;
  }

  const withoutPrefix = content.slice(prefix.length).trim();
  if (withoutPrefix.length === 0) {
    return null;
  }

  const firstSpaceIndex = withoutPrefix.search(/\s/);
  if (firstSpaceIndex === -1) {
    return {
      commandName: withoutPrefix.toLowerCase(),
      args: [],
      rawArgs: '',
    };
  }

  const commandName = withoutPrefix.slice(0, firstSpaceIndex).toLowerCase();
  const rawArgs = withoutPrefix.slice(firstSpaceIndex).trim();
  const args = rawArgs.length > 0 ? rawArgs.split(/\s+/) : [];

  return {
    commandName,
    args,
    rawArgs,
  };
}

/**
 * Envia una respuesta de texto sin provocar errores si el canal no permite enviar mensajes.
 * @param {import('discord.js').Message} message
 * @param {string} content
 */
async function safeMessageReply(message, content) {
  try {
    await message.reply({
      content: redactSecrets(String(content ?? '')),
      allowedMentions: { parse: [], repliedUser: false },
    });
  } catch (error) {
    logger.warn('Failed to send prefix command reply.', {
      messageId: message.id,
      channelId: message.channelId,
      error,
    });
  }
}

/**
 * Procesa mensajes entrantes tanto en servidores (comandos con prefijo) como en DMs.
 * @param {import('discord.js').Message} message
 * @param {object} context
 * @param {Map<string, object>} context.prefixCommands
 * @param {import('../storage/json-store.js').JsonStore} context.store
 * @param {{ prefix: string }} context.config
 * @param {(message: import('discord.js').Message, context: object) => Promise<boolean>} [context.dmSessionHandler]
 */
export async function handlePrefixMessage(message, context) {
  if (!message) {
    return;
  }

  // Asegura la carga completa cuando el mensaje llega como parcial
  if (message.partial) {
    try {
      await message.fetch();
    } catch (error) {
      logger.warn('Failed to fetch partial message.', {
        messageId: message.id,
        error,
      });
      return;
    }
  }

  if (message.author?.bot || message.webhookId) {
    return;
  }

  const { prefixCommands, store, config, dmSessionHandler } = context;

  // En mensajes directos delega primero al manejador de sesiones DM si existe
  if (!message.guild) {
    if (typeof dmSessionHandler === 'function') {
      try {
        const handled = await dmSessionHandler(message, context);
        if (handled) {
          return;
        }
      } catch (error) {
        logger.error('Error while handling DM session message.', {
          authorId: message.author?.id ?? null,
          error,
        });
        await safeMessageReply(message, 'An unexpected error occurred while processing your direct message.');
        return;
      }
    }
  }

  const guildConfig = message.guildId ? await store.getGuildConfig(message.guildId) : null;
  const activePrefix = guildConfig?.prefix || config?.prefix || '!';
  const parsed = parsePrefixMessage(message.content, activePrefix);

  if (!parsed) {
    return;
  }

  const command = prefixCommands?.get(parsed.commandName);
  if (!command) {
    return;
  }

  if (command.guildOnly !== false && !message.guild) {
    await safeMessageReply(message, 'This command can only be used inside a Discord server.');
    return;
  }

  if (command.adminOnly) {
    const member = message.member ?? (message.guild ? await message.guild.members.fetch(message.author.id).catch(() => null) : null);
    const adminCheck = hasAdminPermission({ member, guildConfig });
    if (!adminCheck.allowed) {
      await safeMessageReply(message, adminCheck.reason);
      return;
    }
  }

  if (message.guild && command.checkBotPermissions !== false) {
    const botCheck = checkBotPermissions(message.guild, message.channel, command.requiredBotPermissions);
    if (!botCheck.ok) {
      await safeMessageReply(message, botCheck.reason);
      return;
    }
  }

  try {
    await command.executePrefix(message, parsed.args, {
      ...context,
      rawArgs: parsed.rawArgs,
      prefix: activePrefix,
      commandName: parsed.commandName,
    });
  } catch (error) {
    logger.error('Unhandled error while executing prefix command.', {
      commandName: parsed.commandName,
      messageId: message.id,
      guildId: message.guildId ?? null,
      error,
    });
    await safeMessageReply(message, 'An unexpected error occurred while executing this command.');
  }
}

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Collection, MessageFlags } from 'discord.js';
import { checkBotPermissions, hasAdminPermission } from '../utils/admin-check.js';
import { logger, redactSecrets } from '../utils/logger.js';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_COMMANDS_DIR = path.resolve(MODULE_DIR, '../commands');

// Codigos de error de la API de Discord para interacciones expiradas o ya respondidas
const EXPIRED_OR_ACKNOWLEDGED_CODES = new Set([10062, 40060]);

/**
 * Cola asincrona secuencial para limitar tareas pesadas (como inferencia de IA)
 * y evitar ejecuciones simultaneas en servidores con recursos limitados.
 */
export class TaskQueue {
  /**
   * @param {object} [options]
   * @param {number} [options.concurrency] Maximo de tareas simultaneas (1 por defecto para Ollama local).
   * @param {number} [options.maxQueueSize] Maximo de tareas esperando en memoria.
   */
  constructor({ concurrency = 1, maxQueueSize = 50 } = {}) {
    this.concurrency = Math.max(1, concurrency);
    this.maxQueueSize = Math.max(1, maxQueueSize);
    this.running = 0;
    this.pending = [];
    this.activeEntries = new Set();
    this.idleWaiters = [];
    this.closing = false;
  }

  /**
   * Indica si la cola ya entro en modo cierre y no acepta ni inicia tareas nuevas.
   * @returns {boolean}
   */
  isClosing() {
    return this.closing;
  }

  /**
   * Cantidad de tareas actualmente en espera.
   * @returns {number}
   */
  get size() {
    return this.pending.length;
  }

  /**
   * Cantidad de tareas actualmente en ejecucion.
   * @returns {number}
   */
  get activeCount() {
    return this.running;
  }

  /**
   * Devuelve las etiquetas de las tareas actualmente en ejecucion.
   * @returns {string[]}
   */
  getActiveLabels() {
    return [...this.activeEntries].map((entry) => entry.label);
  }

  /**
   * Devuelve las etiquetas de las tareas en espera que aun no han comenzado.
   * @returns {string[]}
   */
  getPendingLabels() {
    return this.pending.map((entry) => entry.label);
  }

  /**
   * Notifica a quienes esperan a que las tareas en ejecucion terminen.
   */
  notifyIdleIfDone() {
    if (this.running === 0 && (this.closing || this.pending.length === 0) && this.idleWaiters.length > 0) {
      const waiters = this.idleWaiters.splice(0);
      for (const resolve of waiters) {
        resolve();
      }
    }
  }

  /**
   * Crea un error tipado QUEUE_CLOSING para no marcar trabajos pendientes como fallidos en BD.
   * @param {string} label
   * @returns {Error & { code: string }}
   */
  createClosingError(label) {
    const error = new Error(`Task queue is shutting down; task "${label}" was left for recovery.`);
    error.code = 'QUEUE_CLOSING';
    return error;
  }

  /**
   * Detiene la admision y el arranque de nuevas tareas dejando terminar las que ya estan en ejecucion.
   * @returns {string[]} Etiquetas de tareas no iniciadas que fueron diferidas para recuperacion.
   */
  beginShutdown() {
    this.closing = true;
    const unstarted = this.pending.splice(0);
    const deferredLabels = unstarted.map((entry) => entry.label);

    for (const entry of unstarted) {
      entry.reject(this.createClosingError(entry.label));
    }

    this.notifyIdleIfDone();
    return deferredLabels;
  }

  /**
   * Espera a que finalicen las tareas actualmente en ejecucion respetando un limite temporal.
   * @param {number} [timeoutMs]
   * @returns {Promise<{ drained: boolean, timedOut: boolean, remainingActive: string[] }>}
   */
  async waitForActive(timeoutMs = 10000) {
    if (this.running === 0) {
      return { drained: true, timedOut: false, remainingActive: [] };
    }

    const safeTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 0;
    if (safeTimeoutMs === 0) {
      return {
        drained: false,
        timedOut: true,
        remainingActive: this.getActiveLabels(),
      };
    }

    let timer = null;
    let settled = false;
    return new Promise((resolve) => {
      const finish = (timedOut) => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        resolve({
          drained: !timedOut && this.running === 0,
          timedOut,
          remainingActive: timedOut ? this.getActiveLabels() : [],
        });
      };

      const onIdle = () => finish(false);
      this.idleWaiters.push(onIdle);

      timer = setTimeout(() => {
        const idx = this.idleWaiters.indexOf(onIdle);
        if (idx !== -1) {
          this.idleWaiters.splice(idx, 1);
        }
        finish(true);
      }, safeTimeoutMs);
    });
  }

  /**
   * Encola una tarea asincrona y devuelve una promesa con su resultado.
   * @template T
   * @param {() => Promise<T>} task
   * @param {string} [label]
   * @returns {Promise<T>}
   */
  enqueue(task, label = 'unnamed-task') {
    if (typeof task !== 'function') {
      return Promise.reject(new TypeError('Queued task must be a function.'));
    }

    if (this.closing) {
      return Promise.reject(this.createClosingError(label));
    }

    if (this.pending.length >= this.maxQueueSize) {
      const error = new Error(`Task queue is full (max ${this.maxQueueSize} waiting tasks).`);
      error.code = 'QUEUE_FULL';
      return Promise.reject(error);
    }

    return new Promise((resolve, reject) => {
      this.pending.push({ task, label, resolve, reject });
      // Despacha en el siguiente turno para no bloquear el event loop actual
      queueMicrotask(() => this.drain());
    });
  }

  /**
   * Ejecuta la siguiente tarea disponible respetando el limite de concurrencia.
   */
  drain() {
    while (!this.closing && this.running < this.concurrency && this.pending.length > 0) {
      const entry = this.pending.shift();
      this.running += 1;
      this.activeEntries.add(entry);

      Promise.resolve()
        .then(() => entry.task())
        .then(
          (result) => entry.resolve(result),
          (error) => {
            logger.error(`Queued task "${entry.label}" failed.`, { error });
            entry.reject(error);
          }
        )
        .finally(() => {
          this.activeEntries.delete(entry);
          this.running -= 1;
          this.drain();
          this.notifyIdleIfDone();
        });
    }
    this.notifyIdleIfDone();
  }
}

/**
 * Determina si un error corresponde a una interaccion expirada o ya respondida en Discord.
 * @param {unknown} error
 * @returns {boolean}
 */
export function isExpiredInteractionError(error) {
  if (!error || typeof error !== 'object') {
    return false;
  }
  return EXPIRED_OR_ACKNOWLEDGED_CODES.has(error.code);
}

/**
 * Diferir de forma segura la respuesta de una interaccion slash o modal.
 * Evita responder dos veces y controla errores de expiracion.
 * @param {import('discord.js').RepliableInteraction} interaction
 * @param {{ ephemeral?: boolean }} [options]
 * @returns {Promise<boolean>} true si la interaccion quedo diferida correctamente.
 */
export async function safeDeferReply(interaction, { ephemeral = false } = {}) {
  if (!interaction || interaction.deferred || interaction.replied) {
    return Boolean(interaction?.deferred);
  }

  try {
    const payload = ephemeral ? { flags: MessageFlags.Ephemeral } : {};
    await interaction.deferReply(payload);
    return true;
  } catch (error) {
    if (isExpiredInteractionError(error)) {
      logger.warn('Skipped deferReply because the interaction expired or was already acknowledged.', {
        interactionId: interaction.id,
        code: error.code,
      });
      return false;
    }
    throw error;
  }
}

/**
 * Diferir de forma segura la actualizacion de un componente interactivo (boton o menu).
 * @param {import('discord.js').MessageComponentInteraction} interaction
 * @returns {Promise<boolean>}
 */
export async function safeDeferUpdate(interaction) {
  if (!interaction || interaction.deferred || interaction.replied) {
    return Boolean(interaction?.deferred);
  }

  try {
    await interaction.deferUpdate();
    return true;
  } catch (error) {
    if (isExpiredInteractionError(error)) {
      logger.warn('Skipped deferUpdate because the interaction expired or was already acknowledged.', {
        interactionId: interaction.id,
        code: error.code,
      });
      return false;
    }
    throw error;
  }
}

/**
 * Responde, edita o envia seguimiento a una interaccion sin duplicar respuestas.
 * @param {import('discord.js').RepliableInteraction} interaction
 * @param {string | import('discord.js').InteractionReplyOptions} payload
 * @param {{ ephemeral?: boolean }} [options]
 * @returns {Promise<boolean>}
 */
export async function safeRespond(interaction, payload, { ephemeral = false } = {}) {
  if (!interaction) {
    return false;
  }

  const normalized =
    typeof payload === 'string'
      ? { content: payload }
      : { ...payload };

  if (typeof normalized.content === 'string') {
    normalized.content = redactSecrets(normalized.content);
  }
  if (normalized.allowedMentions === undefined) {
    normalized.allowedMentions = { parse: [] };
  }

  try {
    if (interaction.deferred && !interaction.replied) {
      // editReply no acepta flags efimeros; el caracter efimero se define en deferReply
      const { flags: _ignoredFlags, ephemeral: _ignoredEphemeral, ...editPayload } = normalized;
      await interaction.editReply(editPayload);
      return true;
    }

    if (interaction.replied) {
      if (ephemeral && normalized.flags === undefined) {
        normalized.flags = MessageFlags.Ephemeral;
      }
      await interaction.followUp(normalized);
      return true;
    }

    if (ephemeral && normalized.flags === undefined) {
      normalized.flags = MessageFlags.Ephemeral;
    }
    await interaction.reply(normalized);
    return true;
  } catch (error) {
    if (isExpiredInteractionError(error)) {
      logger.warn('Unable to respond because the interaction expired or was already acknowledged.', {
        interactionId: interaction.id,
        code: error.code,
      });
      return false;
    }

    logger.error('Failed to send interaction response.', {
      interactionId: interaction.id,
      error,
    });
    return false;
  }
}

/**
 * Carga modularmente todos los comandos ubicados en src/commands/public y src/commands/admin.
 * Tolera directorios vacios o inexistentes durante las primeras etapas del proyecto.
 * @param {string} [commandsRootDir]
 * @returns {Promise<{ commands: Collection<string, object>, commandData: object[], loadedCount: number, skipped: string[] }>}
 */
export async function loadCommands(commandsRootDir = DEFAULT_COMMANDS_DIR) {
  const commands = new Collection();
  const commandData = [];
  const skipped = [];
  const categories = [
    { dir: 'public', defaultAdminOnly: false },
    { dir: 'admin', defaultAdminOnly: true },
  ];

  for (const category of categories) {
    const categoryDir = path.join(commandsRootDir, category.dir);
    let entries;

    try {
      entries = await fs.readdir(categoryDir, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') {
        continue;
      }
      throw error;
    }

    const jsFiles = entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
      .map((entry) => entry.name)
      .sort();

    for (const filename of jsFiles) {
      const fullPath = path.join(categoryDir, filename);
      const moduleUrl = pathToFileURL(fullPath).href;

      try {
        const imported = await import(moduleUrl);
        const command = imported.default ?? imported.command ?? imported;

        if (!command?.data?.name || typeof command.execute !== 'function') {
          skipped.push(`${category.dir}/${filename}`);
          logger.warn(`Skipped command file missing required exports (data.name, execute): ${category.dir}/${filename}`);
          continue;
        }

        const normalizedCommand = {
          ...command,
          category: category.dir,
          adminOnly: typeof command.adminOnly === 'boolean' ? command.adminOnly : category.defaultAdminOnly,
        };

        if (commands.has(normalizedCommand.data.name)) {
          skipped.push(`${category.dir}/${filename}`);
          logger.warn(`Duplicate command name "${normalizedCommand.data.name}" skipped: ${category.dir}/${filename}`);
          continue;
        }

        commands.set(normalizedCommand.data.name, normalizedCommand);
        if (typeof normalizedCommand.data.toJSON === 'function') {
          commandData.push(normalizedCommand.data.toJSON());
        } else {
          commandData.push(normalizedCommand.data);
        }
      } catch (error) {
        skipped.push(`${category.dir}/${filename}`);
        logger.error(`Failed to load command module: ${category.dir}/${filename}`, { error });
      }
    }
  }

  return {
    commands,
    commandData,
    loadedCount: commands.size,
    skipped,
  };
}

/**
 * Busca el comando o handler correspondiente a un customId con formato "<clave>:<accion>".
 * @param {string} customId
 * @param {Collection<string, object>} commands
 * @param {Map<string, Function>} [registry]
 * @returns {{ handler?: Function, command?: object }}
 */
function resolveComponentTarget(customId, commands, registry) {
  if (typeof customId !== 'string' || customId.length === 0) {
    return {};
  }

  const namespace = customId.split(':')[0];

  if (registry instanceof Map) {
    if (registry.has(customId)) {
      return { handler: registry.get(customId) };
    }
    if (registry.has(namespace)) {
      return { handler: registry.get(namespace) };
    }
  }

  if (commands?.has(namespace)) {
    return { command: commands.get(namespace) };
  }

  return {};
}

/**
 * Procesa cualquier interaccion entrante de Discord (slash, botones, modales, menus o autocompletado).
 * @param {import('discord.js').Interaction} interaction
 * @param {object} context
 * @param {Collection<string, object>} context.commands
 * @param {import('../storage/json-store.js').JsonStore} context.store
 * @param {TaskQueue} context.aiQueue
 * @param {Map<string, Function>} [context.buttonHandlers]
 * @param {Map<string, Function>} [context.modalHandlers]
 * @param {Map<string, Function>} [context.selectMenuHandlers]
 */
export async function handleInteraction(interaction, context) {
  const { commands, store, buttonHandlers, modalHandlers, selectMenuHandlers } = context;

  try {
    // 1. Comandos slash
    if (interaction.isChatInputCommand()) {
      const command = commands?.get(interaction.commandName);
      if (!command) {
        await safeRespond(interaction, 'This command is not currently available.', { ephemeral: true });
        return;
      }

      if (command.guildOnly !== false && !interaction.inGuild()) {
        await safeRespond(interaction, 'This command can only be used inside a Discord server.', {
          ephemeral: true,
        });
        return;
      }

      if (command.adminOnly) {
        const guildConfig = interaction.guildId ? await store.getGuildConfig(interaction.guildId) : null;
        const adminCheck = hasAdminPermission({ member: interaction.member, guildConfig });
        if (!adminCheck.allowed) {
          await safeRespond(interaction, adminCheck.reason, { ephemeral: true });
          return;
        }
      }

      if (interaction.inGuild() && command.checkBotPermissions !== false) {
        const botCheck = checkBotPermissions(interaction.guild, interaction.channel, command.requiredBotPermissions);
        if (!botCheck.ok) {
          await safeRespond(interaction, botCheck.reason, { ephemeral: true });
          return;
        }
      }

      await command.execute(interaction, context);
      return;
    }

    // 2. Autocompletado
    if (interaction.isAutocomplete()) {
      const command = commands?.get(interaction.commandName);
      if (command && typeof command.handleAutocomplete === 'function') {
        await command.handleAutocomplete(interaction, context);
      }
      return;
    }

    // 3. Botones
    if (interaction.isButton()) {
      const { handler, command } = resolveComponentTarget(interaction.customId, commands, buttonHandlers);
      if (handler) {
        await handler(interaction, context);
        return;
      }
      if (command && typeof command.handleButton === 'function') {
        await command.handleButton(interaction, context);
        return;
      }

      await safeRespond(interaction, 'This button action is no longer available.', { ephemeral: true });
      return;
    }

    // 4. Modales
    if (interaction.isModalSubmit()) {
      const { handler, command } = resolveComponentTarget(interaction.customId, commands, modalHandlers);
      if (handler) {
        await handler(interaction, context);
        return;
      }
      if (command && typeof command.handleModal === 'function') {
        await command.handleModal(interaction, context);
        return;
      }

      await safeRespond(interaction, 'This form submission is no longer available.', { ephemeral: true });
      return;
    }

    // 5. Menus desplegables
    if (interaction.isStringSelectMenu()) {
      const { handler, command } = resolveComponentTarget(interaction.customId, commands, selectMenuHandlers);
      if (handler) {
        await handler(interaction, context);
        return;
      }
      if (command && typeof command.handleSelectMenu === 'function') {
        await command.handleSelectMenu(interaction, context);
        return;
      }

      await safeRespond(interaction, 'This menu selection is no longer available.', { ephemeral: true });
    }
  } catch (error) {
    if (isExpiredInteractionError(error)) {
      logger.warn('Interaction expired before processing finished.', {
        interactionId: interaction.id,
        type: interaction.type,
        code: error.code,
      });
      return;
    }

    logger.error('Unhandled error while processing interaction.', {
      interactionId: interaction.id,
      commandName: interaction.commandName ?? null,
      customId: interaction.customId ?? null,
      error,
    });

    if (interaction.isRepliable()) {
      await safeRespond(interaction, 'An unexpected error occurred while processing your request.', {
        ephemeral: true,
      });
    }
  }
}

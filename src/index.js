import 'dotenv/config';
import { pathToFileURL } from 'node:url';
import { Client, Events, GatewayIntentBits, Partials } from 'discord.js';
import {
  handleDmSessionMessage,
  restorePersistedDmSessions,
} from './handlers/dm-session-handler.js';
import {
  TaskQueue,
  handleInteraction,
  loadCommands,
} from './handlers/interaction-handler.js';
import { handleModerationButton } from './handlers/moderation-handler.js';
import { buildPrefixCommandMap, handlePrefixMessage } from './handlers/prefix-handler.js';
import {
  handleReactionAdd,
  handleReactionRemove,
  restorePendingConfirmations,
} from './handlers/reaction-handler.js';
import { IdeologyEvaluator } from './services/ai/evaluator.js';
import { OllamaClient } from './services/ai/ollama-client.js';
import { WebResearchClient } from './services/ai/web-research.js';
import {
  recoverIncompleteDeletions,
  registerDeletionConfirmationHandlers,
} from './services/deletion-service.js';
import {
  registerEditingConfirmationHandlers,
  submitAdminEditProposal,
} from './services/editing-service.js';
import { recoverIncompleteModerationJobs } from './services/moderation-service.js';
import {
  recoverAdminQueuedJobs,
  recoverQueuedEvaluationJobs,
  submitAdminCreateProposal,
  submitIdeologyProposal,
} from './services/submission-service.js';
import { JsonStore } from './storage/json-store.js';
import { logger } from './utils/logger.js';
import { validateEnvironment } from './utils/validators.js';

/**
 * Crea el cliente de Discord con los intents y partials requeridos por el proyecto.
 * Nota: MessageContent debe habilitarse manualmente en el Discord Developer Portal.
 * @returns {Client}
 */
export function createDiscordClient() {
  return new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.DirectMessages,
      GatewayIntentBits.GuildMessageReactions,
      GatewayIntentBits.MessageContent,
    ],
    partials: [
      Partials.Channel,
      Partials.Message,
      Partials.Reaction,
      Partials.User,
    ],
  });
}

/**
 * Carga completa de objetos parciales en eventos de reaccion y delega al handler registrado.
 * @param {import('discord.js').MessageReaction | import('discord.js').PartialMessageReaction} reaction
 * @param {import('discord.js').User | import('discord.js').PartialUser} user
 * @param {'add' | 'remove'} action
 * @param {object} context
 */
export async function handleReactionEvent(reaction, user, action, context) {
  try {
    if (!reaction || !user) {
      return;
    }

    // Resuelve primero el usuario si llego como parcial para descartar bots correctamente
    const resolvedUser = user.partial ? await user.fetch() : user;
    if (resolvedUser.bot) {
      return;
    }

    const resolvedReaction = reaction.partial ? await reaction.fetch() : reaction;
    if (resolvedReaction.message?.partial) {
      await resolvedReaction.message.fetch();
    }

    const reactionHandlers = context.reactionHandlers ?? {};
    const handler = action === 'add' ? reactionHandlers.onAdd : reactionHandlers.onRemove;

    if (typeof handler === 'function') {
      await handler(resolvedReaction, resolvedUser, context);
      return;
    }

    logger.debug(`Reaction "${action}" received with no active handler registered.`, {
      emoji: resolvedReaction.emoji?.name ?? resolvedReaction.emoji?.id ?? 'unknown',
      messageId: resolvedReaction.message?.id ?? null,
      userId: resolvedUser.id,
    });
  } catch (error) {
    logger.error(`Error while processing message reaction (${action}).`, {
      messageId: reaction?.message?.id ?? null,
      userId: user?.id ?? null,
      error,
    });
  }
}

/**
 * Construye el contexto compartido de servicios, almacenamiento, colas y comandos del bot.
 * @param {object} options
 * @param {object} options.config
 * @param {JsonStore} options.store
 * @param {import('discord.js').Collection<string, object>} options.commands
 * @param {TaskQueue} [options.aiQueue] Cola para flujos completos de evaluacion/registro/edicion.
 * @param {TaskQueue} [options.ollamaQueue] Cola independiente exclusiva para inferencias de Ollama local.
 */
export function createBotContext({
  config,
  store,
  commands,
  aiQueue = null,
  ollamaQueue = null,
  ollamaClient = null,
  webResearchClient = null,
  evaluator = null,
}) {
  // Cola de flujos de trabajo (evita mezclar operaciones completas con la cola interna de inferencia)
  const effectiveJobQueue =
    aiQueue ??
    new TaskQueue({
      concurrency: 1,
      maxQueueSize: 50,
    });

  // Cola dedicada exclusivamente a llamadas HTTP POST /chat hacia Ollama local (limite estricto: concurrencia 1)
  if (ollamaQueue && ollamaQueue.concurrency > 1) {
    throw new Error(
      `Ollama queue concurrency must not exceed 1 (received ${ollamaQueue.concurrency}).`
    );
  }

  if (config?.ollamaConcurrency !== undefined && config.ollamaConcurrency !== 1) {
    logger.warn('Clamping config.ollamaConcurrency to safe maximum of 1 for local Ollama inference.', {
      requestedConcurrency: config.ollamaConcurrency,
    });
  }

  const effectiveOllamaQueue =
    ollamaQueue ??
    new TaskQueue({
      concurrency: 1,
      maxQueueSize: 50,
    });

  const resolvedOllamaClient =
    ollamaClient ??
    (config?.ollamaLocalUrl
      ? new OllamaClient({
          baseUrl: config.ollamaLocalUrl,
          model: config.ollamaModel,
          contextLength: config.ollamaContextLength,
          maxOutputTokens: config.ollamaMaxOutputTokens,
          timeoutMs: config.ollamaTimeoutMs,
          keepAlive: config.ollamaKeepAlive,
          maxRetries: config.ollamaMaxRetries,
          concurrency: 1,
          queue: effectiveOllamaQueue,
        })
      : null);

  // Impide reintroducir accidentalmente el interbloqueo o superar la concurrencia maxima de inferencia local
  if (resolvedOllamaClient && resolvedOllamaClient.queue === effectiveJobQueue) {
    throw new Error(
      'OllamaClient queue must be a separate TaskQueue instance from context.aiQueue to prevent deadlocks.'
    );
  }

  if (resolvedOllamaClient?.queue && resolvedOllamaClient.queue.concurrency > 1) {
    throw new Error(
      `OllamaClient queue concurrency must not exceed 1 (received ${resolvedOllamaClient.queue.concurrency}).`
    );
  }

  const resolvedWebResearchClient =
    webResearchClient ??
    (config?.ollamaCloudBaseUrl
      ? new WebResearchClient({
          cloudBaseUrl: config.ollamaCloudBaseUrl,
          maxQueries: config.webSearchMaxQueries,
          resultsPerQuery: config.webSearchResultsPerQuery,
          maxFetchPages: config.webFetchMaxPages,
          timeoutMs: config.webResearchTimeoutMs,
        })
      : null);

  const resolvedEvaluator =
    evaluator ??
    (resolvedOllamaClient
      ? new IdeologyEvaluator({
          ollamaClient: resolvedOllamaClient,
          webResearchClient: resolvedWebResearchClient,
        })
      : null);

  registerDeletionConfirmationHandlers();
  registerEditingConfirmationHandlers();

  const buttonHandlers = new Map([['moderation', handleModerationButton]]);

  return {
    config,
    store,
    commands,
    prefixCommands: buildPrefixCommandMap(commands),
    aiQueue: effectiveJobQueue,
    ollamaQueue: resolvedOllamaClient?.queue ?? effectiveOllamaQueue,
    ollamaClient: resolvedOllamaClient,
    webResearchClient: resolvedWebResearchClient,
    evaluator: resolvedEvaluator,
    // Registros extensibles para botones, modales, menus, sesiones DM y reacciones
    buttonHandlers,
    modalHandlers: new Map(),
    selectMenuHandlers: new Map(),
    reactionHandlers: {
      onAdd: handleReactionAdd,
      onRemove: handleReactionRemove,
    },
    dmSessionHandler: handleDmSessionMessage,
    onCreateSubmission: submitIdeologyProposal,
    onAdminCreateSubmission: submitAdminCreateProposal,
    onAdminEditSubmission: submitAdminEditProposal,
  };
}

/**
 * Registra los listeners principales de Discord sobre la instancia de Client.
 * @param {Client} client
 * @param {object} context
 */
export function registerClientEvents(client, context) {
  client.once(Events.ClientReady, (readyClient) => {
    logger.info(`Bot logged in as ${readyClient.user.tag}.`, {
      guilds: readyClient.guilds.cache.size,
      slashCommands: context.commands.size,
      prefixTriggers: context.prefixCommands.size,
      defaultPrefix: context.config.prefix,
      ollamaModel: context.config.ollamaModel,
      ollamaContextLength: context.config.ollamaContextLength,
    });

    // Recupera sesiones DM, confirmaciones, evaluaciones y operaciones administrativas interrumpidas
    void (async () => {
      try {
        const restoredSessions = await restorePersistedDmSessions(context);
        const restoredConfirmations = await restorePendingConfirmations(context);
        const recoveredJobs = await recoverQueuedEvaluationJobs(context);
        const recoveredAdminJobs = await recoverAdminQueuedJobs(context);
        const recoveredDeletions = await recoverIncompleteDeletions(context);
        const recoveredModerations = await recoverIncompleteModerationJobs(context);

        if (
          restoredSessions > 0 ||
          restoredConfirmations > 0 ||
          recoveredJobs > 0 ||
          recoveredAdminJobs > 0 ||
          recoveredDeletions > 0 ||
          recoveredModerations > 0
        ) {
          logger.info('Recovered persisted tasks after startup.', {
            restoredDmSessions: restoredSessions,
            restoredConfirmations,
            recoveredEvaluationJobs: recoveredJobs,
            recoveredAdminJobs,
            recoveredDeletions,
            recoveredModerations,
          });
        }
      } catch (error) {
        logger.error('Failed to recover persisted sessions or jobs on ready.', { error });
      }
    })();
  });

  client.on(Events.InteractionCreate, (interaction) => {
    if (context.shuttingDown) return;
    void handleInteraction(interaction, context);
  });

  client.on(Events.MessageCreate, (message) => {
    if (context.shuttingDown) return;
    void handlePrefixMessage(message, context);
  });

  client.on(Events.MessageReactionAdd, (reaction, user) => {
    if (context.shuttingDown) return;
    void handleReactionEvent(reaction, user, 'add', context);
  });

  client.on(Events.MessageReactionRemove, (reaction, user) => {
    if (context.shuttingDown) return;
    void handleReactionEvent(reaction, user, 'remove', context);
  });

  client.on(Events.Error, (error) => {
    logger.error('Discord client error.', { error });
  });

  client.on(Events.Warn, (warning) => {
    logger.warn('Discord client warning.', { warning });
  });
}

// Limites inferiores a TimeoutStopSec=20 en discordbot.service (max 10s drenado + 5s destroy = 15s)
export const DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS = 10000;
export const DEFAULT_SHUTDOWN_DESTROY_TIMEOUT_MS = 5000;
export const DEFAULT_SHUTDOWN_TIMEOUT_MS =
  DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS + DEFAULT_SHUTDOWN_DESTROY_TIMEOUT_MS;

/**
 * Crea un controlador de cierre ordenado, idempotente y acotado por tiempo reutilizado por
 * señales del sistema (SIGINT/SIGTERM) y excepciones no controladas (uncaughtException).
 * Secuencia: bloquear nuevos eventos/trabajos -> drenar aiQueue (manteniendo ollamaQueue y
 * Discord abiertos para tareas activas) -> drenar ollamaQueue -> esperar escrituras JSON ->
 * destruir cliente Discord -> salir con codigo coherente.
 * @param {object} [options]
 * @param {import('discord.js').Client | null} [options.client]
 * @param {object | null} [options.context]
 * @param {import('./handlers/interaction-handler.js').TaskQueue | null} [options.aiQueue]
 * @param {import('./handlers/interaction-handler.js').TaskQueue | null} [options.ollamaQueue]
 * @param {import('./storage/json-store.js').JsonStore | null} [options.store]
 * @param {typeof logger} [options.log]
 * @param {(code: number) => void} [options.exit]
 * @param {number} [options.drainTimeoutMs]
 * @param {number} [options.destroyTimeoutMs]
 * @param {number} [options.timeoutMs]
 */
export function createShutdownController({
  client = null,
  context = null,
  aiQueue = context?.aiQueue ?? null,
  ollamaQueue = context?.ollamaQueue ?? null,
  store = context?.store ?? null,
  log = logger,
  exit = (code) => {
    process.exitCode = code;
    process.exit(code);
  },
  drainTimeoutMs = undefined,
  destroyTimeoutMs = undefined,
  timeoutMs = undefined,
} = {}) {
  let shuttingDown = false;
  let exitCalled = false;
  let shutdownPromise = null;
  let currentExitCode = 0;
  let overallTimer = null;

  const safeLog = (level, message, meta) => {
    try {
      log?.[level]?.(message, meta);
    } catch {
      // Evita ciclos infinitos si el logger falla durante un cierre critico
    }
  };

  const clearOverallTimer = () => {
    if (overallTimer) {
      clearTimeout(overallTimer);
      overallTimer = null;
    }
  };

  const finishExit = (code) => {
    if (exitCalled) {
      return;
    }
    exitCalled = true;
    clearOverallTimer();
    try {
      exit(code);
    } catch {
      // Evita excepciones recursivas si el callback de salida falla
    }
  };

  const stopAcceptingEvents = () => {
    if (context) {
      context.shuttingDown = true;
    }
    if (!client) {
      return;
    }

    // Retira de forma sincrona listeners de comandos y reacciones manteniendo el manejo de errores
    const eventsToDetach = [
      Events.InteractionCreate,
      Events.MessageCreate,
      Events.MessageReactionAdd,
      Events.MessageReactionRemove,
    ];

    for (const eventName of eventsToDetach) {
      try {
        if (typeof client.removeAllListeners === 'function') {
          client.removeAllListeners(eventName);
        }
      } catch (error) {
        safeLog('error', `Failed to detach listener for ${eventName} during shutdown.`, { error });
      }
    }
  };

  const beginQueueShutdown = (queue, queueName) => {
    if (!queue || typeof queue.beginShutdown !== 'function') {
      return [];
    }
    try {
      const deferred = queue.beginShutdown() ?? [];
      if (deferred.length > 0) {
        safeLog('info', `Deferred ${deferred.length} unstarted task(s) in ${queueName} for restart recovery.`, {
          queue: queueName,
          deferredTasks: deferred,
        });
      }
      return deferred;
    } catch (error) {
      currentExitCode = currentExitCode !== 0 ? currentExitCode : 1;
      safeLog('error', `Error while stopping ${queueName} during shutdown.`, {
        queue: queueName,
        error,
      });
      return [];
    }
  };

  const waitQueueActive = async (queue, queueName, maxWaitMs) => {
    if (!queue || typeof queue.waitForActive !== 'function') {
      return { drained: true, timedOut: false, remainingActive: [] };
    }
    try {
      const result = await queue.waitForActive(Math.max(0, maxWaitMs));
      if (result?.timedOut) {
        currentExitCode = currentExitCode !== 0 ? currentExitCode : 1;
        safeLog('error', `Shutdown drain timed out for ${queueName}; incomplete tasks remain persisted for recovery.`, {
          queue: queueName,
          remainingActive: result.remainingActive ?? [],
        });
      }
      return result;
    } catch (error) {
      currentExitCode = currentExitCode !== 0 ? currentExitCode : 1;
      safeLog('error', `Error while draining ${queueName} during shutdown.`, {
        queue: queueName,
        error,
      });
      return {
        drained: false,
        timedOut: false,
        remainingActive: typeof queue.getActiveLabels === 'function' ? queue.getActiveLabels() : [],
      };
    }
  };

  const waitStoreWrites = async (maxWaitMs) => {
    if (!store || typeof store.waitForIdle !== 'function') {
      return { drained: true, timedOut: false };
    }
    if (maxWaitMs <= 0) {
      return { drained: false, timedOut: true };
    }

    let timer = null;
    try {
      const outcome = await Promise.race([
        store.waitForIdle().then(() => 'drained'),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve('timeout'), maxWaitMs);
        }),
      ]);
      if (outcome === 'timeout') {
        currentExitCode = currentExitCode !== 0 ? currentExitCode : 1;
        safeLog('error', 'Timed out waiting for pending JSON storage operations during shutdown.');
        return { drained: false, timedOut: true };
      }
      return { drained: true, timedOut: false };
    } catch (error) {
      currentExitCode = currentExitCode !== 0 ? currentExitCode : 1;
      safeLog('error', 'Error while flushing pending JSON storage operations during shutdown.', {
        error,
      });
      return { drained: false, timedOut: false };
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  };

  const destroyClientWithTimeout = async (reason, maxWaitMs) => {
    if (!client || typeof client.destroy !== 'function') {
      return;
    }
    if (maxWaitMs <= 0) {
      currentExitCode = currentExitCode !== 0 ? currentExitCode : 1;
      safeLog('error', 'Skipped Discord client destroy wait because shutdown timeout was already exhausted.', {
        reason,
      });
      return;
    }

    let timer = null;
    try {
      const outcome = await Promise.race([
        Promise.resolve().then(() => client.destroy()).then(() => 'destroyed'),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve('timeout'), maxWaitMs);
        }),
      ]);
      if (outcome === 'timeout') {
        currentExitCode = currentExitCode !== 0 ? currentExitCode : 1;
        safeLog('error', `Graceful shutdown timed out after ${maxWaitMs} ms while destroying Discord client.`, {
          reason,
        });
      }
    } catch (error) {
      currentExitCode = currentExitCode !== 0 ? currentExitCode : 1;
      safeLog('error', 'Error while destroying Discord client during shutdown.', {
        reason,
        error,
      });
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  };

  const shutdown = (reason, { exitCode = 0, drain = true } = {}) => {
    // Si ocurre un fallo grave durante un cierre normal, preserva un codigo distinto de cero
    if (exitCode !== 0 && currentExitCode === 0) {
      currentExitCode = exitCode;
    }

    if (shuttingDown) {
      return shutdownPromise;
    }

    shuttingDown = true;
    if (exitCode === 0) {
      currentExitCode = 0;
    }

    const shouldDrain = Boolean(drain);
    const effectiveDestroyTimeoutMs =
      Number.isFinite(destroyTimeoutMs) && destroyTimeoutMs >= 0
        ? destroyTimeoutMs
        : Number.isFinite(timeoutMs) && timeoutMs > 0
          ? timeoutMs
          : DEFAULT_SHUTDOWN_DESTROY_TIMEOUT_MS;
    const effectiveDrainTimeoutMs = shouldDrain
      ? Number.isFinite(drainTimeoutMs) && drainTimeoutMs >= 0
        ? drainTimeoutMs
        : Number.isFinite(timeoutMs) && timeoutMs > 0
          ? timeoutMs
          : DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS
      : 0;
    const totalBudgetMs =
      Number.isFinite(timeoutMs) && timeoutMs > 0
        ? timeoutMs
        : shouldDrain
          ? effectiveDrainTimeoutMs + effectiveDestroyTimeoutMs
          : effectiveDestroyTimeoutMs;

    const drainDeadline = Date.now() + effectiveDrainTimeoutMs;
    const totalDeadline = Date.now() + totalBudgetMs;

    // 1. Bloquea de inmediato nuevos comandos, eventos y admision de nuevos trabajos
    stopAcceptingEvents();
    const deferredAiTasks = beginQueueShutdown(aiQueue, 'aiQueue');
    const deferredOllamaTasks =
      !shouldDrain && ollamaQueue && ollamaQueue !== aiQueue
        ? beginQueueShutdown(ollamaQueue, 'ollamaQueue')
        : [];

    safeLog(
      currentExitCode === 0 ? 'info' : 'error',
      shouldDrain
        ? `Received ${reason}. Shutting down gracefully...`
        : `Received ${reason}. Performing fast fatal shutdown without draining queues...`,
      {
        mode: shouldDrain ? 'graceful' : 'fatal',
        exitCode: currentExitCode,
        activeAiTasks: typeof aiQueue?.getActiveLabels === 'function' ? aiQueue.getActiveLabels() : [],
        deferredAiTasksCount: deferredAiTasks.length,
        deferredOllamaTasksCount: deferredOllamaTasks.length,
        drainTimeoutMs: effectiveDrainTimeoutMs,
        totalTimeoutMs: totalBudgetMs,
      }
    );

    shutdownPromise = new Promise((resolve) => {
      // Salvaguarda global para garantizar salida acotada incluso si una promesa externa ignora el cierre
      overallTimer = setTimeout(() => {
        const forcedCode = currentExitCode !== 0 ? currentExitCode : 1;
        safeLog('error', `Shutdown timed out after ${totalBudgetMs} ms. Forcing exit.`, {
          reason,
          mode: shouldDrain ? 'graceful' : 'fatal',
          exitCode: forcedCode,
          activeAiTasks: typeof aiQueue?.getActiveLabels === 'function' ? aiQueue.getActiveLabels() : [],
          activeOllamaTasks: typeof ollamaQueue?.getActiveLabels === 'function' ? ollamaQueue.getActiveLabels() : [],
        });
        finishExit(forcedCode);
        resolve(forcedCode);
      }, totalBudgetMs);

      Promise.resolve()
        .then(async () => {
          if (shouldDrain) {
            // 2. Apagado normal (SIGINT/SIGTERM): espera tareas en curso de aiQueue manteniendo ollamaQueue y Discord activos
            await waitQueueActive(aiQueue, 'aiQueue', Math.min(drainDeadline, totalDeadline) - Date.now());

            // 3. Cierra admision de ollamaQueue y espera cualquier inferencia aun activa
            if (ollamaQueue && ollamaQueue !== aiQueue) {
              beginQueueShutdown(ollamaQueue, 'ollamaQueue');
              await waitQueueActive(
                ollamaQueue,
                'ollamaQueue',
                Math.min(drainDeadline, totalDeadline) - Date.now()
              );
            }

            // 4. Espera escrituras JSON en vuelo antes de desconectar
            await waitStoreWrites(Math.min(drainDeadline, totalDeadline) - Date.now());
          }

          // 5. Destruye el cliente Discord (directamente en modo fatal, o tras drenar en modo normal)
          const destroyBudget = Math.min(effectiveDestroyTimeoutMs, totalDeadline - Date.now());
          await destroyClientWithTimeout(reason, destroyBudget);
        })
        .catch((error) => {
          currentExitCode = currentExitCode !== 0 ? currentExitCode : 1;
          safeLog('error', 'Unexpected error during controlled shutdown.', { reason, error });
        })
        .finally(() => {
          finishExit(currentExitCode);
          resolve(currentExitCode);
        });
    });

    return shutdownPromise;
  };

  const handleUncaughtException = (error, origin = 'uncaughtException') => {
    if (shuttingDown) {
      safeLog('error', 'Secondary uncaught exception occurred during shutdown; continuing exit.', {
        origin,
        error,
      });
      if (currentExitCode === 0) {
        currentExitCode = 1;
      }
      return shutdownPromise;
    }

    safeLog('error', 'Uncaught exception detected. Initiating fast fatal shutdown without draining queues.', {
      origin,
      error,
    });
    // No confia en estructuras en memoria potencialmente inconsistentes: omite waitForActive() y waitForIdle()
    return shutdown(origin, { exitCode: 1, drain: false });
  };

  return {
    shutdown,
    handleUncaughtException,
    isShuttingDown: () => shuttingDown,
    getExitCode: () => currentExitCode,
  };
}

/**
 * Inicializa almacenamiento, valida entorno, carga comandos y arranca la sesion de Discord.
 */
export async function startBot() {
  const envValidation = validateEnvironment({
    requireDiscord: true,
    requireClientId: false,
    requireGuildId: false,
  });

  if (!envValidation.valid) {
    logger.error('Bot startup aborted due to invalid environment configuration.', {
      errors: envValidation.errors,
    });
    process.exit(1);
  }

  const { config } = envValidation;
  const store = new JsonStore();
  await store.initialize();

  // Detecta tareas persistentes pendientes o interrumpidas tras un reinicio previo
  const recoverableJobs = await store.getRecoverableJobs();
  if (recoverableJobs.length > 0) {
    logger.info('Found recoverable persistent jobs from previous run.', {
      count: recoverableJobs.length,
      jobIds: recoverableJobs.map((job) => job.id),
    });
  }

  const { commands, loadedCount, skipped } = await loadCommands();
  logger.info(`Loaded ${loadedCount} command module(s).`, {
    skippedCount: skipped.length,
    skipped,
  });

  const client = createDiscordClient();
  const context = createBotContext({ config, store, commands });
  context.client = client;

  registerClientEvents(client, context);

  // Controlador unico e idempotente para señales y excepciones no controladas
  const shutdownController = createShutdownController({ client, context });

  process.once('SIGINT', () => void shutdownController.shutdown('SIGINT', { exitCode: 0 }));
  process.once('SIGTERM', () => void shutdownController.shutdown('SIGTERM', { exitCode: 0 }));

  process.on('unhandledRejection', (reason) => {
    logger.error('Unhandled promise rejection.', { error: reason });
  });

  process.on('uncaughtException', (error, origin) => {
    void shutdownController.handleUncaughtException(error, origin);
  });

  // Se conecta a Discord sin depender de que Ollama local este encendido
  await client.login(config.discordToken);

  return { client, context, store, shutdownController };
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  startBot().catch((error) => {
    logger.error('Fatal error during bot startup.', { error });
    process.exit(1);
  });
}

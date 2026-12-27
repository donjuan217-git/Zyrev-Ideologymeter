import {
  handleIdeologyReactionAdd,
  handleIdeologyReactionRemove,
} from '../services/role-service.js';
import { logger } from '../utils/logger.js';
import { sanitizeText } from '../utils/validators.js';

export const CONFIRM_EMOJI = '✅';
export const CANCEL_EMOJI = '❌';
export const CONFIRMATION_TIMEOUT_MS = 60 * 1000;

// Confirmaciones activas indexadas por ID de mensaje de confirmacion
const activeConfirmations = new Map();
const confirmationTimers = new Map();
// Bloqueo en memoria contra doble confirmacion simultanea
const processingMessageIds = new Set();
// Manejadores registrados por tipo de accion administrativa (delete_ideology, edit_ideology)
const registeredActionHandlers = new Map();

/**
 * Registra callbacks para ejecutar al confirmar, cancelar o expirar un tipo de confirmacion.
 * @param {string} actionType
 * @param {{ onConfirm: Function, onCancel?: Function, onTimeout?: Function }} handlers
 */
export function registerConfirmationHandlers(actionType, handlers) {
  registeredActionHandlers.set(actionType, handlers);
}

/**
 * Limpia el temporizador de expiracion asociado a un mensaje de confirmacion.
 * @param {string} messageId
 */
function clearConfirmationTimer(messageId) {
  const timer = confirmationTimers.get(messageId);
  if (timer) {
    clearTimeout(timer);
    confirmationTimers.delete(messageId);
  }
}

/**
 * Programa el vencimiento automatico de una confirmacion pendiente.
 * @param {string} messageId
 * @param {number} delayMs
 * @param {object} context
 */
function scheduleConfirmationTimeout(messageId, delayMs, context) {
  clearConfirmationTimer(messageId);
  const timer = setTimeout(() => {
    void (async () => {
      const confirmation = activeConfirmations.get(messageId);
      if (!confirmation) return;
      if (Date.now() < confirmation.expiresAt) {
        scheduleConfirmationTimeout(messageId, confirmation.expiresAt - Date.now(), context);
        return;
      }
      if (processingMessageIds.has(messageId)) return;

      processingMessageIds.add(messageId);
      activeConfirmations.delete(messageId);
      clearConfirmationTimer(messageId);

      try {
        await context.store.updateJob(confirmation.jobId, {
          status: 'cancelled',
          lastError: 'Confirmation timed out after 60 seconds.',
        });

        const handlers = registeredActionHandlers.get(confirmation.actionType);
        if (typeof handlers?.onTimeout === 'function') {
          await handlers.onTimeout(confirmation, context);
        }
      } catch (error) {
        logger.warn('Failed to handle confirmation timeout.', {
          messageId,
          jobId: confirmation.jobId,
          error,
        });
      } finally {
        processingMessageIds.delete(messageId);
      }
    })();
  }, Math.max(0, delayMs));

  if (typeof timer.unref === 'function') {
    timer.unref();
  }
  confirmationTimers.set(messageId, timer);
}

/**
 * Registra una nueva confirmacion por reacciones persistida en data/jobs.json.
 * @param {object} params
 * @param {string} params.guildId
 * @param {string} params.channelId
 * @param {string} params.messageId
 * @param {string} params.actorId
 * @param {string} params.actionType
 * @param {string} params.targetId
 * @param {object} [params.metadata]
 * @param {number} [params.timeoutMs]
 * @param {object} params.context
 * @returns {Promise<object>}
 */
export async function createReactionConfirmation({
  guildId,
  channelId,
  messageId,
  actorId,
  actionType,
  targetId,
  metadata = {},
  timeoutMs = CONFIRMATION_TIMEOUT_MS,
  context,
}) {
  const expiresAt = Date.now() + timeoutMs;

  const job = await context.store.addJob({
    type: 'admin_confirmation',
    status: 'queued',
    payload: {
      guildId,
      channelId,
      messageId,
      actorId,
      actionType,
      targetId,
      metadata,
      expiresAt,
    },
    maxAttempts: 1,
  });

  const confirmation = {
    jobId: job.id,
    guildId,
    channelId,
    messageId,
    actorId,
    actionType,
    targetId,
    metadata,
    expiresAt,
  };

  activeConfirmations.set(messageId, confirmation);
  scheduleConfirmationTimeout(messageId, timeoutMs, context);

  return confirmation;
}

/**
 * Indica si un mensaje tiene una confirmacion administrativa pendiente.
 * @param {string} messageId
 * @returns {boolean}
 */
export function hasPendingConfirmation(messageId) {
  const item = activeConfirmations.get(messageId);
  if (!item) return false;
  if (Date.now() >= item.expiresAt) return false;
  return true;
}

/**
 * Restaura confirmaciones administrativas pendientes desde data/jobs.json tras un reinicio.
 * @param {object} context
 * @returns {Promise<number>}
 */
export async function restorePendingConfirmations(context) {
  const jobs = await context.store.getAllJobs({ status: ['queued'] });
  const confirmJobs = jobs.filter((job) => job.type === 'admin_confirmation');
  let restored = 0;

  for (const job of confirmJobs) {
    const payload = job.payload ?? {};
    if (!payload.messageId || !payload.actorId || !payload.actionType || typeof payload.expiresAt !== 'number') {
      await context.store.updateJob(job.id, {
        status: 'failed',
        lastError: 'Malformed confirmation payload.',
      });
      continue;
    }

    const remainingMs = payload.expiresAt - Date.now();
    if (remainingMs <= 0) {
      await context.store.updateJob(job.id, {
        status: 'cancelled',
        lastError: 'Confirmation expired while bot was offline.',
      });
      if (payload.metadata?.deleteJobId) {
        const linked = await context.store.findJobById(payload.metadata.deleteJobId);
        if (linked && linked.status === 'queued') {
          await context.store
            .updateJob(linked.id, {
              status: 'cancelled',
              lastError: 'Confirmation expired while bot was offline.',
            })
            .catch((error) => {
              logger.error('Failed to cancel expired linked deletion job.', {
                deleteJobId: linked.id,
                error,
              });
            });
        }
      }
      continue;
    }

    const confirmation = {
      jobId: job.id,
      guildId: payload.guildId,
      channelId: payload.channelId,
      messageId: payload.messageId,
      actorId: payload.actorId,
      actionType: payload.actionType,
      targetId: payload.targetId,
      metadata: payload.metadata ?? {},
      expiresAt: payload.expiresAt,
    };

    activeConfirmations.set(confirmation.messageId, confirmation);
    scheduleConfirmationTimeout(confirmation.messageId, remainingMs, context);
    restored += 1;
  }

  return restored;
}

/**
 * Cancela y elimina una confirmacion en memoria (util para pruebas o limpieza manual).
 * @param {string} messageId
 * @param {import('../storage/json-store.js').JsonStore} [store]
 */
export async function clearReactionConfirmation(messageId, store = null) {
  clearConfirmationTimer(messageId);
  const confirmation = activeConfirmations.get(messageId);
  activeConfirmations.delete(messageId);
  if (confirmation?.jobId && store) {
    await store
      .updateJob(confirmation.jobId, {
        status: 'cancelled',
        lastError: 'Cleared programmatically.',
      })
      .catch((error) => {
        logger.error('Failed to mark cleared confirmation job as cancelled.', {
          jobId: confirmation.jobId,
          error,
        });
      });
  }
}

/**
 * Enruta todas las reacciones añadidas:
 * 1) Confirmaciones administrativas (❌ / ✅) solo del administrador iniciador.
 * 2) Roles por reaccion (✅) sobre ideologias aprobadas.
 * @param {import('discord.js').MessageReaction} reaction
 * @param {import('discord.js').User} user
 * @param {object} context
 */
export async function handleReactionAdd(reaction, user, context) {
  if (!reaction || !user || user.bot) {
    return;
  }

  const message = reaction.message;
  if (!message?.guild) {
    return;
  }

  const emoji = reaction.emoji?.name;
  const confirmation = activeConfirmations.get(message.id);

  if (confirmation) {
    // Verifica coincidencia de servidor y canal ademas del actor iniciador
    if (confirmation.guildId && message.guild.id !== confirmation.guildId) {
      return;
    }
    if (confirmation.channelId && message.channel?.id && message.channel.id !== confirmation.channelId) {
      return;
    }
    // Solo cuenta reacciones del administrador iniciador y exclusivamente ❌ o ✅
    if (user.id !== confirmation.actorId) {
      return;
    }
    if (emoji !== CONFIRM_EMOJI && emoji !== CANCEL_EMOJI) {
      return;
    }
    if (processingMessageIds.has(message.id)) {
      return;
    }

    // Si vencio justo antes de reaccionar, no ejecuta la accion
    if (Date.now() >= confirmation.expiresAt) {
      clearConfirmationTimer(message.id);
      activeConfirmations.delete(message.id);
      await context.store
        .updateJob(confirmation.jobId, {
          status: 'cancelled',
          lastError: 'Confirmation expired before reaction was processed.',
        })
        .catch((error) => {
          logger.error('Failed to mark expired confirmation job as cancelled.', {
            jobId: confirmation.jobId,
            error,
          });
        });
      if (confirmation.metadata?.deleteJobId) {
        const linked = await context.store.findJobById(confirmation.metadata.deleteJobId);
        if (linked && linked.status === 'queued') {
          await context.store
            .updateJob(linked.id, {
              status: 'cancelled',
              lastError: 'Confirmation expired before reaction was processed.',
            })
            .catch((error) => {
              logger.error('Failed to cancel expired linked deletion job.', {
                deleteJobId: linked.id,
                error,
              });
            });
        }
      }
      return;
    }

    processingMessageIds.add(message.id);
    clearConfirmationTimer(message.id);
    activeConfirmations.delete(message.id);

    try {
      // Proteccion persistente contra doble confirmacion
      const storedJob = await context.store.findJobById(confirmation.jobId);
      if (!storedJob || storedJob.status !== 'queued') {
        return;
      }

      if (emoji === CANCEL_EMOJI) {
        await context.store.updateJob(confirmation.jobId, {
          status: 'cancelled',
          lastError: 'Cancelled by initiating administrator.',
        });
        const handlers = registeredActionHandlers.get(confirmation.actionType);
        if (typeof handlers?.onCancel === 'function') {
          await handlers.onCancel(confirmation, reaction, user, context);
        }
        return;
      }

      const currentAttempts = storedJob.attempts ?? 0;
      const maxAttempts = storedJob.maxAttempts ?? 1;
      if (currentAttempts >= maxAttempts) {
        logger.error('Admin confirmation job reached maxAttempts before execution.', {
          jobId: confirmation.jobId,
          actionType: confirmation.actionType,
          attempts: currentAttempts,
          maxAttempts,
        });
        await context.store.updateJob(confirmation.jobId, {
          status: 'failed',
          lastError: `Maximum confirmation attempts reached (${currentAttempts}/${maxAttempts}).`,
        });
        return;
      }

      await context.store.updateJob(confirmation.jobId, {
        status: 'processing',
        attempts: currentAttempts + 1,
      });
      const handlers = registeredActionHandlers.get(confirmation.actionType);
      if (typeof handlers?.onConfirm === 'function') {
        await handlers.onConfirm(confirmation, reaction, user, context);
      }

      await context.store.updateJob(confirmation.jobId, { status: 'completed', lastError: null });
    } catch (error) {
      logger.error('Failed to process admin reaction confirmation.', {
        messageId: message.id,
        actionType: confirmation.actionType,
        error,
      });
      await context.store
        .updateJob(confirmation.jobId, {
          status: 'failed',
          lastError: sanitizeText(error?.message || 'Confirmation execution failed.', 500),
        })
        .catch((updateError) => {
          logger.error('Failed to persist failed status for confirmation job.', {
            jobId: confirmation.jobId,
            error: updateError,
          });
        });
    } finally {
      processingMessageIds.delete(message.id);
    }

    return;
  }

  // Si no es una confirmacion administrativa, se delega al sistema de roles por reaccion
  await handleIdeologyReactionAdd(reaction, user, context);
}

/**
 * Enruta reacciones retiradas al servicio de roles por reaccion.
 * @param {import('discord.js').MessageReaction} reaction
 * @param {import('discord.js').User} user
 * @param {object} context
 */
export async function handleReactionRemove(reaction, user, context) {
  if (!reaction || !user || user.bot || !reaction.message?.guild) {
    return;
  }

  await handleIdeologyReactionRemove(reaction, user, context);
}

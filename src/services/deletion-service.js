import { PermissionFlagsBits } from 'discord.js';
import {
  CANCEL_EMOJI,
  CONFIRM_EMOJI,
  CONFIRMATION_TIMEOUT_MS,
  createReactionConfirmation,
  registerConfirmationHandlers,
} from '../handlers/reaction-handler.js';
import { checkBotPermissions, hasAdminPermission } from '../utils/admin-check.js';
import { logger, redactSecrets } from '../utils/logger.js';
import { sanitizeText } from '../utils/validators.js';
import { findApprovedIdeology } from './ideology-service.js';
import { deleteReactionRoleMessage } from './publication-service.js';
import { deleteIdeologyRole } from './role-service.js';

// Bloqueo en memoria para impedir ejecuciones simultaneas del mismo job de eliminacion
const activeDeleteJobs = new Set();

/**
 * Construye el mensaje de confirmacion obligatorio en ingles para /delete y !delete.
 * @param {object} ideology
 * @returns {string}
 */
export function buildDeleteConfirmationText(ideology) {
  return [
    `**Confirm Ideology Deletion: ${ideology.name}**`,
    '',
    'React with ✅ to confirm or ❌ to cancel within **60 seconds**.',
    'Confirming this action will permanently:',
    '• Delete the ideology entry from the database (`ideologies.json`).',
    '• Delete its associated Discord role (if present).',
    '• Delete its reaction role message (if present).',
    '• Remove its associated active references.',
    '• **This action cannot be undone through the bot.**',
    '',
    `*Only the administrator who initiated this command can confirm or cancel.*`,
  ].join('\n');
}

/**
 * Actualiza de forma segura el mensaje de confirmacion con el resultado final.
 * @param {import('discord.js').Guild} guild
 * @param {string} channelId
 * @param {string} messageId
 * @param {string} content
 */
async function updateConfirmationMessage(guild, channelId, messageId, content) {
  try {
    const channel = guild?.channels?.cache?.get(channelId) ?? (await guild?.channels?.fetch(channelId).catch(() => null));
    if (!channel?.messages?.fetch) return;
    const message = await channel.messages.fetch(messageId).catch(() => null);
    if (!message || typeof message.edit !== 'function') return;
    await message.edit({
      content: redactSecrets(content),
      allowedMentions: { parse: [] },
    });
  } catch (error) {
    logger.warn('Failed to update delete confirmation message.', { channelId, messageId, error });
  }
}

/**
 * Re-verifica permisos administrativos del actor inmediatamente antes de ejecutar la eliminacion.
 * @param {import('discord.js').Guild} guild
 * @param {string} actorId
 * @param {import('../storage/json-store.js').JsonStore} store
 */
async function reverifyAdminActor(guild, actorId, store) {
  const guildConfig = await store.getGuildConfig(guild.id);
  const member = await guild.members.fetch(actorId).catch(() => null);
  return hasAdminPermission({ member, guildConfig });
}

/**
 * Ejecuta paso a paso la eliminacion transaccional de una ideologia a partir de su snapshot persistido.
 * No declara eliminacion completa si algun recurso falla y guarda que elementos quedan pendientes.
 * @param {object} params
 * @param {string} params.jobId
 * @param {import('discord.js').Guild | null} params.guild
 * @param {string | null} [params.confirmationChannelId]
 * @param {string | null} [params.confirmationMessageId]
 * @param {object} params.context
 */
export async function executeDeleteJob({
  jobId,
  guild,
  confirmationChannelId = null,
  confirmationMessageId = null,
  context,
}) {
  if (activeDeleteJobs.has(jobId)) {
    return { ok: false, error: 'Deletion job is already running.' };
  }

  activeDeleteJobs.add(jobId);

  try {
    const job = await context.store.findJobById(jobId);
    if (!job || job.type !== 'delete_ideology') {
      return { ok: false, error: 'Deletion operation record not found.' };
    }

    if (job.status === 'completed') {
      return { ok: true, alreadyCompleted: true, pendingCleanup: [] };
    }

    const payload = job.payload;
    const { snapshot, actorId, guildId } = payload;
    const currentAttempts = job.attempts ?? 0;
    const maxAttempts = job.maxAttempts ?? 3;

    if (currentAttempts >= maxAttempts) {
      const limitMessage = `Maximum deletion attempts reached (${currentAttempts}/${maxAttempts}). Manual cleanup required.`;
      logger.error('Deletion job exceeded maxAttempts; keeping ideology reserved as pending_deletion.', {
        jobId,
        ideologyId: snapshot?.id ?? null,
        attempts: currentAttempts,
        maxAttempts,
        pendingCleanup: payload.pendingCleanup ?? [],
      });
      await context.store.updateJob(jobId, {
        status: 'failed',
        lastError: limitMessage,
        payload,
      });
      return {
        ok: false,
        maxAttemptsExceeded: true,
        pendingCleanup: payload.pendingCleanup ?? [],
        errors: [limitMessage],
      };
    }

    const resolvedGuild =
      guild ??
      (context.client
        ? (context.client.guilds.cache.get(guildId) ?? (await context.client.guilds.fetch(guildId).catch(() => null)))
        : null);

    if (!resolvedGuild) {
      const existingIdeology = await context.store.findIdeologyById(snapshot.id);
      if (existingIdeology && existingIdeology.deletionStatus !== 'pending_deletion') {
        await context.store.updateIdeology(snapshot.id, {
          deletionStatus: 'pending_deletion',
          pendingDeleteJobId: jobId,
        });
      }
      await context.store.updateJob(jobId, {
        status: 'failed',
        attempts: currentAttempts + 1,
        lastError: `Server (${guildId}) could not be accessed.`,
        payload: {
          ...payload,
          pendingCleanup: [
            'reaction role message',
            'Discord role',
            'database entry (ideologies.json)',
            'related pending references',
          ],
        },
      });
      logger.error('Unable to access guild while executing deletion job.', {
        jobId,
        guildId,
        ideologyId: snapshot.id,
      });
      return { ok: false, error: 'Unable to access server to complete deletion.' };
    }

    // Verificacion inmediata de permisos administrativos antes de ejecutar cualquier destruccion
    const adminCheck = await reverifyAdminActor(resolvedGuild, actorId, context.store);
    if (!adminCheck.allowed) {
      await context.store.updateJob(jobId, {
        status: 'cancelled',
        lastError: `Permission check failed at execution time: ${adminCheck.reason}`,
      });
      if (confirmationChannelId && confirmationMessageId) {
        await updateConfirmationMessage(
          resolvedGuild,
          confirmationChannelId,
          confirmationMessageId,
          `Deletion of **${snapshot.name}** was aborted: ${adminCheck.reason}`
        );
      }
      return { ok: false, error: adminCheck.reason };
    }

    const botCheck = checkBotPermissions(resolvedGuild, null, [PermissionFlagsBits.ManageRoles]);
    const steps = {
      reactionMessage: 'pending',
      role: 'pending',
      database: 'pending',
      references: 'pending',
      ...(payload.steps ?? {}),
    };
    const errors = [];
    const pendingCleanup = [];

    // Reserva la ideologia en ideologies.json manteniendo nombre e IDs de Discord antes de destruir recursos
    const existingBeforeDelete = await context.store.findIdeologyById(snapshot.id);
    if (
      existingBeforeDelete &&
      (existingBeforeDelete.deletionStatus !== 'pending_deletion' ||
        existingBeforeDelete.pendingDeleteJobId !== jobId)
    ) {
      await context.store.updateIdeology(snapshot.id, {
        deletionStatus: 'pending_deletion',
        pendingDeleteJobId: jobId,
      });
    }

    await context.store.updateJob(jobId, {
      status: 'processing',
      attempts: currentAttempts + 1,
      payload: { ...payload, steps },
    });

    // 1. Eliminar mensaje de reaccion de rol (usando IDs capturados previamente en snapshot)
    if (steps.reactionMessage !== 'deleted' && steps.reactionMessage !== 'missing') {
      if (snapshot.reactionMessageId && snapshot.reactionChannelId) {
        const msgResult = await deleteReactionRoleMessage({
          guild: resolvedGuild,
          channelId: snapshot.reactionChannelId,
          messageId: snapshot.reactionMessageId,
        });
        if (msgResult.ok) {
          steps.reactionMessage = msgResult.alreadyMissing ? 'missing' : 'deleted';
        } else {
          steps.reactionMessage = 'failed';
          pendingCleanup.push('reaction role message');
          errors.push(msgResult.error);
        }
      } else {
        steps.reactionMessage = 'missing';
      }
    }

    // 2. Eliminar rol de Discord
    if (steps.role !== 'deleted' && steps.role !== 'missing') {
      if (snapshot.roleId) {
        if (!botCheck.ok) {
          steps.role = 'failed';
          pendingCleanup.push('Discord role');
          errors.push(botCheck.reason);
        } else {
          const roleResult = await deleteIdeologyRole({
            guild: resolvedGuild,
            roleId: snapshot.roleId,
            reason: `Deleted ideology "${snapshot.name}" (${snapshot.id}) by ${actorId}.`,
          });
          if (roleResult.ok) {
            steps.role = roleResult.alreadyMissing ? 'missing' : 'deleted';
          } else {
            steps.role = 'failed';
            pendingCleanup.push('Discord role');
            errors.push(roleResult.error);
          }
        }
      } else {
        steps.role = 'missing';
      }
    }

    const discordResourcesCleared =
      (steps.reactionMessage === 'deleted' || steps.reactionMessage === 'missing') &&
      (steps.role === 'deleted' || steps.role === 'missing');

    // 3. Eliminar entrada de ideologies.json SOLO si los recursos de Discord ya fueron limpiados
    if (steps.database !== 'deleted' && steps.database !== 'missing') {
      if (!discordResourcesCleared) {
        steps.database = 'pending';
        pendingCleanup.push('database entry (ideologies.json)');
      } else {
        const stillExists = await context.store.findIdeologyById(snapshot.id);
        if (!stillExists) {
          steps.database = 'missing';
        } else {
          try {
            await context.store.deleteIdeology(snapshot.id);
            steps.database = 'deleted';
          } catch (error) {
            steps.database = 'failed';
            pendingCleanup.push('database entry (ideologies.json)');
            errors.push(error?.message || 'Failed to remove database entry.');
          }
        }
      }
    }

    const databaseCleared = steps.database === 'deleted' || steps.database === 'missing';

    // 4. Limpiar referencias en propuestas pendientes solo tras confirmar eliminacion en BD
    if (steps.references !== 'completed') {
      if (!databaseCleared) {
        steps.references = 'pending';
        pendingCleanup.push('related pending references');
      } else {
        try {
          const pendingMatches = await context.store.getAllPending({ guildId });
          let updatedRefs = 0;
          for (const pending of pendingMatches) {
            const matches = pending.analysisResult?.matches;
            if (!Array.isArray(matches)) continue;
            const filtered = matches.filter((m) => m.id !== snapshot.id);
            if (filtered.length !== matches.length) {
              await context.store.updatePending(pending.id, {
                analysisResult: {
                  ...pending.analysisResult,
                  matches: filtered,
                },
              });
              updatedRefs += 1;
            }
          }
          steps.references = 'completed';
          payload.referencesUpdated = updatedRefs;
        } catch (error) {
          steps.references = 'failed';
          pendingCleanup.push('related pending references');
          errors.push(error?.message || 'Failed to clean related references.');
        }
      }
    }

    const complete = pendingCleanup.length === 0;
    const finalStatus = complete ? 'completed' : 'failed';

    // Registra la auditoria ANTES de marcar el trabajo como completed/failed
    await context.store.addAuditLog({
      guildId,
      actorId,
      action: complete ? 'IDEOLOGY_DELETE_COMPLETED' : 'IDEOLOGY_DELETE_PARTIAL',
      targetType: 'ideology',
      targetId: snapshot.id,
      details: {
        name: snapshot.name,
        operationId: jobId,
        steps,
        pendingCleanup,
      },
    });

    await context.store.updateJob(jobId, {
      status: finalStatus,
      lastError: errors.length > 0 ? sanitizeText(errors.join(' | '), 900) : null,
      payload: {
        ...payload,
        steps,
        pendingCleanup,
      },
    });

    const summaryLines = complete
      ? [
          `**Ideology Deleted: ${snapshot.name}**`,
          `• Operation ID: \`${jobId}\``,
          `• Database entry: \`${steps.database}\``,
          `• Discord role: \`${steps.role}\``,
          `• Reaction message: \`${steps.reactionMessage}\``,
          `• Related references: \`${steps.references}\``,
        ]
      : [
          `**Partial Deletion Warning: ${snapshot.name}**`,
          'Not all resources could be deleted. The registry entry remains reserved as `pending_deletion` so cleanup can be retried safely.',
          `• Operation ID: \`${jobId}\``,
          `• Database entry: \`${steps.database}\``,
          `• Discord role: \`${steps.role}\``,
          `• Reaction message: \`${steps.reactionMessage}\``,
          `• Related references: \`${steps.references}\``,
          `• **Pending cleanup:** ${pendingCleanup.join(', ')}`,
          `• **Errors:** ${errors.slice(0, 3).join(' | ')}`,
        ];

    const summaryText = summaryLines.join('\n');
    if (confirmationChannelId && confirmationMessageId) {
      await updateConfirmationMessage(resolvedGuild, confirmationChannelId, confirmationMessageId, summaryText);
    }

    return {
      ok: complete,
      partial: !complete,
      steps,
      pendingCleanup,
      errors,
      summaryText,
    };
  } finally {
    activeDeleteJobs.delete(jobId);
  }
}

/**
 * Registra los handlers de confirmacion para operaciones delete_ideology.
 */
export function registerDeletionConfirmationHandlers() {
  registerConfirmationHandlers('delete_ideology', {
    async onConfirm(confirmation, _reaction, _user, context) {
      const guild = context.client
        ? (context.client.guilds.cache.get(confirmation.guildId) ??
            (await context.client.guilds.fetch(confirmation.guildId).catch(() => null)))
        : null;

      await executeDeleteJob({
        jobId: confirmation.metadata.deleteJobId,
        guild,
        confirmationChannelId: confirmation.channelId,
        confirmationMessageId: confirmation.messageId,
        context,
      });
    },
    async onCancel(confirmation, _reaction, _user, context) {
      const deleteJobId = confirmation.metadata?.deleteJobId;
      const name = confirmation.metadata?.ideologyName || 'ideology';
      if (deleteJobId) {
        const existingDeleteJob = await context.store.findJobById(deleteJobId);
        if (existingDeleteJob && existingDeleteJob.status === 'queued') {
          await context.store
            .updateJob(deleteJobId, {
              status: 'cancelled',
              lastError: 'Deletion cancelled by administrator.',
            })
            .catch((error) => {
              logger.error('Failed to mark cancelled deletion job.', { deleteJobId, error });
            });
        }
      }
      await context.store.addAuditLog({
        guildId: confirmation.guildId,
        actorId: confirmation.actorId,
        action: 'IDEOLOGY_DELETE_CANCELLED',
        targetType: 'ideology',
        targetId: confirmation.targetId,
        details: { name, operationId: deleteJobId ?? null },
      });

      const guild = context.client
        ? (context.client.guilds?.cache?.get(confirmation.guildId) ??
            (typeof context.client.guilds?.fetch === 'function'
              ? await context.client.guilds.fetch(confirmation.guildId).catch(() => null)
              : null))
        : null;
      if (guild) {
        await updateConfirmationMessage(
          guild,
          confirmation.channelId,
          confirmation.messageId,
          `Deletion of **${name}** was cancelled. Nothing was removed.`
        );
      }
    },
    async onTimeout(confirmation, context) {
      const deleteJobId = confirmation.metadata?.deleteJobId;
      const name = confirmation.metadata?.ideologyName || 'ideology';
      if (deleteJobId) {
        const existingDeleteJob = await context.store.findJobById(deleteJobId);
        if (existingDeleteJob && existingDeleteJob.status === 'queued') {
          await context.store
            .updateJob(deleteJobId, {
              status: 'cancelled',
              lastError: 'Confirmation expired after 60 seconds.',
            })
            .catch((error) => {
              logger.error('Failed to mark timed-out deletion job as cancelled.', {
                deleteJobId,
                error,
              });
            });
        }
      }
      const guild = context.client
        ? (context.client.guilds?.cache?.get(confirmation.guildId) ??
            (typeof context.client.guilds?.fetch === 'function'
              ? await context.client.guilds.fetch(confirmation.guildId).catch(() => null)
              : null))
        : null;
      if (guild) {
        await updateConfirmationMessage(
          guild,
          confirmation.channelId,
          confirmation.messageId,
          `Deletion confirmation for **${name}** timed out after 60 seconds. Nothing was removed.`
        );
      }
    },
  });
}

/**
 * Reanuda eliminaciones que quedaron en ejecucion ("processing") o con limpieza pendiente
 * ("failed" con pendingCleanup no vacio) tras un reinicio, respetando maxAttempts.
 * @param {object} context
 * @returns {Promise<number>}
 */
export async function recoverIncompleteDeletions(context) {
  const jobs = await context.store.getAllJobs({ status: ['processing', 'failed'] });
  const deleteJobs = jobs.filter(
    (job) =>
      job.type === 'delete_ideology' &&
      job.payload?.snapshot &&
      (job.status === 'processing' ||
        (Array.isArray(job.payload.pendingCleanup) && job.payload.pendingCleanup.length > 0))
  );
  let recovered = 0;

  for (const job of deleteJobs) {
    const currentAttempts = job.attempts ?? 0;
    const maxAttempts = job.maxAttempts ?? 3;
    if (currentAttempts >= maxAttempts) {
      logger.error('Skipping deletion recovery because maxAttempts was reached.', {
        jobId: job.id,
        ideologyId: job.payload.snapshot?.id ?? null,
        attempts: currentAttempts,
        maxAttempts,
        pendingCleanup: job.payload.pendingCleanup ?? [],
      });
      if (job.status === 'processing') {
        await context.store
          .updateJob(job.id, {
            status: 'failed',
            lastError: `Maximum deletion attempts reached (${currentAttempts}/${maxAttempts}). Manual cleanup required.`,
            payload: job.payload,
          })
          .catch((updateError) => {
            logger.error('Failed to update deletion job after reaching maxAttempts.', {
              jobId: job.id,
              error: updateError,
            });
          });
      }
      continue;
    }

    try {
      await executeDeleteJob({
        jobId: job.id,
        guild: null,
        context,
      });
      recovered += 1;
    } catch (error) {
      logger.error('Failed to recover incomplete deletion job.', { jobId: job.id, error });
      await context.store
        .updateJob(job.id, {
          status: 'failed',
          lastError: sanitizeText(error?.message || 'Deletion recovery error.', 900),
          payload: job.payload,
        })
        .catch((updateError) => {
          logger.error('Failed to persist deletion recovery failure.', {
            jobId: job.id,
            error: updateError,
          });
        });
    }
  }

  return recovered;
}

/**
 * Inicia el flujo /delete o !delete:
 * valida permisos, localiza la ideologia exacta, captura snapshot de recursos y pide confirmacion 60s.
 * @param {object} params
 */
export async function initiateDeleteFlow({ guild, channel, actorId, query, context }) {
  const cleanQuery = sanitizeText(query, 100);
  if (!cleanQuery) {
    return {
      ok: false,
      message: 'Please provide the exact ideology name or ID to delete.',
    };
  }

  const adminCheck = await reverifyAdminActor(guild, actorId, context.store);
  if (!adminCheck.allowed) {
    return { ok: false, message: adminCheck.reason };
  }

  const ideology = await findApprovedIdeology(context.store, cleanQuery);
  if (!ideology) {
    return {
      ok: false,
      message: `No registered ideology matching **${cleanQuery}** was found.`,
    };
  }

  if (ideology.deletionStatus === 'pending_deletion') {
    const existingJob = ideology.pendingDeleteJobId
      ? await context.store.findJobById(ideology.pendingDeleteJobId)
      : null;
    if (existingJob && existingJob.status !== 'completed' && existingJob.status !== 'cancelled') {
      return {
        ok: false,
        existingDeleteJobId: existingJob.id,
        message: `Deletion of **${ideology.name}** is already pending cleanup (operation ID: \`${existingJob.id}\`). Retry recovery instead of creating a duplicate deletion.`,
      };
    }
  }

  // Captura completa de recursos asociados ANTES de confirmar o eliminar nada
  const deleteJob = await context.store.addJob({
    type: 'delete_ideology',
    status: 'queued',
    payload: {
      guildId: guild.id,
      actorId,
      snapshot: {
        id: ideology.id,
        name: ideology.name,
        roleId: ideology.roleId,
        reactionMessageId: ideology.reactionMessageId,
        reactionChannelId: ideology.reactionChannelId,
        roleColor: ideology.roleColor,
      },
      steps: {
        reactionMessage: 'pending',
        role: 'pending',
        database: 'pending',
        references: 'pending',
      },
      pendingCleanup: [],
    },
    maxAttempts: 3,
  });

  const confirmMessage = await channel.send({
    content: redactSecrets(buildDeleteConfirmationText(ideology)),
    allowedMentions: { parse: [] },
  });
  await confirmMessage.react(CANCEL_EMOJI);
  await confirmMessage.react(CONFIRM_EMOJI);

  await createReactionConfirmation({
    guildId: guild.id,
    channelId: channel.id,
    messageId: confirmMessage.id,
    actorId,
    actionType: 'delete_ideology',
    targetId: ideology.id,
    metadata: {
      deleteJobId: deleteJob.id,
      ideologyName: ideology.name,
    },
    timeoutMs: CONFIRMATION_TIMEOUT_MS,
    context,
  });

  return {
    ok: true,
    deleteJobId: deleteJob.id,
    confirmationMessageId: confirmMessage.id,
    message: `Confirmation posted in <#${channel.id}> for deleting **${ideology.name}**.`,
  };
}

import {
  buildEditInstructionsMessage,
  startDmSession,
} from '../handlers/dm-session-handler.js';
import {
  CANCEL_EMOJI,
  CONFIRM_EMOJI,
  CONFIRMATION_TIMEOUT_MS,
  createReactionConfirmation,
  registerConfirmationHandlers,
} from '../handlers/reaction-handler.js';
import { hasAdminPermission } from '../utils/admin-check.js';
import { logger, redactSecrets } from '../utils/logger.js';
import { LIMITS, sanitizeText } from '../utils/validators.js';
import {
  DESCRIPTION_MAX_LENGTH,
  DESCRIPTION_MIN_LENGTH,
  enforceMaxDescriptionLength,
  normalizeDescription,
} from './ai/description-normalizer.js';
import {
  findApprovedIdeology,
  formatExistenceStatus,
} from './ideology-service.js';
import {
  sendSafeDm,
  updateReactionRoleMessage,
} from './publication-service.js';

/**
 * Construye el mensaje de confirmacion en ingles para /edit y !edit.
 * @param {object} ideology
 * @returns {string}
 */
export function buildEditConfirmationText(ideology) {
  return [
    `**Confirm Ideology Edit: ${ideology.name}**`,
    '',
    'Do you want to modify the description of this ideology?',
    'React with ✅ to confirm or ❌ to cancel within **60 seconds**.',
    'If confirmed, you will receive a direct message asking for the new description.',
    '• The existing Discord role ID and color will be preserved.',
    '',
    `*Only the administrator who initiated this command can confirm or cancel.*`,
  ].join('\n');
}

/**
 * Actualiza un mensaje de confirmacion con el estado final.
 * @param {import('discord.js').Guild} guild
 * @param {string} channelId
 * @param {string} messageId
 * @param {string} content
 */
async function updateEditNotice(guild, channelId, messageId, content) {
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
    logger.warn('Failed to update edit confirmation message.', { channelId, messageId, error });
  }
}

/**
 * Re-verifica permisos administrativos antes de iniciar o aplicar una edicion.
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
 * Investiga y clasifica el estado de existencia y fuentes para una descripcion editada o creada por admin.
 * Nunca requiere la puerta de aprobacion ordinaria Accepted/Rejected/Pending.
 * @param {object} params
 */
export async function researchAndClassifyExistence({
  name,
  description,
  existingIdeology = null,
  context,
}) {
  const fallbackStatus = existingIdeology?.existenceStatus ?? 'unverified';
  const fallbackExplanation =
    existingIdeology?.statusExplanation ??
    'Existence status could not be verified because automated research/AI was unavailable.';
  const fallbackSources = Array.isArray(existingIdeology?.sources) ? existingIdeology.sources : [];

  if (!context.evaluator) {
    return {
      existenceStatus: fallbackStatus,
      statusExplanation: fallbackExplanation,
      sources: fallbackSources,
      roleColor: existingIdeology?.roleColor ?? null,
      warnings: ['AI evaluator was unavailable; kept previous or default existence metadata.'],
    };
  }

  try {
    const allIdeologies = await context.store.getAllIdeologies();
    const otherIdeologies = existingIdeology
      ? allIdeologies.filter((item) => item.id !== existingIdeology.id)
      : allIdeologies;

    const result = await context.evaluator.evaluate({
      name,
      description,
      existingIdeologies: otherIdeologies,
    });

    if (result.status === 'evaluated' && result.evaluation) {
      return {
        existenceStatus: result.evaluation.realityStatus,
        statusExplanation: sanitizeText(
          result.evaluation.realityExplanation,
          LIMITS.MAX_STATUS_EXPLANATION_LENGTH
        ),
        sources: result.evaluation.sources,
        roleColor: existingIdeology?.roleColor ?? result.evaluation.roleColorHex,
        warnings: result.evaluation.warnings ?? [],
      };
    }

    return {
      existenceStatus: fallbackStatus,
      statusExplanation:
        result.evaluation?.realityExplanation || fallbackExplanation,
      sources:
        Array.isArray(result.evaluation?.sources) && result.evaluation.sources.length > 0
          ? result.evaluation.sources
          : fallbackSources,
      roleColor: existingIdeology?.roleColor ?? result.evaluation?.roleColorHex ?? null,
      warnings: result.evaluation?.warnings ?? ['Automated classification returned pending status; kept fallback metadata.'],
    };
  } catch (error) {
    logger.warn('Failed to re-classify ideology existence during admin action.', {
      name,
      error,
    });
    return {
      existenceStatus: fallbackStatus,
      statusExplanation: fallbackExplanation,
      sources: fallbackSources,
      roleColor: existingIdeology?.roleColor ?? null,
      warnings: ['Automated existence classification failed; preserved previous metadata.'],
    };
  }
}

/**
 * Procesa la nueva descripcion recibida por DM tras confirmar /edit.
 * Conserva SIEMPRE el roleId y roleColor existentes (nunca borra ni recrea el rol).
 * @param {object} params
 */
export async function processAdminEditSubmission({
  jobId,
  user,
  userId,
  guildId,
  ideologyId,
  rawDescription,
  context,
}) {
  const { store, client, ollamaClient } = context;
  const resolvedUser = user ?? (client ? await client.users.fetch(userId).catch(() => null) : null);

  const job = await store.findJobById(jobId);
  if (!job) {
    logger.error('Admin edit job not found in jobs.json.', { jobId, ideologyId });
    return { outcome: 'job_not_found' };
  }

  const currentAttempts = job.attempts ?? 0;
  const maxAttempts = job.maxAttempts ?? 2;
  if (currentAttempts >= maxAttempts) {
    const limitMessage = `Maximum edit attempts reached (${currentAttempts}/${maxAttempts}). Manual intervention required.`;
    logger.error('Admin edit job exceeded maxAttempts.', {
      jobId,
      ideologyId,
      attempts: currentAttempts,
      maxAttempts,
    });
    await store.updateJob(jobId, {
      status: 'failed',
      lastError: limitMessage,
      payload: job.payload,
    });
    if (resolvedUser) {
      await sendSafeDm(resolvedUser, `Edit aborted: ${limitMessage}`);
    }
    return { outcome: 'max_attempts_exceeded' };
  }

  await store.updateJob(jobId, { status: 'processing', attempts: currentAttempts + 1 });

  const guild = client
    ? (client.guilds.cache.get(guildId) ?? (await client.guilds.fetch(guildId).catch(() => null)))
    : null;

  if (!guild) {
    const guildError = `Server (${guildId}) could not be accessed to verify administrator permissions.`;
    logger.error('Admin edit job aborted because guild could not be resolved.', {
      jobId,
      guildId,
      userId,
      ideologyId,
    });
    await store.updateJob(jobId, {
      status: 'failed',
      lastError: guildError,
      payload: job.payload,
    });
    if (resolvedUser) {
      await sendSafeDm(resolvedUser, `Edit aborted: ${guildError}`);
    }
    return { outcome: 'guild_unavailable' };
  }

  const adminCheck = await reverifyAdminActor(guild, userId, store);
  if (!adminCheck.allowed) {
    await store.updateJob(jobId, {
      status: 'cancelled',
      lastError: adminCheck.reason,
    });
    if (resolvedUser) {
      await sendSafeDm(resolvedUser, `Edit aborted: ${adminCheck.reason}`);
    }
    return { outcome: 'permission_denied' };
  }

  const ideology = await store.findIdeologyById(ideologyId);
  if (!ideology) {
    await store.updateJob(jobId, {
      status: 'failed',
      lastError: `Target ideology (${ideologyId}) no longer exists.`,
    });
    if (resolvedUser) {
      await sendSafeDm(resolvedUser, 'Edit failed because the target ideology no longer exists in the database.');
    }
    return { outcome: 'not_found' };
  }

  if (ideology.deletionStatus === 'pending_deletion') {
    const pendingMsg = `Cannot edit **${ideology.name}** while a deletion cleanup is pending (\`${ideology.pendingDeleteJobId ?? 'unknown'}\`).`;
    await store.updateJob(jobId, {
      status: 'cancelled',
      lastError: pendingMsg,
      payload: job.payload,
    });
    if (resolvedUser) {
      await sendSafeDm(resolvedUser, pendingMsg);
    }
    return { outcome: 'pending_deletion' };
  }

  // 1. Normalizacion (max 500, intentar ampliar <250 sin inventar principios)
  const normalization = await normalizeDescription({
    name: ideology.name,
    description: rawDescription,
    ollamaClient,
    minLength: DESCRIPTION_MIN_LENGTH,
    maxLength: DESCRIPTION_MAX_LENGTH,
    enforceLength: true,
  });

  if (normalization.needsClarification) {
    await store.updateJob(jobId, {
      status: 'completed',
      lastError: 'Awaiting clarification from administrator.',
    });

    if (resolvedUser) {
      const restarted = await startDmSession({
        userId,
        guildId,
        ideologyName: ideology.name,
        mode: 'edit_ideology',
        targetIdeologyId: ideology.id,
        previousDraft: rawDescription,
        awaitingClarification: true,
        context,
      });

      await sendSafeDm(
        resolvedUser,
        [
          `I need a bit more detail to update **${ideology.name}**.`,
          '',
          normalization.clarificationQuestion ||
            `Please expand the description so it reaches ${DESCRIPTION_MIN_LENGTH}-${DESCRIPTION_MAX_LENGTH} characters without inventing principles.`,
          '',
          restarted.ok
            ? 'Reply with additional details (they will be appended to your draft), or type `cancel`.'
            : 'Run `/edit` or `!edit` again with a fuller description.',
        ].join('\n')
      );
    }

    return { outcome: 'clarification_requested' };
  }

  const enforced = enforceMaxDescriptionLength(normalization.descriptionFinal, DESCRIPTION_MAX_LENGTH);

  // 2. Investigar y actualizar estado de existencia y fuentes (sin puerta de aprobacion ordinaria)
  const classified = await researchAndClassifyExistence({
    name: ideology.name,
    description: enforced.text,
    existingIdeology: ideology,
    context,
  });

  // 3. Actualiza ideologies.json preservando id, createdAt, roleId y roleColor
  const updatedIdeology = await store.updateIdeology(ideology.id, {
    description: enforced.text,
    existenceStatus: classified.existenceStatus,
    statusExplanation: classified.statusExplanation,
    sources: classified.sources,
    roleId: ideology.roleId,
    roleColor: ideology.roleColor,
  });

  // 4. Actualiza el mensaje de reaccion existente si existe
  let messageUpdateError = null;
  if (guild && updatedIdeology.reactionMessageId && updatedIdeology.reactionChannelId) {
    const msgRes = await updateReactionRoleMessage({
      guild,
      channelId: updatedIdeology.reactionChannelId,
      messageId: updatedIdeology.reactionMessageId,
      ideology: updatedIdeology,
    });
    if (!msgRes.ok) {
      messageUpdateError = msgRes.error;
    }
  }

  const warnings = [...new Set([...normalization.warnings, ...classified.warnings])].slice(0, 10);

  // Registra la auditoria ANTES de marcar el trabajo como completed/failed
  await store.addAuditLog({
    guildId,
    actorId: userId,
    action: messageUpdateError ? 'IDEOLOGY_EDIT_PARTIAL' : 'IDEOLOGY_EDIT_COMPLETED',
    targetType: 'ideology',
    targetId: updatedIdeology.id,
    details: {
      name: updatedIdeology.name,
      operationId: jobId,
      roleIdPreserved: updatedIdeology.roleId,
      existenceStatus: updatedIdeology.existenceStatus,
      messageUpdateError,
    },
  });

  await store.updateJob(jobId, {
    status: messageUpdateError ? 'failed' : 'completed',
    lastError: messageUpdateError ? sanitizeText(messageUpdateError, 900) : null,
    payload: {
      ...job.payload,
      guildId,
      userId,
      ideologyId: updatedIdeology.id,
      ideologyName: updatedIdeology.name,
      roleIdPreserved: updatedIdeology.roleId,
      reactionMessageUpdated: !messageUpdateError,
    },
  });

  if (resolvedUser) {
    const lines = [
      `**Ideology Updated: ${updatedIdeology.name}**`,
      `**Existence Status:** ${formatExistenceStatus(updatedIdeology.existenceStatus)}`,
      `**New Description:** ${updatedIdeology.description}`,
      `**Role Preserved:** ${updatedIdeology.roleId ? `<@&${updatedIdeology.roleId}>` : 'None assigned yet'}`,
    ];

    if (messageUpdateError) {
      lines.push(
        '',
        `Database updated, but updating the reaction role message failed: ${messageUpdateError}`
      );
    } else if (updatedIdeology.reactionMessageId) {
      lines.push('', 'The existing reaction role message has been updated.');
    }

    if (warnings.length > 0) {
      lines.push('', `**Notes:** ${warnings.slice(0, 3).join(' | ')}`);
    }

    await sendSafeDm(resolvedUser, lines.join('\n'));
  }

  return {
    outcome: 'edited',
    ideology: updatedIdeology,
    messageUpdateError,
  };
}

// Seguimiento en memoria para evitar ejecuciones duplicadas del mismo job de edicion
const inFlightEditJobIds = new Set();

/**
 * Indica si un job de edicion ya esta en cola o ejecutandose en memoria.
 * @param {string} jobId
 * @returns {boolean}
 */
export function isEditJobInFlight(jobId) {
  return inFlightEditJobIds.has(jobId);
}

/**
 * Encola una edicion administrativa persistida en data/jobs.json.
 * @param {object} params
 */
export async function submitAdminEditProposal({
  user,
  userId,
  guildId,
  ideologyId,
  ideologyName,
  rawDescription,
  context,
}) {
  const job = await context.store.addJob({
    type: 'edit_ideology',
    status: 'queued',
    payload: {
      userId,
      guildId,
      ideologyId,
      ideologyName: sanitizeText(ideologyName, LIMITS.MAX_NAME_LENGTH),
      rawDescription: sanitizeText(rawDescription, LIMITS.MAX_DESCRIPTION_LENGTH),
    },
    maxAttempts: 2,
  });

  inFlightEditJobIds.add(job.id);

  // aiQueue gestiona el flujo; OllamaClient utiliza su propia cola dedicada de inferencia (sin deadlock)
  const promise = context.aiQueue
    .enqueue(
      async () => {
        try {
          return await processAdminEditSubmission({
            jobId: job.id,
            user,
            userId,
            guildId,
            ideologyId,
            rawDescription: job.payload.rawDescription,
            context,
          });
        } finally {
          inFlightEditJobIds.delete(job.id);
        }
      },
      `edit-ideology:${job.id}`
    )
    .catch(async (error) => {
      inFlightEditJobIds.delete(job.id);
      if (error?.code === 'QUEUE_CLOSING') {
        logger.info(`Deferred edit job "edit-ideology:${job.id}" for recovery during shutdown.`, {
          jobId: job.id,
          ideologyId,
        });
        return;
      }
      logger.error('Admin edit job failed unexpectedly.', { jobId: job.id, ideologyId, error });
      await context.store
        .updateJob(job.id, {
          status: 'failed',
          lastError: sanitizeText(error?.message || 'Unexpected edit error.', 900),
          payload: job.payload,
        })
        .catch((updateError) => {
          logger.error('Failed to persist failed status for admin edit job.', {
            jobId: job.id,
            ideologyId,
            error: updateError,
          });
        });
    });

  return { jobId: job.id, promise };
}

/**
 * Registra los handlers de confirmacion para operaciones edit_ideology.
 */
export function registerEditingConfirmationHandlers() {
  registerConfirmationHandlers('edit_ideology', {
    async onConfirm(confirmation, _reaction, user, context) {
      const guild = context.client
        ? (context.client.guilds.cache.get(confirmation.guildId) ??
            (await context.client.guilds.fetch(confirmation.guildId).catch(() => null)))
        : null;

      if (!guild) return;

      const adminCheck = await reverifyAdminActor(guild, confirmation.actorId, context.store);
      if (!adminCheck.allowed) {
        await updateEditNotice(
          guild,
          confirmation.channelId,
          confirmation.messageId,
          `Edit confirmation aborted: ${adminCheck.reason}`
        );
        return;
      }

      const ideology = await context.store.findIdeologyById(confirmation.targetId);
      if (!ideology) {
        await updateEditNotice(
          guild,
          confirmation.channelId,
          confirmation.messageId,
          'This ideology no longer exists in the database.'
        );
        return;
      }

      const sessionRes = await startDmSession({
        userId: confirmation.actorId,
        guildId: guild.id,
        ideologyName: ideology.name,
        mode: 'edit_ideology',
        targetIdeologyId: ideology.id,
        context,
      });

      if (!sessionRes.ok) {
        await updateEditNotice(guild, confirmation.channelId, confirmation.messageId, sessionRes.error);
        return;
      }

      const dmRes = await sendSafeDm(user, buildEditInstructionsMessage(ideology.name));
      if (!dmRes.ok) {
        const { cancelDmSession } = await import('../handlers/dm-session-handler.js');
        await cancelDmSession(confirmation.actorId, context.store);
        await updateEditNotice(guild, confirmation.channelId, confirmation.messageId, dmRes.error);
        return;
      }

      await context.store.addAuditLog({
        guildId: guild.id,
        actorId: confirmation.actorId,
        action: 'IDEOLOGY_EDIT_STARTED',
        targetType: 'ideology',
        targetId: ideology.id,
        details: { name: ideology.name },
      });

      await updateEditNotice(
        guild,
        confirmation.channelId,
        confirmation.messageId,
        `Edit confirmed for **${ideology.name}**. Check your direct messages to submit the new description.`
      );
    },
    async onCancel(confirmation, _reaction, _user, context) {
      const name = confirmation.metadata?.ideologyName || 'ideology';
      await context.store.addAuditLog({
        guildId: confirmation.guildId,
        actorId: confirmation.actorId,
        action: 'IDEOLOGY_EDIT_CANCELLED',
        targetType: 'ideology',
        targetId: confirmation.targetId,
        details: { name },
      });
      const guild = context.client
        ? (context.client.guilds?.cache?.get(confirmation.guildId) ??
            (typeof context.client.guilds?.fetch === 'function'
              ? await context.client.guilds.fetch(confirmation.guildId).catch(() => null)
              : null))
        : null;
      if (guild) {
        await updateEditNotice(
          guild,
          confirmation.channelId,
          confirmation.messageId,
          `Edit of **${name}** was cancelled. Nothing was modified.`
        );
      }
    },
    async onTimeout(confirmation, context) {
      const name = confirmation.metadata?.ideologyName || 'ideology';
      const guild = context.client
        ? (context.client.guilds?.cache?.get(confirmation.guildId) ??
            (typeof context.client.guilds?.fetch === 'function'
              ? await context.client.guilds.fetch(confirmation.guildId).catch(() => null)
              : null))
        : null;
      if (guild) {
        await updateEditNotice(
          guild,
          confirmation.channelId,
          confirmation.messageId,
          `Edit confirmation for **${name}** timed out after 60 seconds. Nothing was modified.`
        );
      }
    },
  });
}

/**
 * Inicia el flujo /edit o !edit buscando la ideologia y publicando confirmacion 60s.
 * @param {object} params
 */
export async function initiateEditFlow({ guild, channel, actorId, query, context }) {
  const cleanQuery = sanitizeText(query, 100);
  if (!cleanQuery) {
    return {
      ok: false,
      message: 'Please provide the exact ideology name or ID to edit.',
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
    return {
      ok: false,
      message: `Cannot edit **${ideology.name}** while a deletion cleanup is pending (\`${ideology.pendingDeleteJobId ?? 'unknown'}\`).`,
    };
  }

  const confirmMessage = await channel.send({
    content: redactSecrets(buildEditConfirmationText(ideology)),
    allowedMentions: { parse: [] },
  });
  await confirmMessage.react(CANCEL_EMOJI);
  await confirmMessage.react(CONFIRM_EMOJI);

  await createReactionConfirmation({
    guildId: guild.id,
    channelId: channel.id,
    messageId: confirmMessage.id,
    actorId,
    actionType: 'edit_ideology',
    targetId: ideology.id,
    metadata: {
      ideologyName: ideology.name,
    },
    timeoutMs: CONFIRMATION_TIMEOUT_MS,
    context,
  });

  return {
    ok: true,
    confirmationMessageId: confirmMessage.id,
    message: `Confirmation posted in <#${channel.id}> for editing **${ideology.name}**.`,
  };
}

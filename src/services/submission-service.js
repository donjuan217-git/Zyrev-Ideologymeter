import { hasAdminPermission } from '../utils/admin-check.js';
import { logger } from '../utils/logger.js';
import { LIMITS, sanitizeText } from '../utils/validators.js';
import {
  DESCRIPTION_MAX_LENGTH,
  DESCRIPTION_MIN_LENGTH,
  enforceMaxDescriptionLength,
  normalizeDescription,
  pickDistinctRoleColor,
} from './ai/description-normalizer.js';
import {
  buildAdminCreateInstructionsMessage,
  buildCreateInstructionsMessage,
  startCreateDmSession,
  startDmSession,
} from '../handlers/dm-session-handler.js';
import { isEditJobInFlight, researchAndClassifyExistence } from './editing-service.js';
import {
  attachDiscordMetadata,
  checkDuplicateName,
  checkRequiredChannelsConfigured,
  createApprovedIdeology,
  formatExistenceStatus,
} from './ideology-service.js';
import {
  publishModerationMessage,
  publishReactionRoleMessage,
  sendSafeDm,
} from './publication-service.js';
import { createIdeologyRole } from './role-service.js';

/**
 * Construye el mensaje privado final cuando una ideologia es aceptada.
 * @param {object} ideology
 * @param {string[]} warnings
 * @returns {string}
 */
function buildAcceptedDm(ideology, warnings = []) {
  const lines = [
    `Your ideology proposal **${ideology.name}** has been **Accepted**!`,
    '',
    `**Existence Status:** ${formatExistenceStatus(ideology.existenceStatus)}`,
    `**Published Description:** ${ideology.description}`,
  ];

  if (ideology.roleId && ideology.reactionMessageId) {
    lines.push('', 'Its role and reaction role message have been published in the server.');
  } else {
    lines.push(
      '',
      'Your ideology has been saved, though publishing the Discord role or reaction message encountered an issue. Moderators have been logged to complete setup.'
    );
  }

  if (warnings.length > 0) {
    lines.push('', `**Notes:** ${warnings.slice(0, 3).join(' | ')}`);
  }

  return lines.join('\n');
}

/**
 * Construye el mensaje privado final cuando una ideologia es rechazada.
 * @param {string} name
 * @param {object} evaluation
 * @returns {string}
 */
function buildRejectedDm(name, evaluation) {
  const lines = [
    `Your ideology proposal **${name}** has been **Rejected**.`,
    '',
    `**Reason:** ${evaluation.decisionReason}`,
  ];

  if (evaluation.matches?.length > 0) {
    const matchNames = evaluation.matches.map((m) => m.name).join(', ');
    lines.push(`**Related Existing Entries:** ${matchNames}`);
  }

  if (evaluation.warnings?.length > 0) {
    lines.push(`**Notes:** ${evaluation.warnings.slice(0, 3).join(' | ')}`);
  }

  return lines.join('\n');
}

/**
 * Construye el mensaje privado cuando una ideologia pasa a moderacion (Pending).
 * @param {string} name
 * @param {object} evaluation
 * @param {string} pendingId
 * @returns {string}
 */
function buildPendingDm(name, evaluation, pendingId) {
  return [
    `Your ideology proposal **${name}** is **Pending Review**.`,
    '',
    `**Reason:** ${evaluation.decisionReason}`,
    `**Existence Status:** ${formatExistenceStatus(evaluation.realityStatus)}`,
    `**Proposal ID:** \`${pendingId}\``,
    '',
    'A server moderator will review your submission and make the final decision.',
  ].join('\n');
}

/**
 * Ejecuta el flujo completo de normalizacion, investigacion, evaluacion, persistencia y publicacion
 * para una propuesta recibida por DM o recuperada tras un reinicio.
 * @param {object} params
 * @param {string} params.jobId
 * @param {import('discord.js').User | null} params.user
 * @param {string} params.userId
 * @param {string} params.guildId
 * @param {string} params.ideologyName
 * @param {string} params.rawDescription
 * @param {object} params.context
 */
async function processEvaluationJob({
  jobId,
  user,
  userId,
  guildId,
  ideologyName,
  rawDescription,
  context,
}) {
  const { store, client, ollamaClient, evaluator } = context;
  const resolvedUser = user ?? (client ? await client.users.fetch(userId).catch(() => null) : null);

  const job = await store.findJobById(jobId);
  if (!job) {
    logger.error('Evaluation job not found in jobs.json.', { jobId, ideologyName });
    return { outcome: 'job_not_found' };
  }

  const currentAttempts = job.attempts ?? 0;
  const maxAttempts = job.maxAttempts ?? 3;
  if (currentAttempts >= maxAttempts) {
    const limitMessage = `Maximum evaluation attempts reached (${currentAttempts}/${maxAttempts}). Manual review required.`;
    logger.error('Evaluation job exceeded maxAttempts.', {
      jobId,
      ideologyName,
      attempts: currentAttempts,
      maxAttempts,
    });
    await store.updateJob(jobId, {
      status: 'failed',
      lastError: limitMessage,
      payload: job.payload,
    });
    if (resolvedUser) {
      await sendSafeDm(
        resolvedUser,
        `Your proposal for **${ideologyName}** could not be completed after ${maxAttempts} attempts. A moderator can review it manually.`
      );
    }
    return { outcome: 'max_attempts_exceeded' };
  }

  await store.updateJob(jobId, { status: 'processing', attempts: currentAttempts + 1 });

  // 1. Verifica que los canales requeridos sigan configurados y resuelve el servidor
  const channelCheck = await checkRequiredChannelsConfigured(store, guildId);
  const guild = client
    ? (client.guilds.cache.get(guildId) ?? (await client.guilds.fetch(guildId).catch(() => null)))
    : null;

  // 2. Normaliza primero la descripcion aplicando la regla 250-500 caracteres
  const normalization = await normalizeDescription({
    name: ideologyName,
    description: rawDescription,
    ollamaClient,
    minLength: DESCRIPTION_MIN_LENGTH,
    maxLength: DESCRIPTION_MAX_LENGTH,
    enforceLength: true,
  });

  // Si la descripcion es muy breve (<250) y no se puede ampliar sin inventar ideas, pide aclaracion
  if (normalization.needsClarification) {
    await store.updateJob(jobId, {
      status: 'completed',
      lastError: 'Awaiting user clarification for short description.',
    });

    if (resolvedUser) {
      const restarted = await startCreateDmSession({
        userId,
        guildId,
        ideologyName,
        context,
        previousDraft: rawDescription,
        awaitingClarification: true,
      });

      const clarificationMessage = [
        `I need a bit more detail for **${ideologyName}** before evaluating it.`,
        '',
        normalization.clarificationQuestion ||
          `Please expand on the ideology's core principles so the final description can reach between ${DESCRIPTION_MIN_LENGTH} and ${DESCRIPTION_MAX_LENGTH} characters without inventing information.`,
        '',
        restarted.ok
          ? 'Reply with additional details (they will be appended to your draft), or type `cancel`.'
          : 'Run `/create` or `!create` again with a fuller description.',
      ].join('\n');

      await sendSafeDm(resolvedUser, clarificationMessage);
    }

    return { outcome: 'clarification_requested' };
  }

  // Verificacion obligatoria en JavaScript del limite de 500 caracteres
  const enforcedPreEval = enforceMaxDescriptionLength(
    normalization.descriptionFinal,
    DESCRIPTION_MAX_LENGTH
  );

  // 3. Evita duplicados concurrentes surgidos mientras la propuesta esperaba en cola
  const duplicateCheck = await checkDuplicateName(store, ideologyName, guildId);
  if (duplicateCheck.conflict) {
    await store.updateJob(jobId, {
      status: 'completed',
      lastError: `Duplicate detected (${duplicateCheck.type}).`,
    });

    if (resolvedUser) {
      const detail =
        duplicateCheck.type === 'approved'
          ? 'already exists in the approved ideologies registry.'
          : 'already has an active proposal pending moderator review.';
      await sendSafeDm(
        resolvedUser,
        `Your proposal for **${ideologyName}** could not be processed because it ${detail}`
      );
    }
    return { outcome: 'duplicate_conflict', conflictType: duplicateCheck.type };
  }

  // 4. Investigacion web, comparacion con BD y evaluacion editorial con Ollama
  const existingIdeologies = await store.getAllIdeologies();
  const evalResult = await evaluator.evaluate({
    name: ideologyName,
    description: enforcedPreEval.text,
    existingIdeologies,
  });

  const evaluation = evalResult.evaluation;
  const enforcedFinal = enforceMaxDescriptionLength(
    evaluation.descriptionFinal || enforcedPreEval.text,
    DESCRIPTION_MAX_LENGTH
  );
  const finalDescription = enforcedFinal.text;
  const allWarnings = [...new Set([...normalization.warnings, ...evaluation.warnings])].slice(0, 15);
  if (enforcedFinal.truncated) {
    allWarnings.push(`Final description was trimmed to ${DESCRIPTION_MAX_LENGTH} characters.`);
  }

  // 5. Ejecuta la decision editorial correspondiente
  if (evaluation.decision === 'Rejected') {
    await store.updateJob(jobId, { status: 'completed', lastError: null });
    if (resolvedUser) {
      await sendSafeDm(
        resolvedUser,
        buildRejectedDm(ideologyName, { ...evaluation, warnings: allWarnings })
      );
    }
    return { outcome: 'rejected', evalResult };
  }

  if (evaluation.decision === 'Accepted') {
    // Guarda primero en ideologies.json para no perder nunca la entrada aunque falle Discord
    const savedIdeology = await createApprovedIdeology(store, {
      name: ideologyName,
      description: finalDescription,
      existenceStatus: evaluation.realityStatus,
      statusExplanation: sanitizeText(evaluation.realityExplanation, LIMITS.MAX_STATUS_EXPLANATION_LENGTH),
      sources: evaluation.sources,
      roleColor: evaluation.roleColorHex,
      roleId: null,
      reactionMessageId: null,
      reactionChannelId: null,
      createdBy: userId,
      createdByAdmin: false,
    });

    const publicationErrors = [];
    let roleId = null;
    let reactionMessageId = null;
    let reactionChannelId = null;

    if (guild) {
      const roleRes = await createIdeologyRole({
        guild,
        name: savedIdeology.name,
        roleColor: savedIdeology.roleColor,
        reason: `Approved ideology "${savedIdeology.name}" (${savedIdeology.id})`,
      });

      if (roleRes.ok && roleRes.role) {
        roleId = roleRes.role.id;
      } else if (roleRes.error) {
        publicationErrors.push(roleRes.error);
      }

      if (channelCheck.configured && channelCheck.guildConfig?.reactionChannelId) {
        const pubRes = await publishReactionRoleMessage({
          guild,
          channelId: channelCheck.guildConfig.reactionChannelId,
          ideology: { ...savedIdeology, roleId },
        });

        if (pubRes.ok) {
          reactionMessageId = pubRes.messageId;
          reactionChannelId = pubRes.channelId;
        } else if (pubRes.error) {
          publicationErrors.push(pubRes.error);
        }
      } else {
        publicationErrors.push('Reaction role channel is not configured.');
      }
    } else {
      publicationErrors.push(`Server (${guildId}) could not be fetched for role/message publication.`);
    }

    const updatedIdeology = await attachDiscordMetadata(store, savedIdeology.id, {
      roleId,
      reactionMessageId,
      reactionChannelId,
    });

    await store.updateJob(jobId, {
      status: publicationErrors.length > 0 ? 'failed' : 'completed',
      lastError: publicationErrors.length > 0 ? sanitizeText(publicationErrors.join(' | '), 900) : null,
      payload: {
        ...job.payload,
        guildId,
        userId,
        ideologyName,
        ideologyId: savedIdeology.id,
        roleId,
        reactionMessageId,
        reactionChannelId,
        recoverablePublication: publicationErrors.length > 0,
      },
    });

    if (resolvedUser) {
      await sendSafeDm(resolvedUser, buildAcceptedDm(updatedIdeology, allWarnings));
    }

    return {
      outcome: 'accepted',
      ideology: updatedIdeology,
      publicationErrors,
    };
  }

  // Decision: Pending (incluye fallos de Ollama o salida invalida tras reintento)
  const reviewReasons = [evaluation.decisionReason, ...allWarnings]
    .map((item) => sanitizeText(item, LIMITS.MAX_REASON_LENGTH))
    .filter(Boolean)
    .slice(0, LIMITS.MAX_REASONS_COUNT);

  const pendingEntry = await store.addPending({
    guildId,
    ideology: {
      name: ideologyName,
      description: finalDescription,
      existenceStatus: evaluation.realityStatus,
      statusExplanation: sanitizeText(evaluation.realityExplanation, LIMITS.MAX_STATUS_EXPLANATION_LENGTH),
      roleColor: evaluation.roleColorHex,
    },
    authorId: userId,
    authorTag: resolvedUser?.tag ?? null,
    analysisResult: {
      decision: evaluation.decision,
      decisionReason: evaluation.decisionReason,
      normalization: normalization.normalization,
      duplicateAssessment: evaluation.duplicateAssessment,
      matches: evaluation.matches,
      editorialChecks: evaluation.editorialChecks,
      status: evalResult.status,
      requiresEvaluationRetry: Boolean(evalResult.requiresEvaluationRetry),
    },
    reviewReasons,
    sources: evaluation.sources,
    status: 'pending',
  });

  let modError = null;
  if (guild && channelCheck.guildConfig?.moderationChannelId) {
    const modPub = await publishModerationMessage({
      guild,
      channelId: channelCheck.guildConfig.moderationChannelId,
      pendingEntry,
    });

    if (modPub.ok) {
      await store.updatePending(pendingEntry.id, {
        moderationMessageId: modPub.messageId,
        moderationChannelId: modPub.channelId,
      });
    } else {
      modError = modPub.error;
    }
  } else {
    modError = 'Moderation channel is unavailable or not configured.';
  }

  await store.updateJob(jobId, {
    status: modError ? 'failed' : 'completed',
    lastError: modError ? sanitizeText(modError, 900) : null,
    payload: {
      ...job.payload,
      guildId,
      userId,
      ideologyName,
      pendingId: pendingEntry.id,
      requiresEvaluationRetry: Boolean(evalResult.requiresEvaluationRetry),
    },
  });

  if (resolvedUser) {
    await sendSafeDm(resolvedUser, buildPendingDm(ideologyName, evaluation, pendingEntry.id));
  }

  return { outcome: 'pending', pendingEntry, moderationError: modError };
}

// Seguimiento en memoria para impedir procesar dos veces el mismo job en vuelo
const inFlightSubmissionJobIds = new Set();

/**
 * Encola un trabajo garantizando no duplicar ejecuciones del mismo jobId,
 * registrando errores y actualizando el estado persistido si falla.
 * @param {object} params
 */
function enqueueTrackedJob({ jobId, label, context, task }) {
  if (inFlightSubmissionJobIds.has(jobId)) {
    return null;
  }

  inFlightSubmissionJobIds.add(jobId);

  return context.aiQueue
    .enqueue(async () => {
      try {
        return await task();
      } finally {
        inFlightSubmissionJobIds.delete(jobId);
      }
    }, label)
    .catch(async (error) => {
      inFlightSubmissionJobIds.delete(jobId);
      if (error?.code === 'QUEUE_CLOSING') {
        logger.info(`Deferred queued job "${label}" for recovery during shutdown.`, { jobId });
        return;
      }
      logger.error(`Queued job "${label}" failed unexpectedly.`, {
        jobId,
        error,
      });
      await context.store
        .updateJob(jobId, {
          status: 'failed',
          lastError: sanitizeText(error?.message || 'Unexpected job execution error.', 900),
        })
        .catch((updateError) => {
          logger.error('Failed to persist failed status for queued job.', {
            jobId,
            label,
            error: updateError,
          });
        });
    });
}

/**
 * Persiste una propuesta recibida en jobs.json y la encola de forma secuencial sin bloquear el bot.
 * @param {object} params
 */
export async function submitIdeologyProposal({
  user,
  userId,
  guildId,
  ideologyName,
  rawDescription,
  context,
}) {
  const job = await context.store.addJob({
    type: 'evaluate_ideology',
    status: 'queued',
    payload: {
      userId,
      guildId,
      ideologyName: sanitizeText(ideologyName, LIMITS.MAX_NAME_LENGTH),
      rawDescription: sanitizeText(rawDescription, LIMITS.MAX_DESCRIPTION_LENGTH),
    },
    maxAttempts: 3,
  });

  // Encola el flujo en aiQueue; OllamaClient usa su propia cola dedicada de inferencia (sin deadlock)
  const queuePromise = enqueueTrackedJob({
    jobId: job.id,
    label: `evaluate-ideology:${job.id}`,
    context,
    task: () =>
      processEvaluationJob({
        jobId: job.id,
        user,
        userId,
        guildId,
        ideologyName: job.payload.ideologyName,
        rawDescription: job.payload.rawDescription,
        context,
      }),
  });

  return { jobId: job.id, promise: queuePromise };
}

/**
 * Reanuda tareas persistentes de evaluacion que quedaron en cola o interrumpidas antes de un reinicio.
 * @param {object} context
 * @returns {Promise<number>}
 */
export async function recoverQueuedEvaluationJobs(context) {
  const jobs = await context.store.getRecoverableJobs();
  const evalJobs = jobs.filter(
    (job) =>
      job.type === 'evaluate_ideology' &&
      job.payload?.userId &&
      job.payload?.guildId &&
      job.payload?.ideologyName &&
      job.payload?.rawDescription
  );

  let scheduled = 0;
  for (const job of evalJobs) {
    try {
      const currentAttempts = job.attempts ?? 0;
      const maxAttempts = job.maxAttempts ?? 3;
      if (currentAttempts >= maxAttempts) {
        const limitMessage = `Maximum evaluation attempts reached (${currentAttempts}/${maxAttempts}). Manual review required.`;
        logger.error('Skipping evaluation job recovery because maxAttempts was reached.', {
          jobId: job.id,
          attempts: currentAttempts,
          maxAttempts,
        });
        await context.store.updateJob(job.id, {
          status: 'failed',
          lastError: limitMessage,
          payload: job.payload,
        });
        continue;
      }

      const promise = enqueueTrackedJob({
        jobId: job.id,
        label: `recover-evaluate:${job.id}`,
        context,
        task: () =>
          processEvaluationJob({
            jobId: job.id,
            user: null,
            userId: job.payload.userId,
            guildId: job.payload.guildId,
            ideologyName: job.payload.ideologyName,
            rawDescription: job.payload.rawDescription,
            context,
          }),
      });
      if (promise) {
        scheduled += 1;
      }
    } catch (error) {
      logger.error('Failed to schedule recovered evaluation job.', {
        jobId: job.id,
        error,
      });
      await context.store
        .updateJob(job.id, {
          status: 'failed',
          lastError: sanitizeText(error?.message || 'Evaluation recovery scheduling failed.', 900),
          payload: job.payload,
        })
        .catch((updateError) => {
          logger.error('Failed to persist recovery failure for evaluation job.', {
            jobId: job.id,
            error: updateError,
          });
        });
    }
  }

  return scheduled;
}

/**
 * Envia el DM inicial de /create o !create y abre la sesion persistente.
 * @param {object} params
 * @param {import('discord.js').User} params.user
 * @param {string} params.guildId
 * @param {string} params.ideologyName
 * @param {object} params.context
 */
export async function initiateCreateFlow({ user, guildId, ideologyName, context }) {
  const cleanName = sanitizeText(ideologyName, LIMITS.MAX_NAME_LENGTH);
  if (!cleanName) {
    return {
      ok: false,
      message: 'Please provide a valid ideology name. Example: `/create Social Democracy` or `!create Social Democracy`.',
    };
  }

  const channelCheck = await checkRequiredChannelsConfigured(context.store, guildId);
  if (!channelCheck.configured) {
    return {
      ok: false,
      message: `Cannot start ideology submission because the following required channel(s) are not configured yet: ${channelCheck.missing.join(' and ')}. Ask an administrator to run \`/set-channel\`.`,
    };
  }

  const duplicateCheck = await checkDuplicateName(context.store, cleanName, guildId);
  if (duplicateCheck.conflict) {
    const reason =
      duplicateCheck.type === 'approved'
        ? `The ideology **${cleanName}** is already registered.`
        : `There is already a pending proposal for **${cleanName}** awaiting moderator review.`;
    return { ok: false, message: reason };
  }

  const sessionRes = await startCreateDmSession({
    userId: user.id,
    guildId,
    ideologyName: cleanName,
    context,
  });

  if (!sessionRes.ok) {
    return { ok: false, message: sessionRes.error };
  }

  const dmResult = await sendSafeDm(user, buildCreateInstructionsMessage(cleanName));
  if (!dmResult.ok) {
    // Si no se pudo entregar el DM, libera la sesion y actualiza su estado persistido
    const { cancelDmSession } = await import('../handlers/dm-session-handler.js');
    await cancelDmSession(user.id, context.store);
    return { ok: false, message: dmResult.error };
  }

  return {
    ok: true,
    message: `I sent you a direct message with instructions to submit **${cleanName}**. Please reply there within 10 minutes.`,
  };
}

/**
 * Ejecuta el registro administrativo directo sin puerta editorial Accepted/Rejected/Pending.
 * Sigue normalizando (<=500), investigando y clasificando existencia, creando rol y mensaje.
 * @param {object} params
 */
async function processAdminCreateJob({
  jobId,
  user,
  userId,
  guildId,
  ideologyName,
  rawDescription,
  context,
}) {
  const { store, client, ollamaClient } = context;
  const resolvedUser = user ?? (client ? await client.users.fetch(userId).catch(() => null) : null);

  const job = await store.findJobById(jobId);
  if (!job) {
    logger.error('Admin create job not found in jobs.json.', { jobId, ideologyName });
    return { outcome: 'job_not_found' };
  }

  const currentAttempts = job.attempts ?? 0;
  const maxAttempts = job.maxAttempts ?? 2;
  if (currentAttempts >= maxAttempts) {
    const limitMessage = `Maximum admin creation attempts reached (${currentAttempts}/${maxAttempts}). Manual intervention required.`;
    logger.error('Admin create job exceeded maxAttempts.', {
      jobId,
      ideologyName,
      attempts: currentAttempts,
      maxAttempts,
    });
    await store.updateJob(jobId, {
      status: 'failed',
      lastError: limitMessage,
      payload: job.payload,
    });
    if (resolvedUser) {
      await sendSafeDm(resolvedUser, `Admin creation aborted: ${limitMessage}`);
    }
    return { outcome: 'max_attempts_exceeded' };
  }

  await store.updateJob(jobId, { status: 'processing', attempts: currentAttempts + 1 });

  const guild = client
    ? (client.guilds.cache.get(guildId) ?? (await client.guilds.fetch(guildId).catch(() => null)))
    : null;
  const guildConfig = await store.getGuildConfig(guildId);

  // Re-verifica permisos administrativos inmediatamente antes de registrar (fail-closed si el servidor no responde)
  if (!guild) {
    const guildError = `Server (${guildId}) could not be accessed to verify administrator permissions.`;
    logger.error('Admin create job aborted because guild could not be resolved.', {
      jobId,
      guildId,
      userId,
      ideologyName,
    });
    await store.updateJob(jobId, {
      status: 'failed',
      lastError: guildError,
      payload: job.payload,
    });
    if (resolvedUser) {
      await sendSafeDm(resolvedUser, `Admin creation aborted: ${guildError}`);
    }
    return { outcome: 'guild_unavailable' };
  }

  const member = await guild.members.fetch(userId).catch(() => null);
  const adminCheck = hasAdminPermission({ member, guildConfig });
  if (!adminCheck.allowed) {
    await store.updateJob(jobId, { status: 'cancelled', lastError: adminCheck.reason });
    if (resolvedUser) {
      await sendSafeDm(resolvedUser, `Admin creation aborted: ${adminCheck.reason}`);
    }
    return { outcome: 'permission_denied' };
  }

  // Impide duplicados contra ideologias existentes
  const duplicateCheck = await checkDuplicateName(store, ideologyName, guildId);
  if (duplicateCheck.conflict && duplicateCheck.type === 'approved') {
    await store.updateJob(jobId, {
      status: 'failed',
      lastError: `Duplicate ideology name: "${ideologyName}".`,
    });
    if (resolvedUser) {
      await sendSafeDm(
        resolvedUser,
        `Cannot register **${ideologyName}** because an ideology with that name already exists.`
      );
    }
    return { outcome: 'duplicate_conflict' };
  }

  const normalization = await normalizeDescription({
    name: ideologyName,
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
        ideologyName,
        mode: 'create_admin',
        previousDraft: rawDescription,
        awaitingClarification: true,
        context,
      });

      await sendSafeDm(
        resolvedUser,
        [
          `I need a bit more detail for **${ideologyName}** before registering it.`,
          '',
          normalization.clarificationQuestion ||
            `Please expand the description to between ${DESCRIPTION_MIN_LENGTH} and ${DESCRIPTION_MAX_LENGTH} characters without inventing principles.`,
          '',
          restarted.ok
            ? 'Reply with additional details (they will be appended to your draft), or type `cancel`.'
            : 'Run `/create-admin` or `!createadmin` again with a fuller description.',
        ].join('\n')
      );
    }

    return { outcome: 'clarification_requested' };
  }

  const enforced = enforceMaxDescriptionLength(normalization.descriptionFinal, DESCRIPTION_MAX_LENGTH);

  // Investiga y clasifica estado de existencia sin pasar por decision editorial
  const classified = await researchAndClassifyExistence({
    name: ideologyName,
    description: enforced.text,
    context,
  });

  const existingColors = (await store.getAllIdeologies()).map((item) => item.roleColor);
  const colorChoice = pickDistinctRoleColor(classified.roleColor, existingColors);

  const savedIdeology = await createApprovedIdeology(store, {
    name: ideologyName,
    description: enforced.text,
    existenceStatus: classified.existenceStatus,
    statusExplanation: classified.statusExplanation,
    sources: classified.sources,
    roleColor: colorChoice.color,
    roleId: null,
    reactionMessageId: null,
    reactionChannelId: null,
    createdBy: userId,
    createdByAdmin: true,
  });

  const publicationErrors = [];
  let roleId = null;
  let reactionMessageId = null;
  let reactionChannelId = null;

  if (guild) {
    const roleRes = await createIdeologyRole({
      guild,
      name: savedIdeology.name,
      roleColor: savedIdeology.roleColor,
      reason: `Admin-created ideology "${savedIdeology.name}" (${savedIdeology.id}) by ${userId}`,
    });

    if (roleRes.ok && roleRes.role) {
      roleId = roleRes.role.id;
    } else if (roleRes.error) {
      publicationErrors.push(roleRes.error);
    }

    if (guildConfig?.reactionChannelId) {
      const pubRes = await publishReactionRoleMessage({
        guild,
        channelId: guildConfig.reactionChannelId,
        ideology: { ...savedIdeology, roleId },
      });
      if (pubRes.ok) {
        reactionMessageId = pubRes.messageId;
        reactionChannelId = pubRes.channelId;
      } else if (pubRes.error) {
        publicationErrors.push(pubRes.error);
      }
    } else {
      publicationErrors.push('Reaction role channel is not configured.');
    }
  } else {
    publicationErrors.push(`Server (${guildId}) could not be fetched for role/message publication.`);
  }

  const updatedIdeology = await attachDiscordMetadata(store, savedIdeology.id, {
    roleId,
    reactionMessageId,
    reactionChannelId,
  });

  // Registra la auditoria ANTES de marcar el trabajo como completed/failed
  await store.addAuditLog({
    guildId,
    actorId: userId,
    action: publicationErrors.length > 0 ? 'IDEOLOGY_CREATE_ADMIN_PARTIAL' : 'IDEOLOGY_CREATE_ADMIN_COMPLETED',
    targetType: 'ideology',
    targetId: savedIdeology.id,
    details: {
      name: savedIdeology.name,
      operationId: jobId,
      createdByAdmin: true,
      existenceStatus: savedIdeology.existenceStatus,
      roleId,
      reactionMessageId,
      publicationErrors,
    },
  });

  await store.updateJob(jobId, {
    status: publicationErrors.length > 0 ? 'failed' : 'completed',
    lastError: publicationErrors.length > 0 ? sanitizeText(publicationErrors.join(' | '), 900) : null,
    payload: {
      ...job.payload,
      guildId,
      userId,
      ideologyName,
      ideologyId: savedIdeology.id,
      roleId,
      reactionMessageId,
      reactionChannelId,
      recoverablePublication: publicationErrors.length > 0,
    },
  });

  if (resolvedUser) {
    const warnings = [...new Set([...normalization.warnings, ...classified.warnings])].slice(0, 5);
    const lines = [
      `**Admin Registration Complete: ${updatedIdeology.name}**`,
      `**Existence Status:** ${formatExistenceStatus(updatedIdeology.existenceStatus)}`,
      `**Published Description:** ${updatedIdeology.description}`,
      roleId && reactionMessageId
        ? 'The Discord role and reaction role message have been created and published.'
        : `Saved in database, though publication had issues: ${publicationErrors.join(' | ')}`,
    ];
    if (warnings.length > 0) {
      lines.push('', `**Notes:** ${warnings.slice(0, 3).join(' | ')}`);
    }
    await sendSafeDm(resolvedUser, lines.join('\n'));
  }

  return {
    outcome: 'admin_created',
    ideology: updatedIdeology,
    publicationErrors,
  };
}

/**
 * Encola una creacion administrativa persistida en jobs.json.
 * @param {object} params
 */
export async function submitAdminCreateProposal({
  user,
  userId,
  guildId,
  ideologyName,
  rawDescription,
  context,
}) {
  const job = await context.store.addJob({
    type: 'admin_create_ideology',
    status: 'queued',
    payload: {
      userId,
      guildId,
      ideologyName: sanitizeText(ideologyName, LIMITS.MAX_NAME_LENGTH),
      rawDescription: sanitizeText(rawDescription, LIMITS.MAX_DESCRIPTION_LENGTH),
    },
    maxAttempts: 2,
  });

  const promise = enqueueTrackedJob({
    jobId: job.id,
    label: `admin-create:${job.id}`,
    context,
    task: () =>
      processAdminCreateJob({
        jobId: job.id,
        user,
        userId,
        guildId,
        ideologyName: job.payload.ideologyName,
        rawDescription: job.payload.rawDescription,
        context,
      }),
  });

  return { jobId: job.id, promise };
}

/**
 * Inicia el flujo DM para /create-admin y !createadmin.
 * @param {object} params
 */
export async function initiateAdminCreateFlow({ user, guildId, ideologyName, context }) {
  const cleanName = sanitizeText(ideologyName, LIMITS.MAX_NAME_LENGTH);
  if (!cleanName) {
    return {
      ok: false,
      message: 'Please provide a valid ideology name. Example: `/create-admin Social Democracy` or `!createadmin Social Democracy`.',
    };
  }

  const guildConfig = await context.store.getGuildConfig(guildId);
  if (!guildConfig?.reactionChannelId) {
    return {
      ok: false,
      message: 'Cannot start administrative registration because the reaction role channel is not configured yet. Run `/set-channel` first.',
    };
  }

  const approvedConflict = await context.store.findIdeologyByName(cleanName);
  if (approvedConflict) {
    return {
      ok: false,
      message: `An ideology named **${cleanName}** already exists in the registry.`,
    };
  }

  const sessionRes = await startDmSession({
    userId: user.id,
    guildId,
    ideologyName: cleanName,
    mode: 'create_admin',
    context,
  });

  if (!sessionRes.ok) {
    return { ok: false, message: sessionRes.error };
  }

  const dmResult = await sendSafeDm(user, buildAdminCreateInstructionsMessage(cleanName));
  if (!dmResult.ok) {
    const { cancelDmSession } = await import('../handlers/dm-session-handler.js');
    await cancelDmSession(user.id, context.store);
    return { ok: false, message: dmResult.error };
  }

  return {
    ok: true,
    message: `I sent you a direct message with instructions to register **${cleanName}**. Please reply there within 10 minutes.`,
  };
}

/**
 * Recupera tareas en cola de creacion administrativa y edicion tras un reinicio.
 * @param {object} context
 * @returns {Promise<number>}
 */
export async function recoverAdminQueuedJobs(context) {
  const jobs = await context.store.getRecoverableJobs();
  let count = 0;

  for (const job of jobs) {
    const isAdminCreate =
      job.type === 'admin_create_ideology' &&
      job.payload?.userId &&
      job.payload?.guildId &&
      job.payload?.ideologyName &&
      job.payload?.rawDescription;

    const isAdminEdit =
      job.type === 'edit_ideology' &&
      job.payload?.userId &&
      job.payload?.guildId &&
      job.payload?.ideologyId &&
      job.payload?.rawDescription;

    if (!isAdminCreate && !isAdminEdit) {
      continue;
    }

    try {
      const currentAttempts = job.attempts ?? 0;
      const maxAttempts = job.maxAttempts ?? 2;
      if (currentAttempts >= maxAttempts) {
        const limitMessage = `Maximum admin job attempts reached (${currentAttempts}/${maxAttempts}). Manual intervention required.`;
        logger.error('Skipping admin job recovery because maxAttempts was reached.', {
          jobId: job.id,
          type: job.type,
          attempts: currentAttempts,
          maxAttempts,
        });
        await context.store.updateJob(job.id, {
          status: 'failed',
          lastError: limitMessage,
          payload: job.payload,
        });
        continue;
      }

      if (isAdminCreate) {
        const promise = enqueueTrackedJob({
          jobId: job.id,
          label: `recover-admin-create:${job.id}`,
          context,
          task: () =>
            processAdminCreateJob({
              jobId: job.id,
              user: null,
              userId: job.payload.userId,
              guildId: job.payload.guildId,
              ideologyName: job.payload.ideologyName,
              rawDescription: job.payload.rawDescription,
              context,
            }),
        });
        if (promise) {
          count += 1;
        }
      } else if (isAdminEdit) {
        if (isEditJobInFlight(job.id)) {
          continue;
        }
        const { processAdminEditSubmission } = await import('./editing-service.js');
        const promise = enqueueTrackedJob({
          jobId: job.id,
          label: `recover-edit:${job.id}`,
          context,
          task: () =>
            processAdminEditSubmission({
              jobId: job.id,
              user: null,
              userId: job.payload.userId,
              guildId: job.payload.guildId,
              ideologyId: job.payload.ideologyId,
              rawDescription: job.payload.rawDescription,
              context,
            }),
        });
        if (promise) {
          count += 1;
        }
      }
    } catch (error) {
      logger.error('Failed to schedule recovered admin job.', {
        jobId: job.id,
        type: job.type,
        error,
      });
      await context.store
        .updateJob(job.id, {
          status: 'failed',
          lastError: sanitizeText(error?.message || 'Admin recovery scheduling failed.', 900),
          payload: job.payload,
        })
        .catch((updateError) => {
          logger.error('Failed to persist recovery failure for admin job.', {
            jobId: job.id,
            type: job.type,
            error: updateError,
          });
        });
    }
  }

  return count;
}

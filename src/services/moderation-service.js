import { hasAdminPermission } from '../utils/admin-check.js';
import { logger, redactSecrets } from '../utils/logger.js';
import { sanitizeText } from '../utils/validators.js';
import { pickDistinctRoleColor } from './ai/description-normalizer.js';
import {
  attachDiscordMetadata,
  createApprovedIdeology,
  formatExistenceStatus,
} from './ideology-service.js';
import {
  buildModerationActionRow,
  publishReactionRoleMessage,
  sendSafeDm,
} from './publication-service.js';
import { createIdeologyRole } from './role-service.js';

// Bloqueo en memoria para impedir que dos clics simultaneos procesen la misma propuesta dos veces
const processingPendingIds = new Set();

/**
 * Actualiza el mensaje de moderacion deshabilitando botones y reflejando la decision final.
 * @param {import('discord.js').Guild} guild
 * @param {string | null} channelId
 * @param {string | null} messageId
 * @param {string} statusText
 * @param {string} pendingId
 */
async function finalizeModerationMessage(guild, channelId, messageId, statusText, pendingId) {
  if (!guild || !channelId || !messageId) return;
  try {
    const channel = guild.channels.cache.get(channelId) ?? (await guild.channels.fetch(channelId).catch(() => null));
    if (!channel?.messages?.fetch) return;
    const message = await channel.messages.fetch(messageId).catch(() => null);
    if (!message || typeof message.edit !== 'function') return;

    await message.edit({
      content: redactSecrets(statusText),
      components: [buildModerationActionRow(pendingId, { disabled: true })],
      allowedMentions: { parse: [] },
    });
  } catch (error) {
    logger.warn('Failed to update moderation message after decision.', {
      channelId,
      messageId,
      pendingId,
      error,
    });
  }
}

/**
 * Notifica al autor original mediante DM sobre la aprobacion o rechazo de su propuesta.
 * @param {import('discord.js').Client | null | undefined} client
 * @param {string} authorId
 * @param {string} content
 */
async function notifyAuthor(client, authorId, content) {
  if (!client?.users?.fetch || !authorId) return;
  const user = await client.users.fetch(authorId).catch(() => null);
  if (user) {
    await sendSafeDm(user, content);
  }
}

/**
 * Ejecuta la aprobacion o rechazo de una propuesta pendiente con proteccion contra doble ejecucion,
 * verificacion inmediata de permisos y snapshot previo en jobs.json para recuperacion.
 * @param {object} params
 * @param {'approve' | 'reject'} params.action
 * @param {string} params.pendingId
 * @param {import('discord.js').Guild} params.guild
 * @param {string} params.actorId
 * @param {object} params.context
 */
export async function processModerationDecision({
  action,
  pendingId,
  guild,
  actorId,
  context,
}) {
  const { store, client } = context;

  if (!guild || !pendingId || (action !== 'approve' && action !== 'reject')) {
    return { ok: false, message: 'Invalid moderation action request.' };
  }

  // Re-verifica permisos administrativos inmediatamente antes de operar
  const guildConfig = await store.getGuildConfig(guild.id);
  const member = await guild.members.fetch(actorId).catch(() => null);
  const adminCheck = hasAdminPermission({ member, guildConfig });
  if (!adminCheck.allowed) {
    return { ok: false, message: adminCheck.reason };
  }

  // Proteccion inmediata en memoria contra doble clic concurrente
  if (processingPendingIds.has(pendingId)) {
    return {
      ok: false,
      alreadyProcessed: true,
      message: 'This proposal is already being processed by another moderator action.',
    };
  }

  processingPendingIds.add(pendingId);

  try {
    const pending = await store.findPendingById(pendingId);
    if (!pending) {
      return {
        ok: false,
        alreadyProcessed: true,
        message: 'This proposal has already been processed or no longer exists.',
      };
    }

    // Impide que administradores de otro servidor aprueben o rechacen propuestas ajenas
    if (pending.guildId && pending.guildId !== guild.id) {
      return {
        ok: false,
        message: 'This proposal belongs to a different server and cannot be moderated here.',
      };
    }

    if (pending.status !== 'pending') {
      return {
        ok: false,
        alreadyProcessed: true,
        message: `This proposal is no longer awaiting decision (current status: \`${pending.status}\`).`,
      };
    }

    // Marca atomicamente under_review antes de cualquier efecto secundario
    await store.updatePending(pendingId, { status: 'under_review' });

    const jobType = action === 'approve' ? 'moderation_approve' : 'moderation_reject';
    const opJob = await store.addJob({
      type: jobType,
      status: 'processing',
      attempts: 1,
      payload: {
        guildId: guild.id,
        actorId,
        pendingSnapshot: structuredClone(pending),
      },
      maxAttempts: 2,
    });

    const ideologyName = pending.ideology.name;

    try {
      if (action === 'reject') {
        await store.deletePending(pendingId);

        // Registra la auditoria ANTES de marcar el trabajo como completed
        await store.addAuditLog({
          guildId: guild.id,
          actorId,
          action: 'PROPOSAL_REJECTED',
          targetType: 'pending',
          targetId: pendingId,
          details: {
            name: ideologyName,
            authorId: pending.authorId,
            operationId: opJob.id,
          },
        });

        await store.updateJob(opJob.id, { status: 'completed', lastError: null });

        await finalizeModerationMessage(
          guild,
          pending.moderationChannelId,
          pending.moderationMessageId,
          `Rejected by <@${actorId}>.`,
          pendingId
        );

        await notifyAuthor(
          client,
          pending.authorId,
          [
            `Your ideology proposal **${ideologyName}** was **Rejected** by a moderator.`,
            '',
            `Proposal ID: \`${pendingId}\``,
          ].join('\n')
        );

        return {
          ok: true,
          action: 'reject',
          operationId: opJob.id,
          message: `Proposal **${ideologyName}** has been rejected and removed from pending review.`,
        };
      }

      // Flujo Approve: evita duplicados antes de eliminar de pending.json
      const duplicate = await store.findIdeologyByName(ideologyName);
      if (duplicate) {
        await store.deletePending(pendingId);
        await store.addAuditLog({
          guildId: guild.id,
          actorId,
          action: 'PROPOSAL_APPROVE_DUPLICATE_CONFLICT',
          targetType: 'pending',
          targetId: pendingId,
          details: {
            name: ideologyName,
            existingId: duplicate.id,
            operationId: opJob.id,
          },
        });
        await store.updateJob(opJob.id, {
          status: 'failed',
          lastError: `Duplicate ideology "${ideologyName}" already exists (${duplicate.id}).`,
        });

        await finalizeModerationMessage(
          guild,
          pending.moderationChannelId,
          pending.moderationMessageId,
          `Approval skipped by <@${actorId}>: **${ideologyName}** already exists in the registry.`,
          pendingId
        );

        return {
          ok: false,
          message: `Cannot approve **${ideologyName}** because it already exists in \`ideologies.json\`. The duplicate pending entry was removed.`,
        };
      }

      // 1. Elimina la propuesta de pending.json (el snapshot completo queda respaldado en jobs.json)
      await store.deletePending(pendingId);

      // 2. Incorpora los datos al registro unico ideologies.json
      const existingColors = (await store.getAllIdeologies()).map((item) => item.roleColor);
      const colorChoice = pickDistinctRoleColor(pending.ideology.roleColor, existingColors);

      const savedIdeology = await createApprovedIdeology(store, {
        name: ideologyName,
        category: pending.ideology.category ?? null,
        entryType: pending.ideology.entryType ?? 'ideology',
        description: pending.ideology.description,
        existenceStatus: pending.ideology.existenceStatus || 'unverified',
        statusExplanation:
          pending.ideology.statusExplanation ||
          'Approved manually by a server moderator.',
        sources: pending.sources ?? [],
        roleColor: colorChoice.color,
        roleId: null,
        reactionMessageId: null,
        reactionChannelId: null,
        createdBy: pending.authorId,
        createdByAdmin: false,
      });

      // 3. Crea el rol de Discord y 4. Publica el mensaje de reaccion
      const publicationErrors = [];
      let roleId = null;
      let reactionMessageId = null;
      let reactionChannelId = null;

      const roleRes = await createIdeologyRole({
        guild,
        name: savedIdeology.name,
        roleColor: savedIdeology.roleColor,
        reason: `Approved by moderator ${actorId} for proposal ${pendingId}.`,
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

      await attachDiscordMetadata(store, savedIdeology.id, {
        roleId,
        reactionMessageId,
        reactionChannelId,
      });

      // Registra la auditoria ANTES de marcar el trabajo como completed/failed
      await store.addAuditLog({
        guildId: guild.id,
        actorId,
        action: publicationErrors.length > 0 ? 'PROPOSAL_APPROVED_PARTIAL' : 'PROPOSAL_APPROVED',
        targetType: 'ideology',
        targetId: savedIdeology.id,
        details: {
          name: savedIdeology.name,
          pendingId,
          authorId: pending.authorId,
          operationId: opJob.id,
          publicationErrors,
        },
      });

      await store.updateJob(opJob.id, {
        status: publicationErrors.length > 0 ? 'failed' : 'completed',
        lastError: publicationErrors.length > 0 ? sanitizeText(publicationErrors.join(' | '), 900) : null,
        payload: {
          ...opJob.payload,
          ideologyId: savedIdeology.id,
          roleId,
          reactionMessageId,
          reactionChannelId,
          publicationErrors,
          recoverablePublication: publicationErrors.length > 0,
        },
      });

      const modStatusText =
        publicationErrors.length > 0
          ? `Approved by <@${actorId}> (saved to database; publication issues: ${publicationErrors.join(' | ')}).`
          : `Approved by <@${actorId}> and published!`;

      await finalizeModerationMessage(
        guild,
        pending.moderationChannelId,
        pending.moderationMessageId,
        modStatusText,
        pendingId
      );

      // 5. Notifica al autor mediante DM
      await notifyAuthor(
        client,
        pending.authorId,
        [
          `Your ideology proposal **${savedIdeology.name}** has been **Approved** by a moderator!`,
          '',
          `**Existence Status:** ${formatExistenceStatus(savedIdeology.existenceStatus)}`,
          `**Description:** ${savedIdeology.description}`,
        ].join('\n')
      );

      return {
        ok: publicationErrors.length === 0,
        partial: publicationErrors.length > 0,
        action: 'approve',
        ideologyId: savedIdeology.id,
        operationId: opJob.id,
        message:
          publicationErrors.length > 0
            ? `Proposal **${savedIdeology.name}** was approved and saved, but publication had issues: ${publicationErrors.join(' | ')}`
            : `Proposal **${savedIdeology.name}** has been approved, created, and published.`,
      };
    } catch (error) {
      logger.error('Failed while executing moderation decision.', {
        pendingId,
        action,
        operationId: opJob.id,
        error,
      });
      await store
        .updateJob(opJob.id, {
          status: 'failed',
          lastError: sanitizeText(error?.message || 'Unexpected moderation execution error.', 900),
          payload: opJob.payload,
        })
        .catch((updateError) => {
          logger.error('Failed to persist failed moderation job status.', {
            operationId: opJob.id,
            error: updateError,
          });
        });
      throw error;
    }
  } finally {
    processingPendingIds.delete(pendingId);
  }
}

/**
 * Recupera aprobaciones que quedaron interrumpidas entre el borrado de pending.json y el alta en ideologies.json.
 * @param {object} context
 * @returns {Promise<number>}
 */
export async function recoverIncompleteModerationJobs(context) {
  const processingJobs = await context.store.getAllJobs({ status: ['processing'] });
  const modJobs = processingJobs.filter(
    (job) =>
      (job.type === 'moderation_approve' || job.type === 'moderation_reject') &&
      job.payload?.pendingSnapshot
  );
  const activePendingIds = new Set();
  let recovered = 0;

  for (const job of modJobs) {
    const snap = job.payload.pendingSnapshot;
    if (snap.id) {
      activePendingIds.add(snap.id);
    }

    try {
      if (job.type === 'moderation_reject') {
        if (snap.id && (await context.store.findPendingById(snap.id))) {
          await context.store.deletePending(snap.id);
        }
        await context.store.addAuditLog({
          guildId: job.payload.guildId ?? snap.guildId ?? null,
          actorId: job.payload.actorId ?? 'system',
          action: 'PROPOSAL_REJECTED_RECOVERED',
          targetType: 'pending',
          targetId: snap.id ?? null,
          details: {
            name: snap.ideology?.name ?? 'Unknown',
            authorId: snap.authorId ?? null,
            operationId: job.id,
          },
        });
        await context.store.updateJob(job.id, {
          status: 'completed',
          attempts: (job.attempts ?? 0) + 1,
          lastError: null,
          payload: job.payload,
        });
        recovered += 1;
        continue;
      }

      // moderation_approve: garantiza alta en ideologies.json y elimina residuo en pending.json
      let ideology = await context.store.findIdeologyByName(snap.ideology.name);
      if (!ideology) {
        const existingColors = (await context.store.getAllIdeologies()).map((item) => item.roleColor);
        const colorChoice = pickDistinctRoleColor(snap.ideology.roleColor, existingColors);
        ideology = await createApprovedIdeology(context.store, {
          name: snap.ideology.name,
          category: snap.ideology.category ?? null,
          entryType: snap.ideology.entryType ?? 'ideology',
          description: snap.ideology.description,
          existenceStatus: snap.ideology.existenceStatus || 'unverified',
          statusExplanation: snap.ideology.statusExplanation || 'Recovered approved proposal.',
          sources: snap.sources ?? [],
          roleColor: colorChoice.color,
          roleId: null,
          reactionMessageId: null,
          reactionChannelId: null,
          createdBy: snap.authorId,
          createdByAdmin: false,
        });
      }

      if (snap.id && (await context.store.findPendingById(snap.id))) {
        await context.store.deletePending(snap.id);
      }

      await context.store.addAuditLog({
        guildId: job.payload.guildId ?? snap.guildId ?? null,
        actorId: job.payload.actorId ?? 'system',
        action: 'PROPOSAL_APPROVED_RECOVERED',
        targetType: 'ideology',
        targetId: ideology.id,
        details: {
          name: ideology.name,
          pendingId: snap.id ?? null,
          authorId: snap.authorId ?? null,
          operationId: job.id,
        },
      });

      await context.store.updateJob(job.id, {
        status: 'failed',
        attempts: (job.attempts ?? 0) + 1,
        lastError: 'Recovered database record after restart; verify role and reaction message manually.',
        payload: {
          ...job.payload,
          ideologyId: ideology.id,
          recoverablePublication: true,
        },
      });
      recovered += 1;
    } catch (error) {
      logger.error('Failed to recover incomplete moderation approval job.', {
        jobId: job.id,
        type: job.type,
        error,
      });
      await context.store
        .updateJob(job.id, {
          status: 'failed',
          attempts: (job.attempts ?? 0) + 1,
          lastError: sanitizeText(error?.message || 'Moderation recovery failed.', 900),
          payload: job.payload,
        })
        .catch((updateError) => {
          logger.error('Failed to persist recovery failure for moderation job.', {
            jobId: job.id,
            error: updateError,
          });
        });
    }
  }

  // Libera propuestas que quedaron en under_review si el proceso cayo antes de crear el job en jobs.json
  const stuckUnderReview = await context.store.getAllPending({ status: 'under_review' });
  for (const pending of stuckUnderReview) {
    if (activePendingIds.has(pending.id) || processingPendingIds.has(pending.id)) {
      continue;
    }
    try {
      await context.store.updatePending(pending.id, { status: 'pending' });
      logger.warn('Reverted orphaned under_review proposal back to pending after restart.', {
        pendingId: pending.id,
        guildId: pending.guildId,
        name: pending.ideology?.name ?? null,
      });
      recovered += 1;
    } catch (error) {
      logger.error('Failed to revert orphaned under_review proposal.', {
        pendingId: pending.id,
        error,
      });
    }
  }

  return recovered;
}

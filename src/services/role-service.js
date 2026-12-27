import { canCreateRoleAtPosition, canManageRole } from '../utils/admin-check.js';
import { logger } from '../utils/logger.js';
import { isValidHexColor, sanitizeText } from '../utils/validators.js';

/**
 * Crea un rol de Discord para una ideologia aprobada validando permisos, jerarquia y color hexadecimal.
 * @param {object} params
 * @param {import('discord.js').Guild} params.guild
 * @param {string} params.name Nombre exacto proporcionado para la ideologia.
 * @param {string} params.roleColor Color hexadecimal #RRGGBB.
 * @param {string} [params.reason] Motivo registrado en el audit log de Discord.
 * @returns {Promise<{ ok: boolean, role: import('discord.js').Role | null, error: string | null }>}
 */
export async function createIdeologyRole({
  guild,
  name,
  roleColor,
  reason = 'Created for approved political ideology.',
}) {
  if (!guild) {
    return { ok: false, role: null, error: 'A valid Discord server is required to create a role.' };
  }

  const hierarchyCheck = canCreateRoleAtPosition(guild);
  if (!hierarchyCheck.ok) {
    return { ok: false, role: null, error: hierarchyCheck.reason };
  }

  const safeName = sanitizeText(name, 100);
  if (!safeName) {
    return { ok: false, role: null, error: 'Ideology role name cannot be empty.' };
  }

  const safeColor = isValidHexColor(roleColor) ? roleColor : '#3B82F6';

  try {
    const role = await guild.roles.create({
      name: safeName,
      color: safeColor,
      mentionable: false,
      hoist: false,
      reason: sanitizeText(reason, 400),
    });

    return { ok: true, role, error: null };
  } catch (error) {
    logger.error('Failed to create Discord role for ideology.', {
      guildId: guild.id,
      ideologyName: safeName,
      error,
    });
    return {
      ok: false,
      role: null,
      error: `Failed to create Discord role: ${error?.message || 'unknown Discord error'}.`,
    };
  }
}

/**
 * Asigna el rol correspondiente a una ideologia cuando un usuario reacciona.
 * Nunca asigna roles a bots y comprueba permisos y jerarquia antes de operar.
 * @param {object} params
 * @param {import('discord.js').Guild} params.guild
 * @param {string} params.userId
 * @param {string} params.roleId
 * @param {string} [params.reason]
 * @returns {Promise<{ ok: boolean, skipped?: boolean, error: string | null }>}
 */
export async function assignIdeologyRoleToMember({
  guild,
  userId,
  roleId,
  reason = 'Requested via ideology reaction role.',
}) {
  if (!guild || !userId || !roleId) {
    return { ok: false, error: 'Missing guild, user ID, or role ID.' };
  }

  try {
    const role = guild.roles.cache.get(roleId) ?? (await guild.roles.fetch(roleId).catch(() => null));
    if (!role) {
      return { ok: false, error: `Role with ID "${roleId}" no longer exists in this server.` };
    }

    const manageCheck = canManageRole(guild, role);
    if (!manageCheck.ok) {
      return { ok: false, error: manageCheck.reason };
    }

    const member = await guild.members.fetch(userId).catch(() => null);
    if (!member) {
      return { ok: false, error: 'User is no longer a member of this server.' };
    }

    // Seguridad: nunca asignar roles a otros bots
    if (member.user?.bot) {
      return { ok: true, skipped: true, error: null };
    }

    if (member.roles.cache.has(role.id)) {
      return { ok: true, skipped: true, error: null };
    }

    await member.roles.add(role, sanitizeText(reason, 400));
    return { ok: true, skipped: false, error: null };
  } catch (error) {
    logger.error('Failed to assign ideology role to member.', {
      guildId: guild.id,
      userId,
      roleId,
      error,
    });
    return {
      ok: false,
      error: `Failed to assign role: ${error?.message || 'unknown Discord error'}.`,
    };
  }
}

/**
 * Maneja una reaccion "✅" sobre mensajes de ideologias registradas y asigna el rol correspondiente.
 * Permite identificar correctamente las relaciones tras reiniciar el bot gracias a ideologies.json.
 * @param {import('discord.js').MessageReaction} reaction
 * @param {import('discord.js').User} user
 * @param {object} context
 */
export async function handleIdeologyReactionAdd(reaction, user, context) {
  if (!reaction || !user || user.bot) {
    return;
  }

  if (reaction.emoji?.name !== '✅') {
    return;
  }

  const message = reaction.message;
  if (!message?.guild) {
    return;
  }

  const allIdeologies = await context.store.getAllIdeologies();
  const matched = allIdeologies.find(
    (item) => item.reactionMessageId === message.id && item.roleId
  );

  if (!matched || matched.deletionStatus === 'pending_deletion') {
    return;
  }

  const result = await assignIdeologyRoleToMember({
    guild: message.guild,
    userId: user.id,
    roleId: matched.roleId,
    reason: `Reaction role claimed for ideology "${matched.name}" (${matched.id}).`,
  });

  if (!result.ok) {
    logger.warn('Could not assign ideology reaction role.', {
      guildId: message.guild.id,
      userId: user.id,
      ideologyId: matched.id,
      roleId: matched.roleId,
      error: result.error,
    });
  }
}

/**
 * Elimina un rol de Discord verificando previamente permisos y jerarquia.
 * @param {object} params
 * @param {import('discord.js').Guild} params.guild
 * @param {string} params.roleId
 * @param {string} [params.reason]
 * @returns {Promise<{ ok: boolean, alreadyMissing?: boolean, error: string | null }>}
 */
export async function deleteIdeologyRole({
  guild,
  roleId,
  reason = 'Deleted ideology role.',
}) {
  if (!guild || !roleId) {
    return { ok: true, alreadyMissing: true, error: null };
  }

  try {
    const role =
      guild.roles.cache.get(roleId) ??
      (await guild.roles.fetch(roleId).catch((err) => {
        if (err?.code === 10011) return null;
        throw err;
      }));
    if (!role) {
      return { ok: true, alreadyMissing: true, error: null };
    }

    const manageCheck = canManageRole(guild, role);
    if (!manageCheck.ok) {
      return { ok: false, error: manageCheck.reason };
    }

    await role.delete(sanitizeText(reason, 400));
    return { ok: true, alreadyMissing: false, error: null };
  } catch (error) {
    if (error?.code === 10011) {
      return { ok: true, alreadyMissing: true, error: null };
    }
    logger.error('Failed to delete ideology role.', {
      guildId: guild.id,
      roleId,
      error,
    });
    return {
      ok: false,
      error: `Failed to delete role: ${error?.message || 'unknown Discord error'}.`,
    };
  }
}

/**
 * Quita un rol de ideologia a un miembro cuando retira su reaccion "✅".
 * Nunca modifica bots y valida permisos y jerarquia previamente.
 * @param {object} params
 * @param {import('discord.js').Guild} params.guild
 * @param {string} params.userId
 * @param {string} params.roleId
 * @param {string} [params.reason]
 * @returns {Promise<{ ok: boolean, skipped?: boolean, error: string | null }>}
 */
export async function removeIdeologyRoleFromMember({
  guild,
  userId,
  roleId,
  reason = 'Removed via ideology reaction role.',
}) {
  if (!guild || !userId || !roleId) {
    return { ok: false, error: 'Missing guild, user ID, or role ID.' };
  }

  try {
    const role = guild.roles.cache.get(roleId) ?? (await guild.roles.fetch(roleId).catch(() => null));
    if (!role) {
      return { ok: true, skipped: true, error: null };
    }

    const manageCheck = canManageRole(guild, role);
    if (!manageCheck.ok) {
      return { ok: false, error: manageCheck.reason };
    }

    const member = await guild.members.fetch(userId).catch(() => null);
    if (!member || member.user?.bot || !member.roles.cache.has(role.id)) {
      return { ok: true, skipped: true, error: null };
    }

    await member.roles.remove(role, sanitizeText(reason, 400));
    return { ok: true, skipped: false, error: null };
  } catch (error) {
    logger.error('Failed to remove ideology role from member.', {
      guildId: guild.id,
      userId,
      roleId,
      error,
    });
    return {
      ok: false,
      error: `Failed to remove role: ${error?.message || 'unknown Discord error'}.`,
    };
  }
}

/**
 * Maneja la retirada de reaccion "✅" sobre mensajes de ideologias registradas.
 * @param {import('discord.js').MessageReaction} reaction
 * @param {import('discord.js').User} user
 * @param {object} context
 */
export async function handleIdeologyReactionRemove(reaction, user, context) {
  if (!reaction || !user || user.bot || reaction.emoji?.name !== '✅') {
    return;
  }

  const message = reaction.message;
  if (!message?.guild) {
    return;
  }

  const allIdeologies = await context.store.getAllIdeologies();
  const matched = allIdeologies.find(
    (item) => item.reactionMessageId === message.id && item.roleId
  );
  if (!matched) {
    return;
  }

  const result = await removeIdeologyRoleFromMember({
    guild: message.guild,
    userId: user.id,
    roleId: matched.roleId,
    reason: `Reaction role removed for ideology "${matched.name}" (${matched.id}).`,
  });

  if (!result.ok) {
    logger.warn('Could not remove ideology reaction role.', {
      guildId: message.guild.id,
      userId: user.id,
      ideologyId: matched.id,
      roleId: matched.roleId,
      error: result.error,
    });
  }
}

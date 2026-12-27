import { PermissionFlagsBits, PermissionsBitField } from 'discord.js';

// Permisos minimos requeridos para operar el bot en servidores
export const BOT_REQUIRED_PERMISSIONS = Object.freeze([
  PermissionFlagsBits.ManageRoles,
  PermissionFlagsBits.SendMessages,
  PermissionFlagsBits.EmbedLinks,
  PermissionFlagsBits.AddReactions,
]);

// Etiquetas legibles en ingles para mostrar permisos faltantes a los usuarios
const PERMISSION_LABELS = new Map([
  [PermissionFlagsBits.ManageRoles, 'Manage Roles'],
  [PermissionFlagsBits.SendMessages, 'Send Messages'],
  [PermissionFlagsBits.EmbedLinks, 'Embed Links'],
  [PermissionFlagsBits.AddReactions, 'Add Reactions'],
  [PermissionFlagsBits.ViewChannel, 'View Channel'],
  [PermissionFlagsBits.ReadMessageHistory, 'Read Message History'],
  [PermissionFlagsBits.Administrator, 'Administrator'],
  [PermissionFlagsBits.ManageGuild, 'Manage Server'],
]);

/**
 * Convierte un conjunto de flags de permisos en nombres legibles en ingles.
 * @param {bigint[]} permissionBits
 * @returns {string[]}
 */
export function formatPermissionNames(permissionBits) {
  return permissionBits.map((bit) => {
    if (PERMISSION_LABELS.has(bit)) {
      return PERMISSION_LABELS.get(bit);
    }
    const bitField = new PermissionsBitField(bit);
    const names = bitField.toArray();
    return names.length > 0 ? names.join(', ') : String(bit);
  });
}

/**
 * Comprueba si un miembro tiene permisos administrativos sobre el bot en un servidor.
 * Permite Administrator, ManageGuild o cualquiera de los roles configurados en guild-config.json.
 * @param {object} params
 * @param {import('discord.js').GuildMember | null | undefined} params.member
 * @param {{ adminRoleIds?: string[] } | null | undefined} params.guildConfig
 * @returns {{ allowed: boolean, reason: string }}
 */
export function hasAdminPermission({ member, guildConfig }) {
  if (!member) {
    return {
      allowed: false,
      reason: 'This command can only be used by a valid server member.',
    };
  }

  const permissions = member.permissions;
  if (permissions?.has(PermissionFlagsBits.Administrator)) {
    return { allowed: true, reason: 'Administrator permission.' };
  }

  if (permissions?.has(PermissionFlagsBits.ManageGuild)) {
    return { allowed: true, reason: 'Manage Server permission.' };
  }

  const adminRoleIds = Array.isArray(guildConfig?.adminRoleIds) ? guildConfig.adminRoleIds : [];
  if (adminRoleIds.length > 0 && member.roles?.cache) {
    const hasConfiguredRole = adminRoleIds.some((roleId) => member.roles.cache.has(roleId));
    if (hasConfiguredRole) {
      return { allowed: true, reason: 'Configured bot administrator role.' };
    }
  }

  return {
    allowed: false,
    reason: 'You need Administrator, Manage Server, or an authorized bot admin role to use this command.',
  };
}

/**
 * Obtiene los permisos efectivos del bot en un servidor o canal concreto.
 * @param {import('discord.js').Guild | null | undefined} guild
 * @param {import('discord.js').GuildBasedChannel | null | undefined} [channel]
 * @returns {import('discord.js').PermissionsBitField | null}
 */
function resolveEffectiveBotPermissions(guild, channel = null) {
  const me = guild?.members?.me;
  if (!me) {
    return null;
  }

  if (channel && typeof channel.permissionsFor === 'function') {
    return channel.permissionsFor(me);
  }

  return me.permissions ?? null;
}

/**
 * Comprueba que el bot cuente con los permisos efectivos necesarios antes de ejecutar una accion.
 * @param {import('discord.js').Guild | null | undefined} guild
 * @param {import('discord.js').GuildBasedChannel | null | undefined} [channel]
 * @param {readonly bigint[]} [requiredPermissions]
 * @returns {{ ok: boolean, missing: string[], reason: string | null }}
 */
export function checkBotPermissions(
  guild,
  channel = null,
  requiredPermissions = BOT_REQUIRED_PERMISSIONS
) {
  if (!guild) {
    return {
      ok: false,
      missing: formatPermissionNames([...requiredPermissions]),
      reason: 'Bot permissions can only be verified inside a server.',
    };
  }

  const effective = resolveEffectiveBotPermissions(guild, channel);
  if (!effective) {
    return {
      ok: false,
      missing: formatPermissionNames([...requiredPermissions]),
      reason: 'Unable to determine the bot effective permissions in this server.',
    };
  }

  const missingBits = requiredPermissions.filter((perm) => !effective.has(perm));
  if (missingBits.length > 0) {
    const missingNames = formatPermissionNames(missingBits);
    return {
      ok: false,
      missing: missingNames,
      reason: `I am missing required permissions: ${missingNames.join(', ')}.`,
    };
  }

  return { ok: true, missing: [], reason: null };
}

/**
 * Verifica que el bot tenga permisos y posicion de jerarquia suficientes para gestionar un rol existente.
 * Debe llamarse antes de asignar, editar o eliminar un rol.
 * @param {import('discord.js').Guild | null | undefined} guild
 * @param {import('discord.js').Role | null | undefined} targetRole
 * @returns {{ ok: boolean, reason: string | null }}
 */
export function canManageRole(guild, targetRole) {
  if (!guild || !targetRole) {
    return {
      ok: false,
      reason: 'A valid server and target role are required to verify role hierarchy.',
    };
  }

  const permCheck = checkBotPermissions(guild, null, [PermissionFlagsBits.ManageRoles]);
  if (!permCheck.ok) {
    return { ok: false, reason: permCheck.reason };
  }

  const me = guild.members.me;
  if (targetRole.id === guild.id) {
    return {
      ok: false,
      reason: 'The @everyone role cannot be managed by this operation.',
    };
  }

  if (targetRole.managed) {
    return {
      ok: false,
      reason: `The role "${targetRole.name}" is managed by an integration and cannot be modified.`,
    };
  }

  if (me.roles.highest.comparePositionTo(targetRole) <= 0) {
    return {
      ok: false,
      reason: `I cannot manage the role "${targetRole.name}" because it is equal to or higher than my highest role.`,
    };
  }

  return { ok: true, reason: null };
}

/**
 * Verifica que el bot pueda crear un rol en una posicion determinada de la jerarquia.
 * @param {import('discord.js').Guild | null | undefined} guild
 * @param {number | null} [desiredPosition]
 * @returns {{ ok: boolean, reason: string | null }}
 */
export function canCreateRoleAtPosition(guild, desiredPosition = null) {
  if (!guild) {
    return { ok: false, reason: 'A valid server is required to create roles.' };
  }

  const permCheck = checkBotPermissions(guild, null, [PermissionFlagsBits.ManageRoles]);
  if (!permCheck.ok) {
    return { ok: false, reason: permCheck.reason };
  }

  if (desiredPosition !== null) {
    const highestPosition = guild.members.me.roles.highest.position;
    if (desiredPosition >= highestPosition) {
      return {
        ok: false,
        reason: 'Cannot create a role at or above the bot highest role position.',
      };
    }
  }

  return { ok: true, reason: null };
}

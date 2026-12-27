import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ChannelType, PermissionFlagsBits, PermissionsBitField } from 'discord.js';
import {
  configureGuildChannel,
  parseChannelId,
  parseChannelType,
} from '../src/commands/admin/set-channel.js';
import { handleDmSessionMessage, hasActiveDmSession } from '../src/handlers/dm-session-handler.js';
import { TaskQueue, loadCommands } from '../src/handlers/interaction-handler.js';
import { parseModerationCustomId } from '../src/handlers/moderation-handler.js';
import { buildPrefixCommandMap } from '../src/handlers/prefix-handler.js';
import {
  handleReactionAdd,
  handleReactionRemove,
} from '../src/handlers/reaction-handler.js';
import {
  initiateDeleteFlow,
  registerDeletionConfirmationHandlers,
} from '../src/services/deletion-service.js';
import {
  initiateEditFlow,
  processAdminEditSubmission,
  registerEditingConfirmationHandlers,
} from '../src/services/editing-service.js';
import {
  processModerationDecision,
  recoverIncompleteModerationJobs,
} from '../src/services/moderation-service.js';
import {
  buildModerationActionRow,
  buildModerationEmbed,
} from '../src/services/publication-service.js';
import {
  initiateAdminCreateFlow,
  submitAdminCreateProposal,
} from '../src/services/submission-service.js';
import { JsonStore } from '../src/storage/json-store.js';

/**
 * Crea un directorio temporal aislado para almacenamiento de pruebas.
 */
async function createTempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'zyrev-admin-'));
}

const VALID_DESC =
  'A coherent political ideology advocating participatory municipal assemblies, transparent civic oversight, ecological stewardship, cooperative local production, and constitutional protections for individual liberties and minority rights across federated communities governed by accountable representatives.';

const UPDATED_DESC =
  'An updated political ideology emphasizing constitutional federalism, independent civic courts, participatory municipal budgeting, ecological restoration programs, transparent public auditing, and democratic accountability across regional councils with guaranteed protections for individual liberties.';

/**
 * Construye un usuario simulado de Discord que registra DMs enviados.
 */
function makeMockUser(id, { bot = false } = {}) {
  const sentDms = [];
  return {
    id,
    tag: `user-${id}`,
    bot,
    sentDms,
    async send(payload) {
      sentDms.push(payload);
      return { id: `7777777777777777${String(sentDms.length).padStart(2, '0')}` };
    },
  };
}

/**
 * Construye un servidor simulado con miembros, roles y canales de texto configurables.
 */
function makeMockGuild({
  guildId = '222222222222222222',
  adminId = '111111111111111111',
  regularId = '122222222222222222',
  modChannelId = '333333333333333333',
  reactionChannelId = '444444444444444444',
  failRoleDelete = false,
} = {}) {
  const fullPerms = new PermissionsBitField([
    PermissionFlagsBits.ManageRoles,
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.EmbedLinks,
    PermissionFlagsBits.AddReactions,
  ]);

  const adminPerms = new PermissionsBitField([PermissionFlagsBits.Administrator]);
  const userPerms = new PermissionsBitField([PermissionFlagsBits.SendMessages]);

  let seq = 10;
  const nextId = (prefix) => `${prefix}${String((seq += 1)).padStart(2, '0')}`;

  const rolesMap = new Map();
  const messagesMap = new Map();
  const createdRoles = [];
  const deletedRoles = [];
  const deletedMessages = [];
  const assignedRoles = [];
  const removedRoles = [];
  const editedMessages = [];

  const membersMap = new Map([
    [
      adminId,
      {
        id: adminId,
        user: { id: adminId, bot: false },
        permissions: adminPerms,
        roles: { cache: new Map(), add: async () => {}, remove: async () => {} },
      },
    ],
    [
      regularId,
      {
        id: regularId,
        user: { id: regularId, bot: false },
        permissions: userPerms,
        roles: {
          cache: new Map(),
          async add(role) {
            assignedRoles.push({ userId: regularId, roleId: role.id });
            this.cache.set(role.id, role);
          },
          async remove(role) {
            removedRoles.push({ userId: regularId, roleId: role.id });
            this.cache.delete(role.id);
          },
        },
      },
    ],
  ]);

  const makeChannel = (id, { type = ChannelType.GuildText, perms = fullPerms } = {}) => {
    const channel = {
      id,
      type,
      isTextBased: () => type === ChannelType.GuildText || type === ChannelType.GuildAnnouncement,
      isDMBased: () => false,
      permissionsFor: () => perms,
      messages: {
        async fetch(msgId) {
          const msg = messagesMap.get(msgId);
          if (!msg) {
            const err = new Error('Unknown Message');
            err.code = 10008;
            throw err;
          }
          return msg;
        },
      },
      async send(payload) {
        const msgId = nextId('6666666666666666');
        const msg = {
          id: msgId,
          channelId: id,
          guild,
          payload,
          reactions: [],
          async react(emoji) {
            this.reactions.push(emoji);
          },
          async edit(nextPayload) {
            this.payload = { ...this.payload, ...nextPayload };
            editedMessages.push({ id: this.id, payload: this.payload });
            return this;
          },
          async delete() {
            messagesMap.delete(this.id);
            deletedMessages.push(this.id);
          },
        };
        messagesMap.set(msgId, msg);
        return msg;
      },
    };
    return channel;
  };

  const channelsMap = new Map([
    [modChannelId, makeChannel(modChannelId)],
    [reactionChannelId, makeChannel(reactionChannelId)],
    ['888888888888888888', makeChannel('888888888888888888', { type: ChannelType.GuildVoice })],
  ]);

  const guild = {
    id: guildId,
    rolesMap,
    messagesMap,
    createdRoles,
    deletedRoles,
    deletedMessages,
    assignedRoles,
    removedRoles,
    editedMessages,
    members: {
      me: {
        permissions: fullPerms,
        roles: {
          highest: {
            position: 20,
            comparePositionTo: (other) => 20 - (other.position ?? 0),
          },
        },
      },
      async fetch(id) {
        return membersMap.get(id) ?? null;
      },
    },
    roles: {
      cache: rolesMap,
      async fetch(id) {
        return rolesMap.get(id) ?? null;
      },
      async create(opts) {
        const id = nextId('5555555555555555');
        const role = {
          id,
          name: opts.name,
          color: opts.color,
          managed: false,
          position: 5,
          async delete() {
            if (failRoleDelete) {
              throw new Error('Role deletion blocked');
            }
            rolesMap.delete(id);
            deletedRoles.push(id);
          },
        };
        rolesMap.set(id, role);
        createdRoles.push(role);
        return role;
      },
    },
    channels: {
      cache: channelsMap,
      async fetch(id) {
        return channelsMap.get(id) ?? null;
      },
    },
  };

  return guild;
}

describe('all 6 commands loaded together', () => {
  it('loads 2 public and 4 admin commands with shared prefix aliases', async () => {
    const loaded = await loadCommands();
    assert.equal(loaded.loadedCount, 6);
    assert.equal(loaded.skipped.length, 0);

    const prefixMap = buildPrefixCommandMap(loaded.commands);
    for (const trigger of ['create', 'list', 'create-admin', 'createadmin', 'delete', 'edit', 'set-channel', 'setchannel']) {
      assert.ok(prefixMap.has(trigger), `Missing prefix trigger: ${trigger}`);
    }
  });
});

describe('/set-channel & !setchannel', () => {
  it('parses channel types/mentions, rejects voice channels, persists config, and logs audit', async () => {
    assert.equal(parseChannelType('Moderate'), 'moderate');
    assert.equal(parseChannelType('Reaction Role'), 'reaction_role');
    assert.equal(parseChannelType('invalid'), null);
    assert.equal(parseChannelId('<#333333333333333333>'), '333333333333333333');
    assert.equal(parseChannelId('444444444444444444'), '444444444444444444');
    assert.equal(parseChannelId('not-a-channel'), null);

    const dir = await createTempDir();
    try {
      const store = new JsonStore({ dataDir: dir });
      await store.initialize();
      const guild = makeMockGuild();
      const context = { store };

      // Rechaza usuario no admin
      const denied = await configureGuildChannel({
        guild,
        actorId: '122222222222222222',
        rawType: 'Moderate',
        channelId: '333333333333333333',
        context,
      });
      assert.equal(denied.ok, false);

      // Rechaza canal de voz
      const voice = await configureGuildChannel({
        guild,
        actorId: '111111111111111111',
        rawType: 'Moderate',
        channelId: '888888888888888888',
        context,
      });
      assert.equal(voice.ok, false);

      // Configura ambos canales correctamente
      const modRes = await configureGuildChannel({
        guild,
        actorId: '111111111111111111',
        rawType: 'Moderate',
        channelId: '333333333333333333',
        context,
      });
      const reactRes = await configureGuildChannel({
        guild,
        actorId: '111111111111111111',
        rawType: 'Reaction Role',
        channelId: '444444444444444444',
        context,
      });
      assert.equal(modRes.ok, true);
      assert.equal(reactRes.ok, true);

      const savedCfg = await store.getGuildConfig(guild.id);
      assert.equal(savedCfg.moderationChannelId, '333333333333333333');
      assert.equal(savedCfg.reactionChannelId, '444444444444444444');

      const audit = await store.getAuditLogs({ guildId: guild.id });
      assert.equal(audit.length, 2);
      assert.equal(audit[0].action, 'CHANNEL_CONFIGURED');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('/create-admin & !createadmin', () => {
  it('registers directly skipping editorial rejection gate while classifying existence and preventing duplicates', async () => {
    const dir = await createTempDir();
    try {
      const store = new JsonStore({ dataDir: dir });
      await store.initialize();
      await store.upsertGuildConfig('222222222222222222', {
        moderationChannelId: '333333333333333333',
        reactionChannelId: '444444444444444444',
        adminRoleIds: [],
      });

      const guild = makeMockGuild();
      const adminUser = makeMockUser('111111111111111111');
      const client = {
        guilds: { cache: new Map([[guild.id, guild]]), fetch: async () => guild },
        users: { fetch: async () => adminUser },
      };

      const context = {
        store,
        client,
        aiQueue: new TaskQueue({ concurrency: 1 }),
        ollamaClient: {
          chat: async () => ({
            content: JSON.stringify({
              descriptionFinal: VALID_DESC,
              normalization: 'unchanged',
              needsClarification: false,
              clarificationQuestion: null,
              warnings: [],
            }),
          }),
        },
        evaluator: {
          evaluate: async () => ({
            status: 'evaluated',
            evaluation: {
              decision: 'Rejected', // Debe ignorarse en /create-admin
              decisionReason: 'Skipped by admin.',
              realityStatus: 'online_only',
              realityExplanation: 'Mainly used in online forums.',
              descriptionFinal: VALID_DESC,
              normalization: 'unchanged',
              duplicateAssessment: 'none',
              matches: [],
              editorialChecks: { structure: 'pass', originality: 'pass', consistency: 'pass', serverRules: 'pass' },
              sources: [],
              roleColorHex: '#0EA5E9',
              warnings: [],
            },
          }),
        },
      };

      const flow = await initiateAdminCreateFlow({
        user: adminUser,
        guildId: guild.id,
        ideologyName: 'Solarpunk Federalism',
        context,
      });
      assert.equal(flow.ok, true);
      assert.equal(hasActiveDmSession(adminUser.id), true);

      // Consume DM y ejecuta directamente
      await handleDmSessionMessage(
        { guild: null, author: adminUser, content: VALID_DESC, attachments: new Map() },
        {
          ...context,
          onAdminCreateSubmission: async (params) => {
            const sub = await submitAdminCreateProposal(params);
            await sub.promise;
          },
        }
      );

      const saved = await store.findIdeologyByName('Solarpunk Federalism');
      assert.ok(saved);
      assert.equal(saved.createdByAdmin, true);
      assert.equal(saved.existenceStatus, 'online_only');
      assert.ok(saved.roleId);
      assert.ok(saved.reactionMessageId);

      // Rechaza duplicado
      const dup = await initiateAdminCreateFlow({
        user: adminUser,
        guildId: guild.id,
        ideologyName: 'solarpunk federalism',
        context,
      });
      assert.equal(dup.ok, false);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('/delete & reaction confirmation safety', () => {
  it('ignores non-initiator reactions, deletes cleanly on confirm, prevents double confirm, and reports partial failure', async () => {
    registerDeletionConfirmationHandlers();
    const dir = await createTempDir();
    try {
      const store = new JsonStore({ dataDir: dir });
      await store.initialize();
      const guild = makeMockGuild();
      const adminUser = makeMockUser('111111111111111111');
      const otherUser = makeMockUser('122222222222222222');
      const reactionChannel = guild.channels.cache.get('444444444444444444');
      const role = await guild.roles.create({ name: 'Test Delete', color: '#3B82F6' });
      const roleMsg = await reactionChannel.send({ content: 'role embed' });

      const entry = await store.addIdeology({
        name: 'Test Delete',
        description: VALID_DESC,
        existenceStatus: 'documented',
        statusExplanation: 'Verified.',
        sources: [],
        roleColor: '#3B82F6',
        roleId: role.id,
        reactionMessageId: roleMsg.id,
        reactionChannelId: reactionChannel.id,
        createdBy: adminUser.id,
        createdByAdmin: true,
      });

      const context = {
        store,
        client: { guilds: { cache: new Map([[guild.id, guild]]), fetch: async () => guild } },
      };

      const init = await initiateDeleteFlow({
        guild,
        channel: reactionChannel,
        actorId: adminUser.id,
        query: entry.name,
        context,
      });
      assert.equal(init.ok, true);
      const confirmMsg = guild.messagesMap.get(init.confirmationMessageId);

      // Reaccion de otro usuario ignorada
      await handleReactionAdd({ emoji: { name: '✅' }, message: confirmMsg }, otherUser, context);
      assert.ok(await store.findIdeologyById(entry.id));

      // Reaccion del admin iniciador confirma y elimina todo
      await handleReactionAdd({ emoji: { name: '✅' }, message: confirmMsg }, adminUser, context);
      assert.equal(await store.findIdeologyById(entry.id), null);
      assert.ok(guild.deletedRoles.includes(role.id));
      assert.ok(guild.deletedMessages.includes(roleMsg.id));

      // Segunda reaccion sobre el mismo mensaje no vuelve a ejecutar
      await handleReactionAdd({ emoji: { name: '✅' }, message: confirmMsg }, adminUser, context);
      const logs = await store.getAuditLogs({ guildId: guild.id });
      assert.equal(logs.filter((l) => l.action === 'IDEOLOGY_DELETE_COMPLETED').length, 1);

      // Caso de fallo parcial en eliminacion de rol: NO declara borrado completo
      const failGuild = makeMockGuild({ failRoleDelete: true });
      const failChannel = failGuild.channels.cache.get('444444444444444444');
      const failRole = await failGuild.roles.create({ name: 'Locked Role', color: '#10B981' });
      const failMsg = await failChannel.send({ content: 'locked embed' });
      const failEntry = await store.addIdeology({
        name: 'Locked Role',
        description: VALID_DESC,
        existenceStatus: 'documented',
        statusExplanation: 'Verified.',
        sources: [],
        roleColor: '#10B981',
        roleId: failRole.id,
        reactionMessageId: failMsg.id,
        reactionChannelId: failChannel.id,
        createdBy: adminUser.id,
        createdByAdmin: true,
      });
      const failCtx = {
        store,
        client: { guilds: { cache: new Map([[failGuild.id, failGuild]]), fetch: async () => failGuild } },
      };
      const failInit = await initiateDeleteFlow({
        guild: failGuild,
        channel: failChannel,
        actorId: adminUser.id,
        query: failEntry.name,
        context: failCtx,
      });
      const failConfirmMsg = failGuild.messagesMap.get(failInit.confirmationMessageId);
      await handleReactionAdd({ emoji: { name: '✅' }, message: failConfirmMsg }, adminUser, failCtx);

      const failJob = await store.findJobById(failInit.deleteJobId);
      assert.equal(failJob.status, 'failed');
      assert.ok(failJob.payload.pendingCleanup.includes('Discord role'));
      assert.ok(failConfirmMsg.payload.content.includes('Partial Deletion Warning'));
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('/edit preserving role ID and color', () => {
  it('updates DB, existence metadata, and existing reaction embed without touching the role', async () => {
    registerEditingConfirmationHandlers();
    const dir = await createTempDir();
    try {
      const store = new JsonStore({ dataDir: dir });
      await store.initialize();
      const guild = makeMockGuild();
      const adminUser = makeMockUser('111111111111111111');
      const reactionChannel = guild.channels.cache.get('444444444444444444');
      const role = await guild.roles.create({ name: 'Civic Reformism', color: '#8B5CF6' });
      const roleMsg = await reactionChannel.send({ content: 'original embed' });

      const entry = await store.addIdeology({
        name: 'Civic Reformism',
        description: VALID_DESC,
        existenceStatus: 'unverified',
        statusExplanation: 'Initial.',
        sources: [],
        roleColor: '#8B5CF6',
        roleId: role.id,
        reactionMessageId: roleMsg.id,
        reactionChannelId: reactionChannel.id,
        createdBy: adminUser.id,
        createdByAdmin: true,
      });

      const context = {
        store,
        client: {
          guilds: { cache: new Map([[guild.id, guild]]), fetch: async () => guild },
          users: { fetch: async () => adminUser },
        },
        aiQueue: new TaskQueue({ concurrency: 1 }),
        ollamaClient: {
          chat: async () => ({
            content: JSON.stringify({
              descriptionFinal: UPDATED_DESC,
              normalization: 'unchanged',
              needsClarification: false,
              clarificationQuestion: null,
              warnings: [],
            }),
          }),
        },
        evaluator: {
          evaluate: async () => ({
            status: 'evaluated',
            evaluation: {
              decision: 'Accepted',
              decisionReason: 'Updated.',
              realityStatus: 'documented',
              realityExplanation: 'Updated source confirms history.',
              descriptionFinal: UPDATED_DESC,
              normalization: 'unchanged',
              duplicateAssessment: 'none',
              matches: [],
              editorialChecks: { structure: 'pass', originality: 'pass', consistency: 'pass', serverRules: 'pass' },
              sources: [{ title: 'Example Encyclopedia', url: 'https://en.wikipedia.org/wiki/Federalism', relevance: 'Context.' }],
              roleColorHex: '#EF4444', // Debe ignorarse; conservar #8B5CF6
              warnings: [],
            },
          }),
        },
      };

      const init = await initiateEditFlow({
        guild,
        channel: reactionChannel,
        actorId: adminUser.id,
        query: entry.name,
        context,
      });
      assert.equal(init.ok, true);

      const confirmMsg = guild.messagesMap.get(init.confirmationMessageId);
      await handleReactionAdd({ emoji: { name: '✅' }, message: confirmMsg }, adminUser, context);
      assert.equal(hasActiveDmSession(adminUser.id), true);

      const editJob = await store.addJob({
        type: 'edit_ideology',
        status: 'queued',
        payload: {
          userId: adminUser.id,
          guildId: guild.id,
          ideologyId: entry.id,
          ideologyName: entry.name,
          rawDescription: UPDATED_DESC,
        },
      });
      const res = await processAdminEditSubmission({
        jobId: editJob.id,
        user: adminUser,
        userId: adminUser.id,
        guildId: guild.id,
        ideologyId: entry.id,
        rawDescription: UPDATED_DESC,
        context,
      });

      assert.equal(res.outcome, 'edited');
      const updated = await store.findIdeologyById(entry.id);
      assert.equal(updated.description, UPDATED_DESC);
      assert.equal(updated.existenceStatus, 'documented');
      assert.equal(updated.sources.length, 1);
      // Preserva roleId y roleColor sin eliminar ni recrear el rol
      assert.equal(updated.roleId, role.id);
      assert.equal(updated.roleColor, '#8B5CF6');
      assert.equal(guild.deletedRoles.length, 0);
      assert.equal(guild.createdRoles.length, 1);
      assert.ok(guild.editedMessages.some((m) => m.id === roleMsg.id));
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('moderation approve/reject & reaction role removal', () => {
  it('builds moderation embed with buttons, prevents double approve/reject, notifies author, and recovers interrupted approval', async () => {
    const dir = await createTempDir();
    try {
      const store = new JsonStore({ dataDir: dir });
      await store.initialize();
      await store.upsertGuildConfig('222222222222222222', {
        moderationChannelId: '333333333333333333',
        reactionChannelId: '444444444444444444',
        adminRoleIds: [],
      });

      const guild = makeMockGuild();
      const author = makeMockUser('122222222222222222');
      const modChannel = guild.channels.cache.get('333333333333333333');
      const modMsg = await modChannel.send({ content: 'pending' });

      const pendingApprove = await store.addPending({
        guildId: guild.id,
        ideology: {
          name: 'Digital Mutualism',
          description: VALID_DESC,
          existenceStatus: 'online_only',
          statusExplanation: 'Online movement.',
          roleColor: '#14B8A6',
        },
        authorId: author.id,
        analysisResult: {
          duplicateAssessment: 'possible',
          matches: [{ id: 'x', name: 'Anarcho-Mutualist', reason: 'Shares mutualist principles.' }],
          editorialChecks: { structure: 'pass', originality: 'uncertain', consistency: 'pass', serverRules: 'pass' },
        },
        reviewReasons: ['Partial overlap with Anarcho-Mutualist'],
        sources: [{ title: 'Ref', url: 'https://en.wikipedia.org/wiki/Mutualism' }],
        moderationMessageId: modMsg.id,
        moderationChannelId: modChannel.id,
      });

      const embed = buildModerationEmbed(pendingApprove);
      assert.ok(embed.data.fields.some((f) => f.name === 'Possible Matches'));
      assert.ok(embed.data.fields.some((f) => f.name === 'Status Details'));
      const row = buildModerationActionRow(pendingApprove.id);
      assert.equal(row.components.length, 2);
      assert.deepEqual(parseModerationCustomId(row.components[0].data.custom_id), {
        action: 'approve',
        pendingId: pendingApprove.id,
      });

      const context = {
        store,
        client: {
          guilds: { cache: new Map([[guild.id, guild]]), fetch: async () => guild },
          users: { fetch: async () => author },
        },
      };

      // Usuario normal no puede aprobar
      const denied = await processModerationDecision({
        action: 'approve',
        pendingId: pendingApprove.id,
        guild,
        actorId: author.id,
        context,
      });
      assert.equal(denied.ok, false);

      // Admin aprueba
      const approved = await processModerationDecision({
        action: 'approve',
        pendingId: pendingApprove.id,
        guild,
        actorId: '111111111111111111',
        context,
      });
      assert.equal(approved.ok, true);
      assert.equal(await store.findPendingById(pendingApprove.id), null);
      const saved = await store.findIdeologyByName('Digital Mutualism');
      assert.ok(saved);
      assert.ok(saved.roleId);
      assert.ok(saved.reactionMessageId);
      assert.ok(author.sentDms.some((m) => String(m).includes('Approved')));

      // Segundo clic rechazado
      const secondClick = await processModerationDecision({
        action: 'approve',
        pendingId: pendingApprove.id,
        guild,
        actorId: '111111111111111111',
        context,
      });
      assert.equal(secondClick.alreadyProcessed, true);

      // Quitar reaccion ✅ remueve el rol al miembro humano
      const reactionMsg = guild.messagesMap.get(saved.reactionMessageId);
      await handleReactionAdd({ emoji: { name: '✅' }, message: reactionMsg }, author, context);
      await handleReactionRemove({ emoji: { name: '✅' }, message: reactionMsg }, author, context);
      assert.equal(guild.assignedRoles.length, 1);
      assert.equal(guild.removedRoles.length, 1);

      // Rechazo
      const pendingReject = await store.addPending({
        guildId: guild.id,
        ideology: {
          name: 'Duplicate Test',
          description: VALID_DESC,
          existenceStatus: 'unverified',
          statusExplanation: 'No sources.',
          roleColor: '#F59E0B',
        },
        authorId: author.id,
        reviewReasons: ['Too similar'],
        sources: [],
      });
      const rejected = await processModerationDecision({
        action: 'reject',
        pendingId: pendingReject.id,
        guild,
        actorId: '111111111111111111',
        context,
      });
      assert.equal(rejected.ok, true);
      assert.equal(await store.findPendingById(pendingReject.id), null);
      assert.equal(await store.findIdeologyByName('Duplicate Test'), null);
      assert.ok(author.sentDms.some((m) => String(m).includes('Rejected')));

      // Recuperacion de aprobacion interrumpida en jobs.json
      await store.addJob({
        type: 'moderation_approve',
        status: 'processing',
        payload: {
          guildId: guild.id,
          actorId: '111111111111111111',
          pendingSnapshot: {
            authorId: author.id,
            ideology: {
              name: 'Crash Recovered Ideology',
              description: VALID_DESC,
              existenceStatus: 'unverified',
              statusExplanation: 'Recovered.',
              roleColor: '#6366F1',
            },
            sources: [],
          },
        },
      });
      const recovered = await recoverIncompleteModerationJobs(context);
      assert.equal(recovered, 1);
      assert.ok(await store.findIdeologyByName('Crash Recovered Ideology'));
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

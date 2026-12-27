import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ChannelType, MessageFlags, PermissionFlagsBits, PermissionsBitField } from 'discord.js';
import {
  DM_SESSION_TIMEOUT_MS,
  cancelDmSession,
  handleDmSessionMessage,
  restorePersistedDmSessions,
  startDmSession,
} from '../src/handlers/dm-session-handler.js';
import {
  handleInteraction,
  loadCommands,
  safeDeferReply,
  safeDeferUpdate,
  safeRespond,
} from '../src/handlers/interaction-handler.js';
import { handleModerationButton } from '../src/handlers/moderation-handler.js';
import { buildPrefixCommandMap, handlePrefixMessage } from '../src/handlers/prefix-handler.js';
import {
  handleReactionAdd,
  handleReactionRemove,
} from '../src/handlers/reaction-handler.js';
import { handleReactionEvent } from '../src/index.js';
import { registerDeletionConfirmationHandlers } from '../src/services/deletion-service.js';
import { registerEditingConfirmationHandlers } from '../src/services/editing-service.js';
import { deleteReactionRoleMessage } from '../src/services/publication-service.js';
import { deleteIdeologyRole } from '../src/services/role-service.js';
import { JsonStore } from '../src/storage/json-store.js';

const GUILD_ID = '222222222222222222';
const ADMIN_ID = '111111111111111111';
const USER_ID = '122222222222222222';
const OTHER_ID = '133333333333333333';
const MOD_CHANNEL_ID = '333333333333333333';
const REACTION_CHANNEL_ID = '444444444444444444';

const VALID_DESC =
  'A civic political ideology advocating federated municipal assemblies, transparent public budgeting, cooperative enterprises, ecological stewardship, and constitutional guarantees protecting individual freedoms and minority participation across local communities.';

/**
 * Crea un entorno aislado de almacenamiento, comandos reales y mocks de Discord.
 */
async function setupDiscordHarness({
  botRolePosition = 20,
  reactionChannelPerms = null,
} = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zyrev-p10-'));
  const store = new JsonStore({ dataDir: dir });
  await store.initialize();

  const { commands } = await loadCommands();
  const prefixCommands = buildPrefixCommandMap(commands);

  registerDeletionConfirmationHandlers();
  registerEditingConfirmationHandlers();

  const fullPerms = new PermissionsBitField([
    PermissionFlagsBits.ManageRoles,
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.EmbedLinks,
    PermissionFlagsBits.AddReactions,
  ]);
  const adminPerms = new PermissionsBitField([PermissionFlagsBits.Administrator]);
  const regularPerms = new PermissionsBitField([PermissionFlagsBits.SendMessages]);

  let seq = 10;
  const nextId = (prefix) => `${prefix}${String((seq += 1)).padStart(2, '0')}`;

  const rolesMap = new Map();
  const messagesMap = new Map();
  const usersMap = new Map();
  const assignedRoles = [];
  const removedRoles = [];
  const deletedRoles = [];
  const deletedMessages = [];

  const getUser = (id, { bot = false } = {}) => {
    if (!usersMap.has(id)) {
      const sentDms = [];
      usersMap.set(id, {
        id,
        tag: `user-${id}`,
        bot,
        sentDms,
        async send(payload) {
          sentDms.push(payload);
          return { id: nextId('7777777777777777') };
        },
      });
    }
    return usersMap.get(id);
  };

  const makeMember = (id, perms, { bot = false } = {}) => {
    const cache = new Map();
    return {
      id,
      user: getUser(id, { bot }),
      permissions: perms,
      roles: {
        cache,
        async add(role) {
          assignedRoles.push({ userId: id, roleId: role.id });
          cache.set(role.id, role);
        },
        async remove(role) {
          removedRoles.push({ userId: id, roleId: role.id });
          cache.delete(role.id);
        },
      },
    };
  };

  const membersMap = new Map([
    [ADMIN_ID, makeMember(ADMIN_ID, adminPerms)],
    [USER_ID, makeMember(USER_ID, regularPerms)],
    [OTHER_ID, makeMember(OTHER_ID, regularPerms)],
  ]);

  const makeChannel = (id, perms = fullPerms) => ({
    id,
    type: ChannelType.GuildText,
    isTextBased: () => true,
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
        edits: [],
        async react(emoji) {
          this.reactions.push(emoji);
        },
        async edit(nextPayload) {
          this.payload = { ...this.payload, ...nextPayload };
          this.edits.push(nextPayload);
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
  });

  const channelsMap = new Map([
    [MOD_CHANNEL_ID, makeChannel(MOD_CHANNEL_ID, fullPerms)],
    [REACTION_CHANNEL_ID, makeChannel(REACTION_CHANNEL_ID, reactionChannelPerms ?? fullPerms)],
  ]);

  const guild = {
    id: GUILD_ID,
    rolesMap,
    messagesMap,
    assignedRoles,
    removedRoles,
    deletedRoles,
    deletedMessages,
    members: {
      me: {
        permissions: fullPerms,
        roles: {
          highest: {
            position: botRolePosition,
            comparePositionTo: (other) => botRolePosition - (other.position ?? 0),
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
          position: 5,
          editable: true,
          managed: false,
          async delete() {
            rolesMap.delete(id);
            deletedRoles.push(id);
          },
        };
        rolesMap.set(id, role);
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

  const client = {
    guilds: {
      cache: new Map([[GUILD_ID, guild]]),
      async fetch(id) {
        return id === GUILD_ID ? guild : null;
      },
    },
    users: {
      async fetch(id) {
        return getUser(id);
      },
    },
  };

  const context = {
    config: { prefix: '!' },
    store,
    commands,
    prefixCommands,
    client,
    buttonHandlers: new Map([['moderation', handleModerationButton]]),
    modalHandlers: new Map(),
    selectMenuHandlers: new Map(),
    reactionHandlers: {
      onAdd: handleReactionAdd,
      onRemove: handleReactionRemove,
    },
    dmSessionHandler: handleDmSessionMessage,
    onCreateSubmission: async () => ({ jobId: 'test', promise: Promise.resolve() }),
    onAdminCreateSubmission: async () => ({ jobId: 'test', promise: Promise.resolve() }),
    onAdminEditSubmission: async () => ({ jobId: 'test', promise: Promise.resolve() }),
  };

  return {
    dir,
    store,
    guild,
    client,
    context,
    getUser,
    membersMap,
    cleanup: () => fs.rm(dir, { recursive: true, force: true }),
  };
}

/**
 * Crea una interaccion slash, boton o modal simulada que registra cada llamada Discord.js.
 */
function makeMockInteraction({
  type = 'slash',
  commandName = null,
  customId = null,
  user,
  guild,
  channel,
  member,
  options = {},
  fields = {},
  message = null,
  throwOnShowModal = null,
  throwOnUpdate = null,
  throwOnDeferReply = null,
}) {
  const calls = [];
  const interaction = {
    id: '999999999999999999',
    type,
    commandName,
    customId,
    user,
    guild,
    guildId: guild?.id ?? null,
    channel,
    member,
    message,
    deferred: false,
    replied: false,
    calls,
    inGuild: () => Boolean(guild),
    isChatInputCommand: () => type === 'slash',
    isAutocomplete: () => false,
    isButton: () => type === 'button',
    isModalSubmit: () => type === 'modal',
    isStringSelectMenu: () => false,
    isRepliable: () => true,
    options: {
      getString: (name) => options[name],
      getChannel: (name) => options[name],
    },
    fields: {
      getTextInputValue: (name) => fields[name],
    },
    async deferReply(payload) {
      if (throwOnDeferReply) throw throwOnDeferReply;
      calls.push({ method: 'deferReply', payload });
      this.deferred = true;
    },
    async deferUpdate() {
      calls.push({ method: 'deferUpdate' });
      this.deferred = true;
    },
    async reply(payload) {
      calls.push({ method: 'reply', payload });
      this.replied = true;
    },
    async editReply(payload) {
      calls.push({ method: 'editReply', payload });
      this.replied = true;
    },
    async followUp(payload) {
      calls.push({ method: 'followUp', payload });
      this.replied = true;
    },
    async showModal(modal) {
      if (throwOnShowModal) throw throwOnShowModal;
      calls.push({ method: 'showModal', modal });
      this.replied = true;
    },
    async update(payload) {
      if (throwOnUpdate) throw throwOnUpdate;
      calls.push({ method: 'update', payload });
      this.replied = true;
    },
  };
  return interaction;
}

describe('Public commands parity & pagination integration (PROMPT 10)', () => {
  it('/create & !create share services; /list & !list match identically with pagination, modal jump, owner check, and Discord errors', async () => {
    const h = await setupDiscordHarness();
    try {
      await h.store.upsertGuildConfig(GUILD_ID, {
        moderationChannelId: MOD_CHANNEL_ID,
        reactionChannelId: REACTION_CHANNEL_ID,
      });

      const userA = h.getUser(USER_ID);
      const userB = h.getUser(OTHER_ID);
      const channel = h.guild.channels.cache.get(REACTION_CHANNEL_ID);

      // /create
      const slashCreate = makeMockInteraction({
        type: 'slash',
        commandName: 'create',
        user: userA,
        guild: h.guild,
        channel,
        member: h.membersMap.get(USER_ID),
        options: { name: 'Guild Democracy' },
      });
      await handleInteraction(slashCreate, h.context);
      assert.equal(slashCreate.calls[0].method, 'deferReply');
      assert.equal(slashCreate.calls[1].method, 'editReply');
      assert.equal(userA.sentDms.length, 1);
      await cancelDmSession(USER_ID, h.store);

      // !create (mismo servicio, mismo resultado)
      const prefixReplies = [];
      await handlePrefixMessage(
        {
          id: '888888888888888811',
          guildId: GUILD_ID,
          guild: h.guild,
          channel,
          author: userA,
          member: h.membersMap.get(USER_ID),
          content: '!create Guild Democracy',
          reply: async (p) => prefixReplies.push(p),
        },
        h.context
      );
      assert.equal(userA.sentDms.length, 2);
      assert.equal(userA.sentDms[0], userA.sentDms[1]);
      assert.match(prefixReplies[0].content, /direct message/i);
      await cancelDmSession(USER_ID, h.store);

      // Carga 7 ideologias desordenadas para probar orden alfabetico y 3 paginas
      const names = ['Zetism', 'Altruism', 'Mutualism', 'Communalism', 'Syndicalism', 'Federalism', 'Distributism'];
      for (const [i, name] of names.entries()) {
        await h.store.addIdeology({
          name,
          description: VALID_DESC,
          existenceStatus: 'documented',
          statusExplanation: 'Verified.',
          sources: [],
          roleColor: `#11AA${String(i).padStart(2, '0')}`,
          roleId: null,
          reactionMessageId: null,
          reactionChannelId: null,
          createdBy: ADMIN_ID,
          createdByAdmin: true,
        });
      }

      // /list vs !list
      const slashList = makeMockInteraction({
        type: 'slash',
        commandName: 'list',
        user: userA,
        guild: h.guild,
        channel,
        member: h.membersMap.get(USER_ID),
      });
      await handleInteraction(slashList, h.context);

      const prefixListReplies = [];
      await handlePrefixMessage(
        {
          id: '888888888888888812',
          guildId: GUILD_ID,
          guild: h.guild,
          channel,
          author: userA,
          member: h.membersMap.get(USER_ID),
          content: '!list',
          reply: async (p) => prefixListReplies.push(p),
        },
        h.context
      );

      const slashEmbed = slashList.calls[1].payload.embeds[0].toJSON();
      const prefixEmbed = prefixListReplies[0].embeds[0].toJSON();
      assert.deepEqual(slashEmbed.fields.map((f) => f.name), ['Altruism', 'Communalism', 'Distributism']);
      assert.deepEqual(slashEmbed.fields, prefixEmbed.fields);
      assert.equal(slashEmbed.footer.text, 'Page 1 of 3 • 7 total ideologies');

      // Navegacion: Next -> pagina 2 -> Previous -> pagina 1
      const nextBtn = makeMockInteraction({
        type: 'button',
        customId: `list:next:${USER_ID}:1`,
        user: userA,
        guild: h.guild,
        channel,
        member: h.membersMap.get(USER_ID),
      });
      await handleInteraction(nextBtn, h.context);
      assert.deepEqual(
        nextBtn.calls[0].payload.embeds[0].toJSON().fields.map((f) => f.name),
        ['Federalism', 'Mutualism', 'Syndicalism']
      );

      const prevBtn = makeMockInteraction({
        type: 'button',
        customId: `list:prev:${USER_ID}:2`,
        user: userA,
        guild: h.guild,
        channel,
        member: h.membersMap.get(USER_ID),
      });
      await handleInteraction(prevBtn, h.context);
      assert.equal(prevBtn.calls[0].payload.embeds[0].toJSON().footer.text, 'Page 1 of 3 • 7 total ideologies');

      // Otro usuario intentando navegar -> rechazado
      const intrudeBtn = makeMockInteraction({
        type: 'button',
        customId: `list:next:${USER_ID}:1`,
        user: userB,
        guild: h.guild,
        channel,
        member: h.membersMap.get(OTHER_ID),
      });
      await handleInteraction(intrudeBtn, h.context);
      assert.equal(intrudeBtn.calls[0].method, 'reply');
      assert.equal(intrudeBtn.calls[0].payload.flags, MessageFlags.Ephemeral);

      // Modal goto y salto valido a pagina 3
      const gotoBtn = makeMockInteraction({
        type: 'button',
        customId: `list:goto:${USER_ID}:1`,
        user: userA,
        guild: h.guild,
        channel,
        member: h.membersMap.get(USER_ID),
      });
      await handleInteraction(gotoBtn, h.context);
      assert.equal(gotoBtn.calls[0].method, 'showModal');

      const validModal = makeMockInteraction({
        type: 'modal',
        customId: `list:modal:${USER_ID}`,
        user: userA,
        guild: h.guild,
        channel,
        member: h.membersMap.get(USER_ID),
        fields: { page_number: '3' },
        message: { edit: async () => {} },
      });
      await handleInteraction(validModal, h.context);
      assert.deepEqual(
        validModal.calls[0].payload.embeds[0].toJSON().fields.map((f) => f.name),
        ['Zetism']
      );

      // Entradas invalidas y fuera de rango en modal
      for (const badVal of ['abc', '0', '99', '-1']) {
        const badModal = makeMockInteraction({
          type: 'modal',
          customId: `list:modal:${USER_ID}`,
          user: userA,
          guild: h.guild,
          channel,
          member: h.membersMap.get(USER_ID),
          fields: { page_number: badVal },
        });
        await handleInteraction(badModal, h.context);
        assert.equal(badModal.calls[0].payload.flags, MessageFlags.Ephemeral);
      }

      // Error 10062 en boton / modal -> sin respuesta doble ni excepcion
      const expiredErr = Object.assign(new Error('Unknown interaction'), { code: 10062 });
      const expiredBtn = makeMockInteraction({
        type: 'button',
        customId: `list:next:${USER_ID}:1`,
        user: userA,
        guild: h.guild,
        channel,
        member: h.membersMap.get(USER_ID),
        throwOnUpdate: expiredErr,
      });
      await handleInteraction(expiredBtn, h.context);
      assert.equal(expiredBtn.calls.length, 0);

      const expiredModal = makeMockInteraction({
        type: 'modal',
        customId: `list:modal:${USER_ID}`,
        user: userA,
        guild: h.guild,
        channel,
        member: h.membersMap.get(USER_ID),
        fields: { page_number: '2' },
        message: { edit: async () => {} },
        throwOnUpdate: expiredErr,
      });
      await handleInteraction(expiredModal, h.context);
      assert.equal(expiredModal.calls.length, 0);

      // Error 10008 (mensaje eliminado) en boton -> avisa amablemente
      const deletedMsgBtn = makeMockInteraction({
        type: 'button',
        customId: `list:next:${USER_ID}:1`,
        user: userA,
        guild: h.guild,
        channel,
        member: h.membersMap.get(USER_ID),
        throwOnUpdate: Object.assign(new Error('Unknown Message'), { code: 10008 }),
      });
      await handleInteraction(deletedMsgBtn, h.context);
      assert.match(deletedMsgBtn.calls[0].payload.content, /deleted/i);
    } finally {
      await h.cleanup();
    }
  });
});

describe('DM sessions, attachments, timeout, and recovery (PROMPT 10)', () => {
  it('enforces single session, accepts text/single .txt, rejects bad formats/multi/oversize, cancels, expires, and restores', async () => {
    const h = await setupDiscordHarness();
    const user = h.getUser(USER_ID);
    const receivedSubmissions = [];
    const dmCtx = {
      ...h.context,
      fetchImpl: async () => new Response(VALID_DESC, { status: 200 }),
      onCreateSubmission: async (data) => {
        receivedSubmissions.push(data);
        return { jobId: 'ok', promise: Promise.resolve() };
      },
    };

    try {
      assert.equal(DM_SESSION_TIMEOUT_MS, 10 * 60 * 1000);

      const start1 = await startDmSession({
        userId: USER_ID,
        guildId: GUILD_ID,
        ideologyName: 'DM Test A',
        context: dmCtx,
      });
      assert.equal(start1.ok, true);

      // Sesion duplicada bloqueada
      const dupStart = await startDmSession({
        userId: USER_ID,
        guildId: GUILD_ID,
        ideologyName: 'DM Test B',
        context: dmCtx,
      });
      assert.equal(dupStart.ok, false);

      // Formato no admitido (.pdf)
      await handleDmSessionMessage(
        {
          author: user,
          guild: null,
          content: '',
          attachments: new Map([['1', { name: 'doc.pdf', contentType: 'application/pdf', size: 100, url: 'https://cdn.discordapp.com/a/doc.pdf' }]]),
        },
        dmCtx
      );
      assert.match(user.sentDms.at(-1), /Only a single `\.txt` file/i);

      // Multiples archivos
      await handleDmSessionMessage(
        {
          author: user,
          guild: null,
          content: '',
          attachments: new Map([
            ['1', { name: 'a.txt', contentType: 'text/plain', size: 100, url: 'https://cdn.discordapp.com/a.txt' }],
            ['2', { name: 'b.txt', contentType: 'text/plain', size: 100, url: 'https://cdn.discordapp.com/b.txt' }],
          ]),
        },
        dmCtx
      );
      assert.match(user.sentDms.at(-1), /Multiple files/i);

      // Archivo demasiado grande (> 64 KB)
      await handleDmSessionMessage(
        {
          author: user,
          guild: null,
          content: '',
          attachments: new Map([['1', { name: 'big.txt', contentType: 'text/plain', size: 70_000, url: 'https://cdn.discordapp.com/big.txt' }]]),
        },
        dmCtx
      );
      assert.match(user.sentDms.at(-1), /too large/i);

      // Archivo .txt valido -> consume la sesion
      await handleDmSessionMessage(
        {
          author: user,
          guild: null,
          content: '',
          attachments: new Map([['1', { name: 'valid.txt', contentType: 'text/plain', size: 250, url: 'https://cdn.discordapp.com/valid.txt' }]]),
        },
        dmCtx
      );
      assert.equal(receivedSubmissions.length, 1);
      assert.equal((await h.store.findJobById(start1.session.jobId)).status, 'completed');

      // Cancelacion con "cancelar"
      const startCancel = await startDmSession({
        userId: USER_ID,
        guildId: GUILD_ID,
        ideologyName: 'DM Cancel',
        context: dmCtx,
      });
      await handleDmSessionMessage(
        { author: user, guild: null, content: 'cancelar', attachments: new Map() },
        dmCtx
      );
      assert.equal((await h.store.findJobById(startCancel.session.jobId)).status, 'cancelled');

      // Expiracion con mensaje tardio -> debe cerrar el job persistido (no dejarlo en processing)
      const expiredStart = await startDmSession({
        userId: USER_ID,
        guildId: GUILD_ID,
        ideologyName: 'DM Expired',
        timeoutMs: 1,
        context: dmCtx,
      });
      await new Promise((r) => setTimeout(r, 20));
      const consumedLate = await handleDmSessionMessage(
        { author: user, guild: null, content: 'too late', attachments: new Map() },
        dmCtx
      );
      assert.equal(consumedLate, false);
      assert.equal((await h.store.findJobById(expiredStart.session.jobId)).status, 'cancelled');

      // Recuperacion de sesion activa desde jobs.json
      await h.store.addJob({
        type: 'dm_create_session',
        status: 'processing',
        payload: {
          userId: OTHER_ID,
          guildId: GUILD_ID,
          ideologyName: 'Restored DM',
          mode: 'create_public',
          expiresAt: Date.now() + 60_000,
        },
        maxAttempts: 1,
      });
      const restored = await restorePersistedDmSessions(dmCtx);
      assert.equal(restored, 1);
      await cancelDmSession(OTHER_ID, h.store);
    } finally {
      await h.cleanup();
    }
  });
});

describe('Admin commands, moderation, roles, partials, and Discord.js helpers (PROMPT 10)', () => {
  it('verifies /set-channel, !setchannel, /create-admin, moderation approve/reject, expired button, partials, hierarchy, and error codes', async () => {
    const h = await setupDiscordHarness({ botRolePosition: 10 });
    try {
      const admin = h.getUser(ADMIN_ID);
      const user = h.getUser(USER_ID);
      const channel = h.guild.channels.cache.get(REACTION_CHANNEL_ID);
      const modChannel = h.guild.channels.cache.get(MOD_CHANNEL_ID);

      // Usuario regular bloqueado en comando admin
      const denied = makeMockInteraction({
        type: 'slash',
        commandName: 'set-channel',
        user,
        guild: h.guild,
        channel,
        member: h.membersMap.get(USER_ID),
        options: { type: 'moderate', channel: modChannel },
      });
      await handleInteraction(denied, h.context);
      assert.match(denied.calls[0].payload.content, /Administrator|Manage Server/i);

      // /set-channel Moderate y !setchannel Reaction Role
      const setMod = makeMockInteraction({
        type: 'slash',
        commandName: 'set-channel',
        user: admin,
        guild: h.guild,
        channel,
        member: h.membersMap.get(ADMIN_ID),
        options: { type: 'moderate', channel: modChannel },
      });
      await handleInteraction(setMod, h.context);
      const rrReplies = [];
      await handlePrefixMessage(
        {
          id: '888888888888888822',
          guildId: GUILD_ID,
          guild: h.guild,
          channel,
          author: admin,
          member: h.membersMap.get(ADMIN_ID),
          content: `!setchannel Reaction Role <#${REACTION_CHANNEL_ID}>`,
          reply: async (p) => rrReplies.push(p),
        },
        h.context
      );
      const cfg = await h.store.getGuildConfig(GUILD_ID);
      assert.equal(cfg.moderationChannelId, MOD_CHANNEL_ID);
      assert.equal(cfg.reactionChannelId, REACTION_CHANNEL_ID);

      // /create-admin inicia DM
      const createAdmin = makeMockInteraction({
        type: 'slash',
        commandName: 'create-admin',
        user: admin,
        guild: h.guild,
        channel,
        member: h.membersMap.get(ADMIN_ID),
        options: { name: 'Admin Direct Ideology' },
      });
      await handleInteraction(createAdmin, h.context);
      assert.equal(admin.sentDms.length, 1);
      await cancelDmSession(ADMIN_ID, h.store);

      // Moderacion: boton expirado (10062) NO debe procesar la propuesta
      const pending = await h.store.addPending({
        guildId: GUILD_ID,
        ideology: {
          name: 'Moderated Ideology',
          description: VALID_DESC,
          existenceStatus: 'documented',
          statusExplanation: 'Verified.',
          roleColor: '#10B981',
        },
        authorId: USER_ID,
        analysisResult: { decision: 'Pending', matches: [] },
        reviewReasons: ['Needs review'],
        sources: [],
        status: 'pending',
      });
      const expiredApprove = makeMockInteraction({
        type: 'button',
        customId: `moderation:approve:${pending.id}`,
        user: admin,
        guild: h.guild,
        channel: modChannel,
        member: h.membersMap.get(ADMIN_ID),
        throwOnDeferReply: Object.assign(new Error('Unknown interaction'), { code: 10062 }),
      });
      await handleInteraction(expiredApprove, h.context);
      assert.ok(await h.store.findPendingById(pending.id));

      // Usuario no admin rechazado; admin aprueba; doble clic prevenido
      const nonAdminApprove = makeMockInteraction({
        type: 'button',
        customId: `moderation:approve:${pending.id}`,
        user,
        guild: h.guild,
        channel: modChannel,
        member: h.membersMap.get(USER_ID),
      });
      await handleInteraction(nonAdminApprove, h.context);
      assert.match(nonAdminApprove.calls[1].payload.content, /Administrator|Manage Server/i);

      const adminApprove = makeMockInteraction({
        type: 'button',
        customId: `moderation:approve:${pending.id}`,
        user: admin,
        guild: h.guild,
        channel: modChannel,
        member: h.membersMap.get(ADMIN_ID),
      });
      await handleInteraction(adminApprove, h.context);
      const approved = await h.store.findIdeologyByName('Moderated Ideology');
      assert.ok(approved?.roleId);
      assert.ok(approved?.reactionMessageId);
      assert.ok(user.sentDms.some((m) => String(m).includes('Approved')));

      const secondApprove = makeMockInteraction({
        type: 'button',
        customId: `moderation:approve:${pending.id}`,
        user: admin,
        guild: h.guild,
        channel: modChannel,
        member: h.membersMap.get(ADMIN_ID),
      });
      await handleInteraction(secondApprove, h.context);
      assert.match(secondApprove.calls[1].payload.content, /already been processed/i);

      // Partials: usuario bot parcial ignorado sin resolver reaccion; humano parcial asigna/retira rol
      let reactionFetched = false;
      await handleReactionEvent(
        { partial: true, fetch: async () => { reactionFetched = true; } },
        { partial: true, id: '199999999999999999', fetch: async () => ({ id: '199999999999999999', bot: true }) },
        'add',
        h.context
      );
      assert.equal(reactionFetched, false);

      const reactionMsg = h.guild.messagesMap.get(approved.reactionMessageId);
      const partialMsg = { partial: true, id: reactionMsg.id, guild: h.guild, fetch: async () => reactionMsg };
      const partialReaction = {
        partial: true,
        emoji: { name: '✅' },
        message: partialMsg,
        fetch: async function () {
          return this;
        },
      };
      const partialUser = { partial: true, id: USER_ID, fetch: async () => user };
      await handleReactionEvent(partialReaction, partialUser, 'add', h.context);
      assert.ok(h.guild.assignedRoles.some((r) => r.userId === USER_ID && r.roleId === approved.roleId));

      await handleReactionEvent(partialReaction, partialUser, 'remove', h.context);
      assert.ok(h.guild.removedRoles.some((r) => r.userId === USER_ID && r.roleId === approved.roleId));

      // Mensaje eliminado (10008) en handleReactionEvent no rompe el bot
      await handleReactionEvent(
        {
          partial: true,
          fetch: async () => {
            throw Object.assign(new Error('Unknown Message'), { code: 10008 });
          },
        },
        user,
        'add',
        h.context
      );

      // Jerarquia y codigos de error Discord en deleteIdeologyRole y deleteReactionRoleMessage
      h.guild.rolesMap.set('555555555555555599', {
        id: '555555555555555599',
        name: 'Higher Role',
        position: 50,
        editable: false,
        managed: false,
      });
      const highRes = await deleteIdeologyRole({ guild: h.guild, roleId: '555555555555555599' });
      assert.equal(highRes.ok, false);

      const origRoleFetch = h.guild.roles.fetch;
      h.guild.roles.fetch = async () => {
        throw Object.assign(new Error('Missing Access'), { code: 50001 });
      };
      const accessDeniedRole = await deleteIdeologyRole({ guild: h.guild, roleId: '555555555555555588' });
      assert.equal(accessDeniedRole.ok, false);
      h.guild.roles.fetch = async () => {
        throw Object.assign(new Error('Unknown Role'), { code: 10011 });
      };
      const unknownRole = await deleteIdeologyRole({ guild: h.guild, roleId: '555555555555555588' });
      assert.equal(unknownRole.ok, true);
      assert.equal(unknownRole.alreadyMissing, true);
      h.guild.roles.fetch = origRoleFetch;

      const origChanFetch = h.guild.channels.fetch;
      h.guild.channels.fetch = async () => {
        throw Object.assign(new Error('Missing Access'), { code: 50001 });
      };
      const accessDeniedChan = await deleteReactionRoleMessage({
        guild: h.guild,
        channelId: '455555555555555555',
        messageId: '655555555555555555',
      });
      assert.equal(accessDeniedChan.ok, false);
      h.guild.channels.fetch = async () => {
        throw Object.assign(new Error('Unknown Channel'), { code: 10003 });
      };
      const unknownChan = await deleteReactionRoleMessage({
        guild: h.guild,
        channelId: '455555555555555555',
        messageId: '655555555555555555',
      });
      assert.equal(unknownChan.ok, true);
      assert.equal(unknownChan.alreadyMissing, true);
      h.guild.channels.fetch = origChanFetch;

      // Helpers safeDeferReply / safeDeferUpdate / safeRespond (followUp y flags)
      const compInt = makeMockInteraction({ type: 'button', user, guild: h.guild, channel });
      assert.equal(await safeDeferUpdate(compInt), true);
      assert.equal(await safeDeferUpdate(compInt), true);
      assert.equal(compInt.calls.length, 1);

      const repInt = makeMockInteraction({ type: 'slash', user, guild: h.guild, channel });
      assert.equal(await safeDeferReply(repInt, { ephemeral: true }), true);
      assert.equal(await safeRespond(repInt, 'Edited', { ephemeral: true }), true);
      assert.equal(repInt.calls[1].method, 'editReply');
      assert.equal(repInt.calls[1].payload.flags, undefined);
      assert.equal(await safeRespond(repInt, 'FollowUp', { ephemeral: true }), true);
      assert.equal(repInt.calls[2].method, 'followUp');
      assert.equal(repInt.calls[2].payload.flags, MessageFlags.Ephemeral);
    } finally {
      await h.cleanup();
    }
  });
});

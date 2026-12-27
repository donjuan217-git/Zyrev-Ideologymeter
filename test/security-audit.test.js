import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PermissionFlagsBits } from 'discord.js';
import { downloadTxtAttachment } from '../src/handlers/dm-session-handler.js';
import { safeRespond } from '../src/handlers/interaction-handler.js';
import { parseModerationCustomId } from '../src/handlers/moderation-handler.js';
import { handlePrefixMessage } from '../src/handlers/prefix-handler.js';
import {
  CONFIRM_EMOJI,
  createReactionConfirmation,
  handleReactionAdd,
  registerConfirmationHandlers,
} from '../src/handlers/reaction-handler.js';
import {
  initiateDeleteFlow,
  registerDeletionConfirmationHandlers,
} from '../src/services/deletion-service.js';
import {
  initiateEditFlow,
  processAdminEditSubmission,
} from '../src/services/editing-service.js';
import { processModerationDecision } from '../src/services/moderation-service.js';
import { parseListCustomId } from '../src/services/pagination-service.js';
import { sendSafeDm } from '../src/services/publication-service.js';
import { submitAdminCreateProposal } from '../src/services/submission-service.js';
import { JsonStore } from '../src/storage/json-store.js';

const GUILD_A = '100000000000000001';
const GUILD_B = '200000000000000002';
const CHANNEL_A = '300000000000000001';
const CHANNEL_B = '300000000000000002';
const ADMIN_ID = '400000000000000001';
const USER_ID = '400000000000000002';
const ADMIN_ROLE_ID = '500000000000000001';

const VALID_DESC =
  'A coherent political doctrine centered on transparent civic institutions, accountable local assemblies, voluntary cooperation, and balanced protection of individual rights across municipal communities.';

async function makeTempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'zyrev-sec-audit-'));
}

function makeMember({ id, perms = 0n, roleIds = [] }) {
  return {
    id,
    permissions: {
      has: (flag) => (perms & flag) === flag || (perms & PermissionFlagsBits.Administrator) === PermissionFlagsBits.Administrator,
    },
    roles: {
      cache: new Map(roleIds.map((r) => [r, { id: r }])),
      highest: { position: 100, comparePositionTo: (r) => 100 - (r?.position ?? 0) },
    },
  };
}

function makeGuild({ id = GUILD_A, membersMap = new Map() } = {}) {
  const sentMessages = [];
  const channel = {
    id: CHANNEL_A,
    type: 0,
    isTextBased: () => true,
    permissionsFor: () => ({ has: () => true }),
    send: async (payload) => {
      const msg = {
        id: `60000000000000000${sentMessages.length + 1}`,
        guild,
        channel,
        payload,
        edits: [],
        reactions: [],
        async react(emoji) {
          this.reactions.push(emoji);
        },
        async edit(next) {
          this.edits.push(next);
        },
      };
      sentMessages.push(msg);
      return msg;
    },
    messages: {
      fetch: async (msgId) => sentMessages.find((m) => m.id === msgId) ?? null,
    },
  };

  const guild = {
    id,
    sentMessages,
    channel,
    members: {
      me: makeMember({
        id: '999999999999999999',
        perms: PermissionFlagsBits.Administrator,
      }),
      fetch: async (uid) => membersMap.get(uid) ?? null,
    },
    channels: {
      cache: new Map([[CHANNEL_A, channel]]),
      fetch: async (cid) => (cid === CHANNEL_A ? channel : null),
    },
    roles: {
      cache: new Map(),
      fetch: async () => null,
      create: async (opts) => ({
        id: '700000000000000001',
        name: opts.name,
        position: 5,
        managed: false,
        delete: async () => {},
      }),
    },
  };
  return guild;
}

describe('Security Audit — Credentials redaction & Discord mention safety (PROMPT 12)', () => {
  it('redacts tokens/keys and disables mass mentions in safeRespond, safeMessageReply, sendSafeDm, and confirmations', async () => {
    const prevDiscord = process.env.DISCORD_TOKEN;
    const prevOllama = process.env.OLLAMA_API_KEY;
    const fakeDiscord = 'fake-discord-token-1234567890';
    const fakeOllama = 'fake-ollama-api-key-0987654321';
    process.env.DISCORD_TOKEN = fakeDiscord;
    process.env.OLLAMA_API_KEY = fakeOllama;

    try {
      const replyCalls = [];
      const mockInteraction = {
        id: '1',
        deferred: false,
        replied: false,
        reply: async (p) => replyCalls.push(p),
      };
      await safeRespond(
        mockInteraction,
        `Error leaking ${fakeDiscord} and ${fakeOllama} and Bearer secret.jwt.token @everyone`,
        { ephemeral: true }
      );
      assert.equal(replyCalls.length, 1);
      assert.ok(!replyCalls[0].content.includes(fakeDiscord));
      assert.ok(!replyCalls[0].content.includes(fakeOllama));
      assert.ok(!replyCalls[0].content.includes('secret.jwt.token'));
      assert.deepEqual(replyCalls[0].allowedMentions, { parse: [] });

      const dmCalls = [];
      await sendSafeDm(
        { id: USER_ID, send: async (p) => dmCalls.push(p) },
        `DM text ${fakeOllama} @here`
      );
      assert.equal(typeof dmCalls[0], 'string');
      assert.ok(!dmCalls[0].includes(fakeOllama));

      await sendSafeDm(
        { id: USER_ID, send: async (p) => dmCalls.push(p) },
        { content: `DM obj ${fakeDiscord} @everyone` }
      );
      assert.ok(!dmCalls[1].content.includes(fakeDiscord));
      assert.deepEqual(dmCalls[1].allowedMentions, { parse: [] });

      // safeMessageReply dentro de prefix-handler cuando un comando es denegado en DM
      const prefixReplies = [];
      const prefixCommands = new Map([
        ['delete', { guildOnly: true, executePrefix: async () => {} }],
      ]);
      const dir = await makeTempDir();
      try {
        const store = new JsonStore({ dataDir: dir });
        await store.initialize();
        await handlePrefixMessage(
          {
            id: '2',
            guild: null,
            guildId: null,
            author: { id: USER_ID, bot: false },
            content: '!delete test',
            reply: async (p) => prefixReplies.push(p),
          },
          { prefixCommands, store, config: { prefix: '!' } }
        );
        assert.deepEqual(prefixReplies[0].allowedMentions, { parse: [], repliedUser: false });

        // Confirmaciones de /delete y /edit deshabilitan parseo de menciones (@everyone en nombre)
        const members = new Map([[ADMIN_ID, makeMember({ id: ADMIN_ID, perms: PermissionFlagsBits.Administrator })]]);
        const guild = makeGuild({ membersMap: members });
        const entry = await store.addIdeology({
          name: 'Alert @everyone Ideology',
          description: VALID_DESC,
          existenceStatus: 'unverified',
          statusExplanation: 'Test.',
          sources: [],
          roleColor: '#3B82F6',
          createdBy: ADMIN_ID,
          createdByAdmin: true,
        });
        registerDeletionConfirmationHandlers();
        const delInit = await initiateDeleteFlow({
          guild,
          channel: guild.channel,
          actorId: ADMIN_ID,
          query: entry.id,
          context: { store, client: null },
        });
        assert.equal(delInit.ok, true);
        assert.deepEqual(guild.sentMessages[0].payload.allowedMentions, { parse: [] });

        const editInit = await initiateEditFlow({
          guild,
          channel: guild.channel,
          actorId: ADMIN_ID,
          query: entry.id,
          context: { store, client: null },
        });
        assert.equal(editInit.ok, true);
        assert.deepEqual(guild.sentMessages[1].payload.allowedMentions, { parse: [] });
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    } finally {
      if (prevDiscord === undefined) delete process.env.DISCORD_TOKEN;
      else process.env.DISCORD_TOKEN = prevDiscord;
      if (prevOllama === undefined) delete process.env.OLLAMA_API_KEY;
      else process.env.OLLAMA_API_KEY = prevOllama;
    }
  });
});

describe('Security Audit — Authorization, fail-closed, cross-guild & customId validation (PROMPT 12)', () => {
  it('enforces cross-guild isolation, configured roles, revoked permissions, and fail-closed guild checks', async () => {
    const dir = await makeTempDir();
    try {
      const store = new JsonStore({ dataDir: dir });
      await store.initialize();
      await store.upsertGuildConfig(GUILD_A, {
        moderationChannelId: CHANNEL_A,
        reactionChannelId: CHANNEL_A,
        adminRoleIds: [ADMIN_ROLE_ID],
      });

      const membersA = new Map([
        [ADMIN_ID, makeMember({ id: ADMIN_ID, roleIds: [ADMIN_ROLE_ID] })],
        [USER_ID, makeMember({ id: USER_ID })],
      ]);
      const membersB = new Map([
        [ADMIN_ID, makeMember({ id: ADMIN_ID, perms: PermissionFlagsBits.Administrator })],
      ]);
      const guildA = makeGuild({ id: GUILD_A, membersMap: membersA });
      const guildB = makeGuild({ id: GUILD_B, membersMap: membersB });

      const pending = await store.addPending({
        guildId: GUILD_A,
        ideology: {
          name: 'Cross Guild Guard',
          description: VALID_DESC,
          existenceStatus: 'unverified',
          statusExplanation: 'Pending.',
          roleColor: '#10B981',
        },
        authorId: USER_ID,
        reviewReasons: ['Test'],
        sources: [],
      });

      // Admin de GUILD_B no puede aprobar ni rechazar propuestas de GUILD_A
      const crossGuildRes = await processModerationDecision({
        action: 'approve',
        pendingId: pending.id,
        guild: guildB,
        actorId: ADMIN_ID,
        context: { store, client: null },
      });
      assert.equal(crossGuildRes.ok, false);
      assert.match(crossGuildRes.message, /different server/i);
      assert.ok(await store.findPendingById(pending.id));

      // Usuario con rol autorizado si puede aprobar; pero si pierde el rol antes, es bloqueado
      membersA.set(ADMIN_ID, makeMember({ id: ADMIN_ID, roleIds: [] }));
      const revokedRes = await processModerationDecision({
        action: 'reject',
        pendingId: pending.id,
        guild: guildA,
        actorId: ADMIN_ID,
        context: { store, client: null },
      });
      assert.equal(revokedRes.ok, false);
      assert.ok(await store.findPendingById(pending.id));

      // Doble clic concurrente sobre aprobacion con rol restaurado -> solo 1 alta
      membersA.set(ADMIN_ID, makeMember({ id: ADMIN_ID, roleIds: [ADMIN_ROLE_ID] }));
      const [r1, r2] = await Promise.all([
        processModerationDecision({ action: 'approve', pendingId: pending.id, guild: guildA, actorId: ADMIN_ID, context: { store, client: null } }),
        processModerationDecision({ action: 'approve', pendingId: pending.id, guild: guildA, actorId: ADMIN_ID, context: { store, client: null } }),
      ]);
      assert.equal([r1, r2].filter((r) => r.ok).length, 1);
      assert.equal([r1, r2].filter((r) => r.alreadyProcessed).length, 1);

      // Fail-closed: si client no puede resolver el guild, create-admin y edit NO modifican ideologies.json
      const unreachableClient = {
        guilds: { cache: new Map(), fetch: async () => null },
        users: { fetch: async () => null },
      };
      const aiQueue = { enqueue: async (fn) => fn() };
      const { promise: createPromise, jobId: createJobId } = await submitAdminCreateProposal({
        user: null,
        userId: ADMIN_ID,
        guildId: GUILD_A,
        ideologyName: 'Must Not Be Created',
        rawDescription: VALID_DESC,
        context: { store, client: unreachableClient, aiQueue, ollamaClient: null, evaluator: null },
      });
      await createPromise;
      assert.equal(await store.findIdeologyByName('Must Not Be Created'), null);
      const createJob = await store.findJobById(createJobId);
      assert.equal(createJob.status, 'failed');

      const existing = await store.findIdeologyByName('Cross Guild Guard');
      const editJob = await store.addJob({
        type: 'edit_ideology',
        status: 'queued',
        payload: { userId: ADMIN_ID, guildId: GUILD_A, ideologyId: existing.id, ideologyName: existing.name, rawDescription: VALID_DESC },
      });
      const editRes = await processAdminEditSubmission({
        jobId: editJob.id,
        user: null,
        userId: ADMIN_ID,
        guildId: GUILD_A,
        ideologyId: existing.id,
        rawDescription: 'Attempted unauthorized edit while guild is unreachable.',
        context: { store, client: unreachableClient, ollamaClient: null, evaluator: null },
      });
      assert.equal(editRes.outcome, 'guild_unavailable');
      assert.equal((await store.findIdeologyById(existing.id)).description, VALID_DESC);

      // Reaccion de confirmacion desde otro servidor o canal es ignorada
      let confirmed = false;
      registerConfirmationHandlers('test_scope', {
        onConfirm: async () => {
          confirmed = true;
        },
      });
      await createReactionConfirmation({
        guildId: GUILD_A,
        channelId: CHANNEL_A,
        messageId: '800000000000000001',
        actorId: ADMIN_ID,
        actionType: 'test_scope',
        targetId: existing.id,
        context: { store, client: null },
      });
      await handleReactionAdd(
        { emoji: { name: CONFIRM_EMOJI }, message: { id: '800000000000000001', guild: { id: GUILD_B }, channel: { id: CHANNEL_A } } },
        { id: ADMIN_ID, bot: false },
        { store, client: null }
      );
      await handleReactionAdd(
        { emoji: { name: CONFIRM_EMOJI }, message: { id: '800000000000000001', guild: { id: GUILD_A }, channel: { id: CHANNEL_B } } },
        { id: ADMIN_ID, bot: false },
        { store, client: null }
      );
      assert.equal(confirmed, false);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects malformed customIds and prototype-pollution style store keys', async () => {
    assert.equal(parseModerationCustomId('moderation:approve:../etc/passwd'), null);
    assert.equal(parseModerationCustomId('moderation:approve:not-a-uuid'), null);
    assert.ok(parseModerationCustomId('moderation:approve:11111111-1111-4111-8111-111111111111'));

    assert.equal(parseListCustomId('list:prev:not-a-snowflake:1'), null);
    assert.equal(parseListCustomId('list:prev:400000000000000001:abc'), null);
    assert.equal(parseListCustomId('list:next:400000000000000001:1:extra'), null);
    assert.equal(parseListCustomId('list:modal:400000000000000001:2'), null);
    assert.deepEqual(parseListCustomId('list:modal:400000000000000001'), {
      action: 'modal',
      ownerId: '400000000000000001',
      currentPage: 1,
    });

    const dir = await makeTempDir();
    try {
      const store = new JsonStore({ dataDir: dir });
      await store.initialize();
      assert.equal(await store.getGuildConfig('__proto__'), null);
      await assert.rejects(() => store.upsertGuildConfig('__proto__', { adminRoleIds: [] }));
      await assert.rejects(() => store.deleteIdeology('__proto__'));
      assert.equal(await store.findIdeologyById('constructor'), null);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('Security Audit — DM .txt attachment hardening (PROMPT 12)', () => {
  it('blocks redirects, embedded credentials, non-443 ports, binary NUL bytes, and enforces full-body timeout', async () => {
    const baseAttachment = {
      name: 'doctrine.txt',
      contentType: 'text/plain; charset=utf-8',
      size: 64,
    };

    const credRes = await downloadTxtAttachment(
      { ...baseAttachment, url: 'https://user:pass@cdn.discordapp.com/attachments/1/2/doctrine.txt' },
      async () => {
        throw new Error('fetch must not run');
      }
    );
    assert.equal(credRes.ok, false);

    const portRes = await downloadTxtAttachment(
      { ...baseAttachment, url: 'https://cdn.discordapp.com:8443/attachments/1/2/doctrine.txt' },
      async () => {
        throw new Error('fetch must not run');
      }
    );
    assert.equal(portRes.ok, false);

    let seenRedirect = null;
    const redirectRes = await downloadTxtAttachment(
      { ...baseAttachment, url: 'https://cdn.discordapp.com/attachments/1/2/doctrine.txt' },
      async (_url, opts) => {
        seenRedirect = opts.redirect;
        return new Response('', { status: 302, headers: { Location: 'http://127.0.0.1/secret' } });
      }
    );
    assert.equal(seenRedirect, 'manual');
    assert.equal(redirectRes.ok, false);

    const binaryRes = await downloadTxtAttachment(
      { ...baseAttachment, url: 'https://cdn.discordapp.com/attachments/1/2/doctrine.txt' },
      async () => new Response(Buffer.from([0x4d, 0x5a, 0x00, 0x90, 0x41]), { status: 200 })
    );
    assert.equal(binaryRes.ok, false);
    assert.match(binaryRes.error, /binary/i);

    let seenSignalAbortedAfterHeaders = null;
    const streamRes = await downloadTxtAttachment(
      { ...baseAttachment, url: 'https://cdn.discordapp.com/attachments/1/2/doctrine.txt' },
      async (_url, opts) => {
        const stream = new ReadableStream({
          start(controller) {
            // Verifica que el AbortSignal siga conectado al temporizador durante la lectura del cuerpo
            seenSignalAbortedAfterHeaders = opts.signal.aborted;
            controller.enqueue(new TextEncoder().encode('Valid UTF-8 ideology text.'));
            controller.close();
          },
        });
        return new Response(stream, { status: 200 });
      }
    );
    assert.equal(streamRes.ok, true);
    assert.equal(seenSignalAbortedAfterHeaders, false);
    assert.equal(streamRes.text, 'Valid UTF-8 ideology text.');
  });
});

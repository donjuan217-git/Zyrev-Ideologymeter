import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ChannelType, Collection, PermissionFlagsBits, PermissionsBitField } from 'discord.js';
import { TaskQueue } from '../src/handlers/interaction-handler.js';
import {
  createReactionConfirmation,
  handleReactionAdd,
  registerConfirmationHandlers,
} from '../src/handlers/reaction-handler.js';
import { createBotContext } from '../src/index.js';
import { OllamaClient } from '../src/services/ai/ollama-client.js';
import {
  executeDeleteJob,
  initiateDeleteFlow,
  recoverIncompleteDeletions,
  registerDeletionConfirmationHandlers,
} from '../src/services/deletion-service.js';
import {
  initiateEditFlow,
  processAdminEditSubmission,
  submitAdminEditProposal,
} from '../src/services/editing-service.js';
import {
  checkDuplicateName,
  getSortedIdeologies,
} from '../src/services/ideology-service.js';
import {
  processModerationDecision,
  recoverIncompleteModerationJobs,
} from '../src/services/moderation-service.js';
import { handleIdeologyReactionAdd } from '../src/services/role-service.js';
import {
  recoverAdminQueuedJobs,
  recoverQueuedEvaluationJobs,
  submitAdminCreateProposal,
} from '../src/services/submission-service.js';
import { JsonStore } from '../src/storage/json-store.js';
import { logger } from '../src/utils/logger.js';
import { validateEnvironment } from '../src/utils/validators.js';

const GUILD_ID = '222222222222222222';
const ADMIN_ID = '111111111111111111';
const USER_ID = '122222222222222222';
const MOD_CHANNEL_ID = '333333333333333333';
const REACTION_CHANNEL_ID = '444444444444444444';

const VALID_DESC =
  'A civic political ideology emphasizing participatory municipal assemblies, transparent public budgeting, cooperative enterprises, ecological stewardship, and constitutional protections for individual liberties and minority representation across federated local communities.';

const UPDATED_DESC =
  'An updated civic ideology advocating federated regional councils, independent civic oversight courts, participatory municipal budgeting, renewable public infrastructure, cooperative ownership frameworks, and enforceable constitutional protections for civil liberties.';

const BASE_CONFIG = Object.freeze({
  prefix: '!',
  ollamaLocalUrl: 'http://127.0.0.1:11434/api',
  ollamaCloudBaseUrl: 'https://ollama.com/api',
  ollamaModel: 'qwen3.5:4b',
  ollamaContextLength: 4096,
  ollamaMaxOutputTokens: 1200,
  ollamaTimeoutMs: 5000,
  ollamaKeepAlive: '5m',
  ollamaMaxRetries: 0,
  ollamaConcurrency: 1,
  hasOllamaApiKey: false,
});

/**
 * Crea un almacenamiento aislado en un directorio temporal del sistema (nunca toca data/ real).
 */
async function createIsolatedStore(options = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zyrev-8b-'));
  const store = new JsonStore({ dataDir: dir, ...options });
  await store.initialize();
  await store.upsertGuildConfig(GUILD_ID, {
    moderationChannelId: MOD_CHANNEL_ID,
    reactionChannelId: REACTION_CHANNEL_ID,
    adminRoleIds: [],
  });
  return { dir, store };
}

/**
 * Crea un cliente Discord y un servidor simulados con control de fallos al eliminar rol/mensaje.
 */
function createMockDiscord({ failRoleDelete = false, failMessageDelete = false } = {}) {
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
  const deletedRoles = [];
  const deletedMessages = [];
  const assignedRoles = [];
  const usersMap = new Map();

  const flags = { failRoleDelete, failMessageDelete };

  const getUser = (id) => {
    if (!usersMap.has(id)) {
      const sentDms = [];
      usersMap.set(id, {
        id,
        tag: `user-${id}`,
        bot: false,
        sentDms,
        async send(payload) {
          sentDms.push(payload);
          return { id: nextId('7777777777777777') };
        },
      });
    }
    return usersMap.get(id);
  };

  const membersMap = new Map([
    [
      ADMIN_ID,
      {
        id: ADMIN_ID,
        user: { id: ADMIN_ID, bot: false },
        permissions: adminPerms,
        roles: { cache: new Map(), add: async () => {}, remove: async () => {} },
      },
    ],
    [
      USER_ID,
      {
        id: USER_ID,
        user: { id: USER_ID, bot: false },
        permissions: userPerms,
        roles: {
          cache: new Map(),
          async add(role) {
            assignedRoles.push(role.id);
            this.cache.set(role.id, role);
          },
          async remove(role) {
            this.cache.delete(role.id);
          },
        },
      },
    ],
  ]);

  const makeChannel = (id) => ({
    id,
    type: ChannelType.GuildText,
    isTextBased: () => true,
    isDMBased: () => false,
    permissionsFor: () => fullPerms,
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
          if (flags.failMessageDelete) {
            throw new Error('Missing Permissions to delete message');
          }
          messagesMap.delete(this.id);
          deletedMessages.push(this.id);
        },
      };
      messagesMap.set(msgId, msg);
      return msg;
    },
  });

  const channelsMap = new Map([
    [MOD_CHANNEL_ID, makeChannel(MOD_CHANNEL_ID)],
    [REACTION_CHANNEL_ID, makeChannel(REACTION_CHANNEL_ID)],
  ]);

  const guild = {
    id: GUILD_ID,
    rolesMap,
    messagesMap,
    deletedRoles,
    deletedMessages,
    assignedRoles,
    flags,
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
          position: 5,
          editable: true,
          managed: false,
          async delete() {
            if (flags.failRoleDelete) {
              throw new Error('Role deletion blocked by Discord');
            }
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

  return { guild, client, getUser, flags };
}

/**
 * Crea un mock de fetch local de Ollama para flujos con OllamaClient real.
 */
function createOllamaFetchMock() {
  return async (url, options = {}) => {
    const body = JSON.parse(String(options.body || '{}'));
    const systemPrompt = body?.messages?.[0]?.content ?? '';
    const isNormalizer = systemPrompt.includes('neutral editorial copy-editor');

    const content = isNormalizer
      ? {
          descriptionFinal: VALID_DESC,
          normalization: 'unchanged',
          needsClarification: false,
          clarificationQuestion: null,
          warnings: [],
        }
      : {
          decision: 'Accepted',
          decisionReason: 'Valid original ideology.',
          realityStatus: 'unverified',
          realityExplanation: 'No external sources provided.',
          descriptionFinal: VALID_DESC,
          normalization: 'unchanged',
          duplicateAssessment: 'none',
          matches: [],
          editorialChecks: {
            structure: 'pass',
            originality: 'pass',
            consistency: 'pass',
            serverRules: 'pass',
          },
          sources: [],
          roleColorHex: '#2A9D8F',
          warnings: [],
        };

    return new Response(
      JSON.stringify({
        model: 'qwen3.5:4b',
        message: { role: 'assistant', content: JSON.stringify(content) },
        eval_count: 80,
        prompt_eval_count: 150,
        total_duration: 5_000_000,
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  };
}

/**
 * Espera a que un conjunto de jobs deje de estar en estado activo.
 */
async function waitForJobs(store, jobIds, timeoutMs = 3000) {
  const terminal = new Set(['completed', 'failed', 'cancelled']);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const jobs = await Promise.all(jobIds.map((id) => store.findJobById(id)));
    if (jobs.every((job) => job && terminal.has(job.status))) {
      return jobs;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error('Timed out waiting for jobs to finish.');
}

describe('Ollama strict max concurrency = 1 (PROMPT 8B)', () => {
  it('rejects OLLAMA_CONCURRENCY > 1, 0, or non-numeric in validateEnvironment', () => {
    for (const invalidValue of ['2', '4', '0', 'abc']) {
      const result = validateEnvironment({
        requireDiscord: false,
        env: { OLLAMA_CONCURRENCY: invalidValue },
      });
      assert.equal(result.valid, false);
      assert.ok(result.errors.some((e) => e.includes('OLLAMA_CONCURRENCY')));
      assert.equal(result.config.ollamaConcurrency, 1);
    }

    const validDefault = validateEnvironment({ requireDiscord: false, env: {} });
    assert.equal(validDefault.valid, true);
    assert.equal(validDefault.config.ollamaConcurrency, 1);

    const validOne = validateEnvironment({
      requireDiscord: false,
      env: { OLLAMA_CONCURRENCY: '1' },
    });
    assert.equal(validOne.valid, true);
    assert.equal(validOne.config.ollamaConcurrency, 1);
  });

  it('clamps invalid concurrency option and rejects injected queues with concurrency > 1', async () => {
    const warnings = [];
    const origWarn = logger.warn;
    logger.warn = (msg, meta) => warnings.push({ msg, meta });

    const { dir, store } = await createIsolatedStore();
    try {
      const clampedClient = new OllamaClient({
        baseUrl: BASE_CONFIG.ollamaLocalUrl,
        model: BASE_CONFIG.ollamaModel,
        concurrency: 4,
        fetchImpl: createOllamaFetchMock(),
      });
      assert.equal(clampedClient.queue.concurrency, 1);
      assert.ok(warnings.some((w) => w.msg.includes('Clamping invalid Ollama concurrency')));

      assert.throws(
        () =>
          new OllamaClient({
            baseUrl: BASE_CONFIG.ollamaLocalUrl,
            model: BASE_CONFIG.ollamaModel,
            queue: new TaskQueue({ concurrency: 2 }),
            fetchImpl: createOllamaFetchMock(),
          }),
        /must not exceed 1/i
      );

      // createBotContext tambien debe forzar 1 si config.ollamaConcurrency > 1 y rechazar colas > 1
      const ctxClamped = createBotContext({
        config: { ...BASE_CONFIG, ollamaConcurrency: 3 },
        store,
        commands: new Collection(),
      });
      assert.equal(ctxClamped.ollamaQueue.concurrency, 1);
      assert.equal(ctxClamped.ollamaClient.queue.concurrency, 1);

      assert.throws(
        () =>
          createBotContext({
            config: { ...BASE_CONFIG },
            store,
            commands: new Collection(),
            ollamaQueue: new TaskQueue({ concurrency: 2 }),
          }),
        /must not exceed 1/i
      );
    } finally {
      logger.warn = origWarn;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('jobs.json retention policy and active protection (PROMPT 8B)', () => {
  it('retains only the newest terminal jobs while always protecting active and recoverable jobs', async () => {
    const { dir, store } = await createIsolatedStore({ maxTerminalJobs: 3 });
    try {
      const queuedJob = await store.addJob({
        type: 'evaluate_ideology',
        status: 'queued',
        payload: { label: 'keep-queued' },
      });
      const processingJob = await store.addJob({
        type: 'admin_create_ideology',
        status: 'processing',
        payload: { label: 'keep-processing' },
      });
      const pendingDeleteJob = await store.addJob({
        type: 'delete_ideology',
        status: 'failed',
        payload: { label: 'keep-delete-cleanup', pendingCleanup: ['Discord role'] },
      });
      const recoverablePubJob = await store.addJob({
        type: 'evaluate_ideology',
        status: 'failed',
        payload: { label: 'keep-pub', recoverablePublication: true },
      });

      const terminalIds = [];
      for (let i = 1; i <= 6; i += 1) {
        const job = await store.addJob({
          type: 'evaluate_ideology',
          status: i % 3 === 0 ? 'cancelled' : i % 2 === 0 ? 'failed' : 'completed',
          payload: { index: i },
          createdAt: new Date(Date.UTC(2026, 0, i)).toISOString(),
        });
        terminalIds.push(job.id);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }

      const allJobs = await store.getAllJobs();
      const ids = new Set(allJobs.map((j) => j.id));

      // Activos y recuperables intactos
      assert.ok(ids.has(queuedJob.id));
      assert.ok(ids.has(processingJob.id));
      assert.ok(ids.has(pendingDeleteJob.id));
      assert.ok(ids.has(recoverablePubJob.id));

      // Solo los 3 terminados mas recientes deben permanecer
      assert.ok(!ids.has(terminalIds[0]));
      assert.ok(!ids.has(terminalIds[1]));
      assert.ok(!ids.has(terminalIds[2]));
      assert.ok(ids.has(terminalIds[3]));
      assert.ok(ids.has(terminalIds[4]));
      assert.ok(ids.has(terminalIds[5]));
      assert.equal(allJobs.length, 7);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('prunes older terminal jobs before hitting maxFileBytes without dropping active jobs', async () => {
    const { dir, store } = await createIsolatedStore({
      maxTerminalJobs: 50,
      maxFileBytes: 4500,
    });
    try {
      const active = await store.addJob({
        type: 'evaluate_ideology',
        status: 'queued',
        payload: { note: 'active-protected' },
      });

      const pad = 'x'.repeat(600);
      for (let i = 0; i < 8; i += 1) {
        await store.addJob({
          type: 'evaluate_ideology',
          status: 'completed',
          payload: { index: i, pad },
        });
        await new Promise((resolve) => setTimeout(resolve, 5));
      }

      const stat = await fs.stat(store.getFilePath('jobs'));
      assert.ok(stat.size <= 4500, `Expected jobs.json (${stat.size} bytes) <= 4500 bytes`);
      assert.ok(await store.findJobById(active.id));
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('attempts increment, maxAttempts enforcement, and admin recovery (PROMPT 8B)', () => {
  it('increments attempts, stops infinite recovery loops at maxAttempts, and logs errors without losing payload', async () => {
    const { dir, store } = await createIsolatedStore();
    const { client } = createMockDiscord();
    const loggedErrors = [];
    const origError = logger.error;
    logger.error = (msg, meta) => loggedErrors.push({ msg, meta });

    const ollamaClient = new OllamaClient({
      baseUrl: BASE_CONFIG.ollamaLocalUrl,
      model: BASE_CONFIG.ollamaModel,
      queue: new TaskQueue({ concurrency: 1 }),
      fetchImpl: createOllamaFetchMock(),
    });
    const context = createBotContext({
      config: { ...BASE_CONFIG },
      store,
      commands: new Collection(),
      ollamaClient,
      webResearchClient: {
        researchIdeology: async () => ({
          status: 'skipped_no_api_key',
          queriesExecuted: [],
          sources: [],
          warnings: [],
        }),
      },
    });
    context.client = client;

    try {
      // 1. Evaluacion ya en limite maxAttempts: no debe re-encolarse
      const exhaustedEval = await store.addJob({
        type: 'evaluate_ideology',
        status: 'processing',
        attempts: 3,
        maxAttempts: 3,
        payload: {
          userId: USER_ID,
          guildId: GUILD_ID,
          ideologyName: 'Exhausted Eval',
          rawDescription: VALID_DESC,
        },
      });
      const evalScheduled = await recoverQueuedEvaluationJobs(context);
      assert.equal(evalScheduled, 0);
      const exhaustedEvalAfter = await store.findJobById(exhaustedEval.id);
      assert.equal(exhaustedEvalAfter.status, 'failed');
      assert.match(exhaustedEvalAfter.lastError, /Maximum evaluation attempts reached/);
      assert.equal(exhaustedEvalAfter.payload.rawDescription, VALID_DESC);

      // 2. Evaluacion recuperada con attempts=1/3 incrementa a 2 y preserva rawDescription
      const retryEval = await store.addJob({
        type: 'evaluate_ideology',
        status: 'queued',
        attempts: 1,
        maxAttempts: 3,
        payload: {
          userId: USER_ID,
          guildId: GUILD_ID,
          ideologyName: 'Retried Eval',
          rawDescription: VALID_DESC,
        },
      });
      const evalRetriedCount = await recoverQueuedEvaluationJobs(context);
      assert.equal(evalRetriedCount, 1);
      const [retriedAfter] = await waitForJobs(store, [retryEval.id]);
      assert.equal(retriedAfter.status, 'completed');
      assert.equal(retriedAfter.attempts, 2);
      assert.equal(retriedAfter.payload.rawDescription, VALID_DESC);

      // 3. Admin create agotado: no se re-encola y se registra error
      const exhaustedAdmin = await store.addJob({
        type: 'admin_create_ideology',
        status: 'queued',
        attempts: 2,
        maxAttempts: 2,
        payload: {
          userId: ADMIN_ID,
          guildId: GUILD_ID,
          ideologyName: 'Exhausted Admin',
          rawDescription: VALID_DESC,
        },
      });
      const adminSkipped = await recoverAdminQueuedJobs(context);
      assert.equal(adminSkipped, 0);
      const exhaustedAdminAfter = await store.findJobById(exhaustedAdmin.id);
      assert.equal(exhaustedAdminAfter.status, 'failed');
      assert.match(exhaustedAdminAfter.lastError, /Maximum admin job attempts reached/);
      assert.equal(exhaustedAdminAfter.payload.rawDescription, VALID_DESC);

      // 4. Error de programacion en recoverAdminQueuedJobs (sin errores silenciosos)
      const queueErrorJob = await store.addJob({
        type: 'admin_create_ideology',
        status: 'queued',
        attempts: 0,
        maxAttempts: 2,
        payload: {
          userId: ADMIN_ID,
          guildId: GUILD_ID,
          ideologyName: 'Queue Failure Admin',
          rawDescription: VALID_DESC,
        },
      });
      const origEnqueue = context.aiQueue.enqueue.bind(context.aiQueue);
      context.aiQueue.enqueue = () => {
        throw new Error('SYNC_ENQUEUE_BOOM');
      };
      try {
        await recoverAdminQueuedJobs(context);
      } finally {
        context.aiQueue.enqueue = origEnqueue;
      }
      const queueFailed = await store.findJobById(queueErrorJob.id);
      assert.equal(queueFailed.status, 'failed');
      assert.match(queueFailed.lastError, /SYNC_ENQUEUE_BOOM/);
      assert.equal(queueFailed.payload.rawDescription, VALID_DESC);
      assert.ok(loggedErrors.some((e) => e.meta?.jobId === queueErrorJob.id));

      // 5. processAdminEditSubmission incrementa attempts desde valor previo
      const target = await store.addIdeology({
        name: 'Attempt Edit Target',
        description: VALID_DESC,
        existenceStatus: 'unverified',
        statusExplanation: 'Initial.',
        sources: [],
        roleColor: '#3B82F6',
        roleId: null,
        reactionMessageId: null,
        reactionChannelId: null,
        createdBy: ADMIN_ID,
        createdByAdmin: true,
      });
      const editJob = await store.addJob({
        type: 'edit_ideology',
        status: 'queued',
        attempts: 1,
        maxAttempts: 3,
        payload: {
          userId: ADMIN_ID,
          guildId: GUILD_ID,
          ideologyId: target.id,
          ideologyName: target.name,
          rawDescription: UPDATED_DESC,
        },
      });
      const editRes = await processAdminEditSubmission({
        jobId: editJob.id,
        user: null,
        userId: ADMIN_ID,
        guildId: GUILD_ID,
        ideologyId: target.id,
        rawDescription: UPDATED_DESC,
        context,
      });
      assert.equal(editRes.outcome, 'edited');
      const editAfter = await store.findJobById(editJob.id);
      assert.equal(editAfter.attempts, 2);
      assert.equal(editAfter.payload.rawDescription, UPDATED_DESC);

      // 6. recoverIncompleteModerationJobs registra errores sin detener los demas jobs
      const badModJob = await store.addJob({
        type: 'moderation_approve',
        status: 'processing',
        attempts: 0,
        maxAttempts: 2,
        payload: { pendingSnapshot: { ideology: { name: '' }, authorId: USER_ID } },
      });
      const goodModJob = await store.addJob({
        type: 'moderation_approve',
        status: 'processing',
        attempts: 0,
        maxAttempts: 2,
        payload: {
          pendingSnapshot: {
            ideology: {
              name: 'Recovered Mod Ideology',
              description: VALID_DESC,
              existenceStatus: 'unverified',
              statusExplanation: 'Recovered.',
              roleColor: '#10B981',
            },
            sources: [],
            authorId: USER_ID,
          },
        },
      });
      const modRecovered = await recoverIncompleteModerationJobs(context);
      assert.equal(modRecovered, 1);
      assert.ok(await store.findIdeologyByName('Recovered Mod Ideology'));
      const badModAfter = await store.findJobById(badModJob.id);
      assert.equal(badModAfter.status, 'failed');
      assert.equal(badModAfter.attempts, 1);
      const goodModAfter = await store.findJobById(goodModJob.id);
      assert.equal(goodModAfter.attempts, 1);
      assert.ok(loggedErrors.some((e) => e.meta?.jobId === badModJob.id));

      // 7. reaction-handler respeta maxAttempts en confirmaciones
      registerConfirmationHandlers('noop_test', { onConfirm: async () => {} });
      const channel = await client.guilds.cache.get(GUILD_ID).channels.fetch(REACTION_CHANNEL_ID);
      const confirmMsg = await channel.send({ content: 'confirm' });
      const confirmation = await createReactionConfirmation({
        guildId: GUILD_ID,
        channelId: REACTION_CHANNEL_ID,
        messageId: confirmMsg.id,
        actorId: ADMIN_ID,
        actionType: 'noop_test',
        targetId: target.id,
        timeoutMs: 60_000,
        context,
      });
      await store.updateJob(confirmation.jobId, { attempts: 1, maxAttempts: 1 });
      await handleReactionAdd(
        { emoji: { name: '✅' }, message: confirmMsg },
        { id: ADMIN_ID, bot: false },
        context
      );
      const confAfter = await store.findJobById(confirmation.jobId);
      assert.equal(confAfter.status, 'failed');
      assert.match(confAfter.lastError, /Maximum confirmation attempts reached/);
    } finally {
      logger.error = origError;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('deletion integrity and pending_deletion recovery (PROMPT 8B)', () => {
  it('keeps ideology reserved in ideologies.json on Discord failure, blocks duplicates/edits/roles, and completes on recovery', async () => {
    registerDeletionConfirmationHandlers();
    const { dir, store } = await createIsolatedStore();
    const { guild, client, flags } = createMockDiscord({
      failRoleDelete: true,
      failMessageDelete: true,
    });
    const context = { store, client };

    try {
      const reactionChannel = await guild.channels.fetch(REACTION_CHANNEL_ID);
      const role = await guild.roles.create({ name: 'Protected Ideology', color: '#E11D48' });
      const roleMsg = await reactionChannel.send({ content: 'Reaction embed' });

      const entry = await store.addIdeology({
        name: 'Protected Ideology',
        description: VALID_DESC,
        existenceStatus: 'documented',
        statusExplanation: 'Verified.',
        sources: [],
        roleColor: '#E11D48',
        roleId: role.id,
        reactionMessageId: roleMsg.id,
        reactionChannelId: REACTION_CHANNEL_ID,
        createdBy: ADMIN_ID,
        createdByAdmin: true,
      });

      const init = await initiateDeleteFlow({
        guild,
        channel: reactionChannel,
        actorId: ADMIN_ID,
        query: entry.name,
        context,
      });
      assert.equal(init.ok, true);

      const confirmMsg = guild.messagesMap.get(init.confirmationMessageId);
      await handleReactionAdd(
        { emoji: { name: '✅' }, message: confirmMsg },
        { id: ADMIN_ID, bot: false },
        context
      );

      // No se debe haber eliminado el registro principal de ideologies.json
      const reserved = await store.findIdeologyById(entry.id);
      assert.ok(reserved);
      assert.equal(reserved.deletionStatus, 'pending_deletion');
      assert.equal(reserved.pendingDeleteJobId, init.deleteJobId);
      assert.equal(reserved.roleId, role.id);
      assert.equal(reserved.reactionMessageId, roleMsg.id);
      assert.equal(reserved.reactionChannelId, REACTION_CHANNEL_ID);

      // El nombre sigue reservado y /list lo oculta
      const dupCheck = await checkDuplicateName(store, 'Protected Ideology', GUILD_ID);
      assert.equal(dupCheck.conflict, true);
      const listed = await getSortedIdeologies(store);
      assert.equal(listed.length, 0);

      // No se asigna rol por reaccion mientras este pending_deletion
      await handleIdeologyReactionAdd(
        { emoji: { name: '✅' }, message: { id: roleMsg.id, guild } },
        { id: USER_ID, bot: false },
        context
      );
      assert.equal(guild.assignedRoles.length, 0);

      // No permite duplicar /delete ni ejecutar /edit
      const dupDelete = await initiateDeleteFlow({
        guild,
        channel: reactionChannel,
        actorId: ADMIN_ID,
        query: entry.name,
        context,
      });
      assert.equal(dupDelete.ok, false);
      assert.equal(dupDelete.existingDeleteJobId, init.deleteJobId);

      const blockedEdit = await initiateEditFlow({
        guild,
        channel: reactionChannel,
        actorId: ADMIN_ID,
        query: entry.name,
        context,
      });
      assert.equal(blockedEdit.ok, false);
      assert.match(blockedEdit.message, /deletion cleanup is pending/i);

      // Simula que Discord ya se recupero y ejecuta recoverIncompleteDeletions tras reinicio
      flags.failRoleDelete = false;
      flags.failMessageDelete = false;

      const recovered = await recoverIncompleteDeletions(context);
      assert.equal(recovered, 1);

      assert.equal(await store.findIdeologyById(entry.id), null);
      assert.ok(guild.deletedRoles.includes(role.id));
      assert.ok(guild.deletedMessages.includes(roleMsg.id));

      const completedJob = await store.findJobById(init.deleteJobId);
      assert.equal(completedJob.status, 'completed');
      assert.equal(completedJob.attempts, 2);
      assert.deepEqual(completedJob.payload.pendingCleanup, []);

      // Verifica que una eliminacion que ya alcanzo maxAttempts no se reintente en bucle
      const stuckRole = await guild.roles.create({ name: 'Stuck Ideology', color: '#8B5CF6' });
      const stuckEntry = await store.addIdeology({
        name: 'Stuck Ideology',
        description: VALID_DESC,
        existenceStatus: 'unverified',
        statusExplanation: 'Initial.',
        sources: [],
        roleColor: '#8B5CF6',
        roleId: stuckRole.id,
        reactionMessageId: null,
        reactionChannelId: null,
        createdBy: ADMIN_ID,
        createdByAdmin: true,
        deletionStatus: 'pending_deletion',
      });
      const stuckJob = await store.addJob({
        type: 'delete_ideology',
        status: 'failed',
        attempts: 3,
        maxAttempts: 3,
        payload: {
          guildId: GUILD_ID,
          actorId: ADMIN_ID,
          snapshot: {
            id: stuckEntry.id,
            name: stuckEntry.name,
            roleId: stuckRole.id,
            reactionMessageId: null,
            reactionChannelId: null,
            roleColor: '#8B5CF6',
          },
          steps: {
            reactionMessage: 'missing',
            role: 'failed',
            database: 'pending',
            references: 'pending',
          },
          pendingCleanup: ['Discord role', 'database entry (ideologies.json)'],
        },
      });
      await store.updateIdeology(stuckEntry.id, { pendingDeleteJobId: stuckJob.id });

      const skippedStuck = await recoverIncompleteDeletions(context);
      assert.equal(skippedStuck, 0);
      assert.ok(await store.findIdeologyById(stuckEntry.id));
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('audit log ordering before completed status (PROMPT 8B)', () => {
  it('writes audit log strictly before marking jobs completed in admin create, edit, delete, and moderation', async () => {
    const { dir, store } = await createIsolatedStore();
    const { guild, client, getUser } = createMockDiscord();

    const ollamaClient = new OllamaClient({
      baseUrl: BASE_CONFIG.ollamaLocalUrl,
      model: BASE_CONFIG.ollamaModel,
      queue: new TaskQueue({ concurrency: 1 }),
      fetchImpl: createOllamaFetchMock(),
    });
    const context = createBotContext({
      config: { ...BASE_CONFIG },
      store,
      commands: new Collection(),
      ollamaClient,
      webResearchClient: {
        researchIdeology: async () => ({
          status: 'skipped_no_api_key',
          queriesExecuted: [],
          sources: [],
          warnings: [],
        }),
      },
    });
    context.client = client;

    const events = [];
    const origAddAuditLog = store.addAuditLog.bind(store);
    const origUpdateJob = store.updateJob.bind(store);

    store.addAuditLog = async (entry) => {
      events.push(`audit:${entry.action}`);
      return origAddAuditLog(entry);
    };
    store.updateJob = async (id, patch) => {
      if (patch?.status === 'completed') {
        events.push('job:completed');
      }
      return origUpdateJob(id, patch);
    };

    try {
      // 1. Admin create
      events.length = 0;
      const createSub = await submitAdminCreateProposal({
        user: getUser(ADMIN_ID),
        userId: ADMIN_ID,
        guildId: GUILD_ID,
        ideologyName: 'Audit Order Alpha',
        rawDescription: VALID_DESC,
        context,
      });
      await createSub.promise;
      assert.ok(events.indexOf('audit:IDEOLOGY_CREATE_ADMIN_COMPLETED') !== -1);
      assert.ok(events.indexOf('job:completed') !== -1);
      assert.ok(events.indexOf('audit:IDEOLOGY_CREATE_ADMIN_COMPLETED') < events.indexOf('job:completed'));

      const alpha = await store.findIdeologyByName('Audit Order Alpha');

      // 2. Admin edit
      events.length = 0;
      const editSub = await submitAdminEditProposal({
        user: getUser(ADMIN_ID),
        userId: ADMIN_ID,
        guildId: GUILD_ID,
        ideologyId: alpha.id,
        ideologyName: alpha.name,
        rawDescription: UPDATED_DESC,
        context,
      });
      await editSub.promise;
      assert.ok(events.indexOf('audit:IDEOLOGY_EDIT_COMPLETED') < events.indexOf('job:completed'));

      // 3. Delete
      events.length = 0;
      const deleteJob = await store.addJob({
        type: 'delete_ideology',
        status: 'queued',
        payload: {
          guildId: GUILD_ID,
          actorId: ADMIN_ID,
          snapshot: {
            id: alpha.id,
            name: alpha.name,
            roleId: alpha.roleId,
            reactionMessageId: alpha.reactionMessageId,
            reactionChannelId: alpha.reactionChannelId,
            roleColor: alpha.roleColor,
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
      const delRes = await executeDeleteJob({ jobId: deleteJob.id, guild, context });
      assert.equal(delRes.ok, true);
      assert.ok(events.indexOf('audit:IDEOLOGY_DELETE_COMPLETED') < events.indexOf('job:completed'));

      // 4. Moderation approve & reject
      const approvePending = await store.addPending({
        guildId: GUILD_ID,
        ideology: {
          name: 'Audit Order Beta',
          description: VALID_DESC,
          existenceStatus: 'unverified',
          statusExplanation: 'Pending.',
          roleColor: '#F59E0B',
        },
        authorId: USER_ID,
        analysisResult: { decision: 'Pending', matches: [] },
        reviewReasons: ['Needs review'],
        sources: [],
        status: 'pending',
      });
      events.length = 0;
      const approveRes = await processModerationDecision({
        action: 'approve',
        pendingId: approvePending.id,
        guild,
        actorId: ADMIN_ID,
        context,
      });
      assert.equal(approveRes.ok, true);
      assert.ok(events.indexOf('audit:PROPOSAL_APPROVED') < events.indexOf('job:completed'));

      const rejectPending = await store.addPending({
        guildId: GUILD_ID,
        ideology: {
          name: 'Audit Order Gamma',
          description: VALID_DESC,
          existenceStatus: 'unverified',
          statusExplanation: 'Pending.',
          roleColor: '#06B6D4',
        },
        authorId: USER_ID,
        analysisResult: { decision: 'Pending', matches: [] },
        reviewReasons: ['Needs review'],
        sources: [],
        status: 'pending',
      });
      events.length = 0;
      const rejectRes = await processModerationDecision({
        action: 'reject',
        pendingId: rejectPending.id,
        guild,
        actorId: ADMIN_ID,
        context,
      });
      assert.equal(rejectRes.ok, true);
      assert.ok(events.indexOf('audit:PROPOSAL_REJECTED') < events.indexOf('job:completed'));

      // 5. Si addAuditLog falla en processAdminCreateJob, el job NO queda en estado completed
      store.addAuditLog = async () => {
        throw new Error('AUDIT_WRITE_FAILED');
      };
      const failingSub = await submitAdminCreateProposal({
        user: getUser(ADMIN_ID),
        userId: ADMIN_ID,
        guildId: GUILD_ID,
        ideologyName: 'Audit Failure Case',
        rawDescription: VALID_DESC,
        context,
      });
      await failingSub.promise;
      const failingJob = await store.findJobById(failingSub.jobId);
      assert.equal(failingJob.status, 'failed');
      assert.match(failingJob.lastError, /AUDIT_WRITE_FAILED/);
    } finally {
      store.addAuditLog = origAddAuditLog;
      store.updateJob = origUpdateJob;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

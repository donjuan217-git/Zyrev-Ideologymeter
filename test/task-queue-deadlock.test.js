import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ChannelType, Collection, PermissionFlagsBits, PermissionsBitField } from 'discord.js';
import { TaskQueue } from '../src/handlers/interaction-handler.js';
import { createBotContext } from '../src/index.js';
import { OllamaClient } from '../src/services/ai/ollama-client.js';
import { submitAdminEditProposal } from '../src/services/editing-service.js';
import {
  recoverAdminQueuedJobs,
  recoverQueuedEvaluationJobs,
  submitAdminCreateProposal,
  submitIdeologyProposal,
} from '../src/services/submission-service.js';
import { JsonStore } from '../src/storage/json-store.js';
import { logger } from '../src/utils/logger.js';

const GUILD_ID = '222222222222222222';
const ADMIN_ID = '111111111111111111';
const USER_ID = '122222222222222222';
const MOD_CHANNEL_ID = '333333333333333333';
const REACTION_CHANNEL_ID = '444444444444444444';

const VALID_DESCRIPTION =
  'A civic political ideology centered on decentralized municipal assemblies, transparent public budgeting, cooperative worker enterprises, ecological restoration, and constitutional guarantees protecting individual freedoms and minority participation across federated communities.';

const UPDATED_DESCRIPTION =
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
 * Envuelve una promesa con timeout de seguridad para detectar cualquier interbloqueo.
 * @template T
 * @param {Promise<T>} promise
 * @param {number} [timeoutMs]
 * @param {string} [label]
 * @returns {Promise<T>}
 */
async function withDeadlockTimeout(promise, timeoutMs = 3000, label = 'operation') {
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`DEADLOCK_TIMEOUT: ${label} did not finish within ${timeoutMs}ms.`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

/**
 * Espera hasta que los trabajos persistidos alcancen un estado terminal (con timeout).
 * @param {JsonStore} store
 * @param {string[]} jobIds
 * @param {number} [timeoutMs]
 */
async function waitForJobsToSettle(store, jobIds, timeoutMs = 3000) {
  const terminal = new Set(['completed', 'failed', 'cancelled']);
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const jobs = await Promise.all(jobIds.map((id) => store.findJobById(id)));
    if (jobs.every((job) => job && terminal.has(job.status))) {
      return jobs;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }

  const snapshot = await Promise.all(jobIds.map((id) => store.findJobById(id)));
  throw new Error(
    `DEADLOCK_TIMEOUT: Jobs did not settle in ${timeoutMs}ms: ${JSON.stringify(
      snapshot.map((job) => ({ id: job?.id, status: job?.status, type: job?.type }))
    )}`
  );
}

/**
 * Espera a que las colas queden inactivas antes de limpiar el directorio temporal.
 * @param {object} context
 */
async function waitForQueuesIdle(context, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (
      context.aiQueue.activeCount === 0 &&
      context.aiQueue.size === 0 &&
      context.ollamaQueue.activeCount === 0 &&
      context.ollamaQueue.size === 0
    ) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('DEADLOCK_TIMEOUT: Queues did not drain cleanly before teardown.');
}

/**
 * Crea un fetch simulado para la API local de Ollama que mide concurrencia real en POST /chat.
 * No reemplaza OllamaClient.chat(): ejecuta el flujo real HTTP -> parseo -> validacion Zod.
 */
function createOllamaFetchSpy({ delayMs = 20, roleColorHex = '#2B7A78' } = {}) {
  const state = {
    activeChats: 0,
    maxConcurrentChats: 0,
    totalChats: 0,
    normalizationCalls: 0,
    evaluationCalls: 0,
    sawAuthHeader: false,
    urls: [],
  };

  const fetchImpl = async (url, options = {}) => {
    const urlStr = String(url);
    state.urls.push(urlStr);

    const headers = options.headers ?? {};
    if (headers.Authorization || headers.authorization) {
      state.sawAuthHeader = true;
    }

    if (!urlStr.endsWith('/chat')) {
      return new Response(JSON.stringify({ error: 'Unexpected endpoint in test fetch spy.' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    state.totalChats += 1;
    state.activeChats += 1;
    if (state.activeChats > state.maxConcurrentChats) {
      state.maxConcurrentChats = state.activeChats;
    }

    try {
      const requestBody = JSON.parse(String(options.body || '{}'));
      const systemPrompt = requestBody?.messages?.[0]?.content ?? '';
      const userPrompt = requestBody?.messages?.[1]?.content ?? '';

      // Breve espera asincrona para exponer cualquier ejecucion concurrente accidental
      await new Promise((resolve) => setTimeout(resolve, delayMs));

      const isNormalizer = systemPrompt.includes('neutral editorial copy-editor');
      let responseContent;

      if (isNormalizer) {
        state.normalizationCalls += 1;
        const normalizedText = userPrompt.includes('updated civic ideology')
          ? UPDATED_DESCRIPTION
          : VALID_DESCRIPTION;
        responseContent = {
          descriptionFinal: normalizedText,
          normalization: 'unchanged',
          needsClarification: false,
          clarificationQuestion: null,
          warnings: [],
        };
      } else {
        state.evaluationCalls += 1;
        const finalText = userPrompt.includes('updated civic ideology')
          ? UPDATED_DESCRIPTION
          : VALID_DESCRIPTION;
        responseContent = {
          decision: 'Accepted',
          decisionReason: 'Coherent original civic ideology with no demonstrable duplicate.',
          realityStatus: 'unverified',
          realityExplanation: 'No external web sources were provided for verification.',
          descriptionFinal: finalText,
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
          roleColorHex,
          warnings: [],
        };
      }

      return new Response(
        JSON.stringify({
          model: 'qwen3.5:4b',
          message: {
            role: 'assistant',
            content: JSON.stringify(responseContent),
          },
          eval_count: 120,
          prompt_eval_count: 200,
          total_duration: delayMs * 1_000_000,
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }
      );
    } finally {
      state.activeChats -= 1;
    }
  };

  return { fetchImpl, state };
}

/**
 * Crea un entorno completo de almacenamiento + cliente Discord simulado + createBotContext real.
 */
async function setupIntegrationHarness({ fetchImpl, injectOllamaClient = false } = {}) {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zyrev-deadlock-'));
  const store = new JsonStore({ dataDir: tempDir });
  await store.initialize();
  await store.upsertGuildConfig(GUILD_ID, {
    moderationChannelId: MOD_CHANNEL_ID,
    reactionChannelId: REACTION_CHANNEL_ID,
    adminRoleIds: [],
  });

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
  const usersMap = new Map();

  const getOrCreateUser = (id) => {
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
        roles: { cache: new Map(), add: async () => {}, remove: async () => {} },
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

  const createdRoles = [];
  const guild = {
    id: GUILD_ID,
    rolesMap,
    messagesMap,
    createdRoles,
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

  const client = {
    guilds: {
      cache: new Map([[GUILD_ID, guild]]),
      async fetch(id) {
        return id === GUILD_ID ? guild : null;
      },
    },
    users: {
      async fetch(id) {
        return getOrCreateUser(id);
      },
    },
  };

  const originalFetch = globalThis.fetch;
  if (!injectOllamaClient && fetchImpl) {
    // Permite probar el cableado interno por defecto de createBotContext sin mockear OllamaClient.chat()
    globalThis.fetch = fetchImpl;
  }

  let context;
  try {
    const customOllamaClient = injectOllamaClient
      ? new OllamaClient({
          baseUrl: BASE_CONFIG.ollamaLocalUrl,
          model: BASE_CONFIG.ollamaModel,
          contextLength: BASE_CONFIG.ollamaContextLength,
          maxOutputTokens: BASE_CONFIG.ollamaMaxOutputTokens,
          timeoutMs: BASE_CONFIG.ollamaTimeoutMs,
          keepAlive: BASE_CONFIG.ollamaKeepAlive,
          maxRetries: 0,
          retryDelayMs: 0,
          queue: new TaskQueue({ concurrency: 1, maxQueueSize: 50 }),
          fetchImpl,
        })
      : null;

    context = createBotContext({
      config: { ...BASE_CONFIG },
      store,
      commands: new Collection(),
      ollamaClient: customOllamaClient,
      webResearchClient: {
        async researchIdeology() {
          return {
            status: 'skipped_no_api_key',
            queriesExecuted: [],
            sources: [],
            warnings: [],
          };
        },
      },
    });
    context.client = client;
  } catch (error) {
    globalThis.fetch = originalFetch;
    await fs.rm(tempDir, { recursive: true, force: true });
    throw error;
  }

  const cleanup = async () => {
    try {
      await waitForQueuesIdle(context);
    } finally {
      globalThis.fetch = originalFetch;
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  };

  return {
    tempDir,
    store,
    guild,
    context,
    getOrCreateUser,
    cleanup,
  };
}

describe('TaskQueue deadlock prevention integration (PROMPT 8A)', () => {
  it('wires separate TaskQueue instances by default and rejects shared-queue injection', async () => {
    const spy = createOllamaFetchSpy();
    const harness = await setupIntegrationHarness({ fetchImpl: spy.fetchImpl });

    try {
      assert.ok(harness.context.ollamaClient instanceof OllamaClient);
      assert.ok(harness.context.aiQueue instanceof TaskQueue);
      assert.ok(harness.context.ollamaQueue instanceof TaskQueue);
      assert.notEqual(harness.context.aiQueue, harness.context.ollamaQueue);
      assert.equal(harness.context.ollamaClient.queue, harness.context.ollamaQueue);
      assert.equal(harness.context.aiQueue.concurrency, 1);
      assert.equal(harness.context.ollamaQueue.concurrency, 1);

      const sharedQueue = new TaskQueue({ concurrency: 1 });
      const badClient = new OllamaClient({
        baseUrl: BASE_CONFIG.ollamaLocalUrl,
        model: BASE_CONFIG.ollamaModel,
        queue: sharedQueue,
        fetchImpl: spy.fetchImpl,
      });

      assert.throws(
        () =>
          createBotContext({
            config: { ...BASE_CONFIG },
            store: harness.store,
            commands: new Collection(),
            aiQueue: sharedQueue,
            ollamaClient: badClient,
          }),
        /separate TaskQueue instance/i
      );
    } finally {
      await harness.cleanup();
    }
  });

  it('completes /create flow without deadlock using real createBotContext and OllamaClient', async () => {
    const spy = createOllamaFetchSpy({ delayMs: 20 });
    const harness = await setupIntegrationHarness({ fetchImpl: spy.fetchImpl });

    try {
      const user = harness.getOrCreateUser(USER_ID);
      const { jobId, promise } = await submitIdeologyProposal({
        user,
        userId: USER_ID,
        guildId: GUILD_ID,
        ideologyName: 'Civic Municipalism',
        rawDescription: VALID_DESCRIPTION,
        context: harness.context,
      });

      const result = await withDeadlockTimeout(promise, 3000, '/create');
      assert.equal(result.outcome, 'accepted');

      const job = await harness.store.findJobById(jobId);
      assert.equal(job.status, 'completed');

      const saved = await harness.store.findIdeologyByName('Civic Municipalism');
      assert.ok(saved);
      assert.ok(saved.roleId);
      assert.ok(saved.reactionMessageId);
      assert.equal(saved.createdByAdmin, false);

      assert.equal(spy.state.normalizationCalls, 1);
      assert.equal(spy.state.evaluationCalls, 1);
      assert.equal(spy.state.maxConcurrentChats, 1);
      assert.equal(spy.state.sawAuthHeader, false);
    } finally {
      await harness.cleanup();
    }
  });

  it('completes /create-admin flow without deadlock and records createdByAdmin', async () => {
    const spy = createOllamaFetchSpy({ delayMs: 20, roleColorHex: '#336699' });
    const harness = await setupIntegrationHarness({ fetchImpl: spy.fetchImpl });

    try {
      const admin = harness.getOrCreateUser(ADMIN_ID);
      const { jobId, promise } = await submitAdminCreateProposal({
        user: admin,
        userId: ADMIN_ID,
        guildId: GUILD_ID,
        ideologyName: 'Federated Civic Order',
        rawDescription: VALID_DESCRIPTION,
        context: harness.context,
      });

      const result = await withDeadlockTimeout(promise, 3000, '/create-admin');
      assert.equal(result.outcome, 'admin_created');
      assert.equal(result.publicationErrors.length, 0);

      const job = await harness.store.findJobById(jobId);
      assert.equal(job.status, 'completed');

      const saved = await harness.store.findIdeologyByName('Federated Civic Order');
      assert.ok(saved);
      assert.equal(saved.createdByAdmin, true);
      assert.ok(saved.roleId);
      assert.ok(saved.reactionMessageId);

      assert.equal(spy.state.normalizationCalls, 1);
      assert.equal(spy.state.evaluationCalls, 1);
      assert.equal(spy.state.maxConcurrentChats, 1);
    } finally {
      await harness.cleanup();
    }
  });

  it('completes /edit flow without deadlock while preserving roleId and roleColor', async () => {
    const spy = createOllamaFetchSpy({ delayMs: 20, roleColorHex: '#AA2244' });
    const harness = await setupIntegrationHarness({ fetchImpl: spy.fetchImpl });

    try {
      const reactionChannel = await harness.guild.channels.fetch(REACTION_CHANNEL_ID);
      const existingMessage = await reactionChannel.send({ content: 'Initial embed' });
      const existingRole = await harness.guild.roles.create({
        name: 'Civic Federalism',
        color: '#1E6091',
      });

      const existing = await harness.store.addIdeology({
        name: 'Civic Federalism',
        description: VALID_DESCRIPTION,
        existenceStatus: 'unverified',
        statusExplanation: 'Initial status explanation.',
        sources: [],
        roleColor: '#1E6091',
        roleId: existingRole.id,
        reactionMessageId: existingMessage.id,
        reactionChannelId: REACTION_CHANNEL_ID,
        createdBy: ADMIN_ID,
        createdByAdmin: true,
      });

      const admin = harness.getOrCreateUser(ADMIN_ID);
      const { jobId, promise } = await submitAdminEditProposal({
        user: admin,
        userId: ADMIN_ID,
        guildId: GUILD_ID,
        ideologyId: existing.id,
        ideologyName: existing.name,
        rawDescription: UPDATED_DESCRIPTION,
        context: harness.context,
      });

      const result = await withDeadlockTimeout(promise, 3000, '/edit');
      assert.equal(result.outcome, 'edited');
      assert.equal(result.messageUpdateError, null);

      const job = await harness.store.findJobById(jobId);
      assert.equal(job.status, 'completed');

      const reloaded = await harness.store.findIdeologyById(existing.id);
      assert.equal(reloaded.description, UPDATED_DESCRIPTION);
      assert.equal(reloaded.roleId, existingRole.id);
      assert.equal(reloaded.roleColor, '#1E6091');
      assert.equal(existingMessage.edits.length, 1);

      assert.equal(spy.state.normalizationCalls, 1);
      assert.equal(spy.state.evaluationCalls, 1);
      assert.equal(spy.state.maxConcurrentChats, 1);
    } finally {
      await harness.cleanup();
    }
  });

  it('recovers persisted evaluation jobs without deadlock or duplicate scheduling', async () => {
    const spy = createOllamaFetchSpy({ delayMs: 25 });
    const harness = await setupIntegrationHarness({ fetchImpl: spy.fetchImpl });

    try {
      const persistedJob = await harness.store.addJob({
        type: 'evaluate_ideology',
        status: 'queued',
        payload: {
          userId: USER_ID,
          guildId: GUILD_ID,
          ideologyName: 'Recovered Civic Theory',
          rawDescription: VALID_DESCRIPTION,
        },
        maxAttempts: 3,
      });

      const firstCount = await recoverQueuedEvaluationJobs(harness.context);
      const duplicateCount = await recoverQueuedEvaluationJobs(harness.context);

      assert.equal(firstCount, 1);
      assert.equal(duplicateCount, 0);

      const [settled] = await waitForJobsToSettle(harness.store, [persistedJob.id], 3000);
      assert.equal(settled.status, 'completed');

      const saved = await harness.store.findIdeologyByName('Recovered Civic Theory');
      assert.ok(saved);
      assert.equal(spy.state.normalizationCalls, 1);
      assert.equal(spy.state.evaluationCalls, 1);
      assert.equal(spy.state.maxConcurrentChats, 1);
    } finally {
      await harness.cleanup();
    }
  });

  it('recovers admin_create_ideology and edit_ideology jobs, skips live in-flight edits, and logs unexpected errors', async () => {
    const spy = createOllamaFetchSpy({ delayMs: 25, roleColorHex: '#3A7D44' });
    const harness = await setupIntegrationHarness({ fetchImpl: spy.fetchImpl });

    const loggedErrors = [];
    const originalLoggerError = logger.error;
    logger.error = (message, meta) => {
      loggedErrors.push({ message, meta });
    };

    try {
      const reactionChannel = await harness.guild.channels.fetch(REACTION_CHANNEL_ID);
      const msgA = await reactionChannel.send({ content: 'Embed A' });
      const roleA = await harness.guild.roles.create({ name: 'Recovered Edit Target', color: '#2F4858' });
      const targetA = await harness.store.addIdeology({
        name: 'Recovered Edit Target',
        description: VALID_DESCRIPTION,
        existenceStatus: 'unverified',
        statusExplanation: 'Initial status.',
        sources: [],
        roleColor: '#2F4858',
        roleId: roleA.id,
        reactionMessageId: msgA.id,
        reactionChannelId: REACTION_CHANNEL_ID,
        createdBy: ADMIN_ID,
        createdByAdmin: true,
      });

      const createJob = await harness.store.addJob({
        type: 'admin_create_ideology',
        status: 'queued',
        payload: {
          userId: ADMIN_ID,
          guildId: GUILD_ID,
          ideologyName: 'Recovered Admin Ideology',
          rawDescription: VALID_DESCRIPTION,
        },
        maxAttempts: 2,
      });

      const editJob = await harness.store.addJob({
        type: 'edit_ideology',
        status: 'queued',
        payload: {
          userId: ADMIN_ID,
          guildId: GUILD_ID,
          ideologyId: targetA.id,
          ideologyName: targetA.name,
          rawDescription: UPDATED_DESCRIPTION,
        },
        maxAttempts: 2,
      });

      // Inicia un edit en vivo para comprobar que recoverAdminQueuedJobs no lo duplica
      const liveEdit = await submitAdminEditProposal({
        user: harness.getOrCreateUser(ADMIN_ID),
        userId: ADMIN_ID,
        guildId: GUILD_ID,
        ideologyId: targetA.id,
        ideologyName: targetA.name,
        rawDescription: UPDATED_DESCRIPTION,
        context: harness.context,
      });

      const recoveredCount = await recoverAdminQueuedJobs(harness.context);
      const secondRecoverCount = await recoverAdminQueuedJobs(harness.context);

      // Solo deben programarse los 2 jobs persistidos (no liveEdit.jobId)
      assert.equal(recoveredCount, 2);
      assert.equal(secondRecoverCount, 0);

      const settled = await waitForJobsToSettle(
        harness.store,
        [createJob.id, editJob.id, liveEdit.jobId],
        4000
      );
      assert.ok(settled.every((job) => job.status === 'completed'));
      await withDeadlockTimeout(liveEdit.promise, 1000, 'liveEdit promise');

      const createdSaved = await harness.store.findIdeologyByName('Recovered Admin Ideology');
      assert.ok(createdSaved);
      assert.equal(createdSaved.createdByAdmin, true);

      const editedSaved = await harness.store.findIdeologyById(targetA.id);
      assert.equal(editedSaved.description, UPDATED_DESCRIPTION);
      assert.equal(editedSaved.roleId, roleA.id);
      assert.equal(editedSaved.roleColor, '#2F4858');

      assert.equal(spy.state.maxConcurrentChats, 1);

      // Verifica que un error inesperado en recuperacion se registre y marque el job como failed
      const failingJob = await harness.store.addJob({
        type: 'admin_create_ideology',
        status: 'queued',
        payload: {
          userId: ADMIN_ID,
          guildId: GUILD_ID,
          ideologyName: 'Failing Recovery Test',
          rawDescription: VALID_DESCRIPTION,
        },
        maxAttempts: 2,
      });

      const originalAddIdeology = harness.store.addIdeology.bind(harness.store);
      harness.store.addIdeology = async () => {
        throw new Error('SIMULATED_STORE_FAILURE');
      };

      try {
        const failScheduled = await recoverAdminQueuedJobs(harness.context);
        assert.equal(failScheduled, 1);

        const [failedSettled] = await waitForJobsToSettle(harness.store, [failingJob.id], 3000);
        assert.equal(failedSettled.status, 'failed');
        assert.match(failedSettled.lastError || '', /SIMULATED_STORE_FAILURE/);
        assert.ok(
          loggedErrors.some((entry) => entry.meta?.jobId === failingJob.id),
          'Expected logger.error to record failing recovered job.'
        );
      } finally {
        harness.store.addIdeology = originalAddIdeology;
      }
    } finally {
      logger.error = originalLoggerError;
      await harness.cleanup();
    }
  });

  it('serializes concurrent /create, /create-admin, and direct Ollama chat calls to max concurrency 1', async () => {
    const spy = createOllamaFetchSpy({ delayMs: 25, roleColorHex: '#5B5F97' });
    const harness = await setupIntegrationHarness({ fetchImpl: spy.fetchImpl });

    try {
      const user = harness.getOrCreateUser(USER_ID);
      const admin = harness.getOrCreateUser(ADMIN_ID);

      const [createSub, adminSub] = await Promise.all([
        submitIdeologyProposal({
          user,
          userId: USER_ID,
          guildId: GUILD_ID,
          ideologyName: 'Concurrent Alpha',
          rawDescription: VALID_DESCRIPTION,
          context: harness.context,
        }),
        submitAdminCreateProposal({
          user: admin,
          userId: ADMIN_ID,
          guildId: GUILD_ID,
          ideologyName: 'Concurrent Beta',
          rawDescription: VALID_DESCRIPTION,
          context: harness.context,
        }),
      ]);

      const directChatPromise = harness.context.ollamaClient.chat({
        messages: [
          { role: 'system', content: 'You are a neutral editorial copy-editor.' },
          { role: 'user', content: VALID_DESCRIPTION },
        ],
        format: 'json',
        label: 'concurrent-direct-chat',
      });

      const [createRes, adminRes, directRes] = await withDeadlockTimeout(
        Promise.all([createSub.promise, adminSub.promise, directChatPromise]),
        5000,
        'concurrent flows'
      );

      assert.equal(createRes.outcome, 'accepted');
      assert.equal(adminRes.outcome, 'admin_created');
      assert.ok(directRes.content.includes('descriptionFinal'));
      assert.equal(spy.state.totalChats, 5);
      assert.equal(spy.state.maxConcurrentChats, 1);
      assert.equal(spy.state.sawAuthHeader, false);
    } finally {
      await harness.cleanup();
    }
  });
});

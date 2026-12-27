import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  DEFAULT_SHUTDOWN_DESTROY_TIMEOUT_MS,
  DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS,
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  createBotContext,
  createShutdownController,
} from '../src/index.js';
import { TaskQueue, loadCommands } from '../src/handlers/interaction-handler.js';
import { OllamaClient } from '../src/services/ai/ollama-client.js';
import { submitAdminEditProposal } from '../src/services/editing-service.js';
import {
  recoverAdminQueuedJobs,
  recoverQueuedEvaluationJobs,
  submitIdeologyProposal,
} from '../src/services/submission-service.js';
import { JsonStore } from '../src/storage/json-store.js';

const GUILD_ID = '111111111111111111';
const USER_ID = '222222222222222222';
const CHANNEL_ID = '333333333333333333';

const VALID_DESC =
  'A coherent political ideology emphasizing decentralized civic assemblies, transparent public budgeting, voluntary mutual aid networks, community land stewardship, independent municipal auditing, and accountable local institutions designed to serve diverse neighborhood needs across democratic regions.';

async function makeTempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'zyrev-shutdown-'));
}

function createMemoryLogger() {
  const entries = [];
  return {
    entries,
    info(message, meta) {
      entries.push({ level: 'info', message, meta });
    },
    warn(message, meta) {
      entries.push({ level: 'warn', message, meta });
    },
    error(message, meta) {
      entries.push({ level: 'error', message, meta });
    },
  };
}

function makeMockEvalResponse() {
  return new Response(
    JSON.stringify({
      model: 'qwen3.5:4b',
      message: {
        content: JSON.stringify({
          decision: 'Accepted',
          decisionReason: 'Distinct and coherent ideology.',
          realityStatus: 'unverified',
          realityExplanation: 'No external web research performed.',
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
          roleColorHex: '#3B82F6',
          warnings: [],
        }),
      },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );
}

function makeMockNormalizeResponse() {
  return new Response(
    JSON.stringify({
      model: 'qwen3.5:4b',
      message: {
        content: JSON.stringify({
          descriptionFinal: VALID_DESC,
          normalization: 'unchanged',
          needsClarification: false,
          clarificationQuestion: null,
          warnings: [],
        }),
      },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );
}

function makeMockClient(events = []) {
  let destroyed = false;
  let destroyCalls = 0;
  const channel = {
    id: CHANNEL_ID,
    type: 0,
    isTextBased: () => true,
    permissionsFor: () => ({ has: () => true }),
    send: async (payload) => {
      assert.equal(destroyed, false, 'Discord client must remain available during active task drain');
      events.push('discord-send');
      return {
        id: '444444444444444444',
        payload,
        async react() {},
        async edit() {},
      };
    },
  };
  const guild = {
    id: GUILD_ID,
    members: {
      me: {
        id: '999999999999999999',
        permissions: { has: () => true },
        roles: { highest: { position: 100, comparePositionTo: () => 50 } },
      },
      fetch: async (id) => ({
        id,
        permissions: { has: () => true },
        roles: { cache: new Map() },
      }),
    },
    channels: {
      cache: new Map([[CHANNEL_ID, channel]]),
      fetch: async (id) => (id === CHANNEL_ID ? channel : null),
    },
    roles: {
      cache: new Map(),
      fetch: async () => null,
      create: async (opts) => ({ id: '555555555555555555', name: opts.name, position: 5, managed: false }),
    },
  };

  return {
    guilds: {
      cache: new Map([[GUILD_ID, guild]]),
      fetch: async (id) => (id === GUILD_ID ? guild : null),
    },
    users: {
      fetch: async (id) => ({
        id,
        async send() {},
      }),
    },
    removeAllListeners() {},
    async destroy() {
      destroyCalls += 1;
      destroyed = true;
      events.push('client-destroy');
    },
    isDestroyed: () => destroyed,
    getDestroyCalls: () => destroyCalls,
  };
}

describe('Graceful shutdown & task recovery (PROMPT 15)', () => {
  it('drains active aiQueue task (using ollamaQueue and Discord) before destroying client, and rejects new enqueues', async () => {
    const events = [];
    const aiQueue = new TaskQueue({ concurrency: 1 });
    const ollamaQueue = new TaskQueue({ concurrency: 1 });
    const client = makeMockClient(events);
    let releaseAi;
    const aiStarted = new Promise((resolve) => {
      void aiQueue.enqueue(async () => {
        events.push('ai-start');
        resolve();
        await new Promise((r) => {
          releaseAi = r;
        });
        // La tarea activa debe poder seguir usando ollamaQueue y Discord durante el drenado
        await ollamaQueue.enqueue(async () => {
          events.push('ollama-start');
          await new Promise((r) => setTimeout(r, 15));
          events.push('ollama-end');
        }, 'ollama-chat');
        await client.guilds.cache.get(GUILD_ID).channels.cache.get(CHANNEL_ID).send('done');
        events.push('ai-end');
      }, 'active-ai-task');
    });

    await aiStarted;

    // Una segunda tarea en espera no debe ejecutarse al iniciar el apagado
    let unstartedRan = false;
    const unstartedPromise = aiQueue.enqueue(async () => {
      unstartedRan = true;
    }, 'waiting-ai-task');
    unstartedPromise.catch(() => {});

    const store = {
      async waitForIdle() {
        events.push('store-idle');
      },
    };
    const log = createMemoryLogger();
    const exits = [];
    const controller = createShutdownController({
      client,
      context: { aiQueue, ollamaQueue, store },
      log,
      exit: (code) => exits.push(code),
      drainTimeoutMs: 2000,
      destroyTimeoutMs: 1000,
    });

    assert.ok(DEFAULT_SHUTDOWN_TIMEOUT_MS < 20000);
    assert.equal(DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS + DEFAULT_SHUTDOWN_DESTROY_TIMEOUT_MS, DEFAULT_SHUTDOWN_TIMEOUT_MS);

    const shutdownPromise = controller.shutdown('SIGTERM', { exitCode: 0 });
    assert.equal(client.isDestroyed(), false);

    // Nuevos trabajos rechazados inmediatamente con QUEUE_CLOSING
    await assert.rejects(
      () => aiQueue.enqueue(async () => {}, 'late-task'),
      (err) => err.code === 'QUEUE_CLOSING'
    );
    await assert.rejects(unstartedPromise, (err) => err.code === 'QUEUE_CLOSING');

    // Libera la tarea activa para que termine usando ollamaQueue y Discord
    releaseAi();
    const exitCode = await shutdownPromise;

    assert.equal(exitCode, 0);
    assert.deepEqual(exits, [0]);
    assert.equal(unstartedRan, false);
    assert.deepEqual(events, [
      'ai-start',
      'ollama-start',
      'ollama-end',
      'discord-send',
      'ai-end',
      'store-idle',
      'client-destroy',
    ]);
    assert.equal(client.getDestroyCalls(), 1);
  });

  it('keeps unstarted evaluation and edit jobs queued in jobs.json and recovers them after restart', async () => {
    const dir = await makeTempDir();
    try {
      const store1 = new JsonStore({ dataDir: dir });
      await store1.initialize();
      await store1.upsertGuildConfig(GUILD_ID, {
        moderationChannelId: CHANNEL_ID,
        reactionChannelId: CHANNEL_ID,
        adminRoleIds: [],
      });

      const targetIdeology = await store1.addIdeology({
        name: 'Base Edit Target',
        description: VALID_DESC,
        existenceStatus: 'unverified',
        statusExplanation: 'Initial.',
        sources: [],
        roleColor: '#10B981',
        roleId: '555555555555555555',
        reactionMessageId: null,
        reactionChannelId: null,
        createdBy: USER_ID,
        createdByAdmin: true,
      });

      const { commands } = await loadCommands();
      let releaseFirstChat;
      let firstChatStartedResolve;
      const firstChatStarted = new Promise((r) => {
        firstChatStartedResolve = r;
      });
      let chatCallCount = 0;

      const ollama1 = new OllamaClient({
        baseUrl: 'http://127.0.0.1:11434/api',
        model: 'qwen3.5:4b',
        maxRetries: 0,
        timeoutMs: 2000,
        fetchImpl: async (_url, opts) => {
          chatCallCount += 1;
          if (chatCallCount === 1) {
            firstChatStartedResolve();
            await new Promise((r) => {
              releaseFirstChat = r;
            });
          }
          const body = JSON.parse(opts.body);
          const isNormalizer = body.messages?.[0]?.content?.includes('copy-editor');
          return isNormalizer ? makeMockNormalizeResponse() : makeMockEvalResponse();
        },
      });

      const client1 = makeMockClient();
      const ctx1 = createBotContext({
        config: { prefix: '!', ollamaModel: 'qwen3.5:4b', ollamaConcurrency: 1 },
        store: store1,
        commands,
        ollamaClient: ollama1,
      });
      ctx1.client = client1;

      const sub1 = await submitIdeologyProposal({
        user: null,
        userId: USER_ID,
        guildId: GUILD_ID,
        ideologyName: 'Active Proposal',
        rawDescription: VALID_DESC,
        context: ctx1,
      });
      await firstChatStarted;

      const sub2 = await submitIdeologyProposal({
        user: null,
        userId: USER_ID,
        guildId: GUILD_ID,
        ideologyName: 'Waiting Proposal',
        rawDescription: VALID_DESC,
        context: ctx1,
      });

      const editWaiting = await submitAdminEditProposal({
        user: null,
        userId: USER_ID,
        guildId: GUILD_ID,
        ideologyId: targetIdeology.id,
        ideologyName: targetIdeology.name,
        rawDescription: VALID_DESC,
        context: ctx1,
      });

      const log = createMemoryLogger();
      const exits = [];
      const controller = createShutdownController({
        client: client1,
        context: ctx1,
        log,
        exit: (code) => exits.push(code),
        drainTimeoutMs: 3000,
        destroyTimeoutMs: 1000,
      });

      const shutdownP = controller.shutdown('SIGTERM', { exitCode: 0 });
      releaseFirstChat();
      const exitCode = await shutdownP;
      await sub1.promise;
      await sub2.promise;
      await editWaiting.promise;

      assert.equal(exitCode, 0);
      assert.deepEqual(exits, [0]);

      // Job 1 completado; jobs 2 y 3 deben seguir queued (NO failed, NO borrados)
      assert.equal((await store1.findJobById(sub1.jobId)).status, 'completed');
      assert.equal((await store1.findJobById(sub2.jobId)).status, 'queued');
      assert.equal((await store1.findJobById(editWaiting.jobId)).status, 'queued');

      // Simula reinicio completo desde disco
      const store2 = new JsonStore({ dataDir: dir });
      await store2.initialize();
      const ollama2 = new OllamaClient({
        baseUrl: 'http://127.0.0.1:11434/api',
        model: 'qwen3.5:4b',
        maxRetries: 0,
        fetchImpl: async (_url, opts) => {
          const body = JSON.parse(opts.body);
          const isNormalizer = body.messages?.[0]?.content?.includes('copy-editor');
          return isNormalizer ? makeMockNormalizeResponse() : makeMockEvalResponse();
        },
      });
      const ctx2 = createBotContext({
        config: { prefix: '!', ollamaModel: 'qwen3.5:4b', ollamaConcurrency: 1 },
        store: store2,
        commands,
        ollamaClient: ollama2,
      });
      ctx2.client = makeMockClient();

      const evalRecovered = await recoverQueuedEvaluationJobs(ctx2);
      const adminRecovered = await recoverAdminQueuedJobs(ctx2);
      assert.equal(evalRecovered, 1);
      assert.equal(adminRecovered, 1);

      await new Promise((r) => setImmediate(r));
      await ctx2.aiQueue.waitForActive(3000);
      await store2.waitForIdle();

      assert.equal((await store2.findJobById(sub1.jobId)).status, 'completed');
      assert.equal((await store2.findJobById(sub2.jobId)).status, 'completed');
      assert.equal((await store2.findJobById(editWaiting.jobId)).status, 'completed');
      assert.ok(await store2.findIdeologyByName('Waiting Proposal'));
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('logs timed-out active operations, handles queue drain errors, and remains idempotent', async () => {
    let releaseHung;
    const hungQueue = new TaskQueue({ concurrency: 1 });
    let startedResolve;
    const started = new Promise((r) => {
      startedResolve = r;
    });
    const hungTask = hungQueue.enqueue(async () => {
      startedResolve();
      await new Promise((r) => {
        releaseHung = r;
      });
    }, 'stuck-eval:abc');
    await started;

    const brokenOllamaQueue = {
      beginShutdown() {
        return ['pending-ollama'];
      },
      async waitForActive() {
        throw new Error('Queue wait failure');
      },
      getActiveLabels() {
        return ['ollama-chat-1'];
      },
    };

    const events = [];
    const client = makeMockClient(events);
    const log = createMemoryLogger();
    const exits = [];
    const controller = createShutdownController({
      client,
      context: {},
      aiQueue: hungQueue,
      ollamaQueue: brokenOllamaQueue,
      log,
      exit: (code) => exits.push(code),
      drainTimeoutMs: 40,
      destroyTimeoutMs: 500,
    });

    const p1 = controller.shutdown('SIGTERM', { exitCode: 0 });
    const p2 = controller.shutdown('SIGINT', { exitCode: 0 });
    assert.equal(p1, p2);

    const code = await p1;
    assert.equal(code, 1);
    assert.deepEqual(exits, [1]);
    assert.equal(client.getDestroyCalls(), 1);
    assert.ok(
      log.entries.some(
        (e) =>
          e.level === 'error' &&
          /timed out/i.test(e.message) &&
          e.meta?.remainingActive?.includes('stuck-eval:abc')
      )
    );
    assert.ok(
      log.entries.some((e) => e.level === 'error' && /Error while draining ollamaQueue/i.test(e.message))
    );

    releaseHung();
    await hungTask;
  });

  it('skips waitForActive() and store.waitForIdle() on uncaughtException, destroys Discord, exits 1, and blocks late normal drain', async () => {
    let aiWaitCalled = 0;
    let ollamaWaitCalled = 0;
    let storeWaitCalled = 0;
    let aiBeginCalled = 0;
    let ollamaBeginCalled = 0;

    const aiQueue = {
      beginShutdown() {
        aiBeginCalled += 1;
        return ['queued-ai-1'];
      },
      async waitForActive() {
        aiWaitCalled += 1;
        return { drained: true, timedOut: false, remainingActive: [] };
      },
      getActiveLabels() {
        return ['stuck-ai-active'];
      },
    };
    const ollamaQueue = {
      beginShutdown() {
        ollamaBeginCalled += 1;
        return ['queued-ollama-1'];
      },
      async waitForActive() {
        ollamaWaitCalled += 1;
        return { drained: true, timedOut: false, remainingActive: [] };
      },
      getActiveLabels() {
        return ['stuck-ollama-active'];
      },
    };
    const store = {
      async waitForIdle() {
        storeWaitCalled += 1;
      },
    };

    const events = [];
    const client = makeMockClient(events);
    const log = createMemoryLogger();
    const exits = [];
    const controller = createShutdownController({
      client,
      context: { aiQueue, ollamaQueue, store },
      log,
      exit: (code) => exits.push(code),
      drainTimeoutMs: 5000,
      destroyTimeoutMs: 500,
    });

    const pFatal = controller.handleUncaughtException(new Error('Corrupted memory state'), 'uncaughtException');
    // Un SIGTERM posterior no debe iniciar drenado normal ni degradar el exitCode
    const pLateSig = controller.shutdown('SIGTERM', { exitCode: 0, drain: true });
    assert.equal(pFatal, pLateSig);

    const code = await pFatal;
    assert.equal(code, 1);
    assert.deepEqual(exits, [1]);
    assert.equal(aiBeginCalled, 1);
    assert.equal(ollamaBeginCalled, 1);
    assert.equal(aiWaitCalled, 0);
    assert.equal(ollamaWaitCalled, 0);
    assert.equal(storeWaitCalled, 0);
    assert.equal(client.getDestroyCalls(), 1);
    assert.deepEqual(events, ['client-destroy']);
    assert.ok(log.entries.some((e) => e.level === 'error' && e.meta?.mode === 'fatal'));
  });

  it('keeps full drain sequence for SIGINT and elevates exit code to 1 if uncaughtException arrives mid-drain', async () => {
    const events = [];
    let releaseAi;
    let startedResolve;
    const started = new Promise((r) => {
      startedResolve = r;
    });
    const aiQueue = new TaskQueue({ concurrency: 1 });
    const ollamaQueue = new TaskQueue({ concurrency: 1 });
    const store = {
      async waitForIdle() {
        events.push('store-idle');
      },
    };
    const client = makeMockClient(events);

    const activeTask = aiQueue.enqueue(async () => {
      events.push('ai-start');
      startedResolve();
      await new Promise((r) => {
        releaseAi = r;
      });
      await ollamaQueue.enqueue(async () => {
        events.push('ollama-run');
      }, 'ollama-sigint');
      events.push('ai-end');
    }, 'ai-sigint');
    await started;

    const log = createMemoryLogger();
    const exits = [];
    const controller = createShutdownController({
      client,
      context: { aiQueue, ollamaQueue, store },
      log,
      exit: (code) => exits.push(code),
      drainTimeoutMs: 2000,
      destroyTimeoutMs: 500,
    });

    const pSigint = controller.shutdown('SIGINT', { exitCode: 0 });
    const pFatalDuringDrain = controller.handleUncaughtException(new Error('Fatal error during SIGINT'));
    assert.equal(pSigint, pFatalDuringDrain);

    releaseAi();
    const exitCode = await pSigint;
    await activeTask;

    assert.equal(exitCode, 1);
    assert.deepEqual(exits, [1]);
    assert.equal(client.getDestroyCalls(), 1);
    assert.deepEqual(events, ['ai-start', 'ollama-run', 'ai-end', 'store-idle', 'client-destroy']);
  });
});

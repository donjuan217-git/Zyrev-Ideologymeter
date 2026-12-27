import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ChannelType, PermissionFlagsBits, PermissionsBitField } from 'discord.js';
import createAdminCommand from '../src/commands/admin/create-admin.js';
import createCommand from '../src/commands/public/create.js';
import { handlePrefixMessage } from '../src/handlers/prefix-handler.js';
import {
  createReactionConfirmation,
  handleReactionAdd,
} from '../src/handlers/reaction-handler.js';
import { IdeologyEvaluator } from '../src/services/ai/evaluator.js';
import { OllamaClient } from '../src/services/ai/ollama-client.js';
import { WebResearchClient } from '../src/services/ai/web-research.js';
import { registerDeletionConfirmationHandlers } from '../src/services/deletion-service.js';
import { registerEditingConfirmationHandlers } from '../src/services/editing-service.js';
import {
  processModerationDecision,
  recoverIncompleteModerationJobs,
} from '../src/services/moderation-service.js';
import {
  escapeMarkdownLinkLabel,
  formatSafeMarkdownUrl,
  formatSourcesField,
} from '../src/services/publication-service.js';
import { handleIdeologyReactionAdd } from '../src/services/role-service.js';
import { JsonStore } from '../src/storage/json-store.js';
import { checkBotPermissions } from '../src/utils/admin-check.js';

const GUILD_ID = '222222222222222222';
const ADMIN_ID = '111111111111111111';
const USER_ID = '122222222222222222';
const MOD_CHANNEL_ID = '333333333333333333';
const REACTION_CHANNEL_ID = '444444444444444444';

const VALID_DESC =
  'A civic political ideology advocating federated municipal assemblies, transparent public budgeting, cooperative enterprises, ecological stewardship, and constitutional guarantees protecting individual freedoms and minority participation across local communities.';

/**
 * Crea un almacenamiento aislado en un directorio temporal del sistema (nunca toca data/).
 */
async function createIsolatedStore() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zyrev-8c-'));
  const store = new JsonStore({ dataDir: dir });
  await store.initialize();
  await store.upsertGuildConfig(GUILD_ID, {
    moderationChannelId: MOD_CHANNEL_ID,
    reactionChannelId: REACTION_CHANNEL_ID,
    adminRoleIds: [],
  });
  return { dir, store };
}

/**
 * Construye una respuesta de evaluacion valida base para probar salvaguardas editoriales.
 */
function buildBaseEvaluation(overrides = {}) {
  return {
    decision: 'Accepted',
    decisionReason: 'Sufficiently developed neutral description.',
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
    roleColorHex: '#3B82F6',
    warnings: [],
    ...overrides,
  };
}

describe('WebResearchClient Cloud endpoint DNS, redirects, and HTTP hardening (PROMPT 8C)', () => {
  it('blocks invalid URLs, credentials, internal hostnames, private DNS, empty DNS, and DNS failures before fetch', async () => {
    const invalidUrls = [
      'http://ollama.com/api',
      'https://user:pass@ollama.com/api',
      'https://intranet/api',
      'https://127.0.0.1/api',
      'https://localhost/api',
      'not-a-url',
    ];
    for (const badUrl of invalidUrls) {
      const client = new WebResearchClient({
        cloudBaseUrl: badUrl,
        apiKey: 'secret-test-key',
      });
      assert.ok(client.configError, `Expected configError for ${badUrl}`);
      assert.equal(client.isConfigured(), false);
    }

    // DNS privado: no debe invocar fetchImpl nunca
    for (const ip of ['127.0.0.1', '10.0.0.5', '169.254.169.254', '::1']) {
      let fetched = false;
      const client = new WebResearchClient({
        cloudBaseUrl: 'https://ollama.com/api',
        apiKey: 'secret-test-key',
        dnsLookup: async () => [{ address: ip, family: ip.includes(':') ? 6 : 4 }],
        fetchImpl: async () => {
          fetched = true;
          return new Response('{}', { status: 200 });
        },
      });
      await assert.rejects(() => client.postCloudJson('/web_search', { query: 'test' }), {
        code: 'INVALID_CONFIG',
      });
      assert.equal(fetched, false);
    }

    // DNS vacio y fallo de resolucion
    let fetchedEmpty = false;
    const emptyDnsClient = new WebResearchClient({
      cloudBaseUrl: 'https://ollama.com/api',
      apiKey: 'secret-test-key',
      dnsLookup: async () => [],
      fetchImpl: async () => {
        fetchedEmpty = true;
        return new Response('{}', { status: 200 });
      },
    });
    await assert.rejects(() => emptyDnsClient.postCloudJson('/web_search', { query: 'test' }), {
      code: 'INVALID_CONFIG',
    });
    assert.equal(fetchedEmpty, false);

    let fetchedFail = false;
    const failDnsClient = new WebResearchClient({
      cloudBaseUrl: 'https://ollama.com/api',
      apiKey: 'secret-test-key',
      dnsLookup: async () => {
        throw new Error('ENOTFOUND');
      },
      fetchImpl: async () => {
        fetchedFail = true;
        return new Response('{}', { status: 200 });
      },
    });
    await assert.rejects(() => failDnsClient.postCloudJson('/web_search', { query: 'test' }), {
      code: 'INVALID_CONFIG',
    });
    assert.equal(fetchedFail, false);
  });

  it('allows public DNS for https://ollama.com/api and blocks HTTP redirects with redirect: manual', async () => {
    let seenRedirect = null;
    const okClient = new WebResearchClient({
      cloudBaseUrl: 'https://ollama.com/api',
      apiKey: 'secret-test-key',
      dnsLookup: async () => [{ address: '34.120.10.20', family: 4 }],
      fetchImpl: async (_url, options) => {
        seenRedirect = options.redirect;
        return new Response(JSON.stringify({ results: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });

    const data = await okClient.postCloudJson('/web_search', { query: 'civic' });
    assert.deepEqual(data, { results: [] });
    assert.equal(seenRedirect, 'manual');

    // Redireccion 302 o flag redirected debe abortar sin reenviar API key
    const redirectClient = new WebResearchClient({
      cloudBaseUrl: 'https://ollama.com/api',
      apiKey: 'secret-test-key',
      dnsLookup: async () => [{ address: '34.120.10.20', family: 4 }],
      fetchImpl: async (_url, options) => {
        assert.equal(options.redirect, 'manual');
        return new Response('', {
          status: 302,
          headers: { Location: 'https://attacker.example/steal' },
        });
      },
    });
    await assert.rejects(() => redirectClient.postCloudJson('/web_search', { query: 'civic' }), {
      code: 'REDIRECT_BLOCKED',
    });
  });

  it('handles HTTP errors, empty body, malformed JSON, oversized body, and timeouts in WebResearchClient', async () => {
    const publicDns = async () => [{ address: '34.120.10.20', family: 4 }];

    const emptyClient = new WebResearchClient({
      cloudBaseUrl: 'https://ollama.com/api',
      apiKey: 'secret-test-key',
      dnsLookup: publicDns,
      fetchImpl: async () => new Response('   ', { status: 200 }),
    });
    await assert.rejects(() => emptyClient.postCloudJson('/web_search', { query: 'x' }), {
      code: 'EMPTY_RESPONSE',
    });

    const badJsonClient = new WebResearchClient({
      cloudBaseUrl: 'https://ollama.com/api',
      apiKey: 'secret-test-key',
      dnsLookup: publicDns,
      fetchImpl: async () => new Response('{broken json', { status: 200 }),
    });
    await assert.rejects(() => badJsonClient.postCloudJson('/web_search', { query: 'x' }), {
      code: 'INVALID_RESPONSE',
    });

    const bigClient = new WebResearchClient({
      cloudBaseUrl: 'https://ollama.com/api',
      apiKey: 'secret-test-key',
      maxResponseBytes: 1024,
      dnsLookup: publicDns,
      fetchImpl: async () => new Response('x'.repeat(2048), { status: 200 }),
    });
    await assert.rejects(() => bigClient.postCloudJson('/web_search', { query: 'x' }), {
      code: 'RESPONSE_TOO_LARGE',
    });

    const authClient = new WebResearchClient({
      cloudBaseUrl: 'https://ollama.com/api',
      apiKey: 'secret-test-key',
      dnsLookup: publicDns,
      fetchImpl: async () => new Response('forbidden', { status: 403 }),
    });
    await assert.rejects(() => authClient.postCloudJson('/web_search', { query: 'x' }), {
      code: 'AUTH_FAILED',
    });

    const timeoutClient = new WebResearchClient({
      cloudBaseUrl: 'https://ollama.com/api',
      apiKey: 'secret-test-key',
      timeoutMs: 1000,
      dnsLookup: publicDns,
      fetchImpl: async () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        throw err;
      },
    });
    await assert.rejects(() => timeoutClient.postCloudJson('/web_search', { query: 'x' }), {
      code: 'TIMEOUT',
    });
  });
});

describe('OllamaClient redirects, response checks, and strict checkHealth() (PROMPT 8C)', () => {
  it('sets redirect: manual and rejects redirects, empty bodies, malformed JSON, and oversized bodies', async () => {
    let seenRedirect = null;
    const redirectClient = new OllamaClient({
      baseUrl: 'http://127.0.0.1:11434/api',
      model: 'qwen3.5:4b',
      maxRetries: 0,
      fetchImpl: async (_url, opts) => {
        seenRedirect = opts.redirect;
        return new Response('', { status: 302, headers: { Location: 'http://127.0.0.1:9999/' } });
      },
    });
    await assert.rejects(
      () => redirectClient.chat({ messages: [{ role: 'user', content: 'hi' }] }),
      { code: 'REDIRECT_BLOCKED' }
    );
    assert.equal(seenRedirect, 'manual');

    const emptyClient = new OllamaClient({
      baseUrl: 'http://127.0.0.1:11434/api',
      model: 'qwen3.5:4b',
      maxRetries: 0,
      fetchImpl: async () => new Response('', { status: 200 }),
    });
    await assert.rejects(
      () => emptyClient.chat({ messages: [{ role: 'user', content: 'hi' }] }),
      { code: 'EMPTY_RESPONSE' }
    );

    const badJsonClient = new OllamaClient({
      baseUrl: 'http://127.0.0.1:11434/api',
      model: 'qwen3.5:4b',
      maxRetries: 0,
      fetchImpl: async () => new Response('not-json', { status: 200 }),
    });
    await assert.rejects(
      () => badJsonClient.chat({ messages: [{ role: 'user', content: 'hi' }] }),
      { code: 'INVALID_RESPONSE' }
    );

    const bigClient = new OllamaClient({
      baseUrl: 'http://127.0.0.1:11434/api',
      model: 'qwen3.5:4b',
      maxRetries: 0,
      maxResponseBytes: 1024,
      fetchImpl: async () => new Response('a'.repeat(2048), { status: 200 }),
    });
    await assert.rejects(
      () => bigClient.chat({ messages: [{ role: 'user', content: 'hi' }] }),
      { code: 'RESPONSE_TOO_LARGE' }
    );
  });

  it('prevents checkHealth() false positives for untagged model names and honors explicit tags', async () => {
    const makeHealthClient = (model, installedNames) =>
      new OllamaClient({
        baseUrl: 'http://127.0.0.1:11434/api',
        model,
        fetchImpl: async () =>
          new Response(JSON.stringify({ models: installedNames.map((name) => ({ name })) }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      });

    // qwen3.5 sin etiqueta NO debe coincidir con qwen3.5:0.5b ni qwen3.5:4b
    const incompatible = await makeHealthClient('qwen3.5', ['qwen3.5:0.5b', 'qwen3.5:4b']).checkHealth();
    assert.equal(incompatible.available, true);
    assert.equal(incompatible.modelInstalled, false);
    assert.equal(incompatible.errorCode, 'MODEL_NOT_FOUND');
    assert.match(incompatible.errorMessage, /qwen3\.5:0\.5b/);

    // qwen3.5 sin etiqueta SI coincide con qwen3.5:latest
    const latestMatch = await makeHealthClient('qwen3.5', ['qwen3.5:latest']).checkHealth();
    assert.equal(latestMatch.modelInstalled, true);
    assert.equal(latestMatch.errorCode, null);

    // Etiqueta explicita exige coincidencia exacta
    const wrongTag = await makeHealthClient('qwen3.5:4b', ['qwen3.5:4b-instruct']).checkHealth();
    assert.equal(wrongTag.modelInstalled, false);
    assert.equal(wrongTag.errorCode, 'MODEL_NOT_FOUND');

    const exactTag = await makeHealthClient('qwen3.5:4b', ['qwen3.5:4b']).checkHealth();
    assert.equal(exactTag.modelInstalled, true);
    assert.equal(exactTag.errorCode, null);
  });
});

describe('IdeologyEvaluator deterministic editorial safeguards (PROMPT 8C)', () => {
  const existing = [
    {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      name: 'Civic Municipalism',
      description: VALID_DESC,
      roleColor: '#E11D48',
    },
  ];

  const runEval = async (modelOutput) => {
    const evaluator = new IdeologyEvaluator({
      ollamaClient: {
        chat: async () => ({ content: JSON.stringify(modelOutput), model: 'qwen3.5:4b' }),
      },
      webResearchClient: null,
    });
    return evaluator.evaluate({
      name: 'Civic Municipalism Copy',
      description: VALID_DESC,
      existingIdeologies: existing,
      skipWebResearch: true,
    });
  };

  it('prevents exact duplicate + Accepted and resolves contradictory check combinations to Pending', async () => {
    const exactAccepted = await runEval(
      buildBaseEvaluation({
        decision: 'Accepted',
        duplicateAssessment: 'exact',
        matches: [{ id: existing[0].id, name: existing[0].name, reason: 'Identical core principles.' }],
      })
    );
    assert.equal(exactAccepted.evaluation.decision, 'Pending');
    assert.ok(exactAccepted.evaluation.warnings.some((w) => w.includes('"exact"')));

    const possibleAccepted = await runEval(
      buildBaseEvaluation({
        decision: 'Accepted',
        duplicateAssessment: 'possible',
      })
    );
    assert.equal(possibleAccepted.evaluation.decision, 'Pending');

    const failedCheckAccepted = await runEval(
      buildBaseEvaluation({
        decision: 'Accepted',
        editorialChecks: {
          structure: 'pass',
          originality: 'pass',
          consistency: 'fail',
          serverRules: 'fail',
        },
      })
    );
    assert.equal(failedCheckAccepted.evaluation.decision, 'Pending');
    assert.ok(failedCheckAccepted.evaluation.warnings.some((w) => w.includes('consistency')));

    // Rechazo por "duplicado exacto" sin ninguna coincidencia valida -> Pending
    const ungroundedExactReject = await runEval(
      buildBaseEvaluation({
        decision: 'Rejected',
        duplicateAssessment: 'exact',
        matches: [{ id: 'not-in-candidates', name: 'Ghost', reason: 'Fabricated.' }],
      })
    );
    assert.equal(ungroundedExactReject.evaluation.decision, 'Pending');

    // Rechazo por "duplicado exacto" CON coincidencia real -> se mantiene Rejected
    const groundedExactReject = await runEval(
      buildBaseEvaluation({
        decision: 'Rejected',
        duplicateAssessment: 'exact',
        matches: [{ id: existing[0].id, name: existing[0].name, reason: 'Exact copy.' }],
        editorialChecks: {
          structure: 'pass',
          originality: 'fail',
          consistency: 'pass',
          serverRules: 'fail',
        },
      })
    );
    assert.equal(groundedExactReject.evaluation.decision, 'Rejected');

    // Evaluacion neutral y consistente sigue siendo Accepted (incluyendo ficcion)
    const neutralAccepted = await runEval(
      buildBaseEvaluation({
        decision: 'Accepted',
        realityStatus: 'fictional',
        duplicateAssessment: 'none',
      })
    );
    assert.equal(neutralAccepted.evaluation.decision, 'Accepted');
  });
});

describe('JsonStore in-memory cache with automatic invalidation (PROMPT 8C)', () => {
  it('caches guildConfig and ideologies across repeated reads, clones outputs, and invalidates on writes/errors', async () => {
    const { dir, store } = await createIsolatedStore();
    try {
      const readCounts = { guildConfig: 0, ideologies: 0 };
      const origReadDoc = store.readDocumentUnsafe.bind(store);
      store.readDocumentUnsafe = async (key) => {
        if (key === 'guildConfig' || key === 'ideologies') {
          readCounts[key] += 1;
        }
        return origReadDoc(key);
      };

      // Simula multiples mensajes pasando por prefix-handler.js
      const ctx = { prefixCommands: new Map(), store, config: { prefix: '!' } };
      for (let i = 0; i < 5; i += 1) {
        await handlePrefixMessage(
          { guildId: GUILD_ID, guild: { id: GUILD_ID }, content: 'hello world', author: { bot: false } },
          ctx
        );
      }
      assert.equal(readCounts.guildConfig, 0);

      // Aislamiento ante mutaciones del llamador
      const cfg = await store.getGuildConfig(GUILD_ID);
      cfg.adminRoleIds.push('999999999999999999');
      const cfgAgain = await store.getGuildConfig(GUILD_ID);
      assert.deepEqual(cfgAgain.adminRoleIds, []);
      assert.equal(readCounts.guildConfig, 0);

      // Escritura invalida/actualiza el cache inmediatamente sin datos obsoletos
      await store.upsertGuildConfig(GUILD_ID, { prefix: '?' });
      const cfgUpdated = await store.getGuildConfig(GUILD_ID);
      assert.equal(cfgUpdated.prefix, '?');

      // Invalidacion manual fuerza lectura desde disco
      store.invalidateCache('guildConfig');
      const cfgReloaded = await store.getGuildConfig(GUILD_ID);
      assert.equal(cfgReloaded.prefix, '?');
      assert.equal(readCounts.guildConfig, 2); // 1 en updateStore + 1 tras invalidateCache

      // Simula multiples reacciones pasando por role-service.js
      for (let i = 0; i < 5; i += 1) {
        await handleIdeologyReactionAdd(
          { emoji: { name: '✅' }, message: { id: '666666666666666699', guild: { id: GUILD_ID } } },
          { id: USER_ID, bot: false },
          { store }
        );
      }
      assert.equal(readCounts.ideologies, 0);

      const added = await store.addIdeology({
        name: 'Cache Test Ideology',
        description: VALID_DESC,
        existenceStatus: 'unverified',
        statusExplanation: 'Test.',
        sources: [],
        roleColor: '#10B981',
        roleId: null,
        reactionMessageId: null,
        reactionChannelId: null,
        createdBy: ADMIN_ID,
        createdByAdmin: true,
      });
      assert.ok(await store.findIdeologyById(added.id));

      // Escritura fallida invalida el cache para no dejar estado obsoleto
      await assert.rejects(() => store.updateIdeology(added.id, { roleColor: 'INVALID' }));
      assert.equal(store.cache.has('ideologies'), false);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('Recovery fallbacks, invocation permissions, metadata preservation, and Markdown escaping (PROMPT 8C)', () => {
  it('fetches uncached guild on cancel/timeout, keeps minimal invocation perms, and preserves category/entryType', async () => {
    registerDeletionConfirmationHandlers();
    registerEditingConfirmationHandlers();

    const { dir, store } = await createIsolatedStore();
    try {
      const editedMessages = [];
      const confirmMsg = {
        id: '666666666666666611',
        channelId: REACTION_CHANNEL_ID,
        payload: { content: 'Confirm' },
        async edit(next) {
          editedMessages.push(next.content);
          this.payload = next;
          return this;
        },
      };
      const channel = {
        id: REACTION_CHANNEL_ID,
        type: ChannelType.GuildText,
        isTextBased: () => true,
        permissionsFor: () =>
          new PermissionsBitField([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages]),
        messages: {
          fetch: async (id) => (id === confirmMsg.id ? confirmMsg : null),
        },
      };
      const guild = {
        id: GUILD_ID,
        members: {
          me: {
            permissions: new PermissionsBitField([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages]),
          },
          fetch: async () => ({
            id: ADMIN_ID,
            permissions: new PermissionsBitField([PermissionFlagsBits.Administrator]),
            roles: { cache: new Map() },
          }),
        },
        roles: {
          cache: new Map(),
          fetch: async () => null,
          create: async (opts) => ({ id: '555555555555555511', ...opts }),
        },
        channels: {
          cache: new Map(),
          fetch: async (id) => (id === REACTION_CHANNEL_ID ? channel : null),
        },
      };
      confirmMsg.guild = guild;

      // Cache de guilds vacio: onCancel y onTimeout deben usar client.guilds.fetch()
      let fetchCalls = 0;
      const client = {
        guilds: {
          cache: new Map(),
          fetch: async (id) => {
            fetchCalls += 1;
            return id === GUILD_ID ? guild : null;
          },
        },
        users: { fetch: async () => null },
      };
      const context = { store, client };

      const target = await store.addIdeology({
        name: 'Uncached Target',
        category: 'Left',
        entryType: 'compass',
        description: VALID_DESC,
        existenceStatus: 'documented',
        statusExplanation: 'Verified.',
        sources: [],
        roleColor: '#3B82F6',
        roleId: null,
        reactionMessageId: null,
        reactionChannelId: null,
        createdBy: ADMIN_ID,
        createdByAdmin: true,
      });

      const delConf = await createReactionConfirmation({
        guildId: GUILD_ID,
        channelId: REACTION_CHANNEL_ID,
        messageId: confirmMsg.id,
        actorId: ADMIN_ID,
        actionType: 'delete_ideology',
        targetId: target.id,
        metadata: { ideologyName: target.name },
        timeoutMs: 60_000,
        context,
      });
      await handleReactionAdd(
        { emoji: { name: '❌' }, message: confirmMsg },
        { id: ADMIN_ID, bot: false },
        context
      );
      assert.ok(delConf);
      assert.ok(fetchCalls >= 1);
      assert.ok(editedMessages.some((m) => m.includes('Deletion of **Uncached Target** was cancelled')));

      const timeoutMsg = { ...confirmMsg, id: '666666666666666612' };
      channel.messages.fetch = async (id) => (id === timeoutMsg.id ? timeoutMsg : null);
      await createReactionConfirmation({
        guildId: GUILD_ID,
        channelId: REACTION_CHANNEL_ID,
        messageId: timeoutMsg.id,
        actorId: ADMIN_ID,
        actionType: 'edit_ideology',
        targetId: target.id,
        metadata: { ideologyName: target.name },
        timeoutMs: 30,
        context,
      });
      await new Promise((resolve) => setTimeout(resolve, 70));
      assert.ok(editedMessages.some((m) => m.includes('Edit confirmation for **Uncached Target** timed out')));

      // Permisos de invocacion minimos en /create y /create-admin
      assert.equal(checkBotPermissions(guild, channel, createCommand.requiredBotPermissions).ok, true);
      assert.equal(checkBotPermissions(guild, channel, createAdminCommand.requiredBotPermissions).ok, true);
      assert.equal(createCommand.requiredBotPermissions.includes(PermissionFlagsBits.ManageRoles), false);
      assert.equal(createAdminCommand.requiredBotPermissions.includes(PermissionFlagsBits.AddReactions), false);

      // Preservacion de category y entryType en aprobacion y recuperacion de moderacion
      const pending = await store.addPending({
        guildId: GUILD_ID,
        ideology: {
          name: 'Categorized Belief',
          category: 'Religious and Non-Religious Beliefs',
          entryType: 'belief',
          description: VALID_DESC,
          existenceStatus: 'documented',
          statusExplanation: 'Verified.',
          roleColor: '#F59E0B',
        },
        authorId: USER_ID,
        analysisResult: { decision: 'Pending', matches: [] },
        reviewReasons: ['Needs review'],
        sources: [],
        status: 'pending',
      });
      const modRes = await processModerationDecision({
        action: 'approve',
        pendingId: pending.id,
        guild,
        actorId: ADMIN_ID,
        context,
      });
      const approved = await store.findIdeologyById(modRes.ideologyId);
      assert.equal(approved.category, 'Religious and Non-Religious Beliefs');
      assert.equal(approved.entryType, 'belief');

      await store.addJob({
        type: 'moderation_approve',
        status: 'processing',
        attempts: 0,
        maxAttempts: 2,
        payload: {
          pendingSnapshot: {
            ideology: {
              name: 'Recovered Compass',
              category: 'Right',
              entryType: 'compass',
              description: VALID_DESC,
              existenceStatus: 'documented',
              statusExplanation: 'Recovered.',
              roleColor: '#06B6D4',
            },
            sources: [],
            authorId: USER_ID,
          },
        },
      });
      await recoverIncompleteModerationJobs(context);
      const recovered = await store.findIdeologyByName('Recovered Compass');
      assert.equal(recovered.category, 'Right');
      assert.equal(recovered.entryType, 'compass');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('escapes special Markdown characters in embed titles/URLs and drops non-HTTP(S) sources', () => {
    assert.equal(
      escapeMarkdownLinkLabel('Title [with](evil) *chars*\nline2'),
      'Title \\[with\\]\\(evil\\) \\*chars\\* line2'
    );
    assert.equal(formatSafeMarkdownUrl('javascript:alert(1)'), null);
    assert.equal(formatSafeMarkdownUrl('file:///etc/passwd'), null);
    assert.equal(
      formatSafeMarkdownUrl('https://en.wikipedia.org/wiki/Social_democracy_(test)'),
      'https://en.wikipedia.org/wiki/Social_democracy_%28test%29'
    );

    const formatted = formatSourcesField([
      {
        title: 'Evil [Link](https://phish.example)',
        url: 'https://en.wikipedia.org/wiki/Ideology_(term)',
      },
      { title: 'Bad Proto', url: 'javascript:alert(1)' },
      'https://example.org/a(b)',
      'ftp://invalid.example/file',
    ]);

    assert.match(
      formatted,
      /\[Evil \\\[Link\\\]\\\(https:\/\/phish\.example\\\)\]\(<https:\/\/en\.wikipedia\.org\/wiki\/Ideology_%28term%29>\)/
    );
    assert.ok(formatted.includes('<https://example.org/a%28b%29>'));
    assert.ok(!formatted.includes('javascript:'));
    assert.ok(!formatted.includes('ftp://'));
  });
});

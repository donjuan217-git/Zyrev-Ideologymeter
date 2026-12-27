import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { Collection, ChannelType, PermissionFlagsBits, PermissionsBitField } from 'discord.js';
import {
  cancelDmSession,
  handleDmSessionMessage,
  restorePersistedDmSessions,
  startDmSession,
} from '../src/handlers/dm-session-handler.js';
import { TaskQueue } from '../src/handlers/interaction-handler.js';
import {
  createReactionConfirmation,
  handleReactionAdd,
  restorePendingConfirmations,
} from '../src/handlers/reaction-handler.js';
import { createBotContext } from '../src/index.js';
import { OllamaClient } from '../src/services/ai/ollama-client.js';
import {
  executeDeleteJob,
  recoverIncompleteDeletions,
  registerDeletionConfirmationHandlers,
} from '../src/services/deletion-service.js';
import { recoverIncompleteModerationJobs } from '../src/services/moderation-service.js';
import {
  recoverAdminQueuedJobs,
  recoverQueuedEvaluationJobs,
} from '../src/services/submission-service.js';
import { JsonStore, SCHEMA_VERSION } from '../src/storage/json-store.js';

const GUILD_A = '222222222222222222';
const GUILD_B = '233333333333333333';
const ADMIN_ID = '111111111111111111';
const USER_ID = '122222222222222222';
const MOD_CHANNEL_A = '333333333333333333';
const REACTION_CHANNEL_A = '444444444444444444';
const MOD_CHANNEL_B = '344444444444444444';

const VALID_DESC =
  'A civic political ideology advocating federated municipal assemblies, transparent public budgeting, cooperative enterprises, ecological stewardship, and constitutional guarantees protecting individual freedoms and minority participation across local communities.';

const UPDATED_DESC =
  'An updated civic ideology emphasizing constitutional federalism, independent civic oversight courts, participatory municipal budgeting, renewable public infrastructure, cooperative ownership frameworks, and enforceable protections for individual liberties.';

/**
 * Crea un almacenamiento aislado en un directorio temporal del sistema (nunca toca data/ real).
 */
async function createIsolatedDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'zyrev-p9-'));
}

function makeIdeologyData(name, overrides = {}) {
  return {
    name,
    description: VALID_DESC,
    existenceStatus: 'unverified',
    statusExplanation: 'Test ideology.',
    sources: [],
    roleColor: '#3B82F6',
    roleId: null,
    reactionMessageId: null,
    reactionChannelId: null,
    createdBy: ADMIN_ID,
    createdByAdmin: true,
    ...overrides,
  };
}

function makePendingData(name, guildId = GUILD_A, overrides = {}) {
  return {
    guildId,
    ideology: {
      name,
      category: 'Left',
      entryType: 'ideology',
      description: VALID_DESC,
      existenceStatus: 'unverified',
      statusExplanation: 'Pending review.',
      roleColor: '#10B981',
    },
    authorId: USER_ID,
    analysisResult: { decision: 'Pending', matches: [] },
    reviewReasons: ['Needs moderator review.'],
    sources: [],
    status: 'pending',
    ...overrides,
  };
}

function makeMockOllamaFetch() {
  return async (_url, options = {}) => {
    const body = JSON.parse(String(options.body || '{}'));
    const systemPrompt = body?.messages?.[0]?.content ?? '';
    const isNormalizer = systemPrompt.includes('neutral editorial copy-editor');
    const content = isNormalizer
      ? {
          descriptionFinal: UPDATED_DESC,
          normalization: 'unchanged',
          needsClarification: false,
          clarificationQuestion: null,
          warnings: [],
        }
      : {
          decision: 'Accepted',
          decisionReason: 'Valid ideology.',
          realityStatus: 'unverified',
          realityExplanation: 'No external sources.',
          descriptionFinal: UPDATED_DESC,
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
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  };
}

describe('Record integrity, uniqueness, immutability, and corrupt files (PROMPT 9)', () => {
  it('enforces uniqueness, immutable fields, cross-guild isolation, and schema checks', async () => {
    const dir = await createIsolatedDir();
    try {
      const store = new JsonStore({ dataDir: dir });
      await store.initialize();

      // Ideologias: unicidad por ID y nombre normalizado (insensible a mayusculas/acentos)
      const first = await store.addIdeology(makeIdeologyData('Café Socialism'));
      await assert.rejects(() => store.addIdeology(makeIdeologyData('cafe socialism')), {
        code: 'DUPLICATE_ENTRY',
      });
      await assert.rejects(() => store.addIdeology(makeIdeologyData('Other', { id: first.id })), {
        code: 'DUPLICATE_ENTRY',
      });

      assert.equal((await store.findIdeologyByName('CAFÉ SOCIALISM'))?.id, first.id);
      assert.equal((await store.findIdeologyById(first.id))?.name, 'Café Socialism');

      // Campos inmutables en updateIdeology
      const patched = await store.updateIdeology(first.id, {
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        createdAt: '2000-01-01T00:00:00.000Z',
        createdBy: USER_ID,
        createdByAdmin: false,
        roleColor: '#E11D48',
      });
      assert.equal(patched.id, first.id);
      assert.equal(patched.createdAt, first.createdAt);
      assert.equal(patched.createdBy, ADMIN_ID);
      assert.equal(patched.createdByAdmin, true);
      assert.equal(patched.roleColor, '#E11D48');

      // Propuestas pendientes: aislamiento por servidor y deteccion de duplicados en updatePending
      const pA1 = await store.addPending(makePendingData('Shared Proposal', GUILD_A));
      const pB1 = await store.addPending(makePendingData('Shared Proposal', GUILD_B));
      assert.notEqual(pA1.id, pB1.id);
      await assert.rejects(() => store.addPending(makePendingData('shared proposal', GUILD_A)), {
        code: 'DUPLICATE_ENTRY',
      });

      const pA2 = await store.addPending(makePendingData('Another Proposal', GUILD_A));
      await assert.rejects(
        () => store.updatePending(pA2.id, { ideology: { name: 'SHARED PROPOSAL' } }),
        { code: 'DUPLICATE_ENTRY' }
      );

      // Campos inmutables en updatePending (guildId, authorId, id, createdAt)
      const pA2Updated = await store.updatePending(pA2.id, {
        id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        createdAt: '2000-01-01T00:00:00.000Z',
        guildId: GUILD_B,
        authorId: ADMIN_ID,
        status: 'under_review',
      });
      assert.equal(pA2Updated.id, pA2.id);
      assert.equal(pA2Updated.createdAt, pA2.createdAt);
      assert.equal(pA2Updated.guildId, GUILD_A);
      assert.equal(pA2Updated.authorId, USER_ID);

      // Campos inmutables en updateJob (type, id, createdAt)
      const job = await store.addJob({
        type: 'delete_ideology',
        status: 'queued',
        payload: { test: true },
      });
      const jobUpdated = await store.updateJob(job.id, {
        id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        type: 'evaluate_ideology',
        createdAt: '2000-01-01T00:00:00.000Z',
        status: 'processing',
      });
      assert.equal(jobUpdated.id, job.id);
      assert.equal(jobUpdated.type, 'delete_ideology');
      assert.equal(jobUpdated.createdAt, job.createdAt);

      // Aislamiento de configuracion entre servidores
      await store.upsertGuildConfig(GUILD_A, { moderationChannelId: MOD_CHANNEL_A, adminRoleIds: ['555555555555555511'] });
      await store.upsertGuildConfig(GUILD_B, { moderationChannelId: MOD_CHANNEL_B, adminRoleIds: ['555555555555555522'] });
      assert.equal((await store.getGuildConfig(GUILD_A)).moderationChannelId, MOD_CHANNEL_A);
      assert.equal((await store.getGuildConfig(GUILD_B)).moderationChannelId, MOD_CHANNEL_B);
      assert.deepEqual((await store.getGuildConfig(GUILD_A)).adminRoleIds, ['555555555555555511']);

      // Archivo en disco con IDs duplicados debe ser rechazado por assertValidDocument
      const dupDiskStore = new JsonStore({ dataDir: dir });
      const ideologiesPath = store.getFilePath('ideologies');
      const dupDoc = {
        schemaVersion: SCHEMA_VERSION,
        updatedAt: new Date().toISOString(),
        items: [patched, { ...patched, name: 'Second Name', normalizedName: 'second name' }],
      };
      await fs.writeFile(ideologiesPath, JSON.stringify(dupDoc, null, 2));
      await assert.rejects(() => dupDiskStore.initialize(), { code: 'DUPLICATE_ENTRY' });

      // schemaVersion incompatible, archivo vacio y JSON corrupto no se sobrescriben
      const badDir = await createIsolatedDir();
      try {
        const badStore = new JsonStore({ dataDir: badDir });
        await badStore.initialize();

        const pendingPath = badStore.getFilePath('pending');
        await fs.writeFile(pendingPath, JSON.stringify({ schemaVersion: 99, updatedAt: new Date().toISOString(), items: [] }));
        await assert.rejects(() => badStore.readStore('pending'), { code: 'SCHEMA_ERROR' });

        await fs.writeFile(pendingPath, '   ');
        await assert.rejects(() => badStore.readStore('pending'), { code: 'CORRUPT_FILE' });
        assert.equal(await fs.readFile(pendingPath, 'utf8'), '   ');

        await fs.writeFile(pendingPath, '{invalid-json');
        await assert.rejects(() => badStore.readStore('pending'), { code: 'CORRUPT_FILE' });
        assert.equal(await fs.readFile(pendingPath, 'utf8'), '{invalid-json');

        // Archivo ausente se recrea con esquema valido
        await fs.unlink(pendingPath);
        const recreated = await badStore.readStore('pending');
        assert.equal(recreated.schemaVersion, SCHEMA_VERSION);
        assert.deepEqual(recreated.items, []);
      } finally {
        await fs.rm(badDir, { recursive: true, force: true });
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('Concurrent writes, lock serialization, and atomic failure safety (PROMPT 9)', () => {
  it('serializes same-record, multi-record, multi-service writes and reads during write without data loss', async () => {
    const dir = await createIsolatedDir();
    try {
      const store = new JsonStore({ dataDir: dir });
      await store.initialize();

      const target = await store.addIdeology(makeIdeologyData('Concurrent Target'));

      // Dos modificaciones simultaneas sobre campos distintos del mismo registro
      await Promise.all([
        store.updateIdeology(target.id, { description: UPDATED_DESC }),
        store.updateIdeology(target.id, { roleColor: '#F59E0B' }),
      ]);
      const merged = await store.findIdeologyById(target.id);
      assert.equal(merged.description, UPDATED_DESC);
      assert.equal(merged.roleColor, '#F59E0B');

      // Modificaciones simultaneas de distintos registros + lecturas concurrentes + multiples almacenes
      const batchTasks = [];
      for (let i = 0; i < 15; i += 1) {
        batchTasks.push(store.addIdeology(makeIdeologyData(`Batch Ideology ${i}`, { roleColor: `#10B9${String(i).padStart(2, '0')}` })));
        batchTasks.push(store.addPending(makePendingData(`Batch Pending ${i}`, i % 2 === 0 ? GUILD_A : GUILD_B)));
        batchTasks.push(store.addJob({ type: 'evaluate_ideology', status: 'queued', payload: { i } }));
        batchTasks.push(store.addAuditLog({ guildId: GUILD_A, actorId: ADMIN_ID, action: `ACT_${i}`, targetType: 'test', targetId: String(i), details: { i } }));
        batchTasks.push(store.getAllIdeologies());
      }
      await Promise.all(batchTasks);

      assert.equal((await store.getAllIdeologies()).length, 16);
      assert.equal((await store.getAllPending()).length, 15);
      assert.equal((await store.getAllJobs()).length, 15);

      // Bloqueo secuencial estricto cuando una escritura esta en curso
      const order = [];
      const w1 = store.updateStore('ideologies', async (doc) => {
        order.push('w1-start');
        await new Promise((resolve) => setTimeout(resolve, 40));
        doc.items[0].statusExplanation = 'Updated by w1';
        order.push('w1-end');
      });
      const rDuring = store.readStore('ideologies').then((doc) => {
        order.push(`read:${doc.items[0].statusExplanation}`);
      });
      const w2 = store.updateStore('ideologies', async (doc) => {
        order.push('w2-start');
        assert.equal(doc.items[0].statusExplanation, 'Updated by w1');
        doc.items[0].statusExplanation = 'Updated by w2';
        order.push('w2-end');
      });
      await Promise.all([w1, rDuring, w2]);
      assert.deepEqual(order, ['w1-start', 'w1-end', 'read:Updated by w1', 'w2-start', 'w2-end']);

      // No deben quedar archivos temporales .tmp
      const files = await fs.readdir(dir);
      assert.equal(files.some((name) => name.endsWith('.tmp')), false);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('preserves original file and cleans temp files on temp-write and rename failures', async () => {
    const dir = await createIsolatedDir();
    const origOpen = fs.open;
    const origRename = fs.rename;

    try {
      const store = new JsonStore({ dataDir: dir });
      await store.initialize();
      const created = await store.addIdeology(makeIdeologyData('Durable Entry'));
      const ideologiesPath = store.getFilePath('ideologies');
      const snapshotBefore = await fs.readFile(ideologiesPath, 'utf8');

      // 1. Fallo al crear/abrir archivo temporal
      fs.open = async (targetPath, flags, mode) => {
        if (String(targetPath).endsWith('.tmp')) {
          const err = new Error('Simulated ENOSPC on temp file');
          err.code = 'ENOSPC';
          throw err;
        }
        return origOpen.call(fs, targetPath, flags, mode);
      };
      await assert.rejects(() => store.updateIdeology(created.id, { roleColor: '#000000' }), {
        code: 'ENOSPC',
      });
      fs.open = origOpen;

      assert.equal(await fs.readFile(ideologiesPath, 'utf8'), snapshotBefore);
      assert.equal(store.cache.has('ideologies'), false);

      // 2. Fallo durante fs.rename (reemplazo atomico del original)
      fs.rename = async (oldPath, newPath) => {
        if (String(newPath).endsWith('ideologies.json')) {
          const err = new Error('Simulated EIO on rename');
          err.code = 'EIO';
          throw err;
        }
        return origRename.call(fs, oldPath, newPath);
      };
      await assert.rejects(() => store.updateIdeology(created.id, { roleColor: '#111111' }), {
        code: 'EIO',
      });
      fs.rename = origRename;

      assert.equal(await fs.readFile(ideologiesPath, 'utf8'), snapshotBefore);
      const filesAfter = await fs.readdir(dir);
      assert.equal(filesAfter.some((name) => name.endsWith('.tmp')), false);
      assert.equal((await store.findIdeologyById(created.id)).roleColor, '#3B82F6');
    } finally {
      fs.open = origOpen;
      fs.rename = origRename;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('Multi-file operations and simulated process restart recovery (PROMPT 9)', () => {
  it('handles DM crash window, expired DM sessions, orphaned under_review pending, and multi-file moderation/delete/edit restarts', async () => {
    registerDeletionConfirmationHandlers();
    const dir = await createIsolatedDir();

    try {
      const store = new JsonStore({ dataDir: dir });
      await store.initialize();
      await store.upsertGuildConfig(GUILD_A, {
        moderationChannelId: MOD_CHANNEL_A,
        reactionChannelId: REACTION_CHANNEL_A,
        adminRoleIds: [],
      });

      const userDms = [];
      const mockUser = {
        id: USER_ID,
        bot: false,
        send: async (msg) => {
          userDms.push(String(msg));
          return { id: '777777777777777711' };
        },
      };

      // 1. Ventana de fallo en DM session: si onCreateSubmission falla, la sesion queda failed (no completed)
      const sessionStart = await startDmSession({
        userId: USER_ID,
        guildId: GUILD_A,
        ideologyName: 'Failing DM Proposal',
        context: { store, client: { users: { fetch: async () => mockUser } } },
      });
      await handleDmSessionMessage(
        { author: mockUser, guild: null, content: VALID_DESC, attachments: new Map() },
        {
          store,
          onCreateSubmission: async () => {
            throw new Error('DISK_FULL_ENQUEUE');
          },
        }
      );
      const failedDmJob = await store.findJobById(sessionStart.session.jobId);
      assert.equal(failedDmJob.status, 'failed');
      assert.ok(userDms.some((m) => m.includes('storage error')));
      await cancelDmSession(USER_ID, store);

      // 2. Sesion DM expirada offline se marca cancelled al reiniciar
      const expiredDm = await store.addJob({
        type: 'dm_create_session',
        status: 'processing',
        payload: {
          userId: USER_ID,
          guildId: GUILD_A,
          ideologyName: 'Expired Offline',
          mode: 'create_public',
          expiresAt: Date.now() - 5000,
        },
        maxAttempts: 1,
      });

      // 3. Confirmacion de borrado expirada offline cancela tambien el delete_ideology vinculado
      const delTarget = await store.addIdeology(makeIdeologyData('Delete Expire Target'));
      const orphanDeleteJob = await store.addJob({
        type: 'delete_ideology',
        status: 'queued',
        payload: {
          guildId: GUILD_A,
          actorId: ADMIN_ID,
          snapshot: {
            id: delTarget.id,
            name: delTarget.name,
            roleId: null,
            reactionMessageId: null,
            reactionChannelId: null,
            roleColor: delTarget.roleColor,
          },
          steps: { reactionMessage: 'pending', role: 'pending', database: 'pending', references: 'pending' },
          pendingCleanup: [],
        },
        maxAttempts: 3,
      });
      const expiredConfJob = await store.addJob({
        type: 'admin_confirmation',
        status: 'queued',
        payload: {
          guildId: GUILD_A,
          channelId: REACTION_CHANNEL_A,
          messageId: '666666666666666655',
          actorId: ADMIN_ID,
          actionType: 'delete_ideology',
          targetId: delTarget.id,
          metadata: { deleteJobId: orphanDeleteJob.id, ideologyName: delTarget.name },
          expiresAt: Date.now() - 5000,
        },
        maxAttempts: 1,
      });

      // 4. Propuesta pending atascada en under_review sin job activo -> vuelve a pending
      const stuckPending = await store.addPending(makePendingData('Stuck Under Review', GUILD_A, { status: 'under_review' }));

      // 5. moderation_approve interrumpida antes de deletePending -> crea ideologia, borra residuo pending y audita
      const approvePending = await store.addPending(makePendingData('Crash Approve', GUILD_A, { status: 'under_review' }));
      const approveJob = await store.addJob({
        type: 'moderation_approve',
        status: 'processing',
        attempts: 1,
        maxAttempts: 2,
        payload: { guildId: GUILD_A, actorId: ADMIN_ID, pendingSnapshot: structuredClone(approvePending) },
      });

      // 6. moderation_reject interrumpida antes de deletePending -> borra residuo pending, audita y marca completed
      const rejectPending = await store.addPending(makePendingData('Crash Reject', GUILD_A, { status: 'under_review' }));
      const rejectJob = await store.addJob({
        type: 'moderation_reject',
        status: 'processing',
        attempts: 1,
        maxAttempts: 2,
        payload: { guildId: GUILD_A, actorId: ADMIN_ID, pendingSnapshot: structuredClone(rejectPending) },
      });

      // 7. Eliminacion parcial donde BD ya se borro pero fallo limpieza de referencias en pending.json
      const refPending = await store.addPending({
        ...makePendingData('Matches Deleted Ideology', GUILD_A),
        analysisResult: {
          decision: 'Pending',
          matches: [{ id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', name: 'Gone', reason: 'Old match.' }],
        },
      });
      const partialRefDelJob = await store.addJob({
        type: 'delete_ideology',
        status: 'failed',
        attempts: 1,
        maxAttempts: 3,
        payload: {
          guildId: GUILD_A,
          actorId: ADMIN_ID,
          snapshot: {
            id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
            name: 'Gone',
            roleId: null,
            reactionMessageId: null,
            reactionChannelId: null,
            roleColor: '#64748B',
          },
          steps: {
            reactionMessage: 'missing',
            role: 'missing',
            database: 'deleted',
            references: 'failed',
          },
          pendingCleanup: ['related pending references'],
        },
      });

      // 8. Edicion interrumpida tras reinicio preserva roleId/roleColor/createdBy
      const editTarget = await store.addIdeology(
        makeIdeologyData('Restart Edit Target', {
          roleId: '555555555555555577',
          roleColor: '#8B5CF6',
        })
      );
      const interruptedEditJob = await store.addJob({
        type: 'edit_ideology',
        status: 'processing',
        attempts: 1,
        maxAttempts: 2,
        payload: {
          userId: ADMIN_ID,
          guildId: GUILD_A,
          ideologyId: editTarget.id,
          ideologyName: editTarget.name,
          rawDescription: UPDATED_DESC,
        },
      });

      // SIMULA REINICIO COMPLETO: nueva instancia JsonStore + nuevo createBotContext
      const restartedStore = new JsonStore({ dataDir: dir });
      await restartedStore.initialize();

      const fullPerms = new PermissionsBitField([
        PermissionFlagsBits.ManageRoles,
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.EmbedLinks,
        PermissionFlagsBits.AddReactions,
      ]);
      const mockGuild = {
        id: GUILD_A,
        members: {
          me: { permissions: fullPerms, roles: { highest: { position: 20, comparePositionTo: () => 10 } } },
          fetch: async () => ({
            id: ADMIN_ID,
            permissions: new PermissionsBitField([PermissionFlagsBits.Administrator]),
            roles: { cache: new Map() },
          }),
        },
        roles: { cache: new Map(), fetch: async () => null },
        channels: {
          cache: new Map([[REACTION_CHANNEL_A, { id: REACTION_CHANNEL_A, type: ChannelType.GuildText, isTextBased: () => true, permissionsFor: () => fullPerms }]]),
          fetch: async () => null,
        },
      };
      const restartCtx = createBotContext({
        config: {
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
        },
        store: restartedStore,
        commands: new Collection(),
        ollamaClient: new OllamaClient({
          baseUrl: 'http://127.0.0.1:11434/api',
          model: 'qwen3.5:4b',
          maxRetries: 0,
          queue: new TaskQueue({ concurrency: 1 }),
          fetchImpl: makeMockOllamaFetch(),
        }),
        webResearchClient: {
          researchIdeology: async () => ({ status: 'skipped_no_api_key', queriesExecuted: [], sources: [], warnings: [] }),
        },
      });
      restartCtx.client = {
        guilds: { cache: new Map([[GUILD_A, mockGuild]]), fetch: async () => mockGuild },
        users: { fetch: async () => null },
      };

      await restorePersistedDmSessions(restartCtx);
      await restorePendingConfirmations(restartCtx);
      await recoverIncompleteModerationJobs(restartCtx);
      await recoverIncompleteDeletions(restartCtx);
      const editScheduled = await recoverAdminQueuedJobs(restartCtx);

      // Verifica resultados tras reinicio
      assert.equal((await restartedStore.findJobById(expiredDm.id)).status, 'cancelled');
      assert.equal((await restartedStore.findJobById(expiredConfJob.id)).status, 'cancelled');
      assert.equal((await restartedStore.findJobById(orphanDeleteJob.id)).status, 'cancelled');
      assert.ok(await restartedStore.findIdeologyById(delTarget.id));

      assert.equal((await restartedStore.findPendingById(stuckPending.id)).status, 'pending');

      const approvedIdeo = await restartedStore.findIdeologyByName('Crash Approve');
      assert.ok(approvedIdeo);
      assert.equal(approvedIdeo.category, 'Left');
      assert.equal(await restartedStore.findPendingById(approvePending.id), null);
      assert.equal((await restartedStore.findJobById(approveJob.id)).payload.ideologyId, approvedIdeo.id);

      assert.equal(await restartedStore.findPendingById(rejectPending.id), null);
      assert.equal((await restartedStore.findJobById(rejectJob.id)).status, 'completed');

      const cleanedPending = await restartedStore.findPendingById(refPending.id);
      assert.deepEqual(cleanedPending.analysisResult.matches, []);
      assert.equal((await restartedStore.findJobById(partialRefDelJob.id)).status, 'completed');

      assert.equal(editScheduled, 1);
      // Espera a que termine el edit recuperado
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        const j = await restartedStore.findJobById(interruptedEditJob.id);
        if (j.status === 'completed') break;
        await new Promise((r) => setTimeout(r, 15));
      }
      const editedAfter = await restartedStore.findIdeologyById(editTarget.id);
      assert.equal(editedAfter.description, UPDATED_DESC);
      assert.equal(editedAfter.roleId, '555555555555555577');
      assert.equal(editedAfter.roleColor, '#8B5CF6');
      assert.equal(editedAfter.createdBy, ADMIN_ID);
      assert.equal(editedAfter.createdByAdmin, true);

      // Segundo reinicio: tareas finalizadas NO deben volver a ejecutarse ni duplicar nada
      assert.equal(await recoverQueuedEvaluationJobs(restartCtx), 0);
      assert.equal(await recoverAdminQueuedJobs(restartCtx), 0);
      assert.equal(await recoverIncompleteDeletions(restartCtx), 0);
      assert.equal(await recoverIncompleteModerationJobs(restartCtx), 0);

      // Proteccion de onCancel contra sobrescribir deleteJob ya en processing
      const activeDel = await restartedStore.addJob({
        type: 'delete_ideology',
        status: 'processing',
        attempts: 1,
        maxAttempts: 3,
        payload: { guildId: GUILD_A, actorId: ADMIN_ID, snapshot: { id: delTarget.id, name: delTarget.name } },
      });
      const lateMsg = { id: '666666666666666666', channelId: REACTION_CHANNEL_A, guild: mockGuild };
      await createReactionConfirmation({
        guildId: GUILD_A,
        channelId: REACTION_CHANNEL_A,
        messageId: lateMsg.id,
        actorId: ADMIN_ID,
        actionType: 'delete_ideology',
        targetId: delTarget.id,
        metadata: { deleteJobId: activeDel.id, ideologyName: delTarget.name },
        timeoutMs: 60_000,
        context: restartCtx,
      });
      await handleReactionAdd({ emoji: { name: '❌' }, message: lateMsg }, { id: ADMIN_ID, bot: false }, restartCtx);
      assert.equal((await restartedStore.findJobById(activeDel.id)).status, 'processing');

      // Verifica que executeDeleteJob es idempotente sobre jobs completed
      const completedDel = await restartedStore.findJobById(partialRefDelJob.id);
      const redo = await executeDeleteJob({ jobId: completedDel.id, guild: mockGuild, context: restartCtx });
      assert.equal(redo.alreadyCompleted, true);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PermissionFlagsBits, PermissionsBitField } from 'discord.js';
import listCommand from '../src/commands/public/list.js';
import {
  MAX_TXT_ATTACHMENT_BYTES,
  cancelDmSession,
  downloadTxtAttachment,
  handleDmSessionMessage,
  hasActiveDmSession,
  restorePersistedDmSessions,
  startCreateDmSession,
} from '../src/handlers/dm-session-handler.js';
import { TaskQueue, loadCommands } from '../src/handlers/interaction-handler.js';
import { buildPrefixCommandMap } from '../src/handlers/prefix-handler.js';
import {
  DESCRIPTION_MAX_LENGTH,
  enforceMaxDescriptionLength,
  normalizeDescription,
} from '../src/services/ai/description-normalizer.js';
import { getSortedIdeologies } from '../src/services/ideology-service.js';
import {
  ITEMS_PER_PAGE,
  buildListPagePayload,
  buildPageJumpModal,
  validatePageInput,
} from '../src/services/pagination-service.js';
import { handleIdeologyReactionAdd } from '../src/services/role-service.js';
import {
  initiateCreateFlow,
  recoverQueuedEvaluationJobs,
  submitIdeologyProposal,
} from '../src/services/submission-service.js';
import { JsonStore } from '../src/storage/json-store.js';

/**
 * Crea un directorio temporal aislado para almacenamiento de pruebas.
 */
async function createTempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'zyrev-pub-'));
}

/**
 * Construye un usuario simulado de Discord que registra todos los DMs enviados.
 */
function makeMockUser(id = '111111111111111111', { bot = false, dmClosed = false } = {}) {
  const sentDms = [];
  return {
    id,
    tag: `user-${id}`,
    bot,
    sentDms,
    async send(payload) {
      if (dmClosed) {
        const err = new Error('Cannot send messages to this user');
        err.code = 50007;
        throw err;
      }
      sentDms.push(payload);
      return { id: `dm-${sentDms.length}` };
    },
  };
}

/**
 * Construye un servidor simulado de Discord con roles y canales de texto configurables.
 */
function makeMockGuild({
  guildId = '222222222222222222',
  modChannelId = '333333333333333333',
  reactionChannelId = '444444444444444444',
  failRoleCreate = false,
  failChannelSend = false,
} = {}) {
  const fullPerms = new PermissionsBitField([
    PermissionFlagsBits.ManageRoles,
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.EmbedLinks,
    PermissionFlagsBits.AddReactions,
  ]);
  const createdRoles = [];
  const publishedMessages = [];
  const assignedRoles = [];
  const rolesCache = new Map();

  const makeChannel = (id) => ({
    id,
    permissionsFor: () => fullPerms,
    async send(payload) {
      if (failChannelSend) {
        throw new Error('Missing Access');
      }
      const msg = {
        id: `6666666666666666${String(publishedMessages.length + 10).padStart(2, '0')}`,
        channelId: id,
        payload,
        reactions: [],
        async react(emoji) {
          this.reactions.push(emoji);
        },
      };
      publishedMessages.push(msg);
      return msg;
    },
  });

  const channelsCache = new Map([
    [modChannelId, makeChannel(modChannelId)],
    [reactionChannelId, makeChannel(reactionChannelId)],
  ]);

  const guild = {
    id: guildId,
    createdRoles,
    publishedMessages,
    assignedRoles,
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
      async fetch(userId) {
        const isBot = userId.startsWith('999');
        return {
          id: userId,
          user: { id: userId, bot: isBot },
          roles: {
            cache: new Map(),
            async add(role) {
              assignedRoles.push({ userId, roleId: role.id });
              this.cache.set(role.id, role);
            },
          },
        };
      },
    },
    roles: {
      cache: rolesCache,
      async fetch(roleId) {
        return rolesCache.get(roleId) ?? null;
      },
      async create(options) {
        if (failRoleCreate) {
          throw new Error('Role limit reached');
        }
        const role = {
          id: `55555555555555555${createdRoles.length + 1}`,
          name: options.name,
          color: options.color,
          managed: false,
          position: 5,
        };
        createdRoles.push(role);
        rolesCache.set(role.id, role);
        return role;
      },
    },
    channels: {
      cache: channelsCache,
      async fetch(id) {
        return channelsCache.get(id) ?? null;
      },
    },
  };

  return guild;
}

describe('public command loader integration', () => {
  it('loads real /create and /list commands with matching prefix triggers', async () => {
    const loaded = await loadCommands();
    assert.ok(loaded.commands.has('create'));
    assert.ok(loaded.commands.has('list'));
    assert.equal(loaded.skipped.length, 0);

    const prefixMap = buildPrefixCommandMap(loaded.commands);
    assert.ok(prefixMap.has('create'));
    assert.ok(prefixMap.has('list'));
  });
});

describe('pagination-service & /list', () => {
  it('sorts alphabetically, shows 3 items per page, and validates page numbers', async () => {
    const dir = await createTempDir();
    try {
      const store = new JsonStore({ dataDir: dir });
      await store.initialize();

      const names = ['Syndicalism', 'Agrarianism', 'Mutualism', 'Georgism', 'Federalism'];
      for (const name of names) {
        await store.addIdeology({
          name,
          description: `Description for ${name}.`,
          existenceStatus: 'documented',
          statusExplanation: 'Verified.',
          sources: [],
          roleColor: '#3B82F6',
          createdBy: '111111111111111111',
          createdByAdmin: true,
        });
      }

      const sorted = await getSortedIdeologies(store);
      assert.deepEqual(
        sorted.map((i) => i.name),
        ['Agrarianism', 'Federalism', 'Georgism', 'Mutualism', 'Syndicalism']
      );

      assert.equal(ITEMS_PER_PAGE, 3);
      const page1 = buildListPagePayload({ ideologies: sorted, ownerId: '111111111111111111', requestedPage: 1 });
      assert.equal(page1.totalPages, 2);
      assert.equal(page1.embed.data.fields.length, 3);
      assert.equal(page1.components[0].components.length, 3);
      assert.equal(page1.components[0].components[0].data.disabled, true);
      assert.equal(page1.components[0].components[2].data.disabled, false);

      const page2 = buildListPagePayload({ ideologies: sorted, ownerId: '111111111111111111', requestedPage: 2 });
      assert.equal(page2.embed.data.fields.length, 2);
      assert.equal(page2.components[0].components[0].data.disabled, false);
      assert.equal(page2.components[0].components[2].data.disabled, true);

      const modal = buildPageJumpModal('111111111111111111', 2);
      assert.equal(modal.data.custom_id, 'list:modal:111111111111111111');

      assert.equal(validatePageInput('2', 2).valid, true);
      assert.equal(validatePageInput('0', 2).valid, false);
      assert.equal(validatePageInput('3', 2).valid, false);
      assert.equal(validatePageInput('abc', 2).valid, false);

      // Restriccion al autor del comando
      let deniedMsg = null;
      await listCommand.handleButton(
        {
          customId: 'list:next:111111111111111111:1',
          user: { id: '777777777777777777' },
          deferred: false,
          replied: false,
          async reply(payload) {
            deniedMsg = payload.content;
            this.replied = true;
          },
        },
        { store }
      );
      assert.ok(deniedMsg.includes('Only the user who ran this command'));
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('shows empty state cleanly when no ideologies are registered', () => {
    const empty = buildListPagePayload({ ideologies: [], ownerId: '111111111111111111', requestedPage: 1 });
    assert.equal(empty.totalItems, 0);
    assert.equal(empty.components.length, 0);
    assert.ok(empty.embed.data.description.includes('no approved ideologies'));
  });
});

describe('dm-session-handler', () => {
  it('validates .txt attachments strictly and blocks unsafe hosts or formats', async () => {
    const pdf = await downloadTxtAttachment({ name: 'idea.pdf', url: 'https://cdn.discordapp.com/a.pdf', size: 100 });
    assert.equal(pdf.ok, false);

    const huge = await downloadTxtAttachment({
      name: 'idea.txt',
      url: 'https://cdn.discordapp.com/a.txt',
      size: MAX_TXT_ATTACHMENT_BYTES + 1,
    });
    assert.equal(huge.ok, false);

    const badHost = await downloadTxtAttachment({
      name: 'idea.txt',
      url: 'https://evil.example.com/a.txt',
      size: 100,
    });
    assert.equal(badHost.ok, false);

    const valid = await downloadTxtAttachment(
      {
        name: 'idea.txt',
        url: 'https://cdn.discordapp.com/attachments/1/2/idea.txt',
        contentType: 'text/plain; charset=utf-8',
        size: 40,
      },
      async () => new Response('Detailed ideology description from file.')
    );
    assert.equal(valid.ok, true);
    assert.ok(valid.text.includes('Detailed ideology'));
  });

  it('prevents multiple concurrent sessions, supports cancel, and restores persisted sessions', async () => {
    const dir = await createTempDir();
    try {
      const store = new JsonStore({ dataDir: dir });
      await store.initialize();
      const context = { store, client: null };
      const user = makeMockUser('121212121212121212');

      const first = await startCreateDmSession({
        userId: user.id,
        guildId: '222222222222222222',
        ideologyName: 'Civic Ecology',
        context,
      });
      assert.equal(first.ok, true);
      assert.equal(hasActiveDmSession(user.id), true);

      const second = await startCreateDmSession({
        userId: user.id,
        guildId: '222222222222222222',
        ideologyName: 'Another One',
        context,
      });
      assert.equal(second.ok, false);

      // Rechaza multiples archivos adjuntos
      const multiHandled = await handleDmSessionMessage(
        {
          guild: null,
          author: user,
          content: '',
          attachments: new Map([
            ['1', { name: 'a.txt', url: 'https://cdn.discordapp.com/a.txt', size: 10 }],
            ['2', { name: 'b.txt', url: 'https://cdn.discordapp.com/b.txt', size: 10 }],
          ]),
        },
        context
      );
      assert.equal(multiHandled, true);
      assert.equal(hasActiveDmSession(user.id), true);

      // Cancela mediante "cancel"
      const cancelHandled = await handleDmSessionMessage(
        { guild: null, author: user, content: 'cancel', attachments: new Map() },
        context
      );
      assert.equal(cancelHandled, true);
      assert.equal(hasActiveDmSession(user.id), false);

      // Restauracion de sesion persistida tras reinicio simulado
      await store.addJob({
        type: 'dm_create_session',
        status: 'processing',
        payload: {
          userId: '343434343434343434',
          guildId: '222222222222222222',
          ideologyName: 'Solar Federalism',
          expiresAt: Date.now() + 60000,
          awaitingClarification: false,
          previousDraft: '',
        },
      });
      const restoredCount = await restorePersistedDmSessions(context);
      assert.equal(restoredCount, 1);
      assert.equal(hasActiveDmSession('343434343434343434'), true);
      await cancelDmSession('343434343434343434', store);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('description 250-500 enforcement', () => {
  it('enforces max 500 chars in JS and requests clarification for sparse inputs', async () => {
    const overlong = 'A'.repeat(600);
    const trimmed = enforceMaxDescriptionLength(overlong, DESCRIPTION_MAX_LENGTH);
    assert.ok(trimmed.text.length <= DESCRIPTION_MAX_LENGTH);
    assert.equal(trimmed.truncated, true);

    const shortRes = await normalizeDescription({
      name: 'Minimalism',
      description: 'Focus on less stuff.',
      ollamaClient: {
        chat: async () => ({
          content: JSON.stringify({
            descriptionFinal: 'Focus on less stuff.',
            normalization: 'unchanged',
            needsClarification: true,
            clarificationQuestion: 'Please clarify what political structures and principles it proposes.',
            warnings: [],
          }),
        }),
      },
      enforceLength: true,
    });
    assert.equal(shortRes.needsClarification, true);
    assert.ok(shortRes.clarificationQuestion.includes('political structures'));
  });
});

describe('submission-service & reaction roles', () => {
  const validDesc =
    'A political philosophy advocating federated local councils, transparent civic budgets, environmental stewardship, and participatory decision-making rooted in constitutional protections for individual liberties and minority representation across diverse municipalities.';

  it('requires moderation and reaction channels before starting /create', async () => {
    const dir = await createTempDir();
    try {
      const store = new JsonStore({ dataDir: dir });
      await store.initialize();
      const user = makeMockUser();

      const res = await initiateCreateFlow({
        user,
        guildId: '222222222222222222',
        ideologyName: 'Civic Municipalism',
        context: { store, client: null },
      });
      assert.equal(res.ok, false);
      assert.ok(res.message.includes('moderation channel'));
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('handles Accepted flow, persists IDs, assigns reaction role only to humans, and survives publication failure', async () => {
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
      const user = makeMockUser('111111111111111111');
      const client = {
        guilds: { cache: new Map([[guild.id, guild]]), fetch: async () => guild },
        users: { fetch: async () => user },
      };

      const context = {
        store,
        client,
        aiQueue: new TaskQueue({ concurrency: 1 }),
        ollamaClient: {
          chat: async () => ({
            content: JSON.stringify({
              descriptionFinal: validDesc,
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
            requiresEvaluationRetry: false,
            evaluation: {
              decision: 'Accepted',
              decisionReason: 'Clear and original ideology.',
              realityStatus: 'fictional',
              realityExplanation: 'Submitted as a fictional ideology.',
              descriptionFinal: validDesc,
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
            },
          }),
        },
      };

      const submitted = await submitIdeologyProposal({
        user,
        userId: user.id,
        guildId: guild.id,
        ideologyName: 'Orbital Civic Federation',
        rawDescription: validDesc,
        context,
      });
      await submitted.promise;

      const saved = await store.findIdeologyByName('Orbital Civic Federation');
      assert.ok(saved);
      assert.equal(saved.existenceStatus, 'fictional');
      assert.ok(saved.roleId);
      assert.ok(saved.reactionMessageId);
      assert.equal(guild.createdRoles.length, 1);
      assert.equal(guild.publishedMessages[0].reactions[0], '✅');
      assert.ok(user.sentDms.some((m) => String(m).includes('Accepted')));

      // Reaccion ✅ asigna rol a humano e ignora bots
      await handleIdeologyReactionAdd(
        { emoji: { name: '✅' }, message: { id: saved.reactionMessageId, guild } },
        { id: '999000000000000000', bot: true },
        context
      );
      assert.equal(guild.assignedRoles.length, 0);

      await handleIdeologyReactionAdd(
        { emoji: { name: '✅' }, message: { id: saved.reactionMessageId, guild } },
        { id: '888000000000000000', bot: false },
        context
      );
      assert.equal(guild.assignedRoles.length, 1);
      assert.equal(guild.assignedRoles[0].roleId, saved.roleId);

      // Si falla la creacion del rol y la publicacion, la ideologia NO se pierde
      const failingGuild = makeMockGuild({ failRoleCreate: true, failChannelSend: true });
      const failContext = {
        ...context,
        client: {
          guilds: { cache: new Map([[failingGuild.id, failingGuild]]), fetch: async () => failingGuild },
          users: { fetch: async () => user },
        },
      };
      const failSub = await submitIdeologyProposal({
        user,
        userId: user.id,
        guildId: failingGuild.id,
        ideologyName: 'Resilient Doctrine',
        rawDescription: validDesc,
        context: failContext,
      });
      await failSub.promise;
      const resilient = await store.findIdeologyByName('Resilient Doctrine');
      assert.ok(resilient);
      assert.equal(resilient.roleId, null);
      const jobAfterFail = await store.findJobById(failSub.jobId);
      assert.equal(jobAfterFail.status, 'failed');
      assert.equal(jobAfterFail.payload.recoverablePublication, true);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('handles Rejected and Pending flows properly and recovers queued jobs', async () => {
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
      const user = makeMockUser('111111111111111111');
      const client = {
        guilds: { cache: new Map([[guild.id, guild]]), fetch: async () => guild },
        users: { fetch: async () => user },
      };

      const baseOllama = {
        chat: async () => ({
          content: JSON.stringify({
            descriptionFinal: validDesc,
            normalization: 'unchanged',
            needsClarification: false,
            clarificationQuestion: null,
            warnings: [],
          }),
        }),
      };

      // Rejected
      const rejectCtx = {
        store,
        client,
        aiQueue: new TaskQueue({ concurrency: 1 }),
        ollamaClient: baseOllama,
        evaluator: {
          evaluate: async () => ({
            status: 'evaluated',
            evaluation: {
              decision: 'Rejected',
              decisionReason: 'Duplicate of existing ideology.',
              realityStatus: 'documented',
              realityExplanation: 'Matches existing entry.',
              descriptionFinal: validDesc,
              normalization: 'unchanged',
              duplicateAssessment: 'exact',
              matches: [],
              editorialChecks: {
                structure: 'pass',
                originality: 'fail',
                consistency: 'pass',
                serverRules: 'fail',
              },
              sources: [],
              roleColorHex: '#EF4444',
              warnings: [],
            },
          }),
        },
      };
      const rejSub = await submitIdeologyProposal({
        user,
        userId: user.id,
        guildId: guild.id,
        ideologyName: 'Copycat Idea',
        rawDescription: validDesc,
        context: rejectCtx,
      });
      await rejSub.promise;
      assert.equal(await store.findIdeologyByName('Copycat Idea'), null);
      assert.equal(guild.createdRoles.length, 0);
      assert.ok(user.sentDms.some((m) => String(m).includes('Rejected')));

      // Pending + recovery
      const pendingCtx = {
        ...rejectCtx,
        evaluator: {
          evaluate: async () => ({
            status: 'pending_evaluation',
            requiresEvaluationRetry: true,
            evaluation: {
              decision: 'Pending',
              decisionReason: 'Ollama temporarily unavailable.',
              realityStatus: 'unverified',
              realityExplanation: 'Queued for review.',
              descriptionFinal: validDesc,
              normalization: 'unchanged',
              duplicateAssessment: 'possible',
              matches: [],
              editorialChecks: {
                structure: 'uncertain',
                originality: 'uncertain',
                consistency: 'uncertain',
                serverRules: 'uncertain',
              },
              sources: [],
              roleColorHex: '#F59E0B',
              warnings: ['Local Ollama unavailable.'],
            },
          }),
        },
      };

      await store.addJob({
        type: 'evaluate_ideology',
        status: 'queued',
        payload: {
          userId: user.id,
          guildId: guild.id,
          ideologyName: 'Recovered Proposal',
          rawDescription: validDesc,
        },
      });
      const recoveredCount = await recoverQueuedEvaluationJobs(pendingCtx);
      assert.equal(recoveredCount, 1);

      // Espera a que la cola procese la tarea recuperada
      await new Promise((r) => setTimeout(r, 80));
      const pendingEntry = await store.findPendingByName('Recovered Proposal', guild.id);
      assert.ok(pendingEntry);
      assert.ok(pendingEntry.moderationMessageId);
      assert.equal(guild.publishedMessages.length, 1);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

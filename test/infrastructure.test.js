import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { Collection, PermissionFlagsBits, PermissionsBitField } from 'discord.js';
import {
  TaskQueue,
  handleInteraction,
  isExpiredInteractionError,
  loadCommands,
  safeDeferReply,
  safeRespond,
} from '../src/handlers/interaction-handler.js';
import {
  buildPrefixCommandMap,
  handlePrefixMessage,
  parsePrefixMessage,
} from '../src/handlers/prefix-handler.js';
import { createBotContext, createDiscordClient, handleReactionEvent } from '../src/index.js';
import { JsonStore, SCHEMA_VERSION } from '../src/storage/json-store.js';
import { canManageRole, checkBotPermissions, hasAdminPermission } from '../src/utils/admin-check.js';
import { formatError, redactSecrets } from '../src/utils/logger.js';
import {
  generateUuid,
  isValidHexColor,
  isValidUuid,
  normalizeName,
  validateEnvironment,
} from '../src/utils/validators.js';

/**
 * Crea un directorio temporal aislado para pruebas de almacenamiento.
 */
async function createTempDir(prefix = 'zyrev-test-') {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

describe('logger', () => {
  it('redacts active env secrets, Bearer headers, and Discord tokens', () => {
    const previousToken = process.env.DISCORD_TOKEN;
    const previousKey = process.env.OLLAMA_API_KEY;
    process.env.DISCORD_TOKEN = 'super-secret-discord-token-123456';
    process.env.OLLAMA_API_KEY = 'ollama-secret-key-987654';

    try {
      const redacted = redactSecrets(
        'Token=super-secret-discord-token-123456 Key=ollama-secret-key-987654 Authorization: Bearer abc.def.ghi'
      );
      assert.ok(!redacted.includes('super-secret-discord-token-123456'));
      assert.ok(!redacted.includes('ollama-secret-key-987654'));
      assert.ok(!redacted.includes('abc.def.ghi'));
      assert.ok(redacted.includes('[REDACTED]'));
    } finally {
      if (previousToken === undefined) delete process.env.DISCORD_TOKEN;
      else process.env.DISCORD_TOKEN = previousToken;
      if (previousKey === undefined) delete process.env.OLLAMA_API_KEY;
      else process.env.OLLAMA_API_KEY = previousKey;
    }
  });

  it('formats errors safely without leaking credentials', () => {
    const err = new Error('Request failed with api_key=mysecretvalue123');
    const formatted = formatError(err);
    assert.equal(formatted.name, 'Error');
    assert.ok(!formatted.message.includes('mysecretvalue123'));
  });
});

describe('validators', () => {
  it('normalizes ideology names consistently', () => {
    assert.equal(normalizeName('  Social   Demócracy '), 'social democracy');
    assert.equal(normalizeName('Anarcho-Syndicalism'), 'anarcho-syndicalism');
  });

  it('validates UUIDs and hex colors', () => {
    const id = generateUuid();
    assert.equal(isValidUuid(id), true);
    assert.equal(isValidUuid('not-a-uuid'), false);
    assert.equal(isValidHexColor('#3B82F6'), true);
    assert.equal(isValidHexColor('3B82F6'), false);
  });

  it('validates environment without leaking secret values', () => {
    const missing = validateEnvironment({
      requireDiscord: true,
      requireClientId: true,
      env: {},
    });
    assert.equal(missing.valid, false);
    assert.ok(missing.errors.some((e) => e.includes('DISCORD_TOKEN')));
    assert.ok(missing.errors.some((e) => e.includes('DISCORD_CLIENT_ID')));

    const valid = validateEnvironment({
      requireDiscord: true,
      requireClientId: true,
      env: {
        DISCORD_TOKEN: 'placeholder-token',
        DISCORD_CLIENT_ID: '123456789012345678',
        OLLAMA_LOCAL_URL: 'http://127.0.0.1:11434/api',
        OLLAMA_CLOUD_BASE_URL: 'https://ollama.com/api',
        OLLAMA_MODEL: 'qwen3.5:4b',
        OLLAMA_CONTEXT_LENGTH: '4096',
        PREFIX: '!',
      },
    });
    assert.equal(valid.valid, true);
    assert.equal(valid.config.ollamaContextLength, 4096);
    assert.equal(valid.config.hasOllamaApiKey, false);
  });
});

describe('JsonStore', () => {
  it('auto-creates all 5 JSON files with schemaVersion on initialize', async () => {
    const dir = await createTempDir();
    try {
      const store = new JsonStore({ dataDir: dir });
      await store.initialize();

      const expectedFiles = [
        'ideologies.json',
        'pending.json',
        'guild-config.json',
        'audit-log.json',
        'jobs.json',
      ];
      for (const file of expectedFiles) {
        const content = JSON.parse(await fs.readFile(path.join(dir, file), 'utf8'));
        assert.equal(content.schemaVersion, SCHEMA_VERSION);
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('performs CRUD, prevents duplicates, and leaves no temp files', async () => {
    const dir = await createTempDir();
    try {
      const store = new JsonStore({ dataDir: dir });
      await store.initialize();

      const created = await store.addIdeology({
        name: 'Social Democracy',
        description: 'A political, social, and economic philosophy.',
        existenceStatus: 'documented',
        statusExplanation: 'Widely documented in political science literature.',
        sources: [{ title: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Social_democracy' }],
        roleColor: '#E11D48',
        roleId: '123456789012345678',
        reactionMessageId: null,
        reactionChannelId: null,
        createdBy: '111111111111111111',
        createdByAdmin: true,
      });

      assert.equal(isValidUuid(created.id), true);

      // Busqueda por UUID y por nombre con distinta capitalizacion/acentos
      assert.equal((await store.findIdeologyById(created.id)).id, created.id);
      assert.equal((await store.findIdeologyByName('  social   demócracy ')).id, created.id);
      assert.equal((await store.findIdeologyByIdOrName(created.id)).id, created.id);

      // Duplicado rechazado
      await assert.rejects(
        () =>
          store.addIdeology({
            name: 'social democracy',
            description: 'Duplicate entry.',
            existenceStatus: 'documented',
            statusExplanation: 'Duplicate.',
            sources: [],
            roleColor: '#000000',
            createdBy: '111111111111111111',
            createdByAdmin: false,
          }),
        (err) => err.code === 'DUPLICATE_ENTRY'
      );

      // Actualizacion y eliminacion
      const updated = await store.updateIdeology(created.id, { roleColor: '#2563EB' });
      assert.equal(updated.roleColor, '#2563EB');

      const removed = await store.deleteIdeology(created.id);
      assert.equal(removed.id, created.id);
      assert.equal(await store.findIdeologyById(created.id), null);

      // Sin archivos temporales residuales
      const entries = await fs.readdir(dir);
      assert.ok(entries.every((name) => !name.endsWith('.tmp')));
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('serializes concurrent writes without losing data', async () => {
    const dir = await createTempDir();
    try {
      const store = new JsonStore({ dataDir: dir });
      await store.initialize();

      const total = 25;
      await Promise.all(
        Array.from({ length: total }, (_, idx) =>
          store.addIdeology({
            name: `Ideology ${idx}`,
            description: `Description ${idx}`,
            existenceStatus: 'unverified',
            statusExplanation: 'Pending verification.',
            sources: [],
            roleColor: '#10B981',
            createdBy: '111111111111111111',
            createdByAdmin: false,
          })
        )
      );

      const all = await store.getAllIdeologies();
      assert.equal(all.length, total);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('separates pending proposals from recoverable persistent jobs and bounds audit logs', async () => {
    const dir = await createTempDir();
    try {
      const store = new JsonStore({ dataDir: dir, maxAuditEntries: 3 });
      await store.initialize();

      const pending = await store.addPending({
        guildId: '222222222222222222',
        ideology: {
          name: 'Solarpunk Agrarianism',
          description: 'Ecological decentralized community movement.',
          existenceStatus: 'online_only',
          statusExplanation: 'Mainly online communities.',
          roleColor: '#22C55E',
        },
        authorId: '111111111111111111',
        analysisResult: { confidence: 0.72 },
        reviewReasons: ['Limited academic sources'],
        sources: [],
      });
      assert.equal(pending.status, 'pending');

      const jobQueued = await store.addJob({
        type: 'evaluate_ideology',
        status: 'queued',
        payload: { pendingId: pending.id, guildId: '222222222222222222' },
      });
      const jobDone = await store.addJob({
        type: 'evaluate_ideology',
        status: 'completed',
        payload: { pendingId: pending.id },
      });
      assert.notEqual(jobQueued.id, jobDone.id);

      const recoverable = await store.getRecoverableJobs();
      assert.equal(recoverable.length, 1);
      assert.equal(recoverable[0].id, jobQueued.id);

      // Verifica limite de retencion de auditoria
      for (let i = 0; i < 5; i++) {
        await store.addAuditLog({
          guildId: '222222222222222222',
          actorId: '111111111111111111',
          action: `ACTION_${i}`,
          targetType: 'ideology',
          targetId: null,
          details: { step: i },
        });
      }
      const logs = await store.getAuditLogs();
      assert.equal(logs.length, 3);
      assert.equal(logs[0].action, 'ACTION_4');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects corrupted JSON files instead of silently overwriting them', async () => {
    const dir = await createTempDir();
    try {
      await fs.writeFile(path.join(dir, 'ideologies.json'), '{not-valid-json', 'utf8');
      const store = new JsonStore({ dataDir: dir });
      await assert.rejects(() => store.initialize(), (err) => err.code === 'CORRUPT_FILE');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('verifies real repository data/ JSON files match the schema and preloaded catalog', async () => {
    const repoStore = new JsonStore();
    await repoStore.initialize();

    const ideologies = await repoStore.getAllIdeologies();
    assert.equal(ideologies.length, 31);
    assert.equal(ideologies.filter((item) => item.entryType === 'compass').length, 6);
    assert.equal(ideologies.filter((item) => item.entryType === 'ideology').length, 19);
    assert.equal(ideologies.filter((item) => item.entryType === 'belief').length, 6);
    assert.equal(new Set(ideologies.map((item) => item.id)).size, 31);
    assert.equal(new Set(ideologies.map((item) => item.normalizedName)).size, 31);
    assert.equal(new Set(ideologies.map((item) => item.roleColor)).size, 31);
    assert.ok(ideologies.every((item) => typeof item.category === 'string' && item.category.length > 0));
    assert.ok(ideologies.every((item) => isValidUuid(item.id)));

    assert.deepEqual(await repoStore.getAllPending(), []);
    assert.deepEqual(await repoStore.getAllGuildConfigs(), {});
    assert.deepEqual(await repoStore.getAuditLogs(), []);
    assert.deepEqual(await repoStore.getAllJobs(), []);
  });

  it('preserves and normalizes optional category and entryType metadata on add and update', async () => {
    const dir = await createTempDir();
    try {
      const store = new JsonStore({ dataDir: dir });
      await store.initialize();

      const added = await store.addIdeology({
        name: 'Civic Ecology',
        category: '  Center  ',
        entryType: 'ideology',
        description: 'Balances ecological policy with democratic civic institutions.',
        existenceStatus: 'documented',
        statusExplanation: 'Test entry.',
        sources: [],
        roleColor: '#14B8A6',
        createdBy: 'system',
        createdByAdmin: true,
      });
      assert.equal(added.category, 'Center');
      assert.equal(added.entryType, 'ideology');

      const cleared = await store.updateIdeology(added.id, { category: '   ' });
      assert.equal(cleared.category, null);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('admin-check', () => {
  const guildConfig = { adminRoleIds: ['999999999999999999'] };

  it('allows Administrator, ManageGuild, or configured admin role', () => {
    const adminMember = {
      permissions: new PermissionsBitField([PermissionFlagsBits.Administrator]),
      roles: { cache: new Map() },
    };
    const manageMember = {
      permissions: new PermissionsBitField([PermissionFlagsBits.ManageGuild]),
      roles: { cache: new Map() },
    };
    const roleMember = {
      permissions: new PermissionsBitField([]),
      roles: { cache: new Map([['999999999999999999', {}]]) },
    };
    const regularMember = {
      permissions: new PermissionsBitField([PermissionFlagsBits.SendMessages]),
      roles: { cache: new Map() },
    };

    assert.equal(hasAdminPermission({ member: adminMember, guildConfig }).allowed, true);
    assert.equal(hasAdminPermission({ member: manageMember, guildConfig }).allowed, true);
    assert.equal(hasAdminPermission({ member: roleMember, guildConfig }).allowed, true);
    assert.equal(hasAdminPermission({ member: regularMember, guildConfig }).allowed, false);
  });

  it('checks effective bot permissions and role hierarchy', () => {
    const fullPerms = new PermissionsBitField([
      PermissionFlagsBits.ManageRoles,
      PermissionFlagsBits.SendMessages,
      PermissionFlagsBits.EmbedLinks,
      PermissionFlagsBits.AddReactions,
    ]);
    const guild = {
      id: '100000000000000000',
      members: {
        me: {
          permissions: fullPerms,
          roles: {
            highest: {
              position: 10,
              comparePositionTo: (other) => 10 - other.position,
            },
          },
        },
      },
    };

    assert.equal(checkBotPermissions(guild).ok, true);
    assert.equal(
      canManageRole(guild, { id: '200000000000000000', name: 'Lower', managed: false, position: 5 }).ok,
      true
    );
    assert.equal(
      canManageRole(guild, { id: '300000000000000000', name: 'Higher', managed: false, position: 12 }).ok,
      false
    );
    assert.equal(
      canManageRole(guild, { id: '400000000000000000', name: 'Managed', managed: true, position: 2 }).ok,
      false
    );
  });
});

describe('interaction-handler & TaskQueue', () => {
  it('executes queued tasks sequentially with concurrency 1', async () => {
    const queue = new TaskQueue({ concurrency: 1 });
    let active = 0;
    let maxActive = 0;
    const order = [];

    const makeTask = (id, delayMs) =>
      queue.enqueue(async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        order.push(`start:${id}`);
        await new Promise((r) => setTimeout(r, delayMs));
        order.push(`end:${id}`);
        active -= 1;
        return id;
      }, `task-${id}`);

    const results = await Promise.all([makeTask(1, 20), makeTask(2, 5), makeTask(3, 5)]);
    assert.deepEqual(results, [1, 2, 3]);
    assert.equal(maxActive, 1);
    assert.deepEqual(order, ['start:1', 'end:1', 'start:2', 'end:2', 'start:3', 'end:3']);
  });

  it('detects expired interaction errors and avoids double replies', async () => {
    assert.equal(isExpiredInteractionError({ code: 10062 }), true);
    assert.equal(isExpiredInteractionError({ code: 40060 }), true);
    assert.equal(isExpiredInteractionError({ code: 50013 }), false);

    const calls = [];
    const interaction = {
      id: 'i1',
      deferred: false,
      replied: false,
      async deferReply(opts) {
        calls.push(['deferReply', opts]);
        this.deferred = true;
      },
      async editReply(payload) {
        calls.push(['editReply', payload]);
      },
      async reply(payload) {
        calls.push(['reply', payload]);
        this.replied = true;
      },
      async followUp(payload) {
        calls.push(['followUp', payload]);
      },
    };

    await safeDeferReply(interaction, { ephemeral: true });
    await safeRespond(interaction, 'Done!');
    assert.equal(calls.length, 2);
    assert.equal(calls[0][0], 'deferReply');
    assert.equal(calls[1][0], 'editReply');
  });

  it('loads modular commands safely even when command directories are absent', async () => {
    const emptyDir = await createTempDir();
    try {
      const result = await loadCommands(emptyDir);
      assert.equal(result.loadedCount, 0);
      assert.deepEqual(result.skipped, []);
    } finally {
      await fs.rm(emptyDir, { recursive: true, force: true });
    }
  });

  it('routes slash, button, and modal interactions and enforces admin checks', async () => {
    const dir = await createTempDir();
    try {
      const store = new JsonStore({ dataDir: dir });
      await store.initialize();

      const executed = [];
      const commands = new Collection();
      commands.set('create-admin', {
        data: { name: 'create-admin' },
        adminOnly: true,
        checkBotPermissions: false,
        async execute() {
          executed.push('slash:create-admin');
        },
        async handleButton() {
          executed.push('button:create-admin');
        },
        async handleModal() {
          executed.push('modal:create-admin');
        },
      });

      const context = createBotContext({ config: { prefix: '!' }, store, commands });

      // Usuario sin permisos rechazado
      let deniedReply = null;
      await handleInteraction(
        {
          id: '1',
          isChatInputCommand: () => true,
          isAutocomplete: () => false,
          isButton: () => false,
          isModalSubmit: () => false,
          isStringSelectMenu: () => false,
          isRepliable: () => true,
          inGuild: () => true,
          guildId: '222222222222222222',
          commandName: 'create-admin',
          member: { permissions: new PermissionsBitField([]), roles: { cache: new Map() } },
          deferred: false,
          replied: false,
          async reply(payload) {
            deniedReply = payload.content;
            this.replied = true;
          },
        },
        context
      );
      assert.ok(deniedReply.includes('Administrator'));
      assert.equal(executed.length, 0);

      // Administrador permitido
      await handleInteraction(
        {
          id: '2',
          isChatInputCommand: () => true,
          isAutocomplete: () => false,
          isButton: () => false,
          isModalSubmit: () => false,
          isStringSelectMenu: () => false,
          isRepliable: () => true,
          inGuild: () => true,
          guildId: '222222222222222222',
          commandName: 'create-admin',
          member: { permissions: new PermissionsBitField([PermissionFlagsBits.Administrator]), roles: { cache: new Map() } },
          deferred: false,
          replied: false,
        },
        context
      );

      // Boton y modal enrutados por prefijo customId
      await handleInteraction(
        {
          id: '3',
          isChatInputCommand: () => false,
          isAutocomplete: () => false,
          isButton: () => true,
          isModalSubmit: () => false,
          isStringSelectMenu: () => false,
          isRepliable: () => true,
          customId: 'create-admin:approve:123',
        },
        context
      );
      await handleInteraction(
        {
          id: '4',
          isChatInputCommand: () => false,
          isAutocomplete: () => false,
          isButton: () => false,
          isModalSubmit: () => true,
          isStringSelectMenu: () => false,
          isRepliable: () => true,
          customId: 'create-admin:modal:123',
        },
        context
      );

      assert.deepEqual(executed, ['slash:create-admin', 'button:create-admin', 'modal:create-admin']);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('prefix-handler & client partials', () => {
  it('parses prefix messages and maps hyphenless aliases', () => {
    const parsed = parsePrefixMessage('!createadmin Social Democracy', '!');
    assert.deepEqual(parsed, {
      commandName: 'createadmin',
      args: ['Social', 'Democracy'],
      rawArgs: 'Social Democracy',
    });

    const commands = new Collection();
    commands.set('create-admin', {
      data: { name: 'create-admin' },
      execute: async () => {},
      executePrefix: async () => {},
    });
    const map = buildPrefixCommandMap(commands);
    assert.ok(map.has('create-admin'));
    assert.ok(map.has('createadmin'));
  });

  it('executes prefix commands in guilds and ignores bots', async () => {
    const dir = await createTempDir();
    try {
      const store = new JsonStore({ dataDir: dir });
      await store.initialize();

      const seen = [];
      const commands = new Collection();
      commands.set('list', {
        data: { name: 'list' },
        checkBotPermissions: false,
        async execute() {},
        async executePrefix(_msg, args, ctx) {
          seen.push({ args, rawArgs: ctx.rawArgs, prefix: ctx.prefix });
        },
      });
      const context = createBotContext({ config: { prefix: '!' }, store, commands });

      await handlePrefixMessage(
        {
          id: 'm-bot',
          partial: false,
          author: { bot: true, id: '1' },
          content: '!list',
          guild: {},
          guildId: '222222222222222222',
        },
        context
      );
      assert.equal(seen.length, 0);

      await handlePrefixMessage(
        {
          id: 'm-user',
          partial: false,
          author: { bot: false, id: '2' },
          content: '!list page 2',
          guild: {},
          guildId: '222222222222222222',
        },
        context
      );
      assert.deepEqual(seen, [{ args: ['page', '2'], rawArgs: 'page 2', prefix: '!' }]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('creates Discord client with required intents/partials and fetches reaction partials', async () => {
    const client = createDiscordClient();
    try {
      assert.ok(client.options.intents);
      assert.ok(Array.isArray(client.options.partials));
      assert.ok(client.options.partials.length >= 3);

      let fetchedUser = false;
      let fetchedReaction = false;
      let fetchedMessage = false;
      let handled = false;

      const context = {
        reactionHandlers: {
          onAdd: async () => {
            handled = true;
          },
          onRemove: null,
        },
      };

      await handleReactionEvent(
        {
          partial: true,
          emoji: { name: '👍' },
          message: {
            partial: true,
            id: 'msg-1',
            async fetch() {
              fetchedMessage = true;
              this.partial = false;
            },
          },
          async fetch() {
            fetchedReaction = true;
            this.partial = false;
            return this;
          },
        },
        {
          partial: true,
          id: 'user-1',
          bot: false,
          async fetch() {
            fetchedUser = true;
            this.partial = false;
            return this;
          },
        },
        'add',
        context
      );

      assert.equal(fetchedUser, true);
      assert.equal(fetchedReaction, true);
      assert.equal(fetchedMessage, true);
      assert.equal(handled, true);
    } finally {
      client.destroy();
    }
  });
});

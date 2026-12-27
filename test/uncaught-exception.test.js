import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import { Events } from 'discord.js';
import {
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  createShutdownController,
  registerClientEvents,
} from '../src/index.js';
import { logger } from '../src/utils/logger.js';

const execFileAsync = promisify(execFile);

function createMockClient({ destroyImpl = async () => {} } = {}) {
  const emitter = new EventEmitter();
  let destroyCalls = 0;
  emitter.destroy = async () => {
    destroyCalls += 1;
    return destroyImpl();
  };
  emitter.getDestroyCalls = () => destroyCalls;
  return emitter;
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

describe('Safe uncaughtException & controlled shutdown (PROMPT 14)', () => {
  it('logs the error, stops accepting events immediately, destroys client, and exits non-zero', async () => {
    const client = createMockClient();
    const context = {
      config: { prefix: '!', ollamaModel: 'qwen3.5:4b', ollamaContextLength: 4096 },
      commands: new Map(),
      prefixCommands: new Map(),
    };
    let handledInteractions = 0;
    client.on(Events.InteractionCreate, () => {
      handledInteractions += 1;
    });
    client.on(Events.MessageCreate, () => {
      handledInteractions += 1;
    });
    client.on(Events.Error, () => {});
    registerClientEvents(client, context);

    const log = createMemoryLogger();
    const exitCodes = [];
    const controller = createShutdownController({
      client,
      context,
      log,
      exit: (code) => exitCodes.push(code),
      timeoutMs: 1000,
    });

    const fatalError = new Error('Simulated fatal invariant violation');
    const code = await controller.handleUncaughtException(fatalError, 'uncaughtException');

    assert.equal(code, 1);
    assert.deepEqual(exitCodes, [1]);
    assert.equal(controller.isShuttingDown(), true);
    assert.equal(context.shuttingDown, true);
    assert.equal(client.getDestroyCalls(), 1);
    // Listeners de comandos retirados de forma sincrona, pero Error permanece para evitar throws en destroy
    assert.equal(client.listenerCount(Events.InteractionCreate), 0);
    assert.equal(client.listenerCount(Events.MessageCreate), 0);
    assert.equal(client.listenerCount(Events.MessageReactionAdd), 0);
    assert.equal(client.listenerCount(Events.MessageReactionRemove), 0);
    assert.equal(client.listenerCount(Events.Error), 2);

    // Emision posterior no dispara logica de comandos
    client.emit(Events.InteractionCreate, {});
    client.emit(Events.MessageCreate, {});
    assert.equal(handledInteractions, 0);

    assert.ok(log.entries.some((e) => e.level === 'error' && e.meta?.error === fatalError));
  });

  it('keeps exit code 0 on clean SIGTERM and is idempotent across duplicate signals/errors', async () => {
    const cleanClient = createMockClient();
    const cleanLog = createMemoryLogger();
    const cleanExits = [];
    const cleanController = createShutdownController({
      client: cleanClient,
      context: {},
      log: cleanLog,
      exit: (code) => cleanExits.push(code),
    });

    const [c1, c2] = await Promise.all([
      cleanController.shutdown('SIGTERM', { exitCode: 0 }),
      cleanController.shutdown('SIGINT', { exitCode: 0 }),
    ]);
    assert.equal(c1, 0);
    assert.equal(c2, 0);
    assert.equal(cleanClient.getDestroyCalls(), 1);
    assert.deepEqual(cleanExits, [0]);

    // Si llega uncaughtException mientras habia un cierre limpio en curso, el codigo final pasa a 1
    let releaseDestroy;
    const racingClient = createMockClient({
      destroyImpl: () =>
        new Promise((resolve) => {
          releaseDestroy = resolve;
        }),
    });
    const racingLog = createMemoryLogger();
    const racingExits = [];
    const racingController = createShutdownController({
      client: racingClient,
      context: {},
      log: racingLog,
      exit: (code) => racingExits.push(code),
      timeoutMs: 1000,
    });

    const pSig = racingController.shutdown('SIGTERM', { exitCode: 0 });
    const pErr = racingController.handleUncaughtException(new Error('Boom during SIGTERM'));
    const pErr2 = racingController.handleUncaughtException(new Error('Second boom during shutdown'));
    assert.equal(pSig, pErr);
    assert.equal(pErr, pErr2);

    await new Promise((r) => setImmediate(r));
    releaseDestroy();
    assert.equal(await pSig, 1);
    assert.equal(racingClient.getDestroyCalls(), 1);
    assert.deepEqual(racingExits, [1]);
  });

  it('forces non-zero exit when shutdown times out and avoids duplicate exit calls', async () => {
    let releaseDestroy;
    const stuckClient = createMockClient({
      destroyImpl: () =>
        new Promise((resolve) => {
          releaseDestroy = resolve;
        }),
    });
    const log = createMemoryLogger();
    const exitCodes = [];
    const controller = createShutdownController({
      client: stuckClient,
      context: {},
      log,
      exit: (code) => exitCodes.push(code),
      timeoutMs: 40,
    });

    assert.ok(DEFAULT_SHUTDOWN_TIMEOUT_MS < 20000);

    const code = await controller.shutdown('SIGTERM', { exitCode: 0 });
    assert.equal(code, 1);
    assert.deepEqual(exitCodes, [1]);
    assert.ok(log.entries.some((e) => e.level === 'error' && /timed out/i.test(e.message)));

    // Aunque destroy resuelva tarde, exit no debe ejecutarse dos veces
    releaseDestroy();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(exitCodes, [1]);
  });

  it('contains errors thrown by destroy, removeAllListeners, and logger without infinite loops', async () => {
    const hostileClient = {
      removeAllListeners() {
        throw new Error('Listener detach error');
      },
      destroy() {
        throw new Error('Synchronous destroy failure');
      },
    };
    const throwingLogger = {
      info() {
        throw new Error('Logger info failure');
      },
      warn() {
        throw new Error('Logger warn failure');
      },
      error() {
        throw new Error('Logger error failure');
      },
    };
    const exitCodes = [];
    const controller = createShutdownController({
      client: hostileClient,
      context: {},
      log: throwingLogger,
      exit: (code) => exitCodes.push(code),
      timeoutMs: 500,
    });

    const code = await controller.handleUncaughtException(new Error('Primary failure'));
    assert.equal(code, 1);
    assert.deepEqual(exitCodes, [1]);
  });

  it('redacts secrets via real logger and exits with code 1 in an isolated child process', async () => {
    const fakeDiscord = 'fake-discord-secret-uncaught-12345';
    const fakeOllama = 'fake-ollama-secret-uncaught-67890';
    const script = `
      import { createShutdownController } from './src/index.js';
      const controller = createShutdownController({
        client: { removeAllListeners() {}, async destroy() {} },
        context: {},
        timeoutMs: 500,
      });
      process.on('uncaughtException', (err, origin) => {
        void controller.handleUncaughtException(err, origin);
      });
      setImmediate(() => {
        throw new Error('Fatal crash with ${fakeDiscord} and ${fakeOllama} and Bearer abc.def.ghi');
      });
    `;

    // Verifica redaccion directa con logger real sin lanzar en el runner principal
    const stderrLines = [];
    const origError = console.error;
    const prevDiscord = process.env.DISCORD_TOKEN;
    const prevOllama = process.env.OLLAMA_API_KEY;
    process.env.DISCORD_TOKEN = fakeDiscord;
    process.env.OLLAMA_API_KEY = fakeOllama;
    console.error = (...args) => stderrLines.push(args.join(' '));
    try {
      const exits = [];
      const ctrl = createShutdownController({
        client: createMockClient(),
        context: {},
        log: logger,
        exit: (code) => exits.push(code),
      });
      await ctrl.handleUncaughtException(
        new Error(`Secret leak ${fakeDiscord} ${fakeOllama} Bearer abc.def.ghi`)
      );
      assert.deepEqual(exits, [1]);
      const joined = stderrLines.join('\n');
      assert.ok(!joined.includes(fakeDiscord));
      assert.ok(!joined.includes(fakeOllama));
      assert.ok(!joined.includes('abc.def.ghi'));
      assert.ok(joined.includes('[REDACTED]'));
    } finally {
      console.error = origError;
      if (prevDiscord === undefined) delete process.env.DISCORD_TOKEN;
      else process.env.DISCORD_TOKEN = prevDiscord;
      if (prevOllama === undefined) delete process.env.OLLAMA_API_KEY;
      else process.env.OLLAMA_API_KEY = prevOllama;
    }

    // Subproceso aislado real comprobando codigo de salida 1 y redaccion en stderr
    let childExitCode = 0;
    let childStderr = '';
    try {
      await execFileAsync(process.execPath, ['--input-type=module', '-e', script], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          DISCORD_TOKEN: fakeDiscord,
          OLLAMA_API_KEY: fakeOllama,
        },
        timeout: 5000,
      });
    } catch (error) {
      childExitCode = error.code;
      childStderr = error.stderr || '';
    }

    assert.equal(childExitCode, 1);
    assert.ok(!childStderr.includes(fakeDiscord));
    assert.ok(!childStderr.includes(fakeOllama));
    assert.ok(!childStderr.includes('abc.def.ghi'));
    assert.ok(childStderr.includes('Uncaught exception detected'));
  });
});

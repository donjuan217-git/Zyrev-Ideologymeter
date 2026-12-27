import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const BACKUP_FILES = [
  'ideologies.json',
  'pending.json',
  'guild-config.json',
  'audit-log.json',
  'jobs.json',
];

async function makeTempRoot() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'zyrev-restore-sha-'));
}

async function seedDataDir(dir, marker) {
  await fs.mkdir(dir, { recursive: true });
  const now = new Date().toISOString();
  const docs = {
    'ideologies.json': { schemaVersion: 1, updatedAt: now, items: [{ id: marker }] },
    'pending.json': { schemaVersion: 1, updatedAt: now, items: [] },
    'guild-config.json': { schemaVersion: 1, updatedAt: now, guilds: {} },
    'audit-log.json': { schemaVersion: 1, updatedAt: now, items: [] },
    'jobs.json': { schemaVersion: 1, updatedAt: now, items: [] },
  };
  for (const [name, content] of Object.entries(docs)) {
    const filePath = path.join(dir, name);
    await fs.writeFile(filePath, `${JSON.stringify(content, null, 2)}\n`, { mode: 0o600 });
  }
}

async function snapshotDir(dir) {
  const names = (await fs.readdir(dir)).sort();
  const snap = {};
  for (const name of names) {
    snap[name] = await fs.readFile(path.join(dir, name), 'utf8');
  }
  return snap;
}

async function runRestore(archivePath, env) {
  try {
    const { stdout, stderr } = await execFileAsync('bash', ['deploy/restore-data.sh', archivePath], {
      cwd: process.cwd(),
      env,
    });
    return { ok: true, code: 0, stdout, stderr };
  } catch (error) {
    return {
      ok: false,
      code: error.code ?? 1,
      stdout: error.stdout || '',
      stderr: error.stderr || '',
    };
  }
}

describe('Mandatory SHA-256 backup restoration verification (PROMPT 16)', () => {
  it('accepts valid format produced by backup-data.sh and restores files with mode 600', async () => {
    const root = await makeTempRoot();
    try {
      const dataDir = path.join(root, 'data');
      const backupDir = path.join(root, 'backups');
      const env = { ...process.env, DATA_DIR: dataDir, BACKUP_DIR: backupDir };

      await seedDataDir(dataDir, 'original-marker');
      await execFileAsync('bash', ['deploy/backup-data.sh'], { cwd: process.cwd(), env });

      const archiveName = (await fs.readdir(backupDir)).find((f) => f.endsWith('.tar.gz'));
      assert.ok(archiveName);
      const archivePath = path.join(backupDir, archiveName);
      const checksumContent = await fs.readFile(`${archivePath}.sha256`, 'utf8');
      assert.match(checksumContent, new RegExp(`^[0-9a-f]{64}  ${archiveName.replaceAll('.', '\\.')}\\n$`));

      // Modifica data/ y restaura desde la copia valida
      await seedDataDir(dataDir, 'modified-after-backup');
      const res = await runRestore(archivePath, env);
      assert.equal(res.ok, true, res.stderr);

      const restored = JSON.parse(await fs.readFile(path.join(dataDir, 'ideologies.json'), 'utf8'));
      assert.equal(restored.items[0].id, 'original-marker');

      for (const name of BACKUP_FILES) {
        const st = await fs.stat(path.join(dataDir, name));
        assert.equal(st.mode & 0o777, 0o600);
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('rejects missing, empty, malformed, mismatched-name, injection, NUL/CRLF, and symlink checksums without touching data/', async () => {
    const root = await makeTempRoot();
    try {
      const sourceData = path.join(root, 'source-data');
      const targetData = path.join(root, 'target-data');
      const backupDir = path.join(root, 'backups');
      const sourceEnv = { ...process.env, DATA_DIR: sourceData, BACKUP_DIR: backupDir };
      const targetEnv = { ...process.env, DATA_DIR: targetData, BACKUP_DIR: path.join(root, 'target-backups') };

      await seedDataDir(sourceData, 'backup-marker');
      await seedDataDir(targetData, 'keep-untouched');
      const expectedTargetSnapshot = await snapshotDir(targetData);

      await execFileAsync('bash', ['deploy/backup-data.sh'], { cwd: process.cwd(), env: sourceEnv });
      const archiveName = (await fs.readdir(backupDir)).find((f) => f.endsWith('.tar.gz'));
      const archivePath = path.join(backupDir, archiveName);
      const checksumPath = `${archivePath}.sha256`;
      const validBytes = await fs.readFile(archivePath);
      const validHash = crypto.createHash('sha256').update(validBytes).digest('hex');

      // 1. Falta el archivo .sha256
      await fs.unlink(checksumPath);
      const missingRes = await runRestore(archivePath, targetEnv);
      assert.equal(missingRes.ok, false);
      assert.match(missingRes.stderr, /missing/i);
      assert.deepEqual(await snapshotDir(targetData), expectedTargetSnapshot);

      // 2. Archivo vacio
      await fs.writeFile(checksumPath, '', { mode: 0o600 });
      const emptyRes = await runRestore(archivePath, targetEnv);
      assert.equal(emptyRes.ok, false);
      assert.match(emptyRes.stderr, /empty/i);
      assert.deepEqual(await snapshotDir(targetData), expectedTargetSnapshot);

      // 3. Formatos malformados, inyeccion de shell, CRLF, bytes NUL, multi-linea y nombre distinto
      const injectionMarker = path.join(root, 'pwned');
      const badPayloads = [
        { name: 'short hex', data: `${validHash.slice(0, 63)}  ${archiveName}\n` },
        { name: 'non-hex', data: `${'z'.repeat(64)}  ${archiveName}\n` },
        { name: 'missing filename', data: `${validHash}\n` },
        { name: 'single space', data: `${validHash} ${archiveName}\n` },
        { name: 'two lines', data: `${validHash}  ${archiveName}\n${validHash}  ${archiveName}\n` },
        { name: 'trailing blank line', data: `${validHash}  ${archiveName}\n\n` },
        { name: 'different archive name', data: `${validHash}  other-backup.tar.gz\n` },
        { name: 'path traversal name', data: `${validHash}  ../${archiveName}\n` },
        { name: 'shell injection', data: `${validHash}  $(touch ${injectionMarker})\n` },
        { name: 'CRLF line', data: `${validHash}  ${archiveName}\r\n` },
        { name: 'embedded NUL', data: Buffer.from(`${validHash}  ${archiveName}\0extra\n`) },
        { name: 'trailing NUL without newline', data: Buffer.from(`${validHash}  ${archiveName}\0`) },
      ];

      for (const testCase of badPayloads) {
        await fs.writeFile(checksumPath, testCase.data, { mode: 0o600 });
        const badRes = await runRestore(archivePath, targetEnv);
        assert.equal(badRes.ok, false, `Expected failure for case: ${testCase.name}`);
        assert.deepEqual(
          await snapshotDir(targetData),
          expectedTargetSnapshot,
          `data/ must remain unchanged for case: ${testCase.name}`
        );
      }
      await assert.rejects(() => fs.access(injectionMarker));

      // 4. Symlink en .sha256 y en .tar.gz
      const realChecksum = path.join(root, 'real.sha256');
      await fs.writeFile(realChecksum, `${validHash}  ${archiveName}\n`, { mode: 0o600 });
      await fs.unlink(checksumPath);
      await fs.symlink(realChecksum, checksumPath);
      const symCheckRes = await runRestore(archivePath, targetEnv);
      assert.equal(symCheckRes.ok, false);
      assert.match(symCheckRes.stderr, /symlink/i);
      assert.deepEqual(await snapshotDir(targetData), expectedTargetSnapshot);

      await fs.unlink(checksumPath);
      await fs.writeFile(checksumPath, `${validHash}  ${archiveName}\n`, { mode: 0o600 });
      const symArchive = path.join(root, 'linked.tar.gz');
      await fs.symlink(archivePath, symArchive);
      await fs.writeFile(`${symArchive}.sha256`, `${validHash}  linked.tar.gz\n`, { mode: 0o600 });
      const symArchRes = await runRestore(symArchive, targetEnv);
      assert.equal(symArchRes.ok, false);
      assert.match(symArchRes.stderr, /symlink/i);
      assert.deepEqual(await snapshotDir(targetData), expectedTargetSnapshot);

      // 5. Checksum incorrecto (no coincide con el hash real)
      const wrongHash = validHash[0] === '0' ? `1${validHash.slice(1)}` : `0${validHash.slice(1)}`;
      await fs.writeFile(checksumPath, `${wrongHash}  ${archiveName}\n`, { mode: 0o600 });
      const mismatchRes = await runRestore(archivePath, targetEnv);
      assert.equal(mismatchRes.ok, false);
      assert.match(mismatchRes.stderr, /mismatch/i);
      assert.deepEqual(await snapshotDir(targetData), expectedTargetSnapshot);

      // 6. Archivo tar manipulado aunque conserve su checksum valido (archivo extra no permitido)
      const evilStaging = path.join(root, 'evil-stage');
      await seedDataDir(evilStaging, 'evil');
      await fs.writeFile(path.join(evilStaging, 'unexpected.json'), '{}\n');
      const evilArchiveName = 'zyrev-data-evil.tar.gz';
      const evilArchivePath = path.join(backupDir, evilArchiveName);
      await execFileAsync('tar', [
        '-czf',
        evilArchivePath,
        '-C',
        evilStaging,
        ...BACKUP_FILES,
        'unexpected.json',
      ]);
      const evilHash = crypto.createHash('sha256').update(await fs.readFile(evilArchivePath)).digest('hex');
      await fs.writeFile(`${evilArchivePath}.sha256`, `${evilHash}  ${evilArchiveName}\n`, { mode: 0o600 });
      const evilRes = await runRestore(evilArchivePath, targetEnv);
      assert.equal(evilRes.ok, false);
      assert.match(evilRes.stderr, /unexpected entry/i);
      assert.deepEqual(await snapshotDir(targetData), expectedTargetSnapshot);

      // Verifica que no se creo ningun respaldo previo en target-backups tras los rechazos
      await assert.rejects(() => fs.access(targetEnv.BACKUP_DIR));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

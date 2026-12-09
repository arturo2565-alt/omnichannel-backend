import { createHash, generateKeyPairSync } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDump, sealDump } from './staging-backup-envelope.mjs';
import { BUILD_EXECUTION } from './staging-private-backup.mjs';
import {
  PG18_BIN,
  alertBackup,
  assertMinimumBackupRole,
  assertVaultDirectory,
  confirmRetained,
  objectKeyFor,
  releaseExpired,
  retainSealedObject,
  retentionPolicy,
} from './calibration-backup-retain.mjs';

const workspace = join(import.meta.dirname, '..');

function pair() {
  return generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
}

function sealed(publicKey, text = 'PGDMP-cal052d') {
  return sealDump(Buffer.from(text), publicKey);
}

test('el worker sigue en plan-only y la retención es explícita', () => {
  assert.equal(BUILD_EXECUTION, 'plan-only');
  assert.equal(retentionPolicy(new Date('2026-12-09T00:00:00.000Z')).days, 14);
  assert.equal(retentionPolicy().overwrite, false);
  assert.equal(retentionPolicy().lastObjectProtected, true);
  assert.equal(alertBackup('restore_failed').retained, false);
  assert.match(alertBackup('backup_failed').alert, /^CAL052D_ALERT backup_failed$/);
  assert.doesNotThrow(() => assertMinimumBackupRole());
  assert.throws(
    () => assertVaultDirectory(mkdtempSync(join(tmpdir(), 'cal052d-')), workspace),
    /CAL052D_ALERT temporary_file/,
  );
  assert.throws(
    () => assertVaultDirectory(workspace, workspace),
    /repositorio/,
  );
});

test('un archivo temporal no se confirma como respaldo', () => {
  const keys = pair();
  const body = sealed(keys.publicKey);
  const vault = join(homedir(), '.pegazuz', `cal052d-retain-${process.pid}`);
  const key = objectKeyFor(new Date('2026-03-01T00:00:00.000Z'));
  try {
    assert.throws(
      () => retainSealedObject({
        vault: mkdtempSync(join(tmpdir(), 'cal052d-')),
        objectKey: key,
        body,
        workspaceRoot: workspace,
      }),
      /temporary_file/,
    );
    const stored = retainSealedObject({
      vault,
      objectKey: key,
      body,
      now: new Date('2026-03-01T00:00:00.000Z'),
      workspaceRoot: workspace,
    });
    assert.equal(stored.retained, false);
    assert.equal(existsSync(stored.path), true);
    assert.throws(
      () => retainSealedObject({
        vault,
        objectKey: key,
        body,
        now: new Date('2026-03-01T00:00:00.000Z'),
        workspaceRoot: workspace,
      }),
      /overwrite_refused/,
    );
    const confirmed = confirmRetained(vault, key, workspace);
    assert.equal(confirmed.retained, true);
    assert.equal(confirmed.sha256, createHash('sha256').update(body).digest('hex'));
    assert.equal(lstatSync(confirmed.path).size, body.length);
    const flipped = Buffer.from(body);
    flipped[flipped.length - 1] ^= 0xff;
    writeFileSync(confirmed.path, flipped);
    assert.throws(() => confirmRetained(vault, key, workspace), /checksum_mismatch/);
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});

test('la retención no borra el único objeto', () => {
  const keys = pair();
  const body = sealed(keys.publicKey, 'one');
  const vault = join(homedir(), '.pegazuz', `cal052d-keep-${process.pid}`);
  const only = objectKeyFor(new Date('2026-01-01T00:00:00.000Z'));
  try {
    retainSealedObject({
      vault,
      objectKey: only,
      body,
      now: new Date('2026-01-01T00:00:00.000Z'),
      workspaceRoot: workspace,
    });
    assert.deepEqual(releaseExpired(vault, new Date('2026-06-01T00:00:00.000Z'), workspace), { released: [] });
    assert.equal(existsSync(join(vault, 'objects', only)), true);
    const newer = objectKeyFor(new Date('2026-02-01T00:00:00.000Z'));
    retainSealedObject({
      vault,
      objectKey: newer,
      body: sealed(keys.publicKey, 'two'),
      now: new Date('2026-02-01T00:00:00.000Z'),
      workspaceRoot: workspace,
    });
    const released = releaseExpired(vault, new Date('2026-02-10T00:00:00.000Z'), workspace);
    assert.deepEqual(released.released, ['20260101T000000Z.dump.enc']);
    assert.equal(existsSync(join(vault, 'objects', newer)), true);
    assert.equal(confirmRetained(vault, newer, workspace).retained, true);
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});

test('pg_dump 18 con rol de lectura se restaura desde el objeto retenido', () => {
  const dumpBin = join(PG18_BIN, 'pg_dump');
  if (!existsSync(dumpBin)) {
    return;
  }
  const keys = pair();
  const data = join(homedir(), '.pegazuz', `cal052d-pg-${process.pid}`);
  const vault = join(homedir(), '.pegazuz', `cal052d-vault-${process.pid}`);
  const port = '55480';
  const env = { PATH: `${PG18_BIN}:/usr/bin:/bin`, HOME: homedir(), LC_ALL: 'en_US.UTF-8', LANG: 'en_US.UTF-8' };
  const version = spawnSync(dumpBin, ['--version'], { encoding: 'utf8' });
  assert.match(version.stdout, /PostgreSQL\) 18\./);
  try {
    rmSync(data, { recursive: true, force: true });
    assert.equal(spawnSync(join(PG18_BIN, 'initdb'), ['-D', data, '--username=postgres', '--auth=trust', '--locale=C', '--encoding=UTF8'], { env, encoding: 'utf8' }).status, 0);
    assert.equal(spawnSync(join(PG18_BIN, 'pg_ctl'), ['-D', data, '-w', '-l', join(data, 'server.log'), '-o', `-p ${port} -k ${data}`, 'start'], { env, encoding: 'utf8' }).status, 0);
    const psql = (args) => spawnSync(join(PG18_BIN, 'psql'), ['-h', data, '-p', port, ...args], { env, encoding: 'utf8' });
    const marker = psql(['-U', 'postgres', '-d', 'postgres', '-c', 'CREATE TABLE public.marker(id int); INSERT INTO public.marker VALUES (7);']);
    assert.equal(marker.status, 0, marker.stderr);
    const role = psql(['-U', 'postgres', '-d', 'postgres', '-c', assertMinimumBackupRole()]);
    assert.equal(role.status, 0, role.stderr);
    const denied = psql(['-U', 'pegazuz_backup', '-d', 'postgres', '-c', 'CREATE TABLE public.denied(id int);']);
    assert.notEqual(denied.status, 0);
    const plainPath = join(data, 'plain.dump');
    const dump = spawnSync(join(PG18_BIN, 'pg_dump'), [
      '--format=custom', '--no-owner', `--file=${plainPath}`,
      '-h', data, '-p', port, '-U', 'pegazuz_backup', '-d', 'postgres',
    ], {
      env: { ...env, PGOPTIONS: '-c default_transaction_read_only=on' },
      encoding: 'utf8',
    });
    assert.equal(dump.status, 0, dump.stderr);
    const plain = readFileSync(plainPath);
    assert.equal(plain.subarray(0, 5).toString(), 'PGDMP');
    const key = objectKeyFor(new Date('2026-04-01T00:00:00.000Z'));
    const stored = retainSealedObject({
      vault,
      objectKey: key,
      body: sealDump(plain, keys.publicKey),
      now: new Date('2026-04-01T00:00:00.000Z'),
      workspaceRoot: workspace,
    });
    assert.equal(stored.retained, false);
    rmSync(plainPath, { force: true });
    const confirmed = confirmRetained(vault, key, workspace);
    assert.equal(confirmed.retained, true);
    const opened = openDump(readFileSync(confirmed.path), keys.privateKey);
    const openedPath = join(data, 'opened.dump');
    writeFileSync(openedPath, opened, { mode: 0o600 });
    assert.equal(spawnSync(join(PG18_BIN, 'createdb'), ['-h', data, '-p', port, '-U', 'postgres', 'restored'], { env, encoding: 'utf8' }).status, 0);
    const restored = spawnSync(join(PG18_BIN, 'pg_restore'), [
      '--no-owner', '--exit-on-error', '-h', data, '-p', port, '-U', 'postgres', '-d', 'restored', openedPath,
    ], { env, encoding: 'utf8' });
    assert.equal(restored.status, 0, restored.stderr);
    const count = psql(['-U', 'postgres', '-d', 'restored', '-At', '-c', 'SELECT id FROM public.marker']);
    assert.equal(count.stdout.trim(), '7');
    rmSync(openedPath, { force: true });
    assert.equal(existsSync(confirmed.path), true);
    assert.equal(confirmRetained(vault, key, workspace).sha256, confirmed.sha256);
  } finally {
    spawnSync(join(PG18_BIN, 'pg_ctl'), ['-D', data, '-w', '-m', 'immediate', 'stop'], { env, encoding: 'utf8' });
    rmSync(data, { recursive: true, force: true });
    rmSync(vault, { recursive: true, force: true });
  }
});

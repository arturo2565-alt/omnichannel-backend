/**
 * Respaldo retenido PGZ2 del esquema de calibración y de la base que lo contiene.
 * El worker pegazuz-backup-staging sigue en plan-only.
 * Este módulo no crea roles, no lee variables de Railway y no publica.
 * Un archivo temporal no produce confirmación de respaldo.
 */
import { createHash, generateKeyPairSync } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  closeSync,
  constants as fsConstants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BACKUP_ROLE_SQL, BUILD_EXECUTION } from './staging-private-backup.mjs';
import { openDump, sealDump } from './staging-backup-envelope.mjs';

export const RETENTION_DAYS = 14;
export const PG18_BIN = '/opt/homebrew/opt/postgresql@18/bin';
const OBJECT_KEY = /^staging\/postgres\/\d{8}T\d{6}Z\.dump\.enc$/;
const ALERTS = new Set([
  'backup_failed',
  'restore_failed',
  'overwrite_refused',
  'temporary_file',
  'checksum_mismatch',
  'retention_missing',
]);

export function retentionPolicy(now = new Date()) {
  const until = new Date(now.getTime() + RETENTION_DAYS * 24 * 60 * 60 * 1000);
  return {
    days: RETENTION_DAYS,
    until: until.toISOString(),
    overwrite: false,
    lastObjectProtected: true,
    workerExecution: BUILD_EXECUTION,
  };
}

export function objectKeyFor(now = new Date()) {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  return `staging/postgres/${stamp}.dump.enc`;
}

export function alertBackup(kind) {
  const alert = ALERTS.has(kind) ? kind : 'backup_failed';
  return { ok: false, retained: false, alert: `CAL052D_ALERT ${alert}` };
}

export function assertMinimumBackupRole(sql = BACKUP_ROLE_SQL) {
  const text = String(sql);
  if (
    !text.includes('NOSUPERUSER') ||
    !text.includes('NOCREATEDB') ||
    !text.includes('NOCREATEROLE') ||
    !text.includes('GRANT pg_read_all_data TO pegazuz_backup') ||
    /\bSUPERUSER\b/.test(text.replaceAll('NOSUPERUSER', '')) ||
    /\bCREATEDB\b/.test(text.replaceAll('NOCREATEDB', '')) ||
    /\bCREATEROLE\b/.test(text.replaceAll('NOCREATEROLE', ''))
  ) {
    throw new Error('backup ERROR: el rol de lectura no es mínimo.');
  }
  return text;
}

export function assertVaultDirectory(vault, workspaceRoot) {
  const dir = resolve(String(vault ?? ''));
  const blocked = [resolve(tmpdir()), resolve('/tmp'), resolve('/private/tmp')];
  for (const root of blocked) {
    const rel = relative(root, dir);
    if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) {
      const alert = alertBackup('temporary_file');
      throw Object.assign(new Error(alert.alert), alert);
    }
  }
  if (workspaceRoot) {
    const rel = relative(resolve(workspaceRoot), dir);
    if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) {
      throw new Error('backup ERROR: el respaldo no se guarda dentro del repositorio.');
    }
  }
  return dir;
}

function exclusiveWrite(path, body, mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  let fd;
  try {
    fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, mode);
  } catch (err) {
    if (err?.code === 'EEXIST') {
      const alert = alertBackup('overwrite_refused');
      throw Object.assign(new Error(alert.alert), alert);
    }
    const alert = alertBackup('backup_failed');
    throw Object.assign(new Error(alert.alert), alert);
  }
  try {
    writeSync(fd, body);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function retainSealedObject({ vault, objectKey, body, now = new Date(), workspaceRoot }) {
  const root = assertVaultDirectory(vault, workspaceRoot);
  if (!OBJECT_KEY.test(objectKey)) {
    const alert = alertBackup('backup_failed');
    throw Object.assign(new Error(alert.alert), alert);
  }
  if (!Buffer.isBuffer(body) || body.length < 8 || body.subarray(0, 4).toString() !== 'PGZ2') {
    const alert = alertBackup('backup_failed');
    throw Object.assign(new Error(alert.alert), alert);
  }
  const policy = retentionPolicy(now);
  const sha256 = createHash('sha256').update(body).digest('hex');
  const target = join(root, 'objects', objectKey);
  exclusiveWrite(target, body);
  exclusiveWrite(`${target}.sha256`, Buffer.from(`${sha256}\n`));
  exclusiveWrite(
    `${target}.retention.json`,
    Buffer.from(`${JSON.stringify({
      sha256,
      bytes: body.length,
      until: policy.until,
      days: policy.days,
      overwrite: false,
    })}\n`),
  );
  return {
    stored: true,
    retained: false,
    path: target,
    sha256,
    bytes: body.length,
    retentionUntil: policy.until,
  };
}

export function confirmRetained(vault, objectKey, workspaceRoot) {
  const root = assertVaultDirectory(vault, workspaceRoot);
  if (!OBJECT_KEY.test(objectKey)) {
    const alert = alertBackup('backup_failed');
    throw Object.assign(new Error(alert.alert), alert);
  }
  const target = join(root, 'objects', objectKey);
  let body;
  let sidecar;
  let policy;
  try {
    body = readFileSync(target);
    sidecar = readFileSync(`${target}.sha256`, 'utf8').trim();
    policy = JSON.parse(readFileSync(`${target}.retention.json`, 'utf8'));
  } catch {
    const alert = alertBackup('retention_missing');
    throw Object.assign(new Error(alert.alert), alert);
  }
  const sha256 = createHash('sha256').update(body).digest('hex');
  const stat = lstatSync(target);
  if (
    !stat.isFile() ||
    stat.size !== body.length ||
    sidecar !== sha256 ||
    policy.sha256 !== sha256 ||
    policy.bytes !== body.length ||
    policy.overwrite !== false ||
    body.subarray(0, 4).toString() !== 'PGZ2'
  ) {
    const alert = alertBackup('checksum_mismatch');
    throw Object.assign(new Error(alert.alert), alert);
  }
  const until = Date.parse(policy.until);
  if (!Number.isFinite(until) || policy.days !== RETENTION_DAYS) {
    const alert = alertBackup('retention_missing');
    throw Object.assign(new Error(alert.alert), alert);
  }
  return {
    retained: true,
    path: target,
    sha256,
    bytes: body.length,
    retentionUntil: policy.until,
  };
}

export function releaseExpired(vault, now = new Date(), workspaceRoot) {
  const root = assertVaultDirectory(vault, workspaceRoot);
  const objectsDir = join(root, 'objects', 'staging', 'postgres');
  let names = [];
  try {
    names = readdirSync(objectsDir).filter((name) => name.endsWith('.dump.enc'));
  } catch {
    return { released: [] };
  }
  const expired = names.filter((name) => {
    try {
      const policy = JSON.parse(readFileSync(join(objectsDir, `${name}.retention.json`), 'utf8'));
      return Date.parse(policy.until) <= now.getTime();
    } catch {
      return false;
    }
  });
  if (expired.length === 0 || expired.length >= names.length) return { released: [] };
  for (const name of expired) {
    rmSync(join(objectsDir, name), { force: true });
    rmSync(join(objectsDir, `${name}.sha256`), { force: true });
    rmSync(join(objectsDir, `${name}.retention.json`), { force: true });
  }
  return { released: expired };
}

function tool(name, args, env, cwd) {
  const child = spawnSync(join(PG18_BIN, name), args, {
    env,
    cwd,
    encoding: 'utf8',
  });
  return child;
}

function failCli(kind) {
  const alert = alertBackup(kind);
  process.stderr.write(`${alert.alert}\n`);
  process.exitCode = 1;
}

function retainFromTunnel() {
  if (process.env.CAL052D_RETAIN !== 'yes' || process.env.CAL052D_SOURCE !== 'staging-private-tunnel') {
    failCli('backup_failed');
    return;
  }
  if (process.env.PGHOST !== '127.0.0.1') {
    failCli('backup_failed');
    return;
  }
  const haystack = [
    process.env.PGHOST,
    process.env.PGPORT,
    process.env.PGUSER,
    process.env.PGDATABASE,
  ].join(' ');
  if (/caboose|rlwy|production|omnichannel-backend/i.test(haystack) || !process.env.PGPASSWORD) {
    failCli('backup_failed');
    return;
  }
  const vault = assertVaultDirectory(
    process.env.CAL052D_VAULT || join(process.env.HOME || '', '.pegazuz', 'staging-postgres'),
    process.env.CAL052D_WORKSPACE,
  );
  const recovery = join(vault, 'recovery');
  mkdirSync(recovery, { recursive: true, mode: 0o700 });
  const privatePath = join(recovery, 'private.pem');
  const publicPath = join(recovery, 'public.pem');
  if (!exists(privatePath) || !exists(publicPath)) {
    const pair = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    try {
      exclusiveWrite(publicPath, Buffer.from(pair.publicKey));
      exclusiveWrite(privatePath, Buffer.from(pair.privateKey));
    } catch (err) {
      if (!exists(publicPath) || !exists(privatePath)) {
        failCli('backup_failed');
        return;
      }
    }
  }
  const publicPem = readFileSync(publicPath, 'utf8');
  const privatePem = readFileSync(privatePath, 'utf8');
  const now = new Date();
  const objectKey = objectKeyFor(now);
  const plainDir = join(vault, 'scratch');
  mkdirSync(plainDir, { recursive: true, mode: 0o700 });
  const plainPath = join(plainDir, 'plain.dump');
  const restoreDir = join(plainDir, 'restore');
  const env = {
    PATH: `${PG18_BIN}:/usr/bin:/bin`,
    HOME: process.env.HOME,
    LC_ALL: 'en_US.UTF-8',
    LANG: 'en_US.UTF-8',
    PGHOST: '127.0.0.1',
    PGPORT: process.env.PGPORT,
    PGUSER: process.env.PGUSER,
    PGPASSWORD: process.env.PGPASSWORD,
    PGDATABASE: process.env.PGDATABASE,
    PGOPTIONS: '-c default_transaction_read_only=on',
  };
  let stored = null;
  let counts = null;
  let serverStarted = false;
  const port = '55481';
  const localEnv = { PATH: env.PATH, HOME: env.HOME, LC_ALL: 'en_US.UTF-8', LANG: 'en_US.UTF-8' };
  try {
    rmSync(plainPath, { force: true });
    const dump = tool('pg_dump', ['--format=custom', '--no-owner', `--file=${plainPath}`], env, vault);
    if (dump.status !== 0) {
      noteFailure(vault, 'backup_failed', dump.stderr);
      failCli('backup_failed');
      return;
    }
    const plain = readFileSync(plainPath);
    if (plain.subarray(0, 5).toString() !== 'PGDMP') {
      failCli('backup_failed');
      return;
    }
    const sealed = sealDump(plain, publicPem);
    stored = retainSealedObject({
      vault,
      objectKey,
      body: sealed,
      now,
      workspaceRoot: process.env.CAL052D_WORKSPACE,
    });
    const opened = openDump(readFileSync(stored.path), privatePem);
    if (!opened.equals(plain)) {
      failCli('restore_failed');
      return;
    }
    rmSync(restoreDir, { recursive: true, force: true });
    const init = tool('initdb', ['-D', restoreDir, '--username=postgres', '--auth=trust', '--locale=C', '--encoding=UTF8'], localEnv, vault);
    if (init.status !== 0) {
      noteFailure(vault, 'restore_failed', init.stderr);
      failCli('restore_failed');
      return;
    }
    const start = tool('pg_ctl', ['-D', restoreDir, '-w', '-l', join(restoreDir, 'server.log'), '-o', `-p ${port} -k ${restoreDir}`, 'start'], localEnv, vault);
    if (start.status !== 0) {
      noteFailure(vault, 'restore_failed', start.stderr);
      failCli('restore_failed');
      return;
    }
    serverStarted = true;
    const created = tool('createdb', ['-h', restoreDir, '-p', port, '-U', 'postgres', 'restore'], localEnv, vault);
    const restoredPath = join(plainDir, 'opened.dump');
    writeFileSync(restoredPath, opened, { mode: 0o600 });
    const restored = tool(
      'pg_restore',
      ['--no-owner', '--exit-on-error', '-h', restoreDir, '-p', port, '-U', 'postgres', '-d', 'restore', restoredPath],
      localEnv,
      vault,
    );
    if (created.status !== 0 || restored.status !== 0) {
      noteFailure(vault, 'restore_failed', restored.stderr || created.stderr);
      failCli('restore_failed');
      return;
    }
    const counted = tool('psql', [
      '-h', restoreDir, '-p', port, '-U', 'postgres', '-d', 'restore',
      '--no-align', '--tuples-only',
      '--command',
      `SELECT (SELECT count(*) FROM calibration.source_document WHERE record_class = 'synthetic')::text
            || '|' ||
            (SELECT count(*) FROM calibration.source_document WHERE record_class = 'human_verified')::text
            || '|' ||
            (SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE')::text`,
    ], localEnv, vault);
    const parts = String(counted.stdout ?? '').trim().split('|');
    if (counted.status !== 0 || parts.length !== 3) {
      noteFailure(vault, 'restore_failed', counted.stderr);
      failCli('restore_failed');
      return;
    }
    counts = { synthetic: Number(parts[0]), human: Number(parts[1]), publicTables: Number(parts[2]) };
  } catch {
    failCli(stored ? 'restore_failed' : 'backup_failed');
    return;
  } finally {
    if (serverStarted) tool('pg_ctl', ['-D', restoreDir, '-w', '-m', 'fast', 'stop'], localEnv, vault);
    rmSync(plainDir, { recursive: true, force: true });
  }
  if (!counts) {
    failCli('restore_failed');
    return;
  }
  try {
    const confirmed = confirmRetained(vault, objectKey, process.env.CAL052D_WORKSPACE);
    if (!confirmed.retained || !lstatSync(confirmed.path).isFile()) {
      failCli('retention_missing');
      return;
    }
    process.stdout.write(`${JSON.stringify({
      marker: 'CAL052D_RETAINED',
      sha256: confirmed.sha256,
      bytes: confirmed.bytes,
      retentionUntil: confirmed.retentionUntil,
      path: confirmed.path,
      restored: true,
      synthetic: counts.synthetic,
      human: counts.human,
      publicTables: counts.publicTables,
      workerExecution: BUILD_EXECUTION,
    })}\n`);
  } catch {
    failCli('retention_missing');
  }
}

function noteFailure(vault, kind, text) {
  const secret = process.env.PGPASSWORD;
  let redacted = String(text ?? '');
  if (secret) redacted = redacted.split(secret).join('[redacted]');
  redacted = redacted.replace(/postgres(ql)?:\/\/\S+/gi, 'postgres://redacted');
  try {
    writeFileSync(join(vault, 'last-alert.txt'), `${alertBackup(kind).alert}\n${redacted.slice(0, 2000)}\n`, { mode: 0o600 });
  } catch {
    // La alerta de stderr sigue siendo la señal.
  }
}

function exists(path) {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === 'retain') retainFromTunnel();
  else failCli('backup_failed');
}

// db/restore-local.js
// Refreshes the LOCAL development database from the latest production
// backup in R2:
//   1. downloads the newest backup into db/backups (skipped if it is
//      already there),
//   2. drops and recreates the local slicna_db,
//   3. restores the backup into it (one transaction, stops on the first
//      error) and prints a few row counts.
//
// It only ever touches a database on this computer. It deliberately does
// NOT use DB_HOST / DB_PASSWORD from .env (they may point at production);
// the local target comes from the LOCAL_DB_* variables below, and the host
// must be localhost.
//
// Usage (from slicna-backend):
//   npm run restore-local                  download + confirm + restore
//   npm run restore-local -- --dry-run     show what it would do, change nothing
//   npm run restore-local -- --download-only
//   npm run restore-local -- --yes         skip the "type yes" prompt
//
// Local database settings: LOCAL_DB_* (in .env or the shell) if set,
// otherwise the DB_* values in .env-dev, otherwise these defaults:
//   LOCAL_DB_HOST      default localhost (must be localhost / 127.0.0.1 / ::1)
//   LOCAL_DB_PORT      default 5432
//   LOCAL_DB_USER      default postgres
//   LOCAL_DB_NAME      default slicna_db
//   LOCAL_DB_PASSWORD  asked for (hidden) when not set anywhere
//   PSQL_PATH          full path to psql.exe if it is not found automatically
//
// Uses the same BACKUP_R2_* variables as db/download-backup.js. As on SLNA.

require('dotenv').config({ quiet: true });

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { listBackups, downloadAndDecompress } = require('./download-backup');

const args = process.argv.slice(2);
const DRY_RUN = args.includes('--dry-run');
const DOWNLOAD_ONLY = args.includes('--download-only');
const ASSUME_YES = args.includes('--yes');

// Local settings: LOCAL_DB_* first, then the DB_* values in .env-dev (the
// local development settings), then defaults. .env's own DB_* are never used.
const DEV_ENV_FILE = path.join(__dirname, '..', '.env-dev');
const devEnv = fs.existsSync(DEV_ENV_FILE) ? require('dotenv').parse(fs.readFileSync(DEV_ENV_FILE)) : {};

const LOCAL = {
  host: process.env.LOCAL_DB_HOST || devEnv.DB_HOST || 'localhost',
  port: process.env.LOCAL_DB_PORT || devEnv.DB_PORT || '5432',
  user: process.env.LOCAL_DB_USER || devEnv.DB_USER || 'postgres',
  name: process.env.LOCAL_DB_NAME || devEnv.DB_NAME || 'slicna_db',
  password: process.env.LOCAL_DB_PASSWORD !== undefined ? process.env.LOCAL_DB_PASSWORD : devEnv.DB_PASSWORD,
};
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
const BACKUP_DIR = path.join(__dirname, 'backups');

function fail(message) {
  console.error(`\nStopped: ${message}`);
  process.exit(1);
}

// psql.exe: PSQL_PATH, then PATH, then the newest C:\Program Files\PostgreSQL\<n>\bin.
function findPsql() {
  if (process.env.PSQL_PATH) return process.env.PSQL_PATH;
  const onPath = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['psql'], { encoding: 'utf8' });
  if (onPath.status === 0 && onPath.stdout.trim()) return onPath.stdout.trim().split(/\r?\n/)[0];
  const root = 'C:\\Program Files\\PostgreSQL';
  if (fs.existsSync(root)) {
    const versions = fs.readdirSync(root).filter((v) => /^\d+$/.test(v)).sort((a, b) => b - a);
    for (const v of versions) {
      const candidate = path.join(root, v, 'bin', 'psql.exe');
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function askHidden(question) {
  return new Promise((resolve) => {
    if (!process.stdin.isTTY) {
      fail('No password: set LOCAL_DB_PASSWORD, or run this in a terminal so it can ask.');
    }
    process.stdout.write(question);
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let value = '';
    const onData = (ch) => {
      if (ch === '\r' || ch === '\n' || ch === '\u0004') {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.removeListener('data', onData);
        process.stdout.write('\n');
        resolve(value);
      } else if (ch === '\u0003') {
        process.stdout.write('\n');
        process.exit(130);
      } else if (ch === '\b' || ch === '\u007f') {
        value = value.slice(0, -1);
      } else {
        value += ch;
      }
    };
    stdin.on('data', onData);
  });
}

function ask(question) {
  return new Promise((resolve) => {
    const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => { rl.close(); resolve(answer.trim()); });
  });
}

function runPsql(psql, password, psqlArgs, { quiet = false } = {}) {
  const result = spawnSync(psql, [
    '-h', LOCAL.host, '-p', String(LOCAL.port), '-U', LOCAL.user, '-X', '-v', 'ON_ERROR_STOP=1', ...psqlArgs,
  ], {
    env: { ...process.env, PGPASSWORD: password, PGCONNECT_TIMEOUT: '10' },
    stdio: quiet ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'pipe', 'inherit'],
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) fail(`could not run psql (${result.error.message}).`);
  return result;
}

async function main() {
  // ---- 1. Local target checks (before anything else) ----
  if (!LOCAL_HOSTS.has(LOCAL.host)) {
    fail(`LOCAL_DB_HOST is "${LOCAL.host}". This script only restores into a database on this computer (localhost).`);
  }
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(LOCAL.name)) fail(`LOCAL_DB_NAME "${LOCAL.name}" is not a plain database name.`);
  const psql = findPsql();
  if (!psql) fail('psql was not found. Install the PostgreSQL client tools or set PSQL_PATH.');

  // ---- 2. Latest backup ----
  for (const v of ['BACKUP_R2_ENDPOINT', 'BACKUP_R2_ACCESS_KEY_ID', 'BACKUP_R2_SECRET_ACCESS_KEY', 'BACKUP_R2_BUCKET']) {
    if (!process.env[v]) fail(`${v} is not set in .env (needed to download the backup).`);
  }
  console.log('Looking for the latest backup in R2...');
  const backups = await listBackups();
  if (!backups.length) fail('no backups found in R2.');
  const latest = backups[backups.length - 1];
  const sqlFile = path.join(BACKUP_DIR, path.basename(latest.Key).replace(/\.gz$/, ''));
  console.log(`  latest: ${latest.Key}  (${(latest.Size / 1024).toFixed(0)} KB, taken ${latest.LastModified.toISOString()})`);

  if (fs.existsSync(sqlFile) && fs.statSync(sqlFile).size > 0) {
    console.log(`  already downloaded: ${sqlFile}`);
  } else if (DRY_RUN) {
    console.log(`  would download to: ${sqlFile}`);
  } else {
    console.log(`  downloading to: ${sqlFile}`);
    await downloadAndDecompress(latest.Key, sqlFile);
    console.log(`  done (${(fs.statSync(sqlFile).size / 1024 / 1024).toFixed(1)} MB)`);
  }
  if (DOWNLOAD_ONLY) {
    console.log('\n--download-only: local database not touched.');
    return;
  }

  // ---- 3. Confirm ----
  const target = `${LOCAL.name} on ${LOCAL.host}:${LOCAL.port} (user ${LOCAL.user})`;
  console.log(`\nThis will DELETE the local database ${target}`);
  console.log(`and replace it with ${path.basename(sqlFile)}.`);
  console.log(`psql: ${psql}`);
  if (DRY_RUN) {
    console.log('\n--dry-run: nothing was changed.');
    return;
  }

  const password = LOCAL.password !== undefined
    ? LOCAL.password
    : await askHidden(`Password for local user ${LOCAL.user}: `);

  // Connection check against the maintenance database before dropping anything.
  const ping = runPsql(psql, password, ['-d', 'postgres', '-tAc', 'select version()'], { quiet: true });
  if (ping.status !== 0) fail(`cannot connect to local PostgreSQL:\n${(ping.stderr || '').trim()}`);
  console.log(`Connected: ${ping.stdout.trim().split(',')[0]}`);

  if (!ASSUME_YES) {
    const answer = await ask(`Type "yes" to replace local ${LOCAL.name}: `);
    if (answer.toLowerCase() !== 'yes') {
      console.log('Cancelled: nothing was changed.');
      return;
    }
  }

  // ---- 4. Drop + recreate (FORCE closes any open local connections, e.g. a running dev server) ----
  console.log(`\nDropping and recreating ${LOCAL.name}...`);
  const recreate = runPsql(psql, password, [
    '-d', 'postgres',
    '-c', `DROP DATABASE IF EXISTS "${LOCAL.name}" WITH (FORCE)`,
    '-c', `CREATE DATABASE "${LOCAL.name}"`,
  ], { quiet: true });
  if (recreate.status !== 0) fail(`could not recreate ${LOCAL.name}:\n${(recreate.stderr || '').trim()}`);

  // ---- 5. Restore (single transaction: all or nothing) ----
  console.log(`Restoring ${path.basename(sqlFile)}... (this can take a minute)`);
  const started = Date.now();
  const restore = runPsql(psql, password, ['-d', LOCAL.name, '-q', '--single-transaction', '-f', sqlFile]);
  if (restore.status !== 0) {
    fail(`the restore failed (see the error above). ${LOCAL.name} is now empty; fix the problem and run this again.`);
  }
  console.log(`  restored in ${((Date.now() - started) / 1000).toFixed(1)} s`);

  // ---- 6. Quick check ----
  const counts = runPsql(psql, password, ['-d', LOCAL.name, '-tAc', `
    SELECT 'tables: ' || (SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public')
      || ' | members: ' || COALESCE((SELECT count(*)::text FROM public.members), 'n/a')
      || ' | applications: ' || (SELECT count(*) FROM public.membership_applications)
      || ' | events: ' || (SELECT count(*) FROM public.events)
      || ' | event registrations: ' || (SELECT count(*) FROM public.event_registrations)`], { quiet: true });
  console.log(`  ${counts.status === 0 ? counts.stdout.trim() : 'row counts unavailable: ' + (counts.stderr || '').trim()}`);
  console.log(`\nDone. Local ${LOCAL.name} now matches ${latest.Key}.`);
  console.log('Remember: emails are live in this data. Keep EMAIL_ENABLED=false while testing locally.');
}

main().catch((err) => fail(err.message));

// db/backup-to-r2.js
// Nightly full-database backup (as on SLNA). Runs `pg_dump` against the same
// Postgres database the API uses, gzips the output, and streams it straight to
// a dedicated R2 bucket (nothing touches local disk). Afterwards deletes any
// backup older than BACKUP_RETENTION_DAYS.
//
// Meant to run as its own scheduled (cron) Railway service, not inside the
// always-on API process, so a deploy or restart of the API can never skip or
// corrupt a backup run. That service builds from Dockerfile.backup (Builder:
// Dockerfile, Dockerfile path: Dockerfile.backup) instead of Railway's default
// builder, so its pg_dump always matches the Postgres server's major version
// (Railway's default builder installs an older pg_dump, which refuses to dump a
// newer server; that's what happened on SLNA).
//
// Required env vars:
//   DB_HOST, DB_PORT, DB_USER, DB_PASSWORD, DB_NAME   (same as the API, see db/pool.js)
//   BACKUP_R2_ENDPOINT, BACKUP_R2_ACCESS_KEY_ID, BACKUP_R2_SECRET_ACCESS_KEY, BACKUP_R2_BUCKET
//     A separate, narrowly scoped R2 token (Object Read & Write on the backups
//     bucket only), deliberately not the app's normal R2_* keys.
// Optional:
//   BACKUP_RETENTION_DAYS   (default 14)
//   BACKUP_ALERT_EMAIL      (default: SECRETARY_EMAIL, see lib/mail.js)
//   RESEND_API_KEY, MAIL_FROM, EMAIL_ENABLED   (for the failure alert)
//
// On any failure, emails an alert (Resend, through lib/mail.js) and exits 1,
// so the Railway cron run itself shows as failed.
//
// Run locally with: npm run backup

require('dotenv').config();

const { spawn } = require('child_process');
const zlib = require('zlib');
const { S3Client, ListObjectsV2Command, DeleteObjectsCommand } = require('@aws-sdk/client-s3');
const { Upload } = require('@aws-sdk/lib-storage');
const { sendMail, SECRETARY_EMAILS } = require('../lib/mail');

const RETENTION_DAYS = Number(process.env.BACKUP_RETENTION_DAYS || 14);
const BUCKET = process.env.BACKUP_R2_BUCKET;
const PREFIX = 'backups/';
const ALERT_EMAIL = process.env.BACKUP_ALERT_EMAIL || SECRETARY_EMAILS.join(',');

function requireEnv(name) {
  if (!process.env[name]) throw new Error(`Missing environment variable ${name}`);
  return process.env[name];
}

const s3 = new S3Client({
  region: 'auto',
  endpoint: process.env.BACKUP_R2_ENDPOINT,
  credentials: {
    accessKeyId: process.env.BACKUP_R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.BACKUP_R2_SECRET_ACCESS_KEY,
  },
  // R2 doesn't support the SDK's newer default checksums (same as lib/storage.js).
  requestChecksumCalculation: 'WHEN_REQUIRED',
  responseChecksumValidation: 'WHEN_REQUIRED',
});

// e.g. 20261130T211500Z: sorts in the same order as time, which is all the cleanup relies on.
function timestamp() {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

// Spawns pg_dump and streams its gzipped output straight into an R2 multipart
// upload; the dump is never held in memory or written to disk.
async function dumpAndUpload() {
  const dbName = process.env.DB_NAME || 'slicna_db';
  const key = `${PREFIX}${dbName}_${timestamp()}.sql.gz`;

  const pgDump = spawn(process.env.PG_DUMP_PATH || 'pg_dump', [
    '-h', process.env.DB_HOST,
    '-p', process.env.DB_PORT || '5432',
    '-U', process.env.DB_USER || 'postgres',
    '-d', dbName,
    '--no-owner',
    '--no-privileges',
  ], {
    env: { ...process.env, PGPASSWORD: process.env.DB_PASSWORD },
  });

  let stderr = '';
  pgDump.stderr.on('data', (chunk) => { stderr += chunk; });

  const upload = new Upload({
    client: s3,
    params: {
      Bucket: BUCKET,
      Key: key,
      Body: pgDump.stdout.pipe(zlib.createGzip()),
      ContentType: 'application/gzip',
    },
  });

  const [exitCode] = await Promise.all([
    new Promise((resolve, reject) => {
      pgDump.on('error', reject); // e.g. pg_dump not installed
      pgDump.on('close', resolve);
    }),
    upload.done(),
  ]);

  if (exitCode !== 0) throw new Error(`pg_dump exited with code ${exitCode}: ${stderr.trim()}`);
  return key;
}

async function listBackups() {
  const objects = [];
  let ContinuationToken;
  do {
    const page = await s3.send(new ListObjectsV2Command({ Bucket: BUCKET, Prefix: PREFIX, ContinuationToken }));
    for (const obj of page.Contents || []) objects.push({ key: obj.Key, lastModified: obj.LastModified });
    ContinuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (ContinuationToken);
  return objects;
}

async function cleanupOldBackups() {
  const cutoff = Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000;
  const stale = (await listBackups()).filter((o) => o.lastModified && o.lastModified.getTime() < cutoff);
  if (!stale.length) return 0;
  // One request deletes up to 1000 keys; one dump a day never gets near that.
  await s3.send(new DeleteObjectsCommand({ Bucket: BUCKET, Delete: { Objects: stale.map((o) => ({ Key: o.key })) } }));
  return stale.length;
}

async function main() {
  requireEnv('DB_HOST');
  requireEnv('DB_PASSWORD');
  requireEnv('BACKUP_R2_ENDPOINT');
  requireEnv('BACKUP_R2_ACCESS_KEY_ID');
  requireEnv('BACKUP_R2_SECRET_ACCESS_KEY');
  requireEnv('BACKUP_R2_BUCKET');

  const start = Date.now();
  const key = await dumpAndUpload();
  const deleted = await cleanupOldBackups();
  const seconds = ((Date.now() - start) / 1000).toFixed(1);
  console.log(`[backup] uploaded ${key} in ${seconds}s, deleted ${deleted} backup(s) older than ${RETENTION_DAYS} days.`);
}

// Exits explicitly: the S3 client can keep connections open, and on Railway a
// run that never ends would keep billing and block the next night's run.
main().then(() => process.exit(0)).catch(async (err) => {
  console.error('[backup] FAILED:', err.message);
  const sent = await sendMail({
    to: ALERT_EMAIL,
    subject: 'SLICNA database backup FAILED',
    text:
      `The nightly database backup job failed at ${new Date().toISOString()}.\n\n` +
      `Error: ${err.message}\n\n` +
      'No new backup was uploaded to R2 today. Check the Railway logs for the backup service.',
  });
  if (sent.status !== 'sent') console.error(`[backup] the failure alert email was not sent (${sent.status}: ${sent.detail})`);
  process.exit(1);
});

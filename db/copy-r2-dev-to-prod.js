// db/copy-r2-dev-to-prod.js
// One-time go-live step (as on SLNA): copies every object from the dev R2
// buckets into the prod buckets, keeping the exact same keys (news/...,
// albums/..., events/..., membership/...). Nothing in the database is touched:
// stored paths ("/uploads/<key>", private keys) don't name a bucket, so once
// the files exist in the prod buckets the app keeps working after its
// R2_BUCKET_* variables are switched over.
//
// Uses its own credentials (COPY_R2_*) so it can't accidentally run with the
// app's normal .env bucket settings. The token needs Object Read & Write on
// all four buckets; create it just for this copy and delete it afterwards.
//
// Prints a line per file. Each request gives up after 2 minutes (a stalled
// file is reported as failed instead of hanging the run), and 4 files are
// copied at a time. Safe to re-run: files already in the target with the same
// size are skipped, so a re-run carries on where the last one stopped.
//
// Run with (PowerShell, in slicna-backend):
//   $env:COPY_R2_ENDPOINT = "https://<account-id>.r2.cloudflarestorage.com"
//   $env:COPY_R2_ACCESS_KEY_ID = "..."
//   $env:COPY_R2_SECRET_ACCESS_KEY = "..."
//   node db/copy-r2-dev-to-prod.js --public slicna-dev-public:slicna-prod-public --private slicna-dev-private:slicna-prod-private [--dry-run]

const {
  S3Client,
  ListObjectsV2Command,
  CopyObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  HeadObjectCommand,
} = require('@aws-sdk/client-s3');

const TIMEOUT_MS = 2 * 60 * 1000;
const CONCURRENCY = 4;

const s3 = new S3Client({
  region: 'auto',
  endpoint: process.env.COPY_R2_ENDPOINT,
  credentials: {
    accessKeyId: process.env.COPY_R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.COPY_R2_SECRET_ACCESS_KEY,
  },
  // R2 doesn't support the SDK's newer default checksums.
  requestChecksumCalculation: 'WHEN_REQUIRED',
  responseChecksumValidation: 'WHEN_REQUIRED',
});

const send = (command) => s3.send(command, { abortSignal: AbortSignal.timeout(TIMEOUT_MS) });
const isTimeout = (err) => err && (err.name === 'TimeoutError' || err.name === 'AbortError');

function parseArgs(argv) {
  const pairs = [];
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--public' || arg === '--private') {
      const [from, to] = (argv[++i] || '').split(':');
      if (!from || !to) throw new Error(`${arg} expects <from-bucket>:<to-bucket>`);
      if (from === to) throw new Error(`${arg}: source and target bucket are the same`);
      pairs.push({ label: arg.slice(2), from, to });
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!pairs.length) throw new Error('Pass at least one of --public or --private.');
  return { pairs, dryRun };
}

async function listAllKeys(bucket) {
  const keys = [];
  let ContinuationToken;
  do {
    const page = await send(new ListObjectsV2Command({ Bucket: bucket, ContinuationToken }));
    for (const obj of page.Contents || []) keys.push({ key: obj.Key, size: obj.Size || 0 });
    ContinuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (ContinuationToken);
  return keys;
}

// Server-side copy first (no download); falls back to download + upload if the
// cross-bucket copy is rejected. A file already in the target with the same size is skipped.
async function copyObject(from, to, key, size) {
  try {
    const head = await send(new HeadObjectCommand({ Bucket: to, Key: key }));
    if (Number(head.ContentLength) === Number(size)) return 'already there';
  } catch (err) {
    if (isTimeout(err)) throw new Error('timed out after 2 minutes');
    // not in the target yet
  }
  const encodedKey = key.split('/').map(encodeURIComponent).join('/');
  try {
    await send(new CopyObjectCommand({ Bucket: to, Key: key, CopySource: `${from}/${encodedKey}` }));
    return 'copied';
  } catch (err) {
    if (isTimeout(err)) throw new Error('timed out after 2 minutes');
    const src = await send(new GetObjectCommand({ Bucket: from, Key: key }));
    const body = Buffer.from(await src.Body.transformToByteArray());
    await send(new PutObjectCommand({ Bucket: to, Key: key, Body: body, ContentType: src.ContentType }));
    return 'downloaded and re-uploaded';
  }
}

async function copyBucket(label, from, to, dryRun) {
  console.log(`\n[${label}] listing ${from} ...`);
  const objects = await listAllKeys(from);
  const totalMb = (objects.reduce((sum, o) => sum + o.size, 0) / 1024 / 1024).toFixed(1);
  console.log(`[${label}] ${from} -> ${to}: ${objects.length} objects, ${totalMb} MB${dryRun ? ' (dry run)' : ''}`);
  if (dryRun) {
    objects.forEach(({ key }) => console.log(`  would copy ${key}`));
    return 0;
  }

  let copied = 0;
  let skipped = 0;
  let failed = 0;
  let next = 0;
  const width = String(objects.length).length;
  async function worker() {
    while (next < objects.length) {
      const n = ++next;
      const { key, size } = objects[n - 1];
      const tag = `  [${String(n).padStart(width)}/${objects.length}]`;
      try {
        const how = await copyObject(from, to, key, size);
        if (how === 'already there') skipped++; else copied++;
        console.log(`${tag} ${how}: ${key} (${(size / 1024 / 1024).toFixed(1)} MB)`);
      } catch (err) {
        failed++;
        console.error(`${tag} FAILED: ${key}: ${err.message}`);
      }
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  console.log(`[${label}] copied ${copied}, already there ${skipped}, failed ${failed}${failed ? ' (run the same command again to retry them)' : ''}`);
  return failed;
}

async function main() {
  for (const name of ['COPY_R2_ENDPOINT', 'COPY_R2_ACCESS_KEY_ID', 'COPY_R2_SECRET_ACCESS_KEY']) {
    if (!process.env[name]) throw new Error(`Missing environment variable ${name}`);
  }
  const { pairs, dryRun } = parseArgs(process.argv.slice(2));
  let failed = 0;
  for (const { label, from, to } of pairs) failed += await copyBucket(label, from, to, dryRun);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error('\nCopy failed:', err.message);
  process.exit(1);
});

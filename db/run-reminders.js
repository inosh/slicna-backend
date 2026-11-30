// db/run-reminders.js
// Sends due membership renewal reminders (see lib/reminders.js). Runs once a day
// as its own Railway cron service (Start command: node db/run-reminders.js):
//
//   npm run reminders
//   npm run reminders -- --dry-run     shows what would be sent today, sends and logs nothing
//
// At most REMINDER_DAILY_LIMIT reminder emails go out per day (default 75); the
// rest are sent on the following days. Exits explicitly when done, so a Railway
// cron run never stays "running" (which would keep billing and block the next run).

const pool = require('./pool');
const { runReminders } = require('../lib/reminders');

const dryRun = process.argv.includes('--dry-run');

runReminders({ dryRun })
  .then((s) => {
    console.log(`[reminders]${dryRun ? ' DRY RUN:' : ''} checked ${s.checked} members: ${s.sent} ${dryRun ? 'would be sent' : 'sent'}, ${s.skipped} skipped, ${s.failed} failed, ${s.deferred} left for the next days (daily limit ${s.limit}, ${s.sentEarlierToday} already sent today).`);
    s.details.forEach((d) => console.log(`  ${d.membership_number} ${d.kind}: ${d.status}${d.detail ? ' (' + d.detail + ')' : ''}`));
  })
  .catch((err) => {
    console.error('[reminders] failed:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end().catch(() => {});
    process.exit(process.exitCode || 0);
  });

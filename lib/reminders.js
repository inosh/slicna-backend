// lib/reminders.js
// Daily renewal reminders for annual members (GM, OM, PM). For each member it
// works out the single most urgent reminder that is due and has not been sent
// for the current membership period, sends it with a fresh renewal link, and
// logs the attempt in reminder_log. Safe to run more than once a day.
//
//   notice_30     up to 30 days before expiry (the "notice days" setting)
//   notice_7      7 days or less before expiry
//   expired       expired, now in the grace period
//   grace_ending  14 days or less left in the grace period (the final reminder)
//
// Four reminders in all; none is sent once the grace period is over. (Older
// log entries may still show the former "lapsed" notice.)
//
// Daily limit: at most this many reminder emails are sent per day (Sri Lanka
// time), counting every run that day. Admins set it in Membership Settings;
// until then REMINDER_DAILY_LIMIT from the environment, else 75. The rest of
// Resend's 100-a-day allowance stays free for application, registration and
// contact emails. When the limit is reached the remaining members are left
// unlogged and picked up by the next day's run. The most urgent go first
// (final reminder, expired, 7-day, first notice; earliest expiry first), so a
// large batch of first notices never holds up a final reminder. Members with
// no email address don't count towards the limit.
//
// Members with a pending renewal, deactivated members and Lifetime members
// are skipped.

const pool = require('../db/pool');
const M = require('./membership');
const { sendMail } = require('./mail');
const emails = require('./membership-emails');

const URGENCY = { grace_ending: 0, expired: 1, notice_7: 2, notice_30: 3 };

function dueReminder(member, settings, on) {
  const daysLeft = M.daysBetween(on, member.valid_until);
  const graceEnd = M.addDays(member.valid_until, settings.graceDays);
  const graceLeft = M.daysBetween(on, graceEnd);

  if (daysLeft < 0 && graceLeft < 0) return null; // lapsed: no more reminders
  if (daysLeft < 0) return graceLeft <= 14 ? 'grace_ending' : 'expired';
  if (daysLeft <= 7) return 'notice_7';
  if (daysLeft <= settings.noticeDays) return 'notice_30';
  return null;
}

// dryRun: works out what would happen (including the limit) without sending or logging anything.
async function runReminders({ on = M.today(), dryRun = false } = {}) {
  const settings = await M.loadSettings();
  const limit = settings.reminderDailyLimit;
  const members = (await pool.query(
    `SELECT m.* FROM members m
     WHERE m.is_active AND m.category <> 'LT' AND m.valid_until IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM renewal_requests r WHERE r.member_id = m.id AND r.status = 'pending')`
  )).rows;
  const sentToday = (await pool.query(
    "SELECT count(*)::int AS n FROM reminder_log WHERE status = 'sent' AND (created_at AT TIME ZONE 'Asia/Colombo')::date = $1::date",
    [on]
  )).rows[0].n;

  const summary = { checked: members.length, sent: 0, skipped: 0, failed: 0, deferred: 0, limit, sentEarlierToday: sentToday, details: [] };

  // Due reminders, most urgent first.
  const due = members
    .map((member) => ({ member, kind: dueReminder(member, settings, on) }))
    .filter((d) => d.kind)
    .sort((a, b) => (URGENCY[a.kind] - URGENCY[b.kind]) || String(a.member.valid_until).localeCompare(String(b.member.valid_until)) || a.member.id - b.member.id);

  let used = sentToday;
  for (const { member, kind } of due) {
    const alreadySent = (await pool.query(
      "SELECT 1 FROM reminder_log WHERE member_id = $1 AND kind = $2 AND period_key = $3 AND status = 'sent'",
      [member.id, kind, member.valid_until]
    )).rows[0];
    if (alreadySent) continue;

    // Skipped attempts are logged once per day, not every run.
    const skippedToday = (await pool.query(
      "SELECT 1 FROM reminder_log WHERE member_id = $1 AND kind = $2 AND period_key = $3 AND status <> 'sent' AND created_at::date = $4::date",
      [member.id, kind, member.valid_until, on]
    )).rows[0];
    if (skippedToday) continue;

    // Over today's limit: not logged, so tomorrow's run picks it up.
    if (member.email && used >= limit) {
      summary.deferred += 1;
      continue;
    }

    let result;
    if (!member.email) {
      result = { status: 'skipped', detail: 'No email address on record' };
    } else if (dryRun) {
      result = { status: 'sent', detail: 'dry run: would send' };
    } else {
      const token = await M.createRenewalToken(member.id);
      const graceEnd = M.addDays(member.valid_until, settings.graceDays);
      result = await sendMail(emails.renewalReminder(kind, member, M.renewalUrl(token), graceEnd));
    }
    // Failed sends count too: Resend may have counted them against the day's allowance.
    if (member.email) used += 1;

    if (!dryRun) {
      await pool.query(
        'INSERT INTO reminder_log (member_id, kind, period_key, status, detail) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING',
        [member.id, kind, member.valid_until, result.status, result.detail]
      );
    }
    summary[result.status] += 1;
    summary.details.push({ membership_number: member.membership_number, kind, status: result.status, detail: result.detail });
  }
  return summary;
}

module.exports = { runReminders, dueReminder };

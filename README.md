# SLICNA backend

Express + PostgreSQL API for the SLICNA website (`slicna` repo) and its admin panel. Uploaded images are stored on local disk in `uploads/` for now; the plan is to move them to Cloudflare R2 later, as was done for SLNA.

## First-time setup

Requires Node.js 18+ and PostgreSQL, with an empty database (default name `slicna_db`).

1. Copy `.env.example` to `.env` and fill in the database details. Generate `JWT_SECRET` with `node generate-secret.js`.
2. Install, then create the tables, load the starting content, and create your admin login:

```bash
npm install
npm run init-db
npm run seed
npm run create-admin
```

3. Start the API (it runs on port **3001**, so it can run next to the SLNA backend on 3000):

```bash
npm run dev
```

Check it at http://localhost:3001/api/health. Then run the frontend (`npm run dev` in the `slicna` repo) and log in at http://localhost:5173/pages/admin-login.html.

## Scripts

| Command | What it does |
|---|---|
| `npm run init-db` | Runs `db/schema.sql`. Safe to re-run. |
| `npm run seed` | Loads the site's starting content and photos (from `db/seed-images/`). Only runs on an empty database. |
| `npm run seed -- --reset` | **Deletes all content and uploaded photos** (not admin users), then seeds again. |
| `npm run create-admin` | Creates an admin user (asks for username and password). |
| `npm run dev` / `npm start` | Starts the API (with or without auto-restart). |
| `npm run reminders` | Sends due membership renewal reminders. Schedule it **once a day** (for example a Railway cron service, like the backup job). |
| `npm run backup` | Full database backup: `pg_dump`, gzipped, straight to the backups bucket (`BACKUP_R2_*`), then deletes backups older than `BACKUP_RETENTION_DAYS` (14). Emails `BACKUP_ALERT_EMAIL` if it fails. Runs nightly as its own Railway cron service built from `Dockerfile.backup` (PostgreSQL 18 `pg_dump`). |
| `npm run download-backup -- --list` / `--latest` | Lists backups, or downloads one into `db/backups/` (Git-ignored) as plain SQL for `psql -f`. |

## API

Reads are public; everything else needs `Authorization: Bearer <token>` from `POST /api/auth/login`. Writes take `multipart/form-data`. Images go in the field named below, and `remove_image=true` clears an existing image on update.

| Resource | Endpoints | Image field |
|---|---|---|
| Auth | `POST /api/auth/login`, `POST /api/auth/change-password` | |
| News | `GET/POST /api/news`, `GET/PUT/DELETE /api/news/:id` | `photo` |
| Journal | `GET/POST /api/journals`, `GET/PUT/DELETE /api/journals/:id` (newest first). Upload `pdf` (required when adding, up to 30MB) and an optional `cover` image; the Journal page shows the newest issue as a flipbook | `cover` |
| Events (public) | `GET /api/events`, `GET /api/events/:id` (see Events below) | |
| Milestones (About page) | `GET/POST /api/milestones`, `GET/PUT/DELETE /api/milestones/:id` | |
| Settings | `GET /api/settings`, `PUT /api/settings/images/about_journey_photo` | `photo` |
| Executive Committee | `GET /api/committee` (term + members), `PUT /api/committee/settings`, `POST /api/committee/members`, `PUT/DELETE /api/committee/members/:id` | `photo` |
| Community page | `GET /api/community` (sections with items), `POST/PUT/DELETE /api/community/sections[/:id]`, `POST/PUT/DELETE /api/community/items[/:id]` | `logo` / `image` |
| Gallery | `GET /api/albums` (with photos), `POST /api/albums` (album plus its first photos: `photos`, 1 to 30, required), `PUT/DELETE /api/albums/:id`, `POST /api/albums/:id/photos` (`photos`, up to 30), `PUT/DELETE /api/albums/photos/:photoId` | |

Most content types share one implementation in `lib/crud.js`; each route file only lists its fields and validation.

## Events and CPD registration

Two kinds of event (`category`): **CPD events** (Workshop, Webinar, Conference, International Workshop, ...) carry CPD points, an audience, fees and online registration; **other events** (AGMs, community events, ...) are for information only. Types and statuses are listed in `lib/events.js`. Past events show as "Completed" automatically.

**Fees** (CPD events): free, or paid with members paying one fee for everyone (`member_pricing = same`) or a fee per category (`by_category`: LT / GM / OM / PM), and non-members paying `non_member_fee`. "Members only" events have no non-member fee. A fee of 0 means free for that group, so "free for members" is just a member fee of 0.

**Public endpoints** (`routes/events.js`, rate limited):

| Endpoint | Purpose |
|---|---|
| `GET /api/events` / `GET /api/events/:id` | Events with status, fee summary and fee per category (`fee_by_category`); one event also returns bank details when it is paid |
| `POST /api/events/:id/member-check` | Membership number (the year may be left out when the number is unique) → the member's category, whether their membership counts (active, renewal due or grace period) and their fee |
| `POST /api/events/:id/registrations` | Register (multipart). Members are checked against the member register and pay their category's fee. Paid registrations need `pay_by`, `payment_date` and `receipt` (image/PDF). One live registration per NIC per event. Returns a reference like `REG-20261219-0001` (event date, then a number that counts up per event date) |

**Admin endpoints** are under `/api/events/admin/*`: add, edit and delete events (`photo` image and `attachment` brochure, a PDF or an image; events with registrations can't be deleted), review registrations (confirm, reject with a reason, back to pending, delete, payment slip), counts per status, an Excel file and a PDF of an event's registrations (same columns and order, filtered by status as in SLNA). See the header comment in `routes/events-admin.js`.

Registration payment slips are private: `private-uploads/events/<event id>/registrations/<reference>/receipt-…`.

## Membership

Four categories: **LT** Lifetime (paid once, never expires), **GM** General, **OM** Ordinary and **PM** Partial (students). GM, OM and PM are valid for 12 months at a time.

**Public endpoints** (`routes/membership.js`, no login, rate limited):

| Endpoint | Purpose |
|---|---|
| `GET /api/membership/info` | Fees, bank details, grace period |
| `POST /api/membership/applications` | Apply (multipart). Files: `photo` (image), `receipt` (image/PDF). No recommendation or certification is needed for any category. Returns a reference like `LT-20261106-7KQ2M9` (category, date applied, code) |
| `POST /api/membership/status` | Application status from the reference number or the NIC (`lookup`); the latest application for an NIC |
| `POST /api/membership/renew/lookup` | Membership number → short-lived renewal token (no NIC: older members have none on record). The year may be left out (`GM 0003`) when only one member has that serial |
| `GET /api/membership/renew/:token` | What the renewal page shows. After a number lookup the contact details are only hinted at (`in•••@gmail.com`); a personal link shows them in full |
| `POST /api/membership/renew/:token` | Submit a renewal or upgrade (`kind`, `to_category` for an upgrade, `payment_date`, `receipt`, optional contact updates; for an upgrade to Lifetime also the ICU training details) |

**Admin endpoints** are under `/api/membership/admin/*` (all need a login): applications review, member directory (add, edit, Excel download, deactivate/reactivate (optionally renewing or upgrading in the same step), renewal reminders, Renew / Upgrade with a payment received offline), ID applications for approved applications, renewals verification, fees, bank details and reminder settings. See the header comment in `routes/membership-admin.js` for the full list.

**How the lifecycle works:**
- **Approval:** creates a member with a membership number (suggested as `GM 0012/26`: category, 4-digit serial, year). Memberships start on the day the application was submitted. For GM/OM/PM the admin may confirm a different start date, and the membership is valid for one year from it. Lifetime members never expire.
- **Application statuses:** pending → approved or rejected, with "more info needed" while waiting on the applicant (and back to pending when it arrives).
- **Application form rules:** every field on the paper forms is required except WhatsApp, residential and office phones and higher qualifications (the same optional fields as SLNA's join form). SLNC and SLNA numbers and dates are required unless the applicant ticks "I don't have it yet". Titles, marital statuses and phone rules match SLNA's join form.
- **Status:** each member's status (active, renewal due, grace period, lapsed) is **calculated from `valid_until` and the grace setting**, so lapsing happens automatically without a job. Deactivation is a manual admin action.
- **Renewal before the grace period ends:** extends from the old expiry date. **Renewal after lapsing:** starts a new year from the verification date. **Upgrades:** GM → LT; OM → GM or LT; PM → OM, GM or LT, at the new category's fee. The member gets a number in the new category's series (the old one stays reserved). Upgrades to GM or OM run for 12 months with the same dates as a renewal; Lifetime never expires.
- **Reminders:** `npm run reminders` sends at most one reminder per stage and period, with a fresh personal renewal link: 30 and 7 days before expiry, on expiry, 14 days before the grace period ends, and on lapsing. Members with a pending renewal are skipped.

**Private files:** application photos, payment slips, signed pages and renewal slips are stored in `private-uploads/` (never served publicly; streamed only to logged-in admins). Keys mirror a future R2 private bucket:
```
membership/applications/<reference>/photo-<ts>-<rand>.jpg
membership/applications/<reference>/receipt-…
membership/renewals/<member id>/receipt-…
membership/members/<member id>/photo-…        (photos added by an admin)
```

**Email** goes through Resend (`lib/mail.js`). Until `RESEND_API_KEY` is set, emails are logged and skipped. The admin panel says so, and admins can copy a member's renewal link to send by WhatsApp or SMS.

## Notes

- **Public images:** saved as `uploads/<folder>/<timestamp>-<random>-<name>`. The database stores the public path (`/uploads/...`). Replaced or deleted images are removed from disk.
- **Not yet built:** the contact form and the import of existing (legacy) members.
- `uploads/`, `private-uploads/` and `.env` are not committed to git.

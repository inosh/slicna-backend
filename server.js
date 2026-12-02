// server.js
// Main entry point for the SLICNA backend API.
// Run with: npm start   (or: npm run dev  for auto-restart on changes)

const path = require('path');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const multer = require('multer');
require('dotenv').config();

const authRoutes = require('./routes/auth');
const newsRoutes = require('./routes/news');
const journalsRoutes = require('./routes/journals');
const eventsRoutes = require('./routes/events');
const eventsAdminRoutes = require('./routes/events-admin');
const milestonesRoutes = require('./routes/milestones');
const committeeRoutes = require('./routes/committee');
const settingsRoutes = require('./routes/settings');
const communityRoutes = require('./routes/community');
const albumsRoutes = require('./routes/albums');
const contactRoutes = require('./routes/contact');
const membershipRoutes = require('./routes/membership');
const membershipAdminRoutes = require('./routes/membership-admin');

const storage = require('./lib/storage');
const pool = require('./db/pool');

const app = express();
const PORT = process.env.PORT || 3001;

// Railway puts one proxy in front of the app. Trusting it makes req.ip the
// visitor's own address, so each rate limiter counts per visitor instead of
// treating everyone as one (which would let one person's failed logins or
// form posts block the whole site).
app.set('trust proxy', 1);

// crossOriginResourcePolicy is relaxed so the frontend (a different origin)
// can load images from /uploads.
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));

// Only the configured frontend origin(s) -- plus localhost for development --
// may call this API from a browser.
const allowedOrigins = (process.env.CORS_ORIGIN || '')
  .split(',')
  .map((origin) => origin.trim().replace(/\/+$/, ''))
  .filter(Boolean);

app.use(cors({
  origin(origin, callback) {
    if (!origin) return callback(null, true); // curl, server-to-server
    const normalized = origin.replace(/\/+$/, '');
    if (allowedOrigins.includes(normalized) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(normalized)) {
      return callback(null, true);
    }
    return callback(new Error('Not allowed by CORS'));
  },
  // Lets the admin panel save private downloads under the server's file name.
  exposedHeaders: ['Content-Disposition'],
}));

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Uploaded files live in the public R2 bucket. The database stores "/uploads/<key>";
// the website loads R2 directly, and this keeps older /uploads links working.
app.get('/uploads/*', (req, res) => {
  const key = storage.publicKeyFromPath(decodeURIComponent(req.path));
  if (!key) return res.status(404).json({ error: 'Not found.' });
  res.set('Cache-Control', 'public, max-age=86400');
  res.redirect(302, storage.publicUrl(key.split('/').map(encodeURIComponent).join('/')));
});

// --- Routes ---
app.use('/api/auth', authRoutes);
app.use('/api/news', newsRoutes);
app.use('/api/journals', journalsRoutes);
app.use('/api/events/admin', eventsAdminRoutes);
app.use('/api/events', eventsRoutes);
app.use('/api/milestones', milestonesRoutes);
app.use('/api/committee', committeeRoutes);
app.use('/api/settings', settingsRoutes);
app.use('/api/community', communityRoutes);
app.use('/api/albums', albumsRoutes);
app.use('/api/contact', contactRoutes);
// Admin routes first: /api/membership/admin/* all require a login.
app.use('/api/membership/admin', membershipAdminRoutes);
app.use('/api/membership', membershipRoutes);

// Also checks the database, so uptime monitoring notices a database outage
// (503) and not only a stopped server.
app.get('/api/health', async (req, res) => {
  try {
    await Promise.race([
      pool.query('SELECT 1'),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timed out')), 5000)),
    ]);
    res.json({ status: 'ok', message: 'SLICNA backend is running.', database: 'ok' });
  } catch (err) {
    console.error('Health check: database not reachable:', err.message);
    res.status(503).json({ status: 'error', message: 'The database is not reachable.', database: 'error' });
  }
});

app.use('/api', (req, res) => {
  res.status(404).json({ error: 'API endpoint not found.' });
});

// Readable messages for upload problems (file too large, wrong type, ...).
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({ error: 'That file is too large. Photos must be under 15MB, videos under 100MB, journal PDFs under 30MB, and membership documents under 10MB.' });
    }
    if (err.code === 'LIMIT_UNEXPECTED_FILE') {
      return res.status(400).json({ error: 'Too many files selected, or an unexpected file field was used.' });
    }
    return res.status(400).json({ error: 'File upload error: ' + err.message });
  }
  if (err.message && (err.message.includes('are allowed') || err.message.startsWith('Unexpected upload field'))) {
    return res.status(400).json({ error: err.message });
  }
  return next(err);
});

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);

  if (err.status === 404 || err.statusCode === 404) return res.status(404).json({ error: 'Not found.' });

  const statusCode = err.statusCode || 500;
  if (statusCode >= 500) console.error('Unhandled API error:', err);
  res.status(statusCode).json({
    error: statusCode >= 500
      ? 'The server could not complete this request. Please try again or contact the system administrator.'
      : err.message,
  });
});

if (storage.missing.length) console.warn(`[storage] File uploads will fail: missing ${storage.missing.join(', ')}.`);

app.listen(PORT, () => {
  console.log(`\nSLICNA backend API running at http://localhost:${PORT}`);
  console.log(`Health check: http://localhost:${PORT}/api/health\n`);
});

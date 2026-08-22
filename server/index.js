require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const path = require('path');

const app = express();

// ─── Security ───────────────────────────────────────────────
app.use(cors({
  origin: 'https://abikaz.name.ng',
  methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
}));
app.use(helmet({
  crossOriginResourcePolicy: { policy: 'cross-origin' },
  contentSecurityPolicy: {
    directives: {
      defaultSrc:     ["'self'"],
      scriptSrc:      ["'self'", "'unsafe-inline'", "'unsafe-hashes'", 'https://cdnjs.cloudflare.com'],
      scriptSrcAttr:  ["'unsafe-inline'"],
      styleSrc:       ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
      fontSrc:        ["'self'", 'https://fonts.gstatic.com'],
      imgSrc:         ["'self'", 'data:', 'blob:', '*.r2.cloudflarestorage.com'],
      connectSrc:     ["'self'", process.env.FRONTEND_URL || '*', '*.r2.cloudflarestorage.com'],
      scriptSrcElem:  ["'self'", "'unsafe-inline'", 'https://static.cloudflareinsights.com', 'https://cdnjs.cloudflare.com'],
      workerSrc:      ["'self'", 'blob:'],
      objectSrc:      ["'none'"],
      upgradeInsecureRequests: [],
    },
  },
}));

// ─── Dynamic config.js — exposes API URL to frontend ────────
app.get('/config.js', (req, res) => {
  res.setHeader('Content-Type', 'application/javascript');
  res.send(`window.DOCEASY_API = "${process.env.API_PUBLIC_URL || '/api'}";`);
});

// ─── Rate limiting ───────────────────────────────────────────
const limiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 200 });
const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 20 });
app.use('/api/', limiter);
app.use('/api/auth/', authLimiter);

// ─── Body parsing ─────────────────────────────────────────────
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// ─── Static frontend ─────────────────────────────────────────
app.use(express.static(path.join(__dirname, '../public')));

// ─── API Routes ──────────────────────────────────────────────
app.use('/api/auth',      require('./routes/auth'));
app.use('/api/admin',     require('./routes/admin'));
app.use('/api/templates', require('./routes/templates'));
app.use('/api/documents', require('./routes/documents'));
app.use('/api/share',     require('./routes/share'));
app.use('/api/ai',        require('./routes/ai'));

// ─── Health check ────────────────────────────────────────────
app.get('/api/health', (req, res) => res.json({ status: 'ok', app: 'DOCEASY' }));

// ─── SPA fallback ────────────────────────────────────────────
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, '../public/index.html'));
});

// ─── Error handler ───────────────────────────────────────────
app.use((err, req, res, next) => {
  console.error(err.stack);
  res.status(err.status || 500).json({ error: err.message || 'Internal server error' });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`🚀 DOCEASY running on port ${PORT}`);
});
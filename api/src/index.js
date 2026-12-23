const fs = require('fs');
require('dotenv').config();

const path = require('path');
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const authRoutes = require('./routes/auth');
const usersRoutes = require('./routes/users');
const healthRoutes = require('./routes/health');
const referenceRoutes = require('./routes/reference');
const productRoutes = require('./routes/products');
const stockRoutes = require('./routes/stock');
const requisitionRoutes = require('./routes/requisitions');
const movementRoutes = require('./routes/movements');
const siteTransferRoutes = require('./routes/site-transfers');
const quoteRoutes = require('./routes/quotes');
const jobRoutes = require('./routes/jobs');
const sheetsRoutes = require('./routes/sheets');
const fileRoutes = require('./routes/files');
const systemRoutes = require('./routes/system');
const permissionsRoutes = require('./routes/permissions');
const notificationRoutes = require('./routes/notifications');
const chatRoutes = require('./routes/chat');
const purchaseOrderRoutes = require('./routes/purchase-orders');
const purchaseLimitRoutes = require('./routes/purchase-limits');
const guiaDespachoRoutes = require('./routes/guia-despacho');
const fuelRoutes = require('./routes/fuel');
const vehicleRoutes = require('./routes/vehicles');
const voyageRoutes = require('./routes/voyages');
const legacyRoutes = require('./routes/legacy');
const { Database } = require('./db');

const app = express();
const server = http.createServer(app);
const PORT = process.env.PORT || 3000;

// Trust proxy (for rate limiting behind Cloudflare)
app.set('trust proxy', 1);

// CORS - allow frontend domain
app.use(cors({
  origin: process.env.CORS_ORIGIN || '*',
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));

// Rate limiting (frontend makes many calls per session — keep generous)
// In Cloudflare Workers, global timers are disallowed and Cloudflare WAF handles DDoS/rate limiting
const isWorker = typeof globalThis !== 'undefined' && (globalThis.__IS_CF_WORKER__ || typeof WebSocketPair !== 'undefined');
const noopMiddleware = (req, res, next) => next();

let limiter = noopMiddleware;
let authLimiter = noopMiddleware;

if (!isWorker) {
  try {
    limiter = rateLimit({
      windowMs: 15 * 60 * 1000,
      max: parseInt(process.env.RATE_LIMIT_MAX || '2000', 10),
      message: { status: 'error', message: 'Too many requests, please try again later' }
    });
    authLimiter = rateLimit({
      windowMs: 15 * 60 * 1000,
      max: 2000,
      message: { status: 'error', message: 'Too many auth attempts, please try again later' }
    });
  } catch (e) {
    limiter = noopMiddleware;
    authLimiter = noopMiddleware;
  }
}

app.use(limiter);

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// Initialize database
const db = new Database({ DB: null }); // Will be set by Cloudflare Workers binding
app.locals.db = db;

// Socket.io setup for real-time chat (Node/local only; Workers use HTTP polling)
let io = null;
const userSockets = new Map();

if (!isWorker) {
  io = new Server(server, {
    cors: {
      origin: process.env.CORS_ORIGIN || '*',
      methods: ['GET', 'POST'],
      credentials: true
    },
    transports: ['websocket', 'polling']
  });

  io.on('connection', (socket) => {
    const userId = socket.handshake.query.userId;
    if (userId) {
      userSockets.set(userId, socket.id);
      socket.join(`user:${userId}`);
      console.log(`Socket connected: userId=${userId}, socketId=${socket.id}`);
    }

    socket.on('joinConversation', (conversationId) => {
      if (conversationId) {
        socket.join(`conv:${conversationId}`);
        console.log(`Socket ${socket.id} joined conversation ${conversationId}`);
      }
    });

    socket.on('leaveConversation', (conversationId) => {
      if (conversationId) {
        socket.leave(`conv:${conversationId}`);
      }
    });

    socket.on('disconnect', () => {
      if (userId) {
        userSockets.delete(userId);
        console.log(`Socket disconnected: userId=${userId}`);
      }
    });
  });

  // Helper: emit to a conversation room
  io.toConversation = (conversationId, event, data) => {
    io.to(`conv:${conversationId}`).emit(event, data);
  };

  // Helper: emit to a specific user
  io.toUser = (userId, event, data) => {
    const socketId = userSockets.get(userId);
    if (socketId) {
      io.to(socketId).emit(event, data);
    }
  };
}

// Expose io for use in routes
app.locals.io = io;
app.locals.userSockets = userSockets;

// Routes
app.use('/api/v1/health', healthRoutes);
app.use('/api/v1/auth', authLimiter, authRoutes);
app.use('/api/v1/users', usersRoutes);
app.use('/api/v1/reference', referenceRoutes);
app.use('/api/v1/products', productRoutes);
app.use('/api/v1/stock', stockRoutes);
app.use('/api/v1/requisitions', requisitionRoutes);
app.use('/api/v1/movements', movementRoutes);
app.use('/api/v1/site-transfers', siteTransferRoutes);
app.use('/api/v1/quotes', quoteRoutes);
app.use('/api/v1/jobs', jobRoutes);
app.use('/api/v1/sheets', sheetsRoutes);
app.use('/api/v1/files', fileRoutes);
app.use('/api/v1/system', systemRoutes);
app.use('/api/v1/permissions', permissionsRoutes);
app.use('/api/v1/fuel', fuelRoutes);
app.use('/api/v1/vehicles', vehicleRoutes);
app.use('/api/v1/voyages', voyageRoutes);
app.use('/api/v1/legacy', legacyRoutes);

// New features: Notifications, Chat, Purchase Orders, Purchase Limits
app.use('/api/v1/notifications', notificationRoutes);
app.use('/api/v1/chat', chatRoutes);
app.use('/api/v1/purchase-orders', purchaseOrderRoutes);
app.use('/api/v1/limits', purchaseLimitRoutes);
app.use('/api/v1/guia-despacho', guiaDespachoRoutes);

// Serve the frontend statically for local dev
if (!isWorker && typeof express.static === 'function') {
  const uploadsDir = path.join(__dirname, '..', 'uploads');
  if (!fs.existsSync(uploadsDir)) { fs.mkdirSync(uploadsDir, { recursive: true }); }
  app.use('/uploads', express.static(uploadsDir));
  // Serve api.js with strict no-cache to prevent stale/corrupted cached copies
  app.use('/api.js', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.setHeader('Surrogate-Control', 'no-store');
    next();
  });
  app.use(express.static(path.join(__dirname, '..', '..', 'frontend'), {
    maxAge: 0
  }));
}

// 404 handler
app.use((req, res) => {
  res.status(404).json({ status: 'error', message: 'Route not found' });
});

// Error handler
app.use((err, req, res, next) => {
  console.error('Unhandled error:', err);
  res.status(500).json({ status: 'error', message: err.message || 'Internal server error' });
});

// Export for both CommonJS (local dev) and ES Modules (Cloudflare Worker bundling)
module.exports = app;
module.exports.default = app;

// For local development
if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`RECON ERP API running on port ${PORT}`);
    console.log(`  effective PORT = ${process.env.PORT} (source: ${process.env.PORT !== undefined ? 'environment variable' : '.env / default'})`);
    console.log(`  DB_PATH        = ${process.env.DB_PATH || '(default)'}`);
    console.log(`  Socket.io      : enabled for real-time chat`);
  });
  server.on('error', (err) => {
    console.error(`Failed to start server on port ${PORT}:`, err.message);
    process.exit(1);
  });
}

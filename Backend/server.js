// Must be the first import: ES modules evaluate all imports before any code here runs
import 'dotenv/config';

import app from './app.js';
import { connectDB, disconnectDB, getDBStatus } from './Database/database.js';
import { initializeRedis, shutdownRedis, default as redis } from './utils/redis.js';
import { configureCloudinary } from './utils/cloudinaryUpload.js';
import { startAllCronJobs, stopAllCronJobs } from './jobs/cronRegistry.js';
import { validateCronEnv } from './config/cronConfig.js';
import {
  initializeBigQuerySchema,
  checkBigQueryConfig,
} from './Services/analytics/bigQueryService.js';

const PORT = Number(process.env.PORT) || 8000;
const HOST = '0.0.0.0';
// Render sends SIGKILL 30s after SIGTERM by default
const SHUTDOWN_TIMEOUT_MS = 25000;

/* ================= ENV VALIDATION ================= */
const validateEnvVariables = () => {
  const required = [
    'NODE_ENV',
    'MONGO_URI',
    'JWT_SECRET_KEY',
    'JWT_EXPIRES_TIME',
    'COOKIE_EXPIRES_TIME',
    'CLOUDINARY_CLOUD_NAME',
    'CLOUDINARY_API_KEY',
    'CLOUDINARY_API_SECRET',
    'SMTP_SERVICE',
    'SMTP_MAIL',
    'SMTP_PASSWORD',
    'FRONTEND_URL',
    'SESSION_SECRET',
    'REDIS_HOST',
    'REDIS_PORT',
    'REDIS_PASSWORD',
  ];

  const missing = required.filter((key) => !process.env[key]);
  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
  }

  // Warn (not exit) about missing cron alert channels
  const cronWarnings = validateCronEnv();
  if (cronWarnings.length > 0) {
    console.warn('Cron alert channel warnings:');
    cronWarnings.forEach((w) => console.warn(`   - ${w}`));
  }

  console.log('Environment variables validated');
};

/* ================= SHUTDOWN ================= */
let server;
let shuttingDown = false;

const shutdown = async (reason, exitCode) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${reason} received. Shutting down...`);

  setTimeout(() => {
    console.error('Forcing shutdown after timeout');
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS).unref();

  let code = exitCode;
  try {
    await stopAllCronJobs();
    if (server?.listening) {
      await new Promise((resolve) => server.close(resolve));
    }
    await Promise.allSettled([shutdownRedis(), disconnectDB()]);
  } catch (error) {
    console.error('Error during shutdown:', error);
    code = 1;
  }
  process.exit(code);
};

process.on('SIGTERM', () => shutdown('SIGTERM', 0));
process.on('SIGINT', () => shutdown('SIGINT', 0));
process.on('uncaughtException', (err) => {
  console.error('Uncaught exception:', err);
  shutdown('uncaughtException', 1);
});
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled rejection:', reason);
  shutdown('unhandledRejection', 1);
});

/* ================= BIGQUERY (NON-CRITICAL) ================= */
const initializeAnalytics = async () => {
  try {
    const bqConfig = await checkBigQueryConfig();
    if (!bqConfig.configured) {
      console.warn('[BigQuery] Not configured, skipping init. Missing:', bqConfig.missing.join(', '));
      return;
    }
    await initializeBigQuerySchema();
    console.log('[BigQuery] Schema initialization complete');
  } catch (error) {
    console.warn('[BigQuery] Initialization failed, continuing:', error.message);
  }
};

/* ================= START SERVER ================= */
const listen = () =>
  new Promise((resolve, reject) => {
    server = app.listen(PORT, HOST);
    server.once('error', reject);
    server.once('listening', () => {
      server.off('error', reject);
      server.on('error', (error) => {
        console.error('Server error:', error);
        shutdown('Server error', 1);
      });
      resolve();
    });

    // Outlive the proxy's idle connections to avoid intermittent 502s
    server.keepAliveTimeout = 120000;
    server.headersTimeout = 121000;
  });

const startServer = async () => {
  try {
    validateEnvVariables();
    configureCloudinary();

    await initializeRedis();
    console.log(`Redis status: ${redis?.isReady ? 'Connected' : 'Not connected'}`);

    await connectDB();

    // Open the port before slow, non-request-serving setup
    await listen();

    const dbStatus = getDBStatus();
    console.log(`Server listening on ${HOST}:${PORT} (${process.env.NODE_ENV})`);
    if (dbStatus.isConnected) {
      console.log(`Database: ${dbStatus.name}, models loaded: ${dbStatus.models.length}`);
    }

    await initializeAnalytics();

    // Order is enforced inside cronRegistry.js
    if (!shuttingDown) await startAllCronJobs();
  } catch (error) {
    console.error('Failed to start server:', error);
    await shutdown('Startup failure', 1);
  }
};

startServer();
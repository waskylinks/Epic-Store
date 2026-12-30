import express from 'express';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import session from 'express-session';
import passport from 'passport';
import { RedisStore } from 'connect-redis';

import { PaymentFactory } from './Services/payment/paymentFactory.js';
import redis from './utils/redis.js';
import { getDBStatus } from './Database/database.js';

import {
  helmetConfig,
  corsOptions,
  hppProtection,
  additionalSecurityHeaders,
  startupGuards,
} from './middleware/security.js';

import { webhookLimiter } from './middleware/rateLimiter.js';

import userRoutes from './routes/user-route.js';
import productRoutes from './routes/products-route.js';
import customerOrderRoutes from './routes/customer-order-routes.js';
import adminOrderRoutes from './routes/admin-order-routes.js';
import refundRoutes from './routes/refund-routes.js';
import returnRoutes from './routes/return-routes.js';
import oauthRoutes from './routes/oauth-routes.js';
import paymentRoutes from './routes/payment-routes.js';
import receiptRoutes from './routes/receipts-routes.js';
import wishlistRoutes from './routes/wishlist-routes.js';
import cartRoutes from './routes/cart-routes.js';
import shippingRoutes from './routes/shipping-routes.js';
import discountRoutes from './routes/discount-routes.js';
import checkoutRoutes from './routes/checkout-routes.js';
import analyticsRoutes from './routes/analytics-routes-index.js';
import adminStatsRoutes from './routes/admin-stats-routes.js';
import discountAnalyticsRoutes from './routes/discount-analytics-routes.js';
import recoveryEmailRoutes from './routes/recovery-email-routes.js';
import seoRoutes from './routes/seo-routes.js';
import cronRoutes from './routes/cronRoutes.js';
import analyticsObservabilityRoutes from './routes/analyticsObservabilityRoutes.js';
import analyticsEventRoutes from './routes/analytics-event-routes.js';

import { trackAttribution } from './middleware/attributionMiddleware.js';
import { sessionMiddleware } from './middleware/sessionMiddleware.js';
import { identityMiddleware } from './middleware/identityMiddleware.js';
import redirectHandler from './middleware/redirectHandler.js';

import './config/passport.js';

const app = express();
const isProduction = process.env.NODE_ENV === 'production';
const isDevelopment = process.env.NODE_ENV === 'development';

// Render terminates TLS at a proxy. Without this, secure cookies are never set
app.set('trust proxy', 1);
app.disable('x-powered-by');

/* ================= HEALTH (BEFORE EVERYTHING) ================= */
// Liveness: point Render's health check here
app.get('/health', (_req, res) => res.status(200).json({ status: 'ok' }));

// Readiness: for your own monitoring
app.get('/ready', (_req, res) => {
  const database = Boolean(getDBStatus().isConnected);
  const cache = Boolean(redis?.isReady);
  res.status(database && cache ? 200 : 503).json({ database, cache });
});

/* ================= WEBHOOKS (MUST BE BEFORE BODY PARSERS) ================= */
const webhookHandler = (provider) => async (req, res) => {
  try {
    const service = PaymentFactory.getService(provider);
    if (typeof service?.handleWebhook !== 'function') {
      console.error(`${provider} webhook service unavailable`);
      return res.status(500).json({ message: 'Webhook service unavailable' });
    }
    return await service.handleWebhook(req, res);
  } catch (err) {
    console.error(`${provider} webhook error:`, err);
    if (res.headersSent) return undefined;
    return res.status(500).json({ message: 'Webhook processing failed' });
  }
};

['stripe', 'paystack', 'flutterwave'].forEach((provider) => {
  app.post(
    `/api/v1/payment/webhook/${provider}`,
    webhookLimiter,
    express.raw({ type: 'application/json' }),
    webhookHandler(provider)
  );
});

/* ================= SECURITY HEADERS + CORS ================= */
// Before the parsers, so 400/413 responses still carry CORS headers
startupGuards(app);
app.use(cors(corsOptions));
app.use(helmetConfig);
app.use(additionalSecurityHeaders);

/* ================= BODY PARSERS ================= */
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));
app.use(cookieParser());

app.use((req, res, next) => {
  const contentType = req.headers['content-type'] || '';
  if (contentType.includes('multipart/form-data')) return next();
  return hppProtection(req, res, next);
});

/* ================= SESSION ================= */
app.use(
  session({
    store: new RedisStore({
      client: redis,
      prefix: 'epicstore:session:',
      ttl: 900,
    }),
    secret: process.env.SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    cookie: {
      maxAge: 1000 * 60 * 15,
      httpOnly: true,
      secure: isProduction,
      sameSite: 'lax',
    },
    name: 'oauth.sid',
  })
);

app.use(passport.initialize());

/* ================= REQUEST LOGGING (DEVELOPMENT ONLY) ================= */
if (isDevelopment) {
  app.use((req, _res, next) => {
    if (req.method === 'POST' || req.method === 'PUT') {
      console.log('Incoming Request:', {
        method: req.method,
        path: req.originalUrl,
        contentType: req.headers['content-type'],
        bodyKeys: req.body ? Object.keys(req.body) : [],
      });
    }
    next();
  });
}

/* ================= TRACKING ================= */
app.use(sessionMiddleware);   // sets req.sessionId + epicstore_sid cookie
app.use(identityMiddleware);  // sets req.anonymousId + epicstore_anon cookie
app.use(trackAttribution);    // sets req.attribution (must stay last in this group)

/* ================= ROUTES ================= */
app.use('/api/v1/admin/cron', cronRoutes);
app.use('/api/v1', userRoutes);
app.use('/api/v1', productRoutes);
app.use('/api/v1/oauth', oauthRoutes);
app.use('/api/v1/payment', paymentRoutes);

app.use('/api/v1', customerOrderRoutes);
app.use('/api/v1', adminOrderRoutes);
app.use('/api/v1', refundRoutes);
app.use('/api/v1', returnRoutes);

app.use('/api/v1/receipts', receiptRoutes);
app.use('/api/v1/wishlist', wishlistRoutes);
app.use('/api/v1/cart', cartRoutes);

app.use('/api/v1/shipping', shippingRoutes);
app.use('/api/v1/discounts', discountRoutes);
app.use('/api/v1/recovery', recoveryEmailRoutes);
app.use('/api/v1/checkout', checkoutRoutes);
app.use('/api/v1', seoRoutes);

app.use('/api/v1/analytics', analyticsEventRoutes);
app.use('/api/v1/analytics', analyticsRoutes);

app.use('/api/v1/admin', adminStatsRoutes);
app.use('/api/v1/admin/analytics', analyticsObservabilityRoutes);
app.use('/api/v1/discount-analytics', discountAnalyticsRoutes);

app.use(redirectHandler);

/* ================= 404 ================= */
app.use((_req, res) => {
  res.status(404).json({ success: false, message: 'Route not found' });
});

/* ================= ERROR HANDLER ================= */
app.use((err, req, res, next) => {
  const statusCode = err.statusCode || err.status || 500;

  console.error('ERROR', {
    method: req.method,
    path: req.path,
    message: err.message,
    stack: err.stack,
    statusCode,
  });

  if (res.headersSent) return next(err);

  const exposeMessage = isDevelopment || (statusCode >= 400 && statusCode < 500);

  return res.status(statusCode).json({
    success: false,
    message: exposeMessage ? err.message : 'An error occurred',
    ...(isDevelopment && { stack: err.stack }),
  });
});

export default app;
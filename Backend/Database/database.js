import mongoose from 'mongoose';

/**
 * MongoDB connection handler: startup retries, connection monitoring, disconnect.
 * Process signals are handled in server.js, not here.
 */

const MAX_ATTEMPTS = 5;
const RETRY_DELAY_MS = 5000;

const connectionOptions = () => ({
  maxPoolSize: 10,
  minPoolSize: 2,
  serverSelectionTimeoutMS: 5000,
  socketTimeoutMS: 45000,
  retryWrites: true,
  retryReads: true,
  w: 'majority',
  // Production indexes must be created by a deploy step
  autoIndex: process.env.NODE_ENV === 'development',
});

// Registered once, before the first connect, so no events are missed
mongoose.connection.on('connected',    () => console.log('MongoDB connected'));
mongoose.connection.on('disconnected', () => console.warn('MongoDB disconnected'));
mongoose.connection.on('reconnected',  () => console.log('MongoDB reconnected'));
mongoose.connection.on('close',        () => console.log('MongoDB connection closed'));
mongoose.connection.on('error',   (err) => console.error('MongoDB connection error:', err.message));

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const connectDB = async () => {
  if (mongoose.connection.readyState === 1) return;

  if (!process.env.MONGO_URI) {
    throw new Error('MONGO_URI is not defined in environment variables');
  }

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      await mongoose.connect(process.env.MONGO_URI, connectionOptions());
      return;
    } catch (error) {
      console.error(`MongoDB connection attempt ${attempt}/${MAX_ATTEMPTS} failed:`, error.message);

      if (attempt === MAX_ATTEMPTS) {
        throw new Error('Database connection failed after all retries', { cause: error });
      }
      await delay(RETRY_DELAY_MS);
    }
  }
};

export const disconnectDB = async () => {
  if (mongoose.connection.readyState === 0) return;
  await mongoose.connection.close();
};

export const getDBStatus = () => ({
  isConnected: mongoose.connection.readyState === 1,
  readyState: mongoose.connection.readyState,
  host: mongoose.connection.host,
  name: mongoose.connection.name,
  models: Object.keys(mongoose.connection.models),
});

export default connectDB;
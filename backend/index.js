import express from 'express';
import mongoose from 'mongoose';
import cors from 'cors';
import dotenv from 'dotenv';
import rateLimit from 'express-rate-limit';
import authRoutes from './routes/authRoutes.js';
import repositoryRoutes from './routes/repositoryRoutes.js';
import scanRoutes from './routes/scanRoutes.js';
import githubRoutes from './routes/githubRoutes.js';
import adminRoutes from './routes/adminRoutes.js';

// Load environment variables
dotenv.config();

// The server refuses to start without a strong signing secret for login tokens.
if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
  console.error('JWT_SECRET must be set in backend/.env and be at least 32 characters long.');
  console.error('Generate one with: node -e "console.log(require(\'crypto\').randomBytes(48).toString(\'hex\'))"');
  process.exit(1);
}

const app = express();
const PORT = process.env.PORT || 5000;
const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://localhost:27017/securecodehub';
const FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:5173';
// The in-memory database loses all data when the server stops. It is allowed only when set explicitly.
const ALLOW_MEMORY_DB = process.env.ALLOW_MEMORY_DB === 'true';

app.disable('x-powered-by');

// Middleware
app.use(cors({
  origin: FRONTEND_URL,
  credentials: true
}));
app.use(express.json({ limit: '100kb' }));

// Limit login and registration attempts to slow down password guessing.
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { message: 'Too many attempts. Please try again in 15 minutes.' }
});
app.use(['/login', '/register'], authLimiter);

// Database connection
const maskedURI = MONGODB_URI.replace(/:([^:@]+)@/, ':****@');
console.log(`Connecting to MongoDB at: ${maskedURI}`);

mongoose.connect(MONGODB_URI, {
  serverSelectionTimeoutMS: 5000 // 5 seconds timeout
})
  .then(() => {
    console.log('MongoDB Connected Successfully.');
  })
  .catch(async (err) => {
    console.error('MongoDB connection error:', err.message || err);
    console.error('Tip: Check MONGODB_URI in backend/.env and that your IP is allowed in MongoDB Atlas Network Access.');

    if (!ALLOW_MEMORY_DB) {
      console.error('Stopping: the database is not reachable. Set ALLOW_MEMORY_DB=true only for local testing.');
      process.exit(1);
    }

    console.warn('WARNING: using a temporary in-memory database. Data will be lost when the server stops.');
    try {
      const { MongoMemoryServer } = await import('mongodb-memory-server');
      const mongoServer = await MongoMemoryServer.create();
      const inMemoryUri = mongoServer.getUri();
      await mongoose.connect(inMemoryUri);
      console.log('In-memory MongoDB Connected Successfully at:', inMemoryUri);
    } catch (fallbackErr) {
      console.error('Failed to start in-memory MongoDB:', fallbackErr);
    }
  });

// Root check route
app.get('/', (req, res) => {
  res.json({ message: 'Secure CodeHub API is running.' });
});

// Authentication routes
app.use('/', authRoutes);

// Repository routes
app.use('/api/repository', repositoryRoutes);

// Scan routes
app.use('/api/scan', scanRoutes);

// GitHub routes
app.use('/api/github', githubRoutes);

// Admin routes
app.use('/api/admin', adminRoutes);

// 404 for unknown routes
app.use((req, res) => {
  res.status(404).json({ message: 'Not found.' });
});

// Global Error Handler: log details on the server, return only a generic message to the client
app.use((err, req, res, next) => {
  console.error(err.stack);
  res.status(500).json({ message: 'An internal server error occurred.' });
});

// Start Server
app.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
});

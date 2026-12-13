import express from 'express';
import rateLimit from 'express-rate-limit';
import { startScan, getScanResults, getScanHistory, deleteScanHistory, getScanStats } from '../controllers/scanController.js';
import { requireAuth } from '../middleware/auth.js';

const router = express.Router();

// Every scan calls the paid Gemini API, so starting scans is limited per user.
const scanLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: (req) => req.user?.id || req.ip,
  message: { message: 'Too many scans started. Please wait before starting another.' }
});

router.use(requireAuth);

router.post('/start', scanLimiter, startScan);
router.get('/results/:repositoryId', getScanResults);
router.get('/history/:userId', getScanHistory);
router.delete('/history/:id', deleteScanHistory);
router.get('/stats/:userId', getScanStats);

export default router;

import express from 'express';
import { getRecentActivity } from '../controllers/adminController.js';
import { requireAuth, requireAdmin } from '../middleware/auth.js';

const router = express.Router();

router.use(requireAuth, requireAdmin);

router.get('/recent-activity', getRecentActivity);

export default router;

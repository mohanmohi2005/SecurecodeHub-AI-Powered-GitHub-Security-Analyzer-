import express from 'express';
import { addRepository, getRepository, getRepositoryFile } from '../controllers/repositoryController.js';
import { requireAuth } from '../middleware/auth.js';

const router = express.Router();

router.use(requireAuth);

router.post('/add', addRepository);
router.get('/:id', getRepository);
router.get('/:id/file', getRepositoryFile);

export default router;

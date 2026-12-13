import express from 'express';
import { registerUser, loginUser, deleteUser } from '../controllers/authController.js';
import { requireAuth } from '../middleware/auth.js';

const router = express.Router();

router.post('/register', registerUser);
router.post('/login', loginUser);
router.delete('/delete-account/:id', requireAuth, deleteUser);

export default router;

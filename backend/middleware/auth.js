import jwt from 'jsonwebtoken';
import User from '../models/User.js';

// Verifies the Bearer token and loads the current account.
// The user id comes only from the signed token, never from the request body or URL.
export const requireAuth = async (req, res, next) => {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) {
    return res.status(401).json({ message: 'Please sign in to continue.' });
  }

  let payload;
  try {
    payload = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
  } catch {
    return res.status(401).json({ message: 'Your session has expired. Please sign in again.' });
  }

  try {
    // Reading the role from the database means a deleted or demoted account loses access at once.
    const user = await User.findById(payload.sub).select('role');
    if (!user) {
      return res.status(401).json({ message: 'Your account no longer exists.' });
    }
    req.user = { id: String(user._id), role: user.role };
    next();
  } catch (err) {
    next(err);
  }
};

export const requireAdmin = (req, res, next) => {
  if (req.user?.role !== 'admin') {
    return res.status(403).json({ message: 'Admins only.' });
  }
  next();
};

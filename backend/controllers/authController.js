import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import User from '../models/User.js';
import Repository from '../models/Repository.js';
import ScanHistory from '../models/ScanHistory.js';
import Vulnerability from '../models/Vulnerability.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Used when the email is unknown, so login takes the same time either way.
const DUMMY_HASH = bcrypt.hashSync('timing-equaliser-not-a-real-password', 12);

const publicUser = (u) => ({ _id: u._id, name: u.name, email: u.email, role: u.role });

const signToken = (user) =>
  jwt.sign({ sub: String(user._id) }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '2h' });

export const registerUser = async (req, res) => {
  try {
    const { name, email, password } = req.body;

    if (typeof name !== 'string' || typeof email !== 'string' || typeof password !== 'string') {
      return res.status(400).json({ message: 'Name, email and password are required.' });
    }

    const cleanName = name.trim();
    const cleanEmail = email.trim().toLowerCase();

    if (!cleanName || cleanName.length > 100) {
      return res.status(400).json({ message: 'Name must be between 1 and 100 characters.' });
    }
    if (cleanEmail.length > 254 || !EMAIL_RE.test(cleanEmail)) {
      return res.status(400).json({ message: 'Please enter a valid email address.' });
    }
    if (password.length < 8 || password.length > 128) {
      return res.status(400).json({ message: 'Password must be between 8 and 128 characters.' });
    }

    const userExists = await User.findOne({ email: cleanEmail });
    if (userExists) {
      return res.status(400).json({ message: 'Registration failed. Try a different email.' });
    }

    const hashedPassword = await bcrypt.hash(password, 12);

    // The role is never read from the request. Every new account is a normal user.
    // Admins are promoted directly in the database.
    const newUser = await User.create({
      name: cleanName,
      email: cleanEmail,
      password: hashedPassword,
      role: 'user'
    });

    return res.status(201).json(publicUser(newUser));
  } catch (error) {
    console.error('Registration Error:', error);
    return res.status(500).json({ message: 'Server error during registration.' });
  }
};

export const loginUser = async (req, res) => {
  try {
    const { email, password } = req.body;

    if (typeof email !== 'string' || typeof password !== 'string' || !email || !password) {
      return res.status(400).json({ message: 'Email and password are required.' });
    }

    const user = await User.findOne({ email: email.trim().toLowerCase() }).select('+password');
    const isMatch = await bcrypt.compare(password, user ? user.password : DUMMY_HASH);

    if (!user || !isMatch) {
      return res.status(401).json({ message: 'Invalid email or password.' });
    }

    return res.status(200).json({ token: signToken(user), user: publicUser(user) });
  } catch (error) {
    console.error('Login Error:', error);
    return res.status(500).json({ message: 'Server error during login.' });
  }
};

export const deleteUser = async (req, res) => {
  try {
    const { id } = req.params;

    // Users can delete only their own account. Admins can delete any account.
    if (id !== req.user.id && req.user.role !== 'admin') {
      return res.status(403).json({ message: 'You can only delete your own account.' });
    }

    const user = await User.findByIdAndDelete(id);
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    // Remove the account's data as well.
    const repos = await Repository.find({ userId: id }).select('_id');
    await Vulnerability.deleteMany({ repositoryId: { $in: repos.map(r => r._id) } });
    await ScanHistory.deleteMany({ userId: id });
    await Repository.deleteMany({ userId: id });

    return res.status(200).json({ message: 'Account deleted successfully' });
  } catch (error) {
    console.error('Delete User Error:', error);
    return res.status(500).json({ message: 'Server error during account deletion.' });
  }
};

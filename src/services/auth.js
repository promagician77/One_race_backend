import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { fail } from '../utils/errors.js';

const SECRET = process.env.JWT_SECRET || 'dev-only-secret-change-in-production';
const EXPIRES_IN = '7d';
const BCRYPT_ROUNDS = 10;

if (!process.env.JWT_SECRET && process.env.NODE_ENV === 'production') {
  throw new Error('JWT_SECRET must be set in production.');
}

export const hashPassword = (plain) => bcrypt.hash(plain, BCRYPT_ROUNDS);
export const verifyPassword = (plain, hash) => bcrypt.compare(plain, hash);

export const signToken = (player) =>
  jwt.sign({ sub: player.id, username: player.username }, SECRET, { expiresIn: EXPIRES_IN });

export function verifyToken(token) {
  try {
    return jwt.verify(token, SECRET);
  } catch {
    throw fail('UNAUTHORIZED', 'Your session expired. Sign in again.');
  }
}

/** Strip anything the client should never see. */
export const publicPlayer = (p) => ({
  id: p.id,
  username: p.username,
  cash: p.cash,
  neighborhood: p.neighborhood,
  streetCredit: p.streetCredit,
  rank: p.rank,
  totalRaces: p.totalRaces,
  wins: p.wins,
  activeCarId: p.activeCarId,
});

export function validateCredentials(username, password) {
  if (!username || username.length < 3 || username.length > 20)
    throw fail('VALIDATION_FAILED', 'Username must be 3 to 20 characters.');
  if (!/^[A-Za-z0-9_]+$/.test(username))
    throw fail('VALIDATION_FAILED', 'Username can only use letters, numbers, and underscores.');
  if (!password || password.length < 8)
    throw fail('VALIDATION_FAILED', 'Password must be at least 8 characters.');
}

export function authMiddleware(req, _res, next) {
  const header = req.get('Authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return next(fail('UNAUTHORIZED', 'Sign in to continue.'));
  try {
    req.playerId = verifyToken(token).sub;
    next();
  } catch (e) {
    next(e);
  }
}

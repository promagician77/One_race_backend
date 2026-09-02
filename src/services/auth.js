// Accounts and sessions.
//
// Two backends behind one interface. With Supabase configured, accounts live
// in Supabase Auth and the token the client holds is a Supabase session token.
// Without it, the server hashes passwords itself and signs its own JWTs so a
// fresh checkout runs with no infrastructure.
//
// The HTTP contract is identical either way: /auth/register and /auth/login
// take a username and password and return { token, player }. The Godot client
// cannot tell the difference, which is why contract v1.0 does not move.

import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { fail } from '../utils/errors.js';
import { supabase, supabaseAuth, supabaseEnabled } from './supabase.js';
import { repo } from './repo.js';

const SECRET = process.env.JWT_SECRET || 'dev-only-secret-change-in-production';
const EXPIRES_IN = '7d';
const BCRYPT_ROUNDS = 10;

// Optional. When set, Supabase tokens are verified locally instead of costing
// a network round trip on every authenticated request.
const SUPABASE_JWT_SECRET = process.env.SUPABASE_JWT_SECRET || '';

if (!supabaseEnabled && !process.env.JWT_SECRET && process.env.NODE_ENV === 'production') {
  throw new Error('JWT_SECRET must be set in production.');
}

export const hashPassword = (plain) => bcrypt.hash(plain, BCRYPT_ROUNDS);
export const verifyPassword = (plain, hash) => bcrypt.compare(plain, hash);

export const signToken = (player) =>
  jwt.sign({ sub: player.id, username: player.username }, SECRET, { expiresIn: EXPIRES_IN });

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

/** Deliberately loose: only sending mail proves an address works. */
function validateEmail(email) {
  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))
    throw fail('VALIDATION_FAILED', 'Enter a valid email address.');
}

// ─────────────────────────────────────────────────────────────
// REGISTER
// ─────────────────────────────────────────────────────────────

export async function registerAccount({ username, password, email, startingCash }) {
  validateCredentials(username, password);

  if (await repo.findPlayerByUsername(username))
    throw fail('USERNAME_TAKEN', 'That name is taken. Try another.');

  if (!supabaseEnabled) {
    const player = await repo.createPlayer({
      username,
      email: email ?? null,
      passwordHash: await hashPassword(password),
      cash: startingCash,
    });
    return { player, token: signToken(player) };
  }

  validateEmail(email);

  // Confirmed on creation: this is a game account, and making players wait on
  // a confirmation mail before their first race would lose most of them.
  const created = await supabase.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: { username },
  });

  if (created.error) {
    if (/already/i.test(created.error.message))
      throw fail('EMAIL_TAKEN', 'That email already has an account.');
    throw fail('VALIDATION_FAILED', created.error.message);
  }

  const authUser = created.data.user;

  let player;
  try {
    player = await repo.createPlayer({
      id: authUser.id,
      username,
      email,
      cash: startingCash,
    });
  } catch (e) {
    // The auth user exists but has no player row, so the account is unusable.
    // Remove it rather than leaving a ghost that blocks the email forever.
    await supabase.auth.admin.deleteUser(authUser.id).catch(() => {});
    throw e;
  }

  const session = await supabaseAuth.auth.signInWithPassword({ email, password });
  if (session.error) throw fail('UNAUTHORIZED', session.error.message);

  return { player, token: session.data.session.access_token };
}

// ─────────────────────────────────────────────────────────────
// LOGIN
// ─────────────────────────────────────────────────────────────

export async function authenticate({ username, password }) {
  // The register path enforces this charset; enforce it here too so raw
  // pattern characters never reach the case-insensitive lookup.
  if (typeof username !== 'string' || !/^[A-Za-z0-9_]+$/.test(username))
    throw fail('UNAUTHORIZED', 'Wrong racer name or password.');

  if (!username || !password)
    throw fail('VALIDATION_FAILED', 'Enter a username and password.');

  const player = await repo.findPlayerByUsername(username);

  // Same message whether the name is unknown or the password is wrong, so the
  // endpoint cannot be used to find out which racer names exist.
  const wrong = () => fail('UNAUTHORIZED', 'That username or password is incorrect.');

  if (!supabaseEnabled) {
    if (!player || !(await verifyPassword(password, player.passwordHash))) throw wrong();
    await repo.updatePlayer(player.id, { lastSeenAt: new Date().toISOString() });
    return { player, token: signToken(player) };
  }

  // Players sign in with a racer name; Supabase Auth works on email. The
  // lookup happens here so the client never has to know the difference.
  if (!player || !player.email) throw wrong();

  const session = await supabaseAuth.auth.signInWithPassword({
    email: player.email,
    password,
  });
  if (session.error) throw wrong();

  await repo.updatePlayer(player.id, { lastSeenAt: new Date().toISOString() });
  return { player, token: session.data.session.access_token };
}

// ─────────────────────────────────────────────────────────────
// SESSIONS
// ─────────────────────────────────────────────────────────────

/** Resolve a bearer token to a player id, or throw. */
export async function playerIdFromToken(token) {
  const requireSub = (payload) => {
    // Supabase's anon/service keys are JWTs signed with the same project
    // secret but carry no subject. "Signed" is not "is a player".
    if (!payload || typeof payload.sub !== 'string' || payload.sub === '')
      throw fail('UNAUTHORIZED', 'Your session expired. Sign in again.');
    return payload.sub;
  };

  if (!supabaseEnabled) {
    try {
      return requireSub(jwt.verify(token, SECRET));
    } catch {
      throw fail('UNAUTHORIZED', 'Your session expired. Sign in again.');
    }
  }

  // Local verification when the project's JWT secret is available, because
  // otherwise every authenticated request costs a round trip to Supabase.
  if (SUPABASE_JWT_SECRET) {
    try {
      return requireSub(jwt.verify(token, SUPABASE_JWT_SECRET));
    } catch {
      throw fail('UNAUTHORIZED', 'Your session expired. Sign in again.');
    }
  }

  const { data, error } = await supabaseAuth.auth.getUser(token);
  if (error || !data?.user) throw fail('UNAUTHORIZED', 'Your session expired. Sign in again.');
  return data.user.id;
}

/** Kept for the offline path and existing tests. */
export function verifyToken(token) {
  try {
    return jwt.verify(token, SECRET);
  } catch {
    throw fail('UNAUTHORIZED', 'Your session expired. Sign in again.');
  }
}

export async function authMiddleware(req, _res, next) {
  const header = req.get('Authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return next(fail('UNAUTHORIZED', 'Sign in to continue.'));
  try {
    req.playerId = await playerIdFromToken(token);
    next();
  } catch (e) {
    next(e);
  }
}

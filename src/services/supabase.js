// Supabase connection.
//
// The server talks to Supabase with the service-role key, which bypasses Row
// Level Security. That is deliberate: the API is the only thing that touches
// the database, and it enforces the game's own rules. The key must never be
// sent to the client.
//
// When SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are absent the server falls
// back to in-memory storage and its own bcrypt/JWT auth, so the test suite and
// a fresh checkout both run with no infrastructure at all.

import { createClient } from '@supabase/supabase-js';
import ws from 'ws';

const URL = process.env.SUPABASE_URL || '';
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const ANON_KEY = process.env.SUPABASE_ANON_KEY || '';

export const supabaseEnabled = Boolean(URL && SERVICE_KEY);

if (!supabaseEnabled && process.env.NODE_ENV === 'production') {
  throw new Error(
    'SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set in production. ' +
    'The in-memory fallback loses every account on restart.'
  );
}

// Node 20 has no global WebSocket, and the client builds its Realtime
// transport at construction whether or not we subscribe to anything.
// Supplying ws keeps the import from throwing. Node 22 can drop this.
const OPTIONS = {
  auth: { autoRefreshToken: false, persistSession: false },
  realtime: { transport: ws },
};

/**
 * Database access and admin operations. Bypasses Row Level Security.
 *
 * Never sign a user in on this client. `signInWithPassword` stores the
 * session on whichever client makes the call, and every later request from
 * that client then carries the *user's* token instead of the service key --
 * so it stops bypassing RLS and the database starts refusing writes. That
 * failure only shows up once a second account is created, which is exactly
 * the kind of bug that reaches production.
 */
export const supabase = supabaseEnabled ? createClient(URL, SERVICE_KEY, OPTIONS) : null;

if (supabaseEnabled && !ANON_KEY) {
  throw new Error(
    'SUPABASE_ANON_KEY must be set alongside the service-role key: user sign-in ' +
    'runs on the anon client so it cannot disturb the service-role session.'
  );
}

/**
 * User-facing auth only: signing in, and validating a token. Holds the anon
 * key, so a session picked up here can do no damage. Kept separate from the
 * client above for the reason spelled out there.
 */
export const supabaseAuth = supabaseEnabled ? createClient(URL, ANON_KEY, OPTIONS) : null;

/** Turn a PostgREST error into the shape the API's error handler expects. */
export function dbFail(error, context) {
  const err = new Error(`${context}: ${error.message}`);
  err.code = 'DB_ERROR';
  err.status = 500;
  err.detail = error.details ?? null;
  return err;
}

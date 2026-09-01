// Storage selection.
//
// Supabase when it is configured, in-memory otherwise. Both implement the same
// interface, so nothing downstream knows or cares which is active.

import { supabaseEnabled } from './supabase.js';
import { repoMemory } from './repoMemory.js';
import { repoSupabase } from './repoSupabase.js';

export const repo = supabaseEnabled ? repoSupabase : repoMemory;

/** Which backend is live. Logged at boot so it is never a mystery. */
export const repoKind = supabaseEnabled ? 'supabase' : 'memory';

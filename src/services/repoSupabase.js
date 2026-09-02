// Supabase-backed storage.
//
// Implements the same interface as repoMemory.js. Columns are quoted camelCase
// in the schema, so rows map straight onto the objects the services already
// use and there is no field translation to drift out of sync.

import { supabase, dbFail } from './supabase.js';

/** PostgREST reports "no rows" as an error code; that is a null, not a fault. */
const NO_ROWS = 'PGRST116';

function unwrap(result, context) {
  const { data, error } = result;
  if (error) {
    if (error.code === NO_ROWS) return null;
    throw dbFail(error, context);
  }
  return data;
}

export const repoSupabase = {
  async createPlayer(data) {
    // id comes from Supabase Auth so the player row and the auth user are one
    // identity. The fallback path has no auth user and supplies its own.
    const row = {
      id: data.id,
      username: data.username,
      email: data.email ?? null,
      passwordHash: data.passwordHash ?? null,
      cash: data.cash,
      neighborhood: 'HARBOUR',
      streetCredit: 0,
      rank: 'Noob',
      totalRaces: 0,
      wins: 0,
      activeCarId: null,
    };
    return unwrap(
      await supabase.from('players').insert(row).select().single(),
      'createPlayer'
    );
  },

  async findPlayerByUsername(username) {
    // Case-insensitive to match the unique index on lower(username). The
    // pattern characters are escaped: "_" is a legal username character and
    // an ILIKE single-char wildcard — unescaped, user "a_c" matches "abc".
    const literal = String(username).replace(/([\\%_])/g, '\\$1');
    return unwrap(
      await supabase.from('players').select('*')
        .ilike('username', literal).maybeSingle(),
      'findPlayerByUsername'
    );
  },

  async findPlayer(id) {
    return unwrap(
      await supabase.from('players').select('*').eq('id', id).maybeSingle(),
      'findPlayer'
    );
  },

  async updatePlayer(id, patch) {
    // An empty patch updates nothing, and PostgREST then returns no row at
    // all -- whereas the in-memory repo hands back the untouched record. The
    // callers expect a record, so match that rather than returning null and
    // exploding somewhere further up.
    if (!patch || Object.keys(patch).length === 0) return this.findPlayer(id);
    return unwrap(
      await supabase.from('players').update(patch).eq('id', id).select().maybeSingle(),
      'updatePlayer'
    );
  },

  async adjustCash(id, delta) {
    // Compare-and-swap so two concurrent purchases cannot both spend the
    // same dollar: the update only lands if the balance is still what we
    // read, and a miss means someone else moved it first — re-read, retry.
    for (let attempt = 0; attempt < 4; attempt++) {
      const player = await this.findPlayer(id);
      if (!player) return null;
      const next = player.cash + delta;
      if (next < 0) return null;
      const row = unwrap(
        await supabase.from('players').update({ cash: next })
          .eq('id', id).eq('cash', player.cash).select().maybeSingle(),
        'adjustCash'
      );
      if (row) return row;
    }
    throw dbFail({ message: 'balance contention', code: 'CAS_RETRY' }, 'adjustCash');
  },

  async createCar(car) {
    return unwrap(
      await supabase.from('cars').insert(car).select().single(),
      'createCar'
    );
  },

  async findCar(id) {
    return unwrap(
      await supabase.from('cars').select('*').eq('id', id).maybeSingle(),
      'findCar'
    );
  },

  async updateCar(id, patch) {
    // See updatePlayer: an empty patch must return the row, not null.
    if (!patch || Object.keys(patch).length === 0) return this.findCar(id);
    return unwrap(
      await supabase.from('cars').update(patch).eq('id', id).select().maybeSingle(),
      'updateCar'
    );
  },

  async deleteCar(id) {
    // Report whether a row actually went: two concurrent sells of one car
    // must not both think they deleted it — the refund keys off this.
    const { data, error } = await supabase.from('cars').delete().eq('id', id).select('id');
    if (error) throw dbFail(error, 'deleteCar');
    return (data ?? []).length > 0;
  },

  // See repoMemory.updateCarIf: compare-and-set on the guarded fields, null
  // when the row moved on since the caller read it.
  async updateCarIf(id, patch, guard) {
    let q = supabase.from('cars').update(patch).eq('id', id);
    for (const [k, v] of Object.entries(guard)) {
      q = v === null ? q.is(k, null) : q.eq(k, v);
    }
    return unwrap(await q.select().maybeSingle(), 'updateCarIf');
  },

  async garageOf(ownerId) {
    return unwrap(
      await supabase.from('cars').select('*').eq('ownerId', ownerId)
        .order('createdAt', { ascending: true }),
      'garageOf'
    ) ?? [];
  },

  async countCars(ownerId) {
    const { count, error } = await supabase.from('cars')
      .select('id', { count: 'exact', head: true }).eq('ownerId', ownerId);
    if (error) throw dbFail(error, 'countCars');
    return count ?? 0;
  },

  async recordRace(race) {
    return unwrap(
      await supabase.from('races').insert(race).select().single(),
      'recordRace'
    );
  },

  async racesOf(playerId, limit = 20) {
    return unwrap(
      await supabase.from('races').select('*')
        .or(`player1Id.eq.${playerId},player2Id.eq.${playerId}`)
        .order('createdAt', { ascending: false }).limit(limit),
      'racesOf'
    ) ?? [];
  },

  async leaderboard(carClass, limit = 25) {
    // The join pulls the owner's name so the board can be rendered without a
    // second round trip per row.
    let query = supabase.from('cars')
      .select('id, carClass, bestEt, bestTs, ownerId, players!inner(id, username)')
      .not('bestEt', 'is', null)
      .order('bestEt', { ascending: true })
      .limit(limit);

    if (carClass) query = query.eq('carClass', carClass);

    const rows = unwrap(await query, 'leaderboard') ?? [];
    return rows.map((r) => ({
      playerId: r.players.id,
      username: r.players.username,
      carId: r.id,
      carClass: r.carClass,
      bestEt: r.bestEt,
      bestTs: r.bestTs,
    }));
  },

  // Test helper only. Deliberately refuses to run against a real project
  // unless explicitly allowed, because it truncates player data.
  async _reset() {
    if (process.env.SUPABASE_ALLOW_RESET !== 'yes') {
      throw new Error(
        '_reset() would delete every player and car. Set SUPABASE_ALLOW_RESET=yes ' +
        'if that is genuinely what you want.'
      );
    }
    await supabase.from('races').delete().neq('id', '00000000-0000-0000-0000-000000000000');
    await supabase.from('cars').delete().neq('id', '00000000-0000-0000-0000-000000000000');
    await supabase.from('players').delete().neq('id', '00000000-0000-0000-0000-000000000000');
  },
};

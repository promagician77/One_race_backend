// End-to-end against the live Supabase project.
//
// Not part of ./scripts/test.sh: it needs real credentials and reaches the
// network, so it stays opt-in. Run it after changing anything in the storage
// or auth layer:
//
//   cd server
//   node --env-file-if-exists=.env src/index.js &
//   node --env-file-if-exists=.env tests/supabase.e2e.mjs
//
// Creates one throwaway racer, drives the full loop, then removes every trace
// of itself -- including the Supabase Auth user.
const API = 'http://127.0.0.1:3000';
let token = '';
let pass = 0, fail = 0;

const check = (label, ok, detail = '') => {
  if (ok) { pass++; console.log('  PASS  ' + label); }
  else { fail++; console.log('  FAIL  ' + label + (detail ? '  — ' + detail : '')); }
};

const call = async (m, p, body) => {
  const r = await fetch(API + p, {
    method: m,
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
    ...(body && { body: JSON.stringify(body) }),
  });
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, body: j };
};

const stamp = Date.now().toString().slice(-9);
const user = 'sb_' + stamp;
const email = `sb_${stamp}@example.com`;

console.log('\n=== SUPABASE END TO END ===\n');

const reg = await call('POST', '/auth/register',
  { username: user, password: 'correcthorse42', email });
check('register creates an account', reg.ok, JSON.stringify(reg.body).slice(0, 160));
if (!reg.ok) process.exit(1);
token = reg.body.token;
check('it returns a Supabase session token', token.split('.').length === 3);
check('player starts with $3,500', reg.body.player.cash === 3500, String(reg.body.player.cash));
check('player starts in Harbour District', reg.body.player.neighborhood === 'HARBOUR');
const playerId = reg.body.player.id;

const me = await call('GET', '/auth/me');
check('the token authenticates against Supabase', me.ok, JSON.stringify(me.body).slice(0, 120));

const dupe = await call('POST', '/auth/register',
  { username: user, password: 'correcthorse42', email: `other_${stamp}@example.com` });
check('a taken racer name is refused',
  !dupe.ok && dupe.body.error?.code === 'USERNAME_TAKEN', JSON.stringify(dupe.body));

token = '';
const login = await call('POST', '/auth/login', { username: user, password: 'correcthorse42' });
check('login by racer name works', login.ok, JSON.stringify(login.body).slice(0, 120));
token = login.body.token;

const bad = await call('POST', '/auth/login', { username: user, password: 'wrong-password' });
check('a wrong password is refused', !bad.ok && bad.status === 401, String(bad.status));

const cars = await call('GET', '/catalog/cars');
const affordable = cars.body.filter((c) => c.price <= 3500 && c.dealership === 'HARBOUR');
const pick = affordable.sort((a, b) => b.price - a.price)[0];
const buy = await call('POST', '/player/car/buy', { modelId: pick.id });
check(`buying ${pick.name} persists`, buy.ok, JSON.stringify(buy.body).slice(0, 160));
const carId = buy.body.car?.id;

const garage = await call('GET', '/player/garage');
check('the car is in the garage, read back from Postgres',
  garage.ok && garage.body.some((c) => c.id === carId), JSON.stringify(garage.body).slice(0, 120));

const tune = await call('POST', `/car/${carId}/tune`, { tune: { afr: 12.5 } });
check('tuning writes back', tune.ok && tune.body.car?.afr === 12.5,
  JSON.stringify(tune.body).slice(0, 120));

const empty = await call('POST', `/car/${carId}/tune`, { tune: {} });
check('an empty tune is a no-op, not an error', empty.ok, JSON.stringify(empty.body).slice(0, 120));

const green = Date.now();
const race = await call('POST', '/race/practice', {
  carId, input: { greenAt: green, launchAt: green + 210, throttleEvents: [], shiftEvents: [] },
});
check('a practice pass runs', race.ok, JSON.stringify(race.body).slice(0, 160));
const lane = race.body.lanes?.[0];
check('it returns an ET', lane && lane.et > 0, String(lane?.et));
check('it returns a trace to animate', lane && lane.trace?.length > 0, String(lane?.trace?.length));

// Practice passes deliberately do not write a race row -- runPractice never
// calls recordRace. What they do persist is the car's personal best.
const after = await call('GET', '/player/garage');
const raced = after.body.find((c) => c.id === carId);
check('the pass persists as the car\'s best ET', raced?.bestEt > 0, String(raced?.bestEt));

const board = await call('GET', '/leaderboard');
check('the pass reaches the leaderboard',
  board.ok && board.body.some((r) => r.playerId === playerId),
  JSON.stringify(board.body).slice(0, 160));

// ── concurrency-guard contracts, on the real backend ─────────
// These are the semantics the money flows rely on; PostgREST is where they
// could silently differ from the in-memory repo.
const { repoSupabase } = await import('../src/services/repoSupabase.js');
const hit = await repoSupabase.updateCarIf(carId, { nickname: 'GUARDED' }, { intakeId: null });
check('a guarded update lands while the guard holds',
  hit !== null && hit.nickname === 'GUARDED', JSON.stringify(hit)?.slice(0, 120));
const miss = await repoSupabase.updateCarIf(carId, { nickname: 'NOPE' }, { intakeId: 'pt_intake_t1' });
check('a stale guard refuses the write', miss === null, JSON.stringify(miss)?.slice(0, 120));
const goneFirst = await repoSupabase.deleteCar(carId);
const goneAgain = await repoSupabase.deleteCar(carId);
check('deleting a car reports success exactly once',
  goneFirst === true && goneAgain === false, `${goneFirst} / ${goneAgain}`);

// ── cleanup ──────────────────────────────────────────────────
const { supabase } = await import('../src/services/supabase.js');
await supabase.from('races').delete().eq('player1Id', playerId);
await supabase.from('cars').delete().eq('ownerId', playerId);
await supabase.from('players').delete().eq('id', playerId);
const del = await supabase.auth.admin.deleteUser(playerId);
check('the test account cleans up after itself', !del.error, del.error?.message ?? '');

const left = await supabase.from('players').select('id').eq('id', playerId);
check('no trace left in the database', (left.data ?? []).length === 0);

console.log(`\n  ${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);

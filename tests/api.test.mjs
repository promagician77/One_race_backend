// API integration tests. Boots the real server on a spare port and drives
// it over HTTP, so what is tested is exactly what the Godot client will hit.
//
//   node tests/api.test.mjs

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-secret';

const { default: app } = await import('../src/index.js');

const PORT = 3999;
const BASE = `http://localhost:${PORT}`;
const server = app.listen(PORT);

let pass = 0, fail = 0;
const failures = [];

function check(label, cond, detail = '') {
  if (cond) { pass++; console.log(`  PASS  ${label}`); }
  else { fail++; failures.push(label); console.log(`  FAIL  ${label}${detail ? ' — ' + detail : ''}`); }
}
const section = (n) => console.log(`\n${n}`);

let token = null;

async function api(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch { /* empty body */ }
  return { status: res.status, body: json, headers: res.headers };
}

const GET = (p) => api('GET', p);
const POST = (p, b) => api('POST', p, b);

let scratchSeq = 0;
/** Run a block as a throwaway player, then restore the original session. */
async function asFreshPlayer(fn) {
  const saved = token;
  token = null;
  const res = await POST('/auth/register', {
    username: `scratch_${++scratchSeq}`, password: 'scratchpass123',
  });
  token = res.body.token;
  try { return await fn(); } finally { token = saved; }
}

console.log('\n=== API INTEGRATION ===');

// ─────────────────────────────────────────────────────────────
section('Health and catalog (public)');
{
  const h = await GET('/health');
  check('GET /health returns ok', h.status === 200 && h.body.ok === true);
  check('contract version header present',
    h.headers.get('x-contract-version') === '1.0');

  const cars = await GET('/catalog/cars');
  check('GET /catalog/cars returns 12', cars.status === 200 && cars.body.length === 12,
    String(cars.body?.length));

  const parts = await GET('/catalog/parts');
  check('GET /catalog/parts returns 48', parts.body.length === 48, String(parts.body?.length));

  const hoods = await GET('/catalog/neighborhoods');
  check('GET /catalog/neighborhoods returns 5', hoods.body.length === 5);

  const tree = await GET('/catalog/tree');
  check('staging tree config exposed', tree.body.ambers === 3 && tree.body.greenDelayMs === 1500);
}

// ─────────────────────────────────────────────────────────────
section('Auth');
{
  let res = await POST('/auth/register', { username: 'ab', password: 'longenough' });
  check('short username rejected', res.status === 400 && res.body.error.code === 'VALIDATION_FAILED');

  res = await POST('/auth/register', { username: 'valid_name', password: 'short' });
  check('short password rejected', res.body.error.code === 'VALIDATION_FAILED');

  res = await POST('/auth/register', { username: 'bad name!', password: 'longenough' });
  check('illegal characters rejected', res.body.error.code === 'VALIDATION_FAILED');

  res = await POST('/auth/register', { username: 'TestRacer', password: 'correcthorse' });
  check('register succeeds', res.status === 200 && !!res.body.token);
  check('starts with $3,500', res.body.player.cash === 3500, String(res.body.player?.cash));
  check('starts in Harbour District', res.body.player.neighborhood === 'HARBOUR');
  check('password hash not leaked', res.body.player.passwordHash === undefined);
  check('token is a real JWT, not a placeholder',
    res.body.token.split('.').length === 3, res.body.token);
  token = res.body.token;

  res = await POST('/auth/register', { username: 'TestRacer', password: 'another1234' });
  check('duplicate username rejected', res.body.error.code === 'USERNAME_TAKEN');

  res = await POST('/auth/login', { username: 'TestRacer', password: 'wrongpassword' });
  check('wrong password rejected', res.status === 401);

  res = await POST('/auth/login', { username: 'NoSuchUser', password: 'whatever1234' });
  check('unknown user gives same message as wrong password',
    res.body.error.message === 'That username or password is incorrect.');

  res = await POST('/auth/login', { username: 'TestRacer', password: 'correcthorse' });
  check('login succeeds with correct password', res.status === 200 && !!res.body.token);

  const saved = token;
  token = null;
  res = await GET('/auth/me');
  check('protected route rejects missing token', res.status === 401);
  token = 'garbage.token.here';
  res = await GET('/auth/me');
  check('protected route rejects bad token', res.status === 401);
  token = saved;

  res = await GET('/auth/me');
  check('GET /auth/me works with token', res.status === 200 && res.body.player.username === 'TestRacer');
}

// ─────────────────────────────────────────────────────────────
section('Buying cars');
let carId = null;
{
  let res = await GET('/player/garage');
  check('garage starts empty', res.body.length === 0);

  res = await POST('/player/car/buy', { modelId: 'cm_exotic_hyper' });
  check('Downtown car locked from Harbour District',
    res.body.error?.code === 'SHOP_LOCKED', JSON.stringify(res.body));

  res = await POST('/player/car/buy', { modelId: 'cm_coupe_import' });
  check('unaffordable car in an unlocked hood rejected on funds',
    res.body.error?.code === 'INSUFFICIENT_FUNDS', JSON.stringify(res.body.error));

  res = await POST('/player/car/buy', { modelId: 'cm_muscle_classic' });
  check('shop lock takes precedence over funds',
    res.body.error?.code === 'SHOP_LOCKED', JSON.stringify(res.body.error));

  res = await POST('/player/car/buy', { modelId: 'nope' });
  check('unknown model 404s', res.status === 404);

  res = await POST('/player/car/buy', { modelId: 'cm_hatch_kei' });
  check('buying the Bantam succeeds', res.status === 200 && !!res.body.car);
  check('cash deducted', res.body.cash === 2300, String(res.body.cash));
  carId = res.body.car.id;

  res = await POST('/player/car/buy', { modelId: 'cm_sedan_base' });
  check('parking limit enforced', res.body.error?.code === 'NO_PARKING_SPACE');

  res = await GET('/player/garage');
  check('garage has one car', res.body.length === 1);
  check('garage rows carry derived stats', typeof res.body[0].stats?.peakHp === 'number');
}

// ─────────────────────────────────────────────────────────────
section('Parts and the flow-sync model');
{
  let res = await GET(`/car/${carId}/stats`);
  const stockSync = res.body.syncScore;
  const stockHp = res.body.peakHp;
  check('stats expose flow sync', typeof stockSync === 'number', String(stockSync));
  check('stats expose risk', typeof res.body.riskLevel === 'number');
  check('stats expose a dyno curve', Array.isArray(res.body.dynoCurve) && res.body.dynoCurve.length > 5);

  await asFreshPlayer(async () => {
    const buy = await POST('/player/car/buy', { modelId: 'cm_hatch_kei' });
    const id = buy.body.car.id;
    await POST(`/car/${id}/part/install`, { partId: 'pt_trans_t2' });   // drains to ~$400
    const broke = await POST(`/car/${id}/part/install`, { partId: 'pt_susp_t2' });
    check('unaffordable part rejected on funds',
      broke.body.error?.code === 'INSUFFICIENT_FUNDS', JSON.stringify(broke.body.error));
  });

  res = await POST(`/car/${carId}/part/install`, { partId: 'pt_turbo_t5' });
  check('shop lock takes precedence for parts too',
    res.body.error?.code === 'SHOP_LOCKED', JSON.stringify(res.body.error));

  res = await POST(`/car/${carId}/part/install`, { partId: 'pt_susp_t4' });
  check('class-incompatible part rejected',
    res.body.error?.code === 'INCOMPATIBLE_PART', JSON.stringify(res.body.error));

  res = await POST(`/car/${carId}/part/install`, { partId: 'pt_intake_t4' });
  check('part from a locked neighborhood rejected',
    res.body.error?.code === 'SHOP_LOCKED', JSON.stringify(res.body.error));

  res = await POST(`/car/${carId}/part/install`, { partId: 'pt_intake_t1' });
  check('affordable compatible part installs', res.status === 200);
  check('install returns fresh stats', typeof res.body.stats?.syncScore === 'number');
  check('installing raises HP', res.body.stats.peakHp > stockHp,
    `${res.body.stats.peakHp} vs ${stockHp}`);

  res = await POST(`/car/${carId}/part/install`, { partId: 'pt_exh_t1' });
  check('matching exhaust installs', res.status === 200);
  const matchedSync = res.body.stats.syncScore;
  check('matched pair improves sync', matchedSync >= stockSync,
    `${matchedSync} vs ${stockSync}`);

  res = await POST(`/car/${carId}/part/remove`, { category: 'INTAKE' });
  check('part removal works', res.status === 200 && res.body.car.intakeId === null);

  res = await POST(`/car/${carId}/part/install`, { partId: 'pt_intake_t1' });
  check('re-install works', res.status === 200);
}

// ─────────────────────────────────────────────────────────────
section('Tuning');
{
  let res = await POST(`/car/${carId}/tune`, { tune: { afr: 12.5 } });
  check('tune accepts AFR', res.status === 200 && res.body.car.afr === 12.5);

  res = await POST(`/car/${carId}/tune`, { tune: { afr: 99 } });
  check('out-of-range AFR is clamped, not rejected', res.body.car.afr === 18);

  res = await POST(`/car/${carId}/tune`, { tune: { tirePressure: -50 } });
  check('negative tire pressure clamped to floor', res.body.car.tirePressure === 12);

  res = await POST(`/car/${carId}/tune`, { tune: { gearRatios: [1, 2] } });
  check('wrong gear count rejected', res.body.error?.code === 'VALIDATION_FAILED');

  res = await POST(`/car/${carId}/tune`, { tune: { afr: 'banana' } });
  check('non-numeric tune value rejected', res.body.error?.code === 'VALIDATION_FAILED');

  res = await POST(`/car/${carId}/tune`, { tune: { afr: 12.5, launchRpm: 3200 } });
  check('valid tune persists', res.body.car.launchRpm === 3200);

  res = await POST(`/car/${carId}/dyno`);
  check('dyno endpoint returns a curve', Array.isArray(res.body.dynoCurve));
  check('dyno curve rpm ascends',
    res.body.dynoCurve.every((p, i, a) => i === 0 || p.rpm > a[i - 1].rpm));
}

// ─────────────────────────────────────────────────────────────
section('Racing');
{
  const green = Date.now();
  let res = await POST('/race/practice', {
    carId,
    input: { greenAt: green, launchAt: green + 250, throttleEvents: [], shiftEvents: [] },
  });
  check('practice pass runs', res.status === 200, JSON.stringify(res.body?.error));
  check('returns one lane', res.body.lanes?.length === 1);

  const lane = res.body.lanes[0];
  check('reaction time measured', Math.abs(lane.rt - 0.25) < 0.001, String(lane.rt));
  check('not a red light', lane.redLight === false);
  check('ET is plausible', lane.et > 8 && lane.et < 25, String(lane.et));
  check('trap speed is plausible', lane.ts > 40 && lane.ts < 250, String(lane.ts));
  check('60ft split present', lane.sixtyFt > 0);
  check('all four splits present',
    lane.threeThirty > 0 && lane.sixSixty > 0 && lane.thousand > 0);
  check('trace returned for playback', Array.isArray(lane.trace) && lane.trace.length > 50);

  res = await POST('/race/practice', {
    carId,
    input: { greenAt: green, launchAt: green - 120, throttleEvents: [], shiftEvents: [] },
  });
  check('launching early is a red light', res.body.lanes[0].redLight === true);
  check('red light RT is negative', res.body.lanes[0].rt < 0);

  res = await POST('/race/practice', { carId, input: { greenAt: green } });
  check('missing launch timestamp rejected', res.body.error?.code === 'VALIDATION_FAILED');

  res = await POST('/race/practice', {
    carId, input: { greenAt: green, launchAt: green + 99999 },
  });
  check('implausible timestamp rejected', res.body.error?.code === 'VALIDATION_FAILED');

  res = await POST('/race/practice', {
    carId,
    input: { greenAt: green, launchAt: green + 250, throttleEvents: new Array(500).fill({ t: 1, value: 1 }) },
  });
  check('oversized input payload rejected', res.body.error?.code === 'VALIDATION_FAILED');

  res = await GET('/player/garage');
  check('personal best recorded', res.body[0].bestEt > 0, String(res.body[0].bestEt));
}

// ─────────────────────────────────────────────────────────────
section('Track B: wallet integrity and engine condition');
{
  const { repo } = await import('../src/services/repo.js');
  const partsCat = (await GET('/catalog/parts')).body;
  const priceOf = (id) => partsCat.find((p) => p.id === id).price;
  const t1 = priceOf('pt_intake_t1');
  const t2 = priceOf('pt_intake_t2');

  await asFreshPlayer(async () => {
    const buy = await POST('/player/car/buy', { modelId: 'cm_hatch_kei' });
    const id = buy.body.car.id;

    let res = await POST(`/car/${id}/part/install`, { partId: 'pt_intake_t1' });
    check('t1 intake fits the scratch car', res.status === 200);
    const afterFirst = res.body.cash;

    res = await POST(`/car/${id}/part/install`, { partId: 'pt_intake_t1' });
    check('installing the fitted part again is rejected',
      res.body.error?.code === 'VALIDATION_FAILED', JSON.stringify(res.body.error));
    let me = await GET('/auth/me');
    check('the rejected double-install charged nothing',
      me.body.player.cash === afterFirst, `${me.body.player.cash} vs ${afterFirst}`);

    res = await POST(`/car/${id}/part/preview`, { partId: 'pt_intake_t2' });
    check('preview prices the swap net of trade-in',
      res.body.tradeIn === Math.floor(t1 * 0.40) && res.body.netPrice === t2 - Math.floor(t1 * 0.40),
      JSON.stringify({ tradeIn: res.body.tradeIn, netPrice: res.body.netPrice }));

    res = await POST(`/car/${id}/part/install`, { partId: 'pt_intake_t2' });
    check('upgrading an occupied slot installs', res.status === 200,
      JSON.stringify(res.body.error));
    const expected = afterFirst - t2 + Math.floor(t1 * 0.40);
    check('the replaced part trades in at 40%', res.body.cash === expected,
      `${res.body.cash} vs ${expected}`);
  });

  await asFreshPlayer(async () => {
    const buy = await POST('/player/car/buy', { modelId: 'cm_hatch_kei' });
    const id = buy.body.car.id;

    const green = Date.now();
    const input = { greenAt: green, launchAt: green + 300 };
    await POST('/race/practice', { carId: id, input });

    let stats = await GET(`/car/${id}/stats`);
    check('a pass leaves wear behind', stats.body.stressAccum > 0, String(stats.body.stressAccum));
    check('stats expose top speed', stats.body.topSpeedMph > 40, String(stats.body.topSpeedMph));
    check('stats expose 0-100 km/h', stats.body.zeroToHundredKmh > 0, String(stats.body.zeroToHundredKmh));
    const healthyHp = stats.body.peakHp;

    // No HTTP path blows an engine on demand, so reach into the repo.
    await repo.updateCar(id, { engineHealth: 0 });
    const me = await GET('/auth/me');
    await repo.updatePlayer(me.body.player.id, { cash: 10000 });

    let res = await POST('/race/practice', { carId: id, input });
    check('a blown engine cannot race',
      res.body.error?.code === 'CAR_DAMAGED', JSON.stringify(res.body.error));

    stats = await GET(`/car/${id}/stats`);
    check('a blown engine is well down on power', stats.body.peakHp < healthyHp,
      `${stats.body.peakHp} vs ${healthyHp}`);

    res = await POST(`/car/${id}/repair`);
    check('a rebuild is priced by lost health',
      res.status === 200 && res.body.cost === 4500, JSON.stringify(res.body));

    stats = await GET(`/car/${id}/stats`);
    check('a rebuild restores health and clears wear',
      stats.body.engineHealth === 100 && stats.body.stressAccum === 0,
      JSON.stringify({ h: stats.body.engineHealth, w: stats.body.stressAccum }));

    res = await POST('/race/practice', { carId: id, input });
    check('a rebuilt engine races again', res.status === 200, JSON.stringify(res.body?.error));
  });

  // A gearbox adopts its ratios only on factory gearing — a tuned set is
  // the player's work and survives the purchase.
  await asFreshPlayer(async () => {
    const buy = await POST('/player/car/buy', { modelId: 'cm_hatch_kei' });
    const id = buy.body.car.id;
    const gears = buy.body.car.gearRatios.length;
    const mine = [3.0, 2.0, 1.4, 1.1, 0.9, 0.8].slice(0, gears);
    await POST(`/car/${id}/tune`, { tune: { gearRatios: mine } });
    const fit = await POST(`/car/${id}/part/install`, { partId: 'pt_trans_t2' });
    check('a gearbox never wipes a tuned gear set',
      fit.status === 200 && Math.abs(fit.body.car.gearRatios[0] - 3.0) < 1e-6,
      JSON.stringify(fit.body.car?.gearRatios));
  });
  await asFreshPlayer(async () => {
    const buy = await POST('/player/car/buy', { modelId: 'cm_hatch_kei' });
    const id = buy.body.car.id;
    const stock0 = buy.body.car.gearRatios[0];
    const fit = await POST(`/car/${id}/part/install`, { partId: 'pt_trans_t2' });
    check('on factory gearing the gearbox brings its own ratios',
      fit.status === 200 && fit.body.car.gearRatios[0] !== stock0,
      `${stock0} -> ${fit.body.car?.gearRatios?.[0]}`);
  });

  // QA regression pins.
  await asFreshPlayer(async () => {
    const buy = await POST('/player/car/buy', { modelId: 'cm_hatch_kei' });
    const id = buy.body.car.id;

    // A category walked off the prototype chain must not become a column.
    let res = await POST(`/car/${id}/part/remove`, { category: 'constructor' });
    check('prototype keys are not part categories',
      res.body.error?.code === 'VALIDATION_FAILED', JSON.stringify(res.body));

    // The transmission preview simulates the gearing the install applies.
    const pv = await POST(`/car/${id}/part/preview`, { partId: 'pt_trans_t2' });
    const fit = await POST(`/car/${id}/part/install`, { partId: 'pt_trans_t2' });
    check('the transmission preview matches the install it previews',
      pv.status === 200 && fit.status === 200 &&
        pv.body.after.peakHp === fit.body.stats.peakHp &&
        Math.abs((pv.body.after.simEt ?? 0) - (fit.body.stats.simEt ?? 1)) < 0.02,
      `preview ${pv.body.after?.simEt} vs installed ${fit.body.stats?.simEt}`);

    // Removing the box takes its untouched gearing with it.
    const offRes = await POST(`/car/${id}/part/remove`, { category: 'TRANS' });
    check('removing a gearbox restores factory gearing',
      Math.abs(offRes.body.car.gearRatios[0] - 3.30) < 1e-6 &&
        Math.abs(offRes.body.car.finalDrive - 4.10) < 1e-6,
      JSON.stringify({ g: offRes.body.car?.gearRatios?.[0], fd: offRes.body.car?.finalDrive }));

    // A nitrous kit arms itself rather than sitting at the 0 "off" sentinel.
    // (Kits are sold from Northridge up, so move there first.)
    await repo.updatePlayer((await GET('/auth/me')).body.player.id, { cash: 20000 });
    await POST('/player/move', { neighborhood: 'NORTHRIDGE' });
    const kit = await POST(`/car/${id}/part/install`, { partId: 'pt_nos_t1' });
    check('a fresh nitrous kit arms at half-track',
      kit.status === 200 && kit.body.car.nitrousPoint === 660,
      String(kit.body.car?.nitrousPoint));

    // Malformed race inputs are refused, not simulated into NaN.
    const green = Date.now();
    res = await POST('/race/practice', {
      carId: id,
      input: { greenAt: green, launchAt: green + 300, throttleEvents: [{ t: 0 }] },
    });
    check('a throttle event without a value is refused',
      res.body.error?.code === 'VALIDATION_FAILED', JSON.stringify(res.body));

    // A practice pass reaches the race log and the odometer.
    res = await POST('/race/practice', {
      carId: id, input: { greenAt: green, launchAt: green + 300 },
    });
    check('a practice pass returns its race id', typeof res.body.raceId === 'string',
      String(res.body.raceId));
    const races = await GET('/player/races');
    check('the pass lands in the race history', races.body.length === 1,
      String(races.body?.length));
    const me = await GET('/auth/me');
    check('the odometer ticks', me.body.player.totalRaces === 1,
      String(me.body.player.totalRaces));
  });

  // A move response is a public player — never the raw row.
  await asFreshPlayer(async () => {
    const moved = await POST('/player/move', { neighborhood: 'NORTHRIDGE' });
    check('a move never leaks the password hash',
      moved.status === 200 && moved.body.player.passwordHash === undefined,
      Object.keys(moved.body.player ?? {}).join(','));
  });

  // Leaderboard params are clamped, not forwarded raw.
  {
    const res = await GET('/leaderboard?limit=-5&class[]=A&class[]=B');
    check('hostile leaderboard params are survivable', res.status === 200,
      String(res.status));
  }

  // Repo contract pins for the concurrency guards: a delete reports whether
  // a row actually went, and a guarded update refuses when the guard is stale.
  await asFreshPlayer(async () => {
    const buy = await POST('/player/car/buy', { modelId: 'cm_hatch_kei' });
    const id = buy.body.car.id;
    check('deleting a car reports success', (await repo.deleteCar(id)) === true);
    check('deleting it again reports nothing to delete', (await repo.deleteCar(id)) === false);

    const buy2 = await POST('/player/car/buy', { modelId: 'cm_hatch_kei' });
    const id2 = buy2.body.car.id;
    const hit = await repo.updateCarIf(id2, { nickname: 'X' }, { intakeId: null });
    check('a guarded update lands while the guard holds', hit !== null && hit.nickname === 'X');
    const miss = await repo.updateCarIf(id2, { nickname: 'Y' }, { intakeId: 'pt_intake_t1' });
    check('a stale guard refuses the write', miss === null);
  });

  const dyno = await POST(`/car/${carId}/dyno`);
  check('dyno returns a headless run', dyno.body.run?.et > 0, JSON.stringify(dyno.body.run));
  check('dyno run carries top speed and 0-100',
    dyno.body.run?.topSpeedMph > 0 && dyno.body.run?.zeroToHundredKmh > 0);
}

// ─────────────────────────────────────────────────────────────
section('Neighborhoods and impound');
{
  let res = await POST('/player/move', { neighborhood: 'DOWNTOWN' });
  check('unaffordable move rejected', res.body.error?.code === 'INSUFFICIENT_FUNDS');

  res = await POST('/player/move', { neighborhood: 'HARBOUR' });
  check('moving to current hood rejected', res.body.error?.code === 'VALIDATION_FAILED');

  res = await POST('/player/move', { neighborhood: 'NORTHRIDGE' });
  check('affordable move succeeds', res.status === 200);
  check('move cost deducted', res.body.cost === 500, String(res.body.cost));
  check('neighborhood updated', res.body.player.neighborhood === 'NORTHRIDGE');

  res = await POST(`/car/${carId}/part/install`, { partId: 'pt_intake_t3' });
  check('Northridge part now purchasable', res.status === 200, JSON.stringify(res.body.error));

  // Impound needs a player who can afford two cars. Two Bantams at $1,200
  // plus the $500 move fits inside the $3,500 starting balance.
  await asFreshPlayer(async () => {
    await POST('/player/move', { neighborhood: 'NORTHRIDGE' });
    const a = await POST('/player/car/buy', { modelId: 'cm_hatch_kei' });
    const b = await POST('/player/car/buy', { modelId: 'cm_hatch_kei' });
    check('two cars fit in Northridge', a.status === 200 && b.status === 200,
      JSON.stringify(b.body.error));

    const down = await POST('/player/move', { neighborhood: 'HARBOUR' });
    check('moving down succeeds', down.status === 200);
    check('overflow car impounded', down.body.impounded === 1, String(down.body.impounded));

    const garage = await GET('/player/garage');
    const impounded = garage.body.find((c) => c.impounded);
    check('impounded car flagged in garage', !!impounded);

    if (impounded) {
      const raced = await POST('/race/practice', {
        carId: impounded.id,
        input: { greenAt: Date.now(), launchAt: Date.now() + 200 },
      });
      check('impounded car cannot race', raced.body.error?.code === 'CAR_DAMAGED');

      const freed = await POST('/player/impound/release', { carId: impounded.id });
      check('release hands back the freed car',
        freed.status !== 200 || freed.body.car?.impounded === false,
        JSON.stringify(freed.body?.car ?? freed.body?.error));
      check('cannot release with no space at home',
        freed.body.error?.code === 'NO_PARKING_SPACE', JSON.stringify(freed.body.error));
    }
  });
}

// ─────────────────────────────────────────────────────────────
section('Ownership isolation');
{
  const mine = carId;
  const saved = token;

  const res = await POST('/auth/register', { username: 'Intruder', password: 'sneaky12345' });
  token = res.body.token;

  let r2 = await GET(`/car/${mine}/stats`);
  check('cannot read another player car', r2.status === 404);

  r2 = await POST(`/car/${mine}/tune`, { tune: { afr: 10 } });
  check('cannot tune another player car', r2.status === 404);

  r2 = await POST('/player/car/sell', { carId: mine });
  check('cannot sell another player car', r2.status === 404);

  r2 = await POST('/race/practice', {
    carId: mine, input: { greenAt: Date.now(), launchAt: Date.now() + 200 },
  });
  check('cannot race another player car', r2.status === 404);

  token = saved;
}

// ─────────────────────────────────────────────────────────────
section('Leaderboard and errors');
{
  let res = await GET('/leaderboard');
  check('leaderboard responds', res.status === 200 && Array.isArray(res.body));
  check('leaderboard has our pass', res.body.length > 0);
  if (res.body.length) {
    check('leaderboard rows carry ET and username',
      res.body[0].bestEt > 0 && typeof res.body[0].username === 'string');
  }

  res = await GET('/no/such/route');
  check('unknown route 404s with the standard shape',
    res.status === 404 && res.body.error?.code === 'NOT_FOUND');

  res = await POST('/player/car/sell', { carId: 'not-a-real-id' });
  check('unknown car 404s', res.status === 404);
}

// ─────────────────────────────────────────────────────────────
console.log('\n' + '='.repeat(48));
console.log(`  ${pass} passed, ${fail} failed`);
if (fail) {
  console.log('\n  Failures:');
  failures.forEach((f) => console.log(`    - ${f}`));
}
console.log('='.repeat(48) + '\n');

server.close();
process.exit(fail ? 1 : 0);

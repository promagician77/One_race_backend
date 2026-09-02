// Physics invariants. These lock in the behaviours that make the tuning game
// work — if a change breaks one of these, the game stops being about tuning.
//
//   node tests/physics.test.mjs

import {
  computeCarSpec, simulatePass, computeFlowSync,
  afrMultiplier, compressionMultiplier, computeRisk, dynoCurve,
} from '../src/physics/dragSim.js';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const DATA = join(dirname(fileURLToPath(import.meta.url)), '../../client/data');
const cars = JSON.parse(readFileSync(join(DATA, 'car_models.json'), 'utf8')).models;
const parts = JSON.parse(readFileSync(join(DATA, 'parts.json'), 'utf8')).parts;

const car = (id) => cars.find((c) => c.id === id);
const P = (id) => parts.find((p) => p.id === id);

let pass = 0, fail = 0;
const failures = [];

function check(label, cond, detail = '') {
  if (cond) { pass++; console.log(`  PASS  ${label}`); }
  else { fail++; failures.push(label); console.log(`  FAIL  ${label}${detail ? ' — ' + detail : ''}`); }
}
function section(n) { console.log(`\n${n}`); }

function tuneFor(m, over = {}) {
  return {
    gearRatios: [3.30, 2.10, 1.50, 1.15, 0.92, 0.76].slice(0, m.gearCount),
    finalDrive: 4.10,
    launchRpm: Math.round(m.redline * 0.45),
    shiftPoints: Array(m.gearCount - 1).fill(Math.round(m.redline * 0.92)),
    tirePressure: 32, clutchRelease: 0.5,
    afr: 14.7, compression: 9.5, nitrousPoint: 0,
    ...over,
  };
}

function run(modelId, partIds = [], tuneOver = {}) {
  const m = car(modelId);
  const t = tuneFor(m, tuneOver);
  const spec = computeCarSpec(m, partIds.map(P), t);
  const r = simulatePass(spec, t, {}, { captureTrace: false });
  return { spec, r, tune: t };
}

console.log('\n=== PHYSICS INVARIANTS ===');

// ─────────────────────────────────────────────────────────────
section('Determinism');

{
  const a = run('cm_coupe_import', ['pt_intake_t2', 'pt_exh_t2']);
  const b = run('cm_coupe_import', ['pt_intake_t2', 'pt_exh_t2']);
  check('identical inputs give identical ET', a.r.et === b.r.et, `${a.r.et} vs ${b.r.et}`);
  check('identical inputs give identical TS', a.r.ts === b.r.ts);
  check('identical inputs give identical 60ft', a.r.sixtyFt === b.r.sixtyFt);
}

// ─────────────────────────────────────────────────────────────
section('Every stock car completes a pass');

for (const m of cars) {
  const { r } = run(m.id);
  check(`${m.name} finishes`, r.et !== null && r.et > 0, r.et === null ? 'DNF' : '');
}

// ─────────────────────────────────────────────────────────────
section('ET and trap speed are physically coherent');

{
  // Trap speed is a power-to-weight proxy. Across the roster, a car with a
  // higher trap should generally run a quicker ET.
  const results = cars.map((m) => ({ name: m.name, ...run(m.id).r }));
  const sorted = [...results].sort((a, b) => b.ts - a.ts);
  let monotonic = true;
  for (let i = 1; i < sorted.length; i++) {
    // Allow small inversions from gearing, but not large ones
    if (sorted[i].et < sorted[i - 1].et - 0.9) monotonic = false;
  }
  check('higher trap speed tracks quicker ET', monotonic);

  const slowest = results.reduce((a, b) => (a.et > b.et ? a : b));
  const fastest = results.reduce((a, b) => (a.et < b.et ? a : b));
  check('slowest car is the econobox', slowest.name === 'Bantam GX', slowest.name);
  check('slowest ET in 15-19s range', slowest.et >= 15 && slowest.et <= 19, String(slowest.et));
  check('fastest stock ET in 10-13s range', fastest.et >= 10 && fastest.et <= 13, String(fastest.et));
  check('every 60ft is plausible (1.2-4.5s)',
    results.every((r) => r.sixtyFt >= 1.2 && r.sixtyFt <= 4.5));
}

// ─────────────────────────────────────────────────────────────
section('Flow sync — the core tuning mechanic');

{
  const m = car('cm_coupe_import');   // baseAirNeed 260

  const starved = computeFlowSync(m, {
    intakeFlow: 150, exhaustFlow: 150, turboFlow: 0, engineAirMod: 0, boostPsi: 0 });
  const matched = computeFlowSync(m, {
    intakeFlow: 265, exhaustFlow: 270, turboFlow: 0, engineAirMod: 0, boostPsi: 0 });
  const flooded = computeFlowSync(m, {
    intakeFlow: 780, exhaustFlow: 800, turboFlow: 0, engineAirMod: 0, boostPsi: 0 });

  check('starved scores low', starved.syncScore < 50, String(starved.syncScore));
  check('matched scores high', matched.syncScore > 90, String(matched.syncScore));
  check('over-flowed scores low', flooded.syncScore < 50, String(flooded.syncScore));
  check('matched beats starved on power', matched.syncMultiplier > starved.syncMultiplier);
  check('matched beats over-flowed on power', matched.syncMultiplier > flooded.syncMultiplier);

  // The chain rule: the narrowest component caps the system.
  const bigIntakeStockExhaust = computeFlowSync(m, {
    intakeFlow: 780, exhaustFlow: 210, turboFlow: 0, engineAirMod: 0, boostPsi: 0 });
  check('exhaust bottleneck caps system flow',
    bigIntakeStockExhaust.systemAirFlow === 210,
    String(bigIntakeStockExhaust.systemAirFlow));

  // Boost raises demand, so a boosted engine needs a bigger path.
  const boosted = computeFlowSync(m, {
    intakeFlow: 420, exhaustFlow: 440, turboFlow: 450, engineAirMod: 0, boostPsi: 10 });
  check('boost raises engine air need', boosted.engineAirNeed > m.baseAirNeed,
    `${boosted.engineAirNeed} vs ${m.baseAirNeed}`);
  check('big path + boost syncs well', boosted.syncScore > 85, String(boosted.syncScore));
}

// ─────────────────────────────────────────────────────────────
section('Buying bigger is not always faster');

{
  // This is the whole thesis of the tuning game. A T3 pair over-flows a
  // stock 260 CFM engine and must be SLOWER than the matched T2 pair.
  const t2 = run('cm_coupe_import', ['pt_intake_t2', 'pt_exh_t2']);
  const t3 = run('cm_coupe_import', ['pt_intake_t3', 'pt_exh_t3']);

  check('T3 pair over-flows a stock engine', t3.spec.flow.ratio > 1.4,
    String(t3.spec.flow.ratio));
  check('over-flowed T3 is slower than matched T2', t3.r.et > t2.r.et,
    `T3 ${t3.r.et} vs T2 ${t2.r.et}`);
  check('T3 sync score is visibly worse', t3.spec.flow.syncScore < t2.spec.flow.syncScore);

  // But once boost raises demand, that same T3 pair becomes correct.
  const t3boost = run('cm_coupe_import', ['pt_intake_t3', 'pt_exh_t3', 'pt_turbo_t2']);
  check('boost makes the T3 pair correct', t3boost.spec.flow.syncScore > 85,
    String(t3boost.spec.flow.syncScore));
  check('boosted T3 is much faster', t3boost.r.et < t2.r.et - 2.0,
    `${t3boost.r.et} vs ${t2.r.et}`);
}

// ─────────────────────────────────────────────────────────────
section('Parts that advertise HP actually do something');

{
  const stock = run('cm_coupe_import');
  const intake = run('cm_coupe_import', ['pt_intake_t2']);
  check('intake alone improves ET', intake.r.et < stock.r.et,
    `${intake.r.et} vs ${stock.r.et}`);
  check('intake alone raises trap speed', intake.r.ts > stock.r.ts);

  const tires = run('cm_muscle_classic', ['pt_tire_t5']);
  const noTires = run('cm_muscle_classic');
  check('slicks improve 60ft', tires.r.sixtyFt < noTires.r.sixtyFt,
    `${tires.r.sixtyFt} vs ${noTires.r.sixtyFt}`);
}

// ─────────────────────────────────────────────────────────────
section('Tune settings matter');

{
  const stoich = run('cm_coupe_import', ['pt_intake_t2', 'pt_exh_t2'], { afr: 14.7 });
  const power  = run('cm_coupe_import', ['pt_intake_t2', 'pt_exh_t2'], { afr: 12.5 });
  const lean   = run('cm_coupe_import', ['pt_intake_t2', 'pt_exh_t2'], { afr: 16.0 });
  const rich   = run('cm_coupe_import', ['pt_intake_t2', 'pt_exh_t2'], { afr: 11.0 });

  check('12.5 AFR beats stoichiometric', power.r.et < stoich.r.et,
    `${power.r.et} vs ${stoich.r.et}`);
  check('deep lean is slower than power AFR', lean.r.et > power.r.et);
  check('running rich is slower than power AFR', rich.r.et > power.r.et);

  // The lean gamble: past 12.5 the mixture keeps MAKING power up to ~13.6 —
  // but the risk model charges for every step past 13.0. Power and danger
  // rise together, then power falls off a cliff.
  check('mild lean (13.4) out-powers the safe peak (12.5)',
    afrMultiplier(13.4) > afrMultiplier(12.5),
    `${afrMultiplier(13.4).toFixed(3)} vs ${afrMultiplier(12.5).toFixed(3)}`);
  const safePeak = computeRisk({ stress: 1.0, boostPsi: 0, compression: 9.5, afr: 12.5, syncRatio: 1.0 });
  const mildLean = computeRisk({ stress: 1.0, boostPsi: 0, compression: 9.5, afr: 13.4, syncRatio: 1.0 });
  check('that extra lean power is never free',
    mildLean.riskLevel > safePeak.riskLevel,
    `${mildLean.riskLevel} vs ${safePeak.riskLevel}`);
  check('past the edge, lean power collapses below rich',
    afrMultiplier(16.0) < afrMultiplier(11.0),
    `${afrMultiplier(16.0).toFixed(3)} vs ${afrMultiplier(11.0).toFixed(3)}`);

  const lowComp  = run('cm_coupe_import', ['pt_intake_t2','pt_exh_t2'], { compression: 8.5 });
  const highComp = run('cm_coupe_import', ['pt_intake_t2','pt_exh_t2'], { compression: 12.0 });
  check('higher compression makes more power', highComp.r.et < lowComp.r.et);

  const slowClutch = run('cm_muscle_classic', [], { clutchRelease: 0.1 });
  const fastClutch = run('cm_muscle_classic', [], { clutchRelease: 1.0 });
  check('clutch setting changes 60ft', slowClutch.r.sixtyFt !== fastClutch.r.sixtyFt,
    `${slowClutch.r.sixtyFt} vs ${fastClutch.r.sixtyFt}`);
}

// ─────────────────────────────────────────────────────────────
section('Risk and damage');

{
  const safe = computeRisk({ stress: 1.0, boostPsi: 0, compression: 9.5, afr: 13.0, syncRatio: 1.0 });
  check('mild NA tune is SAFE', safe.riskLabel === 'SAFE', `${safe.riskLevel}`);
  check('safe tune cannot blow up', safe.damageChancePerPass === 0);

  const wild = computeRisk({ stress: 1.9, boostPsi: 32, compression: 13.0, afr: 11.0, syncRatio: 0.6 });
  check('max-effort tune is EXTREME', wild.riskLabel === 'EXTREME', `${wild.riskLevel}`);
  check('extreme tune can blow up', wild.damageChancePerPass > 0.1,
    String(wild.damageChancePerPass));

  const leanOnBoost = computeRisk({ stress: 1.3, boostPsi: 15, compression: 9.5, afr: 15.5, syncRatio: 1.0 });
  const richOnBoost = computeRisk({ stress: 1.3, boostPsi: 15, compression: 9.5, afr: 11.5, syncRatio: 1.0 });
  check('lean on boost is riskier than rich', leanOnBoost.riskLevel > richOnBoost.riskLevel,
    `${leanOnBoost.riskLevel} vs ${richOnBoost.riskLevel}`);

  check('risk is bounded 0-100',
    [safe, wild, leanOnBoost].every((r) => r.riskLevel >= 0 && r.riskLevel <= 100));
}

// ─────────────────────────────────────────────────────────────
section('Nitrous');

{
  const off = run('cm_muscle_classic', ['pt_nos_t3'], { nitrousPoint: 0 });
  const on  = run('cm_muscle_classic', ['pt_nos_t3'], { nitrousPoint: 60 });
  check('nitrous off does nothing', off.r.et > on.r.et, `${off.r.et} vs ${on.r.et}`);
  check('nitrous improves ET when armed', on.r.et < off.r.et - 0.2);
}

// ─────────────────────────────────────────────────────────────
section('Dyno curve');

{
  const { spec } = run('cm_coupe_import', ['pt_intake_t2', 'pt_exh_t2']);
  const curve = dynoCurve(spec);
  check('curve has points', curve.length > 10, String(curve.length));
  check('all hp values positive', curve.every((p) => p.hp >= 0));
  check('all torque values positive', curve.every((p) => p.torque >= 0));

  const peak = curve.reduce((a, b) => (a.hp > b.hp ? a : b));
  check('peak hp within 12% of computed spec',
    Math.abs(peak.hp - spec.peakHp) / spec.peakHp < 0.12,
    `curve ${peak.hp} vs spec ${spec.peakHp}`);

  const peakTq = curve.reduce((a, b) => (a.torque > b.torque ? a : b));
  check('torque peaks before hp', peakTq.rpm < peak.rpm,
    `tq@${peakTq.rpm} hp@${peak.rpm}`);
}

// ─────────────────────────────────────────────────────────────
section('Trace output for client playback');

{
  const m = car('cm_coupe_import');
  const t = tuneFor(m);
  const spec = computeCarSpec(m, [P('pt_intake_t2'), P('pt_exh_t2')], t);
  const r = simulatePass(spec, t, {}, { captureTrace: true });

  check('trace is populated', r.trace.length > 100, String(r.trace.length));
  check('trace time increases monotonically',
    r.trace.every((p, i) => i === 0 || p.t >= r.trace[i - 1].t));
  check('trace distance increases monotonically',
    r.trace.every((p, i) => i === 0 || p.distance >= r.trace[i - 1].distance));
  check('trace ends at the finish line',
    r.trace[r.trace.length - 1].distance >= 1320,
    String(r.trace[r.trace.length - 1].distance));
  check('gear never exceeds gear count',
    r.trace.every((p) => p.gear >= 1 && p.gear <= m.gearCount));
  check('rpm stays under redline + 5%',
    r.trace.every((p) => p.rpm <= m.redline * 1.06));
  check('speed never goes negative', r.trace.every((p) => p.speed >= 0));
}

// ─────────────────────────────────────────────────────────────
section('Edge cases');

{
  const m = car('cm_hatch_kei');
  const t = tuneFor(m, { launchRpm: 800, clutchRelease: 0 });
  const spec = computeCarSpec(m, [], t);
  const r = simulatePass(spec, t, {}, { captureTrace: false });
  check('bad launch still completes', r.et !== null);

  // Lifting off the throttle must make the car slower, not break the sim
  const full = run('cm_coupe_import');
  const lifted = (() => {
    const mm = car('cm_coupe_import');
    const tt = tuneFor(mm);
    const sp = computeCarSpec(mm, [], tt);
    return simulatePass(sp, tt, { throttleEvents: [{ t: 2.0, value: 0.4 }] },
      { captureTrace: false });
  })();
  check('lifting mid-run slows the car', lifted.et > full.r.et,
    `${lifted.et} vs ${full.r.et}`);
}

// ─────────────────────────────────────────────────────────────
section('Condition: wear and engine health');

{
  const m = car('cm_coupe_import');
  const t = tuneFor(m, { afr: 12.5 });

  const fresh = computeCarSpec(m, [], t);
  const tired = computeCarSpec(m, [], t, { engineHealth: 100, stressAccum: 90 });
  const hurt  = computeCarSpec(m, [], t, { engineHealth: 50, stressAccum: 0 });

  check('accumulated stress raises risk on the same tune',
    tired.risk.riskLevel > fresh.risk.riskLevel,
    `${tired.risk.riskLevel} vs ${fresh.risk.riskLevel}`);
  check('a tired engine rolls worse damage odds',
    tired.risk.damageChancePerPass >= fresh.risk.damageChancePerPass);
  check('a hurt engine is down on power',
    hurt.peakHp < fresh.peakHp,
    `${hurt.peakHp} vs ${fresh.peakHp}`);
  check('no condition given means a fresh engine',
    fresh.peakHp === computeCarSpec(m, [], t, {}).peakHp);

  const freshPass = simulatePass(fresh, t, {}, { captureTrace: false });
  const hurtPass  = simulatePass(hurt, t, {}, { captureTrace: false });
  check('a hurt engine runs a slower quarter', hurtPass.et > freshPass.et,
    `${hurtPass.et} vs ${freshPass.et}`);
}

// ─────────────────────────────────────────────────────────────
section('Headless pass figures');

{
  const { r } = run('cm_coupe_import', ['pt_intake_t2', 'pt_exh_t2'], { afr: 12.5 });
  check('pass reports a top speed', r.topSpeedMph > 60, String(r.topSpeedMph));
  check('top speed is at least the trap speed', r.topSpeedMph >= r.ts,
    `${r.topSpeedMph} vs ${r.ts}`);
  check('0-100 km/h lands in a sane window',
    r.zeroToHundredKmh > 1.5 && r.zeroToHundredKmh < 20, String(r.zeroToHundredKmh));

  const better = run('cm_coupe_import', ['pt_intake_t2', 'pt_exh_t2', 'pt_tires_t2'], { afr: 12.5 });
  check('a gripper car reaches 100 km/h no later',
    better.r.zeroToHundredKmh <= r.zeroToHundredKmh,
    `${better.r.zeroToHundredKmh} vs ${r.zeroToHundredKmh}`);
}

// ─────────────────────────────────────────────────────────────
console.log('\n' + '='.repeat(48));
console.log(`  ${pass} passed, ${fail} failed`);
if (fail) {
  console.log('\n  Failures:');
  failures.forEach((f) => console.log(`    - ${f}`));
}
console.log('='.repeat(48) + '\n');
process.exit(fail ? 1 : 0);

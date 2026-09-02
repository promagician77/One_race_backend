// Race resolution. The server owns the result — it receives input timestamps,
// runs the simulation, and returns the trace for the client to animate.

import { repo } from './repo.js';
import { specFor } from './garage.js';
import { tuneOf, getCarModel } from './catalog.js';
import { runLane } from '../physics/dragSim.js';
import { fail } from '../utils/errors.js';

// Staging tree: three ambers at 0.5s each, then green.
export const TREE_INTERVAL_MS = 500;
export const TREE_AMBERS = 3;

/** Time from the tree starting to the green bulb. */
export const greenDelayMs = () => TREE_INTERVAL_MS * TREE_AMBERS;

export async function runPractice(playerId, carId, input) {
  const player = await repo.findPlayer(playerId);
  if (!player) throw fail('UNAUTHORIZED', 'Sign in to continue.');
  const car = await repo.findCar(carId);
  if (!car || car.ownerId !== playerId) throw fail('NOT_FOUND', 'Car not found.');
  if (car.impounded) throw fail('CAR_DAMAGED', 'This car is impounded.');
  if (car.engineHealth <= 0)
    throw fail('CAR_DAMAGED', 'The engine is blown. Rebuild it before racing.');

  validateInput(input);

  const spec = specFor(car);
  const lane = runLane({
    playerId,
    carId,
    spec,
    tune: tuneOf(car),
    input,
    greenAt: input.greenAt,
  });

  await applyOutcome(car, spec, lane);

  // Practice passes count: they land in the race log and on the odometer.
  const race = await repo.recordRace({
    mode: 'PRACTICE',
    player1Id: playerId,
    car1Id: carId,
    rt1: lane.rt, et1: lane.et, ts1: lane.ts, ft1: lane.sixtyFt,
    red1: lane.redLight,
  });
  await repo.updatePlayer(playerId, { totalRaces: player.totalRaces + 1 });

  return {
    raceId: race?.id ?? null,
    mode: 'PRACTICE',
    lanes: [lane],
    winnerId: null,
    margin: null,
    payout: 0,
    damageOccurred: lane.damaged,
    damageDetail: lane.damaged ? damageMessage(spec) : null,
  };
}

/**
 * Persist what the pass did to the car: personal bests, engine wear, and
 * damage. Practice passes count for records but carry no wager.
 */
async function applyOutcome(car, spec, lane) {
  const patch = { passesSinceRebuild: car.passesSinceRebuild + 1 };

  // Stress accumulates even without an outright failure.
  const wear = spec.risk.riskLevel * 0.04;
  patch.stressAccum = Math.min(100, car.stressAccum + wear);

  if (lane.damaged) {
    const severity = 12 + Math.round(spec.risk.riskLevel * 0.35);
    patch.engineHealth = Math.max(0, car.engineHealth - severity);
  }

  if (!lane.redLight && lane.et != null) {
    if (car.bestEt == null || lane.et < car.bestEt) patch.bestEt = lane.et;
    if (car.bestTs == null || lane.ts > car.bestTs) patch.bestTs = lane.ts;
  }

  await repo.updateCar(car.id, patch);
}

function damageMessage(spec) {
  if (spec.risk.riskLevel >= 75) return 'You leaned on it too hard. The engine let go.';
  if (spec.boostPsi > 15) return 'Boost spiked and something gave up.';
  return 'The engine took damage on that pass.';
}

function validateInput(input) {
  if (!input || typeof input !== 'object')
    throw fail('VALIDATION_FAILED', 'Missing race input.');

  const { greenAt, launchAt } = input;
  if (!Number.isFinite(greenAt) || !Number.isFinite(launchAt))
    throw fail('VALIDATION_FAILED', 'Staging timestamps are missing.');

  // Reject impossible timing. A human cannot react in under 40ms, and a pass
  // that claims a launch minutes after the green is a replayed payload.
  const delta = launchAt - greenAt;
  if (delta < -1000 || delta > 30000)
    throw fail('VALIDATION_FAILED', 'Staging timestamps are out of range.');

  for (const key of ['throttleEvents', 'shiftEvents']) {
    if (input[key] === undefined) continue;
    if (!Array.isArray(input[key]))
      throw fail('VALIDATION_FAILED', `${key} must be a list.`);
    if (input[key].length > 240)
      throw fail('VALIDATION_FAILED', `Too many ${key}.`);
    // Element-level checks: a NaN time or value would otherwise propagate
    // through the integrator and void the pass while still charging wear.
    for (const e of input[key]) {
      if (!e || typeof e !== 'object' ||
          !Number.isFinite(e.t) || e.t < 0 || e.t > 60)
        throw fail('VALIDATION_FAILED', `${key} entries need a time in seconds.`);
      if (key === 'throttleEvents' &&
          (!Number.isFinite(e.value) || e.value < 0 || e.value > 1))
        throw fail('VALIDATION_FAILED', 'Throttle values must be between 0 and 1.');
    }
  }
}

export async function leaderboard(carClass, limit = 25) {
  return repo.leaderboard(carClass, limit);
}

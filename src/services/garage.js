// Car ownership, parts, and tuning. Every rule the client enforces
// optimistically is enforced here for real — the client is never trusted.

import { repo } from './repo.js';
import {
  getCarModel, getPart, canShopIn, parkingLimit,
  installedPartsOf, tuneOf, CATEGORY_COLUMN, getNeighborhood,
} from './catalog.js';
import { computeCarSpec, dynoCurve, simulatePass } from '../physics/dragSim.js';
import { fail } from '../utils/errors.js';

const PLATE_LETTERS = 'ABCDEFGHJKLMNPRSTUVWXYZ';

const STOCK_RATIOS = [3.30, 2.10, 1.50, 1.15, 0.92, 0.76];
const STOCK_FINAL_DRIVE = 4.10;

const sameGearing = (a, b) =>
  Array.isArray(a) && Array.isArray(b) && a.length === b.length &&
  a.every((r, i) => Math.abs(r - b[i]) < 1e-9);

/**
 * What fitting this part changes BESIDES its slot. Shared by installPart and
 * previewPart so the shop's before/after simulates exactly what an install
 * would do — a preview that skipped these showed a transmission against the
 * old ratios and priced upgrades as downgrades.
 *
 * A transmission brings its own gearing, adopted only while the car is still
 * on factory gearing — a set the player has tuned is their work and survives.
 * A nitrous kit arms itself at half-track when the bottle was never armed,
 * because a kit left at the 0 "off" sentinel would do literally nothing.
 */
export function sideEffectsOf(car, model, part) {
  const out = {};
  if (part.category === 'TRANS' && part.gearRatios) {
    const stock = STOCK_RATIOS.slice(0, model.gearCount);
    if (sameGearing(car.gearRatios, stock) &&
        Math.abs(car.finalDrive - STOCK_FINAL_DRIVE) < 1e-9) {
      out.gearRatios = part.gearRatios.slice(0, model.gearCount);
      out.finalDrive = Math.min(6.5, Math.max(2.5, part.finalDrive ?? car.finalDrive));
    }
  }
  if (part.category === 'NITROUS' && !(car.nitrousPoint > 0)) {
    out.nitrousPoint = 660;
  }
  return out;
}

function makePlate() {
  let s = '';
  for (let i = 0; i < 3; i++) s += PLATE_LETTERS[Math.floor(Math.random() * PLATE_LETTERS.length)];
  return s + String(Math.floor(Math.random() * 900) + 100);
}

export async function buyCar(playerId, modelId) {
  const player = await repo.findPlayer(playerId);
  if (!player) throw fail('UNAUTHORIZED', 'Sign in to continue.');

  const model = getCarModel(modelId);
  if (!model) throw fail('NOT_FOUND', 'That car does not exist.');

  if (!canShopIn(player.neighborhood, model.dealership)) {
    const hood = getNeighborhood(model.dealership);
    throw fail('SHOP_LOCKED', `You need to live in ${hood.name} to buy this car.`);
  }

  // Impounded cars sit at the impound lot, not in a home space — the same
  // rule releaseFromImpound already applies.
  const atHome = (await repo.garageOf(playerId)).filter((c) => !c.impounded).length;
  if (atHome >= parkingLimit(player.neighborhood))
    throw fail('NO_PARKING_SPACE', 'No parking space. Sell a car or move up.');

  // The wallet op is the real gate: it checks and spends atomically, so two
  // simultaneous purchases cannot both clear on the same balance.
  const paid = await repo.adjustCash(playerId, -model.price);
  if (!paid) throw fail('INSUFFICIENT_FUNDS', 'Not enough cash for this car.');

  let car;
  try {
    car = await repo.createCar({
      ownerId: playerId,
      modelId: model.id,
      carClass: model.class,
      nickname: model.name,
      paintColor: '#1A1A1A',
      plate: makePlate(),
      impounded: false,
      engineId: null, intakeId: null, exhaustId: null, turboId: null,
      nitrousId: null, tiresId: null, suspensionId: null, transId: null, bodyId: null,
      gearRatios: [3.30, 2.10, 1.50, 1.15, 0.92, 0.76].slice(0, model.gearCount),
      finalDrive: 4.10,
      launchRpm: Math.round(model.redline * 0.45),
      shiftPoints: Array(model.gearCount - 1).fill(Math.round(model.redline * 0.92)),
      tirePressure: 32, clutchRelease: 0.5, afr: 14.7, compression: 9.5, nitrousPoint: 0,
      engineHealth: 100, stressAccum: 0, passesSinceRebuild: 0,
      bestEt: null, bestTs: null,
    });
  } catch (e) {
    // The money left but the car never existed — put it back.
    await repo.adjustCash(playerId, model.price);
    throw e;
  }

  if (!player.activeCarId) {
    await repo.updatePlayer(playerId, { activeCarId: car.id });
  }

  // The client mirrors this instead of guessing (or asking again).
  return { car, cash: paid.cash, activeCarId: player.activeCarId ?? car.id };
}

export async function sellCar(playerId, carId) {
  const player = await repo.findPlayer(playerId);
  const car = await repo.findCar(carId);
  if (!car || car.ownerId !== playerId) throw fail('NOT_FOUND', 'Car not found.');

  const model = getCarModel(car.modelId);
  let refund = Math.floor(model.price * 0.60);
  for (const part of installedPartsOf(car)) refund += Math.floor(part.price * 0.40);

  // The delete is the serialisation point: of two concurrent sells of the
  // same car, only the one that actually removed the row gets the refund.
  const gone = await repo.deleteCar(carId);
  if (!gone) throw fail('NOT_FOUND', 'Car not found.');

  const remaining = await repo.garageOf(playerId);
  let updated = await repo.adjustCash(playerId, refund);
  if (player.activeCarId === carId) {
    updated = await repo.updatePlayer(playerId, { activeCarId: remaining[0]?.id ?? null });
  }

  return { refund, cash: updated.cash, activeCarId: updated.activeCarId };
}

export async function installPart(playerId, carId, partId) {
  const player = await repo.findPlayer(playerId);
  const car = await repo.findCar(carId);
  if (!car || car.ownerId !== playerId) throw fail('NOT_FOUND', 'Car not found.');

  const part = getPart(partId);
  if (!part) throw fail('NOT_FOUND', 'That part does not exist.');

  const model = getCarModel(car.modelId);
  if (!part.compatibleClasses.includes(model.class))
    throw fail('INCOMPATIBLE_PART', `That part does not fit a ${model.class.toLowerCase()}.`);

  if (!canShopIn(player.neighborhood, part.neighborhood)) {
    const hood = getNeighborhood(part.neighborhood);
    throw fail('SHOP_LOCKED', `You need to live in ${hood.name} to buy this part.`);
  }

  const column = CATEGORY_COLUMN[part.category];
  if (car[column] === part.id)
    throw fail('VALIDATION_FAILED', 'That part is already fitted to this car.');

  // Replacing a fitted part trades the old one in at the same 40% a sale
  // pays — a swap is not a purchase from zero.
  const replaced = car[column] ? getPart(car[column]) : null;
  const tradeIn = replaced ? Math.floor(replaced.price * 0.40) : 0;

  // Atomic spend: check and debit in one step (net can be a credit when the
  // trade-in outvalues the new part).
  const paid = await repo.adjustCash(playerId, tradeIn - part.price);
  if (!paid) throw fail('INSUFFICIENT_FUNDS', 'Not enough cash for this part.');

  const patch = { [column]: part.id, ...sideEffectsOf(car, model, part) };

  // Guarded on the slot's prior contents: the trade-in was priced from what
  // we read, so if a concurrent install changed the slot first, unwind the
  // payment instead of fitting on top of a phantom.
  let updatedCar;
  try {
    updatedCar = await repo.updateCarIf(carId, patch, { [column]: car[column] ?? null });
  } catch (e) {
    await repo.adjustCash(playerId, part.price - tradeIn);
    throw e;
  }
  if (!updatedCar) {
    await repo.adjustCash(playerId, part.price - tradeIn);
    throw fail('VALIDATION_FAILED', 'The car changed while fitting the part. Try again.');
  }

  return { car: updatedCar, cash: paid.cash, tradeIn, stats: statsFor(updatedCar) };
}

export async function removePart(playerId, carId, category) {
  const car = await repo.findCar(carId);
  if (!car || car.ownerId !== playerId) throw fail('NOT_FOUND', 'Car not found.');

  // Object.hasOwn, because a client-supplied string like "constructor" walks
  // the prototype chain, passes a truthiness check, and becomes a column name.
  const column = Object.hasOwn(CATEGORY_COLUMN, String(category))
    ? CATEGORY_COLUMN[category] : null;
  if (!column) throw fail('VALIDATION_FAILED', 'Unknown part category.');

  const patch = { [column]: null };

  // Pulling a transmission takes its gearing with it — but only when the car
  // is still on exactly the gearing that box installed. A tuned set stays.
  if (category === 'TRANS' && car.transId) {
    const removed = getPart(car.transId);
    const model = getCarModel(car.modelId);
    if (removed?.gearRatios &&
        sameGearing(car.gearRatios, removed.gearRatios.slice(0, model.gearCount))) {
      patch.gearRatios = STOCK_RATIOS.slice(0, model.gearCount);
      patch.finalDrive = STOCK_FINAL_DRIVE;
    }
  }

  const updated = await repo.updateCar(carId, patch);
  return { car: updated, stats: statsFor(updated) };
}

const TUNE_BOUNDS = {
  finalDrive:    [2.5, 6.5],
  launchRpm:     [800, 12000],
  tirePressure:  [12, 40],
  clutchRelease: [0, 1],
  afr:           [10, 18],
  compression:   [7, 15],
  nitrousPoint:  [0, 1320],
};

export async function tuneCar(playerId, carId, tune) {
  const car = await repo.findCar(carId);
  if (!car || car.ownerId !== playerId) throw fail('NOT_FOUND', 'Car not found.');

  const model = getCarModel(car.modelId);
  const patch = {};

  for (const [key, [lo, hi]] of Object.entries(TUNE_BOUNDS)) {
    if (tune[key] === undefined) continue;
    const v = Number(tune[key]);
    if (!Number.isFinite(v)) throw fail('VALIDATION_FAILED', `${key} must be a number.`);
    patch[key] = Math.min(hi, Math.max(lo, v));
  }

  if (tune.gearRatios) {
    if (!Array.isArray(tune.gearRatios) || tune.gearRatios.length !== model.gearCount)
      throw fail('VALIDATION_FAILED', `This gearbox has ${model.gearCount} gears.`);
    patch.gearRatios = tune.gearRatios.map((r) => Math.min(6.0, Math.max(0.4, Number(r) || 1)));
  }

  if (tune.shiftPoints) {
    if (!Array.isArray(tune.shiftPoints) || tune.shiftPoints.length !== model.gearCount - 1)
      throw fail('VALIDATION_FAILED', `This gearbox needs ${model.gearCount - 1} shift points.`);
    patch.shiftPoints = tune.shiftPoints.map((r) =>
      Math.min(model.redline, Math.max(1000, Math.round(Number(r) || 5000))));
  }

  const updated = await repo.updateCar(carId, patch);
  return { car: updated, stats: statsFor(updated) };
}

/**
 * What a part would do, without fitting it.
 *
 * The shop shows a before-and-after column, and working that out means running
 * the whole spec: a turbo changes power, weight, airflow, boost and stress at
 * once, and the sync multiplier folds back into the power figure. That is the
 * simulation's job, so it happens here rather than being approximated on the
 * client from hpMod. Nothing is written -- the car is copied, the part is
 * dropped into its slot, and the copy is measured.
 */
export async function previewPart(playerId, carId, partId) {
  const car = await repo.findCar(carId);
  if (!car || car.ownerId !== playerId) throw fail('NOT_FOUND', 'Car not found.');

  const part = getPart(partId);
  if (!part) throw fail('NOT_FOUND', 'That part does not exist.');

  const model = getCarModel(car.modelId);
  if (!part.compatibleClasses.includes(model.class))
    throw fail('INCOMPATIBLE_PART', `That part does not fit a ${model.class.toLowerCase()}.`);

  const column = Object.hasOwn(CATEGORY_COLUMN, part.category)
    ? CATEGORY_COLUMN[part.category] : null;
  if (!column) throw fail('VALIDATION_FAILED', 'That part has no slot.');

  const fitted = { ...car, [column]: part.id, ...sideEffectsOf(car, model, part) };

  const replaced = car[column] && car[column] !== part.id ? getPart(car[column]) : null;
  const tradeIn = replaced ? Math.floor(replaced.price * 0.40) : 0;

  return {
    before: statsFor(car),
    after: statsFor(fitted),
    // What the swap actually costs: the sticker price less the 40% the old
    // part in this slot trades in for.
    tradeIn,
    netPrice: part.price - tradeIn,
    // Constant across a fitting in this game -- no part alters either -- but
    // the shop has a row for each, so they are answered rather than left to
    // the client to guess at.
    redline: model.redline,
    gearCount: model.gearCount,
    price: part.price,
    alreadyFitted: car[column] === part.id,
  };
}


/** The car's physical state, as the spec wants it. */
const conditionOf = (car) => ({
  engineHealth: car.engineHealth ?? 100,
  stressAccum: car.stressAccum ?? 0,
});

/** Derived stats. The client displays these; it never computes them. */
export function statsFor(car) {
  const model = getCarModel(car.modelId);
  const tune = tuneOf(car);
  const spec = computeCarSpec(model, installedPartsOf(car), tune, conditionOf(car));

  // TOP SPEED and 0-100 are results of a pass, not properties of the car, so
  // they come from a headless full-throttle run rather than a formula.
  const pass = simulatePass(spec, tune, {}, { captureTrace: false });

  return {
    totalWeight: Math.round(spec.weight),
    peakHp: spec.peakHp,
    peakTorque: spec.peakTorque,
    peakHpRpm: Math.round(model.redline * 0.85),
    // Grip is what the garage's HANDLING row reports. The spec has always
    // carried it; it simply was not being handed out.
    grip: Math.round(spec.grip * 100) / 100,
    engineAirNeed: spec.flow.engineAirNeed,
    systemAirFlow: spec.flow.systemAirFlow,
    syncScore: spec.flow.syncScore,
    syncMultiplier: spec.flow.syncMultiplier,
    riskLevel: spec.risk.riskLevel,
    riskLabel: spec.risk.riskLabel,
    damageChancePerPass: spec.risk.damageChancePerPass,
    multipliers: spec.multipliers,
    boostPsi: spec.boostPsi,
    engineHealth: car.engineHealth,
    stressAccum: car.stressAccum,
    topSpeedMph: pass.topSpeedMph,
    zeroToHundredKmh: pass.zeroToHundredKmh,
    simEt: pass.et,
    simTs: pass.ts,
    dynoCurve: dynoCurve(spec),
  };
}

/**
 * The cheap subset for garage listings: spec-derived numbers only, no
 * headless pass and no curve. A ten-car garage should not cost ten
 * quarter-mile simulations per fetch.
 */
export function statsLiteFor(car) {
  const model = getCarModel(car.modelId);
  const spec = computeCarSpec(model, installedPartsOf(car), tuneOf(car), conditionOf(car));
  return {
    totalWeight: Math.round(spec.weight),
    peakHp: spec.peakHp,
    peakTorque: spec.peakTorque,
    grip: Math.round(spec.grip * 100) / 100,
    syncScore: spec.flow.syncScore,
    riskLevel: spec.risk.riskLevel,
    riskLabel: spec.risk.riskLabel,
    engineHealth: car.engineHealth,
    stressAccum: car.stressAccum,
  };
}

/** The dyno endpoint's payload: the curve plus a full headless pass. */
export function dynoFor(car) {
  const model = getCarModel(car.modelId);
  const tune = tuneOf(car);
  const spec = computeCarSpec(model, installedPartsOf(car), tune, conditionOf(car));
  const pass = simulatePass(spec, tune, {}, { captureTrace: false });

  return {
    dynoCurve: dynoCurve(spec),
    run: {
      et: pass.et,
      ts: pass.ts,
      sixtyFt: pass.sixtyFt,
      threeThirty: pass.threeThirty,
      sixSixty: pass.sixSixty,
      thousand: pass.thousand,
      topSpeedMph: pass.topSpeedMph,
      zeroToHundredKmh: pass.zeroToHundredKmh,
      peakWheelspin: pass.peakWheelspin,
    },
  };
}

export const specFor = (car) =>
  computeCarSpec(getCarModel(car.modelId), installedPartsOf(car), tuneOf(car), conditionOf(car));

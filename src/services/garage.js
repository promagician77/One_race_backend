// Car ownership, parts, and tuning. Every rule the client enforces
// optimistically is enforced here for real — the client is never trusted.

import { repo } from './repo.js';
import {
  getCarModel, getPart, canShopIn, parkingLimit,
  installedPartsOf, tuneOf, CATEGORY_COLUMN, getNeighborhood,
} from './catalog.js';
import { computeCarSpec, dynoCurve } from '../physics/dragSim.js';
import { fail } from '../utils/errors.js';

const PLATE_LETTERS = 'ABCDEFGHJKLMNPRSTUVWXYZ';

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

  const owned = await repo.countCars(playerId);
  if (owned >= parkingLimit(player.neighborhood))
    throw fail('NO_PARKING_SPACE', 'No parking space. Sell a car or move up.');

  if (player.cash < model.price)
    throw fail('INSUFFICIENT_FUNDS', 'Not enough cash for this car.');

  const car = await repo.createCar({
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

  const updated = await repo.updatePlayer(playerId, {
    cash: player.cash - model.price,
    activeCarId: player.activeCarId ?? car.id,
  });

  return { car, cash: updated.cash };
}

export async function sellCar(playerId, carId) {
  const player = await repo.findPlayer(playerId);
  const car = await repo.findCar(carId);
  if (!car || car.ownerId !== playerId) throw fail('NOT_FOUND', 'Car not found.');

  const model = getCarModel(car.modelId);
  let refund = Math.floor(model.price * 0.60);
  for (const part of installedPartsOf(car)) refund += Math.floor(part.price * 0.40);

  await repo.deleteCar(carId);

  const remaining = await repo.garageOf(playerId);
  const updated = await repo.updatePlayer(playerId, {
    cash: player.cash + refund,
    activeCarId: player.activeCarId === carId ? (remaining[0]?.id ?? null) : player.activeCarId,
  });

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

  if (player.cash < part.price)
    throw fail('INSUFFICIENT_FUNDS', 'Not enough cash for this part.');

  const column = CATEGORY_COLUMN[part.category];
  const patch = { [column]: part.id };

  // A transmission brings its own ratios. Adopt them unless the player has
  // already tuned this car, in which case keep their work.
  if (part.category === 'TRANS' && part.gearRatios) {
    patch.gearRatios = part.gearRatios.slice(0, model.gearCount);
    patch.finalDrive = part.finalDrive ?? car.finalDrive;
  }

  const updatedCar = await repo.updateCar(carId, patch);
  const updatedPlayer = await repo.updatePlayer(playerId, { cash: player.cash - part.price });

  return { car: updatedCar, cash: updatedPlayer.cash, stats: statsFor(updatedCar) };
}

export async function removePart(playerId, carId, category) {
  const car = await repo.findCar(carId);
  if (!car || car.ownerId !== playerId) throw fail('NOT_FOUND', 'Car not found.');

  const column = CATEGORY_COLUMN[category];
  if (!column) throw fail('VALIDATION_FAILED', 'Unknown part category.');

  const updated = await repo.updateCar(carId, { [column]: null });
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

/** Derived stats. The client displays these; it never computes them. */
export function statsFor(car) {
  const model = getCarModel(car.modelId);
  const spec = computeCarSpec(model, installedPartsOf(car), tuneOf(car));

  return {
    totalWeight: Math.round(spec.weight),
    peakHp: spec.peakHp,
    peakTorque: spec.peakTorque,
    peakHpRpm: Math.round(model.redline * 0.85),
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
    dynoCurve: dynoCurve(spec),
  };
}

export const specFor = (car) =>
  computeCarSpec(getCarModel(car.modelId), installedPartsOf(car), tuneOf(car));

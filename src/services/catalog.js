import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const DATA = join(dirname(fileURLToPath(import.meta.url)), '../../../client/data');

const load = (f) => JSON.parse(readFileSync(join(DATA, f), 'utf8'));

export const carModels = load('car_models.json').models;
export const parts = load('parts.json').parts;

const hoodDoc = load('neighborhoods.json');
export const neighborhoods = hoodDoc.neighborhoods;
export const impoundConfig = hoodDoc.impound;
export const STARTING_CASH = hoodDoc.startingCash;

const carById = new Map(carModels.map((m) => [m.id, m]));
const partById = new Map(parts.map((p) => [p.id, p]));
const hoodById = new Map(neighborhoods.map((h) => [h.id, h]));

export const getCarModel = (id) => carById.get(id) ?? null;
export const getPart = (id) => partById.get(id) ?? null;
export const getNeighborhood = (id) => hoodById.get(id) ?? null;

export const hoodRank = (id) => hoodById.get(id)?.rank ?? 99;

/** A player may shop in their own neighborhood and any below it. Never above. */
export const canShopIn = (playerHood, targetHood) =>
  hoodRank(targetHood) <= hoodRank(playerHood);

export const parkingLimit = (hoodId) =>
  hoodById.get(hoodId)?.parkingSpaces ?? 1;

/** Map a Car row's part FK columns to the actual part objects. */
export const installedPartsOf = (car) =>
  [
    car.engineId, car.intakeId, car.exhaustId, car.turboId, car.nitrousId,
    car.tiresId, car.suspensionId, car.transId, car.bodyId,
  ].map(getPart).filter(Boolean);

export const CATEGORY_COLUMN = {
  ENGINE: 'engineId', INTAKE: 'intakeId', EXHAUST: 'exhaustId',
  TURBO: 'turboId', NITROUS: 'nitrousId', TIRES: 'tiresId',
  SUSPENSION: 'suspensionId', TRANS: 'transId', BODY: 'bodyId',
};

/** Tune object in the shape the physics engine expects. */
export const tuneOf = (car) => ({
  gearRatios: car.gearRatios,
  finalDrive: car.finalDrive,
  launchRpm: car.launchRpm,
  shiftPoints: car.shiftPoints,
  tirePressure: car.tirePressure,
  clutchRelease: car.clutchRelease,
  afr: car.afr,
  compression: car.compression,
  nitrousPoint: car.nitrousPoint,
});

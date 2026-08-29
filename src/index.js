// Nitto Revival API. Implements shared/schemas/contract.md v1.0.

import express from 'express';
import cors from 'cors';

import { repo } from './services/repo.js';
import {
  carModels, parts, neighborhoods, STARTING_CASH, getCarModel,
} from './services/catalog.js';
import {
  hashPassword, verifyPassword, signToken, publicPlayer,
  validateCredentials, authMiddleware,
} from './services/auth.js';
import {
  buyCar, sellCar, installPart, removePart, tuneCar, statsFor,
} from './services/garage.js';
import { moveTo, releaseFromImpound, repairCar } from './services/economy.js';
import { runPractice, leaderboard, greenDelayMs } from './services/race.js';
import { fail, errorHandler } from './utils/errors.js';

const app = express();
app.use(cors());
app.use(express.json({ limit: '256kb' }));

app.use((_req, res, next) => {
  res.set('X-Contract-Version', '1.0');
  next();
});

// Async route wrapper so a rejected promise reaches the error handler
// instead of hanging the request.
const r = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// ─────────────────────────────────────────────────────────────
// health + catalog (public)
// ─────────────────────────────────────────────────────────────

app.get('/health', (_req, res) =>
  res.json({ ok: true, contract: '1.0', cars: carModels.length, parts: parts.length }));

app.get('/catalog/cars', (_req, res) => res.json(carModels));
app.get('/catalog/parts', (_req, res) => res.json(parts));
app.get('/catalog/neighborhoods', (_req, res) => res.json(neighborhoods));
app.get('/catalog/tree', (_req, res) =>
  res.json({ intervalMs: 500, ambers: 3, greenDelayMs: greenDelayMs() }));

// ─────────────────────────────────────────────────────────────
// auth
// ─────────────────────────────────────────────────────────────

app.post('/auth/register', r(async (req, res) => {
  const { username, password } = req.body ?? {};
  validateCredentials(username, password);

  if (await repo.findPlayerByUsername(username))
    throw fail('USERNAME_TAKEN', 'That name is taken. Try another.');

  const player = await repo.createPlayer({
    username,
    passwordHash: await hashPassword(password),
    cash: STARTING_CASH,
  });

  res.json({ token: signToken(player), player: publicPlayer(player) });
}));

app.post('/auth/login', r(async (req, res) => {
  const { username, password } = req.body ?? {};
  if (!username || !password)
    throw fail('VALIDATION_FAILED', 'Enter a username and password.');

  const player = await repo.findPlayerByUsername(username);
  // Same message either way so the endpoint cannot be used to enumerate names.
  if (!player || !(await verifyPassword(password, player.passwordHash)))
    throw fail('UNAUTHORIZED', 'That username or password is incorrect.');

  await repo.updatePlayer(player.id, { lastSeenAt: new Date().toISOString() });
  res.json({ token: signToken(player), player: publicPlayer(player) });
}));

app.get('/auth/me', authMiddleware, r(async (req, res) => {
  const player = await repo.findPlayer(req.playerId);
  if (!player) throw fail('UNAUTHORIZED', 'Sign in to continue.');
  res.json({ player: publicPlayer(player) });
}));

// ─────────────────────────────────────────────────────────────
// player + garage
// ─────────────────────────────────────────────────────────────

app.use('/player', authMiddleware);
app.use('/car', authMiddleware);
app.use('/race', authMiddleware);

app.get('/player/garage', r(async (req, res) => {
  const cars = await repo.garageOf(req.playerId);
  res.json(cars.map((c) => ({ ...c, stats: statsFor(c) })));
}));

app.post('/player/car/buy', r(async (req, res) => {
  res.json(await buyCar(req.playerId, req.body?.modelId));
}));

app.post('/player/car/sell', r(async (req, res) => {
  res.json(await sellCar(req.playerId, req.body?.carId));
}));

app.post('/player/car/active', r(async (req, res) => {
  const car = await repo.findCar(req.body?.carId);
  if (!car || car.ownerId !== req.playerId) throw fail('NOT_FOUND', 'Car not found.');
  const player = await repo.updatePlayer(req.playerId, { activeCarId: car.id });
  res.json({ player: publicPlayer(player) });
}));

app.post('/player/move', r(async (req, res) => {
  res.json(await moveTo(req.playerId, req.body?.neighborhood));
}));

app.post('/player/impound/release', r(async (req, res) => {
  res.json(await releaseFromImpound(req.playerId, req.body?.carId));
}));

app.get('/player/races', r(async (req, res) => {
  res.json(await repo.racesOf(req.playerId, 20));
}));

// ─────────────────────────────────────────────────────────────
// car
// ─────────────────────────────────────────────────────────────

app.get('/car/:id/stats', r(async (req, res) => {
  const car = await repo.findCar(req.params.id);
  if (!car || car.ownerId !== req.playerId) throw fail('NOT_FOUND', 'Car not found.');
  res.json(statsFor(car));
}));

app.post('/car/:id/part/install', r(async (req, res) => {
  res.json(await installPart(req.playerId, req.params.id, req.body?.partId));
}));

app.post('/car/:id/part/remove', r(async (req, res) => {
  res.json(await removePart(req.playerId, req.params.id, req.body?.category));
}));

app.post('/car/:id/tune', r(async (req, res) => {
  res.json(await tuneCar(req.playerId, req.params.id, req.body?.tune ?? {}));
}));

app.post('/car/:id/dyno', r(async (req, res) => {
  const car = await repo.findCar(req.params.id);
  if (!car || car.ownerId !== req.playerId) throw fail('NOT_FOUND', 'Car not found.');
  const stats = statsFor(car);
  res.json({ dynoCurve: stats.dynoCurve, stats });
}));

app.post('/car/:id/repair', r(async (req, res) => {
  res.json(await repairCar(req.playerId, req.params.id));
}));

// ─────────────────────────────────────────────────────────────
// racing
// ─────────────────────────────────────────────────────────────

app.post('/race/practice', r(async (req, res) => {
  const { carId, input } = req.body ?? {};
  res.json(await runPractice(req.playerId, carId, input));
}));

app.get('/leaderboard', r(async (req, res) => {
  res.json(await leaderboard(req.query.class, Number(req.query.limit) || 25));
}));

// ─────────────────────────────────────────────────────────────

app.use((_req, res) =>
  res.status(404).json({ error: { code: 'NOT_FOUND', message: 'No such endpoint.' } }));

app.use(errorHandler);

const PORT = process.env.PORT || 3000;
if (process.env.NODE_ENV !== 'test') {
  app.listen(PORT, () => {
    console.log(`[api] contract v1.0 on http://localhost:${PORT}`);
    console.log(`[api] ${carModels.length} cars, ${parts.length} parts, ${neighborhoods.length} neighborhoods`);
  });
}

export default app;

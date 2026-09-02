// In-memory storage.
//
// The fallback when Supabase is not configured, so the test suite and a fresh
// checkout run with zero infrastructure. Everything here is lost on restart,
// which is why the server refuses to use it in production.
//
// repoSupabase.js implements the same interface against Postgres. Selection
// happens in repo.js; no route or service code knows which is in play.

import { randomUUID } from 'crypto';

const players = new Map();
const cars = new Map();
const races = [];
const byUsername = new Map();

const clone = (o) => (o == null ? o : JSON.parse(JSON.stringify(o)));

export const repoMemory = {
  async createPlayer(data) {
    const p = {
      id: randomUUID(),
      username: data.username,
      passwordHash: data.passwordHash,
      cash: data.cash,
      neighborhood: 'HARBOUR',
      streetCredit: 0,
      rank: 'Noob',
      totalRaces: 0,
      wins: 0,
      activeCarId: null,
      createdAt: new Date().toISOString(),
    };
    players.set(p.id, p);
    byUsername.set(p.username.toLowerCase(), p.id);
    return clone(p);
  },

  async findPlayerByUsername(username) {
    const id = byUsername.get(String(username).toLowerCase());
    return id ? clone(players.get(id)) : null;
  },

  async findPlayer(id) {
    return clone(players.get(id) ?? null);
  },

  async updatePlayer(id, patch) {
    const p = players.get(id);
    if (!p) return null;
    Object.assign(p, patch);
    return clone(p);
  },

  // Atomic wallet move. Returns the updated player, or null when the balance
  // would go negative — the caller decides what error that is.
  async adjustCash(id, delta) {
    const p = players.get(id);
    if (!p) return null;
    const next = p.cash + delta;
    if (next < 0) return null;
    p.cash = next;
    return clone(p);
  },

  async createCar(car) {
    const c = { ...car, id: randomUUID(), createdAt: new Date().toISOString() };
    cars.set(c.id, c);
    return clone(c);
  },

  async findCar(id) {
    return clone(cars.get(id) ?? null);
  },

  async updateCar(id, patch) {
    const c = cars.get(id);
    if (!c) return null;
    Object.assign(c, patch);
    return clone(c);
  },

  async deleteCar(id) {
    return cars.delete(id);
  },

  // Guarded write: applies the patch only while the guarded fields still hold
  // the values the caller based its decision on. A null return means the car
  // changed underneath — the caller unwinds whatever it already did.
  async updateCarIf(id, patch, guard) {
    const c = cars.get(id);
    if (!c) return null;
    for (const [k, v] of Object.entries(guard)) {
      if ((c[k] ?? null) !== v) return null;
    }
    Object.assign(c, patch);
    return clone(c);
  },

  async garageOf(ownerId) {
    return [...cars.values()].filter((c) => c.ownerId === ownerId).map(clone);
  },

  async countCars(ownerId) {
    let n = 0;
    for (const c of cars.values()) if (c.ownerId === ownerId) n++;
    return n;
  },

  async recordRace(race) {
    const r = { ...race, id: randomUUID(), createdAt: new Date().toISOString() };
    races.push(r);
    return clone(r);
  },

  async racesOf(playerId, limit = 20) {
    return races
      .filter((r) => r.player1Id === playerId || r.player2Id === playerId)
      .slice(-limit)
      .reverse()
      .map(clone);
  },

  async leaderboard(carClass, limit = 25) {
    const rows = [];
    for (const c of cars.values()) {
      if (c.bestEt == null) continue;
      const owner = players.get(c.ownerId);
      if (!owner) continue;
      rows.push({
        playerId: owner.id,
        username: owner.username,
        carId: c.id,
        carClass: c.carClass,
        bestEt: c.bestEt,
        bestTs: c.bestTs,
      });
    }
    return rows
      .filter((r) => !carClass || r.carClass === carClass)
      .sort((a, b) => a.bestEt - b.bestEt)
      .slice(0, limit);
  },

  // Test helper only
  async _reset() {
    players.clear(); cars.clear(); byUsername.clear(); races.length = 0;
  },
};

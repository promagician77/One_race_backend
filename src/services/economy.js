// Neighborhoods, moving, and impound. The economy gates that make progression
// feel earned rather than granted.

import { repo } from './repo.js';
import { getNeighborhood, hoodRank, parkingLimit, impoundConfig } from './catalog.js';
import { fail } from '../utils/errors.js';

export async function moveTo(playerId, neighborhoodId) {
  const player = await repo.findPlayer(playerId);
  if (!player) throw fail('UNAUTHORIZED', 'Sign in to continue.');
  const target = getNeighborhood(neighborhoodId);
  if (!target) throw fail('NOT_FOUND', 'That neighborhood does not exist.');

  const currentRank = hoodRank(player.neighborhood);
  if (target.rank === currentRank)
    throw fail('VALIDATION_FAILED', 'You already live here.');

  const movingUp = target.rank > currentRank;

  // Payment first: nothing about the fleet changes until the move is paid
  // for, so a failed debit cannot leave cars released for free.
  if (movingUp) {
    const paid = await repo.adjustCash(playerId, -target.moveInCost);
    if (!paid)
      throw fail('INSUFFICIENT_FUNDS', `You need $${target.moveInCost.toLocaleString()} to move in.`);
  }

  const cars = await repo.garageOf(playerId);
  const limit = parkingLimit(neighborhoodId);

  // Moving down seizes anything over the new limit. Oldest cars stay —
  // the player keeps what they have had longest. `impounded` counts only
  // cars newly seized by THIS move; ones already in the impound stay there
  // and are not re-announced.
  let impounded = 0;
  if (cars.length > limit) {
    const sorted = [...cars].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    for (let i = 0; i < sorted.length; i++) {
      const shouldImpound = i >= limit;
      if (shouldImpound !== sorted[i].impounded) {
        await repo.updateCar(sorted[i].id, { impounded: shouldImpound });
        if (shouldImpound) impounded++;
      }
    }
  } else {
    for (const c of cars) {
      if (c.impounded) await repo.updateCar(c.id, { impounded: false });
    }
  }

  const updated = await repo.updatePlayer(playerId, { neighborhood: neighborhoodId });

  return { player: updated, impounded, cost: movingUp ? target.moveInCost : 0 };
}

export async function releaseFromImpound(playerId, carId) {
  const player = await repo.findPlayer(playerId);
  const car = await repo.findCar(carId);
  if (!car || car.ownerId !== playerId) throw fail('NOT_FOUND', 'Car not found.');
  if (!car.impounded) throw fail('VALIDATION_FAILED', 'That car is not impounded.');

  const owned = await repo.garageOf(playerId);
  const free = parkingLimit(player.neighborhood) - owned.filter((c) => !c.impounded).length;
  if (free <= 0) throw fail('NO_PARKING_SPACE', 'No space at home for this car.');

  const fee = impoundConfig.feePerCar;
  const paid = await repo.adjustCash(playerId, -fee);
  if (!paid) throw fail('INSUFFICIENT_FUNDS', `Release costs $${fee}.`);

  // Guarded on the car still being impounded, so a doubled request pays the
  // fee once — the loser's money goes straight back.
  let released;
  try {
    released = await repo.updateCarIf(carId, { impounded: false }, { impounded: true });
  } catch (e) {
    await repo.adjustCash(playerId, fee);
    throw e;
  }
  if (!released) {
    await repo.adjustCash(playerId, fee);
    throw fail('VALIDATION_FAILED', 'That car is not impounded.');
  }
  return { cash: paid.cash, fee, car: released };
}

export async function repairCar(playerId, carId) {
  const player = await repo.findPlayer(playerId);
  const car = await repo.findCar(carId);
  if (!car || car.ownerId !== playerId) throw fail('NOT_FOUND', 'Car not found.');
  if (car.engineHealth >= 100) throw fail('VALIDATION_FAILED', 'This engine is already healthy.');

  const cost = Math.round((100 - car.engineHealth) * 45);
  const paid = await repo.adjustCash(playerId, -cost);
  if (!paid)
    throw fail('INSUFFICIENT_FUNDS', `A rebuild costs $${cost.toLocaleString()}.`);

  // Guarded on the health the price was quoted from: a doubled request
  // rebuilds once and refunds the second payment.
  let rebuilt;
  try {
    rebuilt = await repo.updateCarIf(carId,
      { engineHealth: 100, stressAccum: 0, passesSinceRebuild: 0 },
      { engineHealth: car.engineHealth });
  } catch (e) {
    await repo.adjustCash(playerId, cost);
    throw e;
  }
  if (!rebuilt) {
    await repo.adjustCash(playerId, cost);
    throw fail('VALIDATION_FAILED', 'This engine is already healthy.');
  }
  return { cash: paid.cash, cost };
}

// Neighborhoods, moving, and impound. The economy gates that make progression
// feel earned rather than granted.

import { repo } from './repo.js';
import { getNeighborhood, hoodRank, parkingLimit, impoundConfig } from './catalog.js';
import { fail } from '../utils/errors.js';

export async function moveTo(playerId, neighborhoodId) {
  const player = await repo.findPlayer(playerId);
  const target = getNeighborhood(neighborhoodId);
  if (!target) throw fail('NOT_FOUND', 'That neighborhood does not exist.');

  const currentRank = hoodRank(player.neighborhood);
  if (target.rank === currentRank)
    throw fail('VALIDATION_FAILED', 'You already live here.');

  const movingUp = target.rank > currentRank;

  if (movingUp && player.cash < target.moveInCost)
    throw fail('INSUFFICIENT_FUNDS', `You need $${target.moveInCost.toLocaleString()} to move in.`);

  const cars = await repo.garageOf(playerId);
  const limit = parkingLimit(neighborhoodId);

  // Moving down seizes anything over the new limit. Oldest cars stay —
  // the player keeps what they have had longest.
  let impounded = 0;
  if (cars.length > limit) {
    const sorted = [...cars].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    for (let i = 0; i < sorted.length; i++) {
      const shouldImpound = i >= limit;
      if (shouldImpound !== sorted[i].impounded) {
        await repo.updateCar(sorted[i].id, { impounded: shouldImpound });
      }
      if (shouldImpound) impounded++;
    }
  } else {
    for (const c of cars) {
      if (c.impounded) await repo.updateCar(c.id, { impounded: false });
    }
  }

  const updated = await repo.updatePlayer(playerId, {
    neighborhood: neighborhoodId,
    cash: movingUp ? player.cash - target.moveInCost : player.cash,
  });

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
  if (player.cash < fee) throw fail('INSUFFICIENT_FUNDS', `Release costs $${fee}.`);

  await repo.updateCar(carId, { impounded: false });
  const updated = await repo.updatePlayer(playerId, { cash: player.cash - fee });
  return { cash: updated.cash, fee };
}

export async function repairCar(playerId, carId) {
  const player = await repo.findPlayer(playerId);
  const car = await repo.findCar(carId);
  if (!car || car.ownerId !== playerId) throw fail('NOT_FOUND', 'Car not found.');
  if (car.engineHealth >= 100) throw fail('VALIDATION_FAILED', 'This engine is already healthy.');

  const cost = Math.round((100 - car.engineHealth) * 45);
  if (player.cash < cost)
    throw fail('INSUFFICIENT_FUNDS', `A rebuild costs $${cost.toLocaleString()}.`);

  await repo.updateCar(carId, { engineHealth: 100, stressAccum: 0, passesSinceRebuild: 0 });
  const updated = await repo.updatePlayer(playerId, { cash: player.cash - cost });
  return { cash: updated.cash, cost };
}

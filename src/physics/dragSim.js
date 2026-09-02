const TICK_HZ = 60;
const DT = 1 / TICK_HZ;
const G = 32.174;                 // ft/s^2
const AIR_DENSITY = 0.00237;      // slugs/ft^3 at sea level
const QUARTER_MILE = 1320;        // ft
const MAX_SIM_SECONDS = 30;       // bail-out for a car that cannot move

const CHECKPOINTS = [60, 330, 660, 1000, 1320];

// Drivetrain losses. Manual boxes lose less than autos; we model one number.
const DRIVETRAIN_EFF = 0.88;

// Rolling resistance coefficient
const CRR = 0.015;

// Frontal area estimate by class (ft^2)
const FRONTAL_AREA = {
  IMPORT: 20.0,
  SPORT: 19.5,
  MUSCLE: 21.5,
  TRUCK: 26.0,
  EXOTIC: 19.0,
};

// Base drag coefficient by class before body parts modify it
const BASE_CD = {
  IMPORT: 0.32,
  SPORT: 0.31,
  MUSCLE: 0.36,
  TRUCK: 0.44,
  EXOTIC: 0.30,
};

// Static weight on the driven axle, and how much transfers under load
const STATIC_REAR_BIAS = 0.50;
const CG_HEIGHT_FT = 1.85;
const WHEELBASE_FT = 8.8;
const MAX_TRANSFER = 0.42;      // a hard launch can put ~92% on the rear

// Shift takes time. Power is cut for this long on every gear change.
const SHIFT_DELAY_S = 0.12;

// Coefficient of friction for a stock street tire. Tire parts scale this.
const BASE_MU = 0.95;

// Tire radius in feet, before pressure adjustment
const BASE_TIRE_RADIUS = 1.05;

// ─────────────────────────────────────────────────────────────
// PART AGGREGATION
// ─────────────────────────────────────────────────────────────

/**
 * Roll a car's installed parts into a single spec the simulator can use.
 * This is also what the dyno and the stats endpoint call.
 *
 * `condition` is the car's physical state: engineHealth scales power down
 * (a hurt engine is down on compression and up on blow-by), and stressAccum
 * feeds the risk model so a tired engine fails sooner.
 */
export function computeCarSpec(model, installedParts, tune, condition = {}) {
  let hp = model.baseHp;
  let torque = model.baseTorque;
  let weight = model.baseWeight;
  let grip = 1.0;
  let dragMult = 1.0;
  let boostPsi = 0;
  let stress = 1.0;

  // Air system: intake and exhaust supply, engine and turbo raise demand.
  let intakeFlow = 0;
  let exhaustFlow = 0;
  let turboFlow = 0;
  let engineAirMod = 0;

  let nitrousHp = 0;
  let nitrousDuration = 0;

  for (const part of installedParts) {
    if (!part) continue;

    hp += part.hpMod || 0;
    torque += part.torqueMod || 0;
    weight += part.weightMod || 0;
    grip *= part.gripMod ?? 1.0;
    dragMult *= part.dragMod ?? 1.0;
    boostPsi += part.boostPsi || 0;
    stress *= part.stressMod ?? 1.0;

    switch (part.category) {
      case 'INTAKE':
        intakeFlow += part.airFlow || 0;
        break;
      case 'EXHAUST':
        exhaustFlow += part.airFlow || 0;
        break;
      case 'TURBO':
        turboFlow += part.airFlow || 0;
        break;
      case 'ENGINE':
        engineAirMod += part.airFlow || 0;
        break;
      case 'NITROUS':
        nitrousHp = part.nitrousHp || 0;
        nitrousDuration = part.nitrousDuration || 0;
        break;
    }
  }

  // A car with no intake or exhaust still breathes — badly.
  const STOCK_FLOW = model.baseAirNeed * 0.85;
  if (intakeFlow === 0) intakeFlow = STOCK_FLOW;
  if (exhaustFlow === 0) exhaustFlow = STOCK_FLOW;

  const flow = computeFlowSync(model, {
    intakeFlow,
    exhaustFlow,
    turboFlow,
    engineAirMod,
    boostPsi,
  });

  // Parts advertise an HP gain, but the simulator integrates torque — so an
  // intake that only carried hpMod would do literally nothing. Convert the
  // advertised HP into the torque it implies at the power peak and fold it in.
  // hp = torque * rpm / 5252, so torque = hp * 5252 / rpm.
  const peakHpRpm = model.redline * 0.85;
  torque += (hp - model.baseHp) * 5252 / peakHpRpm;

  const afrMult = afrMultiplier(tune.afr);
  const compMult = compressionMultiplier(tune.compression);

  const engineHealth = clamp(condition.engineHealth ?? 100, 0, 100);
  const wear = clamp(condition.stressAccum ?? 0, 0, 100);
  const healthMult = 1 - (100 - engineHealth) * 0.003;

  const totalMult = flow.syncMultiplier * afrMult * compMult * healthMult;

  const risk = computeRisk({
    stress,
    boostPsi,
    compression: tune.compression,
    afr: tune.afr,
    syncRatio: flow.ratio,
    wear,
  });

  return {
    class: model.class,
    weight,
    peakHp: Math.round(hp * totalMult),
    peakTorque: Math.round(torque * totalMult),
    rawHp: hp,
    rawTorque: torque,
    redline: model.redline,
    gearCount: model.gearCount,
    grip,
    dragCd: (BASE_CD[model.class] ?? 0.33) * dragMult,
    frontalArea: FRONTAL_AREA[model.class] ?? 20.0,
    boostPsi,
    nitrousHp,
    nitrousDuration,
    engineHealth,
    multipliers: {
      sync: flow.syncMultiplier,
      afr: afrMult,
      compression: compMult,
      health: round3(healthMult),
    },
    flow,
    risk,
  };
}

/**
 * The flow-sync model. This is the skill expression of the tuning game:
 * the intake and exhaust must MATCH what the engine wants. Bolting on the
 * biggest intake without matching the exhaust makes the car slower.
 */
export function computeFlowSync(model, { intakeFlow, exhaustFlow, turboFlow, engineAirMod, boostPsi }) {
  const boostRatio = 1 + boostPsi / 14.7;

  // What the engine demands. Internals raise its appetite; boost raises it
  // again because a pressurized engine ingests proportionally more air.
  const engineAirNeed = model.baseAirNeed * (1 + engineAirMod / 100) * boostRatio;

  // What the path can actually deliver. The air system is a chain in series,
  // so the narrowest component caps the whole thing — a race header behind a
  // stock airbox buys you nothing, and a big turbo cannot pull more through
  // an intake than the intake can flow.
  const chain = [intakeFlow, exhaustFlow];
  if (boostPsi > 0 && turboFlow > 0) chain.push(turboFlow);
  const systemAirFlow = Math.min(...chain);

  const ratio = systemAirFlow / engineAirNeed;

  let syncMultiplier;
  if (ratio < 0.85) {
    // Starved. The engine wants more than the path can give.
    syncMultiplier = 0.70 + (ratio / 0.85) * 0.25;
  } else if (ratio <= 1.10) {
    // The band. Peaks at 1.15 when supply exactly meets demand.
    syncMultiplier = 0.95 + (1 - Math.abs(ratio - 1)) * 0.20;
  } else {
    // Over-flowed. Intake velocity drops and low-end torque goes with it.
    syncMultiplier = Math.max(0.80, 1.15 - (ratio - 1.10) * 0.30);
  }

  // 0-100 for the UI. 100 means perfectly matched.
  const syncScore = Math.max(0, Math.round(100 - Math.abs(1 - ratio) * 120));

  return {
    engineAirNeed: Math.round(engineAirNeed),
    systemAirFlow: Math.round(systemAirFlow),
    ratio: round3(ratio),
    syncScore,
    syncMultiplier: round3(syncMultiplier),
  };
}

/**
 * Air-fuel ratio. 12.5:1 is the safe power peak, but power keeps building
 * as the mixture leans past it — a hotter, faster burn — right up to about
 * 13.6, and only then falls off a cliff. The risk model starts charging at
 * 13.0, so the last few percent of power are never free. Rich just wastes
 * fuel and washes the bore: slower, but harmless.
 */
export function afrMultiplier(afr) {
  const SAFE_PEAK = 12.5;
  const LEAN_EDGE = 13.6;
  if (afr <= SAFE_PEAK) {
    return Math.max(0.75, 1.0 - (SAFE_PEAK - afr) * 0.030);
  }
  if (afr <= LEAN_EDGE) {
    return 1.0 + (afr - SAFE_PEAK) * 0.028;
  }
  const atEdge = 1.0 + (LEAN_EDGE - SAFE_PEAK) * 0.028;
  return Math.max(0.70, atEdge - (afr - LEAN_EDGE) * 0.075);
}

/**
 * Compression ratio. More is more power, until it isn't — and on boost it
 * becomes a liability fast. The power curve rewards it; the risk model
 * punishes it.
 */
export function compressionMultiplier(compression) {
  const BASE = 9.5;
  return 1.0 + (compression - BASE) * 0.022;
}

/**
 * How close the tune is to letting go. Drives the damage roll after a pass.
 * `wear` is the car's accumulated stress (0-100): every hard pass leaves a
 * little behind, and a tired engine lets go under a tune a fresh one shrugs
 * off. Rebuilding resets it.
 */
export function computeRisk({ stress, boostPsi, compression, afr, syncRatio, wear = 0 }) {
  let risk = 0;

  // Accumulated fatigue from previous passes
  risk += Math.max(0, Math.min(100, wear)) * 0.2;

  // Parts that inherently stress the engine
  risk += (stress - 1.0) * 45;

  // Boost
  risk += boostPsi * 1.4;

  // High compression is fine NA, dangerous on boost
  const compOver = Math.max(0, compression - 10.0);
  risk += compOver * 4 + compOver * boostPsi * 0.6;

  // Lean is what actually kills engines — detonation and exhaust gas temp.
  // Rich is wasteful but safe, so it carries no risk.
  if (afr > 13.0) risk += (afr - 13.0) * 16;

  // A starved engine runs hot. Over-flowing is inefficient but not dangerous.
  if (syncRatio < 0.85) risk += (0.85 - syncRatio) * 40;

  risk = Math.max(0, Math.min(100, risk));

  let label = 'SAFE';
  if (risk >= 75) label = 'EXTREME';
  else if (risk >= 50) label = 'HIGH';
  else if (risk >= 25) label = 'MODERATE';

  // Damage chance is non-linear — safe tunes are genuinely safe
  const damageChancePerPass =
    risk < 25 ? 0 : round3(Math.pow((risk - 25) / 75, 2.2) * 0.45);

  return { riskLevel: Math.round(risk), riskLabel: label, damageChancePerPass };
}

// ─────────────────────────────────────────────────────────────
// TORQUE CURVE
// ─────────────────────────────────────────────────────────────

/**
 * Normalized torque curve. Peaks around 62% of redline and falls off at
 * both ends — a hump, not a plateau. Boost flattens and broadens it.
 */
function torqueAtRpm(spec, rpm) {
  if (rpm < 500) return 0;

  const x = rpm / spec.redline;
  const peakAt = spec.boostPsi > 0 ? 0.55 : 0.62;
  const breadth = spec.boostPsi > 0 ? 2.2 : 2.9;

  // Parabola around the peak, clamped so the tails stay positive
  let f = 1 - breadth * Math.pow(x - peakAt, 2);

  // Soft cut below idle and past redline
  if (x < 0.15) f *= x / 0.15;
  if (x > 1.0) f *= Math.max(0, 1 - (x - 1.0) * 3);

  return spec.peakTorque * Math.max(0, f);
}

/**
 * Dyno curve for the tuning screen. Runs the torque model across the range.
 */
export function dynoCurve(spec, step = 250) {
  const points = [];
  for (let rpm = 1000; rpm <= spec.redline; rpm += step) {
    const tq = torqueAtRpm(spec, rpm);
    points.push({
      rpm,
      torque: Math.round(tq),
      hp: Math.round((tq * rpm) / 5252),
    });
  }
  return points;
}

// ─────────────────────────────────────────────────────────────
// SIMULATION
// ─────────────────────────────────────────────────────────────

/**
 * Run a full quarter-mile pass.
 *
 * @param spec       output of computeCarSpec
 * @param tune       TuneSettings
 * @param inputs     { rt, throttleEvents, shiftEvents, nitrousAt }
 * @param opts       { captureTrace }
 */
export function simulatePass(spec, tune, inputs = {}, opts = {}) {
  const captureTrace = opts.captureTrace !== false;

  const mass = spec.weight / G;                       // slugs
  const tireRadius = tireRadiusFor(tune.tirePressure);
  const gearRatios = tune.gearRatios.slice(0, spec.gearCount);
  const finalDrive = tune.finalDrive;

  // Clutch release: fast release launches harder but spins the tires.
  // Slow release is gentler and more consistent.
  const clutch = clamp(tune.clutchRelease ?? 0.5, 0, 1);

  let t = 0;
  let distance = 0;
  let velocity = 0;                                    // ft/s
  let gear = 1;
  let shiftUntil = -1;
  let nitrousUntil = -1;
  let nitrousFired = false;

  const splits = {};
  const trace = [];
  let peakWheelspin = 0;
  let peakVelocity = 0;
  let to100Kmh = null;                                // 100 km/h = 91.134 ft/s

  const shiftEvents = (inputs.shiftEvents || []).slice().sort((a, b) => a.t - b.t);
  let nextShiftIdx = 0;

  const autoShift = shiftEvents.length === 0;

  while (distance < QUARTER_MILE && t < MAX_SIM_SECONDS) {
    const shifting = t < shiftUntil;

    // Engine RPM from road speed through the driveline. At a standstill we
    // hold launch RPM — that's the driver sitting on the converter/clutch.
    // Engine RPM from road speed. Off the line the driver is slipping the
    // clutch at launch RPM, so blend out of it rather than cutting over —
    // a hard switch produced a visible RPM dip in the first few feet.
    const gearedRpm =
      (velocity * 60 * gearRatios[gear - 1] * finalDrive) / (2 * Math.PI * tireRadius);
    let rpm;
    if (gear === 1 && gearedRpm < tune.launchRpm) {
      const blend = clamp(velocity / 12, 0, 1);
      rpm = tune.launchRpm * (1 - blend) + gearedRpm * blend;
      rpm = Math.max(rpm, gearedRpm);
    } else {
      rpm = gearedRpm;
    }
    rpm = clamp(rpm, 800, spec.redline * 1.05);

    // Throttle. Default to full unless the player lifted.
    const throttle = throttleAt(inputs.throttleEvents, t);

    // Torque at the crank
    let engineTorque = shifting ? 0 : torqueAtRpm(spec, rpm) * throttle;

    // Nitrous
    if (!nitrousFired && tune.nitrousPoint > 0 && distance >= tune.nitrousPoint) {
      nitrousFired = true;
      nitrousUntil = t + spec.nitrousDuration;
    }
    const onNitrous = t < nitrousUntil && spec.nitrousHp > 0;
    if (onNitrous && !shifting) {
      // Convert the HP shot to torque at current RPM
      engineTorque += (spec.nitrousHp * 5252) / Math.max(rpm, 1500);
    }

    // Torque at the wheels, then force
    const wheelTorque = engineTorque * gearRatios[gear - 1] * finalDrive * DRIVETRAIN_EFF;
    let driveForce = wheelTorque / tireRadius;

    // Traction. Weight transfer loads the driven axle under acceleration.
    // Transfer is driven by the force actually delivered, not the force
    // demanded — otherwise a car that cannot hook gets phantom rear grip.
    const demandG = (driveForce / mass) / G;
    const transfer = clamp(demandG * (CG_HEIGHT_FT / WHEELBASE_FT), 0, MAX_TRANSFER);
    const rearLoad = spec.weight * (STATIC_REAR_BIAS + transfer);

    // Effective friction. A harsh clutch dump early in the run overwhelms
    // the tire; grip recovers as the car gets moving.
    const launchPenalty = velocity < 30 ? clutch * 0.22 * (1 - velocity / 30) : 0;
    const mu = spec.grip * BASE_MU * (1 - launchPenalty);
    const tractionLimit = mu * rearLoad;

    let wheelspin = false;
    if (driveForce > tractionLimit) {
      wheelspin = true;
      const excess = driveForce / tractionLimit;
      peakWheelspin = Math.max(peakWheelspin, excess);
      // A tire at the limit delivers the limit. Past it, the contact patch
      // starts sliding and mu falls toward kinetic — asymptotic, not a cliff.
      const slipLoss = 1 - Math.min(0.22, (excess - 1) * 0.11);
      driveForce = tractionLimit * slipLoss;
    }

    // Resistance
    const dragForce =
      0.5 * AIR_DENSITY * spec.dragCd * spec.frontalArea * velocity * velocity;
    const rollingForce = CRR * spec.weight;

    const netForce = driveForce - dragForce - rollingForce;
    const accel = netForce / mass;

    velocity = Math.max(0, velocity + accel * DT);
    distance += velocity * DT;
    t += DT;

    peakVelocity = Math.max(peakVelocity, velocity);
    if (to100Kmh === null && velocity >= 91.134) to100Kmh = round3(t);

    // Shifting. Checked against the clock, not the stale flag read at the
    // top of the tick — t has advanced since, and the stale flag shaved a
    // tick off every declared shift delay.
    if (t >= shiftUntil && gear < spec.gearCount) {
      let shouldShift = false;
      if (autoShift) {
        const target = tune.shiftPoints[gear - 1] ?? spec.redline * 0.92;
        shouldShift = rpm >= target;
      } else if (nextShiftIdx < shiftEvents.length && t >= shiftEvents[nextShiftIdx].t) {
        shouldShift = true;
        nextShiftIdx++;
      }
      if (shouldShift) {
        gear++;
        shiftUntil = t + SHIFT_DELAY_S;
      }
    }

    // Checkpoints
    for (const cp of CHECKPOINTS) {
      if (splits[cp] === undefined && distance >= cp) {
        splits[cp] = round3(t);
      }
    }

    if (captureTrace && trace.length < TICK_HZ * MAX_SIM_SECONDS) {
      trace.push({
        t: round3(t),
        distance: round1(distance),
        speed: round1(fpsToMph(velocity)),
        rpm: Math.round(rpm),
        gear,
        boost: onNitrous ? spec.boostPsi : Math.round(spec.boostPsi * Math.min(1, rpm / (spec.redline * 0.6))),
        wheelSpin: wheelspin,
      });
    }
  }

  const finished = distance >= QUARTER_MILE;
  const et = finished ? (splits[1320] ?? round3(t)) : null;
  const ts = finished ? round1(fpsToMph(velocity)) : null;

  return {
    finished,
    et,
    ts,
    sixtyFt: splits[60] ?? null,
    threeThirty: splits[330] ?? null,
    sixSixty: splits[660] ?? null,
    thousand: splits[1000] ?? null,
    topSpeedMph: round1(fpsToMph(peakVelocity)),
    zeroToHundredKmh: to100Kmh,
    peakWheelspin: round3(peakWheelspin),
    trace: captureTrace ? trace : [],
  };
}

/**
 * Full race result for one lane, including reaction time and damage roll.
 */
export function runLane({ playerId, carId, spec, tune, input, greenAt, rng }) {
  const launchDelta = (input.launchAt - greenAt) / 1000;
  const redLight = launchDelta < 0;

  const pass = simulatePass(spec, tune, input, { captureTrace: true });

  // Red light is an automatic loss but the pass still runs — players want
  // to see the number they would have run.
  const damaged = !redLight && rollDamage(spec.risk, rng);

  return {
    playerId,
    carId,
    rt: round3(launchDelta),
    redLight,
    sixtyFt: pass.sixtyFt,
    threeThirty: pass.threeThirty,
    sixSixty: pass.sixSixty,
    thousand: pass.thousand,
    et: pass.et,
    ts: pass.ts,
    damaged,
    trace: pass.trace,
  };
}

function rollDamage(risk, rng = Math.random) {
  if (!risk || risk.damageChancePerPass <= 0) return false;
  return rng() < risk.damageChancePerPass;
}

// ─────────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────────

function throttleAt(events, t) {
  if (!events || events.length === 0) return 1.0;
  let value = 1.0;
  for (const e of events) {
    if (e.t <= t) value = clamp(e.value, 0, 1);
    else break;
  }
  return value;
}

function tireRadiusFor(psi) {
  // Lower pressure grows the sidewall slightly and wrinkles the tire —
  // both real effects drag racers use. Modeled as a small radius change.
  const delta = (32 - clamp(psi ?? 32, 12, 40)) * 0.004;
  return BASE_TIRE_RADIUS + delta;
}

const fpsToMph = (fps) => fps * 0.681818;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const round1 = (v) => Math.round(v * 10) / 10;
const round3 = (v) => Math.round(v * 1000) / 1000;

export const __internals = { torqueAtRpm, throttleAt, tireRadiusFor, TICK_HZ, DT };

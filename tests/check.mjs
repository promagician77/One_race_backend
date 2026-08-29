import { computeCarSpec, simulatePass, dynoCurve, computeFlowSync } from '../src/physics/dragSim.js';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
const DATA = join(dirname(fileURLToPath(import.meta.url)), '../../client/data');

const cars = JSON.parse(readFileSync(join(DATA,'car_models.json'),'utf8')).models;
const parts = JSON.parse(readFileSync(join(DATA,'parts.json'),'utf8')).parts;
const P = id => parts.find(p=>p.id===id);

const baseTune = (m) => ({
  gearRatios:[3.30,2.10,1.50,1.15,0.92,0.76].slice(0,m.gearCount),
  finalDrive:4.10, launchRpm:Math.round(m.redline*0.45),
  shiftPoints:Array(m.gearCount-1).fill(Math.round(m.redline*0.92)),
  tirePressure:32, clutchRelease:0.5, afr:14.7, compression:9.5, nitrousPoint:0,
});

console.log('=== STOCK CARS (no parts) ===');
console.log('Car'.padEnd(16), 'HP'.padStart(5), 'lbs'.padStart(6), '60ft'.padStart(7), 'ET'.padStart(8), 'TS'.padStart(7));
for (const m of cars) {
  const t = baseTune(m);
  const spec = computeCarSpec(m, [], t);
  const r = simulatePass(spec, t, {}, {captureTrace:false});
  console.log(
    m.name.padEnd(16),
    String(spec.peakHp).padStart(5),
    String(spec.weight).padStart(6),
    String(r.sixtyFt ?? '-').padStart(7),
    String(r.et ?? 'DNF').padStart(8),
    String(r.ts ?? '-').padStart(7)
  );
}

console.log('\n=== REAL-WORLD SANITY ===');
console.log('Expected ballparks for stock street cars:');
console.log('  ~105hp econobox   : 17-19s @ 75-80mph');
console.log('  ~285hp muscle     : 13.5-14.5s @ 98-103mph');
console.log('  ~560hp exotic     : 11.0-11.8s @ 122-128mph');
console.log('  ~780hp hypercar   : 10.0-10.8s @ 135-145mph');

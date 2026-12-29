'use strict';
/** Synthetic drive for demo mode: a loop of pulls, braking and cornering. */
class Demo {
    constructor() { this.t0 = Date.now(); }
    sample() {
        const t = (Date.now() - this.t0) / 1000;
        const cyc = t % 24;                                   // 24 s lap
        const pull = cyc < 9 ? cyc / 9 : cyc < 12 ? 1 - (cyc - 9) / 3 : 0.25 + 0.15 * Math.sin(cyc);
        const gear = Math.floor((cyc < 9 ? cyc : 9) / 2.2) % 4;
        const rpm = 1500 + ((pull * 4 + gear * 0.7) % 1) * 5600 * Math.max(0.4, pull);
        const corner = Math.sin(t / 3.1);
        const warm = Math.min(1, t / 240);
        return {
            rpm, speed: 40 + pull * 160 + 10 * Math.sin(t / 5),
            battery: 14.1 + 0.1 * Math.sin(t / 5), soc: 82, soh: 91, fuelQ: 97 + 0.3 * Math.sin(t / 9),
            gear: gear + 1, gearMode: pull > 0.9 ? 'S' : 'D',
            // synthetic TPMS / RDC sensor details, so the Chassis page can be previewed without the car.
            // No diagnostic polling is done in demo mode: these ids / battery life percentages are fixed.
            tpms: {
                FL: { sensorId: 0x51A6B922, idText: '51A6B922', batteryLife: { text: '100%', level: 'ok', pct: 100, raw: 10, available: true }, battery: { text: 'OK', level: 'ok', pct: null, raw: 0x11, available: true }, state: 'OK', comm: 'OK' },
                FR: { sensorId: 0x51A69169, idText: '51A69169', batteryLife: { text: '20%', level: 'low', pct: 20, raw: 2, available: true }, battery: { text: '20%', level: 'low', pct: 20, raw: 0x02, available: true }, state: 'LOW', comm: 'OK' },
                RL: { sensorId: 0x51A6D248, idText: '51A6D248', batteryLife: { text: '10%', level: 'critical', pct: 10, raw: 1, available: true }, battery: { text: '\u226410%', level: 'critical', pct: null, raw: 0x01, available: true }, state: 'CRITICAL', comm: 'OK' },
                RR: { sensorId: 0x51A6D249, idText: null, batteryLife: { text: null, level: 'unavailable', pct: null, raw: null, available: false }, battery: { text: null, level: 'unavailable', pct: null, raw: 0xFF, available: false }, state: 'NO COMMUNICATION', comm: 'NO COMMUNICATION' },
            },
            tFL: 55 + 30 * warm + 6 * Math.abs(corner), tFR: 57 + 30 * warm + 4 * Math.abs(corner),
            tRL: 60 + 35 * warm + 8 * pull, tRR: 61 + 36 * warm + 8 * pull,
            pFL: 2.3 + 0.25 * warm, pFR: 2.3 + 0.24 * warm, pRL: 2.45 + 0.3 * warm, pRR: 2.1 + 0.28 * warm,
            ptFL: 2.5, ptFR: 2.5, ptRL: 2.7, ptRR: 2.7,
        };
    }
}
module.exports = Demo;

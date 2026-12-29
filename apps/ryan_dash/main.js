'use strict';
/**
 * Ryan Dash - one page: tyre pressures with their sensors, the gear, the battery (voltage, charge, health) and fuel quality.
 * Cut down from M Vitals (car_vitals, MIT): its other pages are gone, with everything they asked the car for.
 *
 * The engine unit and the DSC are asked only while the page is on screen, with the engine running or the
 * ignition on (pollDash). The rest comes from signals the car sends by itself (app.json "signals").
 * With no car attached demo data can drive the page; a DEMO badge is drawn whenever it does.
 */
const fs = require('fs');
const path = require('path');
const mgu = require('./kit/mgu');
const { Program } = require('./program');
const { withAlpha } = require('./kit/canvas');
const G = require('./kit/gauges');
const Demo = require('./demo');
const { GearGuess, selectionOf } = require('./kit/car');
const { Diag } = require('./kit/diag');
const { DidReader } = require('./kit/dids');
const { Tpms } = require('./tpms');
const { watchCondition } = require('./kit/condition');

const W = 1600, H = 520;
const HIST_SEC = 300;
const GEAR_COUNT = 8;      // the 8-speed automatic; a higher gear adds its bar
/*
 * Plausible ranges (deg C / bar). A value outside is the car's "no data" marker or a field this
 * car fills differently (a tyre at 255 deg C, a pressure of 0): shown as no data, never drawn.
 */
const TYRE_T = [-40, 150], TYRE_P = [0.5, 6], TYRE_PT = [1, 6];
const RANGE = {
    rpm: [0, 12000], tFL: TYRE_T, tFR: TYRE_T, tRL: TYRE_T, tRR: TYRE_T,
    pFL: TYRE_P, pFR: TYRE_P, pRL: TYRE_P, pRR: TYRE_P, ptFL: TYRE_PT, ptFR: TYRE_PT, ptRL: TYRE_PT, ptRR: TYRE_PT,
};

/**
 * Pressure units (values arrive in bar): [factor from bar, label, -, -, decimals].
 * kPa reads in whole numbers like psi (1 bar = 100 kPa = 14.5038 psi).
 */
const PRESS = { bar: [1, 'bar', 2, 1, 1], psi: [14.5038, 'psi', 1, 0, 0], kpa: [100, 'kPa', 0, 0, 0] };
/** Remembered per car: whether it has sent real tyre temperatures (the "Auto" setting shows them only then). */
const GROUP = { tFL: 'tyreTemp', tFR: 'tyreTemp', tRL: 'tyreTemp', tRR: 'tyreTemp' };
// gearbox enum: names or wire numbers (G1 = 3 ... G10 = 12, R = 1, N_OR_P = 2), as in kit/car.js
const GEARS = { G1: 1, G2: 2, G3: 3, G4: 4, G5: 5, G6: 6, G7: 7, G8: 8, G9: 9, G10: 10, R: -1, N_OR_P: 0 };
const gearOf = (x) => (typeof x === 'number' ? (x >= 3 && x <= 12 ? x - 2 : x === 1 ? -1 : x === 2 ? 0 : undefined) : GEARS[x]);
// selector position (statusActualStageDrive), names or wire numbers (P = 1, R = 2, N = 3, D = 4), as in kit/car.js
const STAGES = { P: 'P', R: 'R', N: 'N', D: 'D', 1: 'P', 2: 'R', 3: 'N', 4: 'D' };
// MDrive.dataDisplayGearbox: the programme the cluster shows next to the gear (names or wire numbers)
const PROGRAMS = { S_MINUS_PROGRAMM: 'S', M_MINUS_PROGRAMM: 'M', 1: 'S', 2: 'M' };

/**
 * Selector programme (D / S / M / P / R / N) from the gearbox status. Field names differ
 * between cars, so look at every selector-like field: enum names or on/off flags.
 */
function modeOf(o) {
    for (const k of Object.keys(o || {})) {
        if (k === 'statusActualGearDrive' || /StageDrive/.test(k) || !/select|lever|position|program|mode|range|manual|sport|tip/i.test(k)) continue;
        const v = o[k];
        if (v === true || v === 1) { if (/manual|tip/i.test(k)) return 'M'; if (/sport/i.test(k)) return 'S'; continue; }
        const x = String(v).toUpperCase();
        if (/NOT|INACTIVE|INVALID|SIGNAL|UNKNOWN|OFF|NO_/.test(x)) continue;
        if (/MANU|TIPP|^M$|^M_|_M$|^M\d/.test(x)) return 'M';
        if (/SPORT|^S$|_S$|^DS$/.test(x)) return 'S';
        if (/PARK|^P$/.test(x)) return 'P';
        if (/REVERSE|^R$/.test(x)) return 'R';
        if (/NEUTRAL|^N$/.test(x)) return 'N';
        if (/DRIVE|^D$|^D_|_D$/.test(x)) return 'D';
    }
    return null;
}

mgu.run({
    async start(ctx) {
        const { ui, settings, log } = ctx;
        const S = (ctx.spec.config && ctx.spec.config.scaling) || {};
        const sc = (k, raw) => {
            const c = S[k];
            if (!c || raw === undefined || raw === null || raw === c.invalid || (c.invalidFrom != null && raw >= c.invalidFrom)) return null;
            return raw * c.factor + (c.offset || 0);
        };

        /*
         * The car's display units (Vehicle.statusNewCurrentUnitsStatusExt, as BMW's x_call reads them):
         * the TPMS sends tyre pressures as 0.1 x raw in the car's pressure unit and tyre temperatures
         * as the car's degrees + 40. A car set to psi / deg F read 41 psi as 4.1 bar (59 psi) and
         * 82 deg F as 82 deg C (180 deg F).
         */
        const carUnits = { press: null, temp: null, psiSeen: false };
        const PRESS_UNITS = { 1: 'BAR', 2: 'KPA', 3: 'PSI' }, TEMP_UNITS = { 1: 'C', 2: 'F' };
        const PRESS_TO_BAR = { BAR: 1, KPA: 0.01, PSI: 1 / 14.5038 };
        const unitName = (map, v) => (map[v] || (Object.values(map).indexOf(v) >= 0 ? v : null));
        /**
         * A tyre pressure in bar. Until the car's unit is known: each unit's plausible tyre pressures
         * lie apart (bar 0.5-6, psi 7-60, kPa 60-600), so only one fits; psi also means deg F.
         */
        const tyreP = (raw) => {
            const v = sc('tyrePress', raw);
            if (v === null) return null;
            const k = PRESS_TO_BAR[carUnits.press];
            if (k) return v * k;
            if (v >= TYRE_P[0] && v <= TYRE_P[1]) return v;
            if (v >= 7 && v < 60) { carUnits.psiSeen = true; return v / 14.5038; }
            if (v >= 60 && v <= 600) return v / 100;
            return v;
        };
        /** A tyre temperature in deg C (the car sends deg F when it is set to Fahrenheit). */
        const tyreT = (raw) => {
            const v = sc('tyreTemp', raw), f = carUnits.temp ? carUnits.temp === 'F' : carUnits.psiSeen;
            return v !== null && f ? (v - 32) * 5 / 9 : v;
        };

        /* ---------- live data ---------- */
        const live = {}, hist = { battery: [], fuelQ: [] };
        // what this car has sent real data for (see GROUP)
        const SEEN_FILE = path.join(ctx.dataDir, 'seen.json');
        let seen = {};
        try { seen = JSON.parse(fs.readFileSync(SEEN_FILE, 'utf8')) || {}; } catch (e) { /* not yet */ }
        const remember = (keys) => {
            const add = keys.filter((x, i) => x && !seen[x] && keys.indexOf(x) === i);
            if (!add.length) return;
            add.forEach((x) => { seen[x] = true; });
            log.info('real data from the car: ' + add.join(', '));
            try { fs.writeFileSync(SEEN_FILE, JSON.stringify(seen)); } catch (e) { log.warn('seen save: ' + e); }
        };
        /** The first raw values of the doubtful fields go to the log, to calibrate app.json from. */
        const rawLogged = {};
        const logRaw = (name, raw) => {
            const key = JSON.stringify(raw), l = rawLogged[name] || (rawLogged[name] = []);
            if (l.length >= 12 || l.indexOf(key) >= 0) return;
            l.push(key); log.info('raw ' + name + ': ' + key);
        };
        let lastCar = 0;
        const guess = new GearGuess();
        let selOwns = false;     // live.gear / stage came from DataPowerTrain2's gear selection
        let gearLogs = 0, lastModeKey = '';
        let rpmT = 0, carState;      // the engine running (rpm seen lately) or the ignition on (the car's state 7+)
        watchCondition(ctx.signals, log, (n) => { carState = n; });
        const put = (k, v) => {
            if (v === null || v === undefined || !isFinite(v)) return;
            lastCar = Date.now();
            const r = RANGE[k];
            if (r && (v < r[0] || v > r[1])) return;
            if (GROUP[k]) remember([GROUP[k]]);
            live[k] = v;
            if (k === 'rpm') rpmT = lastCar;
            if ((k === 'rpm' || k === 'speed') && G.isNum(live.rpm) && G.isNum(live.speed)) {
                const g = guess.feed(live.rpm, live.speed);
                // nothing at a standstill: the guess can't tell P, N or D there (it showed "N" in park / in D)
                live.gearGuess = live.speed < 3 ? null : g;
            }
        };
        // S / M from the cluster's programme display, steadied with the setting programSteady (program.js, #193)
        const program = new Program({ steady: () => settings.get('programSteady') === true, onChange: (v) => { live.program = v; } });
        settings.onChange((key) => { if (key === 'programSteady') program.recheck(); });
        const watches = [
            ['de.bmw.infotainment.vehicle.CDS', {
                statusEngineSpeed2: (v) => put('rpm', sc('rpm', v.actualValueRPMEngineCrankshaft)),
            }],
            ['de.bmw.infotainment.vehicle.Vehicle', {
                statusNewCurrentUnitsStatusExt: (v) => {
                    const press = unitName(PRESS_UNITS, v && v.unitOfMeasurementAirPressure), temp = unitName(TEMP_UNITS, v && v.unitOfMeasurementTemperature);
                    if (press === carUnits.press && temp === carUnits.temp) return;
                    carUnits.press = press; carUnits.temp = temp;
                    log.info('car units: pressure ' + (press || '?') + ', temperature ' + (temp || '?'));
                },
            }],
            ['de.bmw.infotainment.vehicle.Vehicle2', { statusCarSpeed2: (v) => put('speed', sc('speed', v.speedVehicleCentreOfGravity)) }],
            ['de.bmw.infrastructure.VehicleInformation', {
                statusGearboxDrive: (v) => {
                    const g = gearOf(v && v.statusActualGearDrive);
                    if (g !== undefined) { live.gear = g; lastCar = Date.now(); selOwns = false; }
                    live.stage = STAGES[v && v.statusActualStageDrive];
                    live.gearMode = modeOf(v);
                    // field names / values differ per car: log them so the D/S/M detection can be checked
                    const key = JSON.stringify(Object.keys(v || {}).filter((x) => x !== 'statusActualGearDrive').map((x) => [x, v[x]]));
                    if (key !== lastModeKey && gearLogs < 40) { gearLogs++; lastModeKey = key; log.info('gearbox: ' + JSON.stringify(v) + ' -> ' + (live.gearMode || '?')); }
                },
                // this car never sent statusGearboxDrive (2.8.0 logs): P / R / N / gear from here too
                DataPowerTrain2: (v) => {
                    logRaw('gear selection', v && v.statusGearSelectionDrive);
                    const sel = selectionOf(v && v.statusGearSelectionDrive);
                    // no value: a manual sends "R" with reverse in and this otherwise, so that R no longer holds (#209)
                    if (!sel) { if (selOwns) { live.stage = undefined; live.gear = undefined; selOwns = false; } return; }
                    if (sel.stage !== undefined) live.stage = sel.stage;
                    live.gear = sel.gear; lastCar = Date.now(); selOwns = true;
                },
            }],
            ['de.bmw.infotainment.vehicle.TPMS', {
                statusTyreTemperature: (v) => {
                    logRaw('tyre temperature', [v.actualValueTemperatureTyreFLH, v.actualValueTemperatureTyreFRH, v.actualValueTemperatureTyreRLH, v.actualValueTemperatureTyreRRH]);
                    put('tFL', tyreT(v.actualValueTemperatureTyreFLH)); put('tFR', tyreT(v.actualValueTemperatureTyreFRH));
                    put('tRL', tyreT(v.actualValueTemperatureTyreRLH)); put('tRR', tyreT(v.actualValueTemperatureTyreRRH));
                },
                // 0.1 x raw in the car's pressure unit, >= 65532 invalid (BMW x_call's converter); tyreP makes it bar
                statusTyrePressure: (v) => {
                    logRaw('tyre pressure', [v.actualValuePressureTyreFLH, v.actualValuePressureTyreFRH, v.actualValuePressureTyreRLH, v.actualValuePressureTyreRRH]);
                    if (v && v.actualValuePressureTyreFLH === undefined) logRaw('tyre pressure fields', Object.keys(v));
                    put('pFL', tyreP(v.actualValuePressureTyreFLH)); put('pFR', tyreP(v.actualValuePressureTyreFRH));
                    put('pRL', tyreP(v.actualValuePressureTyreRLH)); put('pRR', tyreP(v.actualValuePressureTyreRRH));
                },
                statusTargetTyrePressure: (v) => {
                    logRaw('target tyre pressure', [v.targetPressureTyreFLH, v.targetPressureTyreFRH, v.targetPressureTyreRLH, v.targetPressureTyreRRH]);
                    put('ptFL', tyreP(v.targetPressureTyreFLH)); put('ptFR', tyreP(v.targetPressureTyreFRH));
                    put('ptRL', tyreP(v.targetPressureTyreRLH)); put('ptRR', tyreP(v.targetPressureTyreRRH));
                },
            }],
            ['de.bmw.infotainment.misc.MDrive', {
                // S / M next to the gear: this car sends no selector programme with the gearbox status
                dataDisplayGearbox: (v) => {
                    logRaw('gear programme', v && v.displayProgramGearbox);
                    program.set(PROGRAMS[v && v.displayProgramGearbox] || null);
                },
            }],
        ];
        log.info('subscribing signals');
        // tyre values: also read every 10 s - BMW's own x_call only ever reads them, so a car may not notify them
        const subs = [], startT = Date.now();
        Promise.all(watches.map(([iface, h]) => ctx.signals.watch(iface, '1', h, log, /\.TPMS$/.test(iface) ? { pollMs: 10000 } : undefined)
            .then((s) => { subs.push(s); return s; })))
            .then((all) => log.info('signals: ' + all.map((s) => s.iface.split('.').pop() + (s.error ? '(err)' : '')).join(' ')));

        const demo = new Demo();
        // Auto: demo only until the car answers - a parked car sends nothing new for minutes, which is not "no car"
        const carPresent = () => lastCar > 0 || subs.some((s) => s.available);
        const usingDemo = () => settings.get('demo') === 'on' || (settings.get('demo') === 'auto' && !carPresent() && Date.now() - startT > 5000);
        const data = () => (usingDemo() ? demo.sample() : live);
        /** Tyre temperatures, Auto / Show / Hide: Auto shows them once the car has sent real ones (demo: always). */
        const tempsShown = () => { const s = settings.get('showTyreTemp'); return s === 'on' || (s !== 'off' && (usingDemo() || !!seen.tyreTemp)); };

        /* ---------- asked from the car (UDS 0x22 / OBD, app.json config.dme and config.tpms), only for the page on screen ---------- */
        const dme = Object.assign({ ecu: 18 }, (ctx.spec.config && ctx.spec.config.dme) || {});
        // connect in the background: the screen must not wait for the diagnostic link
        const link = new Diag(ctx.signals, log);
        link.quiet = true;
        link.init();
        const rd = new DidReader(link, { ecu: dme.ecu });
        // tyre sensors from the DSC (0x29), read-only UDS 0x22 (config.tpms)
        const tpms = new Tpms(link, { config: (ctx.spec.config && ctx.spec.config.tpms) || {} });
        // [value, name, candidates, every, again after 3 misses]: only the voltage moves quickly
        const POLLS = [['battery', 'battery', dme.battery, 5000, 30000], ['soc', 'batterySoc', dme.batterySoc, 60000, 300000],
            ['soh', 'batterySoh', dme.batterySoh, 1800000, 300000], ['fuelQ', 'fuelQuality', dme.fuelQuality, 60000, 60000]];
        const FILL_MS = 10000, FILL_EVERY = 1000, TYRE_EVERY = tpms.liveMs;
        let dashSeen = 0, dashFrom = 0, dashTimer = null, busy = false;
        const due = {}, fails = {};
        const onScreen = (now) => now - dashSeen < 1500;
        /** The page is being drawn; when it has just been opened its values come at once. */
        function seenNow() {
            const now = Date.now(), opened = !onScreen(now);
            dashSeen = now;
            if (!opened) return;
            dashFrom = now;
            if (!busy) { clearTimeout(dashTimer); dashTimer = setTimeout(pollDash, 0); }
        }
        /** One round: whatever is due, one request after the other. Stops with the page and starts again with it. */
        async function pollDash() {
            busy = true;
            const now = Date.now();
            try {
                // a car going to sleep is kept awake by requests: nothing without the engine running or the ignition on
                const awake = (G.isNum(live.rpm) && live.rpm > 400 && now - rpmT < 5000) || carState >= 7;
                if (link.available && awake && !usingDemo()) {
                    for (const [key, name, cfg, every, retry] of POLLS) {
                        if (!(cfg || []).length || now < (due[key] || 0) || !onScreen(Date.now())) continue;
                        const v = await rd.value(name, cfg);
                        fails[key] = v === null ? (fails[key] || 0) + 1 : 0;
                        due[key] = now + (v !== null ? every : fails[key] >= 3 ? retry : 5000);
                        if (fails[key] === 3) log.info(name + ': no answer from the engine unit (' + cfg.map((c) => { const x = rd.raws[rd.key(c)]; return DidReader.label(c) + ' ' + ((x && (x.why + ' ' + x.bytes)) || '?'); }).join(', ') + ')');
                        if (v !== null) put(key, v);
                    }
                    // the four sensors quickly when the page opens, then now and then: a tyre changes slowly
                    tpms.liveMs = now - dashFrom < FILL_MS ? FILL_EVERY : TYRE_EVERY;
                    const step = settings.get('showTyreDetails') !== 'off' && onScreen(Date.now()) ? tpms.next(Date.now()) : null;
                    if (step) await readTpms(step);
                }
            } catch (e) { log.warn('poll: ' + e); }
            busy = false;
            dashTimer = onScreen(Date.now()) ? setTimeout(pollDash, 1000) : null;
        }
        /** One tyre sensor read; its raw reply goes to the log for later calibration. */
        async function readTpms(step) {
            const r = await tpms.read(step);
            if (!r) return;
            if (r.bytes) logRaw('TPMS ' + r.did, r.bytes);
            else if (r.why) logRaw('TPMS ' + r.did + ' reply', r.why);
        }

        // 1 Hz history for the two traces, while they are on screen
        setInterval(() => {
            if (!onScreen(Date.now())) return;
            const d = data();
            Object.keys(hist).forEach((k) => { hist[k].push(G.isNum(d[k]) ? d[k] : null); if (hist[k].length > HIST_SEC) hist[k].shift(); });
        }, 1000);

        /* ---------- units ---------- */
        const T = (c) => (c == null ? null : settings.get('tempUnit') === 'f' ? c * 9 / 5 + 32 : c);
        const tU = () => (settings.get('tempUnit') === 'f' ? '°F' : '°C');
        const pressU = () => PRESS[settings.get('pressUnit')] || PRESS.bar;
        const Pt = (b) => (b == null ? null : b * pressU()[0]);
        const pU = () => pressU()[1];

        /* ---------- drawing ---------- */
        const GO = '#2fd27a';

        function gearText(d) {
            const st = d.stage, m = d.gearMode || d.program;
            if (st === 'P' || st === 'R' || st === 'N') return { letter: st, num: '', est: false };
            let g = d.gear, est = false;
            if (!G.isNum(g)) { g = d.gearGuess; est = true; }
            const letter = m === 'S' || m === 'M' ? m : 'D';
            if (!G.isNum(g)) return st === 'D' ? { letter, num: '', est: false } : null;
            if (g < 0) return { letter: 'R', num: '', est };
            if (g === 0) return st === 'D' ? { letter, num: '', est } : { letter: m === 'P' ? 'P' : 'N', num: '', est };
            return { letter, num: String(g), est };
        }

        /** Around the gear: the theme's stripes, dim, on both sides, and a bar for each gear with the current one lit. */
        function gearDeco(cv, t, x, y, w, h, gr) {
            const slant = (sx, sy, sw, sh, k, c) => cv.quad([[sx + k, sy], [sx + sw + k, sy], [sx + sw, sy + sh], [sx, sy + sh]], c);
            const mid = x + w / 2;
            for (let i = 0; i < 9; i++) {
                const c = withAlpha(t.stripes[Math.floor(i * t.stripes.length / 9)], 0.48 - i * 0.045), o = 190 + i * 25;
                slant(mid + o, y + 62, 13, h - 132, 26, c);
                slant(mid - o - 39, y + 62, 13, h - 132, 26, c);
            }
            const cur = gr && gr.letter !== 'R' ? Number(gr.num) || 0 : 0, n = Math.max(GEAR_COUNT, cur), step = 656 / n, x0 = mid - 332, by = y + h - 46;
            for (let i = 1; i <= n; i++) {
                const bx = x0 + (i - 1) * step, now = i === cur;
                slant(bx, by, step - 18, 14, 10, now ? (gr.letter === 'M' ? t.crit : t.sel || t.accent) : i < cur ? withAlpha(t.text, 0.55) : t.track);
                cv.text(String(i), bx + (step - 8) / 2, by + 36, 20, now ? t.text : t.dim, { align: 'center', font: 'bold' });
            }
        }

        /** The page: tyres on the left, the gear over battery voltage / charge / health and fuel quality on the right. */
        function drawMyDash(cv, t, d) {
            seenNow();
            const batV = G.isNum(d.battery) ? d.battery : null;
            const fuelV = G.isNum(d.fuelQ) ? d.fuelQ : null;
            const noLink = link.available ? 'reading…' : 'no link';

            // Tyre pressures with the top-down car graphic (left, full height).
            drawTyres(cv, t, 24, G.TOP, 640, G.BOTTOM - G.TOP, d);

            // Right: a tall Gear card over four narrow tiles.
            const colX = 680, colW = 1576 - colX, gap = 16, tileH = 190, gearH = G.BOTTOM - G.TOP - gap - tileH;
            const tileW = (colW - 3 * gap) / 4, rowY = G.TOP + gearH + gap;
            const range = (a, n) => { const v = a.filter(G.isNum); return v.length ? G.fmt(Math.min(...v), n) + ' – ' + G.fmt(Math.max(...v), n) : ''; };
            const tile = (i, value, g) => G.stat(cv, t, colX + i * (tileW + gap), rowY, tileW, tileH, Object.assign({ size: 62, value }, g, { sub: value == null ? noLink : g.sub }));
            (function gearCard(x, y, w, h) {
                G.panel(cv, t, x, y, w, h, 'Gear');
                const gr = gearText(d), gz = 185, cy = y + Math.round(h * 0.45) + Math.round(gz * 0.34);
                gearDeco(cv, t, x, y, w, h, gr);
                if (gr) {
                    const col = gr.letter === 'M' ? t.crit : gr.letter === 'S' ? t.accent : t.text;
                    cv.text(gr.letter + (gr.num || ''), x + w / 2, cy, gz, col, { align: 'center', font: 'gear' });
                    if (gr.est) cv.text('Est.', x + w - 20, y + 36, 22, t.dim, { align: 'right', font: 'bold' });
                } else cv.text('--', x + w / 2, cy, gz, t.dim, { align: 'center', font: 'num' });
            })(colX, G.TOP, colW, gearH);
            tile(0, batV, { label: 'Battery', unit: 'V', decimals: 2, history: hist.battery, sub: range(hist.battery, 2),
                zones: [{ from: -99, to: 11.8, color: 'crit' }, { from: 11.8, to: 12.4, color: 'warn' }] });
            tile(1, G.isNum(d.soc) ? d.soc : null, { label: 'Battery SOC', unit: '%', decimals: 0, sub: 'charge',
                zones: [{ from: -99, to: 50, color: 'crit' }, { from: 50, to: 65, color: 'warn' }] });
            tile(2, G.isNum(d.soh) ? d.soh : null, { label: 'Battery SOH', unit: '%', decimals: 0, sub: 'health',
                zones: [{ from: -99, to: 60, color: 'crit' }, { from: 60, to: 80, color: 'warn' }] });
            tile(3, fuelV, { label: 'Fuel quality', unit: 'RON', decimals: 1, history: hist.fuelQ, sub: range(hist.fuelQ, 1) });
        }

        /** Top-down car with each tyre's pressure (against the car's target) and temperature (when shown). */
        function drawTyresBase(cv, t, x, y, w, h, d) {
            const temps = tempsShown();
            const p = G.panel(cv, t, x, y, w, h, 'Tyres');
            const unitP = pU(), dec = pressU()[4];
            const cx = x + w / 2, top = y + 70, bh = h - 100 + G.toMargin(p.h - h, 26), bw = 150;     // rear tyres: G.MARGIN over the panel's real bottom
            // body: rounded shell, windscreen + rear window, FRONT marker
            cv.roundRect(cx - bw / 2, top, bw, bh, 52, withAlpha(t.track, 0.9));
            cv.strokeRoundRect(cx - bw / 2, top, bw, bh, 52, 3, t.tick);
            cv.roundRect(cx - bw / 2 + 18, top + bh * 0.24, bw - 36, 34, 12, withAlpha(t.tick, 0.45));
            cv.roundRect(cx - bw / 2 + 22, top + bh * 0.70, bw - 44, 26, 10, withAlpha(t.tick, 0.35));
            cv.text('Front', cx, top + 36, 20, t.dim, { align: 'center', font: 'bold', spacing: 0.3 });
            const tyw = 34, tyh = 84, big = w > 900;
            const corners = [['FL', -1, top + 30], ['FR', 1, top + 30], ['RL', -1, top + bh - 30 - tyh], ['RR', 1, top + bh - 30 - tyh]];
            for (const [k, side, ty] of corners) {
                const temp = d['t' + k], pr = Pt(d['p' + k]), tgt = Pt(d['pt' + k]);
                // pressure: big, coloured against the target
                let pc = G.isNum(pr) ? t.text : t.dim;
                if (G.isNum(pr) && G.isNum(tgt) && tgt > 0) { const r = pr / tgt; pc = r < 0.85 ? t.crit : r < 0.93 || r > 1.15 ? t.warn : GO; }
                // tyre colour: temperature, or the pressure state when temperatures are hidden
                const tc = !temps ? (G.isNum(pr) ? pc : t.tick) : !G.isNum(temp) ? t.tick : temp < 20 ? t.cold : temp > 105 ? t.crit : temp > 90 ? t.warn : t.accent;
                const tx0 = side < 0 ? cx - bw / 2 - tyw - 8 : cx + bw / 2 + 8;
                cv.roundRect(tx0, ty, tyw, tyh, 10, tc);
                for (let i = 1; i < 4; i++) cv.fillRect(tx0 + 6, ty + i * tyh / 4, tyw - 12, 2, withAlpha(t.bg, 0.35));
                const al = side < 0 ? 'right' : 'left', lx = side < 0 ? tx0 - 26 : tx0 + tyw + 26;
                const ps = G.fmt(pr, dec), size = (big ? 72 : 56) + (temps ? 0 : 16), py = ty + (temps ? 52 : 62);
                const pw = cv.text(ps, lx + (side < 0 ? -cv.textWidth(' ' + unitP, 24) : 0), py, size, pc, { align: al, font: 'num' });
                cv.text(' ' + unitP, side < 0 ? lx : lx + pw, py, 24, t.dim, { align: al });
                cv.text(G.isNum(tgt) ? 'target ' + G.fmt(tgt, dec) : 'no target', lx, py + 30, 22, t.dim, { align: al });
                if (temps) cv.text(G.isNum(temp) ? G.fmt(T(temp), 0) + tU() : '--' + tU(), lx, ty + 118, 30, G.isNum(temp) ? tc : t.dim, { align: al, font: 'bold' });
            }
        }

        /** Auto: details only once TPMS diagnostic data is there (demo: always, for the preview). */
        function tyreDetailsOn() {
            const s = settings.get('showTyreDetails');
            return s === 'on' || (s !== 'off' && (usingDemo() || tpms.hasData()));
        }

        /** The tyre card: exactly the old drawing when details are off, the extended one when on. */
        function drawTyres(cv, t, x, y, w, h, d) {
            if (tyreDetailsOn()) drawTyresDetail(cv, t, x, y, w, h, d);
            else drawTyresBase(cv, t, x, y, w, h, d);
        }

        /**
         * The old tyre card plus the RDC sensor detail per wheel in a left-aligned column, same for
         * all four wheels (no left/right mirroring): BAT (DC98..DC9B STAT_RESTLEBENSDAUER_WERT)
         * above the pressure, then target pressure, then temperature. No sensor ID, wheel state or
         * communication text is drawn; the pressure / target colouring stays the same.
         */
        function drawTyresDetail(cv, t, x, y, w, h, d) {
            const temps = tempsShown();
            const p = G.panel(cv, t, x, y, w, h, 'Tyres');
            const unitP = pU(), dec = pressU()[4];
            const cx = x + w / 2, top = y + 70, bh = h - 100 + G.toMargin(p.h - h, 26), bw = 150;
            // body: same shell, windscreen + rear window, FRONT marker as the plain card
            cv.roundRect(cx - bw / 2, top, bw, bh, 52, withAlpha(t.track, 0.9));
            cv.strokeRoundRect(cx - bw / 2, top, bw, bh, 52, 3, t.tick);
            cv.roundRect(cx - bw / 2 + 18, top + bh * 0.24, bw - 36, 34, 12, withAlpha(t.tick, 0.45));
            cv.roundRect(cx - bw / 2 + 22, top + bh * 0.70, bw - 44, 26, 10, withAlpha(t.tick, 0.35));
            cv.text('Front', cx, top + 36, 20, t.dim, { align: 'center', font: 'bold', spacing: 0.3 });
            const tyw = 34, tyh = 84, big = w > 900;
            const frontDrop = 24;
            const corners = [['FL', -1, top + 30 + frontDrop], ['FR', 1, top + 30 + frontDrop],
                ['RL', -1, top + bh - 30 - tyh], ['RR', 1, top + bh - 30 - tyh]];
            const linkDown = !link.p || !link.available;
            const view = usingDemo() ? null : tpms.snapshot({ linkDown });
            const detail = (k) => (usingDemo() ? d.tpms && d.tpms[k] : view && view.wheels[k]);
            const batCol = (b) => !b || !b.available ? t.dim : b.level === 'critical' ? t.crit : b.level === 'low' ? t.warn : b.level === 'ok' ? GO : t.dim;
            const wheels = corners.map(([k, side, ty]) => {
                const wd = detail(k) || null;
                // pressure / temperature: the diagnostic value when it is there, else the car's own signal
                // the car's own tyre values first (its TPMS signal), the tyre sensor's block from the DSC while it has none
                const own = (key, alt) => (G.isNum(d[key]) ? d[key] : wd && G.isNum(wd[alt]) ? wd[alt] : d[key]);
                const prBar = own('p' + k, 'pressureBar'), tgtBar = own('pt' + k, 'targetBar'), temp = own('t' + k, 'tempC');
                const pr = Pt(prBar), tgt = Pt(tgtBar);
                // pressure: big, coloured against the target (unchanged)
                let pc = G.isNum(pr) ? t.text : t.dim;
                if (G.isNum(pr) && G.isNum(tgt) && tgt > 0) { const r = pr / tgt; pc = r < 0.85 ? t.crit : r < 0.93 || r > 1.15 ? t.warn : GO; }
                const tc = !temps ? (G.isNum(pr) ? pc : t.tick) : !G.isNum(temp) ? t.tick : temp < 20 ? t.cold : temp > 105 ? t.crit : temp > 90 ? t.warn : t.accent;
                const tx0 = side < 0 ? cx - bw / 2 - tyw - 8 : cx + bw / 2 + 8;
                const ps = G.fmt(pr, dec), size = (big ? 72 : 56) + (temps ? 0 : 16), py = ty + (temps ? 52 : 62);
                const targetStr = G.isNum(tgt) ? 'target ' + G.fmt(tgt, dec) : 'no target';
                const tempStr = temps ? (G.isNum(temp) ? G.fmt(T(temp), 0) + tU() : '--' + tU()) : '';
                const tempCol = G.isNum(temp) ? tc : t.dim;
                const bat = wd && wd.batteryLife ? wd.batteryLife : null;
                const batLabel = bat && bat.available && bat.text ? 'BAT ' + bat.text : 'BAT --';
                const numW = cv.textWidth(ps, size, { font: 'num' });
                const unitStr = ' ' + unitP, unitW = cv.textWidth(unitStr, 24);
                const lineW = Math.max(
                    cv.textWidth(batLabel, 22, { font: 'bold' }),
                    numW + unitW,
                    cv.textWidth(targetStr, 22),
                    temps ? cv.textWidth(tempStr, 26, { font: 'bold' }) : 0);
                return { side, ty, tx0, ps, size, py, pc, tc, targetStr, tempStr, tempCol, bat, batLabel, unitStr, numW, lineW };
            });
            // one column width for all four wheels keeps the left edge identical on both sides and both axles
            const columnW = Math.max(...wheels.map((q) => q.lineW));
            wheels.forEach((q) => {
                const { side, ty, tx0, ps, size, py, pc, tc: tyreCol, targetStr, tempStr, tempCol, bat, batLabel, unitStr } = q;
                cv.roundRect(tx0, ty, tyw, tyh, 10, tyreCol);
                for (let i = 1; i < 4; i++) cv.fillRect(tx0 + 6, ty + i * tyh / 4, tyw - 12, 2, withAlpha(t.bg, 0.35));
                const edge = side < 0 ? tx0 - 26 : tx0 + tyw + 26;
                const bx = side < 0 ? edge - columnW : edge;
                // BAT above the pressure, clear of the big pressure glyphs (top ~ size * 0.75)
                const batY = Math.min(ty - 4, py - Math.ceil(size * 0.75) - 8);
                cv.text(batLabel, bx, batY, 22, batCol(bat), { align: 'left', font: 'bold' });
                const pw = cv.text(ps, bx, py, size, pc, { align: 'left', font: 'num' });
                cv.text(unitStr, bx + pw, py, 24, t.dim, { align: 'left' });
                cv.text(targetStr, bx, py + 30, 22, t.dim, { align: 'left' });
                if (temps) cv.text(tempStr, bx, ty + 118, 26, tempCol, { align: 'left', font: 'bold' });
            });
        }

        async function render() {
            const t = ctx.theme(), d = data();
            const cv = ctx.canvas(W, H).clear(t.bg);
            drawMyDash(cv, t, d);
            G.frame(cv, t, ['Ryan Dash'], 0, [usingDemo() && { text: 'DEMO' }]);
            if (!render.n) { render.n = 1; log.info('first frame drawn'); }
            await ui.image('MAIN_GFX', cv);
        }

        // every screen refresh (60 fps) with the GPU renderer; 10 fps in software (PNG frames)
        ctx.loop('MAIN', 10, render);
        log.info('first render');
        const t0 = Date.now();
        render().then(() => log.info('first frame done ' + (Date.now() - t0) + ' ms')).catch((e) => log.warn('first render: ' + e));
    },
});

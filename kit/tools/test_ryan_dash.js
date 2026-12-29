'use strict';
/* test_ryan_dash.js - Ryan Dash asks the car only for what its one page shows, and only while that page is on screen.
 * usage: node kit/tools/test_ryan_dash.js [root of another copy: prints its requests, checks nothing] */
const path = require('path'), os = require('os'), fs = require('fs'), EE = require('events'), M = require('module');
const other = process.argv[2], ROOT = path.resolve(other || path.join(__dirname, '..', '..')), KIT = ROOT + '/kit/runtime', APP = ROOT + '/apps/ryan_dash';
const SPEC = JSON.parse(fs.readFileSync(APP + '/app.json')), { Recorder } = require(KIT + '/record'), themes = require(KIT + '/themes');
let app, cond, asked = [], bad = 0;
const ask = (n) => { asked.push(n); };
class Link extends EE {
    constructor() { super(); this.available = true; this.p = {}; }
    init() { return Promise.resolve(); }
    async functional(sid) { ask('all:' + sid); return new Map(); }
}
class Reader {
    constructor() { this.raws = {}; this.pick = {}; }
    static label(c) { return c.did || c.obd; }
    key(c) { return c.did || c.obd; }
    monitorKey(e, m) { return e + ':' + m; }
    async value(n) { ask(n); return { battery: 12.6, fuelQuality: 96, batterySoc: 81, batterySoh: 92, iat: 30, hpfp: 90, lpfp: 5, timing: 9, boostTarget: 120, boostActual: 118, loadTarget: 30, loadActual: 29, egs: 70, baro: 101, boost: 110 }[n] || null; }
    async monitor(e, m) { ask('misfire'); return [{ tid: 12, value: 0 }]; }
    async supported() { ask('misfire'); return [0xA2, 0xA3, 0xA4, 0xA5]; }
    // a wheel's block (its place in byte 4, 2.6 bar, 60 % left), or the longer lists
    async read(c) {
        ask('tyre sensor');
        const n = ['DC98', 'DC99', 'DC9A', 'DC9B'].indexOf(c.did), b = n < 0 ? new Array(200).fill(0xFF) : [0x51, 0xA6, 0xB9, n + 1, n, 0x0A, 0x28, 70, 0x09, 0xC4, 0, 9, 90, 0, 60, 0, 6, 0, 0, 0, 0, 0, 0, 0];
        this.raws[c.did] = { bytes: [0x62, 0, 0].concat(b).map((x) => x.toString(16)).join(' ') }; return 1;
    }
}
const stubs = { './kit/mgu': { run(a) { app = a; } }, './kit/diag': { Diag: Link, hex: String }, './kit/dids': { DidReader: Reader }, './kit/condition': { watchCondition(s, l, f) { cond = f; } } };
const load = M._load;
M._load = function (q, p, m) { return stubs[q] || load.call(this, q.startsWith('./kit/') ? KIT + '/' + q.slice(6) : q, p, m); };
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
const check = (name, ok, more) => { if (!ok) bad++; console.log((ok ? 'ok   ' : 'FAIL ') + name + (ok ? '' : '  ' + more)); };

(async () => {
    require(APP + '/main.js');
    const S = {}, sig = {}, texts = []; let frame, ifaces = [];
    SPEC.settings.forEach((s) => { S[s.key] = s.default; });
    S.demo = 'off';
    const record = (w, h) => { const c = new Recorder(w, h), t = c.text.bind(c); c.own = true; texts.length = 0; c.text = (s, ...a) => { texts.push(String(s)); return t(s, ...a); }; return c; };
    const oops = (m, e) => { bad++; console.log('FAIL log: ' + m + ' ' + (e && e.stack || '')); };
    await app.start({ ui: { onClick() {}, text() {}, image: async () => {} }, settings: { get: (k) => { if (!(k in S)) oops('setting ' + k + ' is not in app.json'); return S[k]; }, onChange() {}, set() {} }, log: { info() {}, warn: oops, error: oops },
        spec: SPEC, dataDir: fs.mkdtempSync(os.tmpdir() + '/rd-'), signals: { watch: async (i, n, h) => { ifaces.push([i, h]); Object.assign(sig, h); return { iface: i, available: true }; } },
        onTab() {}, hideButton() {}, onScroll() {}, onTap() {}, loop(n, f, fn) { frame = fn; }, theme: () => themes.theme('m_tricolour'), canvas: record });
    const phase = async (name, state, shown, ms, opening) => {
        if (!opening) await wait(1700); cond(state); asked = [];
        for (const end = Date.now() + ms; Date.now() < end; await wait(100)) if (shown) await frame();
        const c = {}; asked.forEach((a) => { c[a] = (c[a] || 0) + 1; });
        console.log('     ' + name + ': ' + asked.length + ' requests in ' + ms / 1000 + ' s ' + JSON.stringify(c)); return c;
    };
    const off = await phase('ignition off, shown', 3, true, 6000), away = await phase('ignition on, not shown', 8, false, 11000), on = await phase('ignition on, shown, just opened', 8, true, 11000, true), later = await phase('the 20 s after that', 8, true, 20000, true);
    if (other) process.exit(0);
    const none = (c) => !Object.keys(c).length, only = (c) => Object.keys(c).every((k) => ['battery', 'batterySoc', 'batterySoh', 'fuelQuality', 'tyre sensor'].indexOf(k) >= 0);
    check('eight gear bars', ['1', '2', '3', '4', '5', '6', '7', '8'].every((x) => texts.indexOf(x) >= 0), texts.join('|'));
    check('nothing asked with the ignition off', none(off), JSON.stringify(off)); check('nothing asked while the page is not shown', none(away), JSON.stringify(away));
    check('only what the page shows', only(on) && only(later), JSON.stringify([on, later]));
    check('battery and all tyre sensors soon after opening', on.battery >= 2 && on['tyre sensor'] >= 6 && on.fuelQuality === 1 && on.batterySoc === 1 && on.batterySoh === 1, JSON.stringify(on));
    check('seldom after that', later.battery <= 5 && later['tyre sensor'] <= 4 && !later.fuelQuality && !later.batterySoc && !later.batterySoh, JSON.stringify(later));
    ifaces.forEach(([i, h]) => Object.keys(h).forEach((k) => { if (!SPEC.signals[i] || !SPEC.signals[i][k]) check('declared: ' + i + ' ' + k, false, ''); }));
    S.pressUnit = 'psi';
    sig.statusTyrePressure({ actualValuePressureTyreFLH: 26, actualValuePressureTyreFRH: 26, actualValuePressureTyreRLH: 26, actualValuePressureTyreRRH: 23 });
    sig.statusTargetTyrePressure({ targetPressureTyreFLH: 25, targetPressureTyreFRH: 25, targetPressureTyreRLH: 23, targetPressureTyreRRH: 23 });
    await frame(); check('tyres in psi with their sensors, battery with charge and health, fuel', ['BAT 60%', '38', '33', 'target 36', '12.60', '96.0', '81', '92'].every((x) => texts.indexOf(x) >= 0), texts.join('|'));
    const gear = async () => { await frame(); return texts.filter((x) => /^(P|R|N|--|[DSM]\d*)$/.test(x))[0]; }, is = async (name, want) => { const g = await gear(); check('gear ' + name, g === want, g + ' not ' + want); };
    sig.statusGearboxDrive({ statusActualGearDrive: 'N_OR_P', statusActualStageDrive: 'P' }); await is('P', 'P');
    sig.statusGearboxDrive({ statusActualGearDrive: 'G1', statusActualStageDrive: 'D' }); await is('D1', 'D1');
    sig.dataDisplayGearbox({ displayProgramGearbox: 1 }); await wait(700); await is('S1', 'S1');
    sig.statusGearboxDrive({ statusActualGearDrive: 'R', statusActualStageDrive: 'R' }); await is('R', 'R');
    sig.statusEngineSpeed2({ actualValueRPMEngineCrankshaft: 4000 }); sig.statusCarSpeed2({ speedVehicleCentreOfGravity: 1000 }); await frame();
    S.demo = 'on'; S.showTyreDetails = 'on'; S.tempUnit = 'f'; S.pressUnit = 'kpa'; await frame(); check('demo data, other units', texts.some((x) => x === ' kPa') && texts.some((x) => /°F$/.test(x)), texts.join('|'));
    asked = []; for (let i = 0; i < 25; i++) { await frame(); await wait(100); } check('demo asks nothing', !asked.length, asked.join());
    console.log(bad ? bad + ' failed' : 'all passed'); process.exit(bad ? 1 : 0);
})().catch((e) => { console.log('FAIL ' + e.stack); process.exit(1); });

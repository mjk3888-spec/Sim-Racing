import puppeteer from 'puppeteer-core';
import chromium from '@sparticuz/chromium';
const BASE = 'http://127.0.0.1:5173';
const browser = await puppeteer.launch({ executablePath: await chromium.executablePath(), args: chromium.args, headless: true });
const errors = [];
const results = [];
const ok = (name, cond, info) => results.push((cond ? 'PASS ' : 'FAIL ') + name + (cond || info === undefined ? '' : '  ' + JSON.stringify(info)));
const sleep = ms => new Promise(r => setTimeout(r, ms));

const FAKE_WS = () => {
  window.__sent = [];
  window.WebSocket = class {
    constructor(url) { this.url = url; window.__ws = this; this.readyState = 0; }
    send(d) { window.__sent.push(JSON.parse(d)); }
    close() { this.readyState = 3; }
  };
};

const p = await browser.newPage();
await p.setViewport({ width: 390, height: 844 });
p.on('pageerror', e => errors.push(e.message));
p.on('dialog', d => d.accept());
// seed the fixed event first, then add the team key and fake socket
await p.goto(BASE + '/index.html', { waitUntil: 'load' });
await p.evaluate(() => fetch('/__harness/harness.js').then(r => r.text()).then(t => { (0, eval)(t); LUM.seed(); localStorage.setItem('lum_live_key', 'bridge-test-team'); }));
await p.evaluateOnNewDocument(FAKE_WS);
await p.goto(BASE + '/v2/index.html', { waitUntil: 'load' });
await sleep(1800);

// open the socket and give it a snapshot with no live data
await p.evaluate(() => {
  // race went green an hour ago, so any rebuild keeps today's times
  const g = new Date(Date.now() - 60 * 60000 - 40 * 60000);
  S.config.date = g.toISOString().slice(0, 10);
  S.config.hour = g.getUTCHours() + g.getUTCMinutes() / 60;
  buildStints(); persist();
  __ws.readyState = 1; __ws.onopen();
});
await p.evaluate(() => __ws.onmessage({ data: JSON.stringify({ type: 'snapshot', state: { 'team/name': 'Bridge Test' } }) }));
await p.evaluate(() => { V2_SCREEN = 'pit'; v2Render(); });
await sleep(300);
ok('live card is hidden before any iRacing data', await p.evaluate(() => el('live-car').style.display === 'none'));
const posBefore = await p.evaluate(() => el('race-pos') && el('race-pos').textContent);

const entry = await p.evaluate(() => S.activeEntry || LIVE_ENTRY);
const now = Date.now();
const patch = (path, value) => p.evaluate((path, value) => __ws.onmessage({ data: JSON.stringify({ type: 'patch', path, value, clientId: 'bridge:Michael rig', ts: Date.now() }) }), path, value);
await patch(`e/${entry}/live/track`, { t: now, src: 'Michael rig', lap: 14, laps: 13, pos: 9, cpos: 3, drv: 'Michael Kelly', last: 138.42, best: 137.9, onTrack: true, session: 'RACE' });
await patch(`e/${entry}/live/fuel`, { t: now, src: 'Michael rig', drv: 'Michael Kelly', fuel: 41.6, fpl: 3.42, n: 5, lapsLeft: 12.2 });
await sleep(1500);
const card = await p.evaluate(() => ({
  shown: el('live-car').style.display !== 'none',
  fuel: el('lc-fuel').textContent, fpl: el('lc-fpl').textContent, left: el('lc-left').textContent, lap: el('lc-lap').textContent,
  src: el('live-car-src').textContent, dot: el('live-car-dot').className,
  use: el('lc-use').style.display !== 'none', useText: el('lc-use').textContent, sub: el('lc-fpl-sub').textContent, pos: el('race-pos') && el('race-pos').textContent,
  overflow: document.documentElement.scrollWidth > window.innerWidth
}));
ok('card shows once data arrives', card.shown, card);
ok('fuel, fuel per lap, laps left and lap show', /41\.6/.test(card.fuel) && /3\.42/.test(card.fpl) && /12/.test(card.left) && /14/.test(card.lap), card);
ok('source rig named and dot fresh', /Michael rig/.test(card.src) && /ok/.test(card.dot), card);
ok('race position follows iRacing class position', /3rd/.test(card.pos || ''), { before: posBefore, after: card.pos });
ok('Use button offered for the driver who set it', card.use && /for Michael/.test(card.useText) && /Michael's plan 3\.20/.test(card.sub), card);
ok('no sideways overflow at 390 wide', !card.overflow);

// Use button copies fuel per lap into the plan and syncs it
await p.evaluate(() => { __sent.length = 0; el('lc-use').click(); });
await sleep(800);
const used = await p.evaluate(() => ({ drv: S.drivers[0].fpl, fpl: S.config.fpl, stintFuel: S.stints[1].fuel, sent: __sent.filter(m => m.type === 'patch' && /drivers|fpl/.test(m.path)).map(m => m.path) }));
ok("Use sets Michael's fuel per lap to 3.42 and the plan average follows", used.drv === '3.42' && used.fpl === '3.29', used);
ok('the new plan value is sent to the team', used.sent.length > 0, used);

// a fresh swap closes the running stint
const before = await p.evaluate(() => S.stints.map(s => ({ done: !!s.done, ae: s.actualEnd || '' })).slice(0, 2));
const at = Date.now() - 60000;
await patch(`e/${entry}/live/swap/14`, { at, lap: 14, stintLaps: 13, pos: 9, cpos: 3, from: 'Michael Kelly', to: 'Ana Silva', src: 'Michael rig' });
await sleep(1500);
const after = await p.evaluate(() => ({ s0: S.stints[0], log: S.raceLog.filter(l => l.bridge) }));
ok('swap closes stint 1 with end time, laps and position', after.s0.done && after.s0.actualLaps === 13 && after.s0.position === '3rd' && after.s0.actualEnd === new Date(at).toISOString().substr(11, 5), { before, s0: { done: after.s0.done, laps: after.s0.actualLaps, pos: after.s0.position, ae: after.s0.actualEnd } });
ok('swap logged once in the race log', after.log.length === 1 && /lap 14/.test(after.log[0].label), after.log);

// the same swap again (another rig) is ignored
await patch(`e/${entry}/live/swap/14`, { at: at + 400, lap: 14, stintLaps: 13, pos: 9, from: 'Michael Kelly', to: 'Ana Silva', src: 'Ana rig' });
await sleep(1200);
ok('duplicate swap from a second rig is ignored', await p.evaluate(() => S.raceLog.filter(l => l.bridge).length === 1));

// an old swap (older than 30 minutes) is ignored
await patch(`e/${entry}/live/swap/3`, { at: Date.now() - 3 * 3600000, lap: 3, stintLaps: 3, pos: 12, from: 'A', to: 'B', src: 'old' });
await sleep(1200);
ok('a stale swap does not close anything', await p.evaluate(() => S.raceLog.filter(l => l.bridge).length === 1 && !S.stints[1].done));

// a driver iRacing names differently from the roster: no button, a clear note
await patch(`e/${entry}/live/fuel`, { t: Date.now(), src: 'Ana rig', drv: 'Ana S. Racing', fuel: 50, fpl: 3.1, n: 4 });
await p.evaluate(() => v2Render()); await sleep(1200);
const nm = await p.evaluate(() => ({ use: el('lc-use').style.display, note: el('lc-note').textContent }));
ok('unknown driver name: no Use button, note explains', nm.use === 'none' && /not on the driver list/.test(nm.note), nm);

// stale track data: position falls back and dot goes to warn/hidden
await patch(`e/${entry}/live/track`, { t: Date.now() - 10 * 60000, src: 'Michael rig', lap: 14, pos: 9, cpos: 3, drv: 'Michael Kelly' });
await patch(`e/${entry}/live/fuel`, { t: Date.now() - 12 * 60000, src: 'Michael rig', drv: 'Michael Kelly', fuel: 20, fpl: 3.4, n: 5 });
await p.evaluate(() => v2Render());
await sleep(1300);
const stale = await p.evaluate(() => ({ logged: S.stints.filter(s => s.position).slice(-1)[0].position, fuel: el('lc-fuel').textContent, dot: el('live-car-dot').className, pos: el('race-pos') && el('race-pos').textContent, shown: el('live-car').style.display !== 'none' }));
ok('old data is not shown as live; position falls back to the logged stint', !/\bok\b|warn/.test(stale.dot) && stale.fuel === '—' && stale.pos === stale.logged, stale);

// v1 page with the same live data does not crash
const p1 = await browser.newPage();
p1.on('pageerror', e => errors.push('v1: ' + e.message));
await p1.evaluateOnNewDocument(FAKE_WS);
await p1.goto(BASE + '/index.html', { waitUntil: 'load' });
await sleep(1500);
await p1.evaluate((entry) => { __ws.readyState = 1; __ws.onopen(); __ws.onmessage({ data: JSON.stringify({ type: 'snapshot', state: { [`e/${entry}/live/fuel`]: { t: Date.now(), fuel: 30, fpl: 3.3, n: 5 } } }) }); }, entry);
await sleep(1200);
ok('v1 tolerates live data with no errors', !errors.some(e => e.startsWith('v1')));

console.log(results.join('\n'));
console.log('PAGE ERRORS', errors);
await browser.close();

/* LUMINARY v2 — boot, navigation and the Pit Wall screen.

   Everything else on this page is v1's components: same ids, same data-action
   attributes, same delegated dispatcher from js/actions.js. That is deliberate.
   It means every function v1 has works here unchanged and stays covered by v1's
   72 tests, and this file only has to own what is genuinely new: the three
   destinations, and the live race screen.

   main.js (v1's boot) is NOT loaded. This is the boot sequence instead. */

const V2_BUILD = '2026-12-18.2';

const q = s => document.querySelector(s);
const qa = s => [...document.querySelectorAll(s)];
const pad2 = n => String(n).padStart(2, '0');

function fmtCountdown(ms) {
  if (ms == null || !isFinite(ms)) return '—';
  const t = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  return h > 0 ? h + ':' + pad2(m) + ':' + pad2(s) : m + ':' + pad2(s);
}
function drvLabel(name) {
  const d = (S.drivers || []).find(x => x.name === name);
  return d ? (d.handle || d.name) : (name || '');
}

/* ---------- navigation ---------- */
let V2_SCREEN = 'pit';
function v2Go(screen) {
  V2_SCREEN = screen;
  qa('.v2-screen').forEach(s => s.classList.toggle('on', s.id === 'screen-' + screen));
  qa('#v2-nav button').forEach(b => b.classList.toggle('on', b.dataset.v2 === screen));
  q('#v2-main').scrollTop = 0;
  // Each destination refreshes the v1 components it owns.
  try {
    if (screen === 'strategy') { renderSchedule(); loadSchMeta(); buildAvail(); }
    if (screen === 'team') {
      populateConfig(); buildCatalogLists(); renderDriverList();
      renderSettingsTable(); renderTNotes(); renderChecklists();
      renderGoals(); renderArchive(); checkPrereqs();
    }
  } catch (e) {}
  v2Render();
}

/* A region being typed into must never be rebuilt: on iOS that drops focus and
   closes the keyboard. v2 re-renders every second, so this matters here. */
function holdsFocus(sel) {
  const root = q(sel), a = document.activeElement;
  if (!root || !a || a === document.body) return false;
  return root.contains(a);
}
function openSheet(id) { q('#sheet-' + id).classList.add('on'); v2Render(); }
function closeSheets() { qa('.sheet').forEach(s => s.classList.remove('on')); }

/* ---------- PIT WALL ---------- */
function renderPitWall() {
  const now = Date.now();
  const stints = S.stints || [];
  const cur = stints.find(s => !s.done && s.startMs <= now && s.endMs > now);
  const next = stints.find(s => s.startMs > now);
  let rs = null; try { rs = raceStart(); } catch (e) {}
  const end = rs ? rs.getTime() + (parseFloat(S.config.dur) || 0) * 3600000 : null;

  const hero = q('#hero-time'), label = q('#hero-label'), sub = q('#hero-sub');
  hero.classList.remove('urgent', 'soon');

  if (cur) {
    const left = cur.endMs - now;
    label.textContent = 'Swap in';
    hero.textContent = fmtCountdown(left);
    // Colour IS the message: amber inside 15 minutes, red and pulsing inside 5.
    if (left < 5 * 60000) hero.classList.add('urgent');
    else if (left < 15 * 60000) hero.classList.add('soon');
    sub.textContent = (drvLabel(cur.driver) || 'Unassigned') + ' · stint #' + cur.num;
  } else if (next) {
    label.textContent = 'Starts in';
    hero.textContent = fmtCountdown(next.startMs - now);
    sub.textContent = (drvLabel(next.driver) || 'Needs a driver') + ' opens';
  } else if (end && now >= end && stints.length) {
    label.textContent = 'Race complete';
    hero.textContent = '✓';
    sub.textContent = stints.length + ' stints run';
  } else {
    label.textContent = 'No active stint';
    hero.textContent = '—';
    sub.textContent = stints.length ? 'Waiting for the green flag' : 'Set up an event to begin';
  }

  q('#race-cur').textContent = cur ? (drvLabel(cur.driver) || 'Unassigned') : '—';
  q('#race-cur-sub').textContent = cur ? ('Stint #' + cur.num) : '';
  q('#race-next').textContent = next ? (drvLabel(next.driver) || 'Needs driver') : '—';
  q('#race-next-sub').textContent = next ? ('Stint #' + next.num) : '';

  // Position: the bridge's live figure while it is fresh, else the last logged.
  const positions = stints.filter(s => s.position);
  const lt = liveTrackFresh(now);
  q('#race-pos').textContent = lt && (lt.cpos || lt.pos) ? ordinal(lt.cpos || lt.pos)
    : (positions.length ? positions[positions.length - 1].position : '—');
  q('#race-left').textContent = end ? (now >= end ? 'Done' : fmtDurHM(end - now)) : '—';
  q('#race-stint').textContent = cur ? ('#' + cur.num + ' / ' + stints.length)
    : (stints.length ? '– / ' + stints.length : '—');

  let ig = '—';
  if (rs && S.config.ighr !== '' && S.config.ighr != null) {
    const mins = Math.floor((parseFloat(S.config.ighr) || 0) * 60
      + Math.max(0, now - rs.getTime()) / 60000) % 1440;
    ig = pad2(Math.floor(mins / 60)) + ':' + pad2(mins % 60);
  }
  q('#race-ig').textContent = ig;
  renderLiveCar(now);
}

/* ---------- PIT WALL: live data from the iRacing bridge ---------- */
const LIVE_FRESH_MS = 3 * 60000;     // older than this and it is history, say so
function liveTrackFresh(now) {
  const car = typeof liveCarFor === 'function' ? liveCarFor(S.activeEntry) : null;
  const t = car && car.track;
  return t && t.t && now - t.t < LIVE_FRESH_MS ? t : null;
}
function fmtAgo(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? s + ' s ago' : s < 3600 ? Math.floor(s / 60) + ' min ago' : Math.floor(s / 3600) + ' h ago';
}
function fmtLapTime(sec) {
  if (!sec || sec <= 0) return '';
  const m = Math.floor(sec / 60), s = sec - m * 60;
  return m + ':' + (s < 10 ? '0' : '') + s.toFixed(1);
}
function renderLiveCar(now) {
  const box = q('#live-car');
  if (!box) return;
  const car = typeof liveCarFor === 'function' ? liveCarFor(S.activeEntry) : null;
  const tr = car && car.track, fu = car && car.fuel;
  if (!tr && !fu) { box.style.display = 'none'; return; }
  box.style.display = '';
  const newest = Math.max((tr && tr.t) || 0, (fu && fu.t) || 0);
  const age = now - newest;
  const dot = q('#live-car-dot');
  dot.className = 'dot' + (age < 90000 ? ' ok' : age < LIVE_FRESH_MS ? ' warn' : '');
  const src = (tr && tr.src) || (fu && fu.src) || 'bridge';
  q('#live-car-src').textContent = 'iRacing via ' + src + ' · ' + fmtAgo(age)
    + (tr && tr.sess && tr.sess !== 'Race' ? ' · ' + tr.sess : '');

  // Fuel is only real if it came from the rig that is driving right now.
  const fuelOk = fu && fu.t && now - fu.t < 10 * 60000;
  q('#lc-fuel').textContent = fuelOk ? fu.fuel.toFixed(1) + ' L' : '—';
  q('#lc-fpl').textContent = fuelOk && fu.fpl ? fu.fpl.toFixed(2) + ' L' : '—';
  const tgt = fuelOk && typeof liveFuelTarget === 'function' ? liveFuelTarget(fu) : null;
  const planned = tgt && tgt.kind !== 'nomatch' ? tgt.planned : NaN;
  q('#lc-fpl-sub').textContent = fuelOk && fu.fpl
    ? (isFinite(planned) ? (tgt.kind === 'driver' ? tgt.name.split(' ')[0] + "'s plan " : 'Plan ') + planned.toFixed(2) + ' · ' : '') + fu.n + ' green lap' + (fu.n === 1 ? '' : 's')
    : (fuelOk ? 'Measuring, needs a full green lap' : '');
  q('#lc-left').textContent = fuelOk && fu.lapsLeft ? fu.lapsLeft.toFixed(1) : '—';
  q('#lc-lap').textContent = tr && tr.lap != null && tr.lap >= 0 ? tr.lap : '—';
  q('#lc-lap-sub').textContent = tr ? [tr.drv, fmtLapTime(tr.last), tr.pit ? 'Pit road' : ''].filter(Boolean).join(' · ') : '';

  let note = '';
  if (!fuelOk) note = 'Fuel appears when the driver in the car runs the bridge on their rig.';
  else if (fu.drv && tr && tr.drv && fu.drv !== tr.drv) note = 'Fuel is from ' + fu.drv + "'s stint; " + tr.drv + ' is driving now.';
  if (fuelOk && tgt && tgt.kind === 'nomatch' && fu.n >= 3) note = (note ? note + ' ' : '') + (tgt.name || 'This driver') + ' is not on the driver list under that name, so the plan cannot use this figure yet.';
  q('#lc-note').textContent = note;

  // Offer to update the plan only once the figure is worth trusting.
  const use = q('#lc-use');
  const differs = fuelOk && fu.fpl && fu.n >= 3 && tgt && tgt.kind !== 'nomatch'
    && (!isFinite(planned) || Math.abs(fu.fpl - planned) >= 0.02);
  use.style.display = differs ? '' : 'none';
  if (differs) use.textContent = 'Use ' + fu.fpl.toFixed(2) + ' L/lap' + (tgt.kind === 'driver' ? ' for ' + tgt.name.split(' ')[0] : ' in the plan');
}

/* ---------- STRATEGY: stints as cards ---------- */
function renderStintCards() {
  const now = Date.now();
  const list = q('#plan-list');
  if (!list || holdsFocus('#plan-list')) return;
  if (!S.stints || !S.stints.length) {
    list.innerHTML = '<div class="v2-card">No schedule yet. Set the event up on Team, then the schedule builds itself.</div>';
    return;
  }
  list.innerHTML = S.stints.map((s, i) => {
    const live = !s.done && s.startMs <= now && s.endMs > now;
    return '<div class="stint' + (live ? ' live' : '') + (s.done ? ' done' : '')
      + '" data-action="stint.note" data-i="' + i + '">'
      + '<div class="n">' + s.num + '</div>'
      + '<div><div class="who">' + esc(drvLabel(s.driver) || 'Needs driver') + '</div>'
      + '<div class="when">' + fmtGMT(new Date(s.startMs)) + ' → ' + fmtGMT(new Date(s.endMs)) + ' GMT'
      + (s.laps ? ' · ' + s.laps + ' laps' : '')
      + (s.position ? ' · ' + esc(s.position) : '')
      + (s.damage ? ' · ⚠' : '') + '</div></div>'
      + '<div class="go">›</div></div>';
  }).join('');
}

/* ---------- sheets ---------- */
function renderEntriesSheet() {
  if (holdsFocus('#sheet-entries')) return;
  const ids = Object.keys(S.entries || {});
  q('#v2-entries').innerHTML = ids.map(id => {
    const s = entrySummary(id);
    return '<div class="ecard' + (id === S.activeEntry ? ' on' : '') + '" data-v2act="entry-go" data-id="' + esc(id) + '">'
      + '<div class="nm"><b>' + esc(s.name) + '</b><span>'
      + esc([s.car, s.track].filter(Boolean).join(' · ') || 'Not set up')
      + (s.driver ? ' · ' + esc(s.driver) : '') + (s.remaining ? ' · ' + s.remaining : '')
      + '</span></div>'
      + '<button class="ecard-del" data-v2act="entry-del" data-id="' + esc(id) + '">✕</button></div>';
  }).join('');
}

/* ---------- render ---------- */
function v2Render() {
  try {
    const logo = q('#v2-logo');
    const want = (S.team && S.team.logo) || '../assets/logo.svg';
    if (logo.getAttribute('src') !== want) logo.setAttribute('src', want);
    const dot = q('#v2-sync-dot');
    dot.className = 'dot' + (!LIVE_KEY ? '' : (_liveOpen ? ' ok' : ' warn'));

    if (V2_SCREEN === 'pit') { renderPitWall(); try { updateDash(); renderStatusLog(); } catch (e) {} }
    else if (V2_SCREEN === 'strategy') renderStintCards();

    try { renderCollapseSummaries(); } catch (e) {}
    if (q('#sheet-entries').classList.contains('on')) renderEntriesSheet();
  } catch (e) { /* never let a render error stop the clock */ }
}

/* v1's loadState() lives in main.js, which v2 does not load, so v2 needs its
   own. Same shape: read the saved state, fill in anything missing, then build
   the dropdowns and render every shared component once.

   Getting this wrong is expensive and quiet: the first version called
   loadState() anyway, which threw "not defined", aborted the rest of boot, and
   left the app with no clock interval and a splash screen that never lifted. */
function v2LoadState() {
  try {
    const raw = localStorage.getItem('lum4');
    if (raw) {
      const p = JSON.parse(raw);
      S = { ...S, ...p };
      if (!S.drivers || !S.drivers.length) S.drivers = [];
      if (!S.checks) S.checks = JSON.parse(JSON.stringify(DEFAULT_CHECKS));
      if (!S.settingCols) S.settingCols = JSON.parse(JSON.stringify(DC));
      if (!S.goals) S.goals = [];
      if (!S.tnotes) S.tnotes = [];
      if (!S.schMeta) S.schMeta = {};
      if (!S.raceLog) S.raceLog = [];
      if (!S.team) S.team = { name: '', logo: '' };
      if (!S.config.sim) S.config.sim = '';
    }
  } catch (e) {}
  ensureEntries();
  const step = fn => { try { fn(); } catch (e) {} };
  step(buildHourOpts); step(buildTimeDDs);
  step(populateConfig); step(buildCatalogLists);
  step(renderDriverList); step(renderSettingsTable); step(renderTNotes);
  step(renderChecklists); step(renderGoals); step(renderGoalsDash);
  step(buildAvail); step(renderSchedule); step(loadSchMeta);
  step(renderArchive); step(renderStatusLog);
  step(updateDash); step(checkPrereqs);
  step(applyCollapse); step(renderCollapseSummaries);
}

/* ---------- boot ---------- */
function v2Init() {
  /* v2's own navigation. Everything else on the page is handled by v1's
     delegated dispatcher, which initDelegation() below switches on. */
  document.addEventListener('click', e => {
    const nav = e.target.closest('[data-v2]');
    if (nav) {
      const t = nav.dataset.v2;
      if (t === 'close') { closeSheets(); return; }
      if (t === 'entries') { openSheet('entries'); renderEntriesSheet(); return; }
      // 'team' is the bottom-nav SCREEN; the sync dialog is 'team-sync'.
      if (t === 'team-sync') { try { openTeamPanel(); } catch (err) {} return; }
      v2Go(t); return;
    }
    const a = e.target.closest('[data-v2act]');
    if (!a) return;
    const act = a.dataset.v2act;
    if (act === 'entry-go') { switchEntry(a.dataset.id); closeSheets(); v2Go(V2_SCREEN); }
    else if (act === 'entry-new') { addEntry(); renderEntriesSheet(); v2Render(); }
    else if (act === 'entry-del') { deleteEntry(a.dataset.id); renderEntriesSheet(); v2Render(); }
    else if (act === 'use-live-fpl') { useLiveFuel(); v2Render(); }
  });

  initDelegation();          // v1's dispatcher drives every shared component
  v2LoadState();
  try { liveInit(); } catch (e) {}
  const bs = el('build-stamp'); if (bs) bs.textContent = V2_BUILD;

  v2Go('pit');
  setInterval(v2Render, 1000);   // the clock is the product

  /* The fade is started from a double rAF so it never begins on a blocked main
     thread and drop its first frames. But rAF does NOT fire in a backgrounded
     or non-painting tab, and relying on it alone left the splash stuck at full
     opacity forever, i.e. an app that looks permanently broken. So there is a
     hard fallback that lifts it regardless. Smooth when it can be, gone either
     way. */
  let splashLifted = false;
  const liftSplash = () => {
    if (splashLifted) return;
    splashLifted = true;
    const sp = q('#v2-splash');
    if (!sp) return;
    sp.classList.add('gone');
    setTimeout(() => { if (sp.parentNode) sp.remove(); }, 850);
  };
  setTimeout(() => {
    requestAnimationFrame(() => requestAnimationFrame(liftSplash));
    setTimeout(liftSplash, 400);   // fires if rAF never does
  }, 1400);
}

v2Init();

/* Offline launch. The worker lives at the site root (it is shared with v1), so
   v2 registers it with the root as scope. It serves v2 network first, so this
   only ever matters when there is no signal. Never fatal: v2 works without it. */
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('../sw.js', { scope: '../' }).catch(() => {});
  });
}

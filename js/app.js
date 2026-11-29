import { AguaClient } from './agua.js';
import { DemoBackend } from './demo.js';
import { toState } from './stove.js';
import {
  DAYS, OFF, fmtSlot, readSchedule, isOn, isUsed, setProgramOn, programError,
  scheduleWrites, describeNext, clockDrift, clockWrites, weekday,
} from './schedule.js';

const $ = (id) => document.getElementById(id);
const KEY = 'poele.session';
const EMAIL_KEY = 'poele.email';
const HIDDEN_FANS_KEY = 'poele.hiddenFans';
const POLL_MS = { real: 30000, demo: 4000 };
const SEND_DELAY_MS = 1200;

// --- Stockage (protégé : peut échouer en navigation privée) ------------
const store = {
  get(k) {
    try { return JSON.parse(localStorage.getItem(k) ?? sessionStorage.getItem(k)); } catch { return null; }
  },
  set(k, v, persist = true) {
    try {
      (persist ? localStorage : sessionStorage).setItem(k, JSON.stringify(v));
      (persist ? sessionStorage : localStorage).removeItem(k);
    } catch { /* stockage indisponible */ }
  },
  del(k) {
    try { localStorage.removeItem(k); sessionStorage.removeItem(k); } catch { /* idem */ }
  },
};

// --- État de l'application ---------------------------------------------
let backend = null;
let mode = null; // 'real' | 'demo'
let state = null;
let pollTimer = null;
let reading = false;
let busy = 0; // nombre de commandes en cours
let pendingTarget = null;
let targetTimer = null;
let queue = Promise.resolve();
let sched = null; // programmation lue sur le poêle
let draft = null; // programmation en cours de modification (non enregistrée)
let saving = false;
let lastValues = null; // derniers registres lus, pour recalculer l'état sans relire le poêle
// Ventilateurs masqués par l'utilisateur : le cloud en déclare parfois que le poêle n'a pas.
let hiddenFans = (() => { const h = store.get(HIDDEN_FANS_KEY); return Array.isArray(h) ? h : []; })();
// Valeurs écrites que le poêle n'a pas encore reflétées : le cloud renvoie souvent
// l'ancienne valeur juste après une écriture. On les garde affichées jusqu'à confirmation.
const PENDING_MS = 120000;
const written = new Map(); // reg_key -> { value, until }

function applyWritten(values) {
  const now = Date.now();
  for (const [key, w] of written) {
    if (values[key] === w.value || now > w.until || !(key in values)) written.delete(key);
    else values[key] = w.value;
  }
  return values;
}

/** Écrit un réglage et le garde affiché jusqu'à ce que le poêle le confirme. */
function writeSetting(key, value, label) {
  return command(async (b) => {
    await b.write(key, value);
    written.set(key, { value, until: Date.now() + PENDING_MS });
  }, label);
}

function makeClient(session, persist) {
  return new AguaClient({
    session,
    onSession: (s) => store.set(KEY, s, persist),
  });
}

// --- Démarrage ----------------------------------------------------------
function boot() {
  const saved = store.get(KEY);
  if (saved?.token) {
    const persist = (() => { try { return localStorage.getItem(KEY) !== null; } catch { return false; } })();
    start(makeClient(saved, persist), 'real');
  } else {
    showLogin();
  }
}

function showLogin(message = '') {
  stopPolling();
  $('app').hidden = true;
  $('login').hidden = false;
  $('login-error').textContent = message;
  const email = store.get(EMAIL_KEY);
  if (email) $('email').value = email;
  ($('email').value ? $('pw') : $('email')).focus();
}

function start(b, m) {
  backend = b;
  mode = m;
  state = null;
  written.clear();
  sched = draft = null;
  $('login').hidden = true;
  $('app').hidden = false;
  $('demo-badge').hidden = m !== 'demo';
  $('logout').textContent = m === 'demo' ? 'Quitter la démo' : 'Se déconnecter';
  render();
  refresh();
}

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const email = $('email').value.trim();
  const password = $('pw').value;
  const persist = $('remember').checked;
  const btn = $('login-btn');
  btn.disabled = true;
  btn.textContent = 'Connexion…';
  $('login-error').textContent = '';
  try {
    const client = makeClient(store.get(KEY)?.appId ? { appId: store.get(KEY).appId } : {}, persist);
    await client.login(email, password);
    await client.init();
    store.set(EMAIL_KEY, email);
    $('pw').value = '';
    start(client, 'real');
  } catch (err) {
    $('login-error').textContent = err.message;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Se connecter';
  }
});

$('demo-btn').addEventListener('click', () => start(new DemoBackend(), 'demo'));

$('logout').addEventListener('click', () => {
  if (mode === 'real') {
    const appId = backend.session?.appId;
    store.del(KEY);
    if (appId) store.set(KEY, { appId });
  }
  backend = null;
  showLogin();
});

// --- Lecture périodique -------------------------------------------------
function stopPolling() {
  clearTimeout(pollTimer);
  pollTimer = null;
}

function schedule() {
  stopPolling();
  if (!backend || document.hidden) return;
  pollTimer = setTimeout(refresh, POLL_MS[mode]);
}

async function refresh({ manual = false } = {}) {
  if (!backend || reading) return;
  if (busy) return schedule(); // on relira après la commande
  reading = true;
  $('refresh').classList.add('spin');
  const b = backend;
  try {
    const values = await b.readAll();
    if (b !== backend) return;
    lastValues = applyWritten(values);
    state = toState(lastValues, b, { hiddenFans });
    sched = readSchedule(values, b);
    if (draft && !sched) draft = null;
    if (draft) draft.enabled = sched.enabled; // l'interrupteur s'applique tout de suite, hors brouillon
    render();
  } catch (err) {
    handleError(err, manual);
  } finally {
    reading = false;
    $('refresh').classList.remove('spin');
    schedule();
  }
}

function handleError(err, loud = true) {
  if (err.auth) return showLogin(err.message);
  if (loud || !state) toast(err.message, true);
  if (!state) {
    $('status-label').textContent = 'Poêle injoignable';
    $('status-dot').className = 'dot alarm';
  }
}

$('refresh').addEventListener('click', () => refresh({ manual: true }));
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && backend) refresh();
  else stopPolling();
});

// --- Commandes (une à la fois : le poêle traite les écritures en série) --
function command(fn, label) {
  busy++;
  render();
  const run = queue.then(() => fn(backend));
  queue = run.catch(() => {});
  return run
    .then(async () => {
      busy--;
      if (label) toast(label);
      // relecture pour refléter le nouvel état
      if (!busy) await refresh();
      return true;
    })
    .catch((err) => {
      busy--;
      handleError(err);
      render();
      return false;
    });
}

$('power').addEventListener('click', () => {
  if (!state) return;
  const turnOn = !state.on;
  state.on = turnOn;
  state.status = turnOn
    ? { code: 1, label: 'Démarrage demandé…', phase: 'starting' }
    : { code: 6, label: 'Extinction demandée…', phase: 'stopping' };
  command((b) => b.setOn(turnOn), turnOn ? 'Allumage lancé' : 'Extinction lancée');
});

function nudgeTarget(delta) {
  if (!state || state.target === null) return;
  const { min, max } = state.targetLimits;
  const base = pendingTarget ?? state.target;
  setPendingTarget(Math.min(max, Math.max(min, base + delta)));
}

function setPendingTarget(v) {
  if (v === (pendingTarget ?? state.target)) return;
  pendingTarget = v;
  render();
  clearTimeout(targetTimer);
  targetTimer = setTimeout(() => {
    const value = pendingTarget;
    writeSetting('temp_air_set', value, `Consigne réglée à ${value} °C`).finally(() => {
      if (pendingTarget === value) pendingTarget = null;
      render();
    });
    if (state) state.target = value;
  }, SEND_DELAY_MS);
}

$('minus').addEventListener('click', () => nudgeTarget(-1));
$('plus').addEventListener('click', () => nudgeTarget(1));

$('levels').addEventListener('click', (e) => {
  const btn = e.target.closest('.level');
  if (!btn || !state) return;
  const value = Number(btn.dataset.value);
  if (value === state.level) return;
  state.level = value;
  btn.classList.add('sending');
  writeSetting('power_set', value, `Puissance ${value}`);
});

$('fans').addEventListener('click', (e) => {
  const hide = e.target.closest('.fan-hide');
  if (hide && state) {
    const fan = state.fans.find((f) => f.key === hide.closest('[data-key]').dataset.key);
    if (fan && confirm(`Masquer « ${fan.label} » ?\n\nÀ faire si votre poêle n'a pas ce ventilateur. Vous pourrez le réafficher en bas de la page.`)) {
      setHiddenFans([...hiddenFans, fan.key]);
    }
    return;
  }
  const btn = e.target.closest('.level');
  if (!btn || !state) return;
  const key = btn.closest('[data-key]').dataset.key;
  const fan = state.fans.find((f) => f.key === key);
  const value = Number(btn.dataset.value);
  if (!fan || value === fan.value) return;
  fan.value = value;
  btn.classList.add('sending');
  writeSetting(key, value, `${fan.label} : ${fanText(fan, value)}`);
});

const fanText = (fan, v) => fan.labels[v] || String(v);

function setHiddenFans(keys) {
  hiddenFans = keys;
  if (keys.length) store.set(HIDDEN_FANS_KEY, keys);
  else store.del(HIDDEN_FANS_KEY);
  if (state && lastValues) state.fans = toState(lastValues, backend, { hiddenFans }).fans;
  render();
}

$('show-fans').addEventListener('click', () => setHiddenFans([]));

// --- Molette tactile ----------------------------------------------------
const SWEEP = 270;
const START = 135; // degrés, sens horaire depuis l'axe x
function pointOn(f) {
  const a = ((START + SWEEP * f) * Math.PI) / 180;
  return { x: 100 + 88 * Math.cos(a), y: 100 + 88 * Math.sin(a) };
}

(() => {
  const dial = $('dial');
  let dragging = false;
  const valueFromEvent = (e) => {
    const r = dial.getBoundingClientRect();
    const x = ((e.clientX - r.left) / r.width) * 200 - 100;
    const y = ((e.clientY - r.top) / r.height) * 200 - 100;
    let deg = (Math.atan2(y, x) * 180) / Math.PI;
    deg = (deg - START + 360) % 360;
    if (deg > SWEEP) deg = deg > SWEEP + (360 - SWEEP) / 2 ? 0 : SWEEP;
    const { min, max } = state.targetLimits;
    return Math.round(min + (deg / SWEEP) * (max - min));
  };
  dial.addEventListener('pointerdown', (e) => {
    if (!state || state.target === null) return;
    // seulement près de l'anneau, pas au centre
    const r = dial.getBoundingClientRect();
    const dx = e.clientX - (r.left + r.width / 2);
    const dy = e.clientY - (r.top + r.height / 2);
    if (Math.hypot(dx, dy) < r.width * 0.3) return;
    dragging = true;
    dial.classList.add('dragging');
    dial.setPointerCapture(e.pointerId);
    setPendingTarget(valueFromEvent(e));
  });
  dial.addEventListener('pointermove', (e) => { if (dragging) setPendingTarget(valueFromEvent(e)); });
  const end = () => { dragging = false; dial.classList.remove('dragging'); };
  dial.addEventListener('pointerup', end);
  dial.addEventListener('pointercancel', end);
})();

// --- Affichage ----------------------------------------------------------
const fmt = (v, digits = 0) => (v === null || v === undefined ? '--' : Number(v).toLocaleString('fr-FR', { maximumFractionDigits: digits, minimumFractionDigits: digits }));

/** Boutons de niveau (puissance, ventilateurs) de lim.min à lim.max. */
function renderLevels(el, lim, current, text, name) {
  const count = lim.max - lim.min + 1;
  if (el.childElementCount !== count) {
    el.innerHTML = '';
    for (let v = lim.min; v <= lim.max; v++) {
      const b = document.createElement('button');
      b.className = 'level';
      b.type = 'button';
      b.role = 'radio';
      b.dataset.value = v;
      b.style.setProperty('--h', `${((v - lim.min + 1) / count) * 100}%`);
      const span = document.createElement('span');
      span.textContent = text(v);
      b.append(span);
      b.setAttribute('aria-label', `${name} ${text(v)}`);
      el.append(b);
    }
  }
  for (const b of el.children) {
    b.setAttribute('aria-checked', String(Number(b.dataset.value) === current));
    if (!busy) b.classList.remove('sending');
  }
}

function render() {
  const s = state;
  $('name').textContent = s?.name || (mode === 'demo' ? 'Poêle du salon' : 'Mon poêle');
  $('model').textContent = s?.model || '';
  if (!s) {
    $('status-label').textContent = 'Lecture du poêle…';
    $('status-dot').className = 'dot';
    $('power').disabled = true;
    $('minus').disabled = $('plus').disabled = true;
    renderSchedule();
    return;
  }

  const phase = s.status.phase;
  $('status-label').textContent = s.status.label;
  $('status-dot').className = `dot ${phase}`;
  $('flame').classList.toggle('lit', phase === 'on' || phase === 'starting');

  // Alarme
  $('alarm').hidden = !s.alarm && phase !== 'alarm';
  $('alarm-title').textContent = s.alarm?.label || s.status.label;
  $('alarm-text').textContent = 'Consultez le poêle ; un réarmement manuel peut être nécessaire.';

  // Consigne et molette
  const target = pendingTarget ?? s.target;
  const { min, max } = s.targetLimits;
  $('target').textContent = fmt(target);
  $('room').textContent = fmt(s.room, 1);
  const f = target === null ? 0 : (target - min) / (max - min);
  $('dial-arc').style.strokeDashoffset = String(100 - Math.max(0, Math.min(1, f)) * 100);
  const k = pointOn(Math.max(0, Math.min(1, f)));
  $('dial-knob').setAttribute('cx', k.x);
  $('dial-knob').setAttribute('cy', k.y);
  const rf = s.room === null ? null : Math.max(0, Math.min(1, (s.room - min) / (max - min)));
  $('dial-room').style.display = rf === null ? 'none' : '';
  if (rf !== null) {
    const p = pointOn(rf);
    $('dial-room').setAttribute('cx', p.x);
    $('dial-room').setAttribute('cy', p.y);
  }
  $('dial').classList.toggle('off', !s.on);
  $('minus').disabled = target === null || target <= min;
  $('plus').disabled = target === null || target >= max;
  $('pending').textContent = pendingTarget !== null ? 'Envoi au poêle…' : busy ? 'Commande en cours…' : '';

  // Marche / arrêt
  const p = $('power');
  p.disabled = busy > 0;
  p.setAttribute('aria-pressed', String(s.on));
  $('power-title').textContent = s.on ? 'Éteindre' : 'Allumer';
  $('power-sub').textContent = s.on
    ? (phase === 'standby' ? 'En veille, il se rallumera si besoin' : 'Le poêle fonctionne')
    : phase === 'stopping' ? 'Extinction en cours' : 'Le poêle est éteint';

  // Puissance
  const lim = s.levelLimits;
  const levels = $('levels');
  if (lim) renderLevels(levels, lim, s.level, (v) => String(v), 'Puissance');
  levels.closest('.card').hidden = !lim;
  // Ventilation
  const fansEl = $('fans');
  const sig = s.fans.map((f) => `${f.key}:${f.min}-${f.max}`).join('|');
  if (fansEl.dataset.sig !== sig) {
    fansEl.dataset.sig = sig;
    fansEl.innerHTML = '';
    for (const f of s.fans) {
      const row = document.createElement('div');
      row.className = 'fan';
      row.dataset.key = f.key;
      row.innerHTML = `<div class="fan-head"><span class="fan-name"></span><span class="fan-side"><span class="muted"></span><button type="button" class="link fan-hide">Masquer</button></span></div><div class="levels" role="radiogroup"></div>`;
      row.querySelector('.fan-name').textContent = f.label;
      row.querySelector('.fan-hide').setAttribute('aria-label', `Masquer ${f.label}`);
      row.querySelector('.levels').setAttribute('aria-label', f.label);
      fansEl.append(row);
    }
  }
  s.fans.forEach((f, i) => {
    const row = fansEl.children[i];
    row.querySelector('.fan-head .muted').textContent = f.value === null ? '' : fanText(f, f.value);
    renderLevels(row.querySelector('.levels'), f, f.value, (v) => fanText(f, v), f.label);
  });
  // Un seul ventilateur : pas de sous-titre, la valeur va dans l'en-tête de la carte
  // (seul le bouton « Masquer » reste sous l'en-tête).
  const single = s.fans.length === 1;
  fansEl.classList.toggle('single', single);
  $('fan-value').textContent = single && s.fans[0].value !== null ? fanText(s.fans[0], s.fans[0].value) : '';
  $('fans-card').hidden = !s.fans.length;
  $('show-fans').hidden = !hiddenFans.length;

  $('real-power').textContent = s.realPower ? `Puissance réelle ${s.realPower}` : '';

  // Tuiles
  $('flue').textContent = fmt(s.flue);
  $('water-tile').hidden = s.water === null;
  $('water').textContent = fmt(s.water, 1);
  $('updated').textContent = new Date(s.updatedAt).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });

  renderSchedule();
}

// --- Onglets ------------------------------------------------------------
const VIEW_HASH = '#programmation';
function showView(name, updateUrl = true) {
  const prog = name === 'prog';
  $('view-home').hidden = prog;
  $('view-prog').hidden = !prog;
  $('tab-home').setAttribute('aria-selected', String(!prog));
  $('tab-prog').setAttribute('aria-selected', String(prog));
  $('tab-home').tabIndex = prog ? -1 : 0;
  $('tab-prog').tabIndex = prog ? 0 : -1;
  document.body.classList.toggle('on-prog', prog);
  if (updateUrl && (location.hash === VIEW_HASH) !== prog) {
    history.replaceState(null, '', prog ? VIEW_HASH : location.pathname + location.search);
  }
  window.scrollTo({ top: 0 });
}

document.querySelector('.tabbar').addEventListener('click', (e) => {
  const tab = e.target.closest('.tab');
  if (tab) showView(tab.dataset.view);
});
document.querySelector('.tabbar').addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
  const next = $('tab-home').getAttribute('aria-selected') === 'true' ? 'prog' : 'home';
  showView(next);
  $(next === 'prog' ? 'tab-prog' : 'tab-home').focus();
});
window.addEventListener('hashchange', () => showView(location.hash === VIEW_HASH ? 'prog' : 'home', false));
$('prog-summary').addEventListener('click', () => showView('prog'));
showView(location.hash === VIEW_HASH ? 'prog' : 'home', false);

// --- Programmation ------------------------------------------------------
const view = () => draft ?? sched;
const pendingWrites = () => (draft && sched ? scheduleWrites(sched, draft) : {});
const changedIds = () => new Set(Object.keys(pendingWrites()).map((k) => /^chrono_p(\d+)_/.exec(k)?.[1]).filter(Boolean));
const color = (id) => `c${((id - 1) % 4) + 1}`;
const clamp = (v, { min, max }) => Math.min(max, Math.max(min, v));
const PRESETS = {
  week: [1, 1, 1, 1, 1, 0, 0],
  weekend: [0, 0, 0, 0, 0, 1, 1],
  all: [1, 1, 1, 1, 1, 1, 1],
};

function edit(fn) {
  if (!sched) return;
  draft = fn(structuredClone(draft ?? sched));
  if (!Object.keys(pendingWrites()).length) draft = null;
  renderSchedule();
}
function editProgram(id, fn) {
  edit((d) => {
    d.programs = d.programs.map((p) => (p.id === id ? fn(p) : p));
    return d;
  });
}

$('programs').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn || !view()) return;
  const id = Number(btn.closest('.prog').dataset.id);
  const { act } = btn.dataset;
  const v = view();
  if (act === 'toggle') editProgram(id, (p) => setProgramOn(p, !isOn(p)));
  if (act === 'day') editProgram(id, (p) => { p.days[Number(btn.dataset.day)] = !p.days[Number(btn.dataset.day)]; return p; });
  if (act === 'preset') editProgram(id, (p) => ({ ...p, days: PRESETS[btn.dataset.preset].map(Boolean) }));
  if (act === 'temp') editProgram(id, (p) => ({ ...p, temp: clamp(p.temp + Number(btn.dataset.d), v.tempLimits) }));
  if (act === 'power') editProgram(id, (p) => ({ ...p, power: clamp(p.power + Number(btn.dataset.d), v.powerLimits) }));
});

$('programs').addEventListener('change', (e) => {
  const sel = e.target.closest('select[data-act]');
  if (!sel) return;
  const id = Number(sel.closest('.prog').dataset.id);
  editProgram(id, (p) => ({ ...p, [sel.dataset.act]: Number(sel.value) }));
});

$('prog-enabled').addEventListener('click', async () => {
  if (!sched?.enabledKey || busy) return;
  const on = !sched.enabled;
  sched.enabled = on;
  if (draft) draft.enabled = on;
  render();
  const ok = await command((b) => b.writeMany({ [sched.enabledKey]: Number(on) }), on ? 'Programmation activée' : 'Programmation désactivée');
  if (!ok) refresh();
});

$('save-cancel').addEventListener('click', () => {
  draft = null;
  renderSchedule();
});

$('save-ok').addEventListener('click', async () => {
  const d = draft;
  if (!d || saving) return;
  const bad = d.programs.find((p) => programError(p));
  if (bad) return toast(`Plage ${bad.id} : ${programError(bad)}`, true);
  const items = scheduleWrites(sched, d);
  saving = true;
  renderSchedule();
  const ok = await command((b) => b.writeMany(items), 'Programmation enregistrée');
  saving = false;
  if (ok && draft === d) {
    sched.programs = d.programs;
    draft = null;
  }
  renderSchedule();
});

$('clock-sync').addEventListener('click', () => {
  if (!backend || busy) return;
  const items = clockWrites(new Date(), (k) => backend.has?.(k) ?? true);
  if (!Object.keys(items).length) return;
  command((b) => b.writeMany(items, { checkLimits: false }), "Horloge du poêle mise à l'heure");
});

function daysText(days) {
  const bits = days.map(Number).join('');
  if (bits === '1111111') return 'tous les jours';
  if (bits === '1111100') return 'du lundi au vendredi';
  if (bits === '0000011') return 'le week-end';
  if (bits === '0000000') return 'aucun jour';
  return DAYS.filter((_, i) => days[i]).map((d) => d.label.slice(0, 3).toLowerCase()).join(', ');
}

const SLOT_OPTIONS = Array.from({ length: OFF }, (_, i) => `<option value="${i}">${fmtSlot(i)}</option>`).join('');
const MINUS = '<svg viewBox="0 0 24 24"><path d="M5 12h14"/></svg>';
const PLUS = '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>';

function programCard(p) {
  const el = document.createElement('section');
  el.className = `card prog ${color(p.id)}`;
  el.dataset.id = p.id;
  const stepper = (act, label) => `
    <div class="mini" data-r="${act}-box">
      <span class="mini-label">${label}</span>
      <div class="mini-ctrl">
        <button type="button" class="mini-btn" data-act="${act}" data-d="-1" aria-label="${label} de la plage ${p.id} : moins">${MINUS}</button>
        <output data-r="${act}"></output>
        <button type="button" class="mini-btn" data-act="${act}" data-d="1" aria-label="${label} de la plage ${p.id} : plus">${PLUS}</button>
      </div>
    </div>`;
  el.innerHTML = `
    <div class="prog-head">
      <span class="prog-badge">P${p.id}</span>
      <div class="prog-title">
        <h2>Plage ${p.id}</h2>
        <span class="muted" data-r="summary"></span>
      </div>
      <button type="button" class="switch" role="switch" data-act="toggle" aria-label="Activer la plage ${p.id}"></button>
    </div>
    <div class="prog-body" data-r="body">
      <div class="times">
        <label><span>Allumage</span><select data-act="start" aria-label="Heure d'allumage, plage ${p.id}">${SLOT_OPTIONS}</select></label>
        <svg class="arrow" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14m-5-5 5 5-5 5"/></svg>
        <label><span>Extinction</span><select data-act="stop" aria-label="Heure d'extinction, plage ${p.id}">${SLOT_OPTIONS}</select></label>
      </div>
      <div data-r="days-wrap">
        <div class="days" role="group" aria-label="Jours de la plage ${p.id}">
          ${DAYS.map((d, i) => `<button type="button" class="day" data-act="day" data-day="${i}" aria-label="${d.label}" title="${d.label}">${d.short}</button>`).join('')}
        </div>
        <div class="presets">
          <button type="button" class="chip" data-act="preset" data-preset="week">Lun – ven</button>
          <button type="button" class="chip" data-act="preset" data-preset="weekend">Week-end</button>
          <button type="button" class="chip" data-act="preset" data-preset="all">Tous les jours</button>
        </div>
      </div>
      <div class="prog-sets">${stepper('temp', 'Consigne')}${stepper('power', 'Puissance')}</div>
      <p class="prog-error" data-r="error" role="alert"></p>
    </div>`;
  return el;
}

function renderWeek(v) {
  const week = $('week');
  if (week.childElementCount !== DAYS.length) {
    week.innerHTML = DAYS.map((d) => `<div class="week-row"><span class="week-day">${d.label.slice(0, 3)}</span><div class="week-track"></div></div>`).join('');
  }
  const now = new Date();
  const today = weekday(now);
  const nowPct = ((now.getHours() * 60 + now.getMinutes()) / 1440) * 100;
  [...week.children].forEach((row, i) => {
    row.classList.toggle('today', i === today);
    const segs = v.programs
      .filter((p) => isUsed(p) && p.days[i])
      .map((p) => `<span class="seg ${color(p.id)}" style="left:${(p.start / OFF) * 100}%;width:${((p.stop - p.start) / OFF) * 100}%"></span>`)
      .join('');
    row.querySelector('.week-track').innerHTML = segs + (i === today ? `<span class="now" style="left:${nowPct}%"></span>` : '');
  });
  week.classList.toggle('disabled', !v.enabled);
}

function renderPrograms(v) {
  const box = $('programs');
  const ids = v.programs.map((p) => p.id).join(',');
  if (box.dataset.ids !== ids) {
    box.replaceChildren(...v.programs.map(programCard));
    box.dataset.ids = ids;
  }
  const changed = changedIds();
  v.programs.forEach((p, i) => {
    const el = box.children[i];
    const r = (name) => el.querySelector(`[data-r="${name}"]`);
    const on = isOn(p);
    el.classList.toggle('off', !on);
    el.classList.toggle('changed', changed.has(String(p.id)));
    el.querySelector('[data-act="toggle"]').setAttribute('aria-checked', String(on));
    r('summary').textContent = on
      ? `${fmtSlot(p.start)} → ${fmtSlot(p.stop)}${p.hasDays ? ` · ${daysText(p.days)}` : ''}`
      : 'Désactivée';
    r('body').hidden = !on;
    if (on) {
      el.querySelector('[data-act="start"]').value = String(p.start);
      el.querySelector('[data-act="stop"]').value = String(p.stop);
    }
    r('days-wrap').hidden = !p.hasDays;
    el.querySelectorAll('.day').forEach((b, j) => b.setAttribute('aria-pressed', String(p.days[j])));
    el.querySelectorAll('.chip').forEach((b) => {
      b.setAttribute('aria-pressed', String(PRESETS[b.dataset.preset].join('') === p.days.map(Number).join('')));
    });

    for (const [k, lim, fmtV] of [
      ['temp', v.tempLimits, (x) => (x > 40 ? 'Manuelle' : `${x} °C`)],
      ['power', v.powerLimits, (x) => String(x)],
    ]) {
      const val = p[k];
      r(`${k}-box`).hidden = val === null;
      if (val === null) continue;
      r(k).textContent = fmtV(val);
      const [minus, plus] = r(`${k}-box`).querySelectorAll('button');
      minus.disabled = val <= lim.min;
      plus.disabled = val >= lim.max;
    }
    r('error').textContent = programError(p);
  });
}

function fmtDrift(min) {
  const a = Math.abs(min);
  const txt = a >= 60 ? `${Math.floor(a / 60)} h ${String(a % 60).padStart(2, '0')}` : `${a} min`;
  return `${txt} ${min < 0 ? 'de retard' : "d'avance"}`;
}

function renderClock() {
  const c = sched?.clock;
  $('clock-card').hidden = !c;
  if (!c) return;
  const drift = clockDrift(c);
  const t = new Date(Date.now() + drift * 60e3);
  const txt = t.toLocaleString('fr-FR', { weekday: 'long', hour: '2-digit', minute: '2-digit' });
  const late = Math.abs(drift) >= 3;
  $('clock-txt').textContent = late ? `${txt} · ${fmtDrift(drift)}` : `${txt} · à l'heure`;
  $('clock-card').classList.toggle('warn', late);
  $('clock-sync').disabled = busy > 0;
}

function renderSchedule() {
  const v = view();
  const changed = changedIds();
  const dirty = Boolean(draft);

  // Résumé sur l'onglet « Poêle »
  $('prog-summary').hidden = !sched;
  $('prog-summary').classList.toggle('off', !sched?.enabled);
  $('prog-summary-txt').textContent = sched ? describeNext(sched) : '';
  $('tab-dot').hidden = !dirty;

  $('prog-none').hidden = Boolean(v);
  $('prog-body').hidden = !v;
  $('savebar').hidden = !dirty && !saving;
  document.body.classList.toggle('has-savebar', dirty || saving);
  if (!v) {
    $('prog-none-txt').textContent = state
      ? "Votre poêle ne donne pas accès à sa programmation horaire par le cloud Nobis."
      : 'Lecture du poêle…';
    return;
  }

  const sw = $('prog-enabled');
  sw.hidden = !v.enabledKey;
  sw.setAttribute('aria-checked', String(v.enabled));
  sw.disabled = busy > 0;
  $('prog-next').textContent = v.enabled
    ? describeNext(v)
    : 'Désactivée : le poêle ne suit pas les plages ci-dessous.';

  renderWeek(v);
  renderPrograms(v);
  renderClock();

  const invalid = v.programs.some((p) => programError(p));
  $('save-ok').disabled = saving || busy > 0 || invalid;
  $('save-ok').textContent = saving ? 'Envoi…' : 'Enregistrer';
  $('save-cancel').disabled = saving;
  $('save-msg').textContent = saving
    ? 'Envoi au poêle…'
    : invalid ? 'Corrigez la plage en rouge'
      : changed.size > 1 ? `${changed.size} plages modifiées` : '1 plage modifiée';
}

// --- Notifications ------------------------------------------------------
let toastTimer;
function toast(msg, error = false) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.toggle('error', error);
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), error ? 5000 : 2500);
}

// --- Zoom désactivé ------------------------------------------------------
// iOS Safari ignore user-scalable=no : on bloque le pincement et le double tap.
for (const ev of ['gesturestart', 'gesturechange', 'gestureend']) {
  document.addEventListener(ev, (e) => e.preventDefault(), { passive: false });
}
document.addEventListener('touchmove', (e) => {
  if (e.touches.length > 1) e.preventDefault();
}, { passive: false });
document.addEventListener('dblclick', (e) => e.preventDefault(), { passive: false });

// --- Application installable (hors ligne pour l'interface) --------------
// HTTPS ou localhost : le service worker n'est pas disponible ailleurs.
if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

// Bouton « Installer » quand le navigateur le propose (Chrome, Edge, Android).
// Sur iPhone : Partager puis « Sur l'écran d'accueil ».
let installPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installPrompt = e;
  $('install').hidden = false;
});
$('install').addEventListener('click', async () => {
  if (!installPrompt) return;
  const p = installPrompt;
  installPrompt = null;
  $('install').hidden = true;
  p.prompt();
  await p.userChoice.catch(() => {});
});
window.addEventListener('appinstalled', () => {
  installPrompt = null;
  $('install').hidden = true;
  toast('Application installée');
});

// Hors ligne : l'interface reste disponible, mais le poêle est injoignable.
window.addEventListener('offline', () => { if (mode !== 'demo') toast('Hors ligne : le poêle est injoignable', true); });
window.addEventListener('online', () => {
  toast('Connexion rétablie');
  if (backend && !document.hidden) refresh();
});

boot();

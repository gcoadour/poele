import { AguaClient } from './agua.js';
import { DemoBackend } from './demo.js';
import { toState } from './stove.js';

const $ = (id) => document.getElementById(id);
const KEY = 'poele.session';
const EMAIL_KEY = 'poele.email';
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
    state = toState(values, b);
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
    })
    .catch((err) => {
      busy--;
      handleError(err);
      render();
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
    command((b) => b.write('temp_air_set', value), `Consigne réglée à ${value} °C`).finally(() => {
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
  command((b) => b.write('power_set', value), `Puissance ${value}`);
});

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

function render() {
  const s = state;
  $('name').textContent = s?.name || (mode === 'demo' ? 'Poêle du salon' : 'Mon poêle');
  $('model').textContent = s?.model || '';
  if (!s) {
    $('status-label').textContent = 'Lecture du poêle…';
    $('status-dot').className = 'dot';
    $('power').disabled = true;
    $('minus').disabled = $('plus').disabled = true;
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
  if (lim) {
    const count = lim.max - lim.min + 1;
    if (levels.childElementCount !== count) {
      levels.innerHTML = '';
      for (let v = lim.min; v <= lim.max; v++) {
        const b = document.createElement('button');
        b.className = 'level';
        b.type = 'button';
        b.role = 'radio';
        b.dataset.value = v;
        b.style.setProperty('--h', `${((v - lim.min + 1) / count) * 100}%`);
        b.innerHTML = `<span>${v}</span>`;
        b.setAttribute('aria-label', `Puissance ${v}`);
        levels.append(b);
      }
    }
    for (const b of levels.children) {
      b.setAttribute('aria-checked', String(Number(b.dataset.value) === s.level));
      if (!busy) b.classList.remove('sending');
    }
  }
  levels.closest('.card').hidden = !lim;
  $('real-power').textContent = s.realPower ? `Puissance réelle ${s.realPower}` : '';

  // Tuiles
  $('flue').textContent = fmt(s.flue);
  $('water-tile').hidden = s.water === null;
  $('water').textContent = fmt(s.water, 1);
  $('updated').textContent = new Date(s.updatedAt).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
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

// --- Application installable (hors ligne pour l'interface) --------------
if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

boot();

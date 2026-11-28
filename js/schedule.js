/**
 * Programmation hebdomadaire (« chrono ») des poêles Micronova.
 *
 * Registres (noms du cloud Agua IOT) :
 *   chrono_week_enable_set            programmation activée (0/1)
 *   chrono_pN_start_set / _stop_set   heures par pas de 10 min (0 = 00:00 … 143 = 23:50, 144 = OFF)
 *   chrono_pN_day_<jour>_set          jours actifs (un bit par jour dans le même registre)
 *   chrono_pN_temperature_set         consigne pendant la plage
 *   chrono_pN_power_set               puissance pendant la plage
 *   clock_* / calendar_*              horloge du poêle (utilisée par la programmation)
 */

export const OFF = 144;
export const STEP_MIN = 10;

export const DAYS = [
  { key: 'monday', short: 'L', label: 'Lundi' },
  { key: 'tuesday', short: 'M', label: 'Mardi' },
  { key: 'wednesday', short: 'M', label: 'Mercredi' },
  { key: 'thursday', short: 'J', label: 'Jeudi' },
  { key: 'friday', short: 'V', label: 'Vendredi' },
  { key: 'saturday', short: 'S', label: 'Samedi' },
  { key: 'sunday', short: 'D', label: 'Dimanche' },
];

const ENABLE_KEYS = ['chrono_week_enable_set', 'chrono_general_enable_set'];
const DEFAULT_SLOTS = { 1: [36, 54], 2: [102, 132], 3: [72, 84], 4: [120, 138] };

const pad = (n) => String(n).padStart(2, '0');

/** 0…143 → « 06:30 » ; 144 → « OFF ». */
export function fmtSlot(v) {
  if (v === null || v === undefined || v >= OFF) return 'OFF';
  return `${pad(Math.floor(v / 6))}:${pad((v % 6) * STEP_MIN)}`;
}

/** Jour de la semaine façon poêle : 0 = lundi … 6 = dimanche. */
export const weekday = (date) => (date.getDay() + 6) % 7;

const key = (n, field) => `chrono_p${n}_${field}_set`;
const dayKey = (n, d) => `chrono_p${n}_day_${d}_set`;

/** Lit la programmation dans les valeurs du poêle. `null` si le poêle n'en a pas. */
export function readSchedule(values, backend) {
  const ids = Object.keys(values)
    .map((k) => /^chrono_p(\d+)_start_set$/.exec(k)?.[1])
    .filter(Boolean)
    .map(Number)
    .sort((a, b) => a - b);
  if (!ids.length) return null;

  const enabledKey = ENABLE_KEYS.find((k) => values[k] !== undefined) || null;
  const lim = (k, fallback) => backend.limits?.(k) || fallback;
  const tempLim = lim(key(ids[0], 'temperature'), { min: 7, max: 30 });

  return {
    enabledKey,
    enabled: enabledKey ? Boolean(values[enabledKey]) : true,
    // 41 °C signifie « consigne manuelle » sur ces poêles : on s'arrête à 40.
    tempLimits: { min: tempLim.min, max: Math.min(tempLim.max, 40) },
    powerLimits: lim(key(ids[0], 'power'), { min: 1, max: 5 }),
    programs: ids.map((n) => ({
      id: n,
      start: values[key(n, 'start')] ?? OFF,
      stop: values[key(n, 'stop')] ?? OFF,
      days: DAYS.map((d) => Boolean(values[dayKey(n, d.key)])),
      hasDays: DAYS.some((d) => values[dayKey(n, d.key)] !== undefined),
      temp: values[key(n, 'temperature')] ?? null,
      power: values[key(n, 'power')] ?? null,
    })),
    clock: readClock(values),
  };
}

/** Une plage est active si elle a des heures valides. */
export const isOn = (p) => p.start < OFF && p.stop < OFF;
/** …et elle sert vraiment si au moins un jour est coché. */
export const isUsed = (p) => isOn(p) && p.days.some(Boolean) && p.stop > p.start;

/** Active une plage avec des horaires par défaut, ou la désactive (heures sur OFF). */
export function setProgramOn(p, on) {
  if (on === isOn(p)) return p;
  if (!on) return { ...p, start: OFF, stop: OFF, last: [p.start, p.stop] };
  const [start, stop] = p.last || DEFAULT_SLOTS[p.id] || [36, 54];
  return { ...p, start, stop, days: p.days.some(Boolean) ? p.days : DAYS.map(() => true) };
}

/** Problème bloquant de la plage, ou chaîne vide. */
export function programError(p) {
  if (!isOn(p)) return '';
  if (p.stop <= p.start) return "L'extinction doit être après l'allumage (une plage ne peut pas passer minuit).";
  if (p.hasDays && !p.days.some(Boolean)) return 'Choisissez au moins un jour.';
  return '';
}

/** Les registres à écrire pour passer de `orig` à `draft` (seulement ce qui change). */
export function scheduleWrites(orig, draft) {
  const items = {};
  const set = (k, a, b) => { if (a !== b && b !== null && b !== undefined) items[k] = b; };
  if (orig.enabledKey) set(orig.enabledKey, Number(orig.enabled), Number(draft.enabled));
  draft.programs.forEach((p, i) => {
    const o = orig.programs[i];
    set(key(p.id, 'start'), o.start, p.start);
    set(key(p.id, 'stop'), o.stop, p.stop);
    set(key(p.id, 'temperature'), o.temp, p.temp);
    set(key(p.id, 'power'), o.power, p.power);
    // Les 7 jours partagent un registre : on les envoie ensemble.
    if (p.hasDays && p.days.some((d, j) => d !== o.days[j])) {
      DAYS.forEach((d, j) => { items[dayKey(p.id, d.key)] = Number(p.days[j]); });
    }
  });
  return items;
}

/** Plage en cours ou prochain allumage, à partir de `now`. */
export function nextEvent(sched, now = new Date()) {
  if (!sched?.enabled) return null;
  const today = weekday(now);
  const nowSlot = (now.getHours() * 60 + now.getMinutes()) / STEP_MIN;
  const used = sched.programs.filter(isUsed);
  for (const p of used) {
    if (p.days[today] && p.start <= nowSlot && nowSlot < p.stop) return { running: true, program: p, at: p.stop, inDays: 0 };
  }
  let best = null;
  for (let d = 0; d < 8; d++) {
    for (const p of used) {
      if (!p.days[(today + d) % 7] || (d === 0 && p.start <= nowSlot)) continue;
      if (!best || d < best.inDays || (d === best.inDays && p.start < best.at)) best = { running: false, program: p, at: p.start, inDays: d };
    }
    if (best) return best;
  }
  return null;
}

/** Texte court : « En chauffe jusqu'à 22:00 », « Prochain allumage demain à 06:00 »… */
export function describeNext(sched, now = new Date()) {
  if (!sched) return '';
  if (!sched.enabled) return 'Programmation désactivée';
  const ev = nextEvent(sched, now);
  if (!ev) return 'Aucune plage active';
  if (ev.running) return `Plage ${ev.program.id} en cours jusqu'à ${fmtSlot(ev.at)}`;
  const when = ev.inDays === 0 ? "aujourd'hui" : ev.inDays === 1 ? 'demain' : DAYS[(weekday(now) + ev.inDays) % 7].label.toLowerCase();
  return `Prochain allumage ${when} à ${fmtSlot(ev.at)}`;
}

// --- Horloge du poêle ----------------------------------------------------

const CLOCK = {
  hour: 'clock_hour_set',
  minute: 'clock_minute_set',
  day: 'calendar_day_set',
  month: 'calendar_month_set',
  year: 'calendar_year_set',
  weekday: 'calendar_day_week_set',
};

export function readClock(values) {
  const v = Object.fromEntries(Object.entries(CLOCK).map(([k, reg]) => [k, values[reg]]));
  if (v.hour === undefined || v.minute === undefined) return null;
  const now = new Date();
  const year = v.year > 1999 ? v.year : v.year !== undefined ? 2000 + v.year : now.getFullYear();
  const date = v.day && v.month
    ? new Date(year, v.month - 1, v.day, v.hour, v.minute)
    : new Date(now.getFullYear(), now.getMonth(), now.getDate(), v.hour, v.minute);
  return { date, readAt: now.getTime(), hasDate: Boolean(v.day && v.month) };
}

/** Écart en minutes entre l'horloge du poêle et celle du téléphone. */
export function clockDrift(clock, now = new Date()) {
  if (!clock) return 0;
  const elapsed = now.getTime() - clock.readAt;
  const ms = clock.hasDate
    ? clock.date.getTime() + elapsed - now.getTime()
    : ((clock.date.getHours() * 60 + clock.date.getMinutes()) - (now.getHours() * 60 + now.getMinutes()) + elapsed / 60e3) * 60e3;
  let min = Math.round(ms / 60e3);
  if (!clock.hasDate) min = ((min + 720) % 1440 + 1440) % 1440 - 720;
  return min;
}

/** Registres à écrire pour mettre le poêle à l'heure (`available` = registres connus). */
export function clockWrites(now, available) {
  const items = {
    [CLOCK.hour]: now.getHours(),
    [CLOCK.minute]: now.getMinutes(),
    [CLOCK.day]: now.getDate(),
    [CLOCK.month]: now.getMonth() + 1,
    [CLOCK.year]: now.getFullYear(),
    [CLOCK.weekday]: weekday(now) + 1, // 1 = lundi … 7 = dimanche
  };
  for (const k of Object.keys(items)) if (!available(k)) delete items[k];
  return items;
}

import { DAYS } from './schedule.js';

/** Poêle simulé, pour découvrir l'interface sans compte Nobis-fi. */
export class DemoBackend {
  constructor({ latencyMs = 700 } = {}) {
    this.latencyMs = latencyMs;
    this.device = { name: 'Poêle du salon', name_product: 'Mode démo' };
    this.s = { status: 4, room: 19.4, target: 21, power: 3, flue: 140, since: 0, front: 0, rear: 2 };
    this._last = Date.now();
    // Programmation de démonstration (heures par pas de 10 min).
    const week = [1, 1, 1, 1, 1, 0, 0];
    const all = [1, 1, 1, 1, 1, 1, 1];
    this.chrono = {
      chrono_week_enable_set: 1,
      ...program(1, 39, 51, week, 20, 3), // 06:30 → 08:30 en semaine
      ...program(2, 105, 132, all, 21, 3), // 17:30 → 22:00 tous les jours
      ...program(3, 48, 72, [0, 0, 0, 0, 0, 1, 1], 21, 4), // 08:00 → 12:00 le week-end
      ...program(4, 144, 144, [0, 0, 0, 0, 0, 0, 0], 20, 2), // inutilisée
    };
    this.clockOffset = -12 * 60e3; // l'horloge du poêle retarde de 12 minutes
  }

  _wait() { return new Promise((r) => setTimeout(r, this.latencyMs)); }

  _tick() {
    const now = Date.now();
    const dt = Math.min((now - this._last) / 1000, 600);
    this._last = now;
    const s = this.s;
    if ([1, 2, 3].includes(s.status) && now - s.since > 6000) s.status = s.status === 3 ? 4 : s.status + 1, s.since = now;
    if (s.status === 6 && now - s.since > 10000) s.status = 0;

    const heating = s.status === 4;
    const goal = heating ? s.target + 0.5 : 16;
    s.room += (goal - s.room) * Math.min(1, dt * (heating ? 0.003 * s.power : 0.001));
    const flueGoal = heating ? 80 + s.power * 25 : [1, 2, 3].includes(s.status) ? 70 : 22;
    s.flue += (flueGoal - s.flue) * Math.min(1, dt * 0.03);
  }

  limits(key) {
    if (/^chrono_p\d+_(start|stop)_set$/.test(key)) return { min: 0, max: 144 };
    if (/^chrono_p\d+_temperature_set$/.test(key)) return { min: 7, max: 30 };
    if (/^chrono_p\d+_power_set$/.test(key)) return { min: 1, max: 5 };
    if (/^chrono_/.test(key)) return { min: 0, max: 1 };
    return {
      temp_air_set: { min: 7, max: 30 },
      power_set: { min: 1, max: 5 },
      vent_front_set: { min: 0, max: 5, labels: { 0: 'AUTO' } },
      vent_rear_set: { min: 0, max: 5, labels: { 0: 'OFF' } },
    }[key] || null;
  }

  has(key) { return key in this.chrono || /^(clock|calendar)_/.test(key) || this.limits(key) !== null; }

  _clock() {
    const d = new Date(Date.now() + this.clockOffset);
    return {
      clock_hour_set: d.getHours(),
      clock_minute_set: d.getMinutes(),
      calendar_day_set: d.getDate(),
      calendar_month_set: d.getMonth() + 1,
      calendar_year_set: d.getFullYear(),
      calendar_day_week_set: ((d.getDay() + 6) % 7) + 1,
    };
  }

  async readAll() {
    await this._wait();
    this._tick();
    const s = this.s;
    return {
      status_get: s.status,
      alarms_get: 0,
      temp_air_get: Math.round(s.room * 10) / 10,
      temp_air_set: s.target,
      temp_gas_flue_get: Math.round(s.flue),
      power_set: s.power,
      real_power_get: s.status === 4 ? s.power : 0,
      vent_front_set: s.front,
      vent_rear_set: s.rear,
      ...this.chrono,
      ...this._clock(),
    };
  }

  async write(key, value) {
    await this.writeMany({ [key]: value });
  }

  async writeMany(values, { checkLimits = true } = {}) {
    await this._wait();
    for (const [key, value] of Object.entries(values)) {
      const v = Math.round(Number(value));
      if (/^(clock|calendar)_/.test(key)) continue;
      const lim = this.limits(key);
      if (!lim || (checkLimits && !(v >= lim.min && v <= lim.max))) throw new Error('Valeur hors limites');
    }
    if ('clock_hour_set' in values) this.clockOffset = 0;
    for (const [key, value] of Object.entries(values)) {
      const v = Math.round(Number(value));
      if (key === 'temp_air_set') this.s.target = v;
      else if (key === 'power_set') this.s.power = v;
      else if (key === 'vent_front_set') this.s.front = v;
      else if (key === 'vent_rear_set') this.s.rear = v;
      else if (key.startsWith('chrono_')) this.chrono[key] = v;
    }
  }

  async setOn(on) {
    await this._wait();
    this._tick();
    const s = this.s;
    if (on && [0, 6].includes(s.status)) Object.assign(s, { status: 1, since: Date.now() });
    if (!on && ![0, 6].includes(s.status)) Object.assign(s, { status: 6, since: Date.now() });
  }
}

function program(n, start, stop, days, temp, power) {
  const p = `chrono_p${n}_`;
  const out = { [`${p}start_set`]: start, [`${p}stop_set`]: stop, [`${p}temperature_set`]: temp, [`${p}power_set`]: power };
  DAYS.forEach((d, i) => { out[`${p}day_${d.key}_set`] = days[i]; });
  return out;
}

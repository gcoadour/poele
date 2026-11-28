/** Poêle simulé, pour découvrir l'interface sans compte Nobis-fi. */
export class DemoBackend {
  constructor({ latencyMs = 700 } = {}) {
    this.latencyMs = latencyMs;
    this.device = { name: 'Poêle du salon', name_product: 'Mode démo' };
    this.s = { status: 4, room: 19.4, target: 21, power: 3, flue: 140, since: 0 };
    this._last = Date.now();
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
    return { temp_air_set: { min: 7, max: 30 }, power_set: { min: 1, max: 5 } }[key] || null;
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
    };
  }

  async write(key, value) {
    await this._wait();
    const lim = this.limits(key);
    const v = Math.round(Number(value));
    if (!lim || !(v >= lim.min && v <= lim.max)) throw new Error('Valeur hors limites');
    if (key === 'temp_air_set') this.s.target = v;
    if (key === 'power_set') this.s.power = v;
  }

  async setOn(on) {
    await this._wait();
    this._tick();
    const s = this.s;
    if (on && [0, 6].includes(s.status)) Object.assign(s, { status: 1, since: Date.now() });
    if (!on && ![0, 6].includes(s.status)) Object.assign(s, { status: 6, since: Date.now() });
  }
}

import { evaluate } from './formula.js';

const TIMEOUT_MS = 10000;
const JOB_POLL_MS = 1000;
const JOB_MAX_TRIES = 15;
const WRITE_BATCH = 8; // réglages par commande envoyée au poêle

export const NOBIS = { apiUrl: 'https://nobis.agua-iot.com', customerCode: '700700', brandId: '1' };

export class AguaError extends Error {
  constructor(message, { auth = false } = {}) {
    super(message);
    this.auth = auth; // true → il faut se reconnecter
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function jwtExpiry(token) {
  try {
    const b64 = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const payload = JSON.parse(atob(b64));
    if (typeof payload.exp === 'number') return payload.exp * 1000;
  } catch { /* jeton non décodable */ }
  return Date.now() + 10 * 60e3;
}

function uuid() {
  return globalThis.crypto?.randomUUID?.() ||
    'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      return (c === 'x' ? r : (r & 3) | 8).toString(16);
    });
}

/**
 * Client du cloud Micronova « Agua IOT » utilisé par l'application Nobis-fi.
 * Le serveur autorise le CORS : tout se fait directement depuis le navigateur.
 * Protocole d'après la bibliothèque open source py-agua-iot.
 *
 * `session` est un objet sérialisable (jetons, identifiant d'app, poêle, registres)
 * que l'application peut sauvegarder pour éviter de se reconnecter à chaque visite.
 */
export class AguaClient {
  constructor({ apiUrl = NOBIS.apiUrl, customerCode = NOBIS.customerCode, brandId = NOBIS.brandId, session = {}, onSession } = {}) {
    this.apiUrl = apiUrl.replace(/\/$/, '');
    this.customerCode = String(customerCode);
    this.brandId = String(brandId);
    this.session = { appId: uuid(), ...session };
    this.onSession = onSession || (() => {});
  }

  get device() { return this.session.device || null; }
  get registers() { return this.session.registers || null; }
  get loggedIn() { return Boolean(this.session.token); }

  _save(patch) {
    Object.assign(this.session, patch);
    this.onSession(this.session);
  }

  async _raw(method, path, body, extraHeaders = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(this.apiUrl + path, {
        method,
        headers: {
          Accept: 'application/json, text/javascript, */*; q=0.01',
          'Content-Type': 'application/json',
          id_brand: this.brandId,
          customer_code: this.customerCode,
          ...extraHeaders,
        },
        body: method === 'GET' ? undefined : JSON.stringify(body || {}),
        signal: ctrl.signal,
      });
      const text = await res.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch { data = text; }
      return { status: res.status, data };
    } catch (err) {
      throw new AguaError(err.name === 'AbortError'
        ? 'Le cloud Nobis ne répond pas (délai dépassé)'
        : 'Impossible de joindre le cloud Nobis. Vérifiez votre connexion.');
    } finally {
      clearTimeout(timer);
    }
  }

  async login(email, password) {
    const appId = this.session.appId;
    const signup = await this._raw('POST', '/appSignup', {
      phone_type: 'Android',
      phone_id: appId,
      phone_version: '1.0',
      language: 'fr',
      id_app: appId,
      push_notification_token: appId,
      push_notification_active: false,
    });
    if (signup.status !== 201) throw new AguaError("Le cloud Nobis a refusé l'enregistrement de l'application");

    const res = await this._raw('POST', '/userLogin', { email, password }, { local: 'true', Authorization: appId });
    if (res.status !== 200 || !res.data?.token) {
      throw new AguaError('E-mail ou mot de passe Nobis-fi incorrect', { auth: true });
    }
    this._save({
      token: res.data.token,
      refreshToken: res.data.refresh_token,
      tokenExpires: jwtExpiry(res.data.token),
      device: null,
      registers: null,
    });
  }

  logout() {
    this.session = { appId: this.session.appId };
    this.onSession(this.session);
  }

  async _refresh() {
    if (!this.session.refreshToken) throw new AguaError('Session expirée, reconnectez-vous', { auth: true });
    if (!this._refreshing) {
      this._refreshing = (async () => {
        const res = await this._raw('POST', '/refreshToken', { refresh_token: this.session.refreshToken });
        if (res.status !== 201 || !res.data?.token) {
          throw new AguaError('Session expirée, reconnectez-vous', { auth: true });
        }
        this._save({ token: res.data.token, tokenExpires: jwtExpiry(res.data.token) });
      })().finally(() => { this._refreshing = null; });
    }
    return this._refreshing;
  }

  async _call(method, path, body, retry = true) {
    if (!this.session.token) throw new AguaError('Non connecté', { auth: true });
    if (Date.now() > (this.session.tokenExpires || 0) - 30e3) await this._refresh();

    const res = await this._raw(method, path, body, { local: 'false', Authorization: this.session.token });
    if (res.status === 401 && retry) {
      await this._refresh();
      return this._call(method, path, body, false);
    }
    if (res.status === 401) throw new AguaError('Session expirée, reconnectez-vous', { auth: true });
    if (res.status !== 200) throw new AguaError(`Erreur du cloud Nobis (HTTP ${res.status})`);
    return res.data;
  }

  async _waitJob(idRequest) {
    for (let i = 0; i < JOB_MAX_TRIES; i++) {
      try {
        const res = await this._call('GET', `/deviceJobStatus/${idRequest}`);
        if (res?.jobAnswerStatus === 'completed') return res.jobAnswerData;
      } catch (err) {
        if (err.auth) throw err;
      }
      await sleep(JOB_POLL_MS);
    }
    throw new AguaError('Le poêle ne répond pas. Est-il bien connecté au Wi-Fi ?');
  }

  /** Récupère le poêle et sa carte de registres (mis en cache dans la session). */
  async init() {
    if (this.device && this.registers) return;
    const list = await this._call('POST', '/deviceList', {});
    const dev = list?.device?.[0];
    if (!dev) throw new AguaError('Aucun poêle associé à ce compte Nobis-fi');

    const info = await this._call('POST', '/deviceGetInfo', { id_device: dev.id_device, id_product: dev.id_product });
    const idMap = info?.device_info?.[0]?.id_registers_map;

    const mapRes = await this._call('POST', '/deviceGetRegistersMap', {
      id_device: dev.id_device,
      id_product: dev.id_product,
      last_update: '2018-06-03T08:59:54.043',
    });
    const map = mapRes?.device_registers_map?.registers_map?.find((m) => m.id === idMap);
    if (!map) throw new AguaError('Modèle de poêle non reconnu (carte des registres introuvable)');

    const registers = {};
    for (const r of map.registers) {
      const reg = {
        offset: r.offset,
        mask: r.mask,
        formula: r.formula,
        formula_inverse: r.formula_inverse,
        set_min: Number(r.set_min),
        set_max: Number(r.set_max),
      };
      for (const v of r.enc_val || []) {
        if (v.lang !== 'ENG') continue;
        if (v.description === 'ON') reg.value_on = Number(v.value);
        if (v.description === 'OFF') reg.value_off = Number(v.value);
        (reg.labels ||= {})[Number(v.value)] = String(v.description);
      }
      registers[r.reg_key] = reg;
    }

    this._save({
      device: {
        id_device: dev.id_device,
        id_product: dev.id_product,
        name: dev.name,
        name_product: dev.name_product,
        is_online: dev.is_online,
      },
      registers,
    });
  }

  /** Lit le poêle et renvoie { reg_key: valeur calculée }. */
  async readAll() {
    await this.init();
    const req = await this._call('POST', '/deviceGetBufferReading', {
      id_device: this.device.id_device,
      id_product: this.device.id_product,
      BufferId: 1,
    });
    const data = await this._waitJob(req.idRequest);
    if (!data?.Items) throw new AguaError('Réponse du poêle illisible');

    const raw = {};
    data.Items.forEach((offset, i) => { raw[offset] = data.Values[i]; });

    const values = {};
    for (const [key, reg] of Object.entries(this.registers)) {
      if (!(reg.offset in raw)) continue;
      try { values[key] = evaluate(reg.formula, raw[reg.offset] & reg.mask); } catch { /* formule ignorée */ }
    }
    return values;
  }

  /** Envoie des écritures brutes [{ offset, mask, value }] et attend la confirmation du poêle. */
  async _writeItems(items) {
    const req = await this._call('POST', '/deviceRequestWriting', {
      id_device: this.device.id_device,
      id_product: this.device.id_product,
      Protocol: 'RWMSmaster',
      BitData: items.map(() => 8),
      Endianess: items.map(() => 'L'),
      Items: items.map((i) => i.offset),
      Masks: items.map((i) => i.mask),
      Values: items.map((i) => i.value),
    });
    const ans = await this._waitJob(req.idRequest);
    if (!ans || !('Cmd' in ans)) throw new AguaError("Le poêle n'a pas confirmé la commande");
  }

  async _writeRaw(key, rawValue) {
    const reg = this.registers[key];
    await this._writeItems([{ offset: Number(reg.offset), mask: Number(reg.mask), value: rawValue }]);
  }

  async write(key, value) {
    await this.writeMany({ [key]: value });
  }

  /**
   * Écrit plusieurs réglages { reg_key: valeur }. Les réglages qui partagent un registre
   * (ex. les jours d'une plage, un bit chacun) sont fusionnés en une seule écriture masquée.
   * `checkLimits: false` pour l'horloge, dont les limites portent sur la valeur brute.
   */
  async writeMany(values, { checkLimits = true } = {}) {
    await this.init();
    const byOffset = new Map();
    for (const [key, value] of Object.entries(values)) {
      const reg = this.registers[key];
      if (!reg) throw new AguaError('Ce réglage n’existe pas sur votre poêle');
      const v = Math.round(Number(value));
      if (checkLimits && !(v >= reg.set_min && v <= reg.set_max)) throw new AguaError(`Valeur hors limites (${reg.set_min}–${reg.set_max})`);
      const mask = Number(reg.mask);
      const offset = Number(reg.offset);
      const item = byOffset.get(offset) || { offset, mask: 0, value: 0 };
      item.mask |= mask;
      item.value |= evaluate(reg.formula_inverse, v) & mask;
      byOffset.set(offset, item);
    }
    const items = [...byOffset.values()];
    for (let i = 0; i < items.length; i += WRITE_BATCH) await this._writeItems(items.slice(i, i + WRITE_BATCH));
  }

  has(key) { return Boolean(this.registers?.[key]); }

  async setOn(on) {
    await this.init();
    const reg = this.registers.status_managed_get;
    if (!reg || reg.value_on === undefined) throw new AguaError('Marche/arrêt non disponible sur ce poêle');
    await this._writeRaw('status_managed_get', on ? reg.value_on : reg.value_off);
  }

  limits(key) {
    const reg = this.registers?.[key];
    if (!reg) return null;
    return reg.labels ? { min: reg.set_min, max: reg.set_max, labels: reg.labels } : { min: reg.set_min, max: reg.set_max };
  }
}

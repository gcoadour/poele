export const STATUS = {
  0: { label: 'Éteint', phase: 'off' },
  1: { label: 'Démarrage', phase: 'starting' },
  2: { label: 'Chargement des granulés', phase: 'starting' },
  3: { label: 'Allumage', phase: 'starting' },
  4: { label: 'En chauffe', phase: 'on' },
  5: { label: 'Nettoyage du brasier', phase: 'on' },
  6: { label: 'Extinction en cours', phase: 'stopping' },
  7: { label: 'Veille éco', phase: 'standby' },
  8: { label: 'Plus de granulés', phase: 'alarm' },
  9: { label: "Échec d'allumage", phase: 'alarm' },
  10: { label: 'Alarme', phase: 'alarm' },
  11: { label: 'Mémoire alarme', phase: 'alarm' },
};

export const ALARMS = {
  1: 'Coupure de courant',
  2: "Échec d'allumage",
  3: 'Plus de granulés',
  4: 'Température des fumées trop élevée',
  5: "Vitesse de l'extracteur non respectée",
  6: 'Extracteur de fumées défectueux',
  7: 'Vitesse du motoréducteur non respectée',
  8: 'Motoréducteur défectueux',
  9: "Vis d'alimentation bloquée",
  10: "Défaut d'alimentation de la vis",
  11: 'Dépression minimale non atteinte',
  12: 'Défaut du nettoyeur de brasier',
  13: 'Dépression dans le conduit de fumée',
  14: 'Thermostat de sécurité à réarmer',
  15: 'Porte du foyer ou cendrier ouvert',
  16: 'Trappe du réservoir ouverte',
  18: 'Sonde de flamme',
  22: 'Température de flamme',
  23: 'Triac de la vis',
  24: 'Phase de la vis',
  28: "Défaut de l'encodeur des fumées",
  29: 'Limite de cycles de nettoyage',
};

const pick = (v, ...keys) => {
  for (const k of keys) if (v[k] !== undefined && v[k] !== null) return v[k];
  return null;
};

// Ventilateurs connus (clés alternatives selon les modèles), puis détection générique.
const KNOWN_FANS = [
  { keys: ['vent_front_set', 'vent_front2_set'], label: 'Ventilation avant' },
  { keys: ['vent_rear_set', 'vent_rear2_set'], label: 'Ventilation arrière' },
];
const FAN_KEY = /(^|_)(vent|fan|fans|ventil\w*)(_|\d|$)/;
const NOT_FAN = /^chrono_|fume|smoke|exhaust|flue|gas|_get$/;
const FAN_LABELS = { OFF: 'Arrêt', ON: 'Marche', AUTO: 'Auto', AUTOMATIC: 'Auto', MIN: 'Min', MAX: 'Max' };

const fanLimits = (values, backend, key) => {
  if (values[key] === undefined || values[key] === null) return null;
  const lim = backend.limits(key);
  return lim && Number.isFinite(lim.min) && Number.isFinite(lim.max) && lim.max > lim.min && lim.max - lim.min <= 10 ? lim : null;
};

/**
 * Liste les ventilateurs réglables : [{ key, label, value, min, max, labels }].
 * `hidden` : clés masquées par l'utilisateur (ventilateur absent sur son modèle).
 */
export function fans(values, backend, hidden = []) {
  const out = [];
  const seen = new Set();
  const add = (key, label, lim) => {
    const labels = {};
    for (const [v, d] of Object.entries(lim.labels || {})) if (d !== 'ON' || lim.max > 1) labels[v] = FAN_LABELS[d.toUpperCase()] || d;
    out.push({ key, label, value: values[key], min: lim.min, max: lim.max, labels });
  };
  for (const f of KNOWN_FANS) {
    f.keys.forEach((k) => seen.add(k));
    const key = f.keys.find((k) => fanLimits(values, backend, k));
    if (key) add(key, f.label, fanLimits(values, backend, key));
  }
  const others = Object.keys(values).filter((k) => k.endsWith('_set') && !seen.has(k) && FAN_KEY.test(k) && !NOT_FAN.test(k)).sort();
  for (const key of others) {
    const lim = fanLimits(values, backend, key);
    if (lim) add(key, `Ventilateur ${out.length + 1}`, lim);
  }
  const shown = out.filter((f) => !hidden.includes(f.key));
  // Un seul ventilateur : simplement « Ventilation », comme dans l'app Nobis-fi.
  if (shown.length === 1) shown[0].label = 'Ventilation';
  return shown;
}

/** Transforme les registres bruts en un état simple pour l'interface. */
export function toState(values, backend, { hiddenFans = [] } = {}) {
  const code = pick(values, 'status_get');
  const status = STATUS[code] || { label: code === null ? 'Inconnu' : `État ${code}`, phase: 'unknown' };
  const alarmCode = pick(values, 'alarms_get');
  return {
    name: backend.device?.name || 'Mon poêle',
    model: backend.device?.name_product || '',
    status: { code, ...status },
    on: ['starting', 'on', 'standby'].includes(status.phase),
    alarm: alarmCode ? { code: alarmCode, label: ALARMS[alarmCode] || `Alarme n° ${alarmCode}` } : null,
    room: pick(values, 'temp_air_get', 'temp_air2_get'),
    target: pick(values, 'temp_air_set'),
    targetLimits: backend.limits('temp_air_set') || { min: 7, max: 30 },
    flue: pick(values, 'temp_gas_flue_get', 'temp_probe_k_get'),
    water: pick(values, 'temp_water_get'),
    level: pick(values, 'power_set'),
    realPower: pick(values, 'real_power_get'),
    levelLimits: backend.limits('power_set'),
    fans: fans(values, backend, hiddenFans),
    updatedAt: Date.now(),
  };
}

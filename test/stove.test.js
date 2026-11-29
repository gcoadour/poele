import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fans } from '../js/stove.js';

const backend = (lims) => ({ limits: (k) => lims[k] || null });

test('ventilateurs : clés connues, alternatives et libellés', () => {
  const values = { vent_front2_set: 0, vent_rear_set: 3, power_set: 2, fan_fumes_set: 1 };
  const b = backend({
    vent_front2_set: { min: 0, max: 5, labels: { 0: 'AUTO' } },
    vent_rear_set: { min: 0, max: 5 },
    power_set: { min: 1, max: 5 },
    fan_fumes_set: { min: 0, max: 5 },
  });
  const list = fans(values, b);
  assert.deepEqual(list.map((f) => [f.key, f.label, f.value]), [
    ['vent_front2_set', 'Ventilation avant', 0],
    ['vent_rear_set', 'Ventilation arrière', 3],
  ]);
  assert.equal(list[0].labels[0], 'Auto');
});

test('ventilateurs : détection générique, registres sans valeur ignorés', () => {
  const b = backend({ fan_1_set: { min: 0, max: 4 }, fan_2_set: { min: 0, max: 4 } });
  assert.deepEqual(fans({ fan_1_set: 2 }, b).map((f) => [f.key, f.label]), [['fan_1_set', 'Ventilation']]);
  assert.deepEqual(fans({ vent_rear_set: 1 }, backend({ vent_rear_set: { min: 0, max: 5 } })).map((f) => f.label), ['Ventilation'],);
  assert.deepEqual(fans({}, b), []);
});

test('ventilateurs : masqués par l\'utilisateur', () => {
  const values = { vent_front_set: 2, vent_rear_set: 3 };
  const b = backend({ vent_front_set: { min: 0, max: 5 }, vent_rear_set: { min: 0, max: 5 } });
  assert.deepEqual(fans(values, b, ['vent_rear_set']).map((f) => [f.key, f.label]), [['vent_front_set', 'Ventilation']]);
  assert.deepEqual(fans(values, b, ['vent_front_set', 'vent_rear_set']), []);
});

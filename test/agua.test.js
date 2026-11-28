import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../js/formula.js';
import { AguaClient } from '../js/agua.js';
import { toState } from '../js/stove.js';
import { DemoBackend } from '../js/demo.js';

test('formules du cloud', () => {
  assert.equal(evaluate('#', 42), 42);
  assert.equal(evaluate('#/2', 43), 21);
  assert.equal(evaluate('# x 2', 21), 42);
  assert.equal(evaluate('#*2-10', 20), 30);
  assert.equal(evaluate('#-10+5*2', 20), 20);
  assert.equal(evaluate('-#+100', 30), 70);
  assert.throws(() => evaluate('alert(1)', 1));
});

// Faux cloud Agua IOT reproduisant les réponses observées.
function fakeCloud() {
  const reg = (key, offset, extra = {}) => ({
    reg_key: key, reg_type: 'DATA', offset, mask: 255, formula: '#', formula_inverse: '#',
    format_string: '{0}', set_min: 0, set_max: 255, ...extra,
  });
  const registers = [
    reg('status_get', 10),
    reg('alarms_get', 11),
    reg('temp_air_get', 12, { formula: '#/2', formula_inverse: '#*2' }),
    reg('temp_air_set', 13, { set_min: 7, set_max: 30 }),
    reg('power_set', 14, { set_min: 1, set_max: 5 }),
    reg('temp_gas_flue_get', 15),
    reg('status_managed_get', 16, {
      enc_val: [{ lang: 'ENG', description: 'ON', value: 6 }, { lang: 'ENG', description: 'OFF', value: 0 }],
    }),
  ];
  const mem = { 10: 4, 11: 0, 12: 41, 13: 21, 14: 3, 15: 150, 16: 6 };
  const calls = [];
  let job = null;
  let tokenN = 0;

  const fetch = async (url, opts) => {
    const path = new URL(url).pathname;
    const body = opts.body ? JSON.parse(opts.body) : null;
    calls.push({ path, headers: opts.headers, body });
    const reply = (status, data) => ({ status, text: async () => JSON.stringify(data) });
    assert.equal(opts.headers.customer_code, '700700');

    if (path === '/appSignup') return reply(201, { Success: true });
    if (path === '/userLogin') {
      if (body.password !== 'secret') return reply(401, {});
      const exp = Math.floor(Date.now() / 1000) + 3600;
      const tok = `x.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.y${++tokenN}`;
      return reply(200, { token: tok, refresh_token: 'r' });
    }
    if (!opts.headers.Authorization?.startsWith('x.')) return reply(401, {});
    if (path === '/deviceList') return reply(200, { device: [{ id_device: 'D1', id_product: 'P1', name: 'Salon', name_product: 'A10', is_online: true }] });
    if (path === '/deviceGetInfo') return reply(200, { device_info: [{ id_registers_map: 7 }] });
    if (path === '/deviceGetRegistersMap') return reply(200, { device_registers_map: { registers_map: [{ id: 3, registers: [] }, { id: 7, registers }] } });
    if (path === '/deviceGetBufferReading') {
      job = { jobAnswerStatus: 'completed', jobAnswerData: { Items: Object.keys(mem).map(Number), Values: Object.values(mem) } };
      return reply(200, { idRequest: 'J1' });
    }
    if (path === '/deviceRequestWriting') {
      mem[body.Items[0]] = body.Values[0];
      job = { jobAnswerStatus: 'completed', jobAnswerData: { Cmd: 'OK' } };
      return reply(200, { idRequest: 'J2' });
    }
    if (path.startsWith('/deviceJobStatus/')) return reply(200, job);
    return reply(404, {});
  };
  return { fetch, mem, calls };
}

test('connexion, lecture et écriture via le cloud', async () => {
  const cloud = fakeCloud();
  globalThis.fetch = cloud.fetch;
  let saved = null;
  const c = new AguaClient({ onSession: (s) => { saved = structuredClone(s); } });

  await assert.rejects(c.login('a@b.fr', 'faux'), (e) => e.auth === true);
  await c.login('a@b.fr', 'secret');
  assert.ok(saved.token && saved.refreshToken);
  assert.equal(saved.password, undefined, 'le mot de passe ne doit jamais être sauvegardé');

  const values = await c.readAll();
  assert.equal(values.temp_air_get, 20); // 41/2 tronqué
  const st = toState(values, c);
  assert.equal(st.name, 'Salon');
  assert.equal(st.status.label, 'En chauffe');
  assert.equal(st.on, true);
  assert.deepEqual(st.targetLimits, { min: 7, max: 30 });
  assert.deepEqual(st.levelLimits, { min: 1, max: 5 });

  await c.write('power_set', 5);
  assert.equal(cloud.mem[14], 5);
  await assert.rejects(c.write('power_set', 9), /hors limites/);

  await c.setOn(false);
  assert.equal(cloud.mem[16], 0);

  // Une session restaurée réutilise poêle et registres sans les redemander.
  const before = cloud.calls.length;
  const c2 = new AguaClient({ session: saved });
  await c2.readAll();
  const paths = cloud.calls.slice(before).map((x) => x.path);
  assert.ok(!paths.includes('/deviceList') && !paths.includes('/userLogin'));
});

test('mode démo', async () => {
  const d = new DemoBackend({ latencyMs: 0 });
  let st = toState(await d.readAll(), d);
  assert.equal(st.on, true);
  await d.setOn(false);
  st = toState(await d.readAll(), d);
  assert.equal(st.status.phase, 'stopping');
  await d.write('temp_air_set', 23);
  assert.equal((await d.readAll()).temp_air_set, 23);
});

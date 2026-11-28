import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  OFF, fmtSlot, readSchedule, scheduleWrites, setProgramOn, programError,
  nextEvent, describeNext, clockWrites, clockDrift, readClock,
} from '../js/schedule.js';
import { DemoBackend } from '../js/demo.js';
import { AguaClient } from '../js/agua.js';

const noLimits = { limits: () => null };

function values(extra = {}) {
  const v = { chrono_week_enable_set: 1 };
  const days = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
  for (const n of [1, 2]) {
    v[`chrono_p${n}_start_set`] = n === 1 ? 36 : OFF;
    v[`chrono_p${n}_stop_set`] = n === 1 ? 54 : OFF;
    v[`chrono_p${n}_temperature_set`] = 20;
    days.forEach((d, i) => { v[`chrono_p${n}_day_${d}_set`] = n === 1 && i < 5 ? 1 : 0; });
  }
  return { ...v, ...extra };
}

test('format des heures', () => {
  assert.equal(fmtSlot(0), '00:00');
  assert.equal(fmtSlot(39), '06:30');
  assert.equal(fmtSlot(143), '23:50');
  assert.equal(fmtSlot(OFF), 'OFF');
});

test('lecture de la programmation', () => {
  assert.equal(readSchedule({ status_get: 0 }, noLimits), null);
  const s = readSchedule(values(), noLimits);
  assert.equal(s.enabled, true);
  assert.equal(s.programs.length, 2);
  assert.deepEqual(s.programs[0].days, [true, true, true, true, true, false, false]);
  assert.equal(s.programs[0].power, null);
  assert.equal(s.programs[1].start, OFF);
});

test('seuls les réglages modifiés sont écrits, les jours ensemble', () => {
  const s = readSchedule(values(), noLimits);
  const d = structuredClone(s);
  assert.deepEqual(scheduleWrites(s, d), {});
  d.programs[0].stop = 60;
  d.programs[0].days[6] = true;
  const w = scheduleWrites(s, d);
  assert.equal(w.chrono_p1_stop_set, 60);
  assert.equal(w.chrono_p1_start_set, undefined);
  assert.equal(w.chrono_p1_day_sunday_set, 1);
  assert.equal(w.chrono_p1_day_monday_set, 1);
  assert.equal(Object.keys(w).length, 8);
});

test('activer / désactiver une plage', () => {
  const s = readSchedule(values(), noLimits);
  const off = setProgramOn(s.programs[0], false);
  assert.equal(off.start, OFF);
  assert.equal(setProgramOn(off, true).start, 36, 'les horaires précédents reviennent');
  const p2 = setProgramOn(s.programs[1], true);
  assert.ok(p2.start < p2.stop && p2.days.every(Boolean));
  assert.match(programError({ ...p2, stop: p2.start }), /après/);
  assert.match(programError({ ...p2, days: p2.days.map(() => false) }), /jour/);
});

test('prochain allumage', () => {
  const s = readSchedule(values(), noLimits);
  const mon5h = new Date(2026, 10, 30, 5, 0); // lundi
  assert.equal(nextEvent(s, mon5h).at, 36);
  assert.equal(describeNext(s, mon5h), "Prochain allumage aujourd'hui à 06:00");
  assert.equal(describeNext(s, new Date(2026, 10, 30, 7, 0)), "Plage 1 en cours jusqu'à 09:00");
  assert.equal(describeNext(s, new Date(2026, 10, 30, 10, 0)), 'Prochain allumage demain à 06:00');
  assert.equal(describeNext(s, new Date(2026, 11, 4, 10, 0)), 'Prochain allumage lundi à 06:00'); // vendredi
  assert.equal(describeNext({ ...s, enabled: false }), 'Programmation désactivée');
});

test('horloge du poêle', () => {
  const now = new Date(2026, 10, 28, 14, 7); // samedi
  const w = clockWrites(now, () => true);
  assert.deepEqual(w, {
    clock_hour_set: 14, clock_minute_set: 7, calendar_day_set: 28, calendar_month_set: 11,
    calendar_year_set: 2026, calendar_day_week_set: 6,
  });
  const late = new Date(Date.now() - 12 * 60e3);
  const c = readClock({ clock_hour_set: late.getHours(), clock_minute_set: late.getMinutes(), calendar_day_set: late.getDate(), calendar_month_set: late.getMonth() + 1, calendar_year_set: late.getFullYear() });
  assert.ok(Math.abs(clockDrift(c) + 12) <= 1);
});

test('démo : programmation et horloge', async () => {
  const d = new DemoBackend({ latencyMs: 0 });
  const s = readSchedule(await d.readAll(), d);
  assert.equal(s.programs.length, 4);
  await d.writeMany({ chrono_p4_start_set: 60, chrono_p4_stop_set: 70 });
  assert.equal(readSchedule(await d.readAll(), d).programs[3].start, 60);
  await d.writeMany(clockWrites(new Date(), () => true), { checkLimits: false });
  assert.ok(Math.abs(clockDrift(readSchedule(await d.readAll(), d).clock)) <= 1);
});

test('cloud : les jours partageant un registre sont fusionnés en une écriture masquée', async () => {
  const sent = [];
  globalThis.fetch = async (url, opts) => {
    const path = new URL(url).pathname;
    const body = opts.body ? JSON.parse(opts.body) : null;
    const reply = (status, data) => ({ status, text: async () => JSON.stringify(data) });
    if (path === '/deviceRequestWriting') { sent.push(body); return reply(200, { idRequest: 'W' }); }
    if (path.startsWith('/deviceJobStatus/')) return reply(200, { jobAnswerStatus: 'completed', jobAnswerData: { Cmd: 'OK' } });
    return reply(404, {});
  };
  const reg = (offset, mask, formula = '#', inverse = '#', set_min = 0, set_max = 1) => ({ offset, mask, formula, formula_inverse: inverse, set_min, set_max });
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const c = new AguaClient({
    session: {
      token: `x.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.y`,
      tokenExpires: exp * 1000,
      device: { id_device: 'D', id_product: 'P' },
      registers: {
        chrono_p1_day_monday_set: reg(33168, 1),
        chrono_p1_day_friday_set: reg(33168, 16, '#/16', '#*16'),
        chrono_p1_day_sunday_set: reg(33168, 64, '#/64', '#*64'),
        chrono_p1_start_set: reg(33164, 65535, '#', '#', 0, 144),
        calendar_year_set: reg(34052, 65535, '#+2000', '#-2000', 0, 99),
      },
    },
  });
  await c.writeMany({ chrono_p1_day_monday_set: 1, chrono_p1_day_friday_set: 1, chrono_p1_day_sunday_set: 0, chrono_p1_start_set: 39 });
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].Items, [33168, 33164]);
  assert.deepEqual(sent[0].Masks, [81, 65535]);
  assert.deepEqual(sent[0].Values, [17, 39]);
  await assert.rejects(c.writeMany({ chrono_p1_start_set: 200 }), /hors limites/);
  await c.writeMany({ calendar_year_set: 2026 }, { checkLimits: false });
  assert.deepEqual(sent[1].Values, [26]);
});

// Administrator announcements: who may send, who receives, what is recorded, and the safety limits.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Client, key } from './helpers.ts';
import { FakeD1, makeEnv } from './fake.ts';
import { world } from './world.ts';
import { decrypt, newBrowserSubscription } from './push-helpers.ts';
import { ensureSchema } from '../src/db.ts';
import { MIGRATIONS } from '../src/migrations.ts';
import { insertTx } from '../src/ledger.ts';
import { dispatchPushEvents, IN_REQUEST_MAX, runPushCron } from '../src/push.ts';

type Sent = { url: string; body: Uint8Array };
const browser = await newBrowserSubscription();
const endpointOf = (n: number | string) => `https://fcm.googleapis.com/fcm/send/device-${n}`;
const subBody = (n: number | string, lang: 'en' | 'ja' = 'en') => ({ endpoint: endpointOf(n), keys: { p256dh: browser.p256dh, auth: browser.auth }, lang });
const read = (m: Sent) => decrypt(m.body, browser.d, browser.p256dh, browser.auth).then((s) => JSON.parse(s));

function pushService(t: { after(fn: () => void): void }) {
  const real = globalThis.fetch;
  const sent: Sent[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => { sent.push({ url, body: init.body as Uint8Array }); return new Response(null, { status: 201 }); }) as typeof fetch;
  t.after(() => { globalThis.fetch = real; });
  return sent;
}

type W = Awaited<ReturnType<typeof world>>;
const count = (w: W, table: string) => (w.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
const send = (w: W, over: Record<string, unknown> = {}) =>
  w.admin.post('/api/admin/announcements', { title: 'No school tomorrow', body: 'Typhoon warning: stay at home.', audience: { type: 'all' }, key: key(), ...over });

/** alice (class 1-A) and bob (no class) have a device each; carol (1-A) has none. */
async function school() {
  const w = await world();
  const classId = Number(w.raw.prepare(`INSERT INTO classes (name) VALUES ('1-A')`).run().lastInsertRowid);
  const carol = Number(w.raw.prepare(`INSERT INTO users (login_id, nickname, password_hash, role, class_id) VALUES ('carol', 'Carol', 'x', 'student', ?1)`).run(classId).lastInsertRowid);
  w.raw.prepare('UPDATE users SET class_id = ?1 WHERE id = ?2').run(classId, w.ids.alice);
  await w.alice.post('/api/me/push/subscribe', subBody('alice'));
  await w.bob.post('/api/me/push/subscribe', subBody('bob'));
  return { w, classId, carol };
}

test('only administrators may send, preview or list announcements', async () => {
  const w = await world();
  for (const who of [w.teacher, w.alice]) {
    assert.equal((await who.post('/api/admin/announcements', { title: 'x', body: 'y', audience: { type: 'all' }, key: key() })).status, 403);
    assert.equal((await who.post('/api/admin/announcements/preview', { audience: { type: 'all' } })).status, 403);
    assert.equal((await who.get('/api/admin/announcements')).status, 403);
  }
  assert.equal((await new Client(w.env).post('/api/admin/announcements', {})).status, 401);
});

test('the preview counts students and devices, and ignores people who switched announcements off', async () => {
  const { w, classId, carol } = await school();
  await w.alice.post('/api/me/push/subscribe', subBody('alice-tablet')); // second device
  const preview = async (audience: unknown) => (await w.admin.post('/api/admin/announcements/preview', { audience })).data;
  assert.deepEqual(await preview({ type: 'all' }), { students: 3, reachable_students: 2, devices: 3 });
  assert.deepEqual(await preview({ type: 'class', class_id: classId }), { students: 2, reachable_students: 1, devices: 2 });
  assert.deepEqual(await preview({ type: 'unassigned' }), { students: 1, reachable_students: 1, devices: 1 });
  assert.deepEqual(await preview({ type: 'students', student_ids: [w.ids.bob, carol] }), { students: 2, reachable_students: 1, devices: 1 });

  await w.bob.call('PUT', '/api/me/notifications', { announcements: false });
  assert.deepEqual(await preview({ type: 'all' }), { students: 3, reachable_students: 1, devices: 2 });
  // turning off points or rewards does not affect announcements
  await w.alice.call('PUT', '/api/me/notifications', { points: false, redemptions: false });
  assert.deepEqual(await preview({ type: 'all' }), { students: 3, reachable_students: 1, devices: 2 });

  for (const bad of [{}, { type: 'everyone' }, { type: 'class' }, { type: 'class', class_id: 'x' }, { type: 'students', student_ids: [] }, { type: 'students', student_ids: 'all' }, null]) {
    assert.equal((await w.admin.post('/api/admin/announcements/preview', { audience: bad })).status, 400, JSON.stringify(bad));
  }
});

test('sending to everyone delivers the text as written to every device of every active student', async (t) => {
  const sent = pushService(t);
  const { w } = await school();
  const r = await send(w, { title: '  No school tomorrow ', body: 'Typhoon warning: stay at home. 台風のため休校です。' });
  assert.equal(r.status, 201);
  assert.deepEqual({ students: r.data.students, devices: r.data.devices }, { students: 2, devices: 2 });

  assert.equal(sent.length, 2);
  assert.deepEqual(sent.map((m) => m.url).sort(), [endpointOf('alice'), endpointOf('bob')]);
  assert.deepEqual(await read(sent[0]), { title: 'No school tomorrow', body: 'Typhoon warning: stay at home. 台風のため休校です。', url: '/' });
  assert.equal(count(w, 'push_outbox'), 0);
});

test('the same text reaches students whatever language their device uses', async (t) => {
  const sent = pushService(t);
  const w = await world();
  await w.alice.post('/api/me/push/subscribe', subBody('a', 'ja'));
  await w.bob.post('/api/me/push/subscribe', subBody('b', 'en'));
  await send(w, { title: 'Hello', body: 'Same words' });
  const bodies = await Promise.all(sent.map(read));
  assert.equal(bodies.length, 2);
  assert.ok(bodies.every((m) => m.title === 'Hello' && m.body === 'Same words'));
});

test('audiences: one class, students without a class, chosen students', async (t) => {
  const sent = pushService(t);
  const { w, classId, carol } = await school();
  await send(w, { audience: { type: 'class', class_id: classId } });
  assert.deepEqual(sent.splice(0).map((m) => m.url), [endpointOf('alice')]);
  await send(w, { audience: { type: 'unassigned' } });
  assert.deepEqual(sent.splice(0).map((m) => m.url), [endpointOf('bob')]);
  await send(w, { audience: { type: 'students', student_ids: [w.ids.alice, w.ids.bob, carol] } });
  assert.deepEqual(sent.splice(0).map((m) => m.url).sort(), [endpointOf('alice'), endpointOf('bob')]);

  const list = (await w.admin.get('/api/admin/announcements')).data.announcements;
  assert.deepEqual(list.map((x: any) => x.audience), [{ type: 'students', count: 3 }, { type: 'unassigned' }, { type: 'class', class_id: classId, class_name: '1-A' }]);
});

test('a suspended account receives nothing; events that happened meanwhile are not sent after it is reactivated', async (t) => {
  const sent = pushService(t);
  const { w } = await school();
  w.raw.prepare('UPDATE users SET is_active = 0 WHERE id = ?1').run(w.ids.alice);

  // an announcement skips it (and the preview does not count it)
  assert.equal((await w.admin.post('/api/admin/announcements/preview', { audience: { type: 'all' } })).data.students, 2); // carol and bob; alice is suspended
  await send(w);
  assert.deepEqual(sent.splice(0).map((m) => m.url), [endpointOf('bob')]);

  // so does a point event
  const db = w.env.DB as never as D1Database;
  await db.batch([insertTx(db, { studentId: w.ids.alice, amount: 5, type: 'award', reason: 'while suspended', operatorId: w.ids.bob, key: key(), requireActive: false })]);
  await dispatchPushEvents(w.env);
  assert.equal(sent.length, 0);

  // after reactivation: new events arrive, the missed one does not come back
  w.raw.prepare('UPDATE users SET is_active = 1 WHERE id = ?1').run(w.ids.alice);
  await dispatchPushEvents(w.env);
  assert.equal(sent.length, 0, 'nothing from the suspension period');
  await send(w);
  assert.deepEqual(sent.splice(0).map((m) => m.url).sort(), [endpointOf('alice'), endpointOf('bob')]);
});

test('teachers, administrators and anonymized accounts are never recipients', async (t) => {
  const sent = pushService(t);
  const { w } = await school();
  await w.teacher.post('/api/me/push/subscribe', subBody('teacher'));
  await w.admin.post('/api/me/push/subscribe', subBody('admin'));
  w.raw.prepare(`UPDATE users SET login_id = '~deleted-' || id, is_active = 0 WHERE id = ?1`).run(w.ids.bob);
  await send(w);
  assert.deepEqual(sent.map((m) => m.url), [endpointOf('alice')]);
});

test('nobody to notify is refused, and so is a bad message', async (t) => {
  pushService(t);
  const w = await world(); // nobody has a device
  const r = await send(w);
  assert.equal(r.status, 409);
  assert.equal(r.data.error.code, 'nobody_reachable');
  assert.equal(count(w, 'admin_notifications'), 0);

  await w.alice.post('/api/me/push/subscribe', subBody('alice'));
  for (const over of [{ title: '' }, { title: '   ' }, { title: 'x'.repeat(81) }, { body: '' }, { body: 'y'.repeat(301) }, { key: 'short' }, { audience: undefined }, { title: 5 }]) {
    assert.equal((await send(w, over)).status, 400, JSON.stringify(over).slice(0, 60));
  }
  assert.equal(count(w, 'admin_notifications'), 0);
  assert.equal((await send(w, { title: 'x'.repeat(80), body: 'y'.repeat(300) })).status, 201, 'the limits themselves are allowed');
});

test('a double tap or retry sends only once', async (t) => {
  const sent = pushService(t);
  const { w } = await school();
  const k = key();
  const first = await send(w, { key: k });
  const again = await send(w, { key: k });
  assert.equal(first.status, 201);
  assert.equal(again.status, 200);
  assert.equal(again.data.duplicate, true);
  assert.equal(again.data.id, first.data.id);
  assert.equal(sent.length, 2);
  assert.equal(count(w, 'admin_notifications'), 1);
});

test('it is recorded: history for administrators, an activity-log entry, and the sender', async (t) => {
  pushService(t);
  const { w } = await school();
  await send(w, { title: 'First', body: 'one' });
  await send(w, { title: 'Second', body: 'two' });
  const list = (await w.admin.get('/api/admin/announcements')).data.announcements;
  assert.deepEqual(list.map((x: any) => [x.title, x.body, x.students, x.devices, x.sender_nickname]), [['Second', 'two', 2, 2, 'Admin'], ['First', 'one', 2, 2, 'Admin']]);
  const older = (await w.admin.get(`/api/admin/announcements?before=${list[0].id}`)).data.announcements;
  assert.deepEqual(older.map((x: any) => x.title), ['First']);

  const log = w.raw.prepare(`SELECT actor_id, action, target_type, target_id, detail FROM audit_logs WHERE action = 'announcement.send' ORDER BY id`).all() as any[];
  assert.equal(log.length, 2);
  assert.equal(log[1].target_type, 'announcement');
  assert.equal(log[1].target_id, list[0].id);
  assert.equal(JSON.parse(log[1].detail).title, 'Second');

  // the sender may be deleted later without losing the record (checks the schema rule on its own)
  w.raw.prepare(`DELETE FROM audit_logs`).run();
  const adminId = (w.raw.prepare(`SELECT id FROM users WHERE login_id = 'admin'`).get() as any).id;
  w.raw.prepare('DELETE FROM users WHERE id = ?1').run(adminId);
  assert.equal(count(w, 'admin_notifications'), 2);
  assert.equal((w.raw.prepare('SELECT sender_id FROM admin_notifications LIMIT 1').get() as any).sender_id, null);
});

test('a large group: the first batch goes out at once, the rest with the one-minute job', async (t) => {
  const sent = pushService(t);
  const w = await world();
  const total = IN_REQUEST_MAX + 9;
  for (let n = 0; n < total; n++) {
    const id = Number(w.raw.prepare(`INSERT INTO users (login_id, nickname, password_hash, role) VALUES (?1, ?1, 'x', 'student')`).run(`kid${n}`).lastInsertRowid);
    w.raw.prepare(`INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth) VALUES (?1, ?2, ?3, ?4)`).run(id, endpointOf(`kid${n}`), browser.p256dh, browser.auth);
  }
  const r = await send(w);
  assert.equal(r.data.devices, total);
  assert.equal(sent.length, IN_REQUEST_MAX);
  assert.equal(count(w, 'push_outbox'), 9);
  await runPushCron(w.env);
  assert.equal(sent.length, total);
  assert.equal(new Set(sent.map((m) => m.url)).size, total);
});

test('sending is rate limited per administrator', async (t) => {
  pushService(t);
  const { w } = await school();
  for (let i = 0; i < 20; i++) assert.equal((await send(w)).status, 201);
  assert.equal((await send(w)).status, 429);
});

test('upgrading a database that already has notification settings keeps them and defaults announcements to on', async () => {
  const env = makeEnv();
  const raw = (env.DB as unknown as FakeD1).raw;
  raw.exec(`CREATE TABLE _migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT '')`);
  for (const m of MIGRATIONS.slice(0, 2)) {
    for (const s of m.statements) raw.exec(s);
    raw.exec(`INSERT INTO _migrations (id) VALUES ('${m.id}')`);
  }
  raw.exec(`INSERT INTO users (login_id, nickname, password_hash, role) VALUES ('s', 's', 'x', 'student')`);
  raw.exec(`INSERT INTO notification_prefs (user_id, points, redemptions) VALUES (1, 0, 1)`);
  await ensureSchema(env.DB);
  assert.deepEqual({ ...(raw.prepare('SELECT points, redemptions, announcements FROM notification_prefs').get() as object) }, { points: 0, redemptions: 1, announcements: 1 });
  assert.equal((raw.prepare(`SELECT COUNT(*) AS n FROM _migrations`).get() as any).n, MIGRATIONS.length);
});

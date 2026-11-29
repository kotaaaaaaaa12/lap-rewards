// The administrator's "reset history" tool: who may use it, what it deletes and keeps, and that the
// append-only guarantees of the ledger are intact afterwards.
import test from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { key } from './helpers.ts';
import { world } from './world.ts';
import { newBrowserSubscription } from './push-helpers.ts';
import { listBackups } from '../src/backup.ts';

const count = (w: Awaited<ReturnType<typeof world>>, table: string) =>
  (w.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

/** Some history: awards, an administrator adjustment, and a completed redemption. */
async function withHistory() {
  const w = await world();
  await w.teacher.post('/api/points/award', { student_ids: [w.ids.alice, w.ids.bob], amount: 50, reason: 'Quiz', key: key() });
  await w.admin.post('/api/admin/points/adjust', { student_id: w.ids.alice, amount: 20, reason: 'Bonus', key: key() });
  w.raw.prepare(`INSERT INTO classes (name) VALUES ('1-A')`).run();
  const reward = Number(w.raw.prepare(`INSERT INTO rewards (name, cost) VALUES ('Cookie', 30)`).run().lastInsertRowid);
  await w.alice.post('/api/me/redemptions', { reward_id: reward, key: key() });
  await w.bob.post('/api/me/redemptions', { reward_id: reward, key: key() });
  const first = (w.raw.prepare('SELECT id FROM redemptions ORDER BY id').get() as { id: number }).id;
  await w.admin.post(`/api/admin/redemptions/${first}/complete`);
  return w;
}

test('only administrators may look at or run a reset', async () => {
  const w = await withHistory();
  for (const who of [w.teacher, w.alice]) {
    assert.equal((await who.get('/api/admin/history/summary')).status, 403);
    assert.equal((await who.post('/api/admin/history/reset', { confirm: 'RESET' })).status, 403);
  }
  assert.equal((await new (w.admin.constructor as any)(w.env).get('/api/admin/history/summary')).status, 401);
  assert.ok(count(w, 'point_transactions') > 0, 'nothing was deleted');
});

test('the summary tells what a reset would delete', async () => {
  const w = await withHistory();
  const s = (await w.admin.get('/api/admin/history/summary')).data;
  assert.equal(s.transactions, 5); // 2 awards + 1 adjustment + 2 redemptions
  assert.equal(s.redemptions, 2);
  assert.equal(s.pending_redemptions, 1);
  assert.ok(s.audit_logs >= 1);
  assert.equal(s.announcements, 0);
  assert.equal(s.points_total, 50 + 50 + 20 - 30 - 30);
});

test('without the exact confirmation word nothing happens', async () => {
  const w = await withHistory();
  const before = count(w, 'point_transactions');
  for (const body of [{}, { confirm: 'reset' }, { confirm: 'yes' }, { confirm: true }, { clear_activity_log: true }]) {
    assert.equal((await w.admin.post('/api/admin/history/reset', body)).status, 400, JSON.stringify(body));
  }
  assert.equal(count(w, 'point_transactions'), before);
  assert.equal((await listBackups(w.env)).length, 0, 'no backup is made for a refused request');
});

test('reset deletes history and zeroes balances, keeps accounts, classes, rewards and the activity log', async () => {
  const w = await withHistory();
  const users = count(w, 'users'), rewards = count(w, 'rewards'), classes = count(w, 'classes');
  const auditBefore = count(w, 'audit_logs');
  const r = await w.admin.post('/api/admin/history/reset', { confirm: 'RESET' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.deleted, { transactions: 5, redemptions: 2, audit_logs: 0, announcements: 0 });

  assert.equal(count(w, 'point_transactions'), 0);
  assert.equal(count(w, 'redemptions'), 0);
  assert.equal((w.raw.prepare('SELECT COALESCE(SUM(balance),0) AS n FROM users').get() as any).n, 0);
  assert.equal(count(w, 'users'), users);
  assert.equal(count(w, 'rewards'), rewards);
  assert.equal(count(w, 'classes'), classes);

  // the activity log keeps its entries and gains one for the reset itself
  assert.equal(count(w, 'audit_logs'), auditBefore + 1);
  const last = w.raw.prepare(`SELECT actor_id, action, detail FROM audit_logs ORDER BY id DESC LIMIT 1`).get() as any;
  assert.equal(last.action, 'history.reset');
  assert.equal(last.actor_id, (w.raw.prepare(`SELECT id FROM users WHERE login_id = 'admin'`).get() as any).id);
  const detail = JSON.parse(last.detail);
  assert.equal(detail.transactions, 5); assert.equal(detail.activity_log_cleared, false);
  assert.equal(detail.backup, r.data.backup);

  // students see an empty history and 0 points
  assert.equal((await w.alice.get('/api/me')).data.user.balance, 0);
  assert.deepEqual((await w.alice.get('/api/me/transactions')).data.transactions, []);
  assert.deepEqual((await w.alice.get('/api/me/redemptions')).data.redemptions, []);
});

test('the activity log can be cleared too, but the reset itself stays on record', async () => {
  const w = await withHistory();
  assert.ok(count(w, 'audit_logs') > 1);
  const r = await w.admin.post('/api/admin/history/reset', { confirm: 'RESET', clear_activity_log: true });
  assert.equal(r.status, 200);
  assert.ok(r.data.deleted.audit_logs > 1);
  assert.equal(count(w, 'audit_logs'), 1);
  assert.equal((w.raw.prepare('SELECT action FROM audit_logs').get() as any).action, 'history.reset');
});

test('a backup with the old data is written first', async () => {
  const w = await withHistory();
  const r = await w.admin.post('/api/admin/history/reset', { confirm: 'RESET' });
  const backups = await listBackups(w.env);
  assert.equal(backups.length, 1);
  assert.equal(backups[0].key, r.data.backup);
  const stored = (w.env as any).BACKUPS.objects.get(r.data.backup).body as ArrayBuffer;
  const dump = JSON.parse(gunzipSync(Buffer.from(stored)).toString());
  assert.equal(dump.tables.point_transactions.length, 5, 'the deleted history is in the backup');
  assert.equal(dump.tables.redemptions.length, 2);
});

test('if the backup cannot be written, nothing is deleted', async () => {
  const w = await withHistory();
  (w.env as any).BACKUPS.put = async () => { throw new Error('R2 is down'); };
  const r = await w.admin.post('/api/admin/history/reset', { confirm: 'RESET' });
  assert.equal(r.status, 500);
  assert.equal(count(w, 'point_transactions'), 5);
  assert.equal(count(w, 'redemptions'), 2);
  assert.ok((w.raw.prepare('SELECT SUM(balance) AS n FROM users').get() as any).n > 0);
  assert.equal((w.raw.prepare(`SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'history.reset'`).get() as any).n, 0);
});

test('the ledger is still append-only afterwards, and keeps working', async () => {
  const w = await withHistory();
  await w.admin.post('/api/admin/history/reset', { confirm: 'RESET' });

  const triggers = (w.raw.prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name`).all() as any[]).map((x) => x.name);
  assert.deepEqual(triggers, ['trg_pt_apply_balance', 'trg_pt_no_delete', 'trg_pt_no_update']);

  assert.equal((await w.teacher.post('/api/points/award', { student_ids: [w.ids.alice], amount: 5, reason: 'After reset', key: key() })).status, 201);
  assert.equal((await w.alice.get('/api/me')).data.user.balance, 5);
  assert.throws(() => w.raw.prepare('DELETE FROM point_transactions').run(), /append-only/);
  assert.throws(() => w.raw.prepare('UPDATE point_transactions SET reason = 1').run(), /append-only/);

  // can be reset again
  assert.equal((await w.admin.post('/api/admin/history/reset', { confirm: 'RESET' })).status, 200);
  assert.equal(count(w, 'point_transactions'), 0);
});

test('a failure in the middle leaves the delete guard in place (all or nothing)', async () => {
  const w = await withHistory();
  // make a late statement of the batch fail: the audit entry needs a valid actor
  const original = (w.env as any).DB.batch.bind((w.env as any).DB);
  (w.env as any).DB.batch = async (stmts: any[]) => {
    if (stmts.some((s) => /DROP TRIGGER/.test(s.sql))) stmts.push((w.env as any).DB.prepare('SELECT * FROM does_not_exist'));
    return original(stmts);
  };
  const r = await w.admin.post('/api/admin/history/reset', { confirm: 'RESET' });
  assert.equal(r.status, 500);
  assert.equal(count(w, 'point_transactions'), 5, 'rolled back');
  assert.throws(() => w.raw.prepare('DELETE FROM point_transactions').run(), /append-only/, 'guard still there');
});

test('notifications still work after a reset and old events are not announced', async (t) => {
  const real = globalThis.fetch;
  const sent: string[] = [];
  globalThis.fetch = (async (url: string) => { sent.push(url); return new Response(null, { status: 201 }); }) as typeof fetch;
  t.after(() => { globalThis.fetch = real; });

  const w = await world();
  const browser = await newBrowserSubscription();
  await w.alice.post('/api/me/push/subscribe', { endpoint: 'https://fcm.googleapis.com/fcm/send/a', keys: { p256dh: browser.p256dh, auth: browser.auth }, lang: 'en' });
  await w.teacher.post('/api/points/award', { student_ids: [w.ids.alice], amount: 5, reason: 'Before', key: key() });
  assert.equal(sent.length, 1);

  w.raw.prepare(`INSERT INTO push_outbox (subscription_id, kind, data, next_attempt_at, created_at) VALUES (1, 'tx.award', '{}', 9999999999, 0)`).run();
  await w.admin.post('/api/admin/history/reset', { confirm: 'RESET' });
  assert.equal(count(w, 'push_outbox'), 0, 'queued messages about deleted events are dropped');

  await w.teacher.post('/api/points/award', { student_ids: [w.ids.alice], amount: 7, reason: 'After', key: key() });
  assert.equal(sent.length, 2, 'ids continue after the reset, so the new award is announced');
});

test('the limit on resets is separate from the limit on password resets', async () => {
  const w = await withHistory();
  const adminId = (w.raw.prepare(`SELECT id FROM users WHERE login_id = 'admin'`).get() as any).id;
  const now = Math.floor(Date.now() / 1000);
  // 30 password resets in the last hour (the limit of that other feature) must not block a history reset
  for (let i = 0; i < 30; i++) w.raw.prepare('INSERT INTO auth_attempts (key, at) VALUES (?1, ?2)').run(`reset:${adminId}`, now);
  assert.equal((await w.admin.post('/api/admin/history/reset', { confirm: 'RESET' })).status, 200);
  // and a history reset does not use up password resets
  assert.equal((w.raw.prepare(`SELECT COUNT(*) AS n FROM auth_attempts WHERE key = ?1`).get(`reset:${adminId}`) as any).n, 30);
  // history resets have their own limit: 5 per hour
  for (let i = 0; i < 4; i++) assert.equal((await w.admin.post('/api/admin/history/reset', { confirm: 'RESET' })).status, 200);
  assert.equal((await w.admin.post('/api/admin/history/reset', { confirm: 'RESET' })).status, 429);
});

test('sent announcements are part of the log: kept by default, cleared together with the activity log', async (t) => {
  const real = globalThis.fetch;
  globalThis.fetch = (async () => new Response(null, { status: 201 })) as typeof fetch;
  t.after(() => { globalThis.fetch = real; });
  const w = await withHistory();
  const browser = await newBrowserSubscription();
  await w.alice.post('/api/me/push/subscribe', { endpoint: 'https://fcm.googleapis.com/fcm/send/a', keys: { p256dh: browser.p256dh, auth: browser.auth } });
  await w.admin.post('/api/admin/announcements', { title: 'Test', body: 'test message', audience: { type: 'all' }, key: key() });
  assert.equal(count(w, 'admin_notifications'), 1);
  assert.equal((await w.admin.get('/api/admin/history/summary')).data.announcements, 1);

  await w.admin.post('/api/admin/history/reset', { confirm: 'RESET' });
  assert.equal(count(w, 'admin_notifications'), 1, 'kept');
  const r = await w.admin.post('/api/admin/history/reset', { confirm: 'RESET', clear_activity_log: true });
  assert.equal(r.data.deleted.announcements, 1);
  assert.equal(count(w, 'admin_notifications'), 0);
});

test('clearing the activity log also clears the list of sent announcements (and only then)', async (t) => {
  const real = globalThis.fetch;
  globalThis.fetch = (async () => new Response(null, { status: 201 })) as typeof fetch;
  t.after(() => { globalThis.fetch = real; });
  const w = await withHistory();
  const browser = await newBrowserSubscription();
  await w.alice.post('/api/me/push/subscribe', { endpoint: 'https://fcm.googleapis.com/fcm/send/a', keys: { p256dh: browser.p256dh, auth: browser.auth }, lang: 'en' });
  assert.equal((await w.admin.post('/api/admin/announcements', { title: 'Test', body: 'Only a test', audience: { type: 'all' }, key: key() })).status, 201);
  assert.equal((await w.admin.get('/api/admin/history/summary')).data.announcements, 1);

  await w.admin.post('/api/admin/history/reset', { confirm: 'RESET' });
  assert.equal(count(w, 'admin_notifications'), 1, 'kept when the activity log is kept');
  const r = await w.admin.post('/api/admin/history/reset', { confirm: 'RESET', clear_activity_log: true });
  assert.equal(r.data.deleted.announcements, 1);
  assert.equal(count(w, 'admin_notifications'), 0);
});

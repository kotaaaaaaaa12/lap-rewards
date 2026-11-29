// A ready-made school for tests: an administrator, a teacher and two students (alice, bob), all signed in.
import assert from 'node:assert/strict';
import { Client } from './helpers.ts';
import { FakeD1, makeEnv } from './fake.ts';
import { hashPassword } from '../src/auth.ts';

export async function world() {
  const env = makeEnv();
  const raw = (env.DB as unknown as FakeD1).raw;
  const admin = new Client(env, '10.0.0.1');
  let r = await admin.post('/api/setup', { token: 'setup-token-for-tests', login_id: 'admin', nickname: 'Admin', password: 'adminpass1' });
  assert.equal(r.status, 201);
  await admin.login('admin', 'adminpass1');

  // A teacher, created directly in the database.
  raw.prepare(`INSERT INTO users (login_id, nickname, password_hash, role) VALUES ('teacher1', 'Ms Teacher', ?1, 'teacher')`)
    .run(await hashPassword('teacherpass1', 1000));
  const teacher = new Client(env, '10.0.0.2');
  assert.equal((await teacher.login('teacher1', 'teacherpass1')).status, 200);

  const people: Record<string, Client> = {};
  const ids: Record<string, number> = {};
  for (const [i, name] of ['alice', 'bob'].entries()) {
    const c = new Client(env, `10.0.1.${i}`);
    r = await c.post('/api/auth/register', { nickname: name, login_id: name, password: 'studentpass1', password_confirm: 'studentpass1' });
    assert.equal(r.status, 201);
    await c.login(name, 'studentpass1');
    people[name] = c;
    ids[name] = (raw.prepare('SELECT id FROM users WHERE login_id = ?1').get(name) as { id: number }).id;
  }
  const outbox = () => (raw.prepare('SELECT * FROM push_outbox ORDER BY id').all() as any[]);
  const devices = () => (raw.prepare('SELECT * FROM push_subscriptions ORDER BY id').all() as any[]);
  return { env, raw, admin, teacher, alice: people.alice, bob: people.bob, ids, outbox, devices };
}

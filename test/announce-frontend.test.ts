// The administrator's announcement dialog and page, run against a fake DOM with the API mocked.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { existsSync, readFileSync } from 'node:fs';
import { FakeEl, FakeNode, FakeText, plain, settle, text } from './fakedom.ts';

// Stand-in for the two things announce.js uses from admin.js, used only when that file is not at hand.
const ADMIN_STANDIN = `const ADMIN_TABS = [['#/admin', 'Overview']];
function adminTabs(current) { return h('nav', { class: 'subnav' }, ADMIN_TABS.map(([href, label]) => h('a', { href, class: href === current ? 'active' : '' }, t(label)))); }`;

const CLASSES = [{ id: 1, name: '1-A', student_count: 2 }, { id: 2, name: '1-B', student_count: 3 }];

function makeApp(role = 'admin', opts: { announce?: boolean } = {}) {
  const calls: [string, string, any][] = [];
  const toasts: string[] = [];
  const modals: { title: string; body: FakeEl; actions: any[]; closed: boolean }[] = [];
  const toastEl = new FakeEl('div');
  const document = {
    documentElement: {} as Record<string, string>, body: new FakeEl('body'),
    createElement: (t: string) => new FakeEl(t), createElementNS: (_n: string, t: string) => new FakeEl(t), createTextNode: (d: string) => new FakeText(d),
    getElementById: () => toastEl,
  };
  const ctx: any = {
    document, window: { addEventListener() {} }, navigator: {}, Node: FakeNode, console, Intl, URLSearchParams, Promise, JSON, Math, Date, Object, Array, Error,
    setTimeout: (f: () => void, ms: number) => { const t = setTimeout(f, ms); t.unref?.(); return t; }, clearTimeout, location: { hash: '' },
    crypto: { randomUUID: () => 'abcdef12-3456-7890-abcd-ef1234567890' },
  };
  vm.createContext(ctx);
  const load = (f: string) => vm.runInContext(readFileSync(`public/${f}.js`, 'utf8'), ctx, { filename: f + '.js' });
  load('i18n'); load('i18n-announce'); load('core');
  if (existsSync('public/admin.js')) load('admin'); else vm.runInContext(ADMIN_STANDIN, ctx);
  load('staff');
  if (opts.announce !== false) load('announce');

  const state = {
    reach: { students: 30, reachable_students: 12, devices: 14 } as Record<string, number>,
    list: [] as any[], failSend: false, sendResult: { ok: true, id: 7, students: 12, devices: 14 } as Record<string, unknown>,
  };
  ctx.__api = async (method: string, path: string, body?: any) => {
    calls.push([method, path, body]);
    if (method === 'GET' && path === '/classes') return { classes: CLASSES, unassigned_count: 1 };
    if (method === 'GET' && path === '/students?limit=200') return { students: [{ id: 5, login_id: 'al', nickname: 'Al', class_name: null, balance: 1 }, { id: 6, login_id: 'bo', nickname: 'Bo', class_name: '1-A', balance: 2 }], total: 2 };
    if (method === 'GET' && path.startsWith('/admin/announcements')) return { announcements: state.list };
    if (method === 'POST' && path === '/admin/announcements/preview') return { ...state.reach };
    if (method === 'POST' && path === '/admin/announcements') {
      if (state.failSend) { const e: any = new Error('Server error'); e.status = 500; throw e; }
      return { ...state.sendResult };
    }
    throw new Error('unmocked API call: ' + method + ' ' + path);
  };
  ctx.__openModal = (title: string, body: FakeEl, actions: any[]) => {
    const m = { title, body, actions, closed: false };
    modals.push(m);
    return { close: () => { m.closed = true; }, setBody: (b: FakeEl) => { m.body = b; }, setActions: (a: any[]) => { m.actions = a; } };
  };
  ctx.__toast = (msg: string, kind: string) => toasts.push(`${kind}: ${msg}`);
  vm.runInContext('api = __api; openModal = __openModal; toast = __toast; render = () => {}', ctx);
  ctx.__user = { id: 1, login_id: 'x', nickname: 'X', role, class_id: null, class_name: null, balance: 0, must_change_password: false };
  vm.runInContext('state.user = __user', ctx);
  const run = (code: string) => vm.runInContext(code, ctx);
  const pressed = (m: { closed: boolean }) => ({ close: () => { m.closed = true; }, setBody: (b: FakeEl) => { (m as any).body = b; }, setActions: (a: any[]) => { (m as any).actions = a; } });
  return { ctx, calls, toasts, modals, state, run, pressed };
}
const byId = (root: FakeEl, id: string) => root.all().find((e) => e.attrs.id === id)!;
const label = (m: { actions: any[] }, l: string) => m.actions.find((a) => a.label === l);
const posts = (app: ReturnType<typeof makeApp>, path: string) => app.calls.filter(([me, p]) => me === 'POST' && p === path);
async function openFlow(app: ReturnType<typeof makeApp>, arg = '') {
  await app.run(`openAnnounceFlow(${arg})`); await settle();
  return app.modals[app.modals.length - 1];
}
async function fill(m: { body: FakeEl }, title: string, body: string) {
  byId(m.body, 'an_title').value = title;
  byId(m.body, 'an_text').value = body;
}

test('the Announcements tab is added to the administration tabs, and the page lists what was sent', async () => {
  const app = makeApp();
  assert.deepEqual(plain(app.run('ADMIN_TABS.at(-1)')), ['#/admin/announcements', 'Announcements']);
  app.state.list = [
    { id: 2, created_at: '2026-11-29T01:00:00.000Z', title: 'No school', body: 'Typhoon', audience: { type: 'all' }, students: 12, devices: 14, sender_nickname: 'Admin' },
    { id: 1, created_at: '2026-11-28T01:00:00.000Z', title: 'Quiz', body: 'Bring a pen', audience: { type: 'class', class_id: 1, class_name: '1-A' }, students: 2, devices: 2, sender_nickname: null },
  ];
  const root = new FakeEl('div'); app.ctx.__root = root;
  await app.run('viewAdminAnnouncements(__root)'); await settle();
  const t = text(root);
  assert.match(t, /No school/); assert.match(t, /Typhoon/); assert.match(t, /All students/); assert.match(t, /by Admin/);
  assert.match(t, /Class 1-A/); assert.match(t, /12 students · 14 devices/);
  assert.match(t, /suspended accounts never do/);
  assert.ok(root.all().some((e) => e.tag === 'button' && text(e) === 'New announcement'));
  assert.ok(root.all().some((e) => e.tag === 'a' && e.attrs.href === '#/admin/announcements' && e.className === 'active'), 'tab is highlighted');

  app.state.list = [];
  const empty = new FakeEl('div'); app.ctx.__root = empty;
  await app.run('viewAdminAnnouncements(__root)'); await settle();
  assert.match(text(empty), /No announcements sent yet\./);
});

test('compose, review, send: the server gets exactly what was written, once', async () => {
  const app = makeApp();
  const m = await openFlow(app);
  assert.equal(m.title, 'Send announcement');
  assert.deepEqual(plain(posts(app, '/admin/announcements/preview')[0][2]), { audience: { type: 'all' } });
  assert.match(text(m.body), /Reaches 12 of 30 students \(14 devices\)\./);

  await fill(m, '  No school tomorrow ', ' Typhoon warning. ');
  await label(m, 'Review').onclick(new FakeEl('button'), app.pressed(m));
  assert.match(text(m.body), /To: All students/);
  assert.match(text(m.body), /No school tomorrow/); assert.match(text(m.body), /Typhoon warning\./);
  assert.match(text(m.body), /cannot be taken back/);
  assert.deepEqual(plain(m.actions.map((a: any) => a.label)), ['Back', 'Send now']);
  assert.equal(posts(app, '/admin/announcements').length, 0, 'nothing is sent by reviewing');

  await label(m, 'Send now').onclick(new FakeEl('button'), app.pressed(m));
  await settle();
  const [post] = posts(app, '/admin/announcements');
  assert.deepEqual(plain(post[2]), { title: 'No school tomorrow', body: 'Typhoon warning.', audience: { type: 'all' }, key: 'abcdef12-3456-7890-abcd-ef1234567890' });
  assert.equal(m.closed, true);
  assert.deepEqual(app.toasts, ['success: Sent to 12 students.']);
});

test('going back from the review keeps the text; sending again uses the same key', async () => {
  const app = makeApp();
  const m = await openFlow(app);
  await fill(m, 'Hello', 'World');
  await label(m, 'Review').onclick(new FakeEl('button'), app.pressed(m));
  await label(m, 'Back').onclick(new FakeEl('button'), app.pressed(m));
  assert.equal(byId(m.body, 'an_title').value, 'Hello');
  await label(m, 'Review').onclick(new FakeEl('button'), app.pressed(m));
  app.state.failSend = true;
  await label(m, 'Send now').onclick(new FakeEl('button'), app.pressed(m));
  assert.equal(m.closed, false, 'an error keeps the dialog open');
  app.state.failSend = false;
  await label(m, 'Send now').onclick(new FakeEl('button'), app.pressed(m));
  const keys = posts(app, '/admin/announcements').map((p) => p[2].key);
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1], 'a retry cannot send twice');
});

test('an empty title or message is not sent; nobody to reach blocks the review', async () => {
  const app = makeApp();
  const m = await openFlow(app);
  await fill(m, '', 'text');
  await label(m, 'Review').onclick(new FakeEl('button'), app.pressed(m));
  await fill(m, 'title', '   ');
  await label(m, 'Review').onclick(new FakeEl('button'), app.pressed(m));
  assert.deepEqual(app.toasts, ['error: Enter a title and a message.', 'error: Enter a title and a message.']);

  const none = makeApp();
  none.state.reach = { students: 5, reachable_students: 0, devices: 0 };
  const m2 = await openFlow(none);
  assert.match(text(m2.body), /Nobody can receive this yet/);
  await fill(m2, 'title', 'text');
  await label(m2, 'Review').onclick(new FakeEl('button'), none.pressed(m2));
  assert.match(none.toasts[0], /Nobody can receive this yet/);
  assert.equal(none.modals[0].actions[1].label, 'Review', 'still on the first step');
});

test('choosing a class or students without a class changes the audience and the preview', async () => {
  const app = makeApp();
  const m = await openFlow(app);
  const kind = byId(m.body, 'an_kind');
  const klass = byId(m.body, 'an_class');
  assert.equal(klass.hidden, true);
  assert.deepEqual(plain(kind.all().filter((e) => e.tag === 'option').map((o) => o.value)), ['all', 'class', 'unassigned']);

  kind.value = 'class'; await kind.fire('change'); await settle();
  assert.equal(klass.hidden, false);
  klass.value = '2'; await klass.fire('change'); await settle();
  assert.deepEqual(plain(posts(app, '/admin/announcements/preview').at(-1)![2]), { audience: { type: 'class', class_id: 2 } });

  kind.value = 'unassigned'; await kind.fire('change'); await settle();
  assert.equal(klass.hidden, true);
  assert.deepEqual(plain(posts(app, '/admin/announcements/preview').at(-1)![2]), { audience: { type: 'unassigned' } });

  kind.value = 'class'; await kind.fire('change'); klass.value = '1'; await settle();
  await fill(m, 'T', 'B');
  await label(m, 'Review').onclick(new FakeEl('button'), app.pressed(m));
  assert.match(text(m.body), /To: Class 1-A/);
  await label(m, 'Send now').onclick(new FakeEl('button'), app.pressed(m));
  assert.deepEqual(plain(posts(app, '/admin/announcements').at(-1)![2].audience), { type: 'class', class_id: 1 });
});

test('from the student list: the chosen students are the audience, no audience picker is shown', async () => {
  const app = makeApp();
  app.ctx.__chosen = [{ id: 5, nickname: 'Al' }, { id: 6, nickname: 'Bo' }];
  const m = await openFlow(app, '{ students: __chosen }');
  assert.equal(byId(m.body, 'an_kind'), undefined);
  assert.match(text(m.body), /2 chosen students/);
  assert.equal(app.calls.some(([, p]) => p === '/classes'), false);
  assert.deepEqual(plain(posts(app, '/admin/announcements/preview')[0][2]), { audience: { type: 'students', student_ids: [5, 6] } });
  await fill(m, 'T', 'B');
  await label(m, 'Review').onclick(new FakeEl('button'), app.pressed(m));
  await label(m, 'Send now').onclick(new FakeEl('button'), app.pressed(m));
  assert.deepEqual(plain(posts(app, '/admin/announcements').at(-1)![2].audience), { type: 'students', student_ids: [5, 6] });
});

test('the student list offers "Send notification" to administrators only', async () => {
  for (const [role, expected] of [['admin', true], ['teacher', false]] as const) {
    const app = makeApp(role);
    const root = new FakeEl('div'); app.ctx.__root = root; app.ctx.__q = new URLSearchParams('');
    await app.run('viewStudents(__root, __q)'); await settle();
    const box = root.all().find((e) => e.tag === 'input' && e.attrs['aria-label'] === 'Select Al')!;
    box.checked = true; await box.fire('change');
    const has = root.all().some((e) => e.tag === 'button' && text(e) === 'Send notification');
    assert.equal(has, expected, role);
  }
  const without = makeApp('admin', { announce: false });
  const root = new FakeEl('div'); without.ctx.__root = root; without.ctx.__q = new URLSearchParams('');
  await without.run('viewStudents(__root, __q)'); await settle();
  const box = root.all().find((e) => e.tag === 'input' && e.attrs['aria-label'] === 'Select Al')!;
  box.checked = true; await box.fire('change');
  assert.ok(!root.all().some((e) => e.tag === 'button' && text(e) === 'Send notification'), 'works without the script');
});

test('a very large audience mentions that delivery takes a few minutes; a duplicate says nothing was sent twice', async () => {
  const app = makeApp();
  app.state.reach = { students: 300, reachable_students: 280, devices: 320 };
  const m = await openFlow(app);
  await fill(m, 'T', 'B');
  await label(m, 'Review').onclick(new FakeEl('button'), app.pressed(m));
  assert.match(text(m.body), /Delivery to many devices can take a few minutes\./);
  app.state.sendResult = { ok: true, duplicate: true, id: 3 };
  await label(m, 'Send now').onclick(new FakeEl('button'), app.pressed(m));
  assert.deepEqual(app.toasts, ['success: Already sent. Nothing was sent twice.']);
});

test('Japanese', async () => {
  const app = makeApp();
  app.run("setLang('ja')");
  const m = await openFlow(app);
  assert.equal(m.title, 'お知らせを送る');
  assert.match(text(m.body), /30人中12人に届きます\(端末14台\)。/);
  await fill(m, '', '');
  await m.actions[1].onclick(new FakeEl('button'), app.pressed(m)); // the "Review" button, in Japanese
  assert.deepEqual(app.toasts, ['error: タイトルと本文を入力してください。']);
});

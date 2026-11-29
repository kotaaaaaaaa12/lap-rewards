// The "Reset history" button on the Award history page and its confirmation dialog.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { FakeEl, FakeNode, FakeText, plain, settle, text } from './fakedom.ts';

function makeApp(role: string, opts: { loadReset?: boolean } = {}) {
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
  };
  vm.createContext(ctx);
  const files = ['i18n', 'i18n-reset', 'core', 'staff'].concat(opts.loadReset === false ? [] : ['reset']);
  for (const f of files) vm.runInContext(readFileSync(`public/${f}.js`, 'utf8'), ctx, { filename: f + '.js' });

  const state = { summary: { transactions: 12, redemptions: 3, pending_redemptions: 1, audit_logs: 40, announcements: 2, points_total: 77 }, failReset: false };
  ctx.__api = async (method: string, path: string, body?: any) => {
    calls.push([method, path, body]);
    if (method === 'GET' && path.startsWith('/points/transactions')) return { transactions: [] };
    if (method === 'GET' && path === '/admin/history/summary') return { ...state.summary };
    if (method === 'POST' && path === '/admin/history/reset') {
      if (state.failReset) { const e: any = new Error('Server error'); e.status = 500; throw e; }
      return { ok: true };
    }
    throw new Error('unmocked API call: ' + method + ' ' + path);
  };
  ctx.__openModal = (title: string, body: FakeEl, actions: any[]) => {
    const m = { title, body, actions, closed: false };
    modals.push(m);
    return { close: () => { m.closed = true; } };
  };
  ctx.__toast = (msg: string, kind: string) => toasts.push(`${kind}: ${msg}`);
  vm.runInContext('api = __api; openModal = __openModal; toast = __toast; render = () => {}', ctx);
  ctx.__user = { id: 1, login_id: 'x', nickname: 'X', role, class_id: null, class_name: null, balance: 0, must_change_password: false };
  vm.runInContext('state.user = __user', ctx);
  const run = (code: string) => vm.runInContext(code, ctx);
  const openAwards = async () => { const root = new FakeEl('div'); ctx.__root = root; await run('viewAwards(__root)'); await settle(); return root; };
  return { ctx, calls, toasts, modals, run, openAwards, state };
}
const resetButton = (root: FakeEl, label = 'Reset history…') => root.all().find((e) => e.tag === 'button' && text(e) === label);
const byId = (root: FakeEl, id: string) => root.all().find((e) => e.attrs.id === id)!;
const act = (m: { actions: any[] }, label: string) => m.actions.find((a) => a.label === label);

test('only administrators see the button', async () => {
  assert.ok(resetButton(await makeApp('admin').openAwards()));
  assert.equal(resetButton(await makeApp('teacher').openAwards()), undefined);
  assert.equal(resetButton(await makeApp('admin', { loadReset: false }).openAwards()), undefined, 'and the page works without the script');
});

test('the dialog states exactly what will be deleted and offers a danger button', async () => {
  const app = makeApp('admin');
  const root = await app.openAwards();
  await resetButton(root)!.fire('click'); await settle();
  assert.equal(app.modals.length, 1);
  const m = app.modals[0];
  assert.equal(m.title, 'Reset history');
  const body = text(m.body);
  assert.match(body, /permanently deletes 12 point entries and 3 reward requests \(1 still pending\)/);
  assert.match(body, /sets every balance to 0/);
  assert.match(body, /A backup is saved automatically just before/);
  assert.match(body, /Keep the activity log and sent announcements/);
  assert.match(body, /Also clear the activity log and sent announcements \(42 entries\)/);
  assert.deepEqual(plain(m.actions.map((a) => [a.label, a.kind])), [['Cancel', 'ghost'], ['Delete history', 'danger']]);
  assert.equal(byId(m.body, 'reset_word').attrs.placeholder, 'RESET');
  assert.ok(!app.calls.some(([me, p]) => me === 'POST' && p === '/admin/history/reset'), 'opening the dialog deletes nothing');
});

test('nothing is sent until RESET is typed exactly', async () => {
  const app = makeApp('admin');
  await (resetButton(await app.openAwards())!).fire('click'); await settle();
  const m = app.modals[0];
  const word = byId(m.body, 'reset_word');
  for (const typed of ['', 'reset', 'RESE', 'yes']) {
    word.value = typed;
    await act(m, 'Delete history').onclick(new FakeEl('button'), { close: () => { m.closed = true; } });
  }
  assert.equal(app.toasts.length, 4);
  assert.ok(app.toasts.every((x) => x === 'error: Type RESET to confirm.'));
  assert.ok(!app.calls.some(([me, p]) => me === 'POST'));
  assert.equal(m.closed, false);
});

test('confirming sends the choice, closes the dialog, says a backup was made and reloads the list', async () => {
  for (const [choice, expected] of [['', false], ['1', true]] as const) {
    const app = makeApp('admin');
    await (resetButton(await app.openAwards())!).fire('click'); await settle();
    const m = app.modals[0];
    byId(m.body, 'reset_word').value = ' RESET ';
    byId(m.body, 'reset_log').value = choice;
    const loads = app.calls.filter(([, p]) => p.startsWith('/points/transactions')).length;
    await act(m, 'Delete history').onclick(new FakeEl('button'), { close: () => { m.closed = true; } });
    await settle();
    const post = app.calls.find(([me, p]) => me === 'POST' && p === '/admin/history/reset')!;
    assert.deepEqual(plain(post[2]), { confirm: 'RESET', clear_activity_log: expected });
    assert.equal(m.closed, true);
    assert.deepEqual(app.toasts, ['success: History cleared. A backup was saved first.']);
    assert.equal(app.calls.filter(([, p]) => p.startsWith('/points/transactions')).length, loads + 1, 'history is reloaded');
  }
});

test('a server error keeps the dialog open so nothing looks done', async () => {
  const app = makeApp('admin');
  await (resetButton(await app.openAwards())!).fire('click'); await settle();
  const m = app.modals[0];
  byId(m.body, 'reset_word').value = 'RESET';
  app.state.failReset = true;
  await act(m, 'Delete history').onclick(new FakeEl('button'), { close: () => { m.closed = true; } });
  assert.equal(m.closed, false);
  assert.ok(!app.toasts.some((x) => x.startsWith('success')));
});

test('Japanese', async () => {
  const app = makeApp('admin');
  app.run("setLang('ja')");
  const root = await app.openAwards();
  const btn = resetButton(root, '履歴をリセット…');
  assert.ok(btn, text(root));
  await btn!.fire('click'); await settle();
  const m = app.modals[0];
  assert.equal(m.title, '履歴のリセット');
  assert.match(text(m.body), /ポイント履歴12件と景品リクエスト3件\(うち未処理1件\)を完全に削除し/);
  assert.match(text(m.body), /確認のため RESET と入力してください/);
  assert.equal(m.actions[1].label, '履歴を削除する');
  byId(m.body, 'reset_word').value = '';
  await act(m, '履歴を削除する').onclick(new FakeEl('button'), { close() {} });
  assert.deepEqual(app.toasts, ['error: 確認のため RESET と入力してください。']);
});

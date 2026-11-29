'use strict';
// Administrator announcements: write a push notification and send it to students.
// Two entry points: the "Announcements" tab of the administration area (everyone, a class, students
// without a class) and the "Send notification" button on the student list (the students ticked there).
// The server decides who really receives it (active students with notifications on); this dialog shows
// how many that is before anything is sent.

ADMIN_TABS.push(['#/admin/announcements', 'Announcements']);

function audienceText(a) {
  switch (a.type) {
    case 'all': return t('All students');
    case 'unassigned': return t('Students without a class');
    case 'class': return a.class_name ? t('Class {name}', { name: a.class_name }) : t('A class that no longer exists');
    case 'students': return tn(a.count, '1 chosen student', '{n} chosen students');
    default: return '';
  }
}

/** opts: { students?: [{id, nickname}], onDone? }. With `students` the audience is fixed to them. */
async function openAnnounceFlow(opts) {
  const o = opts || {};
  const fixed = o.students && o.students.length ? o.students : null;
  const key = newKey(); // one key per dialog: a double tap or a retry cannot send twice
  let classes = [];
  if (!fixed) {
    const cl = await act(null, () => api('GET', '/classes'));
    if (!cl) return;
    classes = cl.classes;
  }

  const kind = h('select', { id: 'an_kind', 'aria-label': t('Send to') },
    h('option', { value: 'all' }, t('All students')),
    classes.length ? h('option', { value: 'class' }, t('One class')) : null,
    h('option', { value: 'unassigned' }, t('Students without a class')));
  const klass = h('select', { id: 'an_class', 'aria-label': t('Class'), hidden: true }, classes.map((c) => h('option', { value: c.id }, c.name)));
  const title = h('input', { id: 'an_title', type: 'text', maxlength: 80, required: true, autocomplete: 'off', placeholder: t('e.g. No school tomorrow') });
  const text = h('textarea', { id: 'an_text', rows: 4, maxlength: 300, required: true });
  const reachLine = h('p', { class: 'muted small' }, '…');

  const audience = () => {
    if (fixed) return { type: 'students', student_ids: fixed.map((s) => s.id) };
    if (kind.value === 'class') return { type: 'class', class_id: Number(klass.value) };
    return { type: kind.value };
  };
  const labelFor = (a) => (a.type === 'class' ? audienceText({ type: 'class', class_name: (classes.find((c) => c.id === a.class_id) || {}).name })
    : a.type === 'students' ? audienceText({ type: 'students', count: a.student_ids.length }) : audienceText(a));

  let reach = null;
  const refreshReach = async () => {
    reach = null;
    reachLine.textContent = '…';
    const seq = ++refreshReach.seq;
    try {
      const res = await api('POST', '/admin/announcements/preview', { audience: audience() });
      if (seq !== refreshReach.seq) return;
      reach = res;
      reachLine.textContent = res.devices
        ? t('Reaches {students} of {total} students ({devices} devices).', { students: res.reachable_students, total: res.students, devices: res.devices })
        : t('Nobody can receive this yet: no one in this group has turned on notifications.');
    } catch (e) {
      if (seq === refreshReach.seq) reachLine.textContent = e.message || '';
    }
  };
  refreshReach.seq = 0;
  kind.addEventListener('change', () => { klass.hidden = kind.value !== 'class'; refreshReach(); });
  klass.addEventListener('change', refreshReach);

  const form = h('form', { onsubmit: (e) => e.preventDefault() },
    fixed
      ? h('p', { class: 'muted' }, labelFor(audience()))
      : [h('div', { class: 'field' }, h('label', { for: 'an_kind' }, t('Send to')), kind), klass],
    h('div', { class: 'field' }, h('label', { for: 'an_title' }, t('Title')), title),
    h('div', { class: 'field' }, h('label', { for: 'an_text' }, t('Message')), text),
    reachLine);
  if (!fixed) klass.hidden = true;

  const step1 = [
    { label: t('Cancel'), kind: 'ghost', onclick: (_b, m) => m.close() },
    { label: t('Review'), kind: 'primary', onclick: (_b, m) => review(m) },
  ];

  const review = (m) => {
    const ti = title.value.trim();
    const te = text.value.trim();
    if (!ti || !te) { toast(t('Enter a title and a message.'), 'error'); return; }
    if (!reach || !reach.devices) { toast(t('Nobody can receive this yet: no one in this group has turned on notifications.'), 'error'); return; }
    const a = audience();
    m.setBody(h('div', null,
      h('p', null, h('strong', null, t('To: {who}', { who: labelFor(a) }))),
      h('div', { class: 'card' }, h('div', { class: 'row-title' }, ti), h('div', { class: 'row-sub' }, te)),
      h('p', { class: 'muted small' }, t('Reaches {students} of {total} students ({devices} devices).', { students: reach.reachable_students, total: reach.students, devices: reach.devices })),
      reach.devices > 40 ? h('p', { class: 'muted small' }, t('Delivery to many devices can take a few minutes.')) : null,
      h('p', { class: 'muted small' }, t('Check the text. A sent notification cannot be taken back.'))));
    m.setActions([
      { label: t('Back'), kind: 'ghost', onclick: () => { m.setBody(form); m.setActions(step1); } },
      { label: t('Send now'), kind: 'primary', onclick: async (btn) => {
        const res = await act(btn, () => api('POST', '/admin/announcements', { title: ti, body: te, audience: a, key }));
        if (!res) return;
        m.close();
        toast(res.duplicate ? t('Already sent. Nothing was sent twice.') : t('Sent to {n} students.', { n: res.students }), 'success');
        if (o.onDone) o.onDone();
      } },
    ]);
  };

  const m = openModal(t('Send announcement'), form, step1);
  refreshReach();
  title.focus();
}

async function viewAdminAnnouncements(root) {
  const list = h('ul', { class: 'list' });
  const more = h('button', { class: 'btn ghost block', type: 'button' }, t('Load more'));
  let before = null;
  const load = async () => {
    const res = await act(more, () => api('GET', '/admin/announcements?limit=30' + (before ? '&before=' + before : '')));
    if (!res) return;
    res.announcements.forEach((x) => list.append(h('li', { class: 'row' },
      h('div', { class: 'row-main' },
        h('div', { class: 'row-title' }, x.title),
        h('div', { class: 'row-sub' }, x.body),
        h('div', { class: 'row-meta' }, [fmtDate(x.created_at), audienceText(x.audience), x.sender_nickname ? t('by {name}', { name: x.sender_nickname }) : ''].filter(Boolean).join(' · '))),
      h('div', { class: 'row-side muted small' }, t('{students} students · {devices} devices', { students: x.students, devices: x.devices })))));
    if (res.announcements.length) before = res.announcements[res.announcements.length - 1].id;
    more.hidden = res.announcements.length < 30;
    if (!list.children.length) list.replaceWith(empty(t('No announcements sent yet.')));
  };
  more.addEventListener('click', load);
  append(root, [
    h('div', { class: 'section-head' }, h('h2', null, t('Announcements')),
      h('button', { class: 'btn small primary', type: 'button', onclick: () => openAnnounceFlow({ onDone: () => render() }) }, t('New announcement'))),
    adminTabs('#/admin/announcements'),
    h('p', { class: 'muted' }, t('Send a push notification to students. Only students who turned on notifications on a device receive it; suspended accounts never do.')),
    list, more]);
  await load();
}

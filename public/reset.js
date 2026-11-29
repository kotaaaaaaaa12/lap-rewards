'use strict';
// Administrator tool: delete the point history (for example test data before going live).
// Opened from the "Award history" page. The server enforces everything (administrators only, the
// confirmation word, a backup before deleting); this dialog only makes the consequences clear.

async function openResetFlow(onDone) {
  const s = await act(null, () => api('GET', '/admin/history/summary'));
  if (!s) return;

  const log = h('select', { id: 'reset_log', 'aria-label': t('What to do with the activity log') },
    h('option', { value: '' }, t('Keep the activity log and sent announcements')),
    h('option', { value: '1' }, t('Also clear the activity log and sent announcements ({n} entries)', { n: s.audit_logs + s.announcements })));
  const word = h('input', { id: 'reset_word', type: 'text', autocomplete: 'off', autocapitalize: 'characters', placeholder: 'RESET' });

  const body = h('div', null,
    h('p', null, t('This permanently deletes {transactions} point entries and {redemptions} reward requests ({pending} still pending), and sets every balance to 0. Accounts, classes and rewards are kept.',
      { transactions: s.transactions, redemptions: s.redemptions, pending: s.pending_redemptions })),
    h('p', { class: 'muted small' }, t('A backup is saved automatically just before. To undo a mistake, restore that backup (see docs/BACKUP-RESTORE.md).')),
    field(t('What to do with the activity log'), log),
    field(t('Type RESET to confirm'), word));

  openModal(t('Reset history'), body, [
    { label: t('Cancel'), kind: 'ghost', onclick: (_b, m) => m.close() },
    { label: t('Delete history'), kind: 'danger', onclick: async (btn, m) => {
      if (word.value.trim() !== 'RESET') { toast(t('Type RESET to confirm.'), 'error'); return; }
      const res = await act(btn, () => api('POST', '/admin/history/reset', { confirm: 'RESET', clear_activity_log: log.value === '1' }));
      if (!res) return;
      m.close();
      toast(t('History cleared. A backup was saved first.'), 'success');
      onDone();
    } },
  ]);
}

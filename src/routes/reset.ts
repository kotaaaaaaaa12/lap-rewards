import type { Router } from '../router.ts';
import { requireRole } from '../router.ts';
import { bad, json } from '../http.ts';
import { assertNotLimited, recordAttempt } from '../auth.ts';
import { auditStmt } from '../audit.ts';
import { runBackup } from '../backup.ts';

// Administrator tool to wipe the point history, e.g. test data before the system goes live.
//
// The ledger is append-only on purpose (triggers reject UPDATE and DELETE), so this is the one
// deliberate exception, and it is fenced in:
//  - administrators only, and the request must carry the confirmation word,
//  - a backup is written first; if that fails nothing is deleted,
//  - the whole change (drop the delete guard, delete, put the guard back, write an audit entry) is one
//    transaction, so the guard can never be left off,
//  - accounts, classes and rewards are kept; only history and balances are cleared.

const CONFIRM_WORD = 'RESET';

// Must stay identical to the trigger created by migration 0001 (test/reset.test.ts checks the behaviour).
const GUARD_NAME = 'trg_pt_no_delete';
const GUARD_SQL = `CREATE TRIGGER ${GUARD_NAME} BEFORE DELETE ON point_transactions
       BEGIN
         SELECT RAISE(ABORT, 'point_transactions is append-only');
       END`;

const SUMMARY_SQL = `
  SELECT (SELECT COUNT(*) FROM point_transactions) AS transactions,
         (SELECT COUNT(*) FROM redemptions) AS redemptions,
         (SELECT COUNT(*) FROM redemptions WHERE status = 'pending') AS pending_redemptions,
         (SELECT COUNT(*) FROM audit_logs) AS audit_logs,
         (SELECT COUNT(*) FROM admin_notifications) AS announcements,
         (SELECT COALESCE(SUM(balance), 0) FROM users) AS points_total`;

export function resetRoutes(r: Router) {
  const admin = requireRole('admin');

  // What a reset would delete (shown in the confirmation dialog).
  r.get('/api/admin/history/summary', admin, async (c) => {
    return json(await c.env.DB.prepare(SUMMARY_SQL).first());
  });

  r.post('/api/admin/history/reset', admin, async (c) => {
    const body = await c.body();
    if (body.confirm !== CONFIRM_WORD) throw bad('Type RESET to confirm.');
    const clearLog = body.clear_activity_log === true;
    // Not `reset:<id>`: admin.ts already counts password resets under that name.
    const key = `history-reset:${c.user!.id}`;
    await assertNotLimited(c.env, key, 5, 3600);
    await recordAttempt(c.env, key);

    const db = c.env.DB;
    const before = (await db.prepare(SUMMARY_SQL).first()) as Record<string, number>;
    // A safety copy first. If it cannot be written, the request fails and nothing is deleted.
    const backup = await runBackup(c.env);

    await db.batch([
      db.prepare(`DROP TRIGGER IF EXISTS ${GUARD_NAME}`),
      db.prepare('DELETE FROM push_outbox'), // do not announce events that no longer exist
      db.prepare('DELETE FROM redemptions'),
      db.prepare('DELETE FROM point_transactions'),
      db.prepare('UPDATE users SET balance = 0 WHERE balance <> 0'),
      ...(clearLog ? [db.prepare('DELETE FROM audit_logs'), db.prepare('DELETE FROM admin_notifications')] : []),
      db.prepare(GUARD_SQL),
      // Written last, so it survives a cleared activity log: the reset itself is always on record.
      auditStmt(db, c.user!.id, 'history.reset', null, null, {
        transactions: before.transactions,
        redemptions: before.redemptions,
        points_total: before.points_total,
        activity_log_cleared: clearLog,
        backup,
      }),
    ]);
    return json({
      ok: true,
      deleted: {
        transactions: before.transactions, redemptions: before.redemptions,
        audit_logs: clearLog ? before.audit_logs : 0, announcements: clearLog ? before.announcements : 0,
      },
      backup,
    });
  });
}

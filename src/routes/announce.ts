import type { Router } from '../router.ts';
import { requireRole } from '../router.ts';
import { bad, conflict, isUniqueError, json, qInt, reqIdList, reqInt, reqKey, reqStr } from '../http.ts';
import { assertNotLimited, recordAttempt } from '../auth.ts';
import { IN_REQUEST_MAX, defer, drainOutbox } from '../push.ts';

// Announcements: free-text push notifications written by an administrator.
//
// Who receives one: active students only (a suspended, deactivated or removed account never does),
// who have at least one device registered and have not switched announcements off. The text is queued
// in the same outbox as every other notification, so delivery, retries and removal of dead devices work
// the same way. Large groups are delivered over a few minutes (see CRON_MAX in push.ts).

const ACTIVE_STUDENT = `u.role = 'student' AND u.is_active = 1`;

export interface AudienceFilter {
  /** WHERE fragment on alias `u` (users). Placeholders are numbered from `first`. */
  sql: string;
  binds: unknown[];
  /** What is kept in the history (no student names). */
  stored: Record<string, unknown>;
}

/** Turns the audience chosen in the UI into SQL. Anything unexpected is rejected. */
export function audienceFilter(a: unknown, first: number): AudienceFilter {
  const aud = (a && typeof a === 'object' ? a : {}) as Record<string, unknown>;
  switch (aud.type) {
    case 'all':
      return { sql: ACTIVE_STUDENT, binds: [], stored: { type: 'all' } };
    case 'unassigned':
      return { sql: `${ACTIVE_STUDENT} AND u.class_id IS NULL`, binds: [], stored: { type: 'unassigned' } };
    case 'class': {
      const id = reqInt(aud.class_id, 'class_id', 1, Number.MAX_SAFE_INTEGER);
      return { sql: `${ACTIVE_STUDENT} AND u.class_id = ?${first}`, binds: [id], stored: { type: 'class', class_id: id } };
    }
    case 'students': {
      const ids = reqIdList(aud.student_ids, 'student_ids', 200);
      const marks = ids.map((_, i) => `?${first + i}`).join(',');
      return { sql: `${ACTIVE_STUDENT} AND u.id IN (${marks})`, binds: ids, stored: { type: 'students', count: ids.length } };
    }
    default:
      throw bad('Choose who should receive the notification.');
  }
}

// How many people and devices a send would reach. Students who switched announcements off do not count.
async function reach(db: D1Database, f: AudienceFilter) {
  const row = await db
    .prepare(
      `SELECT COUNT(DISTINCT u.id) AS students,
              COUNT(DISTINCT CASE WHEN s.id IS NOT NULL AND COALESCE(p.announcements, 1) = 1 THEN u.id END) AS reachable_students,
              COUNT(CASE WHEN COALESCE(p.announcements, 1) = 1 THEN s.id END) AS devices
       FROM users u
       LEFT JOIN push_subscriptions s ON s.user_id = u.id
       LEFT JOIN notification_prefs p ON p.user_id = u.id
       WHERE ${f.sql}`,
    )
    .bind(...f.binds)
    .first<{ students: number; reachable_students: number; devices: number }>();
  return row ?? { students: 0, reachable_students: 0, devices: 0 };
}

export function announceRoutes(r: Router) {
  const admin = requireRole('admin');

  // Shown while composing: "reaches 12 of 30 students (14 devices)".
  r.post('/api/admin/announcements/preview', admin, async (c) => {
    const f = audienceFilter((await c.body()).audience, 1);
    return json(await reach(c.env.DB, f));
  });

  r.post('/api/admin/announcements', admin, async (c) => {
    const body = await c.body();
    const title = reqStr(body.title, 'Title', 1, 80);
    const text = reqStr(body.body, 'Message', 1, 300);
    const key = reqKey(body.key);
    const uid = c.user!.id;
    const db = c.env.DB;

    // A repeated submission (double tap, retry) returns the first result instead of sending twice.
    const dup = await db.prepare('SELECT id FROM admin_notifications WHERE idempotency_key = ?1').bind(key).first<{ id: number }>();
    if (dup) return json({ ok: true, duplicate: true, id: dup.id });

    const limitKey = `announce:${uid}`;
    await assertNotLimited(c.env, limitKey, 20, 3600);
    await recordAttempt(c.env, limitKey);

    const counted = audienceFilter(body.audience, 1);
    const found = await reach(db, counted);
    if (!found.devices) {
      throw conflict('nobody_reachable', 'No student with notifications turned on matches this selection.');
    }

    // Same audience again, numbered after the two values the outbox insert needs first.
    const f = audienceFilter(body.audience, 3);
    const stored = { ...f.stored } as Record<string, unknown>;
    if (stored.type === 'class') {
      const cls = await db.prepare('SELECT name FROM classes WHERE id = ?1').bind(stored.class_id).first<{ name: string }>();
      stored.class_name = cls?.name ?? null;
    }
    const now = Math.floor(Date.now() / 1000);

    let id: number;
    try {
      const res = await db.batch([
        db
          .prepare(
            `INSERT INTO admin_notifications (sender_id, title, body, audience, students, devices, idempotency_key)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
          )
          .bind(uid, title, text, JSON.stringify(stored), found.reachable_students, found.devices, key),
        db
          .prepare(
            `INSERT INTO push_outbox (subscription_id, kind, data, next_attempt_at, created_at)
             SELECT s.id, 'admin.message', ?1, ?2, ?2
             FROM users u
             JOIN push_subscriptions s ON s.user_id = u.id
             LEFT JOIN notification_prefs p ON p.user_id = u.id
             WHERE ${f.sql} AND COALESCE(p.announcements, 1) = 1`,
          )
          .bind(JSON.stringify({ title, body: text }), now, ...f.binds),
        db
          .prepare(
            `INSERT INTO audit_logs (actor_id, action, target_type, target_id, detail)
             SELECT ?1, 'announcement.send', 'announcement', n.id, ?2 FROM admin_notifications n WHERE n.idempotency_key = ?3`,
          )
          .bind(uid, JSON.stringify({ title, audience: stored, devices: found.devices }), key),
      ]);
      id = Number(res[0].meta?.last_row_id);
    } catch (e) {
      if (isUniqueError(e)) return json({ ok: true, duplicate: true });
      throw e;
    }
    await defer(c, drainOutbox(c.env, IN_REQUEST_MAX));
    return json({ ok: true, id, students: found.reachable_students, devices: found.devices }, 201);
  });

  // What was sent before, newest first.
  r.get('/api/admin/announcements', admin, async (c) => {
    const limit = qInt(c.url, 'limit', 30, 1, 100);
    const before = qInt(c.url, 'before', Number.MAX_SAFE_INTEGER, 1, Number.MAX_SAFE_INTEGER);
    const { results } = await c.env.DB
      .prepare(
        `SELECT n.id, n.created_at, n.title, n.body, n.audience, n.students, n.devices, u.nickname AS sender_nickname
         FROM admin_notifications n LEFT JOIN users u ON u.id = n.sender_id
         WHERE n.id < ?1 ORDER BY n.id DESC LIMIT ?2`,
      )
      .bind(before, limit)
      .all<{ audience: string }>();
    return json({ announcements: results.map((x) => ({ ...x, audience: JSON.parse(x.audience) })) });
  });
}

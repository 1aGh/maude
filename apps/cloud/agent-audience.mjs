// Is there a canvas-only audience in this project? — DDR-253 amendment (2026-12-02), owner answer "Off
// with link guests": the cloud AI does not start in a project that has any canvas-only guest, and does not
// keep running when one appears. With nobody who reads less than the project, the cross-canvas copy hold has
// no victim to protect; the hold itself stays (defence in depth).
//
// TWO places know, and both say no:
//   - the CELL knows who is signed in right now (the unexpired canvas-only sessions in its token store —
//     `apps/hub/src/agent-control.mjs`, the same list the copy hold reads);
//   - the CONTROL PLANE (this file) knows who COULD sign in: a canvas grant held by somebody who is not on
//     the project, a share link that is still on and names a canvas, and a canvas invitation still open.
//     A guest who has not opened the link yet is exactly the person the cell cannot see.
//
// Not known here, by design: a design-library grant (`mdsg_…`, MAUDE_DS_LIBRARY_GRANTS=1) lets a non-member read
// one design system. Those live only in the cell's own `ds-grants.db` — the control plane never sees them — so the
// CELL gate counts them (`agent-control.mjs` `dsGrantAudience`, S2 run 5 D5-4).
//
// Fail closed: a database that cannot answer — a missing table included — counts as an audience.

const PROJECT_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

async function any(db, sql, binds) {
  const row = await db
    .prepare(sql)
    .bind(...binds)
    .first();
  return Boolean(row);
}

/**
 * `true` when the project has a canvas-only audience, or when that cannot be told.
 *
 * - a canvas grant whose holder is neither the owner nor a member (a member's grant only raises a role they
 *   already hold: they read the whole project);
 * - an `anyone` share link scoped to a canvas that is not off and not past its expiry (`team` links grant
 *   nothing; a project-wide link gives a project role, not a canvas);
 * - a canvas invitation that is neither used, revoked nor expired (redeeming it makes the grant above).
 */
export async function hasCanvasAudience(env, projectId, { now = Date.now() } = {}) {
  if (typeof projectId !== 'string' || !PROJECT_RE.test(projectId)) return true;
  try {
    const db = env.DB;
    if (
      await any(
        db,
        `SELECT 1 FROM canvas_grants g
          WHERE g.project_id = ?
            AND g.account_id NOT IN (SELECT account_id FROM project_members WHERE project_id = g.project_id)
            AND g.account_id NOT IN (SELECT account_id FROM projects WHERE id = g.project_id)
          LIMIT 1`,
        [projectId]
      )
    )
      return true;
    if (
      await any(
        db,
        `SELECT 1 FROM share_links
          WHERE project_id = ? AND canvas_path IS NOT NULL AND who = 'anyone'
            AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
          LIMIT 1`,
        [projectId, now]
      )
    )
      return true;
    return await any(
      db,
      `SELECT 1 FROM project_invites
        WHERE project_id = ? AND canvas_path IS NOT NULL
          AND redeemed_at IS NULL AND revoked_at IS NULL AND expires_at >= ?
        LIMIT 1`,
      [projectId, now]
    );
  } catch {
    return true;
  }
}

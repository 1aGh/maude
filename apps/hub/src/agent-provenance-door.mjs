// The two doors an agent SESSION uses for provenance — cloud-cell agent, Task 2.8.
//
//   GET  /api/provenance    what the cell knows about who last wrote what, and through which channel
//                           (write-provenance.mjs), plus who the session works for. Agent bearer only:
//                           the answer names members, which no other reader of this door needs.
//   POST /api/agent/reads   the sidecar reports what the agent opened since its last report: `{ rels, wide }`.
//                           Agent bearer only; the session and person come from the token, never the body.
//
// Both ride the agent route allow-list (agent-token.mjs AGENT_ROUTES) and the route table
// (routes-v2/legacy.mjs); any other credential gets the same bare 404 as an unknown path.
//
// THE REPORT IS EVIDENCE, NOT A BOUNDARY. A sidecar that never reports leaves the session "unreported",
// which the cross-canvas hold reads as having read everything (write-provenance.mjs crossCopyExposure).
// The agent's shell can reach this door with its own token, so the body is untrusted: it is never
// allowed to name the turn (the cell numbers its reports), and a report can only add reads to the
// session's record, never remove or hide one. Nor can a report CLOSE a turn: a turn is open from the
// person's prompt until the cell's own relay says the sidecar reported it (`/_agent-control` op `turn`,
// write-provenance.mjs `noteTurn`), and while it is open the hold reads the session as wide — so the
// agent's shell posting an empty report first does not make the session look like it read nothing (R-B2).

import { isChannel, MAX_READS_PER_REPORT } from './write-provenance.mjs';

export const PROVENANCE_PATH = '/api/provenance';
export const AGENT_READS_PATH = '/api/agent/reads';
const MAX_BODY = 512 * 1024;

/** @returns {boolean} true when the request was answered */
export function handleAgentProvenanceRoutes({
  path,
  method,
  bearer,
  verify,
  body,
  provenance,
  respondJson,
  audit = () => {},
}) {
  if (path !== PROVENANCE_PATH && path !== AGENT_READS_PATH) return false;
  const match = bearer && verify ? verify(bearer) : null;
  // One answer for "no such door", "no credential" and "not an agent": nothing to tell them apart by.
  if (!provenance || !match || !match.agent) {
    respondJson(404, { error: 'not found' });
    return true;
  }
  const { sid, sub } = match.agent;

  if (path === PROVENANCE_PATH) {
    if (method !== 'GET' && method !== 'HEAD') {
      respondJson(405, { error: 'method not allowed' });
      return true;
    }
    const writes = provenance.recentWrites(5_000);
    respondJson(200, {
      protocol: 1,
      you: { subject: sub, sid },
      writes: Object.fromEntries(Object.entries(writes).filter(([, w]) => isChannel(w.channel))),
    });
    return true;
  }

  if (method !== 'POST') {
    respondJson(405, { error: 'method not allowed' });
    return true;
  }
  const rels = Array.isArray(body?.rels) ? body.rels : [];
  if (rels.length > MAX_READS_PER_REPORT * 2 || JSON.stringify(rels).length > MAX_BODY) {
    respondJson(413, { ok: false, reason: 'too-large' });
    return true;
  }
  // `body.turn` is never read: the cell numbers its own reports (write-provenance.mjs noteReads).
  const r = provenance.noteReads({ sid, subject: sub, rels, wide: body?.wide === true });
  if (!r.ok) {
    respondJson(400, { ok: false, reason: r.reason });
    return true;
  }
  audit({
    kind: 'agent-reads',
    sid,
    subject: sub,
    detail: `report ${r.turn} · ${r.kept} file(s)${r.wide ? ' · wide' : ''}`,
  });
  respondJson(200, { ok: true, kept: r.kept });
  return true;
}

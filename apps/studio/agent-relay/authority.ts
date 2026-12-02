// agent-relay/authority.ts — the relay's door into the HUB, over the loopback hop the hub minted for this
// process (apps/hub/src/agent-control.mjs). The relay (a frame proxy plus auth, in the cell's studio child)
// holds no hub secret: minting an agent token, re-reading a person's role, revoking a session, asking for a
// confirmation nonce and writing the audit log are the hub's own state, so it asks.
//
// Everything fails CLOSED: a hub that does not answer is "no role", "no token", "no nonce". The relay then
// refuses or ends the session; it never guesses a yes.

export type AuthorityRefusal = { ok: false; reason: string };

/** What a held thing is, as the cell's control wants it named (apps/hub agent-control.mjs `describeHold`). */
export interface HoldRef {
  rel: string;
  kind?: 'delete' | 'instruction' | 'cross-canvas';
  sha256?: string;
  destinations?: string[];
  sources?: string[];
}

/** The fields of a `HoldRef` the control hop carries, and nothing else. */
const holdFields = (h: HoldRef): Record<string, unknown> => ({
  rel: h.rel,
  ...(h.kind ? { kind: h.kind } : {}),
  ...(h.sha256 ? { sha256: h.sha256 } : {}),
  ...(h.destinations ? { destinations: h.destinations } : {}),
  ...(h.sources ? { sources: h.sources } : {}),
});

export interface AgentAuthority {
  /**
   * The person's CURRENT role and whether it may run an agent (Can edit and up). `null` = unknown, treated
   * as no. `blocked` is the one other reason the answer is no: `link-guests` (the project has a
   * canvas-only audience — DDR-253 amendment, 2026-12-02), so the person is told that, not "your role".
   */
  role(
    subject: string
  ): Promise<{ role: string | null; canSummon: boolean; blocked?: 'link-guests' } | null>;
  mint(args: {
    sid: string;
    subject: string;
  }): Promise<{ ok: true; token: string } | AuthorityRefusal>;
  revoke(sid: string, reason: string): Promise<void>;
  /**
   * The cell's own words for a held thing: deleting `rel` (the default), loading an instruction file
   * (`kind: 'instruction'`, with its `sha256`), or a cross-canvas write (`kind: 'cross-canvas'`, with
   * the canvases it names). Task 2.8.
   */
  describe(
    args: HoldRef & { sid: string; subject: string }
  ): Promise<{ ok: true; description: string } | AuthorityRefusal>;
  /** A one-time nonce, only for the SAME words `describe` gave (the browser echoes what it showed). */
  confirm(
    args: HoldRef & { sid: string; subject: string; description: string }
  ): Promise<{ ok: true; nonce: string; description: string } | AuthorityRefusal>;
  audit(event: { kind: string; sid: string; subject: string; detail?: string }): Promise<void>;
  /**
   * The relay's word on a turn (S2 run-2 R-B2): `open` when the person's prompt reaches it, `reported`
   * when the sidecar says its read report landed. The cell holds every cross-canvas write of the session
   * while a turn is open; nothing an agent says can close one. Absent/failed = the relay refuses the prompt.
   */
  turn(args: {
    sid: string;
    subject: string;
    phase: 'open' | 'reported';
  }): Promise<{ ok: true } | AuthorityRefusal>;
}

export const AGENT_CONTROL_PATH = '/_agent-control';

const REASON_RE = /^[a-z0-9-]{1,40}$/;

/**
 * The real authority: `POST <url>/_agent-control` with the per-boot bearer. `fetchImpl` is a test seam.
 */
export function createControlAuthority(opts: {
  url: string;
  token: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): AgentAuthority {
  const base = opts.url.replace(/\/+$/, '');
  const doFetch = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 5_000;

  async function call(body: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    try {
      const res = await doFetch(`${base}${AGENT_CONTROL_PATH}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${opts.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'manual',
      });
      const json = (await res.json()) as unknown;
      return json && typeof json === 'object' ? (json as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }
  const refusal = (r: Record<string, unknown> | null): AuthorityRefusal => ({
    ok: false,
    reason:
      typeof r?.reason === 'string' && REASON_RE.test(r.reason)
        ? (r.reason as string)
        : 'unavailable',
  });

  return {
    async role(subject) {
      const r = await call({ op: 'role', subject });
      if (r?.ok !== true) return null;
      return {
        role: typeof r.role === 'string' ? r.role : null,
        canSummon: r.canSummon === true,
        ...(r.blocked === 'link-guests' ? { blocked: 'link-guests' as const } : {}),
      };
    },
    async mint({ sid, subject }) {
      const r = await call({ op: 'mint', sid, subject });
      return r?.ok === true && typeof r.token === 'string'
        ? { ok: true, token: r.token }
        : refusal(r);
    },
    async revoke(sid, reason) {
      await call({ op: 'revoke', sid, reason });
    },
    async describe({ sid, subject, ...hold }) {
      const r = await call({ op: 'describe', sid, subject, ...holdFields(hold) });
      return r?.ok === true && typeof r.description === 'string'
        ? { ok: true, description: r.description }
        : refusal(r);
    },
    async confirm({ sid, subject, description, ...hold }) {
      const r = await call({ op: 'confirm', sid, subject, description, ...holdFields(hold) });
      return r?.ok === true && typeof r.nonce === 'string' && typeof r.description === 'string'
        ? { ok: true, nonce: r.nonce, description: r.description }
        : refusal(r);
    },
    async turn({ sid, subject, phase }) {
      const r = await call({ op: 'turn', sid, subject, phase });
      return r?.ok === true ? { ok: true } : refusal(r);
    },
    async audit({ kind, sid, subject, detail }) {
      await call({ op: 'audit', kind, sid, subject, detail: detail ?? '' });
    },
  };
}

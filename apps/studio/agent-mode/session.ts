// agent-mode/session.ts — one person-session's agent: the scratch checkout, the ACP bridge and the
// frames the relay speaks. One container serves one person-session (S1 D-B3), so there is ONE chat,
// named by the session id, and one bridge. Everything that decides what the agent may do is the
// bridge's existing machinery — its launch policy, `acp/policy/enforce.ts` for a non-Claude agent,
// Claude's own `_meta` policy for Claude, the write-scope and permission gates — not rewritten here.
//
// The wire is the `/_ws/acp` frame set (acp/index.ts header), so the browser panel's runtime can sit
// on the other end of the cell relay unchanged, plus four transport frames:
//
//   sidecar → relay   hello      { t, protocol, session, provider, agent, checkout }   on connect
//                     checkout   { t, state: 'filling'|'ready'|'failed', report? }     on change
//                     writeback  { t, outcomes[], held[], deferred? }                  after a turn
//                     hold       { t, held[] }                              what the checkout did not load (Task 2.8)
//   relay → sidecar   sync       { t }                          write back now (a session ending)
//                     apply-delete { t, rel, nonce }            a deletion the person's browser confirmed
//                     apply-hold   { t, kind, rel, nonce }      a held instruction file / cross-canvas write confirmed
//
// Window verbs answer "desktop only" (agent-mode/provider.ts); the bridge's studio brief says so too.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentDescriptor } from '../acp/agents/descriptor.ts';
import { buildStudioBrief } from '../acp/bootstrap-brief.ts';
import { AcpBridge, type AcpBridgeOptions } from '../acp/bridge.ts';
import type { AiMay } from '../acp/may-scope.ts';
import { createBridgeGate } from '../acp/policy/bridge-gate.ts';
import type { CellClient } from './cell-client.ts';
import {
  applyConfirmedDelete,
  applyConfirmedHold,
  applyWriteback,
  type CheckoutState,
  type HydrateReport,
  hydrateCheckout,
  laneFiles,
  planWriteback,
} from './checkout.ts';
import type { AgentEnvConfig } from './env.ts';
import type { SessionLayout } from './provider.ts';
import { createReadTracker } from './reads.ts';
import { type EngineRecord, readProcTable, reapOrphans, recordEngine } from './reaper.ts';

export const PROTOCOL = 1;
/** The panel's "web off" switch is not the person's here: a cloud session has no web (S1: web off). */
const MAY_CLOUD: AiMay = Object.freeze({ assets: true, web: false });

export type Frame = { t: string; [k: string]: unknown };

/** What the brief tells the agent about THIS surface — appended to the studio brief. */
export const CLOUD_BRIEF_ADDENDUM = [
  "This is a cloud session: you work on a scratch copy of the project, and your changes go back to the project when your turn ends, as one edit the project's people can undo.",
  'There is no studio window, browser or dev server here, so `maude design open`, `screenshot`, `smoke`, `history`, `trash`, `comments` and the other window verbs answer "desktop only". Make a new canvas by writing its file; do not call `POST /_api/canvas`.',
  "Never delete a canvas or a file unless the person asked: a deletion waits for their confirmation. You can change canvases and add images, audio and video; code modules and project settings are the owner's.",
].join(' ');

export interface AgentSessionDeps {
  config: AgentEnvConfig;
  layout: SessionLayout;
  client: CellClient;
  descriptor: AgentDescriptor;
  /** The real binary of a non-Claude agent (`resolveAgentBin`); Claude resolves its own. */
  agentBin?: string;
  /** Claude's session plugins (the bundled `design` plugin); `[]` when none. */
  plugins?: AcpBridgeOptions['plugins'];
  /** Test seam: a bridge over a mock adapter. */
  makeBridge?: (opts: AcpBridgeOptions) => AcpBridge;
  /** What runs at a turn's end and on cancel: kills what the turn left running (reaper.ts). Test seam. */
  reap?: () => Promise<unknown>;
  /** Test seams of the default sweep: the sweep itself, and the recording of the engine (reaper.ts). */
  reapOrphans?: typeof reapOrphans;
  recordEngine?: (adapter: number | null, native: boolean) => EngineRecord | null;
  /** Told what each recording took (null: nothing): the sidecar logs its size, and the image gate reads it (S2 run 6 D6-1). */
  onEngineRecorded?: (record: EngineRecord | null) => void;
  /**
   * Puts the vendor CLI's user-level config folder back to what Maude wrote (provider.ts
   * `resetClaudeUserConfig`; Claude only). Runs before every adapter spawn, before every turn and at every
   * turn's end, so a settings file the agent rewrote cannot outlive a turn or a CLI restart (S2 run 2 R-S2).
   * `'spawn'` is the full repair (nothing of the CLI is running); `'turn'` leaves the CLI's own live state file.
   * A `true` answer means the running adapter cannot be trusted (Codex's helper folder was not what Codex made,
   * S2 run 6 R6-S3): it is replaced by a new one before the next prompt.
   */
  repairConfig?: (when: 'spawn' | 'turn') => boolean | undefined;
  now?: () => number;
  /**
   * How long the sidecar waits, after its read report landed, for the relay's `reads-ack` before it writes
   * back (S2 run-2 R-B2). Default 5 s. A relay that never answers only delays the writeback: the cell's turn
   * stays open until the relay says it was reported, so what follows is held, not let through.
   */
  reportAckMs?: number;
}

type CheckoutStatus =
  | { state: 'filling' }
  | { state: 'ready'; report: HydrateReport }
  | { state: 'failed'; error: string };

export function createAgentSession(deps: AgentSessionDeps) {
  const { config, layout, client, descriptor } = deps;
  const now = deps.now ?? Date.now;
  const reportAckMs = deps.reportAckMs ?? 5_000;
  const native = descriptor.launch.kind === 'native-acp';
  // S2 run 5 D5-1 / R5-S2: which processes ARE the engine, recorded when the adapter's handshake is done and no tool
  // call can exist (the bridge's `onEngineReady`); the sweep spares those and kills every other process below the
  // CLI, even one that has `exec`ed into an image program. Null until recorded, then the sweep kills nothing below
  // the CLI (it cannot tell the engine from a task, so it does not guess).
  let engine: EngineRecord | null = null;
  const record =
    deps.recordEngine ??
    ((adapter: number | null, isNative: boolean) =>
      recordEngine(readProcTable(), {
        uid: process.getuid?.() ?? -1,
        adapter,
        native: isNative,
      }));
  const sweep = deps.reapOrphans ?? reapOrphans;
  const reap =
    deps.reap ??
    (() =>
      sweep({
        adapterPid: bridge?.adapterPid ?? null,
        // a native-ACP agent (Gemini) is its own CLI: its tool calls are children of the pid we spawned
        native,
        engine,
        // The CLI the record named is gone (R6-N1): the sweep ended everything below the adapter, and a new adapter
        // takes the next prompt, which records its own engine.
        onEngineGone: () => {
          restartPending = true;
        },
      }));
  /** A repair said the running adapter must be replaced: done before the next prompt, never under a turn. */
  let restartPending = false;
  const repair = (when: 'spawn' | 'turn' = 'turn') => {
    try {
      if (deps.repairConfig?.(when) === true && when === 'turn') restartPending = true;
    } catch {
      /* the managed layer is the lock; a repair that failed does not stop a turn */
    }
  };
  const chatId = config.session;
  const claude = descriptor.policy === 'claude-meta';

  let sink: ((frame: Frame) => void) | null = null;
  let detachedSince = now();
  let bridge: AcpBridge | null = null;
  let turnActive = false;
  /** The model's reply has started (its first update): from here a tool call can exist, so no engine is recorded. */
  let turnUpdating = false;
  /** A `sync` writeback is running: a prompt meanwhile is refused as busy (S2 run-2 R-B2). */
  let syncing = false;
  /** The `reads-reported` frame this sidecar is waiting for the relay to acknowledge, if any. */
  let ackWaiter: { n: number; done: () => void } | null = null;
  let state: CheckoutState | null = null;
  let status: CheckoutStatus = { state: 'filling' };
  // Task 2.8 — what the agent opened, reported to the cell at the end of each turn.
  const reads = createReadTracker({ work: layout.work, design: join(layout.work, '.design') });
  const transcriptPath = join(layout.chat, 'transcript.jsonl');

  /** What the checkout did not load or the cell held, as the `held` rows the browser's confirm card reads. */
  function heldRows() {
    const rows: Record<string, unknown>[] = [];
    if (state?.heldInstructions.size)
      for (const [rel, h] of state.heldInstructions)
        rows.push({
          rel,
          kind: 'instruction',
          sha256: h.sha256,
          reason: 'another person wrote this instruction file; it is loaded only if you confirm it',
        });
    if (state?.heldProposals.size)
      for (const [rel, h] of state.heldProposals)
        rows.push({
          rel,
          kind: 'cross-canvas',
          action: h.action,
          destinations: h.destinations,
          sources: h.sources,
          reason: 'the AI read other canvases that some people who can see this one cannot',
        });
    return rows;
  }
  /** A `hold` frame is the standing list: sent when the checkout fills and again whenever a person attaches. */
  const emitHold = () => {
    const held = heldRows();
    if (held.length) emit({ t: 'hold', held });
  };

  const emit = (frame: Frame) => {
    try {
      sink?.(frame);
    } catch {
      /* a closed socket: the bridge's own detached timeout denies what nobody can answer */
    }
  };

  const checkout = hydrateCheckout(client, layout.work, now).then(
    (r) => {
      state = r.state;
      status = { state: 'ready', report: r.report };
      emit({ t: 'checkout', ...status });
      // Instruction files another person wrote are not loaded: name them so the person can confirm one.
      emitHold();
    },
    (err: unknown) => {
      status = { state: 'failed', error: err instanceof Error ? err.message : String(err) };
      emit({ t: 'checkout', ...status });
    }
  );

  function ensureBridge(): AcpBridge {
    if (bridge) return bridge;
    const make = deps.makeBridge ?? ((o: AcpBridgeOptions) => new AcpBridge(o));
    const b = make({
      repoRoot: layout.work,
      designRoot: join(layout.work, '.design'),
      chatId,
      ...(claude
        ? {}
        : {
            agent: descriptor,
            agentBin: deps.agentBin,
            permissionGate: createBridgeGate(descriptor),
            onPolicyViolation: (reason: string) => {
              emit({
                t: 'error',
                code: 'agent-policy-violated',
                chat: chatId,
                reason,
                message:
                  'The agent did something its policy does not allow, so the session was stopped.',
              });
              void b.stop();
            },
            onNote: (note: { kind: string; message: string }) =>
              emit({ t: 'agent-note', chat: chatId, ...note }),
          }),
      // S2 run 6 R6-S2: the agent's uid can rewrite `session.json` and the CLI's own transcript, so an adapter
      // that restarts starts a NEW session; the person's visible history is the relay's, not the CLI's.
      neverResume: true,
      studioBrief: `${buildStudioBrief({
        designRel: '.design',
        projectLabel: 'this project',
        commandsAvailable: false,
        ...(claude ? {} : { agentCli: true }),
      })}\n\n${CLOUD_BRIEF_ADDENDUM}${status.state === 'ready' ? `\n\n${status.report.provenanceBrief}` : ''}`,
      plugins: claude ? deps.plugins : undefined,
      // Before EVERY adapter spawn: end what the last adapter left (its children are orphans now), THEN put the
      // config back, so nothing that outlived it can write between the two (S2 run 5 R5-S3).
      beforeSpawn: async () => {
        await sweepQuietly();
        repair('spawn');
      },
      onEngineReady: () => {
        // Never while the model's turn is under way: a tool call can exist by then, and a record taken then could hold
        // a process the agent started (S2 run 6 D6-6). The handshake is before the first update of a turn.
        if (turnUpdating) return;
        try {
          engine = record(b.adapterPid, native);
        } catch {
          engine = null; // nothing recorded: the sweep then kills nothing below the CLI
        }
        try {
          deps.onEngineRecorded?.(engine);
        } catch {
          /* a log line */
        }
      },
      // No folder grants in a cloud session: the agent reads the checkout and the bundled plugin only.
      readOnlyRoots: () => [],
      readRoots: () => [],
      ownPorts: () => [],
      detachedFor: () => (sink ? 0 : now() - detachedSince),
      onUpdate: (update, seq) => {
        turnUpdating = true;
        reads.feed(update);
        emit({ t: 'update', update, seq });
      },
      onPermissionRequest: (id, req, scope) =>
        emit({
          t: 'permission-request',
          id,
          chat: chatId,
          toolCall: req.toolCall,
          options: req.options,
          agent: b.agentAttribution ?? undefined,
          scope,
        }),
      onElicitationRequest: (id, req) =>
        emit({
          t: 'elicitation-request',
          id,
          chat: chatId,
          message: req.message,
          mode: req.mode,
          requestedSchema: req.mode === 'form' ? req.requestedSchema : undefined,
          toolCallId: 'toolCallId' in req ? req.toolCallId : undefined,
        }),
      onElicitationSettled: (id) => emit({ t: 'elicitation-resolved', id }),
      onCommands: (commands) => emit({ t: 'commands', commands }),
      onCaps: (modes, configOptions) =>
        emit({ t: 'caps', modes, configOptions, agent: b.agentInfo }),
      onSessionInfo: (info) => emit({ t: 'session-info', ...info }),
      onBackground: (tasks) => emit({ t: 'background', tasks }),
      onUsage: (usage) => emit({ t: 'usage', usage }),
    });
    // The transcript lives beside the checkout, never in it: it is never written back (A-N3). No session store:
    // nothing is resumed from disk (`neverResume`).
    b.setTranscriptPath(transcriptPath);
    b.setMay(MAY_CLOUD);
    bridge = b;
    return b;
  }

  /**
   * Tell the cell what the agent opened this turn, BEFORE the writeback: the cell decides its cross-canvas
   * copy hold from these (apps/hub write-provenance.mjs). A session that never got a report in is read
   * as "read everything"; one whose report fails is retried with the next (`requeue`) — until then the
   * cell judges by the reads it has, which is the limit the hub's header names.
   */
  async function reportReads(st: CheckoutState) {
    const r = reads.take();
    const laneOwner = new Map<string, string>();
    for (const d of st.docs.values())
      for (const rel of Object.values(laneFiles(d.path))) laneOwner.set(rel, d.path);
    const rels = [...new Set(r.rels.map((rel) => laneOwner.get(rel) ?? rel))];
    // A report the cell did not take is not lost: the next one carries it (the cell's record only grows).
    // And a turn the cell did not get the report for is NOT announced as reported: it stays open there.
    if (!(await client.reportReads({ rels, wide: r.wide }))) return void reads.requeue(r);
    await announceReported(r.turn);
  }

  /**
   * S2 run-2 R-B2 — tell the cell's relay (not the cell: the agent's shell holds this sidecar's own bearer
   * and could say the same) that this turn's report landed, and wait for its acknowledgement, so that the
   * writeback that follows is judged against the real record. Until the relay says so the cell holds every
   * cross-canvas write of the session. Nobody attached, or no answer in `reportAckMs`: go on — the write
   * is then held at the cell, which is the safe side of a race.
   */
  async function announceReported(n: number) {
    if (!sink) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, reportAckMs);
      function done() {
        clearTimeout(timer);
        if (ackWaiter?.done === done) ackWaiter = null;
        resolve();
      }
      ackWaiter = { n, done };
      emit({ t: 'reads-reported', n });
    });
  }

  /** Send what the agent changed back through the cell's doors. */
  async function writeBack(label?: string) {
    if (!state) return;
    await reportReads(state);
    const plan = planWriteback(state);
    const result = await applyWriteback(client, state, plan, { session: chatId, label });
    if (!result.clean) emit({ t: 'writeback', outcomes: result.outcomes, held: result.held });
  }

  async function runTurn(frame: Frame) {
    if (turnActive || syncing)
      return emit({
        t: 'error',
        code: 'busy',
        chat: chatId,
        message: 'The agent is still working on the last message.',
      });
    const text = typeof frame.text === 'string' ? frame.text : '';
    if (!text) return;
    turnActive = true;
    turnUpdating = false;
    try {
      await checkout;
      if (status.state === 'failed')
        return emit({
          t: 'error',
          code: 'checkout-failed',
          chat: chatId,
          message: `The project could not be copied for the agent: ${status.error}`,
        });
      let b = ensureBridge();
      const str = (k: string) =>
        typeof frame[k] === 'string' && frame[k] ? (frame[k] as string) : null;
      const pick = () => b.setConfig(str('model'), str('effort'), str('mode'));
      pick();
      // The sidecar took this prompt: the Worker counts the person as active from this frame, not from the
      // prompt it saw pass (a prompt answered `busy` or `checkout-failed` spends nothing; S2 run 2 R-S3).
      emit({ t: 'turn-start' });
      await reapQuietly(); // sweep, then repair: a survivor cannot write back between the two (R5-S3)
      if (restartPending) {
        // The adapter's helper folder was swapped (R6-S3): a new adapter, whose spawn removes it and starts clean.
        restartPending = false;
        engine = null;
        const old = bridge;
        bridge = null;
        await old?.stop().catch(() => {});
        await sweepQuietly();
        b = ensureBridge();
        pick();
      }
      const { stopReason, refusal } = await b.prompt(text, chatId);
      emit({ t: 'connected', sessionId: b.sessionId });
      if (stopReason === 'end_turn') await writeBack();
      else emit({ t: 'writeback', deferred: true, stopReason, outcomes: [], held: [] });
      emit(
        refusal
          ? { t: 'turn-end', stopReason, reason: 'refused', notice: refusal }
          : { t: 'turn-end', stopReason }
      );
    } catch (err) {
      emit({
        t: 'error',
        chat: chatId,
        message: err instanceof Error ? err.message : String(err),
        agent: bridge?.agentAttribution ?? undefined,
      });
      emit({ t: 'turn-end', stopReason: 'error' });
    } finally {
      turnActive = false;
      turnUpdating = false;
      await reapQuietly();
    }
  }

  /**
   * End what the turn left running (S2 S-7): a `nohup` loop would otherwise keep calling the gate, and keep
   * the container awake, until the session's lifetime ran out. Never throws and never delays the turn's frames
   * (they are sent before this runs).
   */
  async function reapQuietly() {
    await sweepQuietly();
    repair();
  }

  /**
   * The sweep alone. Always BEFORE the repair that follows it (S2 run 5 R5-S3): a process the sweep ends cannot
   * rewrite the repaired files afterwards, whereas one that is still running when the repair finishes could
   * write skills, the shim or a start-up file back before the sweep got to it.
   */
  async function sweepQuietly() {
    try {
      await reap();
    } catch {
      /* a sweep that failed is a sweep that did not happen */
    }
  }

  /** Lines of the resume transcript after `from`, as `update` frames (a re-attached relay catches up). */
  function replayAfter(from: number): Frame[] {
    if (!existsSync(transcriptPath)) return [];
    const out: Frame[] = [];
    let seq = 0;
    for (const line of readFileSync(transcriptPath, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      seq += 1;
      if (seq <= from) continue;
      try {
        const entry = JSON.parse(line) as { role?: string; update?: unknown };
        if (entry.role === 'agent' && entry.update)
          out.push({ t: 'update', update: entry.update, seq });
      } catch {
        /* a torn last line */
      }
    }
    return out;
  }

  return {
    get agentStarted() {
      return bridge !== null;
    },
    get checkoutStatus() {
      return status;
    },
    /**
     * The files the checkout placed under the design root (absolute), or null until it is filled: what the repair
     * keeps when it sweeps instruction files the agent made (S2 run 6 R6-S1).
     */
    placedFiles(): ReadonlySet<string> | null {
      if (!state) return null;
      const design = join(layout.work, '.design');
      return new Set([...state.files.keys()].map((rel) => join(design, rel)));
    },
    /** Resolves when the checkout is filled (or failed). */
    checkoutDone: checkout,
    hello(): Frame {
      return {
        t: 'hello',
        protocol: PROTOCOL,
        session: chatId,
        provider: config.provider,
        agent: { id: descriptor.id, label: descriptor.label, vendor: descriptor.vendor },
        checkout: status,
      };
    },
    /**
     * The relay's socket. `null` = nobody attached (the bridge's detached timeout then denies cards).
     * A relay that attaches after the checkout settled was not there to hear it, so it is told now.
     */
    attach(send: ((frame: Frame) => void) | null) {
      sink = send;
      if (!send) detachedSince = now();
      else if (status.state !== 'filling') emit({ t: 'checkout', ...status });
    },
    async onFrame(frame: Frame) {
      switch (frame.t) {
        case 'attach': {
          const from = typeof frame.seq === 'number' && frame.seq >= 0 ? Math.floor(frame.seq) : 0;
          for (const f of replayAfter(from)) emit(f);
          emit({
            t: 'attached',
            chat: chatId,
            running: turnActive,
            agent: bridge?.agentInfo ?? {
              id: descriptor.id,
              label: descriptor.label,
              vendor: descriptor.vendor,
            },
          });
          if (bridge) emit({ t: 'background', tasks: bridge.backgroundTasks });
          emitHold();
          return;
        }
        case 'prompt':
          return void runTurn(frame);
        case 'warm':
          await checkout;
          if (status.state === 'ready')
            await ensureBridge()
              .warmUp(chatId)
              .catch(() => {});
          return;
        case 'cancel':
          return void Promise.resolve(bridge?.cancel()).finally(reapQuietly);
        case 'set-mode':
          if (typeof frame.modeId === 'string' && frame.modeId)
            await bridge
              ?.setMode(chatId, frame.modeId)
              .catch((e) => emit({ t: 'error', chat: chatId, message: String(e?.message ?? e) }));
          return;
        case 'set-config':
          if (typeof frame.configId === 'string' && typeof frame.value === 'string')
            await bridge
              ?.setConfigOption(chatId, frame.configId, frame.value)
              .catch((e) => emit({ t: 'error', chat: chatId, message: String(e?.message ?? e) }));
          return;
        case 'permission-response':
          if (typeof frame.id === 'string' && frame.id)
            bridge?.resolvePermission(
              frame.id,
              typeof frame.decision === 'string' && frame.decision ? frame.decision : 'cancelled'
            );
          return;
        case 'elicitation-response':
          if (typeof frame.id === 'string' && frame.id)
            bridge?.resolveElicitation(frame.id, {
              action: typeof frame.action === 'string' ? frame.action : 'decline',
              content:
                frame.content && typeof frame.content === 'object' ? frame.content : undefined,
            });
          return;
        case 'reads-ack':
          // The relay's answer to `reads-reported` (the browser has no way to send this frame).
          if (ackWaiter && frame.n === ackWaiter.n) ackWaiter.done();
          return;
        case 'sync':
          await checkout;
          if (!turnActive && !syncing) {
            // A writeback outside a turn is a turn of its own: a prompt that arrives meanwhile is `busy`,
            // so the relay's "reported" can never close a turn that is running (S2 run-2 R-B2).
            syncing = true;
            try {
              await writeBack("The AI's edit");
            } finally {
              syncing = false;
            }
          }
          return;
        case 'apply-hold':
          await checkout;
          if (
            state &&
            (frame.kind === 'instruction' || frame.kind === 'cross-canvas') &&
            typeof frame.rel === 'string' &&
            typeof frame.nonce === 'string'
          ) {
            const outcomes = await applyConfirmedHold(
              client,
              state,
              frame.kind,
              frame.rel,
              frame.nonce
            );
            emit({ t: 'writeback', outcomes, held: [] });
          }
          return;
        case 'apply-delete':
          await checkout;
          if (state && typeof frame.rel === 'string' && typeof frame.nonce === 'string') {
            const outcome = await applyConfirmedDelete(client, state, frame.rel, frame.nonce);
            emit({ t: 'writeback', outcomes: [outcome], held: [] });
          }
          return;
        default:
          emit({
            t: 'error',
            code: 'unknown-frame',
            message: `unknown frame ${String(frame.t).slice(0, 40)}`,
          });
      }
    },
    async stop() {
      await bridge?.stop().catch(() => {});
      await reapQuietly();
    },
  };
}

export type AgentSession = ReturnType<typeof createAgentSession>;

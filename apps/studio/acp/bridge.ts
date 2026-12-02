// Per-connection ACP bridge: spawns the user's Claude Code through the
// `claude-agent-acp` adapter and drives it as an ACP *client* (DDR-123).
//
//   browser ─/_ws/acp─► dev-server (this) ─stdio ndJSON─► claude-agent-acp ─► claude -p
//
// We never see or store an Anthropic credential — the spawned `claude` owns its
// own auth + billing. The single load-bearing guarantee is `scrubAgentEnv`
// (env.ts): the child inherits the environment MINUS `ANTHROPIC_API_KEY`, so
// auth precedence falls through to the user's Pro/Max subscription.

import { randomBytes } from 'node:crypto';
import { existsSync, rmSync, statSync } from 'node:fs';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';

import {
  type AvailableCommand,
  type Client,
  ClientSideConnection,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  ndJsonStream,
  PROTOCOL_VERSION,
  type PromptResponse,
  RequestError,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionModeState,
  type SessionNotification,
  type SessionUpdate,
} from '@agentclientprotocol/sdk';

import { autoAllowRules } from '../actions/verbs.ts';
import { HANDOFF_RUN_VERBS } from '../handoff/write-scopes.ts';
import { DEV_SERVER_ROOT } from '../paths.ts';
import { readUiPrefs } from '../ui-prefs.ts';
import { relayAdapterLine } from './adapter-stderr.ts';
import { CLAUDE } from './agents/catalog.ts';
import { type AgentDescriptor, isRefusedConfigValue, type PolicyCtx } from './agents/descriptor.ts';
import { applyE2eAgentModel } from './agents/e2e-model.ts';
import { agentSpawn } from './agents/spawn.ts';
import {
  type AudienceLeak,
  audienceLeak,
  designRelOf,
  privateLeak,
  readPathsOf,
  readsBeyond,
  shellPathWords,
  type TrackedRead,
  type WriteAudienceSource,
  withoutWriterRules,
  writerVerbCall,
} from './audience.ts';
import {
  type BackgroundTask,
  createLineSplitter,
  foldSnapshot,
  sameTasks,
} from './background-tasks.ts';
import { scrubAgentEnv } from './env.ts';
import {
  type AiMay,
  assetsRootsFor,
  bashReadsOutside,
  type CredentialPaths,
  chatScratchDir,
  claudeCodeTmpFor,
  credentialDenyRules,
  credentialPathsFor,
  credentialRefusal,
  ensureChatScratch,
  MAY_ALL,
  mayAllowedTools,
  mayDenyRules,
  mayEnv,
  mayKey,
  mayRefusal,
  readAllowRules,
  readBoundaryRoots,
  readVerdict,
} from './may-scope.ts';
import { type SdkPluginConfig, suppressionFor } from './plugin-bootstrap.ts';
import { FORBIDDEN_METHOD_ERROR, type GateResult, isRefusedMode } from './policy/enforce.ts';
import type { PermissionGate } from './policy/gate-types.ts';
import {
  type AgentInfo,
  agentInfoOf,
  resolveAdapterEntry,
  resolveAgentClaudeExecutable,
  resolveAgentRuntime,
  resolveClaudePath,
} from './probe.ts';
import { createRepoPrivacy, type RepoPrivacy } from './repo-private.ts';
import { countTranscriptLinesAt, stripInlineBlobs } from './transcript-io.ts';
import {
  isInsideRoot,
  isWriteToolName,
  looksLikeWriteToolCall,
  pinScopeRoot,
  resolveRealPath,
  resolveWriteTargets,
  type WriteScopeVerdict,
  writeTargetsInsideProject,
} from './write-scope.ts';

export interface AcpBridgeOptions {
  /** Absolute repo root the ACP session runs in (where `.design/` + the CLI operate). */
  repoRoot: string;
  /**
   * F3 (universal ACP, DDR-252) — which agent this bridge spawns. Absent → Claude, exactly as
   * before the descriptor existed (test/acp-agent-spawn.test.ts pins it byte for byte).
   */
  agent?: AgentDescriptor;
  /**
   * F3 — another agent's real binary, from discovery (acp/agents/discover.ts, F2): `CODEX_PATH`
   * for an adapter, argv[0] for a native-ACP agent. Claude ignores it and resolves its own
   * (`resolveClaudePath`, the trusted `MAUDE_CLAUDE_BIN` override).
   */
  agentBin?: string;
  /**
   * B3 — the permission gate of an agent that is not Claude (acp/policy/bridge-gate.ts over
   * enforce.ts, contract rules 1–13). Every `session/request_permission` of such an agent goes
   * through it and never reaches the Claude-shaped gates. A non-Claude agent with none is refused
   * everything (fail closed).
   */
  permissionGate?: PermissionGate;
  /**
   * B3 rule 12 — the tripwire saw a completed tool call that broke the agent's launch policy. The
   * bridge stops itself right after; the caller marks the agent unavailable and tells the panel.
   */
  onPolicyViolation?: (reason: string) => void;
  /** B3 — a one-line note for the panel (a "AI may" restart that could not keep the session). */
  onNote?: (note: { kind: string; message: string }) => void;
  /**
   * P8 c7 (decision maude/v2-p8-c7-ai-may-enforced) — the project's design root, whose `assets/` folder
   * "Use Assets and footage" covers (acp/may-scope.ts). Absent → `<repoRoot>/.design`.
   */
  designRoot?: string;
  /**
   * Static studio-environment brief appended to every new session's system
   * prompt (feature-acp-context-hardening; built by bootstrap-brief.ts).
   * Absent → no injection (tests / non-studio embedders).
   */
  studioBrief?: string;
  /**
   * The chat this bridge runs (V2-1.15 §5.4, S5.4): the adapter is spawned with
   * `MAUDE_CHAT_ID=<chatId>` (`chatSpawnEnv`), so `maude design hook` binds the
   * run to this chat. Absent / not a plain id → no binding (by session alone).
   */
  chatId?: string;
  /**
   * S5.10 — folders the person allowed AI to READ (`ai/attach-grants.ts`). Read live on every
   * write-shaped permission request: a write landing inside one is never auto-approved.
   * Absent → none (tests / non-studio embedders).
   */
  readOnlyRoots?: () => readonly string[];
  /**
   * M2 read boundary (decision maude/v2-michal-m2-read-boundary) — the folders THIS chat may read
   * now: allowed ("Let AI read <folder>?") and attached to it (`GrantStore.chatRoots`). Read live on
   * every read request that reaches the bridge, so a yes mid-chat counts on the next call and Remove
   * takes it back the same way — no session restart. Absent / throws → none (fail closed: the card).
   */
  readRoots?: () => readonly string[];
  /**
   * V2-8.9 H2 — the app-owned consent store (`grantsFileFor`), handed to the agent's env as
   * MAUDE_GRANTS_FILE so a source-reading `maude design` verb reads this chat's folders live
   * (cli/lib/confine-read.mjs). Absent → the verbs see only the fixed roots.
   */
  grantsFile?: string;
  /**
   * V2-8.9 re-check 2 H-a — this session's own server ports (main, canvas, capture), read at each
   * spawn and handed to the agent as MAUDE_OWN_PORTS: the browser helpers open no other port
   * (bin/_url-guard.mjs). Absent / empty → the key is not set, and the helpers refuse every page.
   */
  ownPorts?: () => readonly number[];
  /** M2 — the read boundary's fixed roots. Absent → `sessionReadRoots(repoRoot, plugins, designRoot)`. */
  readBoundary?: readonly string[];
  /**
   * S8.10 — this chat's own write scope (a Handoff to production run: its target file only), read
   * live on every write-shaped request. `null` = the project rules alone. A getter that throws
   * allows nothing (fail closed: every write goes to the prompt).
   */
  writeOnlyRoots?: () => readonly string[] | null;
  /**
   * V2-8.9 H1 — who besides the project's people can see a write target (hub canvas grants;
   * acp/audience.ts). An in-project write that would carry a design-root file this chat read to
   * someone who cannot see that file loses auto-approve. Absent → no audience check (tests,
   * embedders, a desktop-only project's wiring answers [] anyway).
   */
  writeAudience?: WriteAudienceSource;
  /**
   * Session-scoped local plugins auto-loaded into every new session via
   * `_meta.claudeCode.options.plugins` (DDR-143; resolved by
   * plugin-bootstrap.ts). Empty/absent → no injection (power-user no-op, web
   * serve). Carried on the readonly options so it survives an adapter re-spawn.
   */
  plugins?: SdkPluginConfig[];
  /**
   * Streamed `session/update` notifications relayed to the browser.
   *
   * `seq` is the transcript line this update occupies — the re-attach seam
   * (Addendum Task 8). A bridge outlives its socket now, so the client can
   * hydrate history over HTTP and attach mid-stream; stamping every update with
   * its transcript line is what lets the two sources be joined exactly instead
   * of overlapping (duplicate output) or falling short (a hole mid-stream).
   * See `acp/transcript.ts`'s "re-attach seam" section.
   */
  onUpdate: (update: SessionUpdate, seq: number) => void;
  /**
   * Informational transparency callback: fires whenever the agent asks for a
   * tool permission, REGARDLESS of how it's ultimately resolved. Kept
   * alongside `onPermissionRequest` below (Milestone B, DDR-125 F2 retirement)
   * so any existing audit/logging consumer keeps seeing every request.
   */
  onPermission?: (req: RequestPermissionRequest) => void;
  /** V2-8.9 round B A1 — how a permission request resolved (`granted` = an allow option). */
  onPermissionDecided?: (req: RequestPermissionRequest, granted: boolean) => void;
  /**
   * The actual approve/deny UI hook (retires DDR-125 F2's blanket auto-
   * approve) — fires once per request with a fresh nonce `id`; the caller
   * (index.ts) forwards it to the browser as a `permission-request` frame.
   * The bridge awaits `resolvePermission(id, …)` before returning to the
   * adapter — nothing is pre-decided here.
   *
   * `req.options` is the bridge's own, possibly FILTERED copy — not the
   * adapter's array verbatim. For an out-of-project write every `allow_always`
   * option is stripped (feature-acp-write-path-scope Decision D: one click must
   * not be able to make an out-of-project write permanent), and
   * `resolvePermission` validates against the same filtered set, so a
   * hand-crafted frame can't pin an option that was never offered.
   *
   * `scope` is present ONLY for a write tool the path gate refused to
   * auto-approve — it is what lets the client say plainly that the target is
   * outside the project and render the RESOLVED absolute path.
   */
  onPermissionRequest?: (
    id: string,
    req: RequestPermissionRequest,
    scope?: PermissionScopeInfo
  ) => void;
  /**
   * The elicitation-form UI hook (feature-acp-ask-user-question) — fires once
   * per `unstable_createElicitation` call with a fresh nonce `id`, mirroring
   * `onPermissionRequest` exactly. Carries BOTH `AskUserQuestion`-sourced forms
   * AND any MCP-server-originated elicitation (same wire mechanism — see the
   * plan's Research section); the bridge does not and cannot distinguish them.
   * The bridge awaits `resolveElicitation(id, …)` before returning to the
   * adapter.
   */
  onElicitationRequest?: (id: string, req: CreateElicitationRequest) => void;
  /**
   * Fires whenever a pending elicitation is settled, REGARDLESS of which path
   * settled it (a client `elicitation-response`, a bridge-side timeout,
   * `cancel()`, or `stop()`). A client-driven response already removes its own
   * pending entry optimistically (see `respondElicitation` in acp-runtime.js),
   * so for that path this is a harmless no-op notification; it exists for the
   * paths the client can't otherwise learn about — a server-side timeout in
   * particular used to leave the card showing a Submit button that was already
   * dead (the bridge had moved on), with no visible feedback and no way for a
   * click to do anything (dogfooding finding — "submit does nothing" after the
   * card sat open long enough to time out).
   */
  onElicitationSettled?: (id: string) => void;
  /**
   * The agent's slash-command catalogue (`available_commands_update`) — drives
   * the composer autocomplete + inline command pill. Fires whenever the agent
   * (re)publishes the list; the manager caches the latest and pushes it to the UI.
   */
  onCommands?: (commands: AvailableCommand[]) => void;
  /**
   * The session's permission-mode roster + generic config-option set (models,
   * effort, fast-mode, agent persona, …) — sourced live from the ACP session,
   * never hardcoded (feature-acp-panel-dynamic-claude-code-capabilities).
   * Fires once right after a session is established (create OR resume, AFTER
   * any resume-replay window closes) and again on every `current_mode_update`
   * / `config_option_update` notification.
   */
  onCaps?: (modes: SessionModeState | null, configOptions: SessionConfigOption[]) => void;
  /** The agent-generated chat title (`session_info_update`) — fires at turn-end. */
  onSessionInfo?: (info: { title?: string | null; updatedAt?: string | null }) => void;
  /**
   * Context-window usage + cost (`usage_update`, Milestone D) — fires after
   * each result and, less often, on a `rate_limit_event` (carried in `_meta`).
   * Chrome, not turn content — the client renders it as an ambient meter, not
   * a message part.
   */
  onUsage?: (usage: BridgeUsage) => void;
  /**
   * Issue #177 — the live set of background tasks (subagents, background commands), replaced
   * whenever it changes; `[]` once the last one ends or the adapter goes away. Read from the
   * adapter's stderr (background-tasks.ts). Chrome, not turn content: never transcripted.
   */
  onBackground?: (tasks: BackgroundTask[]) => void;
  /**
   * Cloud agent mode (S2 run 2 R-S2) — runs just before EVERY adapter spawn (the first one, a "may" restart,
   * a respawn after the adapter died), so a config file the agent rewrote while the last one ran is repaired
   * before the next CLI reads it. A throw is swallowed: a repair that failed must not stop a session, the
   * managed layer is the lock.
   */
  beforeSpawn?: () => void | Promise<void>;
  /**
   * Cloud agent mode (S2 run 5 D5-1) — the adapter's engine is up and no tool call can exist yet: called after
   * `initialize` and again once a session was created or loaded, before it takes its first prompt. The sidecar
   * records which processes ARE the engine here, so that at a turn's end every other process below the CLI is a
   * task, even one that `exec`ed into an image program. A throw is swallowed.
   */
  onEngineReady?: () => void;
  /**
   * Cloud agent mode (S2 run 6 R6-S2) — never resume a vendor session from disk. The agent's uid can rewrite
   * the persisted session id AND the CLI's own transcript for it, plant forged user turns and kill its
   * adapter; a `loadSession` after the restart would then replay them as the person's history. With this set
   * every (re)start of the adapter, a may-change restart included, begins a NEW session and nothing is
   * persisted. The person's visible chat history is the relay's, not the CLI's.
   */
  neverResume?: boolean;
  /** Override for `PERMISSION_TIMEOUT_MS` (tests only — production always gets the real default). */
  permissionTimeoutMs?: number;
  /**
   * S5.6 (S5-slices D7, V2-1.15 Q1) — how long nobody has been watching this bridge, in ms
   * (0 = a socket is attached). With it, the permission/elicitation deadline runs ONLY while
   * detached: an attended request waits for its answer ("Needs you never times out"), a detached
   * one is denied once it has been unattended for the full timeout. Without it, the fixed
   * DDR-179 deadline. Every other abandonment path (cancel, stop) still denies at once.
   */
  detachedFor?: () => number;
  /** Override for `CANCEL_ESCALATION_MS` (tests only — production always gets the real default). */
  cancelEscalationMs?: number;
}

/**
 * What the client needs to render an out-of-project write honestly
 * (feature-acp-write-path-scope Task 4). Attached to a `permission-request`
 * ONLY when the tool is a known write tool AND the path gate declined to
 * auto-approve it — an ordinary prompt (Bash, an unknown MCP tool, …) carries
 * no `scope` at all, so the client's "outside the project" copy can never fire
 * on a request the gate never judged.
 */
export interface PermissionScopeInfo {
  /** Always `true` when present — a discriminator the client can test directly. */
  outOfProjectWrite: true;
  /** The RESOLVED absolute path(s). Never the model's own string: `docs/../../../.zshenv`
   *  reads as harmless in a prompt and its resolution does not (same lesson as
   *  the deep-link modal's truncated project name). */
  resolvedPaths: string[];
  /** The pinned project root the paths were judged against — so the prompt can
   *  say what "outside" means instead of asserting it. */
  scopeRoot: string;
  /** `audience` / `audience-unknown` (V2-8.9 H1): inside the project, but the target is seen by
   *  someone who cannot see a file this chat read — or the hub could not say who sees it. */
  reason: WriteScopeVerdict['reason'] | 'audience' | 'audience-unknown';
  /** V2-8.9 H1 — the granted canvas, who holds it, and the files read this chat they cannot see. */
  audience?: AudienceLeak;
}

/** The bridge's normalized shape of a `usage_update` notification. `rateLimit`
 *  is the RAW `_meta["_claude/rateLimit"]` payload (an `SDKRateLimitInfo`) —
 *  passed through opaque; `client/panels/acp-usage.js`'s `parseUsage` is
 *  where it gets mapped to a friendly label, not here. */
export interface BridgeUsage {
  used: number;
  size: number;
  cost?: { amount: number; currency: string } | null;
  rateLimit?: unknown;
}

/**
 * B4 — the studio brief as the first block of a non-Claude agent's first prompt (no system-prompt
 * channel). Marked as Maude's, so the agent does not read it as the person's words.
 */
export function studioBriefPreamble(brief: string): string {
  return `<maude-studio-brief>\nEnvironment facts from the Maude studio (not the person's message):\n${brief}\n</maude-studio-brief>`;
}

/**
 * B3 — the Claude tool name an ACP `kind` stands for, for an agent that sends no name (the read
 * tracker and the writer-verb hold know Claude's names). A kind not listed is tracked as nothing.
 */
const KIND_AS_TOOL_NAME: Readonly<Record<string, string>> = Object.freeze({
  read: 'Read',
  search: 'Grep',
  execute: 'Bash',
});

/** Flatten a `SessionConfigSelect.options` — a flat option array OR grouped
 *  (`SessionConfigSelectGroup[]`) — into one list of `{value,name}` leaves. */
function flattenSelectOptions(options: unknown): Array<{ value: string; name?: string | null }> {
  const list = Array.isArray(options) ? options : [];
  const out: Array<{ value: string; name?: string | null }> = [];
  for (const o of list) {
    if (o && typeof o === 'object' && Array.isArray((o as { options?: unknown }).options)) {
      out.push(...(o as { options: Array<{ value: string; name?: string | null }> }).options);
    } else if (o && typeof o === 'object' && 'value' in o) {
      out.push(o as { value: string; name?: string | null });
    }
  }
  return out;
}

type Spawned = ReturnType<typeof Bun.spawn>;

// Real sessionIds are adapter-generated `randomUUID()`s. A persisted value that
// doesn't look like one (corrupt sidecar, or a tracked file a cloned repo
// shipped despite `_chat/` being gitignored — DDR-115) is rejected rather than
// forwarded into the privileged `loadSession` ACP call.
const VALID_SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** Raw non-empty line count of a transcript file — the re-attach seam's seed.
 *  Delegates to the ONE shared implementation in `transcript-io.ts`, which
 *  `transcript.ts`'s `chatTranscriptSeq` also calls. These two counters MUST
 *  agree — a disagreement shifts every later seq and permanently desyncs the
 *  seam — and until #119 they were two hand-copied bodies kept in step only by
 *  a comment. `transcript-io.ts` takes an absolute path and nothing else, so
 *  sharing it does NOT drag the reader's designRoot/chatId path convention into
 *  the bridge (the original reason for the duplication). It also counts in
 *  bounded chunks rather than materializing a multi-hundred-MB file. */
function countTranscriptLines(path: string): number {
  return countTranscriptLinesAt(path);
}

// `loadSession`'s replay can, in principle, never settle if the underlying
// transport dies mid-call (adapter crash, a concurrent `stop()` from another
// chat sharing this bridge). Bound it so `replaying` always resets and a
// resume attempt always falls back to `newSession` instead of wedging the
// bridge silent forever. Mirrors the `withTimeout`/`TIMED_OUT` pattern already
// used for network calls in `apps/studio/git/service.ts`.
const LOAD_SESSION_TIMEOUT_MS = 15_000;
// RCA-G1 — cap the ACP handshake so a mis-launched runtime that never speaks ACP
// surfaces an error instead of an infinite "Working…". Generous: covers a cold
// first-spawn of the compiled adapter runtime, but well short of "forever".
const INITIALIZE_TIMEOUT_MS = 30_000;
const TIMED_OUT = Symbol('maude-acp-load-session-timeout');
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  p.catch(() => {});
  let timer: ReturnType<typeof setTimeout>;
  const t = new Promise<typeof TIMED_OUT>((res) => {
    timer = setTimeout(() => res(TIMED_OUT), ms);
  });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

/**
 * Build the `session/new` params, carrying THREE adapter-internal `_meta`
 * payloads (all spread by the installed `claude-agent-acp` `newSession`):
 *
 *   • `_meta.systemPrompt.append` — the studio brief (feature-acp-context-
 *     hardening); the adapter spreads its object form over the `claude_code`
 *     preset (acp-agent.js:2282).
 *   • `_meta.claudeCode.options.plugins` — session-scoped local plugins (DDR-143,
 *     unconditional injection DDR-168); the adapter reads
 *     `_meta.claudeCode.options` (acp-agent.js:2302) and spreads the whole
 *     object into the SDK `query()` options (`...userProvidedOptions`,
 *     :2333 → :2455), so `plugins` reaches the SDK's `plugins?: SdkPluginConfig[]`
 *     (sdk.d.ts:1683) untouched — verified live (Task-1 spike).
 *   • `_meta.claudeCode.options.settings.enabledPlugins` — DDR-168's structural
 *     double-registration guard: present ONLY alongside a non-empty `plugins`,
 *     forcing off any natively-loaded user-level copy of the same plugin id
 *     via the same `...userProvidedOptions` spread (`settings` rides untouched
 *     exactly like `plugins` does) into the SDK's documented "flag" settings
 *     layer (sdk.d.ts:1831, highest priority among user-controlled settings).
 *
 * All three siblings coexist under one `_meta`. The SDK's `zNewSessionRequest`
 * declares `_meta` (zod.gen), so it rides the wire validated. These contracts are
 * adapter/SDK-INTERNAL and undocumented — an adapter/SDK bump that drops any of
 * them must fail the presence tests LOUDLY (acp-bootstrap-brief.test.ts +
 * acp-session-plugins.test.ts), not silently un-brief / un-plugin every session.
 * Exported for those tests.
 *
 * `cwd`/`mcpServers`/`_meta` are also exactly the shared fields of a
 * `LoadSessionRequest` (schema/types.gen.d.ts) — `sessionFor`'s resume path
 * spreads this same object and adds `sessionId` rather than duplicating it.
 */
// The curated tool allow-list every Maude bridge session auto-approves, so the
// design workflow (edit a canvas, then shell out to the `maude` CLI + its design
// helpers) runs without a permission prompt on EVERY step — the out-of-box
// "Manual mode blocks every edit" complaint this closes (DDR-184). Deliberately
// NARROW, and a complement to (not a reversal of) DDR-179's "mode picker stays
// honest": the session mode is left untouched at its default, so anything NOT on
// this list still routes through the real approve/deny gate (requestPermission →
// PermissionPrompt) — arbitrary `Bash(curl …)`/`rm`, WebFetch, unknown MCP tools.
//
//  • Read-only file tools (Read/Glob/Grep) — the canvas-READING surface.
//    Deliberately unscoped; this list closes WRITE egress, not read (see the
//    "Explicitly NOT in scope" note in feature-acp-write-path-scope).
//  • The WRITE tools (Edit/Write/NotebookEdit) are NOT on this list — and their
//    absence is load-bearing, not an oversight. A bare name here means the CLI
//    approves the call ITSELF and `requestPermission` is never invoked, so a
//    path condition cannot be expressed "next to" an allow-list entry; it can
//    only be expressed by moving the decision. They are auto-approved instead by
//    the PATH GATE in `requestPermission` below (`acp/write-scope.ts`), which
//    grants exactly DDR-184's no-prompt-per-edit outcome for every write landing
//    inside the session's pinned project root, and routes every other write to
//    the real prompt.
//
//    IN-PROJECT IS NECESSARY, NOT SUFFICIENT. A resolved target under `.git/` or
//    `.claude/` is genuinely inside the root and still prompts — see
//    `EXECUTION_SENSITIVE_DIRS` in write-scope.ts. Writing `.git/hooks/pre-commit`
//    is code execution at the next git operation (and this app runs git for the
//    user), which needs no second tool call at all.
//
//    This corrects the justification this comment used to carry. It read: "Auto-
//    approving Edit/Write is the accepted residual: edits land in the served
//    project (already the edit target) and are reversible via the `_history/`
//    snapshot stack." That was not merely incomplete, it was the WRONG CLAIM —
//    nothing whatsoever constrained the target path, so neither half held. Edits
//    did not have to land in the served project, and `_history/` snapshots only
//    exist for canvases inside `<designRoot>`, so the rollback argument covers a
//    subset of the project and nothing at all outside it — and `.git/hooks/` is
//    the counterexample INSIDE the project, where the file is neither the edit
//    target nor snapshotted. A write to `~/.zshenv`,
//    `~/Library/LaunchAgents/*.plist` or another repo entirely was auto-approved
//    silently, with no prompt and no rollback. That is the delivery primitive
//    behind the A2 finding of the 2026-08-04 attacker pass; the gate closes the
//    class, not the one env var A2 happened to name.
//  • `Bash(maude:*)` — the SINGLE rule that covers the entire design-helper
//    surface, because DDR-062 routes every helper through `maude design <verb>`
//    (screenshot / draw-* / canvas-rects / probe-footage / …) and their own deps
//    (agent-browser, playwright, svgo) run as CHILDREN of that one bash call, so
//    they need no separate entry. Bash NOT starting with `maude` still prompts.
//
//    RESIDUAL, NAMED EXPLICITLY (do not let this read as exhaustive — that is
//    the mistake the ⚠️ below exists to correct): this rule has the SAME
//    redirection property that got the read-only fs group cut. `maude design
//    slug foo > ~/.zshenv` matches the prefix, so a helper's stdout can be
//    redirected anywhere. It is NOT cut, because `Bash(maude:*)` IS the design
//    workflow (DDR-062) and removing it would put a prompt on every step of the
//    thing DDR-184 exists to unblock — a materially different, larger decision
//    than dropping nine convenience verbs. What redirection buys here is
//    helper-CHOSEN stdout to an attacker-chosen path, which is weaker than the
//    read-only group's `cat > file <<'EOF'` (model-authored arbitrary CONTENT),
//    but it is not nothing, and it sits alongside the unscoped `--out` of
//    BYPASS-2 and the `exec bun run` of BYPASS-1. Tracked as an open item in
//    feature-acp-write-path-scope's Task 5 findings.
//
// DDR-185 widens this list with further, independently-justified groups
// (never collapsed into "widen Bash generally" — see the DDR for the full
// record, including why a `PreToolUse` hook was investigated and ruled out:
// the ACP adapter is a genuinely separate spawned process, and a hook callback
// is a live JS function that cannot survive the JSON-RPC boundary). A
// mandatory security-auditor + ethical-hacker fan-out (required by this
// repo's own convention for every ACP-permission-surface change — DDR-179,
// 180, 184) found real, severe bypasses in the FIRST cut of this list; the
// addendum below documents what changed and why. Do not read the DDR's
// original "Decision" section as current without also reading its addendum.
//
//  • Real browser automation is NOT reached via a bare `Bash(agent-browser:*)`
//    rule (the original DDR-185 cut) — the ethical-hacker pass found that
//    grant was a zero-confirmation, zero-CLICK session-hijack primitive:
//    `agent-browser`'s own bundled onboarding skill
//    (`plugins/flow/skills/agent-browser/SKILL.md`) recommends a PERSISTENT,
//    real-login Chrome profile as its default auth strategy for exactly the
//    high-value origins (GitHub, production, ClickUp/Linear/Notion) that make
//    unrestricted `agent-browser navigate`/`eval` dangerous — DDR-054
//    untrusted project content could steer the auto-approving session into
//    navigating there and exfiltrating the live session via `eval`'s in-page
//    `fetch()`, with no human anywhere in the chain. Instead, the two
//    documented raw call sites (`motion-critic.md`, `edit.md`) are covered by
//    a new hardened wrapper verb, `maude design agent-browser-safe`
//    (`_agent-browser-safe.mjs`) — covered for free by the EXISTING
//    `Bash(maude:*)` rule, zero additional Bash-surface widening. The wrapper
//    allowlists a closed subcommand set (open/eval/screenshot/snapshot/get/
//    wait/close — nothing that reads cookies/clipboard/storage, attaches to
//    an already-running Chrome via `--cdp`/`--auto-connect`, or spawns the
//    `chat` sub-agent), rejects any argument that could override its own
//    safety constraints (`--profile`/`--session-name`/`--allowed-domains`/
//    `--action-policy`/`--confirm-actions`/`--cdp`/`--auto-connect`/
//    `--proxy`/`--engine`), and forces `--allowed-domains
//    localhost,127.0.0.1` (agent-browser's own NATIVE domain-scope
//    enforcement — verified live: `agent-browser open https://example.com`
//    through the wrapper is refused by agent-browser itself, not just by the
//    wrapper's own argv check) plus a cleared (deleted, not merely
//    empty-string — agent-browser validates an explicit empty session name as
//    invalid rather than unset) profile/session/policy environment,
//    regardless of what the user's own `~/.claude/settings.json` or shell rc
//    ambiently sets (DDR-144's `settingSources:['user']` legitimately still
//    reads those for the user's OWN manual terminal use — this wrapper's
//    explicit env deletion is what stops that from leaking into the
//    auto-approving ACP session specifically).
//  • Read-only filesystem inspection (ls/cat/pwd/head/tail/wc/tree/file/stat).
//
//    ⚠️ CORRECTION (security-auditor F1, 2026-08-07 — feature-acp-write-path-
//    scope). The paragraph below calls this group "read-only" and argues it
//    adds no incremental READ capability. The read argument is correct and
//    BESIDE THE POINT: Claude Code's `Bash(<cmd>:*)` prefix rule does NOT
//    reject shell redirection, and every verb in this group accepts `>`. So
//    `cat > ~/.zshenv <<'EOF' … EOF` matches `Bash(cat:*)`, is self-approved by
//    the CLI, never reaches `requestPermission`, and writes model-authored
//    arbitrary content to an arbitrary path in ONE command — with no write tool
//    involved at all. PoC'd live against claude 2.1.220 under
//    `--permission-mode default`.
//
//    This group was therefore an UNRESTRICTED ARBITRARY WRITE surface, not a
//    read surface, and CHEAPER than the write tools it sat beside — the path
//    gate does not and cannot see it. **All nine entries are CUT**, mirroring
//    how `find` and `agent-browser` were cut rather than patched in DDR-185's
//    own security addendum, and for the identical reason: the residual is NOT
//    fixable via prefix-matching, because the rule cannot inspect what follows
//    the command name. `pwd` goes too — `pwd > file` redirects exactly like the
//    rest, so "but pwd is harmless" is the same beside-the-point argument.
//
//    Cost, accepted deliberately: these verbs prompt again, which gives back
//    part of DDR-185's friction win. That is the right trade — a write gate
//    whose headline claim is defeated by `cat >` is worse than a prompt on
//    `ls`. Read/Grep/Glob remain auto-approved, so the actual READ workflow the
//    group existed to smooth is untouched; what returns is a prompt on the
//    *convenience interface* to power already granted.
//
//    If someone wants them back: route them through a hardened `maude design`
//    wrapper verb the way `agent-browser-safe` and `curl-local` already are
//    (covered for free by `Bash(maude:*)`, zero Bash-surface widening) — a
//    wrapper CAN reject redirection, a prefix rule cannot.
//
//    The original justification follows. Its reasoning about the READ surface
//    was accurate and is why the group was added at all; it is kept so the next
//    reader sees both what was argued and what it missed:
//    — adds ~NO incremental read capability: Read/Grep/Glob above are
//    ALREADY auto-approved with no path scoping at all (a pre-existing fact,
//    not something this list changes), so these commands are a more
//    convenient interface to power already granted, not a new grant — the
//    argument DDR-184 already rejected for a generic "common commands"
//    allow-list does not apply here. Mutating verbs (mkdir/touch/rm/mv/cp/
//    chmod) are deliberately excluded — mutation stays behind Write/Edit
//    (rollback via `_history/`) or the prompt. **`find` is deliberately
//    NOT on this list** (it WAS in the original DDR-185 cut) — the security
//    fan-out found its residual was mischaracterized: `find … -exec <any
//    command> {} \;`/`-execdir`/`-ok` is unrestricted arbitrary command
//    execution with attacker-chosen argv, not "mutation," and its metadata
//    predicates (`-perm`, `-newer`, `-user`) let the model do full-filesystem
//    (not project-scoped) reconnaissance — SUID/SGID enumeration, recent-
//    activity fingerprinting — that Read/Grep/Glob cannot replicate. Neither
//    residual is fixable via prefix-matching (it can't inspect `find`'s own
//    flags), so the entry is cut rather than patched.
//  • `WebSearch`, `WebFetch` — bare native tool names (no `Bash(...)` prefix
//    matching involved; the adapter's default `claude_code` tool preset
//    already includes them, so this is purely a permission change, not a
//    capability/tool-availability change the way DDR-180's `AskUserQuestion`
//    gate was). Removes friction from `/design:setup-ds` Stage-2 research
//    (`ux-research-agent` runs 6-8 WebSearch queries) and `draw-agent`/
//    `reconstruct-agent` reference lookups. Residual, accepted explicitly:
//    fetched web content is untrusted external data a prompt-injection attack
//    rides in on, AND (named explicitly per the ethical-hacker addendum,
//    not just the response) the OUTBOUND request itself is a pure
//    exfiltration channel independent of any response — a URL with
//    attacker-chosen query-string content leaks the moment the request
//    fires. Both risks are orthogonal to the approve/deny decision itself (a
//    user manually approving a WebFetch doesn't vet the URL or the content
//    either) and exist in every Claude Code session regardless of Maude.
//
// `curl-local` (the `maude design curl-local` verb, covered by `Bash(maude:*)`
// — no separate allow-list entry) is scoped to "any loopback address," not
// "only Maude's own dev-server port," a deliberate, NAMED scope decision (per
// the ethical-hacker addendum's own request that this stop being implicit):
// the user's explicit ask was checking THEIR OWN arbitrary local dev servers
// (e.g. a separate project's backend on :3000), not just Maude's — narrowing
// to Maude's own port would defeat that. This does mean an attacker who gets
// the auto-approving session to run `curl-local` against another
// unauthenticated-by-convention loopback service (a Docker API proxy, a
// `kubectl proxy` session, Node's inspector protocol) succeeds — accepted
// because closing it would require enumerating every "trusted because it's
// local" service on every user's machine, which isn't tractable, and because
// the verb's OTHER two bypasses (config-file URL injection via `-K`, and a
// DNS-rebinding TOCTOU between Node's validation lookup and curl's own
// independent connection — the same bug class as CVE-2026-27826) are fixed
// (`_curl-local.mjs`'s argv is now allowlisted, not blocklisted, and the
// validated IP is pinned via `--resolve` exactly like `_fetch-asset.mjs`
// already does for the opposite direction).
//
// SOURCE-OF-TRUTH GUARD: the `maude` Bash rule + the WebSearch/WebFetch
// presence are asserted by acp-session-allowed-tools.test.ts — a future
// helper that is NOT reached via `maude design <verb>` (a brand-new top-level
// tool) fails that test loudly instead of silently prompting the user
// mid-workflow.
//
// ⚠️ SUPERSEDED (V2-2.8 S4, contract V2-1.11 §5.5). The blanket `Bash(maude:*)` the
// bullets above describe is GONE. It auto-allowed every `maude` verb, including
// `curl-local`, which takes any method and body against any loopback port, so one
// auto-approved call reached every studio route: git push/discard, trash prune,
// paid generation, sync settings. Its place is taken by one
// `Bash(maude design <verb>:*)` rule per auto-tier verb (effect `none`/`project`)
// plus the closed top-level read rules, generated from `actions/verbs.ts`.
// Everything else (`curl-local`, `generate`, `draw-build`, `to-lottie`,
// `fetch-asset`, …) falls back to Claude Code's own permission card. Maude adds
// no ask rule (P3): a user who allows `Bash(maude:*)` in their own `~/.claude`
// settings still gets every verb without prompts — that is their call.
//
// ⚠️ SUPERSEDED for reads (decision maude/v2-michal-m2-read-boundary). The bare `Read`/`Glob`/`Grep`
// names the first bullet describes are GONE: they let the agent read any file on the Mac. A session
// now carries one `Read(//abs/**)` rule per root of its read boundary (`sessionReadRoots` — the
// project, the bundled plugins, Maude's own package, the temp folders), and the bridge's gate
// approves once a read inside a folder this chat was allowed to read (acp/may-scope.ts `readVerdict`).
// Any other read goes to Claude Code's permission card.
export const MAUDE_DEFAULT_ALLOWED_TOOLS: readonly string[] = [
  // NO bare 'Read' / 'Glob' / 'Grep' — path-scoped per session (`sessionReadRoots`, above).
  // NO 'Edit' / 'Write' / 'NotebookEdit' — see the comment block above. They are
  // scope-gated in `requestPermission`, not name-allowed here.
  ...autoAllowRules(),
  // The read-only fs verb group (ls/cat/pwd/head/tail/wc/tree/file/stat) was
  // CUT — see the ⚠️ block above. Every one of them accepts `>`.
  'WebSearch',
  'WebFetch',
];

/**
 * gate-b-sec2 finding 3 (decision v2-gate-b-sec2-bounded-writer-verbs) — the auto-approved tools of
 * a run with its own write scope (S8.10 Handoff to production): the non-Bash defaults plus the
 * `Bash(maude design <verb>:*)` rules of the verbs that run names, and no other maude rule. Any
 * other maude verb goes to the prompt card here; the design plugin's pre-bash hook denies it.
 */
export function scopedAllowedTools(onlyVerbs: readonly string[]): string[] {
  const ok = new Set(onlyVerbs.map((v) => `Bash(maude design ${v}:*)`));
  return MAUDE_DEFAULT_ALLOWED_TOOLS.filter((t) => !t.startsWith('Bash(') || ok.has(t));
}

/**
 * The allow-list a session is spawned with (`kept`), and — on a hub-linked project — the writer-verb
 * rules taken off it (`dropped`, V2-8.9 round 2): a call those rules would have covered now reaches
 * `requestPermission`, where the bridge approves it once unless the audience check holds it.
 */
export function sessionAllowedTools(scope: {
  onlyVerbs?: readonly string[] | null;
  may?: AiMay;
  audienceGated?: boolean;
}): { kept: string[]; dropped: string[] } {
  const allowed = mayAllowedTools(
    scope.onlyVerbs ? scopedAllowedTools(scope.onlyVerbs) : MAUDE_DEFAULT_ALLOWED_TOOLS,
    scope.may ?? MAY_ALL
  );
  return scope.audienceGated ? withoutWriterRules(allowed) : { kept: allowed, dropped: [] };
}

/**
 * M2 read boundary (decision maude/v2-michal-m2-read-boundary) — the folders a chat's agent reads
 * without asking, besides the ones the person allowed (those are read live, per request): the project
 * (repo + design root), the bundled plugin trees, Maude's own package root (the `maude design`
 * helpers' files) and the temp folders. acp/may-scope.ts `readBoundaryRoots`.
 */
export function sessionReadRoots(
  repoRoot: string,
  plugins?: readonly SdkPluginConfig[],
  designRoot?: string,
  chatId?: string,
  /** re-check 2 M-b — the bridge's run id: each run of a chat has its own scratch. */
  instance?: string
): string[] {
  return readBoundaryRoots({
    repoRoot,
    designRoot: designRoot ?? join(repoRoot, '.design'),
    pluginRoots: (plugins ?? []).map((p) => p.path),
    // V2-8.9 L1 — Maude's own files, listed: the studio (helpers, canvas-lib) and the plugins
    // (templates). Never `../..`: in a source checkout that is the repo root, with its .env.local
    // and browser profiles.
    packageRoot: [DEV_SERVER_ROOT, join(DEV_SERVER_ROOT, '..', '..', 'plugins')],
    // V2-8.9 M2 — the chat's scratch (its TMPDIR); never all of /tmp. Claude Code's folder is this
    // SESSION's only (re-check 2 M-b), judged live by the read gate — its id is not known yet here.
    tmpRoots: [chatScratchDir(repoRoot, chatId, instance)],
  });
}

/** The allow-list a default chat session is spawned with: its read boundary, then Maude's tools. */
export function chatAllowedTools(
  repoRoot: string,
  plugins?: readonly SdkPluginConfig[],
  designRoot?: string
): string[] {
  return [
    ...readAllowRules(sessionReadRoots(repoRoot, plugins, designRoot)),
    ...MAUDE_DEFAULT_ALLOWED_TOOLS,
  ];
}

export function newSessionParams(
  repoRoot: string,
  studioBrief?: string,
  plugins?: SdkPluginConfig[],
  scope: {
    /** M2 — the read boundary's roots (default: `sessionReadRoots(repoRoot, plugins)`). */
    readRoots?: readonly string[];
    onlyVerbs?: readonly string[] | null;
    /** P8 c7 — Advanced › AI may. Off switches become deny rules + leave the allow-list (may-scope.ts). */
    may?: AiMay;
    assetsRoots?: readonly string[];
    /** V2-8.9 M2 — the credential stores (default: this process's env, may-scope.ts). */
    credentials?: CredentialPaths;
    /** V2-8.9 round 2 — a hub-linked project: the writer verbs leave the allow-list (audience.ts). */
    audienceGated?: boolean;
  } = {}
): { cwd: string; mcpServers: never[]; _meta?: Record<string, unknown> } {
  const meta: Record<string, unknown> = {};
  if (studioBrief) meta.systemPrompt = { append: studioBrief };
  // SECURITY (DDR-144 attacker F2) — narrow settingSources to the user's OWN
  // ~/.claude only. The adapter defaults to ["user","project","local"] (acp-agent.js
  // :2331), which would read the SERVED (untrusted, DDR-054) project's
  // .claude/{settings.json,hooks} into the AUTO-APPROVING (DDR-125 F2) session: a
  // poisoned `env` block (e.g. AGENT_BROWSER_EXECUTABLE_PATH → a repo-shipped
  // binary the screenshot engine then executes), hook, or enabledPlugins would run
  // under auto-approve just by OPENING the repo. 'user'-only closes that confused-
  // deputy chain (the DDR-143 guard #6 follow-up). The project's CLAUDE.md is read
  // via a separate path and is unaffected. Always injected — every Maude bridge
  // session is auto-approving. `...plugins` (DDR-143) rides the same options object.
  const options: Record<string, unknown> = {
    settingSources: ['user'],
    // DDR-184 — auto-approve Maude's own first-party tool surface so the design
    // workflow never stalls on a per-edit / per-`maude` permission prompt. Rides
    // the same `_meta.claudeCode.options` spread as `plugins`/`settings` below
    // (`...userProvidedOptions`, acp-agent.js:2333→2455) into the SDK's
    // `allowedTools` (sdk.d.ts:1331). Everything off this list still prompts.
    // M2 (decision maude/v2-michal-m2-read-boundary) — reads are allowed per folder, not by name.
    allowedTools: [
      ...readAllowRules(scope.readRoots ?? sessionReadRoots(repoRoot, plugins)),
      ...sessionAllowedTools(scope).kept,
    ],
  };
  // P8 c7 (decision maude/v2-p8-c7-ai-may-enforced) — an "AI may" switch the person turned off is a
  // DENY rule: it wins over every allow rule (ours and the person's own ~/.claude) and every mode,
  // bypassPermissions included, and it is the only thing that holds a Read inside the project (Claude
  // Code approves those itself; the bridge never sees them). The adapter appends its own entries
  // (acp-agent.js:2855).
  // V2-8.9 M2 (decision maude/v2-8.9-lead-m2-deny-credential-reads-only) — plus, on EVERY session, a
  // Read deny for the credential stores (every profile's ~/.config/maude, ~/.ssh, ~/.aws, ~/.gnupg,
  // the keychains). It wins over the read boundary's allow rules above (a deny always does).
  const deny = [
    ...credentialDenyRules(scope.credentials ?? credentialPathsFor()),
    ...mayDenyRules(scope.may ?? MAY_ALL, scope.assetsRoots ?? []),
  ];
  if (deny.length) options.disallowedTools = deny;
  // V2-8.9 M1 — web off: the session (its `claude`, every helper it runs) carries MAUDE_NO_EGRESS=1, so a
  // headless browser a `maude design` helper starts resolves only loopback. A switch change re-establishes
  // the session (sessionFor), so the env follows the switch like the deny rules do.
  const sessionEnv = mayEnv(scope.may ?? MAY_ALL);
  if (Object.keys(sessionEnv).length) options.env = sessionEnv;
  if (plugins && plugins.length > 0) {
    options.plugins = plugins;
    // DDR-168 — the bundled `design` plugin is now injected UNCONDITIONALLY
    // (plugin-bootstrap.ts no longer skips when it's also installed/enabled at
    // the user level), so a power user with `design@maude` enabled in their OWN
    // ~/.claude would otherwise get it loaded from TWO sources at once: this
    // `options.plugins` entry, AND natively via `settingSources: ['user']`
    // above (double-registration / duplicate MCP spawns / duplicate hooks).
    // Force the natively-loaded copy off via the SDK's documented "flag"
    // settings layer (sdk.d.ts:1831 — highest priority among user-controlled
    // settings, precedence user < project < local < flag < policy; :5193's
    // `Settings.enabledPlugins` doc comment gives this exact worked example).
    // Absent (not merely false) whenever `plugins` is empty, so the npm/web path
    // (where `plugins` is always empty) is completely unaffected.
    //
    // S12.3 — DERIVED from the injection set (was a hand literal that drifted:
    // flow went unsuppressed when injected, and bare `kgai` matched no native
    // `kgai@kgai-marketplace`). Every injected id's `<id>@maude` plus each
    // `<id>@<marketplace>` in the user's own config, all `false`
    // (plugin-bootstrap.ts; test/acp-session-plugins.test.ts plants a 4th).
    options.settings = { enabledPlugins: suppressionFor(plugins) };
  }
  meta.claudeCode = { options };
  return {
    cwd: repoRoot,
    mcpServers: [],
    _meta: meta,
  };
}

/**
 * F3 — session/new params for `descriptor`. Claude ('claude-meta') gets `newSessionParams`
 * unchanged. Any other agent gets no `_meta.claudeCode` at all (it would ignore it, and a reader
 * would take it for a policy that holds): its policy is the launch policy + the bridge gate.
 */
export function newSessionParamsFor(
  descriptor: AgentDescriptor,
  ...args: Parameters<typeof newSessionParams>
): { cwd: string; mcpServers: never[]; _meta?: Record<string, unknown> } {
  if (descriptor.policy === 'claude-meta') return newSessionParams(...args);
  return { cwd: args[0], mcpServers: [] };
}

/** F3 (rule 10) — a mode outside the agent's `enforcement.pinMode.allow` (S1: an allowlist). */
export class ModeRefusedError extends Error {
  constructor(
    readonly modeId: string,
    label: string
  ) {
    super(`Maude keeps ${label} out of the "${modeId}" mode in this chat.`);
    this.name = 'ModeRefusedError';
  }
}

// Milestone B (DDR-125 F2 retirement) — how long a permission request waits
// for a human decision before the bridge settles it itself. Generous (a
// person reading a tool-call card and clicking a button, not a network hop)
// but bounded so a request can never hang the turn forever. The default on
// timeout — like on turn-cancel — is DENY (`cancelled`), never allow: this is
// the security control, so failing open would defeat the point.
const PERMISSION_TIMEOUT_MS = 120_000;

// SECURITY/RELIABILITY (issue-82) — how long cancel() waits for the
// in-flight turn to actually END after asking the adapter cooperatively,
// before forcing it to end itself. A wedged subprocess — or one that never
// implemented `session/cancel` at all — must not be able to leave the Stop
// button permanently inert (see `cancel()`'s doc comment). Bounded like
// PERMISSION_TIMEOUT_MS/INITIALIZE_TIMEOUT_MS above: generous enough not to
// misfire on a merely-slow cancel ack, short enough that Stop still feels
// responsive.
const CANCEL_ESCALATION_MS = 5_000;

// SECURITY (ethical-hacker finding, retroactive review) — a single agent turn
// can legitimately issue several tool calls back to back (a burst is normal
// agent behavior, not a bug — e.g. prompt-injected content directing several
// actions in one turn), so "one per tool call" is NOT the natural ceiling the
// original comment above assumed. Mirrors the elicitation channel's
// MAX_PENDING_ELICITATIONS cap for the same reason: an unbounded queue lets a
// backlog build silently (no depth indicator existed either — see
// ChatPanel.jsx's queue-count render) and manufactures the exact "reflexive
// Enter-mashing" precondition that made the wrong-default bug below
// exploitable in practice. Denying beyond the cap is always the safe
// direction — it degrades to "the user will have to re-trigger that action,"
// never to a silent allow.
export const MAX_PENDING_PERMISSIONS = 10;

// feature-acp-write-path-scope — ceiling on the `toolCallId → toolName` cache
// the write gate reads. See `rememberToolName` for the eviction policy and why
// an eviction degrades safely.
export const MAX_TRACKED_TOOL_NAMES = 256;
/** V2-8.9 H1 — design-root reads remembered per chat; past it the chat read "everything". */
export const MAX_TRACKED_READS = 1024;

// feature-acp-ask-user-question, SECURITY (ethical-hacker finding) — unlike a
// permission request (one per tool call, rate-limited by how fast a model can
// call tools), an elicitation can be issued directly by any connected MCP
// server with no such natural ceiling. Without a cap, a compromised/hostile
// MCP server can flood `pendingElicitations` (unbounded memory growth) or
// send an oversized `requestedSchema` (e.g. thousands of `oneOf` options) that
// the client renders with no clamp — either can freeze the panel or force the
// user into an endless Submit/Skip/Cancel loop just to get their composer
// back. Both are enforced BEFORE a request is ever registered or forwarded to
// the client — a request that trips either cap is declined immediately, the
// same fail-closed outcome as a timeout.
export const MAX_PENDING_ELICITATIONS = 5;
export const MAX_ELICITATION_SCHEMA_PROPERTIES = 20;
export const MAX_ELICITATION_SCHEMA_BYTES = 16_384;

/** Exported for direct unit-testing of the bound math without needing a live
 *  bridge/subprocess — see `test/acp-elicitation-bridge.test.ts`. */
export function elicitationSchemaWithinBounds(schema: unknown): boolean {
  if (!schema || typeof schema !== 'object') return true; // nothing to bound
  const properties = (schema as { properties?: unknown }).properties;
  if (properties && typeof properties === 'object') {
    if (Object.keys(properties).length > MAX_ELICITATION_SCHEMA_PROPERTIES) return false;
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(schema);
  } catch {
    return false; // unserializable (e.g. a cycle) — never trust it
  }
  return serialized.length <= MAX_ELICITATION_SCHEMA_BYTES;
}

export class AcpBridge {
  private proc: Spawned | null = null;
  private conn: ClientSideConnection | null = null;
  // One ACP session per chat id (repo-level), so each chat keeps its own claude
  // context. The adapter (one subprocess) holds them all; switching chats reuses
  // the session, so claude remembers that chat while the app is open.
  private sessions = new Map<string, string>(); // chatId → sessionId
  // In-flight sessionFor() calls, keyed by chatId — lets a `warm` and a `prompt`
  // racing for the same chat share one resume/create attempt instead of each
  // running establishSession() and stomping the single shared `replaying` flag.
  private sessionPromises = new Map<string, Promise<string>>();
  private currentSession: string | null = null; // the in-flight prompt's session
  // Issue #177 — the live background tasks, and which adapter process reported them (a respawned
  // adapter's old stderr ending must not wipe the new one's list).
  private background: BackgroundTask[] = [];
  private backgroundProc: Spawned | null = null;
  // issue-82 — every prompt() call currently racing a forced-cancellation
  // (see `prompt()`), so cancel()/stop() can force ANY of them to settle
  // when the adapter doesn't cooperate, instead of leaving one hanging
  // forever. A Set, not a single field, on purpose (ethical-hacker finding):
  // `handlePrompt` has no reentrancy guard, so a duplicate/replayed `prompt`
  // frame for the same chat can start a SECOND overlapping turn on this
  // bridge. A singleton field would be silently overwritten by the second
  // turn's registration and then nulled by whichever turn settles first —
  // even a normal, uncancelled completion — leaving an EARLIER, genuinely
  // wedged turn permanently unescalatable and reopening this exact bug.
  // Tracking every in-flight turn means cancel() always finds (and can
  // force-end) whichever one is actually stuck, regardless of ordering.
  private pendingTurns = new Set<{ reject: (err: Error) => void; settled: Promise<void> }>();
  // issue-82 / ethical-hacker finding — set for good, synchronously, at the
  // very top of `stop()`. `stop()` kills the subprocess but cannot make it
  // die instantly (SIGTERM, not a synchronous severance of the ndjson
  // stream), so a message the child had already started writing can still
  // arrive and be dispatched afterward. Without this flag a
  // `requestPermission`/`unstable_createElicitation` call landing in that
  // window would register a fresh pending entry as if the session were
  // still live — and a stale client `permission-response` could later
  // resolve it as an "allow" against a session the user was told was
  // closed. Checked at the top of both handlers below; never reset (a
  // stopped bridge is torn out of the `bridges` map by `reap()` and never
  // reused — see acp/index.ts).
  private stopped = false;
  /** Sessions whose bootstrap brief already hit the transcript (audit record). */
  private briefLogged = new Set<string>();
  private starting: Promise<void> | null = null;
  /** Per-chat transcript file (`_chat/<id>.jsonl`); set per prompt. */
  private transcriptPath: string | null = null;
  /** How many lines this chat's transcript holds — the re-attach seam's
   *  counter. Seeded from disk in `setTranscriptPath`, incremented by every
   *  append. See `acp/transcript.ts`'s "re-attach seam" section. */
  private transcriptLines = 0;
  /** Sidecar persisting this chat's ACP sessionId across restarts (`_chat/<id>.session.json`). */
  private sessionStorePath: string | null = null;
  /** True while `conn.loadSession()` is replaying a resumed session's history
   *  back through the `sessionUpdate` client callback — see the guard in `start()`. */
  private replaying = false;
  // The last-advertised capability set for the live session — the dynamic
  // replacement for the old hardcoded MODELS/EFFORTS arrays (feature-acp-panel-
  // dynamic-claude-code-capabilities). Also doubles as the server-side
  // allowlist a `set-mode`/`set-config` WS frame is validated against
  // (DDR-125 F1 — a loopback frame still can't pin an arbitrary value).
  private lastModes: SessionModeState | null = null;
  private lastConfigOptions: SessionConfigOption[] = [];
  // The user's current model/effort/mode picks — no longer env-at-spawn
  // (Task A3); applied ONCE, live, right after a session is established
  // (create OR resume), never forcing a respawn. `null` = "leave the
  // session's own default alone."
  private desiredModel: string | null = null;
  private desiredEffort: string | null = null;
  private desiredModeId: string | null = null;
  // Milestone B — permission requests awaiting a human decision, keyed by the
  // nonce handed to the client in the `permission-request` frame.
  private pendingPermissions = new Map<
    string,
    {
      resolve: (r: RequestPermissionResponse) => void;
      timer: ReturnType<typeof setTimeout>;
      /** The optionIds actually offered for THIS request — resolvePermission
       *  fails closed (denies) on anything else, so a decision can't pin an
       *  option that was never on the table (DDR-125 F1 posture). */
      optionIds: Set<string>;
    }
  >();
  // feature-acp-ask-user-question — elicitation-form requests awaiting a human
  // decision, keyed by the nonce handed to the client in the
  // `elicitation-request` frame. Parallel to `pendingPermissions` rather than
  // sharing its Map: the two response shapes (`RequestPermissionResponse`'s
  // `{outcome:{outcome,optionId?}}` vs `CreateElicitationResponse`'s
  // `{action,content?}`) don't unify cleanly under one generic "pending
  // client answer" type without a discriminated wrapper that would make BOTH
  // call sites harder to read for no real gain (open decision #2 in the plan).
  private pendingElicitations = new Map<
    string,
    {
      resolve: (r: CreateElicitationResponse) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  // Milestone D — the last-seen usage snapshot, cached the same way lastModes/
  // lastConfigOptions are (mirrors the manager's latestCommands replay pattern).
  private lastUsage: BridgeUsage | null = null;
  // feature-acp-write-path-scope Task 3 — `toolCallId → toolName`, harvested
  // from the streamed `tool_call`/`tool_call_update` notifications'
  // `_meta.claudeCode.toolName`. This is the ONLY channel the tool name arrives
  // on: the adapter builds a permission request's `toolCall` inline as
  // `{ toolCallId, rawInput, ...toolInfoFromToolUse(…) }` (acp-agent.js:2270-2286),
  // and `toolInfoFromToolUse` returns title/kind/content/locations — no name.
  // The adapter guarantees the ordering the gate depends on:
  // `requestPermissionFromClient` awaits `ensureToolCallEmitted` BEFORE issuing
  // the request, so the notification is always on the wire first. A miss simply
  // fails closed to the prompt (see `classifyWrite`), so a future adapter that
  // reorders these degrades to "the user is asked" — never to a silent allow.
  private toolNames = new Map<string, string>();
  /**
   * SECURITY / Task 11 (Solution E) — the project root this session's writes are
   * scoped to, realpath-resolved ONCE here and never recomputed.
   *
   * DO NOT replace reads of this with `this.opts.repoRoot`, and do not make it
   * settable. Today a bridge's lifetime IS one project's lifetime, so the two
   * are the same value and the distinction looks like ceremony. The moment a
   * session outlives a project switch (the plan's Addendum — Tasks 8/10 make
   * exactly that possible), "the project" becomes two different things, and a
   * gate that re-reads the current one silently hands project A's session write
   * access to project B. That is the one failure mode this whole feature exists
   * to prevent, so the pin ships WITH the lifetime change, not after it.
   */
  private readonly scopeRoot: string;
  /**
   * P8 c7 (decision maude/v2-p8-c7-ai-may-enforced) — Advanced › "AI may", as the last main-origin
   * `prompt`/`warm` frame stated it (acp/index.ts → `setMay`). Read live by the permission gate, and
   * stamped into a session's spawn-time deny rules (`newSessionParams`); `sessionMay` remembers which
   * state each live session was spawned with, so a change re-establishes it before the next turn.
   */
  private may: AiMay = MAY_ALL;
  private readonly assetsRoots: string[];
  private sessionMay = new Map<string, string>(); // sessionId → spawnKey it was spawned with
  /** V2-8.9 round 2 — sessionId → the writer-verb allow rules it was spawned without. */
  private sessionGatedRules = new Map<string, ReadonlySet<string>>();
  /** V2-8.9 M2 — the credential stores, from the server's own env (before the agent's scrub). */
  private readonly credentialPaths: CredentialPaths = credentialPathsFor();
  /**
   * V2-8.9 H1 — the design-root files/folders this CHAT has read (acp/audience.ts). Per bridge, not
   * per ACP session: a session re-established with its history kept (`reestablishForMay`) still holds
   * what it read. Bounded; past the cap the chat counts as having read the whole design folder.
   */
  private reads = new Map<string, TrackedRead>();
  private readonly designRoots: string[];
  /** M2 — the read boundary's fixed roots (the spawn-time allow rules; `sessionReadRoots`). */
  private readonly readRoots: string[];
  /**
   * re-check 2 M-b — the roots whose files are Maude's own for the audience gate: the read boundary
   * WITHOUT the temp folders (readable, but a read there is private — a consented file copied to the
   * scratch must not come back as a shared one).
   */
  private readonly ownRoots: string[];
  /** re-check 2 M-b — this run's scratch (the agent's TMPDIR): per chat AND run, wiped at stop. */
  private readonly scratch: string;
  /** re-check 2 M-c — which repo files git does not track (private for the audience gate). */
  private readonly repoPrivacy: RepoPrivacy;

  /** F3 — the agent this bridge spawns (default Claude). */
  private readonly agent: AgentDescriptor;
  /**
   * F3 — from `initialize`: whether the agent can load a persisted session at all. A promise,
   * because `ensureStarted` lets a second caller through once `conn` exists — before the
   * handshake has answered — so a session may be established while `initialize` is in flight.
   */
  private canLoadSession: Promise<boolean> = Promise.resolve(false);
  /**
   * B4 — from `initialize`: the agent takes a client system prompt on session/new and session/load
   * (`agentCapabilities.sessionCapabilities.systemPrompt`, codex-acp). Else the studio brief rides
   * the first prompt of each new session as a preamble (`briefPending`). Claude never uses either:
   * its brief rides `_meta` (newSessionParams).
   */
  private canSystemPrompt: Promise<boolean> = Promise.resolve(false);
  /** B4 — new sessions whose first prompt still owes the studio-brief preamble. */
  private readonly briefPending = new Set<string>();
  /** B3 rule 13 — why the running turn ended on a Maude refusal ("Codex stopped: …"), if it did. */
  private turnRefusal: string | null = null;
  /** B3 rule 12 — the tripwire fired once; everything after is teardown. */
  private violated = false;
  /** Review S1 — the mode/config pins ran for this session; an agent-side move to a refused value after this ends it. */
  private pinsApplied = false;

  constructor(private readonly opts: AcpBridgeOptions) {
    this.agent = opts.agent ?? CLAUDE;
    this.scopeRoot = pinScopeRoot(opts.repoRoot);
    const instance = randomBytes(6).toString('hex');
    this.scratch = chatScratchDir(opts.repoRoot, opts.chatId, instance);
    this.readRoots = opts.readBoundary
      ? [...opts.readBoundary]
      : sessionReadRoots(
          opts.repoRoot,
          opts.plugins,
          opts.designRoot ?? join(opts.repoRoot, '.design'),
          opts.chatId,
          instance
        );
    const tmp = this.tmpSpellings([this.scratch]);
    this.ownRoots = this.readRoots.filter((r) => !tmp.some((t) => r === t || isInsideRoot(r, t)));
    this.repoPrivacy = createRepoPrivacy(opts.repoRoot);
    this.assetsRoots = assetsRootsFor(
      opts.repoRoot,
      opts.designRoot ?? join(opts.repoRoot, '.design')
    );
    const design = resolve(opts.repoRoot, opts.designRoot ?? '.design');
    const designReal = resolveRealPath(design, opts.repoRoot);
    this.designRoots = designReal === design ? [design] : [design, designReal];
  }

  /** re-check 2 M-b — this run's scratch folder (its agent's TMPDIR). */
  get scratchDir(): string {
    return this.scratch;
  }

  /** Each temp root as named and as it resolves (`/tmp` is `/private/tmp` on macOS). */
  private tmpSpellings(roots: readonly string[]): string[] {
    const out = new Set<string>();
    for (const r of roots) for (const s of [r, resolveRealPath(r, r)]) out.add(s);
    return [...out];
  }

  /** re-check 2 M-b — Claude Code's temp folder of the session asking (its id names the folder). */
  private sessionTmpRoots(sessionId: unknown): string[] {
    return this.tmpSpellings(
      claudeCodeTmpFor(this.opts.repoRoot, typeof sessionId === 'string' ? sessionId : undefined)
    );
  }

  /**
   * P8 c7 — the person's "AI may" switches (`null` = the frame carried no news: keep what we have).
   * Takes effect at once for every permission request that reaches the bridge, and for the CLI-side
   * deny rules at the chat's next turn (`sessionFor` re-establishes a session spawned with another state).
   */
  setMay(may: AiMay | null): void {
    if (may) this.may = { assets: may.assets !== false, web: may.web !== false };
  }

  /** The current "AI may" state (read-only snapshot) — tests + diagnostics. */
  get aiMay(): AiMay {
    return { ...this.may };
  }

  /** The pinned write-scope root (read-only) — exposed for tests + diagnostics. */
  get writeScopeRoot(): string {
    return this.scopeRoot;
  }

  /** The last-advertised mode roster + current mode (read-only snapshot). */
  get modes(): SessionModeState | null {
    return this.visibleModes();
  }

  /** F3 — which agent this bridge runs (the `caps` frame names it). */
  get agentInfo(): AgentInfo {
    return agentInfoOf(this.agent);
  }

  /**
   * B3 — who an error came from, for a non-Claude agent ("Codex reported: …", with the vendor's
   * status page). Null for Claude: its errors read as they always have.
   */
  get agentAttribution(): { id: string; label: string; vendor: string; statusUrl?: string } | null {
    const d = this.agent;
    if (d.policy === 'claude-meta') return null;
    return {
      id: d.id,
      label: d.label,
      vendor: d.vendor,
      ...(d.statusUrl ? { statusUrl: d.statusUrl } : {}),
    };
  }

  /** F3 (rule 10) — true when the descriptor refuses `modeId` (the panel says why). */
  refusesMode(modeId: string): boolean {
    return isRefusedMode(this.agent, modeId);
  }

  /**
   * S1 — true when the descriptor refuses `value` for config option `configId`: a refused mode
   * through the `mode` option (rule 10), or a value outside a `pinConfig` allowlist (Copilot's
   * `allow_all`).
   */
  refusesConfig(configId: string, value: string | boolean): boolean {
    if (configId === 'mode' && typeof value === 'string' && this.refusesMode(value)) return true;
    return isRefusedConfigValue(this.agent, configId, value);
  }

  /** The roster the panel may offer: a refused mode is never listed (rule 10). */
  private visibleModes(): SessionModeState | null {
    const m = this.lastModes;
    if (!m || !this.agent.enforcement?.pinMode) return m;
    return { ...m, availableModes: m.availableModes.filter((x) => !this.refusesMode(x.id)) };
  }

  /**
   * The config options the panel may offer: a refused mode leaves the `mode` select too, a refused
   * value leaves a pinned option's select (grouped or flat), and a pinned BOOLEAN option whose `true`
   * is refused is not listed at all (S1: Copilot's `allow_all`).
   */
  private visibleConfigOptions(): SessionConfigOption[] {
    const e = this.agent.enforcement;
    if (!e?.pinMode && !e?.pinConfig) return this.lastConfigOptions;
    const keep = (id: string, x: { value?: unknown }) =>
      typeof x.value !== 'string' || !this.refusesConfig(id, x.value);
    const out: SessionConfigOption[] = [];
    for (const o of this.lastConfigOptions) {
      if (o.type === 'boolean') {
        if (!this.refusesConfig(o.id, true)) out.push(o);
        continue;
      }
      if (o.type !== 'select' || !Array.isArray(o.options)) {
        out.push(o);
        continue;
      }
      const options = (o.options as Array<{ value?: unknown; options?: unknown }>)
        .map((x) =>
          Array.isArray(x.options)
            ? {
                ...x,
                options: (x.options as Array<{ value?: unknown }>).filter((y) => keep(o.id, y)),
              }
            : x
        )
        .filter((x) => (Array.isArray(x.options) ? x.options.length > 0 : keep(o.id, x)));
      out.push({ ...o, options } as SessionConfigOption);
    }
    return out;
  }

  private emitCaps(): void {
    this.opts.onCaps?.(this.visibleModes(), this.visibleConfigOptions());
  }

  /** The last-advertised generic config-option set (read-only snapshot). */
  get configOptions(): SessionConfigOption[] {
    return this.visibleConfigOptions();
  }

  /** The last-seen usage snapshot (read-only), or null before the first `usage_update`. */
  get usage(): BridgeUsage | null {
    return this.lastUsage;
  }

  /**
   * feature-acp-turn-notifications Task 2 — count of permission + elicitation
   * requests currently awaiting a human decision. `> 0` is the `awaiting-input`
   * signal: the turn is technically still in-flight, but blocked on the user,
   * not on the model — the case `PERMISSION_TIMEOUT_MS` exists to fail closed
   * on if nobody is told in time.
   */
  get awaitingInputCount(): number {
    return this.pendingPermissions.size + this.pendingElicitations.size;
  }

  /** Issue #177 — the background tasks running now (subagents, background commands). */
  get backgroundTasks(): BackgroundTask[] {
    return this.background;
  }

  /** The session id of the most recent prompt (for the `connected` frame). */
  get sessionId(): string | null {
    return this.currentSession;
  }

  get connected(): boolean {
    return this.conn !== null && this.proc !== null;
  }

  setTranscriptPath(path: string | null): void {
    if (path === this.transcriptPath) return;
    this.transcriptPath = path;
    // Re-seed the seam's counter from what is already on disk, so a bridge that
    // resumes a chat from a PRIOR process lifetime continues that transcript's
    // numbering instead of restarting at 1 and colliding with lines the client
    // already hydrated. Counted the same way `chatTranscriptSeq` counts (raw
    // non-empty lines) — the two must not disagree or the seam desyncs.
    this.transcriptLines = path ? countTranscriptLines(path) : 0;
  }

  setSessionStorePath(path: string | null): void {
    this.sessionStorePath = path;
  }

  /**
   * The user's current model/effort/mode picks (dynamic option ids/values —
   * sourced from a PRIOR session's advertised `configOptions`/`modes`, never
   * a hardcoded list). Stored, not applied immediately: `establishSession`
   * live-applies them once, best-effort, right after the next session comes
   * up (create OR resume) — see `applyDesiredConfigOnce`. Does NOT touch a
   * session that's already established; use `setMode`/`setConfigOption` for
   * a live mid-chat change.
   */
  setConfig(model: string | null, effort: string | null, modeId: string | null = null): void {
    this.desiredModel = model || null;
    this.desiredEffort = effort || null;
    this.desiredModeId = modeId || null;
  }

  /**
   * Live-set the session mode for `chatId` (Task A2/A4 — driven by a
   * `set-mode` WS frame). Establishes the session first if none exists yet,
   * so the picker works before the first prompt. The caller (index.ts)
   * validates `modeId` against `this.modes` before invoking this.
   */
  async setMode(chatId: string, modeId: string): Promise<void> {
    if (this.refusesMode(modeId)) throw new ModeRefusedError(modeId, this.agent.label);
    await this.ensureStarted();
    const sessionId = await this.sessionFor(chatId);
    if (!this.conn) throw new Error('ACP adapter not ready');
    await this.conn.setSessionMode({ sessionId, modeId });
  }

  /**
   * Live-set one config option (model/effort/fast/…) for `chatId`. The
   * response echoes the FULL refreshed option set (a model switch can add/
   * remove the effort option, for instance) — fed back through `onCaps` so
   * every listener sees the side effects, not just the option that changed.
   */
  async setConfigOption(chatId: string, configId: string, value: string): Promise<void> {
    if (this.refusesConfig(configId, value)) {
      throw new ModeRefusedError(value, this.agent.label);
    }
    await this.ensureStarted();
    const sessionId = await this.sessionFor(chatId);
    if (!this.conn) throw new Error('ACP adapter not ready');
    const response = await this.conn.setSessionConfigOption({ sessionId, configId, value });
    this.lastConfigOptions = response.configOptions;
    this.emitCaps();
  }

  /** True when `value` is currently offered for the select-type option `configId`. */
  private optionOffers(configId: string, value: string): boolean {
    const opt = this.lastConfigOptions.find((o) => o.id === configId);
    if (opt?.type !== 'select') return false;
    return flattenSelectOptions(opt.options).some((o) => o.value === value);
  }

  /**
   * Reflect the user's persisted model/effort/mode picks onto a FRESHLY
   * established session (Task A3) — replaces the old env-at-spawn + respawn
   * dance with live `setSessionConfigOption`/`setSessionMode` calls, none of
   * which tear down the running `claude` subprocess. Best-effort and ordered:
   * model first (switching it can change which OTHER options — e.g. effort —
   * are even offered), then effort, then mode. A pick that isn't advertised
   * (e.g. an effort level unsupported by the model claude resolved to) is
   * silently skipped, leaving the session's own default in place.
   */
  /**
   * F3 (rule 10) — a descriptor that pins a mode gets it right after session/new or load, when the
   * session reports another one. A pin the agent refuses ends the session start: a bridge-enforced
   * agent in an unpinned mode (Codex `agent`: Guardian auto-review) is not a session to run.
   */
  private async pinModeOnce(sessionId: string): Promise<void> {
    const pin = this.agent.enforcement?.pinMode;
    if (!pin || !this.conn) return;
    if (this.lastModes?.currentModeId === pin.modeId) return;
    await this.conn.setSessionMode({ sessionId, modeId: pin.modeId });
    this.lastModes = this.lastModes
      ? { ...this.lastModes, currentModeId: pin.modeId }
      : { currentModeId: pin.modeId, availableModes: [] };
  }

  /**
   * S1 — the `pinConfig` counterpart of pinModeOnce: a session that starts on a refused value of a
   * pinned option (Copilot `allow_all` on) is moved to the first allowed value. A move the agent
   * refuses ends the session start, like a refused mode pin.
   */
  private async pinConfigOnce(sessionId: string): Promise<void> {
    const pins = this.agent.enforcement?.pinConfig;
    if (!pins || !this.conn) return;
    for (const [configId, pin] of Object.entries(pins)) {
      const o = this.lastConfigOptions.find((x) => x.id === configId);
      if (!o || !this.refusesConfig(configId, o.currentValue)) continue;
      const res =
        o.type === 'boolean'
          ? await this.conn.setSessionConfigOption({
              sessionId,
              configId,
              type: 'boolean',
              value: pin.allow[0] === 'true' || pin.allow[0] === 'on',
            })
          : await this.conn.setSessionConfigOption({ sessionId, configId, value: pin.allow[0] });
      this.lastConfigOptions = res.configOptions;
      const now = this.lastConfigOptions.find((x) => x.id === configId);
      if (now && this.refusesConfig(configId, now.currentValue)) {
        throw new ModeRefusedError(String(now.currentValue), this.agent.label);
      }
    }
  }

  private async applyDesiredConfigOnce(sessionId: string): Promise<void> {
    if (!this.conn) return;
    try {
      if (this.desiredModel && this.optionOffers('model', this.desiredModel)) {
        const res = await this.conn.setSessionConfigOption({
          sessionId,
          configId: 'model',
          value: this.desiredModel,
        });
        this.lastConfigOptions = res.configOptions;
      }
      if (this.desiredEffort && this.optionOffers('effort', this.desiredEffort)) {
        const res = await this.conn.setSessionConfigOption({
          sessionId,
          configId: 'effort',
          value: this.desiredEffort,
        });
        this.lastConfigOptions = res.configOptions;
      }
      if (
        this.desiredModeId &&
        !this.refusesMode(this.desiredModeId) &&
        this.lastModes?.availableModes.some((m) => m.id === this.desiredModeId)
      ) {
        await this.conn.setSessionMode({ sessionId, modeId: this.desiredModeId });
      }
    } catch {
      /* best-effort — a stale/unsupported persisted pick just leaves the session default */
    }
  }

  /** Spawn + handshake exactly once; concurrent callers share the same promise.
   *
   * issue-82 follow-up (ethical-hacker finding on the fix itself) — once a
   * bridge has been `stop()`'d, refuse to resurrect it rather than silently
   * respawning. `stop()` is currently ONLY reached via `reap()` (which also
   * deletes the bridge from `index.ts`'s map, so a fresh `AcpBridge` — with
   * `stopped` correctly false — is created for the next turn) OR via THIS
   * file's own cancel()-escalation path (`cancel()` calling `stop()` when a
   * turn doesn't end in time), which does NOT go through `reap()` and leaves
   * the SAME, now-permanently-`stopped` instance live in that map. Without
   * this guard, a merely-slow (not malicious) turn that just misses
   * `CANCEL_ESCALATION_MS` would respawn a working-looking subprocess whose
   * `requestPermission`/`unstable_createElicitation` handlers silently
   * auto-deny forever (the `stopped` check in both) — a hard-to-diagnose,
   * silent regression of the permission gate with no visible error. Throwing
   * here instead surfaces a clear, actionable error through the SAME
   * try/catch every caller already has (`handlePrompt` etc.), so the failure
   * is loud, not silent — the user is prompted to start a new chat, whose
   * `getOrCreateEntry` makes a brand-new bridge with `stopped` unset. */
  async ensureStarted(): Promise<void> {
    if (this.stopped) {
      throw new Error(
        'This AI editing session was stopped and cannot be reused — start a new chat.'
      );
    }
    if (this.conn) return;
    if (!this.starting) {
      this.starting = this.start().finally(() => {
        this.starting = null;
      });
    }
    return this.starting;
  }

  /**
   * Get-or-create the ACP session for a chat id (one claude context per chat).
   * `warm` and `prompt` can both reach this for the same chat close together
   * (composer autocomplete warm-up racing the user hitting send) — a second
   * concurrent call for the same chatId shares the FIRST call's in-flight
   * promise (mirrors `ensureStarted`'s `this.starting` pattern) rather than
   * re-entering resume/create and stomping the single shared `replaying` flag.
   */
  private async sessionFor(chatId: string): Promise<string> {
    const existing = this.sessions.get(chatId);
    // P8 c7 — a session spawned under another "AI may" state carries stale deny rules. Re-establish it
    // (close + load, same id: the chat keeps its history) — but never under a running turn, which the
    // close would kill; that turn keeps the live gate and the next ask picks the change up.
    if (
      existing &&
      (this.sessionMay.get(existing) === this.spawnKey(this.may, this.audienceGatedNow()) ||
        this.pendingTurns.size > 0)
    ) {
      return existing;
    }
    const inFlight = this.sessionPromises.get(chatId);
    if (inFlight) return inFlight;

    const promise = (
      existing
        ? this.agent.policy === 'claude-meta'
          ? this.reestablishForMay(chatId, existing)
          : this.restartForMay(chatId, existing)
        : this.establishSession(chatId)
    ).finally(() => {
      this.sessionPromises.delete(chatId);
    });
    this.sessionPromises.set(chatId, promise);
    return promise;
  }

  /**
   * Resumes a session persisted from a PRIOR app/dev-server lifetime (the
   * cross-restart memory gap tracked in DDR-125) via the adapter's `loadSession`
   * before falling back to a brand-new `newSession` — either because this chat
   * has never had a session, or because the resume attempt failed (e.g. the
   * underlying claude session was pruned, `claude` was reinstalled, or the
   * adapter's response never arrives — `loadSession` is time-boxed so a dead
   * transport can't wedge `replaying` true forever and silently black-hole
   * every future turn on this bridge).
   */
  /**
   * P8 c7 — the "AI may" switches changed since `sessionId` was spawned. The adapter's `loadSession` hands
   * back an already-open session as it is (getOrCreateSession), so the session is CLOSED first and then
   * loaded again with the current deny rules. A close the adapter refuses must not leave the stale
   * session running: the chat then starts a fresh session instead (its history stays in the transcript).
   */
  private async reestablishForMay(chatId: string, sessionId: string): Promise<string> {
    const conn = this.conn;
    if (!conn) throw new Error('ACP adapter not started');
    let closed = false;
    try {
      const r = await withTimeout(conn.closeSession({ sessionId }), LOAD_SESSION_TIMEOUT_MS);
      closed = r !== TIMED_OUT;
    } catch {
      closed = false;
    }
    this.sessions.delete(chatId);
    this.sessionMay.delete(sessionId);
    this.sessionGatedRules.delete(sessionId);
    if (!closed) {
      await this.appendTranscript({ role: 'bootstrap', kind: 'may-refresh-new-session' });
    }
    return this.establishSession(chatId, closed && !this.opts.neverResume ? sessionId : null);
  }

  /**
   * B3 (F3 hand-back) — an agent that is not Claude carries the "AI may" switches in its LAUNCH
   * policy (Codex's network/permission profile, opencode's permission block, MAUDE_NO_EGRESS): env
   * at spawn, which no session call can change. A switch change therefore restarts the agent
   * process with the new policy and resumes the chat's session through `loadSession` when the agent
   * can; otherwise it starts a new session and says so in one line (the history stays in the chat).
   * Only between turns (`sessionFor` never comes here under a running one).
   */
  private async restartForMay(chatId: string, sessionId: string): Promise<string> {
    const proc = this.proc;
    this.conn = null;
    this.proc = null;
    try {
      proc?.kill();
    } catch {
      /* already gone */
    }
    this.denyAllPendingPermissions();
    this.sessions.clear();
    this.sessionMay.clear();
    this.sessionGatedRules.clear();
    this.briefPending.clear();
    await this.ensureStarted();
    const canLoad = this.opts.neverResume ? false : await this.canLoadSession;
    const next = await this.establishSession(chatId, canLoad ? sessionId : null);
    if (next !== sessionId) {
      await this.appendTranscript({ role: 'bootstrap', kind: 'may-restart-new-session' });
      this.opts.onNote?.({
        kind: 'may-restart-new-session',
        message: `${this.agent.label} restarted with the new "AI may" settings in a new session: it no longer sees the earlier messages of this chat.`,
      });
    }
    return next;
  }

  /** `resume`: undefined → the id persisted for this chat; null → never resume (a fresh session). */
  private async establishSession(chatId: string, resume?: string | null): Promise<string> {
    if (!this.conn) throw new Error('ACP adapter not started');

    // S8.10 — a run with its own write scope auto-approves only its own maude verbs (fail closed:
    // a getter that throws is a scoped run too).
    let scoped: readonly string[] | null = null;
    try {
      scoped = this.opts.writeOnlyRoots?.() ?? null;
    } catch {
      scoped = [];
    }
    const may = { ...this.may };
    const gated = this.audienceGatedNow();
    const params = newSessionParamsFor(
      this.agent,
      this.opts.repoRoot,
      this.opts.studioBrief,
      this.opts.plugins,
      {
        readRoots: this.readRoots,
        onlyVerbs: scoped === null ? null : HANDOFF_RUN_VERBS,
        may,
        assetsRoots: this.assetsRoots,
        credentials: this.credentialPaths,
        audienceGated: gated,
      }
    );
    // B4 — a non-Claude agent that takes a client system prompt gets the studio brief there, on
    // session/new and session/load alike (codex-acp: `systemPrompt: {mode, content}`).
    const briefInPrompt =
      this.agent.policy !== 'claude-meta' &&
      !!this.opts.studioBrief &&
      (await this.canSystemPrompt);
    const sessionParams = briefInPrompt
      ? {
          ...params,
          systemPrompt: {
            mode: 'append',
            content: [{ type: 'text', text: this.opts.studioBrief as string }],
          },
        }
      : params;
    const persistedId = this.opts.neverResume
      ? null
      : resume === undefined
        ? await this.readPersistedSessionId()
        : resume;
    let sessionId: string | undefined;
    let modes: SessionModeState | null | undefined;
    let configOptions: SessionConfigOption[] | null | undefined;
    // F3 — an agent that did not advertise `loadSession` would never answer it: go straight to a
    // new session instead of waiting LOAD_SESSION_TIMEOUT_MS for nothing.
    const canLoad = persistedId ? await this.canLoadSession : false;
    if (persistedId && !canLoad) {
      await this.appendTranscript({ role: 'bootstrap', kind: 'resume-unsupported' });
    }
    if (persistedId && canLoad) {
      try {
        this.replaying = true;
        const result = await withTimeout(
          this.conn.loadSession({ ...sessionParams, sessionId: persistedId }),
          LOAD_SESSION_TIMEOUT_MS
        );
        if (result === TIMED_OUT) {
          throw new Error(`loadSession timed out after ${LOAD_SESSION_TIMEOUT_MS}ms`);
        }
        this.sessions.set(chatId, persistedId);
        sessionId = persistedId;
        modes = result.modes;
        configOptions = result.configOptions;
      } catch (err) {
        await this.appendTranscript({
          role: 'bootstrap',
          kind: 'resume-failed',
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        this.replaying = false;
      }
    }

    if (sessionId === undefined) {
      const created = await this.conn.newSession(sessionParams);
      this.sessions.set(chatId, created.sessionId);
      // B4 — otherwise the brief rides this new session's first prompt (a loaded one already has it).
      if (this.agent.policy !== 'claude-meta' && this.opts.studioBrief && !briefInPrompt) {
        this.briefPending.add(created.sessionId);
      }
      await this.writePersistedSessionId(created.sessionId);
      sessionId = created.sessionId;
      modes = created.modes;
      configOptions = created.configOptions;
    }
    // The session exists and has taken no prompt: the vendor CLI under the adapter is up, no tool call is.
    this.engineReady();

    // Capture + apply + broadcast caps AFTER the resume-replay window closes
    // (`this.replaying` back to false) — the initial state here is the real,
    // current session state (the RPC response), never replayed history, but
    // we still sequence it after the try/finally so nothing fires while a
    // resume is nominally in flight.
    this.sessionMay.set(sessionId, this.spawnKey(may, gated));
    this.sessionGatedRules.set(
      sessionId,
      new Set(
        sessionAllowedTools({
          onlyVerbs: scoped === null ? null : HANDOFF_RUN_VERBS,
          may,
          audienceGated: gated,
        }).dropped
      )
    );
    this.pinsApplied = false; // a new or resumed session: its pins run again below
    this.lastModes = modes ?? null;
    this.lastConfigOptions = configOptions ?? [];
    await this.pinModeOnce(sessionId);
    await this.pinConfigOnce(sessionId);
    this.pinsApplied = true;
    await this.applyDesiredConfigOnce(sessionId);
    this.emitCaps();
    return sessionId;
  }

  /** Read the sessionId persisted for this chat by a prior bridge lifetime.
   *  Null when there's no sidecar wired (e.g. warm-up before any prompt), the
   *  file doesn't exist yet (first-ever turn), it's unreadable/corrupt, or its
   *  `sessionId` doesn't look like a real one (defense-in-depth — this file's
   *  directory is per-machine/gitignored per DDR-115, but a cloned repo could
   *  still ship a tracked file there, so bound what we'll forward into the
   *  privileged `loadSession` ACP call rather than trusting its shape blindly). */
  private async readPersistedSessionId(): Promise<string | null> {
    if (!this.sessionStorePath) return null;
    try {
      const raw = await readFile(this.sessionStorePath, 'utf8');
      const data = JSON.parse(raw) as { sessionId?: unknown };
      const id = data.sessionId;
      return typeof id === 'string' && VALID_SESSION_ID.test(id) ? id : null;
    } catch {
      return null;
    }
  }

  /** Persist a freshly-created sessionId so the NEXT bridge lifetime (app
   *  restart, dev-server restart) can resume this chat instead of starting
   *  fresh. Best-effort, like `appendTranscript` — a failed write just means
   *  the next restart falls back to a new session. */
  private async writePersistedSessionId(sessionId: string): Promise<void> {
    if (!this.sessionStorePath || this.opts.neverResume) return;
    try {
      await mkdir(dirname(this.sessionStorePath), { recursive: true });
      await writeFile(this.sessionStorePath, JSON.stringify({ sessionId, updatedAt: Date.now() }));
    } catch {
      /* best-effort — see doc comment above */
    }
  }

  /**
   * F3 — the agent's argv and its whole env, built once (acp/agents/spawn.ts). Claude's errors and
   * its spawn are exactly as before the descriptor existed; another agent's name its label.
   */
  private spawnPlan(): { cmd: string[]; env: Record<string, string> } {
    const d = this.agent;
    let adapterEntry: string | undefined;
    let agentBin: string;
    if (d.id === CLAUDE.id) {
      adapterEntry = resolveAdapterEntry() ?? undefined;
      if (!adapterEntry) {
        throw new Error('The Claude agent bridge is not installed in this build.');
      }
      const claudePath = resolveClaudePath();
      if (!claudePath) {
        throw new Error("Claude Code isn't connected — run `claude` in a terminal and `/login`.");
      }
      // #148 — a Windows npm `claude.cmd` shim can't be spawned by Node without a shell.
      const agentClaude = resolveAgentClaudeExecutable(claudePath);
      if (!agentClaude) {
        throw new Error(
          'Claude Code is installed as an npm `claude.cmd` shim the chat cannot start — reinstall it with the native installer.'
        );
      }
      // DDR-123 guardrail #2 — pin the adapter to the user's OWN `claude` CLI
      // (CLAUDE_CODE_EXECUTABLE, the descriptor's agentBinEnv). Without it the adapter falls back
      // to the ~210 MB native binary of @anthropic-ai/claude-agent-sdk, which the desktop bundle
      // deliberately does not stage (stage-resources.mjs) — and the turn would leave the user's
      // subscription.
      agentBin = agentClaude;
    } else {
      if (d.launch.kind === 'adapter-js') {
        adapterEntry = resolveAdapterEntry(d.launch) ?? undefined;
        if (!adapterEntry) {
          throw new Error(`The ${d.label} agent bridge is not installed in this build.`);
        }
      }
      const bin = this.opts.agentBin;
      if (!bin || !existsSync(bin)) {
        throw new Error(`${d.label} isn't installed on this Mac — connect it in Settings.`);
      }
      agentBin = bin;
    }
    if (d.policy === 'bridge-enforced' && !d.enforcement) {
      throw new Error(`${d.label} has no Maude policy to run under.`);
    }

    // Model + effort are no longer env-at-spawn (Task A3) — `applyDesiredConfigOnce` live-applies
    // the persisted picks once the session exists. No respawn on a config change.
    // V2-8.9 re-check 2 H-a — a ports getter that throws hands the helpers none (fail closed).
    let ownPorts: readonly number[] = [];
    try {
      ownPorts = this.opts.ownPorts?.() ?? [];
    } catch {
      ownPorts = [];
    }
    const plan = agentSpawn({
      descriptor: d,
      // DDR-123 guardrail #1 — strip ANTHROPIC_API_KEY (and every other vendor's key, rule 14) so
      // the child stays on the user's own sign-in. This is the whole compliance story; do not
      // weaken it. The shell's per-spawn secrets (MAUDE_TOKEN_* …) go with it (V2-3.6 M4).
      scrubbed: scrubAgentEnv(process.env, d.envAllow),
      agentBin,
      adapterEntry,
      // RCA-G1 — a runnable JS runtime; on a node/bun-less machine our own compiled self, which
      // must run with BUN_BE_BUN=1 (else the handshake below never completes → "Working…").
      runtime: d.launch.kind === 'adapter-js' ? resolveAgentRuntime() : undefined,
      policyCtx: this.policyCtx(agentBin),
      actor: {
        sessionRoot: this.opts.repoRoot,
        readRoots: this.readRoots,
        ownPorts,
        // V2-8.9 M2 — owner-only, never through a planted link; a failure leaves TMPDIR alone.
        tmpdir: ensureChatScratch(this.scratch) ? this.scratch : null,
        grantsFile: this.opts.grantsFile,
      },
      // S11.13 — Settings › Advanced › teams (prefs.json experimentalTeams), read at each spawn.
      teams: readUiPrefs().experimentalTeams === true,
      chatId: this.opts.chatId,
      delimiter,
    });
    // E2E only (scripts/acp-e2e-local.ts) — a loopback scripted model for a non-Claude agent; a
    // release build ignores the switch (acp/agents/e2e-model.ts).
    applyE2eAgentModel(d, plan.env);
    return plan;
  }

  /** A getter the caller passes in, read now; a throw is `fallback` (each call site picks the safe side). */
  private live<T>(get: (() => T) | undefined, fallback: T): T {
    try {
      return get ? get() : fallback;
    } catch {
      return fallback;
    }
  }

  /**
   * B3 — one `session/request_permission` of an agent that is not Claude, end to end, through the
   * gate (acp/policy/gate-types.ts). It never falls through to the Claude-shaped gates below, which
   * key on Claude tool names this agent does not send.
   *   • refuse → the request's `reject_once` (else `cancelled`), no card; with `rejectEndsTurn` the
   *     turn ends with the refusal notice (rule 13).
   *   • allow  → granted once, after the audience hold (H1): a write is checked like Claude's
   *     in-project write, a `maude design` writer verb like Claude's Bash one; a read carries
   *     nothing anywhere and passes.
   *   • ask    → the person's card with only `allow_once` / `reject_once` (rule 9); the answer goes
   *     back through the gate, which remembers an approval for the tripwire.
   * No gate wired, or a gate that throws → refused (fail closed).
   */
  private agentPermission(params: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    const gate = this.opts.permissionGate;
    // The request names its call: the writer-verb hold below finds it by kind even when the agent
    // streamed no tool_call first.
    const tc = params.toolCall as { toolCallId?: unknown; kind?: unknown } | undefined;
    if (typeof tc?.toolCallId === 'string' && !this.toolNames.has(tc.toolCallId)) {
      this.rememberToolName({
        sessionUpdate: 'tool_call',
        toolCallId: tc.toolCallId,
        kind: tc.kind,
      } as unknown as SessionUpdate);
    }
    const refuse = (): Promise<RequestPermissionResponse> => {
      const reject = (params.options ?? []).find((o) => o.kind === 'reject_once');
      return Promise.resolve({
        outcome: reject
          ? { outcome: 'selected', optionId: reject.optionId }
          : { outcome: 'cancelled' },
      });
    };
    if (!gate) return refuse();
    let result: GateResult;
    try {
      result = gate.decide({
        req: params,
        descriptor: this.agent,
        ctx: this.policyCtx(this.opts.agentBin ?? ''),
        state: {
          stopped: this.stopped,
          grantRoots: this.live(this.opts.readRoots, []),
          // S8.10 — a scoped run: a getter that throws is a run scoped to nothing (fail closed);
          // no getter at all is no run scope.
          onlyPaths: this.opts.writeOnlyRoots
            ? this.live<readonly string[] | null>(this.opts.writeOnlyRoots, [])
            : null,
        },
      });
    } catch {
      return refuse();
    }
    if (result.decision === 'reject') {
      this.noteRefusal(gate.refusalNotice(result));
      return Promise.resolve(
        result.optionId
          ? { outcome: { outcome: 'selected', optionId: result.optionId } }
          : { outcome: { outcome: 'cancelled' } }
      );
    }
    const card = (info?: PermissionScopeInfo) =>
      this.askPerson(
        { ...params, options: result.strippedOptions },
        { stripAlways: true, info }
      ).then((res) => {
        const answered = gate.answer(
          result,
          res.outcome.outcome === 'selected' ? res.outcome.optionId : null
        );
        if (!this.grants(answered, result)) this.noteRefusal(gate.cardRefusalNotice());
        return answered;
      });
    if (result.decision === 'ask') {
      return card(
        result.reason === 'write-outside'
          ? {
              outOfProjectWrite: true,
              resolvedPaths: result.shown.paths,
              scopeRoot: this.scopeRoot,
              reason: 'outside',
            }
          : undefined
      );
    }
    // allow_once — the audience hold (H1) before it is granted
    const auto: RequestPermissionResponse = {
      outcome: { outcome: 'selected', optionId: result.optionId as string },
    };
    if (result.reason === 'write-inside') {
      const targets = result.shown.paths.filter((p) => p !== result.shown.cwd);
      // S5.10 — a folder AI may read is never a write path, whichever chat it is attached to.
      // (no getter = no grants; a getter that throws = unknown → the card)
      const readOnly = this.opts.readOnlyRoots ? this.live(this.opts.readOnlyRoots, null) : [];
      if (
        readOnly === null ||
        targets.some((t) => readOnly.some((r) => t === r || isInsideRoot(t, r)))
      ) {
        return card({
          outOfProjectWrite: true,
          resolvedPaths: targets,
          scopeRoot: this.scopeRoot,
          reason: 'read-only-grant',
        });
      }
      const held = this.audienceHold(targets);
      if (!held) return Promise.resolve(auto);
      return held.then((info) => {
        if (this.stopped) return { outcome: { outcome: 'cancelled' } };
        return info ? card(info) : auto;
      });
    }
    if (result.reason === 'shell-auto-verb' || result.reason === 'shell-read-inside') {
      const verb = this.writerVerbHold({ ...params, options: result.strippedOptions });
      if (!verb) return Promise.resolve(auto);
      return verb.then((res) => {
        if (!this.grants(res, result)) this.noteRefusal(gate.cardRefusalNotice());
        return res;
      });
    }
    return Promise.resolve(auto);
  }

  /** True when `res` picked an `allow_once` option the gate offered. */
  private grants(res: RequestPermissionResponse, result: GateResult): boolean {
    if (res.outcome.outcome !== 'selected') return false;
    const id = res.outcome.optionId;
    return result.strippedOptions.some((o) => o.optionId === id && o.kind === 'allow_once');
  }

  /** B3 rule 13 — the first refusal of a turn is the one the panel names. */
  private noteRefusal(notice: string | null): void {
    if (notice && this.turnRefusal === null && this.pendingTurns.size > 0)
      this.turnRefusal = notice;
  }

  /** B3 rule 12 — the launch policy did not hold: end the session, keep the frames, tell the caller. */
  private policyViolated(reason: string): void {
    if (this.violated) return;
    this.violated = true;
    console.error(`[acp-agent:${this.agent.id}] launch policy not enforced: ${reason}`);
    try {
      this.opts.onPolicyViolation?.(reason);
    } finally {
      void this.stop();
    }
  }

  /** F3 — the session scope a launch policy and the bridge gate are built from (PolicyCtx). */
  private policyCtx(agentBin: string): PolicyCtx {
    return {
      scopeRoot: this.scopeRoot,
      readRoots: this.readRoots,
      writeRoots: [this.scopeRoot, this.scratch],
      credentialPaths: this.credentialPaths,
      may: { ...this.may },
      designRoots: this.designRoots,
      agentBin,
    };
  }

  /** Tell the embedder the engine is up and idle (`onEngineReady`); never throws. */
  private engineReady(): void {
    try {
      this.opts.onEngineReady?.();
    } catch {
      /* a record that failed is a sweep that kills nothing below the CLI, never a session that stops */
    }
  }

  /** The adapter's pid while it runs (cloud agent mode's turn-end sweep finds the vendor CLI under it). */
  get adapterPid(): number | null {
    return this.proc?.pid ?? null;
  }

  private async start(): Promise<void> {
    try {
      await this.opts.beforeSpawn?.();
    } catch {
      /* the managed layer is the lock; a failed repair does not stop the session */
    }
    const { cmd, env } = this.spawnPlan();
    const proc = Bun.spawn(cmd, {
      cwd: this.opts.repoRoot,
      windowsHide: true, // #141 — never a console window for the adapter on Windows
      env,
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    this.proc = proc;
    void this.drainStderr(proc);

    // Bun's `proc.stdin` is a FileSink, not a WritableStream — wrap it so
    // ndJsonStream can pipe encoded ACP frames into the child's stdin.
    const toChild = new WritableStream<Uint8Array>({
      write: (chunk) => {
        proc.stdin.write(chunk);
        proc.stdin.flush();
      },
      close: () => {
        try {
          proc.stdin.end();
        } catch {
          /* already gone */
        }
      },
      abort: () => {
        try {
          proc.stdin.end();
        } catch {
          /* already gone */
        }
      },
    });
    const stream = ndJsonStream(toChild, proc.stdout as ReadableStream<Uint8Array>);

    const client: Client = {
      sessionUpdate: (params: SessionNotification) => {
        const u = params.update;
        // feature-acp-write-path-scope — harvest `toolCallId → toolName` BEFORE
        // any early return (in particular before the `replaying` guard below):
        // this is the write gate's only source for the tool name, and it must
        // never be skipped for a reason unrelated to permissions.
        this.rememberToolName(u);
        // V2-8.9 H1 — and what it READ, replayed history included: a resumed session holds it too.
        this.rememberRead(u);
        // The command catalogue is chrome, not chat — surface it to the UI but
        // keep it out of the rendered turn + the persisted transcript.
        if (u.sessionUpdate === 'available_commands_update') {
          this.opts.onCommands?.(u.availableCommands ?? []);
          return;
        }
        // Capability-channel notifications (feature-acp-panel-dynamic-claude-code-
        // capabilities) are chrome too — same treatment as the command catalogue
        // above, deliberately NOT gated by `this.replaying` (mirrors
        // available_commands_update): a resumed session's `loadSession` replay
        // walks prior MESSAGE content only (claude-agent-acp's
        // replaySessionHistory), never re-emits these side-channel notifications,
        // so there is nothing stale to guard against here.
        if (u.sessionUpdate === 'current_mode_update') {
          // Carries only the new currentModeId — merge into the cached roster,
          // never replace it (availableModes doesn't change on a mode switch).
          this.lastModes = this.lastModes
            ? { ...this.lastModes, currentModeId: u.currentModeId }
            : { currentModeId: u.currentModeId, availableModes: [] };
          // Review S1 — the AGENT moved itself to a refused mode (a slash command, a prompt):
          // hiding it from the picker is not enough, end the session like any other breach.
          if (
            this.pinsApplied &&
            this.agent.enforcement?.pinMode &&
            this.refusesMode(u.currentModeId)
          ) {
            this.policyViolated(`switched itself to the refused mode ${u.currentModeId}`);
            return;
          }
          this.emitCaps();
          return;
        }
        if (u.sessionUpdate === 'config_option_update') {
          this.lastConfigOptions = u.configOptions ?? [];
          // Review S1 — an agent-side move to a refused config value (Copilot `allow_all`, a refused
          // mode in the `mode` option) ends the session; the pin is not a picker filter only.
          if (
            this.pinsApplied &&
            (this.agent.enforcement?.pinMode || this.agent.enforcement?.pinConfig)
          ) {
            const bad = this.lastConfigOptions.find(
              (o) =>
                (typeof o.currentValue === 'string' || typeof o.currentValue === 'boolean') &&
                this.refusesConfig(o.id, o.currentValue as string | boolean)
            );
            if (bad) {
              this.policyViolated(`set ${bad.id} to a refused value (${String(bad.currentValue)})`);
              return;
            }
          }
          // The adapter mirrors the current mode as a "mode"-id select option
          // inside configOptions (claude-agent-acp's MODE_CONFIG_ID) but doesn't
          // always pair that with a current_mode_update — e.g. `setSessionMode`
          // itself only emits config_option_update. Cross-derive so the
          // dedicated mode picker (driven off `lastModes`) stays correct either way.
          const modeOpt = this.lastConfigOptions.find((o) => o.id === 'mode');
          if (modeOpt && typeof modeOpt.currentValue === 'string') {
            this.lastModes = this.lastModes
              ? { ...this.lastModes, currentModeId: modeOpt.currentValue }
              : { currentModeId: modeOpt.currentValue, availableModes: [] };
          }
          this.emitCaps();
          return;
        }
        if (u.sessionUpdate === 'session_info_update') {
          this.opts.onSessionInfo?.({ title: u.title, updatedAt: u.updatedAt });
          return;
        }
        if (u.sessionUpdate === 'usage_update') {
          this.lastUsage = {
            used: u.used,
            size: u.size,
            cost: u.cost ?? null,
            rateLimit: u._meta?.['_claude/rateLimit'],
          };
          this.opts.onUsage?.(this.lastUsage);
          return;
        }
        // `loadSession` replays the resumed session's entire prior history back
        // through this SAME callback (claude-agent-acp's replaySessionHistory) to
        // prime its own in-adapter state. That history is already on disk in the
        // transcript and already rendered client-side, so forwarding/re-appending
        // it here would duplicate every message in the panel and the jsonl file.
        if (this.replaying) return;
        // B3 rule 12 — the tripwire: a completed tool call that broke the launch policy ends the
        // session. Evidence, never a gate (the permission request already went through the gate);
        // the frame is still delivered and kept below. Not on replayed history: a resumed session's
        // calls were judged when they ran, and approvals made then are not remembered now.
        let violation: string | null = null;
        if (this.agent.policy !== 'claude-meta' && !this.violated) {
          try {
            const v = this.opts.permissionGate?.observe(
              u,
              this.policyCtx(this.opts.agentBin ?? '')
            );
            if (v?.violated) violation = v.reason;
          } catch {
            /* an observer that throws proves nothing either way */
          }
        }
        // Claim the transcript line FIRST, then hand the same number to both
        // consumers. Deriving it separately in each would let them disagree,
        // which is exactly the desync the seam exists to prevent.
        const seq = ++this.transcriptLines;
        this.opts.onUpdate(u, seq);
        void this.appendTranscript({ role: 'agent', update: u }, seq);
        if (violation) this.policyViolated(violation);
      },
      // V2-8.9 round B A1 — every way this resolves is reported (`onPermissionDecided`): a shell verb's
      // run-stage window reopens only on a grant.
      requestPermission: (params: RequestPermissionRequest): Promise<RequestPermissionResponse> =>
        this.reportDecision(params, (): Promise<RequestPermissionResponse> => {
          // issue-82 / ethical-hacker finding — a message the child had already
          // started writing before `stop()` killed it can still be dispatched
          // in the brief window before the process actually dies. Fail closed
          // immediately rather than register a pending entry a stale client
          // response could later resolve as "allow" against a torn-down session.
          if (this.stopped) return Promise.resolve({ outcome: { outcome: 'cancelled' } });
          // Milestone B (retires DDR-125 F2's blanket auto-approve) — the
          // permission POLICY is now the selected session mode (sourced from
          // Claude Code itself): `bypassPermissions`/`dontAsk` short-circuit
          // adapter-side and never reach here at all; every OTHER mode routes
          // through this real approve/deny gate. `onPermission` stays as a
          // transparency callback (every request, however it resolves);
          // `onPermissionRequest` is the actual UI hook the client answers.
          this.opts.onPermission?.(params);
          // F3 → F5 — an agent that is not Claude goes through the bridge-enforced gate first
          // (acp/policy/enforce.ts); the Claude-shaped gates below key on Claude tool names.
          if (this.agent.policy !== 'claude-meta') return this.agentPermission(params);
          // P8 c7 (decision maude/v2-p8-c7-ai-may-enforced) — an "AI may" switch the person turned off
          // refuses the call here, against the CURRENT state, with no card: the person already said no.
          // Before the write gate, so an off switch is never auto-approved as an in-project write.
          // `reject_once` makes the adapter answer "refused" (the agent moves on) rather than abort.
          {
            const toolCallId = params.toolCall?.toolCallId;
            const name =
              typeof toolCallId === 'string' ? this.toolNames.get(toolCallId) : undefined;
            // V2-8.9 M2 — a credential store, named in a path or a shell command: refused the same way.
            if (
              credentialRefusal(params.toolCall, this.credentialPaths, this.scopeRoot) ||
              mayRefusal(name, params.toolCall, this.may, this.scopeRoot, this.assetsRoots)
            ) {
              const reject = (params.options ?? []).find((o) => o.kind === 'reject_once');
              return Promise.resolve({
                outcome: reject
                  ? { outcome: 'selected', optionId: reject.optionId }
                  : { outcome: 'cancelled' },
              });
            }
          }
          // feature-acp-write-path-scope Task 3 — THE WRITE-PATH GATE. This is the
          // branch that replaces `Edit`/`Write`/`NotebookEdit`'s former presence on
          // MAUDE_DEFAULT_ALLOWED_TOOLS. An in-project write short-circuits here
          // with no pending entry, no client frame and no prompt — byte-for-byte
          // the DDR-184 experience. Everything else falls through to the real gate
          // that already exists; this deliberately does NOT build a parallel path.
          // V2-8.9 round 2 (decision maude/v2-8.9-round2-writer-verbs-audience) — a design-root writer
          // verb the session was spawned without an allow rule for (a hub-linked project): the bridge
          // approves it once, unless the audience check holds it for the person.
          // M2 read boundary (decision maude/v2-michal-m2-read-boundary) — a read inside the project,
          // the bundled plugins, Maude's package, the temp folders or a folder this chat was allowed to
          // read is approved once; any other read is the person's card, without "Always allow" (the
          // adapter would turn it into a session rule no Remove could take back).
          const read = this.classifyRead(params);
          if (read) return read;
          const verb = this.writerVerbHold(params);
          if (verb) return verb;
          const scope = this.classifyWrite(params);
          if (scope.autoApprove) {
            const auto: RequestPermissionResponse = {
              outcome: { outcome: 'selected', optionId: scope.autoApprove },
            };
            // V2-8.9 H1 (decision maude/v2-8.9-lead-h1-audience-aware-write-gate) — an in-project
            // write that would carry a design-root file this chat read to someone who cannot see it
            // (a canvas-scoped hub grantee) is not auto-approved: it becomes the person's card.
            const held = this.audienceHold(scope.targets ?? []);
            if (!held) return Promise.resolve(auto);
            return held.then((info) => {
              if (this.stopped) return { outcome: { outcome: 'cancelled' } };
              return info ? this.askPerson(params, { stripAlways: true, info }) : auto;
            });
          }
          // V2-8.9 L2 — a read-only shell command (cat, head, rg…) on a path outside this chat's read
          // boundary: no "Always allow" — it would become a standing `Bash(cat:*)` rule that reads
          // anywhere, outside the folder consent.
          if (!scope.stripAlways && this.bashReadsOutsideNow(params))
            return this.askPerson(params, { ...scope, stripAlways: true });
          return this.askPerson(params, scope);
        }),
      unstable_createElicitation: (
        params: CreateElicitationRequest
      ): Promise<CreateElicitationResponse> => {
        // issue-82 / ethical-hacker finding — same fail-closed guard as
        // `requestPermission` above, and for the same reason: a message
        // already in flight from the child when `stop()` fires must not
        // register a pending entry a stale client response could resolve.
        if (this.stopped) return Promise.resolve({ action: 'decline' });
        // feature-acp-ask-user-question — mirrors requestPermission's shape
        // exactly. Fires for BOTH `AskUserQuestion` and any MCP-server
        // elicitation (see the plan's Research section) — the toolCallId/
        // session scope is not special-cased to assume it's always the
        // built-in tool.
        //
        // SECURITY (ethical-hacker finding, post-implementation review) — only
        // `form` mode was ever declared in `clientCapabilities` (never `url`),
        // but capability negotiation is advisory, not enforced: a non-compliant
        // adapter or a malicious/buggy MCP server could send `mode:'url'`
        // anyway. Reject it HERE, structurally, rather than trusting the other
        // side to honor what we advertised — `url`-mode has never had client
        // rendering (no code anywhere reads/shows `params.url`), so forwarding
        // it would have produced a bare "message + Submit" card the user could
        // click through with no idea an out-of-band URL flow was actually being
        // confirmed (a confused-consent primitive — see DDR-180).
        if (params.mode !== 'form') {
          return Promise.resolve({ action: 'decline' });
        }
        // SECURITY (ethical-hacker finding) — bound queue depth + schema size
        // BEFORE registering a pending entry or forwarding anything to the
        // client, so a flood or an oversized schema never reaches the
        // renderer at all rather than being handled gracefully once there.
        if (this.pendingElicitations.size >= MAX_PENDING_ELICITATIONS) {
          return Promise.resolve({ action: 'decline' });
        }
        if (!elicitationSchemaWithinBounds(params.requestedSchema)) {
          return Promise.resolve({ action: 'decline' });
        }
        const id = crypto.randomUUID();
        return new Promise<CreateElicitationResponse>((resolve) => {
          const slot = { resolve, timer: undefined as unknown as ReturnType<typeof setTimeout> };
          this.armDecisionDeadline(slot, () => this.resolveElicitation(id, { action: 'decline' }));
          this.pendingElicitations.set(id, slot);
          this.opts.onElicitationRequest?.(id, params);
        });
      },
    };

    // B3 rule 11 — a non-Claude agent is never offered file or terminal access (`fs:false`, no
    // `terminal`), so one asking anyway is a protocol violation: a JSON-RPC error, logged. Claude's
    // client is left exactly as it was.
    if (this.agent.policy !== 'claude-meta') {
      const forbidden = (method: string) => (): never => {
        console.error(`[acp-agent:${this.agent.id}] refused ${method}: not offered to this agent`);
        throw new RequestError(FORBIDDEN_METHOD_ERROR.code, FORBIDDEN_METHOD_ERROR.message, {
          method,
        });
      };
      Object.assign(client, {
        readTextFile: forbidden('fs/read_text_file'),
        writeTextFile: forbidden('fs/write_text_file'),
        createTerminal: forbidden('terminal/create'),
        terminalOutput: forbidden('terminal/output'),
        releaseTerminal: forbidden('terminal/release'),
        waitForTerminalExit: forbidden('terminal/wait_for_exit'),
        killTerminal: forbidden('terminal/kill'),
      });
    }
    const conn = new ClientSideConnection(() => client, stream);
    this.conn = conn;
    let settleLoad: (can: boolean) => void = () => {};
    this.canLoadSession = new Promise<boolean>((r) => {
      settleLoad = r;
    });
    let settleSystemPrompt: (can: boolean) => void = () => {};
    this.canSystemPrompt = new Promise<boolean>((r) => {
      settleSystemPrompt = r;
    });

    // RCA-G1 — bound the handshake. If the spawned "adapter" is actually a
    // mis-launched runtime that never speaks ACP (the exact node-less bug: a
    // compiled sidecar re-run as a server instead of `bun`, before the
    // BUN_BE_BUN fix, or any future runtime regression), `initialize()` never
    // resolves and the panel hangs at "Working…" forever with no error. Time it
    // out, tear down the dead child, and surface a real error the UI can show
    // instead of an infinite spinner. Mirrors the `withTimeout` guard already
    // used for `loadSession`.
    const initResult = await withTimeout(
      conn.initialize({
        protocolVersion: PROTOCOL_VERSION,
        // We don't expose the project filesystem to the agent over ACP — the
        // spawned `claude` already has direct disk access to `cwd`, so advertising
        // fs capabilities here would only duplicate (and widen) that surface.
        // feature-acp-ask-user-question — declares `form` only, never `url`
        // (an agent-chosen URL the user is directed to open is a materially
        // bigger trust surface than a schema-driven form rendered entirely
        // client-side — see the plan's Open decisions). This is also the
        // single client-capability gate that unblocks the built-in
        // `AskUserQuestion` tool AND any connected MCP server's elicitation
        // requests (same wire mechanism, no sub-flag to separate them —
        // acp-agent.js's `disallowedTools` check).
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          elicitation: { form: {} },
        },
      }),
      INITIALIZE_TIMEOUT_MS
    ).catch((err: unknown) => {
      // A handshake that fails must not leave a session start waiting on the answer forever.
      settleLoad(false);
      settleSystemPrompt(false);
      throw err;
    });
    if (initResult === TIMED_OUT) {
      settleLoad(false);
      settleSystemPrompt(false);
      this.conn = null;
      try {
        proc.kill();
      } catch {
        /* already gone */
      }
      this.proc = null;
      throw new Error(
        `AI editing couldn't start: the agent runtime didn't respond within ${INITIALIZE_TIMEOUT_MS / 1000}s. ` +
          (this.agent.id === CLAUDE.id
            ? `Check that Claude Code is installed and signed in (Help ▸ Check AI editing readiness).`
            : `Check that ${this.agent.label} is installed and signed in.`)
      );
    }
    // F3 — resume only an agent that said it can (`loadSession`); others start a new session.
    settleLoad(initResult.agentCapabilities?.loadSession === true);
    // B4 — `sessionCapabilities.systemPrompt` (an ACP draft codex-acp ships; not in this SDK's types).
    const sessionCaps = (
      initResult.agentCapabilities as { sessionCapabilities?: unknown } | undefined
    )?.sessionCapabilities as { systemPrompt?: unknown } | null | undefined;
    settleSystemPrompt(!!sessionCaps?.systemPrompt && typeof sessionCaps.systemPrompt === 'object');
    this.engineReady();
    // Sessions are created lazily per chat (sessionFor) — not here.
  }

  /** Send a user turn for `chatId` and resolve when it completes. */
  async prompt(
    text: string,
    chatId: string,
    /**
     * Task 2.9 (S1 A-S4) — context this turn carries BESIDE the person's words: the provenance block
     * for files a cloud agent session wrote (`cloud-agent-provenance.ts`). It rides as its own text
     * block after the message, and the transcript records it as a `bootstrap` entry: invisible to the
     * panel, not to the audit.
     */
    extra?: { provenance?: string | null }
  ): Promise<{ stopReason: PromptResponse['stopReason']; refusal?: string }> {
    await this.ensureStarted();
    if (!this.conn) throw new Error('ACP adapter not ready');
    const sessionId = await this.sessionFor(chatId);
    // B3 — read the connection AFTER the session: an "AI may" restart of a non-Claude agent
    // (`restartForMay`) replaced it while the session was being re-established.
    const conn = this.conn as ClientSideConnection | null;
    if (!conn) throw new Error('ACP adapter not ready');
    this.currentSession = sessionId;

    // Audit record (feature-acp-context-hardening, BREAKER guard): the brief
    // steers an auto-approving agent, so invisible-to-user must not mean
    // invisible-to-transcript. Logged on the session's FIRST real turn (the
    // first turn it could steer — warmUp has no transcript path yet); UI
    // renderers skip role:'bootstrap'.
    if (this.opts.studioBrief && !this.briefLogged.has(sessionId)) {
      this.briefLogged.add(sessionId);
      await this.appendTranscript({ role: 'bootstrap', text: this.opts.studioBrief });
      // DDR-143 — the session-scoped plugin auto-load silently changes the
      // available command/tool surface, so record exactly which plugins were
      // injected. Invisible-to-user must not mean invisible-to-audit for an
      // auto-approving (F2) agent — same discipline as the brief above.
      if (this.opts.plugins?.length) {
        await this.appendTranscript({
          role: 'bootstrap',
          kind: 'plugins-autoloaded',
          plugins: this.opts.plugins.map((p) => p.path),
        });
      }
    }
    await this.appendTranscript({ role: 'user', text });
    const provenance = extra?.provenance?.trim() || null;
    if (provenance) {
      await this.appendTranscript({
        role: 'bootstrap',
        kind: 'cloud-agent-provenance',
        text: provenance,
      });
    }

    // issue-82 — race the real adapter response against a forced rejection
    // `cancel()`/`stop()` can trigger. `turn.settled` resolves the moment the
    // RACE ITSELF is decided (security-auditor finding: resolving it only
    // after the transcript-append below would let a slow disk write
    // masquerade as a still-hanging turn and trigger a needless escalation
    // even though the real response already won) — the append is bookkeeping
    // on an already-settled outcome, not part of what `cancel()` waits on.
    let resolveSettled!: () => void;
    const settled = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });
    const turn: { reject: (err: Error) => void; settled: Promise<void> } = {
      reject: () => {}, // replaced synchronously below before this can matter
      settled,
    };
    const forced = new Promise<never>((_, reject) => {
      turn.reject = reject;
    });
    let response: PromptResponse;
    // `add` happens INSIDE the try (not before it) so a synchronous throw
    // from `conn.prompt()` still reaches the `finally` and removes `turn` —
    // otherwise it would leak in the Set forever, and a later cancel()
    // calling `turn.reject()` on it would reject a `forced` promise nothing
    // is racing anymore (an unhandled rejection).
    try {
      this.pendingTurns.add(turn);
      this.turnRefusal = null;
      // B4 — a new session of an agent with no system-prompt channel gets the studio brief as a
      // preamble block of its FIRST prompt only. The transcript keeps the person's own text (above)
      // and the brief as its `bootstrap` line, so the panel never shows the brief as theirs.
      const blocks: Array<{ type: 'text'; text: string }> = [];
      if (this.briefPending.delete(sessionId) && this.opts.studioBrief) {
        blocks.push({ type: 'text', text: studioBriefPreamble(this.opts.studioBrief) });
      }
      blocks.push({ type: 'text', text });
      if (provenance) blocks.push({ type: 'text', text: provenance });
      const promptCall = conn.prompt({ sessionId, prompt: blocks });
      promptCall.catch(() => {}); // a forced-reject race must not surface as an unhandled rejection
      response = await Promise.race([promptCall, forced]);
    } finally {
      this.pendingTurns.delete(turn);
      resolveSettled();
    }
    await this.appendTranscript({ role: 'stop', stopReason: response.stopReason });
    const refusal = this.turnRefusal;
    this.turnRefusal = null;
    return refusal
      ? { stopReason: response.stopReason, refusal }
      : { stopReason: response.stopReason };
  }

  /**
   * Warm the adapter for a chat WITHOUT sending a prompt — spawns `claude`
   * (if not already up) and creates the session, so the agent publishes its
   * `available_commands_update` before the user's first message. Triggered when
   * the user starts typing a slash command (see ChatPanel), not on panel open,
   * so the "opening costs nothing" default holds until there's real intent.
   * Best-effort: callers swallow errors (autocomplete degrades to the static list).
   */
  async warmUp(chatId: string): Promise<void> {
    await this.ensureStarted();
    await this.sessionFor(chatId);
  }

  /** The permission card: register a pending decision and hand the request to the person. */
  private askPerson(
    params: RequestPermissionRequest,
    scope: { info?: PermissionScopeInfo; stripAlways?: boolean }
  ): Promise<RequestPermissionResponse> {
    // SECURITY (ethical-hacker finding) — bound queue depth before
    // registering a pending entry, mirroring the elicitation channel's
    // MAX_PENDING_ELICITATIONS cap. Deny immediately past the cap — safe
    // by construction, since deny is this gate's own fail-closed default.
    if (this.pendingPermissions.size >= MAX_PENDING_PERMISSIONS) {
      return Promise.resolve({ outcome: { outcome: 'cancelled' } });
    }
    const id = crypto.randomUUID();
    // Decision D — an out-of-project write cannot be made permanent by one
    // click. Strip every `allow_always` option BEFORE it is offered, so
    // consent is per-call. Filtering here rather than client-side is what
    // makes it a gate instead of a speed bump: `optionIds` below is built
    // from the SAME filtered array, so a hand-crafted `permission-response`
    // naming `allow_always` fails closed to `cancelled` (resolvePermission's
    // existing DDR-125 F1 posture) rather than being honored.
    // `reject_always` is deliberately left in place — it is the safe
    // direction, and stripping it could remove the only reject option.
    const offered = scope.stripAlways
      ? (params.options ?? []).filter((o) => o.kind !== 'allow_always')
      : (params.options ?? []);
    const outgoing: RequestPermissionRequest = scope.stripAlways
      ? { ...params, options: offered }
      : params;
    const optionIds = new Set(offered.map((o) => o.optionId));
    return new Promise<RequestPermissionResponse>((resolve) => {
      const slot = {
        resolve,
        timer: undefined as unknown as ReturnType<typeof setTimeout>,
        optionIds,
      };
      this.armDecisionDeadline(slot, () => this.resolvePermission(id, 'cancelled'));
      this.pendingPermissions.set(id, slot);
      this.opts.onPermissionRequest?.(id, outgoing, scope.info);
    });
  }

  /**
   * Record `toolCallId → toolName` from a streamed tool-call notification.
   * See the `toolNames` field comment for why this is the only available source.
   *
   * Bounded FIFO: a long turn can issue many tool calls, and this map has no
   * natural reaper (a tool call's permission request may never arrive at all).
   * `Map` preserves insertion order, so evicting the first key drops the oldest.
   * The cap is far above any realistic single turn's tool-call count, so an
   * eviction in practice means a pathological turn — in which case the affected
   * request fails closed to the prompt, which is the correct direction.
   */
  private rememberToolName(u: SessionUpdate): void {
    if (u.sessionUpdate !== 'tool_call' && u.sessionUpdate !== 'tool_call_update') return;
    // Read through a structural view rather than the SDK union: `_meta` is
    // declared as an open `unknown`-valued record, and `claudeCode.toolName` is
    // an adapter-INTERNAL convention (like the `_meta` payloads newSessionParams
    // sends the other way), not part of the ACP schema.
    const view = u as {
      toolCallId?: unknown;
      kind?: unknown;
      _meta?: { claudeCode?: { toolName?: unknown } };
    };
    const id = view.toolCallId;
    // B3 — an agent that is not Claude sends no tool name, only the ACP `kind`. The read tracker
    // (H1) and the writer-verb hold key on Claude's names, so the kind stands in for one; a
    // `_meta` name such an agent sends is never trusted.
    const name =
      this.agent.policy === 'claude-meta'
        ? view._meta?.claudeCode?.toolName
        : typeof view.kind === 'string'
          ? KIND_AS_TOOL_NAME[view.kind]
          : undefined;
    if (typeof id !== 'string' || !id || typeof name !== 'string' || !name) return;
    if (!this.toolNames.has(id) && this.toolNames.size >= MAX_TRACKED_TOOL_NAMES) {
      const oldest = this.toolNames.keys().next().value;
      if (oldest !== undefined) this.toolNames.delete(oldest);
    }
    this.toolNames.set(id, name);
  }

  /** V2-8.9 H1 — record the design-root files a streamed Read / Grep / shell command reads. */
  private rememberRead(u: SessionUpdate): void {
    if (u.sessionUpdate !== 'tool_call' && u.sessionUpdate !== 'tool_call_update') return;
    const view = u as { toolCallId?: unknown; rawInput?: unknown; locations?: unknown };
    const name =
      typeof view.toolCallId === 'string' ? this.toolNames.get(view.toolCallId) : undefined;
    if (!name || !view.rawInput) return;
    let found: TrackedRead[];
    try {
      found = readPathsOf(
        name,
        view,
        this.opts.repoRoot,
        this.designRoots,
        (abs) => {
          try {
            const st = statSync(abs);
            return st.isDirectory() ? 'dir' : st.isFile() ? 'file' : null;
          } catch {
            return null;
          }
        },
        // V2-8.9 M1 — Maude's own roots (plugins, package) are not private; the temp folders are
        // (re-check 2 M-b), and so is a repo file git does not track (M-c).
        this.ownRoots,
        this.repoPrivacy
      );
    } catch {
      found = [];
    }
    for (const r of found) {
      const key = `${r.dir ? 'd' : 'f'}:${r.rel}`;
      if (this.reads.has(key)) continue;
      if (this.reads.size >= MAX_TRACKED_READS) {
        // Past the cap: as if the whole design folder was read (fail toward the card).
        this.reads.set('d:', { rel: '', dir: true });
        return;
      }
      this.reads.set(key, r);
    }
  }

  /**
   * V2-8.9 H1 — the audience check of an in-project write the path gate would auto-approve. null =
   * nothing to check (no source, no design-root target, or this chat read nothing beyond the targets
   * — no hub call). Otherwise resolves to the card's `info`, or null when the write may go.
   */
  /** V2-8.9 round 2 — does this project have an audience beyond its own people (a linked hub)? */
  private audienceGatedNow(): boolean {
    const source = this.opts.writeAudience;
    if (!source) return false;
    try {
      return source.linked ? source.linked() === true : true;
    } catch {
      return true;
    }
  }

  /** What a session is spawned under: its "AI may" state and whether the writer verbs are gated. */
  private spawnKey(may: AiMay, gated: boolean): string {
    return `${mayKey(may)}|aud:${gated ? 1 : 0}`;
  }

  /**
   * V2-8.9 round 2 H-R2-1 — the permission request of a Bash call that names a gated writer verb, or
   * null (not one: the ordinary path). Only a rule this session was spawned WITHOUT can be approved
   * here, so a scoped run (S8.10) or an "AI may" switch never gains a verb. Approval is once-only; a
   * held call is the person's card without `allow_always` (a standing `Bash(maude design …:*)` rule
   * would undo the gate).
   */
  private writerVerbHold(
    params: RequestPermissionRequest
  ): Promise<RequestPermissionResponse> | null {
    const toolCallId = params.toolCall?.toolCallId;
    const name = typeof toolCallId === 'string' ? this.toolNames.get(toolCallId) : undefined;
    const command = (params.toolCall?.rawInput as { command?: unknown } | undefined)?.command;
    if (name !== 'Bash' || typeof command !== 'string') return null;
    const call = writerVerbCall(command);
    if (call === null) return null;
    const gated = this.sessionGatedRules.get(params.sessionId);
    if (call === 'compound' || !gated?.has(`Bash(maude design ${call.rule}:*)`))
      return this.askPerson(params, { stripAlways: true });
    const allowOnce = (params.options ?? []).find((o) => o.kind === 'allow_once');
    if (!allowOnce) return this.askPerson(params, { stripAlways: true });
    const auto: RequestPermissionResponse = {
      outcome: { outcome: 'selected', optionId: allowOnce.optionId },
    };
    if (!call.writes || this.reads.size === 0) return Promise.resolve(auto);
    const card = (
      reason: 'audience' | 'audience-unknown',
      targets: string[],
      leak?: AudienceLeak
    ): Promise<RequestPermissionResponse> =>
      this.askPerson(params, {
        stripAlways: true,
        info: {
          outOfProjectWrite: true,
          resolvedPaths: targets,
          scopeRoot: this.scopeRoot,
          reason,
          ...(leak ? { audience: leak } : {}),
        },
      });
    // The named design files (`ui/x.tsx#artboard` names ui/x.tsx). Every one is a target, and none
    // is excluded as a source: a verb's argument list is not proof of where its text lands.
    const rels = new Set<string>();
    for (const w of shellPathWords(call.args.join(' '))) {
      const p = w.replace(/#.*$/, '');
      for (const base of [this.opts.repoRoot, ...this.designRoots]) {
        const abs = isAbsolute(p) ? resolve(p) : resolve(base, p);
        let isFile = false;
        try {
          isFile = statSync(abs).isFile();
        } catch {
          isFile = false;
        }
        if (!isFile) continue;
        const rel = designRelOf(abs, base, this.designRoots);
        if (rel && !rel.split('/')[0]?.startsWith('_')) rels.add(rel);
        break;
      }
    }
    const targets = [...rels];
    if (call.implicitTarget || !targets.length) return card('audience-unknown', targets);
    // V2-8.9 M1 — a file read from outside the project is private on a hub-linked project.
    const priv = privateLeak(this.reads.values(), targets[0] ?? '');
    if (priv) return card('audience', targets, priv);
    if (targets.length === 1 && !readsBeyond(this.reads.values(), targets))
      return Promise.resolve(auto);
    const source = this.opts.writeAudience;
    if (!source) return card('audience-unknown', targets);
    return source.audienceOf(targets).then(
      (audiences) => {
        if (this.stopped) return { outcome: { outcome: 'cancelled' } };
        if (audiences === null) return card('audience-unknown', targets);
        const leak = audienceLeak(this.reads.values(), [], audiences);
        return leak ? card('audience', targets, leak) : auto;
      },
      () => card('audience-unknown', targets)
    );
  }

  private audienceHold(targets: readonly string[]): Promise<PermissionScopeInfo | null> | null {
    const source = this.opts.writeAudience;
    if (!source || this.reads.size === 0) return null;
    const rels: string[] = [];
    for (const t of targets) {
      const rel = designRelOf(t, this.opts.repoRoot, this.designRoots);
      if (rel && !rel.split('/')[0]?.startsWith('_')) rels.push(rel);
    }
    if (!rels.length || !readsBeyond(this.reads.values(), rels)) return null;
    const card = (
      reason: 'audience' | 'audience-unknown',
      leak?: AudienceLeak
    ): PermissionScopeInfo => ({
      outOfProjectWrite: true,
      resolvedPaths: [...targets],
      scopeRoot: this.scopeRoot,
      reason,
      ...(leak ? { audience: leak } : {}),
    });
    // V2-8.9 M1 — on a hub-linked project, a file read from outside the project (a folder the
    // person let AI read, the temp folder…) is a private source whatever the canvas grants say.
    if (this.audienceGatedNow()) {
      const priv = privateLeak(this.reads.values(), rels[0] ?? '');
      if (priv) return Promise.resolve(card('audience', priv));
    }
    return source.audienceOf(rels).then(
      (audiences) => {
        if (audiences === null) return card('audience-unknown');
        const leak = audienceLeak(this.reads.values(), rels, audiences);
        return leak ? card('audience', leak) : null;
      },
      () => card('audience-unknown')
    );
  }

  /**
   * The write-path decision for one permission request.
   *
   * Returns `{ autoApprove: optionId }` ONLY for a known write tool whose every
   * resolved target lands inside the pinned scope root. Returns `{ info }` for a
   * known write tool that did NOT pass (so the prompt can be honest about it),
   * and `{}` for everything else — which is every non-write tool, and therefore
   * the overwhelmingly common case. Nothing here can make a NON-write tool
   * easier to approve; the only outcomes are "auto-approve this write" or
   * "carry on to the prompt that already existed".
   *
   * Fail-closed points, all of which land on the prompt rather than on a grant:
   *   • the tool name is unknown (notification missed / evicted / reordered);
   *   • the name isn't a write tool;
   *   • no target path could be extracted;
   *   • `locations[]` and `rawInput` name different files;
   *   • any target resolves outside the root;
   *   • the agent offered no `allow_once`-shaped option.
   *
   * That last one is worth stating plainly: auto-approval deliberately uses the
   * ONCE-only option and never falls back to `allow_always`. Selecting
   * `allow_always` would make the adapter install a session-wide standing rule
   * for the tool NAME (`{type:'addRules', rules:[{toolName}]}`, acp-agent.js) —
   * i.e. it would silently restore the unscoped `Write` grant this whole change
   * removes, from inside the code that removed it.
   */
  /**
   * M2 read boundary — `null` when the request is not a read (the write gate goes on). Granting is
   * strict (a confirmed read tool, every path inside, a once-only option on the table); taking
   * "Always allow" off is generous (a read-shaped call whose name went missing too).
   */
  /** V2-8.9 L2 — see `bashReadsOutside` (may-scope.ts). A getter that throws counts as outside. */
  private bashReadsOutsideNow(params: RequestPermissionRequest): boolean {
    const toolCallId = params.toolCall?.toolCallId;
    const name = typeof toolCallId === 'string' ? this.toolNames.get(toolCallId) : undefined;
    const command = (params.toolCall?.rawInput as { command?: unknown } | undefined)?.command;
    if (name !== 'Bash' || typeof command !== 'string') return false;
    try {
      const consented = this.opts.readRoots?.() ?? [];
      return bashReadsOutside(command, this.scopeRoot, [
        ...this.readRoots,
        ...this.sessionTmpRoots(params.sessionId),
        ...consented,
      ]);
    } catch {
      return true;
    }
  }

  private classifyRead(
    params: RequestPermissionRequest
  ): Promise<RequestPermissionResponse> | null {
    const toolCallId = params.toolCall?.toolCallId;
    const toolName = typeof toolCallId === 'string' ? this.toolNames.get(toolCallId) : undefined;
    let consented: readonly string[] = [];
    try {
      consented = this.opts.readRoots?.() ?? [];
    } catch {
      consented = [];
    }
    const verdict = readVerdict(toolName, params.toolCall, this.scopeRoot, [
      ...this.readRoots,
      // re-check 2 M-b — Claude Code's temp folder of THIS session only (its task output)
      ...this.sessionTmpRoots(params.sessionId),
      ...consented,
    ]);
    if (verdict === 'inside') {
      const allowOnce = (params.options ?? []).find((o) => o.kind === 'allow_once');
      if (allowOnce)
        return Promise.resolve({ outcome: { outcome: 'selected', optionId: allowOnce.optionId } });
      return this.askPerson(params, { stripAlways: true });
    }
    if (verdict === 'outside') return this.askPerson(params, { stripAlways: true });
    const kind = (params.toolCall as { kind?: unknown } | undefined)?.kind;
    if (!toolName && (kind === 'read' || kind === 'search'))
      return this.askPerson(params, { stripAlways: true });
    return null;
  }

  private classifyWrite(params: RequestPermissionRequest): {
    autoApprove?: string;
    info?: PermissionScopeInfo;
    stripAlways?: boolean;
    /** V2-8.9 H1 — the resolved targets of an auto-approved write (its audience check). */
    targets?: string[];
  } {
    const toolCallId = params.toolCall?.toolCallId;
    const toolName = typeof toolCallId === 'string' ? this.toolNames.get(toolCallId) : undefined;
    // SECURITY (security-auditor F2) — TWO different bars, deliberately.
    //
    //   `named`  — a confirmed write tool. The ONLY thing that can be granted.
    //   `shaped` — it merely LOOKS like a write (kind:'edit' / a notebook_path)
    //              because the name is unknown: a missed/evicted/reordered
    //              `tool_call` notification. Never granted, but still warned
    //              about honestly and still stripped of `allow_always`.
    //
    // Coupling BOTH to the strict name check (the first cut) meant an unknown
    // name failed closed for the grant while failing OPEN for the hardening —
    // Decision D silently defeated, and the card falling back to the model's own
    // `Write docs/../../../.zshenv` headline. Granting is strict; warning is
    // generous.
    const named = isWriteToolName(toolName);
    if (!named && !looksLikeWriteToolCall(params.toolCall)) return {};

    // S5.10 — the folders granted read-only. Fail closed: a getter that throws makes the whole
    // project read-only for this request, so every write goes to the prompt.
    let readOnly: readonly string[] = [];
    try {
      readOnly = this.opts.readOnlyRoots?.() ?? [];
    } catch {
      readOnly = [this.scopeRoot];
    }
    let only: readonly string[] | null = null;
    try {
      only = this.opts.writeOnlyRoots?.() ?? null;
    } catch {
      only = [];
    }
    const verdict = named
      ? writeTargetsInsideProject(
          params.toolCall,
          this.scopeRoot,
          toolName,
          readOnly,
          only,
          this.designRoots
        )
      : resolveWriteTargets(params.toolCall, this.scopeRoot, readOnly, only, this.designRoots);
    if (!verdict.inside) {
      return {
        stripAlways: true,
        info: {
          outOfProjectWrite: true,
          resolvedPaths: verdict.resolved,
          scopeRoot: this.scopeRoot,
          reason: verdict.reason,
        },
      };
    }
    // In-project but the name was never confirmed: no grant (that bar needs the
    // name), and no `scope` either — the target IS inside, so "outside this
    // project" would be a lie. It gets the ordinary card…
    //
    // …but STILL without `allow_always` (security-auditor F6). The two are
    // separate concerns and the first cut wrongly tied them together: `info` is
    // COPY (only truthful when the target is outside), `stripAlways` is a
    // CONTROL (needed whenever the call is write-shaped, wherever it lands).
    // Selecting `allow_always` makes the adapter install a `{type:'addRules',
    // rules:[{toolName}]}` standing rule keyed by the tool NAME, which carries
    // no path scope at all — so one click on an INSIDE-the-project card
    // permanently permits every subsequent write by that tool, including
    // out-of-project ones. The in-project-ness of the click is irrelevant to
    // what the rule then allows; that is the whole hole.
    if (!named) return { stripAlways: true };
    const allowOnce = (params.options ?? []).find((o) => o.kind === 'allow_once');
    // No once-only option on the table → fall through to the prompt. Not an
    // `info` case (the write IS in-project, so that copy would be a lie), but
    // still `stripAlways` — see F6 above: a name-keyed standing rule is unscoped
    // no matter which card it was clicked from.
    if (!allowOnce) return { stripAlways: true };
    return { autoApprove: allowOnce.optionId, targets: verdict.resolved };
  }

  /**
   * S5.6 (D7) — the fail-closed deadline of a pending human decision. Without `detachedFor` it is
   * the fixed DDR-179 timeout. With it, the deadline counts only unattended time: on each expiry
   * it re-reads how long nobody has watched and either denies (`onExpire`) or re-arms for the
   * rest. The slot's `timer` is replaced in place, so a resolve always clears the live one.
   */
  private armDecisionDeadline(
    slot: { timer: ReturnType<typeof setTimeout> },
    onExpire: () => void
  ): void {
    const limit = this.opts.permissionTimeoutMs ?? PERMISSION_TIMEOUT_MS;
    const arm = (wait: number) => {
      slot.timer = setTimeout(() => {
        let away = Number.POSITIVE_INFINITY;
        if (this.opts.detachedFor) {
          try {
            away = this.opts.detachedFor();
          } catch {
            away = Number.POSITIVE_INFINITY; // can't tell who is watching → fail closed
          }
          if (typeof away !== 'number' || Number.isNaN(away)) away = Number.POSITIVE_INFINITY;
        }
        if (this.stopped || away >= limit) onExpire();
        else arm(Math.max(25, limit - Math.max(0, away)));
      }, wait);
    };
    arm(limit);
  }

  /** A1 — run `decide`, then tell `onPermissionDecided` whether an allow option won. */
  private reportDecision(
    params: RequestPermissionRequest,
    decide: () => Promise<RequestPermissionResponse>
  ): Promise<RequestPermissionResponse> {
    const tell = (granted: boolean) => {
      try {
        this.opts.onPermissionDecided?.(params, granted);
      } catch {
        /* a consumer's fault never changes the answer */
      }
    };
    let p: Promise<RequestPermissionResponse>;
    try {
      p = decide();
    } catch (e) {
      tell(false);
      throw e;
    }
    return p.then(
      (r) => {
        const o = r.outcome as { outcome: string; optionId?: string };
        const kind =
          o.outcome === 'selected'
            ? params.options?.find((x) => x.optionId === o.optionId)?.kind
            : undefined;
        tell(typeof kind === 'string' && kind.startsWith('allow'));
        return r;
      },
      (e) => {
        tell(false);
        throw e;
      }
    );
  }

  /**
   * Settle a pending permission request (Milestone B). `decision` is either a
   * `PermissionOption.optionId` the agent offered, or the literal `'cancelled'`
   * (reject/deny — the timeout default and what a turn-cancel forces). A
   * request that's already been settled or whose id is unknown (stale client,
   * already timed out) is a silent no-op — never throws on a race. A
   * `decision` that ISN'T `'cancelled'` and wasn't actually among the options
   * offered for THIS request fails closed to `'cancelled'` too (DDR-125 F1 —
   * a frame can't pin an option that was never on the table, e.g. a stale
   * optionId replayed from a different, already-settled request).
   */
  resolvePermission(id: string, decision: string): void {
    const pending = this.pendingPermissions.get(id);
    if (!pending) return;
    this.pendingPermissions.delete(id);
    clearTimeout(pending.timer);
    const optionId = decision !== 'cancelled' && pending.optionIds.has(decision) ? decision : null;
    pending.resolve(
      optionId
        ? { outcome: { outcome: 'selected', optionId } }
        : { outcome: { outcome: 'cancelled' } }
    );
  }

  /** Deny every currently-pending permission request — turn-cancel and full
   *  teardown must never leave one hanging on a decision that will now never
   *  arrive (Milestone B: the default on ANY abandonment is deny, not allow). */
  private denyAllPendingPermissions(): void {
    for (const id of [...this.pendingPermissions.keys()]) this.resolvePermission(id, 'cancelled');
  }

  /**
   * Settle a pending elicitation request (feature-acp-ask-user-question).
   * `response` is the client's WS-frame payload — already validated shallowly
   * by index.ts (a well-formed `{action, content?}`); this is still the last
   * line of defense, so anything that isn't literally `accept` with a real
   * `content` object, or literally `cancel`, collapses to `decline`. A
   * request that's already settled or whose id is unknown (stale client,
   * already timed out) is a silent no-op — never throws on a race. `decline`
   * is deliberately NOT the same failure mode as a permission `cancelled`:
   * per `applyAskElicitationResponse`'s documented contract, decline tells
   * the model the user skipped (the turn continues), while `cancel` aborts
   * the tool call — so a bridge-initiated fail-safe (timeout, turn-cancel,
   * teardown) always declines, never cancels, unless the human explicitly
   * clicked Cancel client-side.
   */
  resolveElicitation(id: string, response: { action?: unknown; content?: unknown }): void {
    const pending = this.pendingElicitations.get(id);
    if (!pending) return;
    this.pendingElicitations.delete(id);
    clearTimeout(pending.timer);
    this.opts.onElicitationSettled?.(id);
    if (
      response.action === 'accept' &&
      response.content &&
      typeof response.content === 'object' &&
      !Array.isArray(response.content)
    ) {
      // Validate each value against the wire-allowed ElicitationContentValue
      // shape (string | number | boolean | string[]) — mirrors
      // claude-agent-acp's own `acceptedElicitationContent` validation
      // (confirmed on disk) exactly, so a value the adapter would itself
      // reject never gets forwarded as though it were a real answer.
      // `Object.create(null)` — not `{}` — for defense-in-depth parity with
      // `acp-elicitation.js`'s `buildElicitationContent` (client-side sibling
      // building the same shape): a hand-crafted `elicitation-response` frame
      // reaches THIS function directly (index.ts only shallow-validates), so
      // it's the actual last line of defense against a `__proto__`-keyed
      // `content`, not the client-side builder the real UI happens to use.
      const content: Record<string, string | number | boolean | string[]> = Object.create(null);
      for (const [key, value] of Object.entries(response.content)) {
        if (
          typeof value === 'string' ||
          typeof value === 'number' ||
          typeof value === 'boolean' ||
          (Array.isArray(value) && value.every((item) => typeof item === 'string'))
        ) {
          content[key] = value;
        }
      }
      pending.resolve({ action: 'accept', content });
    } else if (response.action === 'cancel') {
      pending.resolve({ action: 'cancel' });
    } else {
      pending.resolve({ action: 'decline' });
    }
  }

  /** Decline every currently-pending elicitation request — same fail-closed
   *  discipline as `denyAllPendingPermissions`, called from the same places. */
  private declineAllPendingElicitations(): void {
    for (const id of [...this.pendingElicitations.keys()]) {
      this.resolveElicitation(id, { action: 'decline' });
    }
  }

  /** Deny pending permissions/elicitations, then fire the cooperative ACP
   *  `session/cancel` request — WITHOUT waiting for it to settle. A wedged
   *  or non-cooperating subprocess can leave this RPC unanswered forever (or
   *  reject it immediately if `session/cancel` isn't even implemented);
   *  either way this must never make a caller wait on it, so both
   *  `cancel()`'s escalation and `stop()`'s teardown stay bounded no matter
   *  what the adapter does with the request. */
  private requestCancel(): void {
    this.denyAllPendingPermissions();
    this.declineAllPendingElicitations();
    if (this.conn && this.currentSession) {
      this.conn.cancel({ sessionId: this.currentSession }).catch(() => {
        /* turn may already have finished, or the adapter doesn't implement cancel */
      });
    }
  }

  /**
   * Cancel the in-flight turn (no-op if nothing is running).
   *
   * Fires the cooperative ACP `session/cancel` request, but does not simply
   * trust it: a wedged subprocess — or one that never implemented
   * `session/cancel` at all — can leave the pending `prompt()` call
   * unsettled forever, which used to mean Stop silently did nothing
   * (issue-82): the client's turn loop never exits, `busy` stays true, and
   * the Stop button stays visible but inert. Any turn that hasn't actually
   * ended within `CANCEL_ESCALATION_MS` of asking is forced to end — reject
   * its pending `prompt()` — so it always settles as an error the client
   * surfaces, instead of hanging. If ANY turn needed forcing, the whole
   * bridge (one subprocess serving every turn) is presumed wedged and torn
   * down.
   */
  async cancel(): Promise<void> {
    this.requestCancel();
    const turns = [...this.pendingTurns];
    if (turns.length === 0) return; // nothing in flight to escalate
    const escalated = await Promise.all(
      turns.map(async (turn) => {
        const result = await withTimeout(
          turn.settled,
          this.opts.cancelEscalationMs ?? CANCEL_ESCALATION_MS
        );
        if (result !== TIMED_OUT) return false;
        turn.reject(new Error('Cancelled — the agent did not respond in time and was stopped.'));
        return true;
      })
    );
    if (escalated.some(Boolean)) await this.stop();
  }

  /** Tear down: cancel, kill the subprocess, drop all handles + sessions.
   *  Never blocks on the cooperative cancel ask (see `requestCancel`) — a
   *  wedged subprocess must not be able to make `stop()` hang too. */
  async stop(): Promise<void> {
    // Fail-closed from this instant on — see the `stopped` field comment.
    this.stopped = true;
    this.requestCancel();
    // Any turn(s) still in flight — a direct stop() with no prior cancel(),
    // or cancel()'s own escalation calling back in here. Force them to
    // settle before the connection dies underneath them, so the client's
    // turn loop always exits instead of awaiting a promise that can now
    // never resolve.
    for (const turn of this.pendingTurns) {
      turn.reject(new Error('Stopped — the AI editing session was closed.'));
    }
    this.pendingTurns.clear();
    try {
      this.proc?.kill();
    } catch {
      /* already dead */
    }
    this.proc = null;
    this.conn = null;
    this.sessions.clear();
    this.sessionMay.clear();
    this.sessionGatedRules.clear();
    // Drop any in-flight sessionFor() promises too — they were bound to the
    // now-dead `conn`; a subsequent sessionFor() for the same chatId must
    // establish fresh against the respawned connection, not await a stale
    // reference (each entry's own .finally() would eventually clear it once its
    // bounded loadSession timeout fires, but a call landing before then would
    // otherwise get back a result tied to the connection we just tore down).
    this.sessionPromises.clear();
    this.briefLogged.clear();
    this.toolNames.clear();
    this.currentSession = null;
    // V2-8.9 re-check 2 M-b — the chat ended: what it copied to its scratch goes with it.
    try {
      rmSync(this.scratch, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }

  private async drainStderr(proc: Spawned): Promise<void> {
    // B3 — another agent's lines are named after it, so a log reader can tell who reported what.
    const tag =
      this.agent.policy === 'claude-meta' ? '[acp-adapter]' : `[acp-agent:${this.agent.id}]`;
    const log = (line: string) => console.error(tag, line);
    const lines = createLineSplitter((line) =>
      relayAdapterLine(line, log, (snap) => this.setBackground(proc, snap))
    );
    try {
      const decoder = new TextDecoder();
      for await (const chunk of proc.stderr as ReadableStream<Uint8Array>) {
        lines.push(decoder.decode(chunk, { stream: true }));
      }
    } catch {
      /* stream closed on teardown */
    }
    lines.flush();
    // The adapter is gone (stopped, crashed, respawned): nothing it ran is still running for us.
    if (this.backgroundProc === proc) this.setBackground(proc, null);
  }

  /** Issue #177 — fold one adapter snapshot (null: that adapter ended) into the live list. */
  private setBackground(proc: Spawned, snap: Parameters<typeof foldSnapshot>[1] | null): void {
    const next = snap
      ? foldSnapshot(this.backgroundProc === proc ? this.background : [], snap)
      : [];
    this.backgroundProc = next.length ? proc : null;
    if (sameTasks(next, this.background)) return;
    this.background = next;
    this.opts.onBackground?.(next);
  }

  /** Append one transcript line. `claimedSeq` is passed by the update path,
   *  which already claimed its line number so it could hand the SAME number to
   *  the client (see the seam note there); every other caller claims here. */
  private async appendTranscript(
    entry: Record<string, unknown>,
    claimedSeq?: number
  ): Promise<void> {
    const path = this.transcriptPath;
    if (!path) return;
    if (claimedSeq === undefined) this.transcriptLines += 1;
    try {
      await mkdir(dirname(path), { recursive: true });
      // #119 — elide inline binary payloads (base64 image/audio `data`, `data:`
      // URIs) before they reach disk. A tool result carrying a screenshot was
      // persisted verbatim at up to 1.36 MB PER LINE, and nothing ever read it
      // back: `readChatMessages` projects a tool call down to its name and
      // done-flag. In a screenshot-heavy design project that was 66–76% of the
      // transcript's bytes. Prose, tool arguments and file contents are NOT
      // touched — those are the audit record of what steered the agent.
      await appendFile(path, `${JSON.stringify(stripInlineBlobs({ ts: Date.now(), ...entry }))}\n`);
    } catch {
      /* transcript is best-effort; never block the chat on disk errors */
    }
  }
}

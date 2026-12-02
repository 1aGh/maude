// agent-mode/env.ts — what the agent entry (`agent-main.ts`) may read from its environment.
//
// The sidecar runs next to a cloud cell on the PERSON'S OWN API key (DDR-253, B0 amendment): the
// container holds NO real key and NO token. It carries a placeholder key and a provider base URL that
// points at an intercepted internal host (`http://anthropic.internal`); the egress gate in apps/agent
// adds the person's key and the session's agent token on the way out. So this module's job is the
// opposite of a normal env reader: it accepts an EXACT allow-list of names, drops every other
// harmless one, and REFUSES TO BOOT on anything else that looks like a secret — a real key that
// slipped into the container env must stop the process, not ride into the agent's tool shell
// (B0 measured: every env value is readable by the agent's own Bash tool via /proc/1/environ).
//
// Pure: `readAgentEnv(env)` returns a verdict and never mutates anything; `sanitizedProcessEnv`
// builds the env the process keeps (and so the only base the ACP bridge's scrub starts from).

// Not written as `const …KEY = 'maude-…'`: test/prefs-migrate.test.ts reads that shape as a browser storage key
// and wants it classified in KEY_CLASS; this is an env value, not a storage key.
const PLACEHOLDER_VALUE = 'maude-gate-placeholder';

/** The one placeholder every provider key var carries. A real key in its place refuses the boot. */
export const PLACEHOLDER_KEY: string = PLACEHOLDER_VALUE;

/** Providers phase 1 knows. The allow-list names the key var of the chosen one only. */
export type AgentProvider = 'claude' | 'codex' | 'gemini';
export const AGENT_PROVIDERS: readonly AgentProvider[] = ['claude', 'codex', 'gemini'];

/** The env var each provider's own CLI reads its key from — here it holds the placeholder only. */
export const PLACEHOLDER_KEY_VAR: Readonly<Record<AgentProvider, string>> = Object.freeze({
  claude: 'ANTHROPIC_API_KEY',
  codex: 'OPENAI_API_KEY',
  gemini: 'GEMINI_API_KEY',
});

/** The 8 identifiers Cloudflare injects into every container (B0): not secrets, accepted as-is. */
export const PLATFORM_CLOUDFLARE_NAMES: readonly string[] = Object.freeze([
  'CLOUDFLARE_LOCATION',
  'CLOUDFLARE_NODE_ID',
  'CLOUDFLARE_REGION',
  'CLOUDFLARE_DEPLOYMENT_ID',
  'CLOUDFLARE_COUNTRY_A2',
  'CLOUDFLARE_DURABLE_OBJECT_ID',
  'CLOUDFLARE_APPLICATION_ID',
  'CLOUDFLARE_PLACEMENT_ID',
]);

/** The agent's own names. `MAUDE_AGENT_PORT` is the one optional one (default 8080). */
const AGENT_NAMES = [
  'MAUDE_AGENT_PROVIDER',
  'MAUDE_AGENT_CELL_URL',
  'MAUDE_AGENT_SESSION',
  'MAUDE_AGENT_PORT',
  'MAUDE_NO_EGRESS',
] as const;

/** What any process needs to run a command at all. */
const PROCESS_NAMES = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'TZ', 'TERM'] as const;

/**
 * Path pointers the image's entrypoint may set so the sidecar finds the binaries it ships
 * (Task 2.1). Locations, not credentials — and the only `MAUDE_*` names, besides the agent's own,
 * that survive. `MAUDE_BUN_PATH` is set by the compiled binary's own entry stub, not the container.
 */
const IMAGE_PATH_NAMES = [
  'MAUDE_BUN_PATH',
  'MAUDE_PKG_ROOT',
  'MAUDE_CLAUDE_BIN',
  'MAUDE_ACP_ADAPTER_ENTRY',
  'MAUDE_ACP_RUNTIME',
] as const;

/** The exact set of names this mode reads, for `provider`. Everything else is dropped or refused. */
export function allowedEnvNames(provider: AgentProvider | null): ReadonlySet<string> {
  return new Set<string>([
    ...AGENT_NAMES,
    ...PROCESS_NAMES,
    ...IMAGE_PATH_NAMES,
    ...PLATFORM_CLOUDFLARE_NAMES,
    ...(provider ? [PLACEHOLDER_KEY_VAR[provider]] : []),
  ]);
}

/** A name that says "this is a credential", whatever prefix it carries. */
const SECRET_NAME_RE =
  /(TOKEN|SECRET|PASSW|CREDENTIAL|PRIVATE|APIKEY|API_KEY|ACCESS_KEY|SIGNING|BEARER|COOKIE|AUTH|_KEY$|^KEY$|KEY_ID$|DSN$)/i;

/** Prefixes of surfaces that hold secrets in a cell or on the platform, named whatever they hold. */
const SECRET_PREFIX_RE =
  /^(MAUDE_S3_|MAUDE_RENDER_|MAUDE_TUNNEL_|MAUDE_PROJECT_|MAUDE_TOKEN_|MAUDE_SHELL_|MAUDE_HOME_|MAUDE_GEN_KEY|HUB_|CELL_|AWS_|R2_|GITHUB_|GH_|OPENAI_|CODEX_|GEMINI_|GOOGLE_|COPILOT_|OPENCODE_|ANTHROPIC_|CLOUDFLARE_|CF_|NPM_|STRIPE_|SENTRY_|DATABASE_|DB_)/i;

/** A value shaped like a vendor credential, whatever its name says. */
const SECRET_VALUE_RE =
  /(sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[abprs]-[A-Za-z0-9-]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/;

export interface AgentEnvConfig {
  provider: AgentProvider;
  /** The cell, as the sidecar reaches it: an internal host (the gate adds the agent token). */
  cellUrl: string;
  /** The person-session this container serves (the DO id's session part). */
  session: string;
  port: number;
}

export type AgentEnvVerdict =
  | { ok: true; config: AgentEnvConfig; dropped: string[] }
  | { ok: false; code: AgentEnvRefusal; message: string; names: string[] };

export type AgentEnvRefusal =
  | 'secret-in-env'
  | 'bad-provider'
  | 'bad-cell-url'
  | 'bad-session'
  | 'bad-port'
  | 'egress-not-off'
  | 'key-not-placeholder';

/** Same shape as hub `agent-token.mjs` SID_RE: the session id the cell mints tokens for. */
export const SESSION_RE = /^[A-Za-z0-9_-]{8,64}$/;

const isLoopbackHost = (h: string) =>
  h === 'localhost' ||
  h === '127.0.0.1' ||
  h === '[::1]' ||
  h === '::1' ||
  h.endsWith('.localhost');

/**
 * The cell URL the sidecar may be given: http(s), a host that is the cell's internal name
 * (`*.internal`) or loopback (a local harness, tests), no credentials, no query, no fragment. A
 * `user:pass@` URL is a secret in disguise and refuses like any other.
 */
export function cellUrlProblem(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return 'not a URL';
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'must be http(s)';
  if (u.username || u.password) return 'carries credentials';
  if (u.search || u.hash) return 'carries a query or fragment';
  const host = u.hostname.toLowerCase();
  if (!(host.endsWith('.internal') || isLoopbackHost(host)))
    return 'must name an internal host (*.internal) or loopback';
  return null;
}

/**
 * Judge `env`. A secret-looking variable outside the allow-list refuses the boot (its NAME is
 * reported, never its value); so does a secret-shaped VALUE under any name, and a provider key that
 * is not the placeholder. Names that are merely not on the list (HOSTNAME, SHLVL, …) are dropped.
 */
export function readAgentEnv(env: Record<string, string | undefined>): AgentEnvVerdict {
  const rawProvider = env.MAUDE_AGENT_PROVIDER;
  const provider = (AGENT_PROVIDERS as readonly string[]).includes(rawProvider ?? '')
    ? (rawProvider as AgentProvider)
    : null;
  const allowed = allowedEnvNames(provider);

  const offending: string[] = [];
  const dropped: string[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (allowed.has(name)) {
      // an allowed name still must not carry a credential-shaped value (a key pasted into PATH)
      if (name !== PLACEHOLDER_KEY_VAR[provider ?? 'claude'] && SECRET_VALUE_RE.test(value))
        offending.push(name);
      continue;
    }
    if (SECRET_NAME_RE.test(name) || SECRET_PREFIX_RE.test(name) || SECRET_VALUE_RE.test(value))
      offending.push(name);
    else dropped.push(name);
  }
  if (offending.length) {
    return {
      ok: false,
      code: 'secret-in-env',
      names: offending.sort(),
      message: `refusing to boot: the agent sidecar's environment must hold no secret (found ${offending.sort().join(', ')}). The egress gate holds the credentials.`,
    };
  }
  if (!provider) {
    return {
      ok: false,
      code: 'bad-provider',
      names: ['MAUDE_AGENT_PROVIDER'],
      message: `MAUDE_AGENT_PROVIDER must be one of ${AGENT_PROVIDERS.join(', ')}`,
    };
  }
  const keyVar = PLACEHOLDER_KEY_VAR[provider];
  const key = env[keyVar];
  if (key !== undefined && key !== PLACEHOLDER_KEY) {
    return {
      ok: false,
      code: 'key-not-placeholder',
      names: [keyVar],
      message: `refusing to boot: ${keyVar} must be the placeholder, never a real key`,
    };
  }
  if (env.MAUDE_NO_EGRESS !== '1') {
    return {
      ok: false,
      code: 'egress-not-off',
      names: ['MAUDE_NO_EGRESS'],
      message: 'MAUDE_NO_EGRESS=1 is required: the agent session runs with the web off',
    };
  }
  const cell = env.MAUDE_AGENT_CELL_URL ?? '';
  const problem = cellUrlProblem(cell);
  if (problem) {
    return {
      ok: false,
      code: 'bad-cell-url',
      names: ['MAUDE_AGENT_CELL_URL'],
      message: `MAUDE_AGENT_CELL_URL ${problem}`,
    };
  }
  const session = env.MAUDE_AGENT_SESSION ?? '';
  if (!SESSION_RE.test(session)) {
    return {
      ok: false,
      code: 'bad-session',
      names: ['MAUDE_AGENT_SESSION'],
      message: 'MAUDE_AGENT_SESSION must be 8-64 characters of [A-Za-z0-9_-]',
    };
  }
  let port = 8080;
  if (env.MAUDE_AGENT_PORT !== undefined) {
    port = Number(env.MAUDE_AGENT_PORT);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return {
        ok: false,
        code: 'bad-port',
        names: ['MAUDE_AGENT_PORT'],
        message: 'MAUDE_AGENT_PORT must be a port number',
      };
    }
  }
  return {
    ok: true,
    config: { provider, cellUrl: cell.replace(/\/+$/, ''), session, port },
    dropped: dropped.sort(),
  };
}

/**
 * The environment the process KEEPS after the verdict: the allow-list only, with the placeholder key
 * pinned to its constant. Assigning this to `process.env` is what makes "the child agent's env
 * holds only the placeholder" structural — the bridge starts from `process.env`.
 */
export function sanitizedProcessEnv(
  env: Record<string, string | undefined>,
  provider: AgentProvider
): Record<string, string> {
  const allowed = allowedEnvNames(provider);
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && allowed.has(name)) out[name] = value;
  }
  out[PLACEHOLDER_KEY_VAR[provider]] = PLACEHOLDER_KEY;
  return out;
}

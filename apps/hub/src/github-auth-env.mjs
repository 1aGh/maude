// G-D5 C3 (2026-12-03) — how a GitHub token reaches a `git` child: in its ENVIRONMENT, never on
// its argv. `/proc/<pid>/cmdline` is readable by every uid in the container, so a token in a URL
// argument (`https://x-access-token:<t>@github.com/…`) or a `-c http.extraHeader=…` argument is
// readable by any process that polls during the push — the canvas build worker included.
// `/proc/<pid>/environ` is readable only by the same uid.
//
// The credential is one `http.<url>.extraHeader` entry scoped to https://github.com/ (git attaches
// it only to a request curl resolved to that host), passed through git's own
// `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_<n>`/`GIT_CONFIG_VALUE_<n>` (git ≥ 2.31). The key is fixed
// here: the runner never lets a caller name a config key (GIT_CONFIG_* is a command-execution
// lever: core.fsmonitor, core.sshCommand…), only hand over a token.

/** What a GitHub token looks like (classic, fine-grained, installation): no space, no line break. */
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{1,512}$/;
/** The one config key a credential may set. */
export const GITHUB_AUTH_KEY = 'http.https://github.com/.extraheader';

/**
 * The env entries that hand `token` to git as the github.com Basic credential, appended after any
 * `GIT_CONFIG_COUNT` entries `baseEnv` already carries. Throws on a value that is not a token.
 *
 * @param {string} token
 * @param {Record<string, string|undefined>} [baseEnv]
 * @returns {Record<string, string>}
 */
export function githubAuthConfigEnv(token, baseEnv = {}) {
  if (typeof token !== 'string' || !TOKEN_SHAPE.test(token)) {
    throw new Error('not a GitHub token');
  }
  return basicAuthConfigEnv(
    { origin: 'https://github.com', username: 'x-access-token', password: token },
    baseEnv
  );
}

/**
 * The same for any https origin (a seed URL's `user:secret@host`): one `http.<origin>/.extraheader`
 * entry carrying `Authorization: Basic`. The origin must be a bare `https://host[:port]`, and
 * neither half of the credential may hold a control character. Throws otherwise.
 *
 * @param {{ origin: string, username: string, password: string }} credential
 * @param {Record<string, string|undefined>} [baseEnv]
 * @returns {Record<string, string>}
 */
export function basicAuthConfigEnv({ origin, username, password }, baseEnv = {}) {
  let parsed;
  try {
    parsed = new URL(String(origin));
  } catch {
    throw new Error('not an https origin');
  }
  if (parsed.protocol !== 'https:' || parsed.origin !== String(origin)) {
    throw new Error('not an https origin');
  }
  for (const part of [username, password]) {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing them is the point
    if (typeof part !== 'string' || /[\u0000-\u001f\u007f]/.test(part)) {
      throw new Error('not a credential');
    }
  }
  const prior = Number.parseInt(String(baseEnv.GIT_CONFIG_COUNT ?? '0'), 10);
  const n = Number.isSafeInteger(prior) && prior > 0 ? prior : 0;
  const basic = Buffer.from(`${username}:${password}`).toString('base64');
  return {
    GIT_CONFIG_COUNT: String(n + 1),
    [`GIT_CONFIG_KEY_${n}`]: `http.${parsed.origin}/.extraheader`,
    [`GIT_CONFIG_VALUE_${n}`]: `Authorization: Basic ${basic}`,
  };
}

/** The remote for `owner/name` — no userinfo, so nothing it is written into holds a credential. */
export function githubRemote(full) {
  return `https://github.com/${full}.git`;
}

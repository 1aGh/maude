// MAUDE_SEED_REPO — first-boot clone. Cloud Phase 16 Task 4.
//
// The variable already existed and was already rendered into every deployment.
// Nothing read it. That is the same class of bug as MAUDE_ADMIN_EMAIL (which
// provisioned a workspace with zero users): an env var that looks configured,
// is documented, and does nothing. The fix is not only to consume it but to
// TEST that it is consumed — a passing test is what stops it rotting back.
//
// Rules, mirroring first-user.mjs:
//   - first boot only. Never clone over an existing checkout.
//   - report, do not throw. A cell whose seed failed should say so and start
//     empty rather than crash-loop on a typo'd URL.
//   - never log the URL verbatim; a seed URL can carry a token.

import { existsSync, readdirSync } from 'node:fs';

/** Only these schemes. `file://` and bare paths are refused — a seed URL comes
 *  from deployment config, and a local path would let a misconfigured cell
 *  clone something off its own container filesystem. `git://` is unauthenticated
 *  and unencrypted, and `ext::` is remote code execution by design. */
const ALLOWED = /^https:\/\/[^\s]+$/;

/** Redact userinfo, which is where a token lives (`https://x-access-token:ghs_…@`). */
export function safeUrl(raw) {
  try {
    const u = new URL(raw);
    if (u.username || u.password) {
      u.username = '***';
      u.password = '';
    }
    return u.toString();
  } catch {
    return '<unparseable url>';
  }
}

/** True when the directory has no entries other than a dotfile-free nothing. */
function isEmptyDir(dir) {
  try {
    return readdirSync(dir).length === 0;
  } catch {
    return true;
  }
}

/** The seed URL without its userinfo, and that userinfo as a `basicAuth` credential (or null). */
function splitCredential(seed) {
  let u;
  try {
    u = new URL(seed);
  } catch {
    return { remote: seed, basicAuth: null };
  }
  if (!u.username && !u.password) return { remote: seed, basicAuth: null };
  const basicAuth = {
    origin: u.origin,
    username: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
  };
  return { remote: seed.replace(/\/\/[^@/]*@/, '//'), basicAuth };
}

/**
 * Clone the seed repo into `repoDir` if — and only if — this is a first boot.
 *
 * @returns {Promise<{ state: 'cloned'|'skipped'|'failed', reason?: string, url?: string }>}
 */
export async function seedRepo(repoDir, run, { url = '', branch = '', log = console } = {}) {
  const seed = String(url || '').trim();
  if (!seed) return { state: 'skipped', reason: 'no MAUDE_SEED_REPO' };

  if (!ALLOWED.test(seed)) {
    return {
      state: 'failed',
      reason: 'MAUDE_SEED_REPO must be an https:// URL (git://, ssh:// and file:// are refused)',
    };
  }
  if (existsSync(`${repoDir}/.git`)) {
    return { state: 'skipped', reason: 'checkout already initialized' };
  }
  if (!isEmptyDir(repoDir)) {
    // Cloning into a non-empty directory would either fail or, worse, merge
    // someone's restored working set with an unrelated repo's history.
    return { state: 'skipped', reason: 'checkout is not empty — refusing to seed over it' };
  }

  // FULL clone, not `--depth 1`. A shallow checkout cannot produce a complete
  // bundle, so a shallow seed makes the cell's history unbackupable from the
  // moment it is created — and nothing says so until a restore fails. The
  // extra bytes at seed time are the cheapest part of this whole system.
  // G-D5 C3 — a credential in the seed URL never reaches git's argv, which every uid in the
  // container can read from /proc/<pid>/cmdline: the clone gets the URL without userinfo and the
  // credential through the runner's env (`basicAuth`).
  const { remote, basicAuth } = splitCredential(seed);
  const args = ['clone'];
  if (branch) args.push('--branch', String(branch));
  // `--` so a URL that starts with a dash can never become an option.
  args.push('--', remote, repoDir);

  log.log?.(`[seed] cloning ${safeUrl(seed)}`);
  const r = await run(args, basicAuth ? { cwd: '.', basicAuth } : { cwd: '.' });
  if (r.code !== 0) {
    // Remove the partial checkout. A failed clone leaves `.git` behind, and
    // the "already initialized" guard above would then read it as a completed
    // seed — turning one transient network failure into a workspace that is
    // permanently, silently empty. Observed on the first real container run:
    // the clone died on a missing CA bundle and left exactly this state.
    try {
      const { rmSync } = await import('node:fs');
      rmSync(`${repoDir}/.git`, { recursive: true, force: true });
    } catch {
      /* best effort — the reason below is what the operator acts on */
    }
    return {
      state: 'failed',
      reason: `git clone exited ${r.code}: ${r.stderr.trim().slice(0, 400)}`,
    };
  }
  // SCRUB THE CREDENTIAL OUT OF THE REMOTE.
  //
  // `git clone https://x-access-token:<token>@…` writes that URL verbatim into
  // .git/config, where it stays — readable by the tenant's own tooling, and
  // copied by anything that archives the working tree. This is the same thing
  // the mirror lane refuses to do (DDR-201: "never `git remote add`, which
  // would persist the credential"), and the seed was quietly doing it.
  //
  // The URL is REWRITTEN rather than the remote removed: where a project came
  // from is worth keeping, and a later authenticated fetch can supply
  // credentials out of band. What is not worth keeping is the secret.
  const clean = seed.replace(/\/\/[^@/]*@/, '//');
  const scrubbed = await run(['remote', 'set-url', 'origin', clean], { cwd: repoDir });
  if (scrubbed.code !== 0) {
    // Failing to scrub means a live credential is sitting on disk. Removing
    // the remote entirely is the safe fallback — provenance is worth less than
    // a leaked token.
    await run(['remote', 'remove', 'origin'], { cwd: repoDir });
    log.warn?.('[seed] could not rewrite the remote URL; removed it instead');
  }

  return { state: 'cloned', url: safeUrl(seed) };
}

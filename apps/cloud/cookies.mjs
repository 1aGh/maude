// cookies.mjs — the ONE cookie reader of the control plane (G-D2 S2, 2026-12-03).
//
// Byte-exact on purpose. Every reader used to `part.trim()` the pair, and JS `trim()` strips far
// more than the header's own separators: U+00A0, U+1680, U+2000–200A, U+FEFF… A sibling origin
// (any tenant's main origin, any canvas) can set a cookie named ` __Host-maude_session`: the
// browser sees an UNPREFIXED name, so `Domain=cloud.maude.sh` is allowed, and the trimming parser
// read it back as the real `__Host-` cookie ("Cookie Chaos", PortSwigger 2025). Latin-1 bytes such
// as 0xA0 survive header decoding in workerd and Node, so this is reachable, not theoretical.
//
// So: split on `;`, strip only ASCII SP/HTAB around each pair, and IGNORE any pair whose name is
// not an RFC 6265 token. An exotic name is a different cookie nobody reads — never a duplicate of
// a real one, never a lockout.

/** RFC 6265 §4.1.1 cookie-name = token (RFC 2616 §2.2). */
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** The SESSION cookie of cloud.maude.sh: host-only, Secure, Path=/ — no sibling can set it. */
export const SESSION_COOKIE = '__Host-maude_session';
/** The pre-2026-12-03 name: never read again, cleared when a request still carries it. */
export const LEGACY_SESSION_COOKIE = 'maude_session';

/** Every `[name, value]` pair of a Cookie header, in order, byte-exact names only. */
export function parseCookieHeader(header) {
  const pairs = [];
  for (const raw of String(header ?? '').split(';')) {
    const part = raw.replace(/^[ \t]+|[ \t]+$/g, '');
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq);
    if (!TOKEN.test(name)) continue;
    pairs.push([name, part.slice(eq + 1)]);
  }
  return pairs;
}

/** Every value the request carries under exactly `name`. */
export function cookieValues(request, name) {
  return parseCookieHeader(request.headers.get('cookie')).flatMap(([k, v]) =>
    k === name ? [v] : []
  );
}

/** The first value under exactly `name`, or null. */
export function cookieValue(request, name) {
  return cookieValues(request, name)[0] ?? null;
}

/**
 * True when the request carries the `__Host-` session more than once. A `__Host-` cookie is
 * host-only, so a sibling cannot add a second one; two are a broken or tampered jar, and the
 * request is refused (worker.mjs). Only this name counts (defender S6): duplicates of any name a
 * sibling CAN set are ignored, or tossing two of them would sign anybody out.
 */
export function sessionCookieDuplicated(request) {
  return cookieValues(request, SESSION_COOKIE).length > 1;
}

/** The session token: the one `__Host-maude_session`, or null (none, or more than one). */
export function sessionToken(request) {
  const values = cookieValues(request, SESSION_COOKIE);
  return values.length === 1 && values[0] ? values[0] : null;
}

/** Set-Cookie for the session. `__Host-` requires Secure, Path=/ and no Domain. */
export function sessionSetCookie(token, { maxAge = 30 * 24 * 3600 } = {}) {
  return `${SESSION_COOKIE}=${token}; Path=/; Max-Age=${maxAge}; SameSite=Lax; Secure; HttpOnly`;
}

/** Set-Cookie that ends the session cookie in this browser. */
export function sessionClearCookie() {
  return `${SESSION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax; Secure; HttpOnly`;
}

/**
 * Set-Cookie values that clear a legacy `maude_session` this request still carries — the
 * host-only one this Worker used to set, and best-effort a `Domain=` toss on the same host.
 * Empty when the request carries none, so a clean browser gets no extra headers.
 */
export function legacySessionClears(request, host) {
  if (cookieValues(request, LEGACY_SESSION_COOKIE).length === 0) return [];
  const base = `${LEGACY_SESSION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax; Secure; HttpOnly`;
  return host ? [base, `${base}; Domain=${host}`] : [base];
}

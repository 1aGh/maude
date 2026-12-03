// cookies.mjs — the hub's ONE cookie reader (G-D2 S2, 2026-12-03).
//
// Byte-exact on purpose. Every reader used to `.trim()` the name, and JS `trim()` strips far more
// than the header's own separators: U+00A0, U+1680, U+2000–200A, U+FEFF… A sibling origin (another
// tenant's main origin, any canvas) can set a cookie whose name starts with one of them; the
// browser sees a different, unprefixed name (so `Domain=` is allowed), and a trimming parser read
// it back as the real one ("Cookie Chaos", PortSwigger 2025). So: split on `;`, strip only ASCII
// SP/HTAB around each pair, and IGNORE any pair whose name is not an RFC 6265 token. An exotic
// name is a different cookie nobody reads — never a duplicate of a real one.

/** RFC 6265 §4.1.1 cookie-name = token (RFC 2616 §2.2). */
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** Every `[name, rawValue]` pair of a Cookie header (string, or Node's array), byte-exact names. */
export function parseCookieHeader(raw) {
  const header = Array.isArray(raw) ? raw.join('; ') : String(raw ?? '');
  const pairs = [];
  for (const piece of header.split(';')) {
    const part = piece.replace(/^[ \t]+|[ \t]+$/g, '');
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq);
    if (!TOKEN.test(name)) continue;
    pairs.push([name, part.slice(eq + 1)]);
  }
  return pairs;
}

/** Every RAW value a Node request carries under exactly `name`. */
export function cookieValues(request, name) {
  return parseCookieHeader(request?.headers?.cookie).flatMap(([k, v]) => (k === name ? [v] : []));
}

/**
 * The first value under exactly `name`, percent-decoded, or null. A malformed escape is "no
 * cookie": unguarded, `decodeURIComponent` threw out of `onRequest` and the hub process exited
 * (one anonymous `Cookie: maude_studio=%E0`, attacker round-2 R2-1, 2026-08-21).
 */
export function cookieValue(request, name) {
  const [raw] = cookieValues(request, name);
  if (raw === undefined) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

// G-D2 S2 (2026-12-03) — the desktop server's session cookie is read byte-exactly. A trimming
// parser (JS `trim()` strips U+00A0, U+2000–200A, U+FEFF…) read a cookie whose name merely
// started with Unicode whitespace as the real one; a sibling localhost page could set such a
// name. Only SP/HTAB is stripped; a non-token name is a different, ignored cookie.
import { describe, expect, test } from 'bun:test';
import { cookieValue } from '../shell/api-key.ts';

const NBSP = String.fromCharCode(0xa0);
const req = (cookie: string) => new Request('http://localhost/', { headers: { cookie } });

describe('shell cookie names are byte-exact', () => {
  test('a Unicode-whitespace-prefixed name is not the cookie', () => {
    expect(cookieValue(req(`${NBSP}maude_k_abc=evil`), 'maude_k_abc')).toBeNull();
    expect(cookieValue(req(`${NBSP}maude_k_abc=evil; maude_k_abc=good`), 'maude_k_abc')).toBe(
      'good'
    );
  });
  test('SP/HTAB still separate pairs', () => {
    expect(cookieValue(req('a=1;  maude_k_abc=v ;\tb=2'), 'maude_k_abc')).toBe('v');
    expect(cookieValue(req('f g=1'), 'f g')).toBeNull();
  });
});

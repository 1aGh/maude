// G-D3 SF5 (2026-12-03) — what the MAIN origin serves a repo file as is an ALLOWLIST, not a
// denylist of `.js`/`.mjs`. Every type the lane may answer with on the main origin is named here
// and none of them is something a browser executes as script or a worker. A type added to MIME
// later (`.wasm`, `.cjs`, `.xsl`, …) is text on the main origin until somebody allowlists it on
// purpose; the canvas origin keeps MIME as it was.
import { describe, expect, test } from 'bun:test';
import { MAIN_ORIGIN_REPO_TYPES, MIME, repoFileContentType } from '../static-lane.ts';

// script, wasm, and the XML family that can carry XSLT (an `.svg` keeps its inert document CSP)
const EXECUTABLE = /javascript|ecmascript|wasm|xsl|application\/xml|text\/xml|xhtml/i;

describe('main-origin repo file types are an allowlist', () => {
  test('no allowlisted type executes', () => {
    for (const type of Object.values(MAIN_ORIGIN_REPO_TYPES)) {
      expect(type).not.toMatch(EXECUTABLE);
    }
  });

  test('every MIME type the main origin answers with is allowlisted or text', () => {
    for (const e of [...Object.keys(MIME), '.wasm', '.cjs', '.xsl', '.xml', '.unknown', '']) {
      const type = repoFileContentType(e, { mainOrigin: true });
      const allowed =
        type === MAIN_ORIGIN_REPO_TYPES[e] ||
        type === 'text/plain; charset=utf-8' ||
        type === 'application/octet-stream';
      expect(`${e} ${type} ${allowed}`).toBe(`${e} ${type} true`);
      expect(type).not.toMatch(EXECUTABLE);
    }
    expect(repoFileContentType('.js', { mainOrigin: true })).toBe('text/plain; charset=utf-8');
    expect(repoFileContentType('.mjs', { mainOrigin: true })).toBe('text/plain; charset=utf-8');
  });

  test('what the main origin legitimately serves keeps its type', () => {
    for (const e of ['.png', '.svg', '.css', '.woff2', '.mp4', '.json', '.html', '.tsx']) {
      expect(repoFileContentType(e, { mainOrigin: true })).toBe(MIME[e] as string);
    }
  });

  test('the canvas origin is unchanged', () => {
    for (const e of Object.keys(MIME)) {
      expect(repoFileContentType(e, { mainOrigin: false })).toBe(MIME[e] as string);
    }
  });
});

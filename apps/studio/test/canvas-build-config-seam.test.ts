// cell-build-worker-isolation T1 — the canvas build worker never reads a project's Bun config.
//
// Measured in the V1 spike (.ai/plans/notes/cell-build-worker-isolation.md §1): the worker ran Bun
// with `cwd = designRoot`, and Bun honours a `bunfig.toml` in its cwd — `preload = ["./x.ts"]`
// executes arbitrary code before the worker script starts — and auto-loads `.env` from it. Both
// held for the cell's real launch path (compiled binary, `BUN_BE_BUN=1`). The fix pins the config
// (`--config=<empty file>`), refuses dotenv (`--no-env-file`) and moves the cwd out of the design
// root. These tests plant both files in a design root and build.

import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { buildCanvasSandboxed, workerCommand } from '../canvas-build-sandbox.ts';
import { makeSandbox } from './_helpers.ts';

const DOTENV_VALUE = 'T1_FROM_DOTENV_9c2e';

/** A design root carrying a hostile `bunfig.toml` (preload writes `marker`) and a `.env`. */
function plantedRoot() {
  const { root, designRoot } = makeSandbox();
  mkdirSync(join(designRoot, 'ui'), { recursive: true });
  const marker = join(root, 'PRELOAD_RAN');
  writeFileSync(
    join(designRoot, 'pre.ts'),
    `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');\n`
  );
  writeFileSync(join(designRoot, 'bunfig.toml'), 'preload = ["./pre.ts"]\n');
  writeFileSync(join(designRoot, '.env'), `T1_SEAM_FOO=${DOTENV_VALUE}\n`);
  const canvasAbs = join(designRoot, 'ui', 'a.tsx');
  writeFileSync(canvasAbs, 'export default function A() { return <p>hi</p>; }\n');
  return { root, designRoot, marker, canvasAbs };
}

const isInside = (child: string, parent: string) => {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith(sep) && !rel.includes(':'));
};

describe('the build worker ignores a project bunfig.toml and .env', () => {
  test('the REAL worker: a planted preload never runs, and the canvas still builds', async () => {
    const { designRoot, marker, canvasAbs } = plantedRoot();
    const r = await buildCanvasSandboxed({
      designRoot,
      canvasAbs,
      env: { ...process.env, MAUDE_BUN_PATH: process.execPath },
    });
    expect(existsSync(marker)).toBe(false);
    if (!r.ok) throw new Error(`build failed: ${r.error}`);
    expect(r.js.length).toBeGreaterThan(0);
  }, 60_000);

  test('a probe worker sees no dotenv var and a cwd outside the design root', async () => {
    const { root, designRoot, marker, canvasAbs } = plantedRoot();
    // The worker script is swappable through MAUDE_CANVAS_WORKERS (as the other sandbox tests do):
    // this one reports what the spawned process actually got, then fails the build.
    const workers = join(root, 'workers');
    mkdirSync(workers);
    const report = join(root, 'probe.json');
    writeFileSync(
      join(workers, 'canvas-build-worker.ts'),
      `require('node:fs').writeFileSync(${JSON.stringify(report)}, JSON.stringify({\n` +
        `  foo: process.env.T1_SEAM_FOO ?? null,\n` +
        `  cwd: process.cwd(),\n` +
        `}));\n` +
        `process.stdout.write(JSON.stringify({ ok: false, error: 'probe' }));\n`
    );
    const r = await buildCanvasSandboxed({
      designRoot,
      canvasAbs,
      env: { ...process.env, MAUDE_BUN_PATH: process.execPath, MAUDE_CANVAS_WORKERS: workers },
    });
    expect(r.ok).toBe(false);
    expect(existsSync(marker)).toBe(false);
    const seen = JSON.parse(readFileSync(report, 'utf8')) as { foo: string | null; cwd: string };
    expect(seen.foo).toBeNull();
    // realpath on both sides: macOS tmpdir is a symlink into /private.
    const realRoot = require('node:fs').realpathSync(designRoot);
    expect(isInside(seen.cwd, realRoot)).toBe(false);
    expect(isInside(seen.cwd, designRoot)).toBe(false);
  }, 60_000);

  test('the command pins the Bun config and refuses dotenv; cwd is never the design root', () => {
    const { designRoot, canvasAbs } = plantedRoot();
    const { cmd, cwd } = workerCommand({
      bun: '/x/bun',
      designRoot,
      canvasAbs,
      env: { PATH: '/bin' } as NodeJS.ProcessEnv,
    });
    expect(cmd[0]).toBe('/x/bun');
    const config = cmd.find((a) => a.startsWith('--config='));
    expect(config).toBeDefined();
    const configPath = (config as string).slice('--config='.length);
    expect(isInside(configPath, designRoot)).toBe(false);
    expect(readFileSync(configPath, 'utf8')).not.toMatch(/preload/);
    expect(cmd).toContain('--no-env-file');
    // Both flags are Bun's, so they come before the script.
    const script = cmd.findIndex((a) => a.endsWith('canvas-build-worker.ts'));
    expect(cmd.indexOf('--no-env-file')).toBeLessThan(script);
    expect(cmd.indexOf(config as string)).toBeLessThan(script);
    expect(cmd.slice(script + 1, script + 3)).toEqual([designRoot, canvasAbs]);
    expect(isInside(cwd, designRoot)).toBe(false);
    expect(existsSync(cwd)).toBe(true);
  });
});

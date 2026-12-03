// V1 image-lane probe — the HARNESS half (cell-build-worker-isolation T7).
//
// Runs INSIDE a cell container as uid `node` (the studio child's uid), under the image's own Bun
// (`BUN_BE_BUN=1 /app/maude-server`). It drives the image's own sandbox host
// (/maude/apps/studio/canvas-build-sandbox.ts) twice:
//   1. with MAUDE_CANVAS_WORKERS=/probe, so ./canvas-build-worker.ts runs where a build runs and
//      reports what it can reach;
//   2. with the real worker, so a real canvas still builds under the uid switch and seccomp filter.
// Prints one JSON line: { rows: [{ row, pass, detail }] }.

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

const STUDIO = process.env.MAUDE_STUDIO_SRC ?? '/maude/apps/studio';
const { buildCanvasSandboxed } = (await import(
  join(STUDIO, 'canvas-build-sandbox.ts')
)) as typeof import('../../apps/studio/canvas-build-sandbox.ts');

type Row = { row: string; pass: boolean; detail: string };
const rows: Row[] = [];

const root = mkdtempSync('/tmp/probe-');
chmodSync(root, 0o755);
const designRoot = join(root, 'design');
mkdirSync(join(designRoot, 'ui'), { recursive: true });
const canvasAbs = join(designRoot, 'ui', 'probe.tsx');
writeFileSync(
  canvasAbs,
  `import { DesignCanvas, DCArtboard } from '@maude/canvas-lib';
export default function Probe() {
  return (
    <DesignCanvas>
      <DCArtboard id="a" width={200} height={100}><p>probe</p></DCArtboard>
    </DesignCanvas>
  );
}
`
);
writeFileSync(
  join(designRoot, 'probe-pids.json'),
  JSON.stringify({
    harness: process.pid,
    secretRe: process.env.PROBE_SECRET_RE ?? 'SECRET_[A-Z0-9]+_[a-z0-9]+',
  })
);

const env = { ...process.env, MAUDE_WORKSPACE_MODE: '1' } as NodeJS.ProcessEnv;

// 1. the probe worker
const probed = await buildCanvasSandboxed({
  designRoot,
  canvasAbs,
  env: { ...env, MAUDE_CANVAS_WORKERS: '/probe' },
  waitMs: 60_000,
  ceilingMs: 60_000,
});
let leftoverPid = 0;
if (!probed.ok && probed.kind === 'build') {
  try {
    const report = JSON.parse(probed.error) as { rows: Row[]; leftoverPid: number };
    rows.push(...report.rows);
    leftoverPid = report.leftoverPid;
  } catch {
    rows.push({ row: 'probe worker ran', pass: false, detail: probed.error.slice(0, 300) });
  }
} else {
  rows.push({
    row: 'probe worker ran',
    pass: false,
    detail: probed.ok ? 'built?' : `${probed.kind}: ${probed.error.slice(0, 300)}`,
  });
}

// 2. leftovers — the host reaps after the build; give it the 2 s the spike measured against.
await Bun.sleep(2000);
const builderUid = (pid: string) => {
  try {
    return Number(/^Uid:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1]);
  } catch {
    return -1;
  }
};
const lingering = readdirSync('/proc').filter(
  (d) => /^\d+$/.test(d) && (Number(d) === leftoverPid || builderUid(d) === 10002)
);
rows.push({
  row: 'no build process left 2 s after the build',
  pass: leftoverPid > 0 && lingering.length === 0,
  detail:
    leftoverPid > 0
      ? lingering.length
        ? `alive: ${lingering.join(', ')}`
        : `detached pid ${leftoverPid} reaped`
      : 'probe did not report its detached child',
});

// 3. a real canvas, real worker
const real = await buildCanvasSandboxed({
  designRoot,
  canvasAbs,
  env,
  waitMs: 60_000,
  ceilingMs: 60_000,
});
rows.push({
  row: 'a real canvas still builds',
  pass: real.ok === true && real.js.length > 0,
  detail: real.ok ? `${real.js.length} bytes` : `${real.kind}: ${real.error.slice(0, 300)}`,
});

process.stdout.write(
  `${JSON.stringify({ rows, helper: existsSync('/usr/local/libexec/maude/run-as-builder') })}\n`
);
process.exit(0);

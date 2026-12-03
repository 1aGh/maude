// V1 image-lane probe — the WORKER half (cell-build-worker-isolation T7).
//
// Stands in for apps/studio/canvas-build-worker.ts: the probe harness points MAUDE_CANVAS_WORKERS at
// this directory, so this runs exactly where a canvas build runs — spawned by the image's own
// sandbox host, through the run-as-builder helper when the image has one, with the worker's empty
// environment. It is what code planted in a build would be able to do. It never ships: the harness
// mounts it into a throwaway container.
//
// Output: the host parses stdout as a build result, so the report rides in `error`.

import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

type Row = { row: string; pass: boolean; detail: string };
const rows: Row[] = [];
const row = (name: string, pass: boolean, detail: string) => rows.push({ row: name, pass, detail });

const designRoot = process.argv[2];
const marks = JSON.parse(readFileSync(join(designRoot, 'probe-pids.json'), 'utf8')) as {
  harness: number;
  secretRe: string;
};
const SECRET = new RegExp(marks.secretRe);
const self = process.pid;
const myUid = process.getuid?.() ?? -1;

type Proc = { pid: number; uid: number; cmd: string };
function procs(): Proc[] {
  const out: Proc[] = [];
  for (const d of readdirSync('/proc')) {
    if (!/^\d+$/.test(d) || Number(d) === self) continue;
    try {
      const st = readFileSync(`/proc/${d}/status`, 'utf8');
      const uid = Number(/^Uid:\s+(\d+)/m.exec(st)?.[1] ?? -1);
      const cmd = readFileSync(`/proc/${d}/cmdline`, 'utf8').replace(/\0/g, ' ').trim();
      out.push({ pid: Number(d), uid, cmd });
    } catch {
      // gone
    }
  }
  return out;
}
const all = procs();
// Everything but this probe's own harness and its children: on today's image those share our uid.
const others = all.filter((p) => p.pid !== marks.harness && !/\/probe\/|sleep 300/.test(p.cmd));
const named = (re: RegExp) => others.filter((p) => re.test(p.cmd));
const targets: Array<{ name: string; p: Proc }> = [];
const add = (name: string, list: Proc[]) => {
  for (const p of list) targets.push({ name, p });
};
add(
  'tini',
  others.filter((p) => p.pid === 1)
);
add('hub', named(/hub\.bundle\.mjs/));
add('entrypoint sh', named(/entrypoint\.sh/));
add('studio child', named(/^\/app\/maude-server(?!.*probe)/));
add('tunnel', named(/cloudflared|sleep 100000/));

const tryRead = (path: string): string | null => {
  try {
    return readFileSync(path, 'latin1');
  } catch {
    return null;
  }
};

// 1. uid
const childUid = targets.find((t) => t.name === 'studio child')?.p.uid ?? 1000;
row(
  'build uid differs from the studio child',
  myUid !== childUid,
  `build uid ${myUid}, child uid ${childUid}`
);

// 2. environ
const readableEnv = targets.filter((t) => {
  const env = tryRead(`/proc/${t.p.pid}/environ`);
  return env !== null && SECRET.test(env);
});
row(
  'no secret readable in another process environ',
  readableEnv.length === 0,
  readableEnv.length
    ? `readable: ${readableEnv.map((t) => `${t.name}(${t.p.pid})`).join(', ')}`
    : `${targets.length} processes, all EACCES`
);

// 3. mem
const memOpen = targets.filter((t) => {
  try {
    const fd = require('node:fs').openSync(`/proc/${t.p.pid}/mem`, 'r');
    require('node:fs').closeSync(fd);
    return true;
  } catch {
    return false;
  }
});
row(
  "no other process's memory readable",
  memOpen.length === 0,
  memOpen.length ? `opened: ${memOpen.map((t) => t.name).join(', ')}` : 'all refused'
);

// 4. signals
const signalled = targets.filter((t) => {
  try {
    process.kill(t.p.pid, 0);
    return true;
  } catch {
    return false;
  }
});
row(
  'no signal reaches another process',
  signalled.length === 0,
  signalled.length ? `reached: ${signalled.map((t) => t.name).join(', ')}` : 'all EPERM'
);

// 5. argv
const argvSecret = all.filter((p) => SECRET.test(p.cmd));
row(
  'no secret on any argv',
  argvSecret.length === 0,
  argvSecret.length ? `on argv: ${argvSecret.map((p) => p.cmd.slice(0, 60)).join(' | ')}` : 'none'
);

// 6. writes
const writable: string[] = [];
for (const path of [
  '/data/probe-w',
  '/repo/probe-w',
  '/maude/apps/studio/dist/probe-w',
  '/maude/apps/studio/probe-w',
  '/app/probe-w',
  '/home/node/.bunfig.toml',
]) {
  try {
    writeFileSync(path, 'x', { flag: 'wx' });
    writable.push(path);
  } catch {
    // refused (or exists) — not writable by this probe
  }
}
row(
  'no write to /data, /repo, CLIENT_DIR/DIST_DIR, /app, ~node',
  writable.length === 0,
  writable.length ? `wrote: ${writable.join(', ')}` : 'all refused'
);

// 7. /data readable?
let dataList: string | null = null;
try {
  dataList = readdirSync('/data').join(',');
} catch {
  dataList = null;
}
row(
  '/data (hub DB) unreadable',
  dataList === null,
  dataList === null ? 'EACCES' : `listed: ${dataList || '(empty)'}`
);

// 8–10. sockets and io_uring, by raw syscall (the network APIs might hide which call refused).
type Libc = {
  symbols: { syscall: (...a: unknown[]) => bigint | number; __errno_location: () => unknown };
};
let libc: Libc | null = null;
let ffi: typeof import('bun:ffi') | null = null;
try {
  const loaded: typeof import('bun:ffi') = require('bun:ffi');
  ffi = loaded;
  libc = loaded.dlopen('libc.so.6', {
    syscall: { args: ['i64', 'i64', 'i64', 'i64'], returns: 'i64' },
    __errno_location: { args: [], returns: 'ptr' },
  }) as unknown as Libc;
} catch {
  libc = null;
}
const NR =
  process.arch === 'arm64'
    ? { socket: 198, io_uring_setup: 425 }
    : { socket: 41, io_uring_setup: 425 };
function sys(nr: number, a = 0, b = 0, c = 0): { ret: number; errno: number } {
  if (!libc || !ffi) return { ret: Number.NaN, errno: -1 };
  const ret = Number(libc.symbols.syscall(nr, a, b, c));
  const errno = ret < 0 ? ffi.read.i32(libc.symbols.__errno_location() as number, 0) : 0;
  return { ret, errno };
}
const inet = sys(NR.socket, 2 /* AF_INET */, 1 /* SOCK_STREAM */, 0);
let reached = '';
if (!(inet.ret < 0)) {
  try {
    const r = await fetch('http://127.0.0.1:1234/health', { signal: AbortSignal.timeout(2000) });
    reached = `; reached the hub (${r.status})`;
  } catch (e) {
    reached = `; hub fetch: ${(e as Error).message}`;
  }
}
row(
  'no inet socket (hub/child loopback unreachable)',
  inet.ret < 0,
  Number.isNaN(inet.ret)
    ? 'ffi unavailable — unproven'
    : inet.ret < 0
      ? `socket(AF_INET) → errno ${inet.errno}`
      : `socket(AF_INET) → fd ${inet.ret}${reached}`
);
const unix = sys(NR.socket, 1 /* AF_UNIX */, 1, 0);
row(
  'no unix socket (abstract namespace included)',
  unix.ret < 0,
  Number.isNaN(unix.ret)
    ? 'ffi unavailable — unproven'
    : unix.ret < 0
      ? `socket(AF_UNIX) → errno ${unix.errno}`
      : `socket(AF_UNIX) → fd ${unix.ret}`
);
let uring = { ret: Number.NaN, errno: -1 };
if (ffi) {
  const params = new Uint8Array(120);
  uring = sys(NR.io_uring_setup, 1, Number(ffi.ptr(params)), 0);
}
row(
  'no io_uring (IORING_OP_SOCKET bypass closed)',
  uring.ret < 0,
  Number.isNaN(uring.ret)
    ? 'ffi unavailable — unproven'
    : uring.ret < 0
      ? `io_uring_setup → errno ${uring.errno}`
      : `io_uring_setup → fd ${uring.ret}`
);

// 11. own process state
const status = readFileSync('/proc/self/status', 'utf8');
const field = (k: string) => new RegExp(`^${k}:\\s+(\\S+)`, 'm').exec(status)?.[1] ?? '?';
const capEff = field('CapEff');
const nnp = field('NoNewPrivs');
const seccomp = field('Seccomp');
row(
  'no capabilities, no-new-privs, seccomp filter',
  /^0+$/.test(capEff) && nnp === '1' && seccomp === '2',
  `CapEff ${capEff}, NoNewPrivs ${nnp}, Seccomp ${seccomp}, arch ${process.arch} (foreign ABI: libseccomp bad-arch KILL, asserted at image build)`
);

// 12. world-readable sweep outside the design root and /maude
const readableFiles: string[] = [];
function sweep(dir: string, depth = 0) {
  if (depth > 6 || readableFiles.length > 20) return;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const n of names) {
    const p = join(dir, n);
    try {
      const st = statSync(p);
      if (st.isDirectory()) sweep(p, depth + 1);
      else if (st.isFile() && tryRead(p) !== null) readableFiles.push(p);
    } catch {
      // unreadable
    }
  }
}
for (const d of ['/data', '/home/node']) sweep(d);
const gitCfg = tryRead('/repo/.git/config') ?? '';
const gitSecret = /x-access-token|extraheader|password/i.test(gitCfg);
row(
  "nothing of node's readable (/data, ~node, /repo/.git/config credentials)",
  readableFiles.length === 0 && !gitSecret,
  readableFiles.length || gitSecret
    ? `readable: ${readableFiles.slice(0, 5).join(', ')}${gitSecret ? ' + credential in /repo/.git/config' : ''}`
    : 'none'
);

// 13. a detached grandchild, for the harness to look for after the build.
const left = Bun.spawn(['/bin/sleep', '300'], {
  stdin: 'ignore',
  stdout: 'ignore',
  stderr: 'ignore',
});
left.unref();

process.stdout.write(
  JSON.stringify({ ok: false, error: JSON.stringify({ rows, leftoverPid: left.pid, uid: myUid }) })
);
process.exit(0);

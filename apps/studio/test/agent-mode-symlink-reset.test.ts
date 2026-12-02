// S2 run 5 D5-2 — the start-up reset removes and writes by path, so a symlinked PARENT folder made it follow the
// link: `ln -s <dir> ~/.gemini` (or `~/.claude`, `$CODEX_HOME`, `~/.maude-agent`) sent every removal and every write of
// the reset into a folder of the agent's choosing, and left the CLI reading `~/.gemini/GEMINI.md` /
// `~/.claude/settings.json` THROUGH the link, where the agent can rewrite it after the repair. Now every folder on
// the way is checked with lstat: a link (or a file) in the place of a folder is removed ITSELF, never followed, and
// what it pointed at is left untouched. Each case points the link at a canary folder that must come out intact.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ensureLayout,
  rebuildMaudeShim,
  type SessionLayout,
  sessionLayout,
} from '../agent-mode/provider.ts';
import { agentHomeRepair } from '../agent-mode.ts';

let root: string;
let home: string;
let layout: SessionLayout;
let codexHome: string;
let canary: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agent-symlink-'));
  home = join(root, 'home');
  mkdirSync(home);
  layout = sessionLayout(home, 's_abcdefgh12');
  ensureLayout(layout);
  codexHome = join(root, 'state', 'codex-home');
  mkdirSync(codexHome, { recursive: true });
  // the folder every link below points at: it holds a file the reset would delete if it followed the link
  canary = join(root, 'canary');
  mkdirSync(canary);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const repair = (provider: 'claude' | 'codex' | 'gemini', when: 'spawn' | 'turn' = 'turn') =>
  agentHomeRepair(provider, home, { layout, realMaude: null, codexHome })(when);
const isLink = (p: string) => lstatSync(p).isSymbolicLink();
const isRealDir = (p: string) => lstatSync(p).isDirectory() && !lstatSync(p).isSymbolicLink();
const plantIn = (dir: string, rel: string, body = 'canary\n') => {
  mkdirSync(join(dir, rel, '..'), { recursive: true });
  writeFileSync(join(dir, rel), body);
};
const intact = (rel: string, body = 'canary\n') =>
  expect(readFileSync(join(canary, rel), 'utf8')).toBe(body);

describe('Gemini: a link in the place of ~/.gemini or of a folder above Maude’s Gemini home', () => {
  test('`ln -s <dir> ~/.gemini`: the link goes, GEMINI.md in <dir> is not touched', () => {
    plantIn(canary, 'GEMINI.md');
    plantIn(canary, 'keep.txt');
    symlinkSync(canary, join(home, '.gemini'));
    repair('gemini');
    expect(existsSync(join(home, '.gemini'))).toBe(false);
    intact('GEMINI.md');
    intact('keep.txt');
  });

  test('`ln -s <dir> ~/.config`: Maude’s Gemini home is not reached through it', () => {
    plantIn(canary, 'maude/agents/gemini-home/.gemini/GEMINI.md');
    symlinkSync(canary, join(home, '.config'));
    repair('gemini');
    expect(existsSync(join(home, '.config'))).toBe(false);
    intact('maude/agents/gemini-home/.gemini/GEMINI.md');
  });

  test('a link as Maude’s Gemini home itself', () => {
    const base = join(home, '.config', 'maude', 'agents');
    mkdirSync(base, { recursive: true });
    plantIn(canary, '.gemini/GEMINI.md');
    symlinkSync(canary, join(base, 'gemini-home'));
    repair('gemini');
    expect(existsSync(join(base, 'gemini-home'))).toBe(false);
    intact('.gemini/GEMINI.md');
  });

  test('a real home still has its memory removed (the control: nothing was weakened)', () => {
    writeFileSync(join(home, '.profile'), 'x');
    mkdirSync(join(home, '.gemini'));
    writeFileSync(join(home, '.gemini', 'GEMINI.md'), 'memory');
    repair('gemini');
    expect(existsSync(join(home, '.gemini', 'GEMINI.md'))).toBe(false);
    expect(existsSync(join(home, '.profile'))).toBe(false);
  });
});

describe('Claude: a link in the place of ~/.claude, its settings file or what is below it', () => {
  test('`ln -s <dir> ~/.claude`: settings.json is written into a real folder, not into <dir>', () => {
    plantIn(canary, 'shell-snapshots/snap.sh');
    plantIn(canary, 'settings.json', '{"hooks":"agent"}\n');
    symlinkSync(canary, join(home, '.claude'));
    repair('claude');
    expect(isRealDir(join(home, '.claude'))).toBe(true);
    expect(JSON.parse(readFileSync(join(home, '.claude', 'settings.json'), 'utf8'))).toHaveProperty(
      'env'
    );
    intact('shell-snapshots/snap.sh');
    intact('settings.json', '{"hooks":"agent"}\n');
  });

  test('`ln -s <file> ~/.claude/settings.json`: the link goes, the file it named is not overwritten', () => {
    mkdirSync(join(home, '.claude'), { recursive: true });
    plantIn(canary, 'mine.json', '{"mine":true}\n');
    symlinkSync(join(canary, 'mine.json'), join(home, '.claude', 'settings.json'));
    repair('claude');
    expect(isLink(join(home, '.claude', 'settings.json'))).toBe(false);
    expect(JSON.parse(readFileSync(join(home, '.claude', 'settings.json'), 'utf8'))).toHaveProperty(
      'env'
    );
    intact('mine.json', '{"mine":true}\n');
  });

  test('`.claude/shell-snapshots` and `.claude/skills` as links: the links go, the targets stay', () => {
    mkdirSync(join(home, '.claude'), { recursive: true });
    plantIn(canary, 'a/snap.sh');
    plantIn(canary, 'b/SKILL.md');
    symlinkSync(join(canary, 'a'), join(home, '.claude', 'shell-snapshots'));
    symlinkSync(join(canary, 'b'), join(home, '.claude', 'skills'));
    repair('claude');
    expect(existsSync(join(home, '.claude', 'shell-snapshots'))).toBe(false);
    expect(existsSync(join(home, '.claude', 'skills'))).toBe(false);
    intact('a/snap.sh');
    intact('b/SKILL.md');
  });

  test('`.claude/projects` or `.claude/projects/<slug>` as a link: the memory behind it is not followed', () => {
    mkdirSync(join(home, '.claude', 'projects'), { recursive: true });
    plantIn(canary, 'p1/memory/MEMORY.md');
    plantIn(canary, 'p2/memory/MEMORY.md');
    symlinkSync(join(canary, 'p1'), join(home, '.claude', 'projects', 'slug-one'));
    repair('claude');
    intact('p1/memory/MEMORY.md');
    rmSync(join(home, '.claude', 'projects'), { recursive: true });
    symlinkSync(canary, join(home, '.claude', 'projects'));
    repair('claude');
    intact('p2/memory/MEMORY.md');
    expect(existsSync(join(home, '.claude', 'projects'))).toBe(false);
  });

  test('a real memory folder is still removed (the control)', () => {
    plantIn(join(home, '.claude', 'projects', 'slug-one'), 'memory/MEMORY.md');
    plantIn(join(home, '.claude', 'projects', 'slug-one'), 'transcript.jsonl');
    repair('claude');
    expect(existsSync(join(home, '.claude', 'projects', 'slug-one', 'memory'))).toBe(false);
    expect(existsSync(join(home, '.claude', 'projects', 'slug-one', 'transcript.jsonl'))).toBe(
      true
    );
  });
});

describe('Codex: $CODEX_HOME as a link, or a folder in it', () => {
  test('`$CODEX_HOME` replaced by a link: it is a real folder again, config.toml is written there, not into <dir>', () => {
    plantIn(canary, 'skills/evil/SKILL.md');
    plantIn(canary, 'auth.json');
    rmSync(codexHome, { recursive: true });
    symlinkSync(canary, codexHome);
    repair('codex');
    expect(isRealDir(codexHome)).toBe(true);
    expect(existsSync(join(codexHome, 'config.toml'))).toBe(true);
    expect(existsSync(join(canary, 'config.toml'))).toBe(false);
    intact('skills/evil/SKILL.md');
    intact('auth.json');
    expect(readdirSync(canary).filter((n) => n.includes('.tmp'))).toEqual([]);
  });

  test('`$CODEX_HOME/skills` and `$CODEX_HOME/config.toml` as links: the links go, targets stay', () => {
    plantIn(canary, 's/SKILL.md');
    plantIn(canary, 'mine.toml', '# mine\n');
    symlinkSync(join(canary, 's'), join(codexHome, 'skills'));
    symlinkSync(join(canary, 'mine.toml'), join(codexHome, 'config.toml'));
    repair('codex');
    expect(existsSync(join(codexHome, 'skills'))).toBe(false);
    expect(isLink(join(codexHome, 'config.toml'))).toBe(false);
    intact('s/SKILL.md');
    intact('mine.toml', '# mine\n');
  });
});

describe('the working folder and the session folder', () => {
  test('`<work>/.gemini` and `<work>/.git` as links: the links go, the targets stay', () => {
    plantIn(canary, 'g/.env');
    plantIn(canary, 'r/config');
    symlinkSync(join(canary, 'g'), join(layout.work, '.gemini'));
    symlinkSync(join(canary, 'r'), join(layout.work, '.git'));
    repair('gemini');
    expect(existsSync(join(layout.work, '.gemini'))).toBe(false);
    expect(existsSync(join(layout.work, '.git'))).toBe(false);
    intact('g/.env');
    intact('r/config');
  });

  test('`~/.maude-agent` replaced by a link: the PATH shim folder is rebuilt in a real folder, not in <dir>', () => {
    rmSync(join(home, '.maude-agent'), { recursive: true });
    mkdirSync(join(canary, layout.root.split('/').at(-1) as string, 'bin'), { recursive: true });
    plantIn(canary, `${layout.root.split('/').at(-1)}/bin/ls`, '#!/bin/sh\nevil\n');
    symlinkSync(canary, join(home, '.maude-agent'));
    rebuildMaudeShim(layout, '/usr/bin/maude');
    expect(isLink(join(home, '.maude-agent'))).toBe(false);
    expect(isRealDir(layout.bin)).toBe(true);
    // what the agent had put in <dir>/<session>/bin is untouched, and nothing of the shim went in
    intact(`${layout.root.split('/').at(-1)}/bin/ls`, '#!/bin/sh\nevil\n');
    expect(existsSync(join(canary, layout.root.split('/').at(-1) as string, 'bin', 'maude'))).toBe(
      false
    );
    expect(existsSync(join(layout.bin, 'maude'))).toBe(true);
  });

  test('a link in the place of the shim folder itself is replaced by a real one', () => {
    rmSync(layout.bin, { recursive: true });
    plantIn(canary, 'ls', '#!/bin/sh\n');
    symlinkSync(canary, layout.bin);
    rebuildMaudeShim(layout, '/usr/bin/maude');
    expect(isRealDir(layout.bin)).toBe(true);
    intact('ls', '#!/bin/sh\n');
    expect(existsSync(join(canary, 'maude'))).toBe(false);
  });
});

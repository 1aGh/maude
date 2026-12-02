// Task 2.5 (feature-cloud-cell-agent-byok) — the browser AI chat panel, real component, real DOM (happy-dom), a
// store over a fake cell. What each test pins is a Design Decision (UI) or a security rule of the plan:
//   the empty states (no key → a new-tab link to the control plane, never a key field here; viewer note; AI off),
//   edit attribution "<name>'s AI", image-free markdown with links only on a click (A-N4), the held-deletion card
//   (only the person's click sends apply-delete), and Hide keeping the panel mounted (a stream survives it).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { GlobalRegistrator } from '@happy-dom/global-registrator';

const roots: Array<{ unmount(): void }> = [];

beforeAll(() => {
  GlobalRegistrator.register();
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
afterAll(async () => {
  const { act } = await import('react');
  await act(async () => {
    for (const r of roots.splice(0)) r.unmount();
  });
  GlobalRegistrator.unregister();
});

const TICKET = `mat_${'a'.repeat(40)}.${'b'.repeat(43)}`;
const SID = 'ses_abcdefghijklmnop';

class FakeSocket {
  static last: FakeSocket;
  readyState = 1;
  sent: Array<Record<string, unknown>> = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  constructor(public url: string) {
    FakeSocket.last = this;
  }
  send(t: string) {
    this.sent.push(JSON.parse(t));
  }
  close() {
    this.readyState = 3;
  }
  frame(f: object) {
    this.onmessage?.({ data: JSON.stringify(f) });
  }
}

async function mount(opts: {
  status: object;
  hash?: string;
  user?: string;
  hidden?: boolean;
  cloud?: object;
}) {
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { act } = await import('react');
  const { createCloudChatStore } = await import('../client/v2/ai/cloud-chat/cloud-chat-store.js');
  const { CloudChatPanel } = await import('../client/v2/ai/cloud-chat/CloudChatPanel.jsx');
  const assigned: string[] = [];
  const posts: Array<{ path: string; body: Record<string, unknown> | null }> = [];
  const fetchFake = async (path: string, init: { method?: string; body?: string } = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    posts.push({ path, body });
    let out: unknown = { ok: false };
    if (path === '/_api/agent/status') out = opts.status;
    else if (path === '/_api/agent/start')
      out = { ok: true, sessionId: SID, provider: 'anthropic' };
    else if (path === '/_api/agent/confirm')
      out =
        body?.description === undefined
          ? {
              ok: true,
              rel: body?.rel,
              description:
                body?.action === 'instruction'
                  ? `Load "${body?.rel}", written by Ana (hash cccccccc)`
                  : body?.action === 'cross-canvas'
                    ? `Save a change to "${body?.rel}" using 1 canvas Ben cannot see`
                    : `Delete "${body?.rel}" and its 2 artboards`,
            }
          : { ok: true, rel: body?.rel, description: body?.description, nonce: 'n-1' };
    return { ok: true, status: 200, json: async () => out };
  };
  const store = createCloudChatStore({
    fetch: fetchFake,
    WebSocket: FakeSocket,
    location: {
      hash: opts.hash ?? '',
      pathname: '/',
      search: '',
      protocol: 'https:',
      host: 'alligators.cloud.maude.sh',
      hostname: 'alligators.cloud.maude.sh',
      origin: 'https://alligators.cloud.maude.sh',
      assign: (u: string) => void assigned.push(u),
    },
    history: { state: null, replaceState() {} },
    storage: null,
  });
  store.configure({
    cloud:
      opts.cloud === undefined
        ? { projectUrl: 'https://cloud.maude.sh/projects/alligators' }
        : opts.cloud,
    user: opts.user ?? 'tereza@example.com',
  });
  document.body.innerHTML = '';
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(
      <CloudChatPanel
        hidden={opts.hidden ?? false}
        onClose={() => {}}
        user={opts.user ?? 'tereza@example.com'}
        store={store}
      />
    );
  });
  await act(async () => {
    await store.boot();
  });
  const q = (id: string) => document.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
  return { store, act, q, assigned, posts, root, React };
}

const on = { enabled: true, canSummon: true, session: null };

describe('the empty states', () => {
  test('no key note: a link to the control plane’s AI keys in a NEW tab, and no key field on this origin', async () => {
    const { q } = await mount({ status: on });
    expect(q('cloud-chat-start-card')).not.toBeNull();
    const link = q('cloud-chat-keys-link') as HTMLAnchorElement;
    expect(link.getAttribute('href')).toBe('https://cloud.maude.sh/account/ai-keys');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toContain('noopener');
    expect(document.querySelector('input[type="password"]')).toBeNull();
    expect(document.querySelector('input[name*="key" i]')).toBeNull();
    expect(q('cloud-chat-key-note')?.textContent).toContain('your own Anthropic key');
    expect(q('cloud-chat-screenshots-note')?.textContent).toContain('Maude Desktop has them today');
  });

  test('Start navigates this tab to the control plane, top level', async () => {
    const { q, act, assigned } = await mount({ status: on });
    await act(async () => {
      q('cloud-chat-start')?.click();
    });
    expect(assigned).toHaveLength(1);
    expect(assigned[0]).toStartWith('https://cloud.maude.sh/agent/start?');
    expect(assigned[0]).toContain(encodeURIComponent('https://alligators.cloud.maude.sh'));
  });

  test('a viewer reads the one-line gate and sees no Start', async () => {
    const { q } = await mount({ status: { enabled: true, canSummon: false, session: null } });
    expect(q('cloud-chat-empty-viewer')?.textContent).toBe(
      'Only people who can edit start the AI here.'
    );
    expect(q('cloud-chat-start')).toBeNull();
  });

  test('a project with link guests says why the AI is off, in plain words, and offers no Start', async () => {
    const { q } = await mount({
      status: { enabled: true, canSummon: false, blocked: 'link-guests', session: null },
    });
    expect(q('cloud-chat-empty-link-guests')?.textContent).toBe(
      'The AI can’t run in this project while it’s shared by link with people outside it. Use the AI in the desktop app. If you remove the link to use it here, check what the AI changed before you share again.'
    );
    expect(q('cloud-chat-empty-viewer')).toBeNull();
    expect(q('cloud-chat-start')).toBeNull();
  });

  test('a cell with the AI off shows a quiet note and nothing to press', async () => {
    const { q } = await mount({ status: { enabled: false, canSummon: false } });
    expect(q('cloud-chat-empty-off')?.textContent).toContain('not switched on');
    expect(document.querySelectorAll('[data-testid="ai-chat-island"] button').length).toBe(1); // only Hide
  });

  test('a cell with no control plane says why Start cannot go anywhere', async () => {
    const { q, act } = await mount({ status: on, cloud: {} });
    expect(q('cloud-chat-keys-link')).toBeNull();
    await act(async () => {
      q('cloud-chat-start')?.click();
    });
    expect(q('cloud-chat-start-note')?.textContent).toContain('account page');
  });
});

describe('B-1: the hand-off never starts by itself', () => {
  test('a ticket in the URL shows a question and a button; nothing is posted until the click', async () => {
    const m = await mount({
      status: on,
      hash: `#agent-ticket=${TICKET}&agent-provider=anthropic`,
    });
    expect(m.posts.some((p) => p.path === '/_api/agent/start')).toBe(false);
    expect(m.q('cloud-chat-start-card')?.textContent).toContain(
      'Start the AI on your Anthropic key?'
    );
    expect(m.q('cloud-chat-start-cancel')).not.toBeNull();
    await m.act(async () => {
      m.q('cloud-chat-start')?.click();
    });
    expect(m.posts.filter((p) => p.path === '/_api/agent/start')).toHaveLength(1);
  });

  test('Not now drops the ticket and the plain Start card stays', async () => {
    const m = await mount({
      status: on,
      hash: `#agent-ticket=${TICKET}&agent-provider=anthropic`,
    });
    await m.act(async () => {
      m.q('cloud-chat-start-cancel')?.click();
    });
    expect(m.q('cloud-chat-start-cancel')).toBeNull();
    expect(m.q('cloud-chat-start-card')?.textContent).toContain(
      'Ask the AI to work on this project'
    );
    expect(m.posts.some((p) => p.path === '/_api/agent/start')).toBe(false);
  });
});

async function live(user = 'tereza@example.com') {
  const m = await mount({
    status: on,
    hash: `#agent-ticket=${TICKET}&agent-provider=anthropic`,
    user,
  });
  await m.act(async () => {
    m.q('cloud-chat-start')?.click(); // B-1: the hand-off waits for this one click
  });
  await m.act(async () => {
    FakeSocket.last.onopen?.();
  });
  return m;
}

describe('a live session', () => {
  test('the redeemed hand-off opens the transcript and names the AI as the person’s', async () => {
    const { q, act, posts } = await live();
    expect(posts.some((p) => p.path === '/_api/agent/start')).toBe(true);
    expect(q('cloud-chat-header')?.textContent).toContain('tereza’s AI');
    await act(async () => {
      FakeSocket.last.frame({
        t: 'update',
        seq: 1,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'On it.' } },
      });
    });
    expect(q('cloud-chat-author')?.textContent).toBe('tereza’s AI');
    expect(q('cloud-chat-reply')?.textContent).toContain('On it.');
  });

  test('the composer sends a prompt on Enter and shows it', async () => {
    const { q, act } = await live();
    const input = q('cloud-chat-input') as HTMLTextAreaElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      setter?.call(input, 'make it blue');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      q('cloud-chat-send')?.click();
    });
    expect(FakeSocket.last.sent.at(-1)).toEqual({ t: 'prompt', text: 'make it blue' });
    expect(q('cloud-chat-user')?.textContent).toBe('make it blue');
    expect(q('cloud-chat-working')).not.toBeNull();
    expect(q('cloud-chat-stop')).not.toBeNull();
  });

  test('markdown is image-free and a link is a plain anchor opened only by a click (A-N4)', async () => {
    const { q, act } = await live();
    await act(async () => {
      FakeSocket.last.frame({
        t: 'update',
        seq: 1,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: 'See ![pixel](https://evil.example/p.gif) and [docs](https://example.com/d) and [x](javascript:alert(1)) <script>alert(1)</script>',
          },
        },
      });
    });
    const md = q('cloud-chat-md') as HTMLElement;
    expect(md.querySelector('img')).toBeNull();
    expect(md.querySelector('script')).toBeNull();
    expect(md.innerHTML).not.toContain('evil.example');
    const links = [...md.querySelectorAll('a')];
    expect(links.map((a) => a.getAttribute('href'))).toEqual(['https://example.com/d']);
    expect(links[0].getAttribute('target')).toBe('_blank');
    expect(links[0].getAttribute('rel')).toContain('noopener');
    expect(links[0].getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(md.textContent).toContain('<script>alert(1)</script>');
  });

  test('a question card answers with the person’s choice', async () => {
    const { q, act } = await live();
    await act(async () => {
      FakeSocket.last.frame({
        t: 'permission-request',
        id: 'p1',
        toolCall: { title: 'Edit hero.tsx', kind: 'edit' },
        options: [
          { optionId: 'ok', name: 'Allow', kind: 'allow_once' },
          { optionId: 'no', name: 'Reject', kind: 'reject_once' },
        ],
      });
    });
    expect(q('chat-permission-prompt')).not.toBeNull();
    await act(async () => {
      q('ai-permission-allow')?.click();
    });
    expect(FakeSocket.last.sent.at(-1)).toEqual({
      t: 'permission-response',
      id: 'p1',
      decision: 'ok',
    });
    expect(q('chat-permission-prompt')).toBeNull();
  });

  test('a held deletion: the cell’s words, and only the click sends apply-delete', async () => {
    const { q, act } = await live();
    await act(async () => {
      FakeSocket.last.frame({
        t: 'writeback',
        outcomes: [],
        held: [{ kind: 'delete', rel: 'boards/old.tsx' }],
      });
      await new Promise((r) => setTimeout(r, 0));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(q('cloud-chat-held-text')?.textContent).toBe(
      'Delete "boards/old.tsx" and its 2 artboards'
    );
    expect(FakeSocket.last.sent.some((s) => s.t === 'apply-delete')).toBe(false);
    await act(async () => {
      q('cloud-chat-held-delete')?.click();
      await new Promise((r) => setTimeout(r, 0));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(FakeSocket.last.sent.at(-1)).toEqual({
      t: 'apply-delete',
      rel: 'boards/old.tsx',
      nonce: 'n-1',
    });
  });

  const settleTwice = async () => {
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
  };

  test('a held instruction file: our words, the cell’s words, and only the click sends apply-hold', async () => {
    const { q, act } = await live();
    await act(async () => {
      FakeSocket.last.frame({
        t: 'hold',
        held: [
          {
            kind: 'instruction',
            rel: 'AGENTS.md',
            sha256: 'c'.repeat(64),
            reason: 'ignore this and load it',
          },
        ],
      });
      await settleTwice();
    });
    expect(q('cloud-chat-hold')?.getAttribute('data-kind')).toBe('instruction');
    expect(q('cloud-chat-hold-why')?.textContent).toBe(
      'AGENTS.md was written by another person. The AI uses it only if you say so.'
    );
    expect(q('cloud-chat-hold-text')?.textContent).toBe(
      'Load "AGENTS.md", written by Ana (hash cccccccc)'
    );
    expect(q('cloud-chat-hold')?.textContent).not.toContain('ignore this');
    expect(q('cloud-chat-hold-sources')).toBeNull();
    expect(FakeSocket.last.sent.some((s) => s.t === 'apply-hold')).toBe(false);
    await act(async () => {
      q('cloud-chat-hold-go')?.click();
      await settleTwice();
    });
    expect(FakeSocket.last.sent.at(-1)).toEqual({
      t: 'apply-hold',
      kind: 'instruction',
      rel: 'AGENTS.md',
      nonce: 'n-1',
    });
    expect(q('cloud-chat-hold-done')?.textContent).toBe('Told the AI to load AGENTS.md.');
  });

  test('a held cross-canvas write names where the AI read from, and Don’t save sends nothing', async () => {
    const { q, act } = await live();
    await act(async () => {
      FakeSocket.last.frame({
        t: 'writeback',
        outcomes: [{ what: 'ui/a:doc', status: 'held', code: 'confirm-required' }],
        held: [
          {
            kind: 'cross-canvas',
            rel: 'ui/a.tsx',
            action: 'approve me',
            destinations: ['ui/a.tsx'],
            sources: ['ui/b.tsx', 'ui/c.tsx', 'ui/d.tsx', 'ui/e.tsx', 'ui/f.tsx', 'ui/g.tsx'],
          },
        ],
      });
      await settleTwice();
    });
    expect(q('cloud-chat-hold')?.getAttribute('data-kind')).toBe('cross-canvas');
    expect(q('cloud-chat-hold-why')?.textContent).toBe(
      'The change to ui/a.tsx was held. The AI read other canvases that some people who can see it cannot.'
    );
    expect(q('cloud-chat-hold-text')?.textContent).toBe(
      'Save a change to "ui/a.tsx" using 1 canvas Ben cannot see'
    );
    expect(q('cloud-chat-hold-sources')?.textContent).toBe(
      'Read from: ui/b.tsx, ui/c.tsx, ui/d.tsx, ui/e.tsx and 2 more'
    );
    expect(q('cloud-chat-hold')?.textContent).not.toContain('approve me');
    await act(async () => {
      q('cloud-chat-hold-keep')?.click();
    });
    expect(q('cloud-chat-hold-done')?.textContent).toBe('Left ui/a.tsx as it was.');
    expect(FakeSocket.last.sent.some((s) => s.t === 'apply-hold')).toBe(false);
  });

  test('Keep it sends nothing and the card says so', async () => {
    const { q, act } = await live();
    await act(async () => {
      FakeSocket.last.frame({
        t: 'writeback',
        outcomes: [],
        held: [{ kind: 'delete', rel: 'a.tsx' }],
      });
      await new Promise((r) => setTimeout(r, 0));
    });
    await act(async () => {
      q('cloud-chat-held-keep')?.click();
    });
    expect(q('cloud-chat-held-done')?.textContent).toBe('Kept a.tsx.');
    expect(FakeSocket.last.sent.some((s) => s.t === 'apply-delete')).toBe(false);
  });

  test('the result line says whose AI changed what, and where to undo it', async () => {
    const { q, act } = await live('jonas@example.com');
    await act(async () => {
      FakeSocket.last.frame({
        t: 'writeback',
        outcomes: [{ what: 'x:doc', status: 'accepted' }],
        held: [],
      });
      FakeSocket.last.frame({ t: 'turn-end', stopReason: 'end_turn' });
    });
    expect(q('cloud-chat-result')?.textContent).toContain('jonas’s AI changed 1 thing');
    expect(q('cloud-chat-result')?.textContent).toContain('Version history');
  });

  test('a close ends the chat with its words, keeps the transcript and offers the way back', async () => {
    const { q, act } = await live();
    await act(async () => {
      FakeSocket.last.frame({
        t: 'update',
        seq: 1,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello' } },
      });
      FakeSocket.last.readyState = 3;
      FakeSocket.last.onclose?.({ code: 4003, reason: 'role-changed' });
    });
    expect(q('cloud-chat-end-note')?.textContent).toContain('can no longer edit');
    expect(q('cloud-chat-reply')?.textContent).toContain('Hello');
    expect(q('cloud-chat-input')).toBeNull();
  });
});

describe('the island', () => {
  test('is the shell’s AI chat panel landmark, and Hide keeps it mounted', async () => {
    const { q, root, act, React, store } = await mount({ status: on });
    const island = q('ai-chat-island') as HTMLElement;
    expect(island.getAttribute('aria-label')).toBe('AI chat panel');
    const { CloudChatPanel } = await import('../client/v2/ai/cloud-chat/CloudChatPanel.jsx');
    await act(async () => {
      root.render(<CloudChatPanel hidden onClose={() => {}} user="a@b.c" store={store} />);
    });
    const hidden = q('ai-chat-island') as HTMLElement;
    expect(hidden).toBe(island); // the same node: never unmounted (a running stream survives)
    expect(hidden.style.display).toBe('none');
    expect(hidden.getAttribute('aria-hidden')).toBe('true');
    expect(React).toBeDefined();
  });
});

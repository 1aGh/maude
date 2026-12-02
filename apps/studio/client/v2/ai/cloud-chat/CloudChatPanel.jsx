// client/v2/ai/cloud-chat/CloudChatPanel.jsx — the AI chat panel of a Maude Cloud project, in the browser
// (plan feature-cloud-cell-agent-byok, Task 2.5; Design Decisions (UI) 1–4).
//
// The desktop's ChatPanel (panels/ChatPanel.jsx) runs Claude Code on this Mac through the Tauri shell. This is
// its browser sibling: the same island frame, header and cards, a smaller transcript, the same frames
// (`/_ws/acp`) over the cell's relay (`/_ws/agent`). Which face shows is `viewOf(state)`:
//
//   loading   asking the cell whether the AI is on
//   off       the cell has it switched off: a quiet note
//   viewer    Can view / Can comment: "Only people who can edit start the AI here."
//   start     the Start card — the key note (a new-tab link to the control plane's AI keys, never a key field
//             on this origin) and the one button that hands off to the control plane
//   live      the transcript, a question card when the AI asks, a held card when it wants to delete, to load
//             another person's instruction file or to save a change that used other canvases, and the composer
//   ended     the same transcript with why it closed, and the way back
//
// NOT DRIVABLE BY CANVAS CODE (D-N3). This file and the store add no `message` listener and answer no shell
// event but "focus the field" (⌘/): a prompt is only ever sent by the composer's own button or Enter.
//
// The island is `hidden`, never unmounted (DDR-123), so a running turn keeps streaming while the panel is folded.

import { useCallback, useEffect, useRef, useState } from 'react';
import { StIcon } from '../../../shell/icons.jsx';
import { reasonProps } from '../../access/disabled-reason.js';
import { FOCUS_AI_EVENT, focusComposer } from '../panel-focus.js';
import PermissionCard from '../PermissionCard.jsx';
import { aiAuthorLabel, NOTES, PROVIDER_LABEL, parseMarkdown, viewOf } from './cloud-chat-model.js';
import { cloudChat as defaultStore, useCloudChat } from './cloud-chat-store.js';

// ───────────────────────────────────────────────────────────────── markdown, drawn

function Inline({ nodes }) {
  return nodes.map((n, i) => {
    const key = `${i}:${n.type}`;
    if (n.type === 'link')
      return (
        // A link is a click the person makes: it opens in a new tab, tells the site nothing about this one.
        <a
          key={key}
          href={n.href}
          target="_blank"
          rel="noopener noreferrer nofollow"
          referrerPolicy="no-referrer"
        >
          {n.text}
        </a>
      );
    if (n.type === 'code') return <code key={key}>{n.text}</code>;
    if (n.type === 'strong') return <strong key={key}>{n.text}</strong>;
    if (n.type === 'em') return <em key={key}>{n.text}</em>;
    return <span key={key}>{n.text}</span>;
  });
}

export function Markdown({ text }) {
  const blocks = parseMarkdown(text);
  return (
    <div className="cc-md" data-testid="cloud-chat-md">
      {blocks.map((b, i) => {
        const key = `${i}:${b.type}`;
        if (b.type === 'code')
          return (
            <pre key={key} className="cc-code">
              <code>{b.text}</code>
            </pre>
          );
        if (b.type === 'ul' || b.type === 'ol') {
          const Tag = b.type;
          return (
            <Tag key={key}>
              {b.items.map((it, j) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: a list item has no id; the list is rebuilt whole
                <li key={j}>
                  <Inline nodes={it} />
                </li>
              ))}
            </Tag>
          );
        }
        return (
          <p key={key} className={b.strong ? 'cc-md-h' : undefined}>
            <Inline nodes={b.inline} />
          </p>
        );
      })}
    </div>
  );
}

// ───────────────────────────────────────────────────────────────── the transcript

function Item({ it, caption }) {
  if (it.kind === 'user')
    return (
      <div className="cc-msg cc-msg--user" data-testid="cloud-chat-user">
        {it.text}
      </div>
    );
  if (it.kind === 'agent')
    return (
      <div className="cc-msg cc-msg--ai" data-testid="cloud-chat-reply">
        {caption ? (
          <span className="cc-who" data-testid="cloud-chat-author">
            {caption}
          </span>
        ) : null}
        <Markdown text={it.text} />
      </div>
    );
  if (it.kind === 'tool')
    return (
      <div className="cc-tool" data-status={it.status} data-testid="cloud-chat-tool">
        <span className="cc-tool-dot" aria-hidden="true" />
        <span className="cc-tool-t">{it.title}</span>
      </div>
    );
  if (it.kind === 'result')
    return (
      <p className="cc-result" data-testid="cloud-chat-result">
        {it.text}
      </p>
    );
  return (
    <p
      className={`cc-note${it.tone === 'error' ? ' cc-note--error' : ''}`}
      role={it.tone === 'error' ? 'alert' : undefined}
      data-testid={it.tone === 'error' ? 'cloud-chat-error' : 'cloud-chat-note'}
    >
      {it.text}
    </p>
  );
}

/**
 * Our own words for each kind of held thing (never the AI's): the card's title, what was held and why, the
 * two buttons, and the line it settles to. The cell's description of the exact action follows, verbatim.
 */
const HELD_COPY = {
  delete: {
    title: 'The AI wants to delete something',
    label: 'The AI asks before deleting',
    keep: 'Keep it',
    go: 'Delete',
    goClass: 'btn btn--sm btn--danger',
    failed: (rel) => `${rel} could not be deleted. Ask the AI to try again.`,
    settled: { done: (rel) => `Deleted ${rel}.`, kept: (rel) => `Kept ${rel}.` },
  },
  instruction: {
    title: 'The AI found instructions from someone else',
    label: 'The AI asks before loading instructions',
    why: (rel) => `${rel} was written by another person. The AI uses it only if you say so.`,
    keep: 'Don’t load',
    go: 'Load it',
    goClass: 'btn btn--sm',
    failed: (rel) => `${rel} could not be loaded. Ask the AI to try again.`,
    settled: {
      sent: (rel) => `Told the AI to load ${rel}.`,
      kept: (rel) => `Left ${rel} out.`,
    },
  },
  'cross-canvas': {
    title: 'The AI wants to save a change that uses other canvases',
    label: 'The AI asks before saving a change',
    why: (rel, h) =>
      h.sources?.length
        ? `The change to ${rel} was held. The AI read other canvases that some people who can see it cannot.`
        : `The change to ${rel} was held. The AI could not tell who can see the canvases it used.`,
    keep: 'Don’t save',
    go: 'Save it',
    goClass: 'btn btn--sm',
    failed: (rel) => `The change to ${rel} could not be confirmed. Ask the AI to try again.`,
    settled: {
      sent: (rel) => `Told the AI to save the change to ${rel}.`,
      kept: (rel) => `Left ${rel} as it was.`,
    },
  },
};

/** Where the AI read from, as plain text: a few names, then a count. */
function sourcesLine(sources) {
  if (!sources?.length) return null;
  const shown = sources.slice(0, 4).join(', ');
  const more = sources.length - 4;
  return more > 0 ? `${shown} and ${more} more` : shown;
}

/** A thing the AI asked for waits for this card: our words, the cell's words, then the person's click. */
function HeldCard({ held, onConfirm, onKeep }) {
  const { step, kind, rel } = held;
  const copy = HELD_COPY[kind] ?? HELD_COPY.delete;
  const settled = copy.settled[step];
  if (settled) {
    return (
      <p
        className="cc-note"
        data-testid={kind === 'delete' ? 'cloud-chat-held-done' : 'cloud-chat-hold-done'}
      >
        {settled(rel)}
      </p>
    );
  }
  const isHold = kind !== 'delete';
  // the line the card shows under its title — and what the go button says while it is off (it is off until the
  // project has said what the action would do)
  const waiting =
    step === 'failed'
      ? copy.failed(rel)
      : (held.description ?? 'Asking the project what this would do…');
  const from = isHold ? sourcesLine(held.sources) : null;
  return (
    // biome-ignore lint/a11y/useSemanticElements: an inline card of answer buttons in the chat, not a form fieldset
    <div
      className="ai-nc ai-nc-perm"
      role="group"
      aria-label={copy.label}
      data-testid={isHold ? 'cloud-chat-hold' : 'cloud-chat-held'}
      data-kind={kind}
      data-step={step}
    >
      <p className="ai-nc-t">
        <span className="ai-nc-ic ai-nc-ic--ask" aria-hidden="true">
          <StIcon name="help" size={14} />
        </span>
        <span className="ai-nc-tt">{copy.title}</span>
      </p>
      {isHold ? (
        <p className="ai-nc-d" data-testid="cloud-chat-hold-why">
          {copy.why(rel, held)}
        </p>
      ) : null}
      <p className="ai-nc-d" data-testid={isHold ? 'cloud-chat-hold-text' : 'cloud-chat-held-text'}>
        {waiting}
      </p>
      {from ? (
        <p className="ai-nc-d" data-testid="cloud-chat-hold-sources">
          {`Read from: ${from}`}
        </p>
      ) : null}
      <span className="ai-nc-a">
        <button
          type="button"
          className="btn btn--sm"
          data-testid={isHold ? 'cloud-chat-hold-keep' : 'cloud-chat-held-keep'}
          onClick={() => onKeep(held.key)}
        >
          {copy.keep}
        </button>
        <button
          type="button"
          className={copy.goClass}
          data-testid={isHold ? 'cloud-chat-hold-go' : 'cloud-chat-held-delete'}
          disabled={step !== 'ready'}
          {...reasonProps(step !== 'ready', waiting)}
          onClick={() => onConfirm(held.key)}
        >
          {copy.go}
        </button>
      </span>
    </div>
  );
}

// ───────────────────────────────────────────────────────────────── the faces

function StartCard({ state, links, onStart, onDismissHandoff }) {
  const provider = state.provider;
  const name = PROVIDER_LABEL[provider] ?? 'AI';
  const handoff = state.handoff;
  return (
    <div className="cc-card" data-testid="cloud-chat-start-card">
      <p className="cc-title">
        {handoff ? `Start the AI on your ${name} key?` : 'Ask the AI to work on this project'}
      </p>
      <p className="cc-p">
        It works on a copy of the project, and what it changes comes back as one edit in Version
        history that you can undo.
      </p>
      <p className="cc-p" data-testid="cloud-chat-key-note">
        {NOTES.keyNeeded(provider)}{' '}
        {links ? (
          <a
            href={links.keysUrl}
            target="_blank"
            rel="noopener noreferrer"
            data-testid="cloud-chat-keys-link"
          >
            Add or change your {name} key
          </a>
        ) : null}
      </p>
      {state.startNote ? (
        <p className="cc-note cc-note--error" role="alert" data-testid="cloud-chat-start-note">
          {state.startNote}
        </p>
      ) : null}
      <button
        type="button"
        className="btn btn--primary"
        data-testid="cloud-chat-start"
        disabled={state.conn === 'starting'}
        onClick={onStart}
      >
        {state.conn === 'starting' ? 'Starting…' : 'Start the AI'}
      </button>
      {handoff ? (
        <button
          type="button"
          className="btn"
          data-testid="cloud-chat-start-cancel"
          disabled={state.conn === 'starting'}
          onClick={onDismissHandoff}
        >
          Not now
        </button>
      ) : null}
      <p className="cc-fine" data-testid="cloud-chat-screenshots-note">
        {NOTES.screenshots}
      </p>
    </div>
  );
}

function Composer({ open, running, onSend, onStop }) {
  const [text, setText] = useState('');
  const submit = () => {
    if (onSend(text)) setText('');
  };
  return (
    <div className="chat-input-wrap cc-composer">
      <textarea
        className="chat-input cc-input"
        data-testid="cloud-chat-input"
        aria-label="Message the AI"
        rows={2}
        value={text}
        placeholder={open ? 'Ask the AI to change something…' : 'The AI is not connected'}
        disabled={!open}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            submit();
          }
        }}
      />
      {running ? (
        <button
          type="button"
          className="btn btn--sm"
          data-testid="cloud-chat-stop"
          onClick={onStop}
        >
          Stop
        </button>
      ) : (
        <button
          type="button"
          className="btn btn--sm btn--primary"
          data-testid="cloud-chat-send"
          disabled={!open || !text.trim()}
          {...reasonProps(!open, 'The AI is not connected')}
          onClick={submit}
        >
          Send
        </button>
      )}
    </div>
  );
}

function Thread({ state, label, store }) {
  const feedRef = useRef(null);
  useEffect(() => {
    const el = feedRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [state.items, state.perms.length, state.running]);
  const held = Object.values(state.held);
  return (
    <>
      <div
        className="chat-feed cc-feed"
        ref={feedRef}
        data-testid="cloud-chat-feed"
        aria-live="polite"
      >
        {state.checkout === 'filling' ? (
          <p className="cc-note" data-testid="cloud-chat-checkout">
            Copying the project for the AI…
          </p>
        ) : null}
        {state.items.map((it, i) => {
          const prev = state.items[i - 1];
          const caption = it.kind === 'agent' && prev?.kind !== 'agent' && prev?.kind !== 'tool';
          return <Item key={it.id} it={it} caption={caption ? label : null} />;
        })}
        {state.running ? (
          <p className="cc-working" data-testid="cloud-chat-working">
            Working…
          </p>
        ) : null}
        {held.map((h) => (
          <HeldCard
            key={h.key}
            held={h}
            onConfirm={(key) => void store.confirmHeld(key)}
            onKeep={(key) => store.keepHeld(key)}
          />
        ))}
      </div>
      {state.perms.length ? (
        <div className="ai-nc-slot" data-testid="cloud-chat-perm-slot">
          <PermissionCard
            key={state.perms[0].id}
            request={state.perms[0]}
            queueLength={state.perms.length}
            onRespond={(decision) => store.respondPermission(state.perms[0].id, decision)}
          />
        </div>
      ) : null}
    </>
  );
}

function Ended({ state, store }) {
  const end = state.end;
  return (
    <div className="cc-ended" data-testid="cloud-chat-ended">
      <p className="cc-note" data-testid="cloud-chat-end-note">
        {end?.note}
      </p>
      <span className="cc-actions">
        {end?.reconnect ? (
          <button
            type="button"
            className="btn btn--sm"
            data-testid="cloud-chat-reconnect"
            onClick={() => void store.reconnect()}
          >
            Reconnect
          </button>
        ) : null}
        {end?.restart ? (
          <button
            type="button"
            className="btn btn--sm btn--primary"
            data-testid="cloud-chat-restart"
            onClick={() => {
              store.dismissEnd();
              store.beginHandoff(state.provider);
            }}
          >
            Start again
          </button>
        ) : null}
        <button
          type="button"
          className="btn btn--sm btn--ghost"
          data-testid="cloud-chat-dismiss"
          onClick={() => store.dismissEnd()}
        >
          Clear
        </button>
      </span>
    </div>
  );
}

// ───────────────────────────────────────────────────────────────── the panel

/**
 * @param {object} p
 * @param {boolean} p.hidden        the island is `hidden`, never unmounted
 * @param {boolean} [p.resizing]
 * @param {number} [p.width]
 * @param {() => void} p.onClose    Hide
 * @param {string|null} [p.user]    who is signed in (`cfg.cloud.user`) — the "<name>'s AI" label
 * @param {object} [p.store]        the chat store (tests inject one; the page has one)
 */
export function CloudChatPanel({
  hidden = false,
  resizing = false,
  width,
  onClose,
  user = null,
  store = defaultStore,
}) {
  const state = useCloudChat(store);
  const cloudChat = store;
  const ref = useRef(null);
  const wasHidden = useRef(hidden);
  const view = viewOf(state);
  const label = aiAuthorLabel(user);
  const links = cloudChat.links();

  // Opening: focus the field once the panel has painted (a composer exists only in a live session).
  useEffect(() => {
    const opened = wasHidden.current && !hidden;
    wasHidden.current = hidden;
    if (!opened) return undefined;
    const id = requestAnimationFrame(() => focusComposer(ref.current));
    return () => cancelAnimationFrame(id);
  }, [hidden]);

  // ⌘/ with the panel already showing — the only shell event this panel answers, and it only moves focus.
  useEffect(() => {
    const on = () => {
      if (!hidden) focusComposer(ref.current);
    };
    window.addEventListener(FOCUS_AI_EVENT, on);
    return () => window.removeEventListener(FOCUS_AI_EVENT, on);
  }, [hidden]);

  const onSend = useCallback((t) => store.sendPrompt(t), [store]);
  const live = view === 'live';

  let body;
  if (view === 'loading') {
    body = (
      <p className="cc-note" data-testid="cloud-chat-loading">
        Checking the AI…
      </p>
    );
  } else if (view === 'off') {
    body = (
      <p className="cc-note" data-testid="cloud-chat-empty-off">
        {NOTES.off}
      </p>
    );
  } else if (view === 'linkGuests') {
    body = (
      <p className="cc-note" data-testid="cloud-chat-empty-link-guests">
        {NOTES.linkGuests}
      </p>
    );
  } else if (view === 'viewer') {
    body = (
      <p className="cc-note" data-testid="cloud-chat-empty-viewer">
        {NOTES.viewer}
      </p>
    );
  } else if (view === 'start') {
    body = (
      <StartCard
        state={state}
        links={links}
        onStart={() =>
          state.handoff ? cloudChat.startHandoff() : cloudChat.beginHandoff(state.provider)
        }
        onDismissHandoff={() => cloudChat.dismissHandoff()}
      />
    );
  } else {
    body = (
      <>
        <Thread state={state} label={label} store={store} />
        {view === 'ended' ? (
          <Ended state={state} store={store} />
        ) : (
          <Composer
            open={state.conn === 'open'}
            running={state.running}
            onSend={onSend}
            onStop={() => cloudChat.cancel()}
          />
        )}
        {state.conn === 'connecting' ? (
          <p className="cc-note" data-testid="cloud-chat-connecting">
            Connecting to the AI…
          </p>
        ) : null}
      </>
    );
  }

  return (
    <aside
      ref={ref}
      className={`sh-rpanel ai-island cc-island${resizing ? ' is-resizing' : ''}`}
      style={{
        ...(width ? { width, flexBasis: width } : {}),
        ...(hidden ? { display: 'none' } : {}),
      }}
      aria-label="AI chat panel"
      aria-hidden={hidden || undefined}
      data-testid="ai-chat-island"
      data-cloud-chat={view}
    >
      <div className="chat-bar chat-bar--v2" data-testid="cloud-chat-header">
        <span className="chat-hd-spark" aria-hidden="true">
          <StIcon name="sparkle" size={14} />
        </span>
        <span className="chat-hd-title">{live || view === 'ended' ? label : 'AI chat'}</span>
        {live ? (
          <button
            type="button"
            className="btn btn--sm btn--ghost"
            data-testid="cloud-chat-end"
            onClick={() => void cloudChat.stop()}
          >
            End session
          </button>
        ) : null}
        <button
          type="button"
          className="sh-iconbtn"
          data-testid="cloud-chat-hide"
          aria-label="Hide the AI chat panel"
          title="Hide the AI chat panel"
          onClick={onClose}
        >
          <StIcon name="chevron-down" size={14} />
        </button>
      </div>
      <div className="sh-rp-body sh-rp-body--chat cc-body" data-testid="cloud-chat-body">
        {body}
      </div>
    </aside>
  );
}

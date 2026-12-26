// #239 — "I can't rewrite the texts, they always go back": on a canvas whose words live in a list and reach the page
// through a component (`<Field>{shot.vo}</Field>`), every text edit was refused and the old words came back.
import { describe, expect, test } from 'bun:test';

import { applyTextEdit } from '../canvas-edit.ts';

const SRC = `import { DCArtboard, DesignCanvas } from '@maude/canvas-lib';
const SHOTS = [
  { id: "today", vo: "Finále 2025, fumble.", note: "tam", mode: "history" },
  { id: "s2", vo: "Kluk z obranné lajny.", note: "tam", mode: "today" },
];
function Field({ label, children }: any) {
  return (
    <div data-cd-id="field">
      <span data-cd-id="label">{label}</span>
      <p data-cd-id="value">{children}</p>
    </div>
  );
}
export default function Board() {
  return (
    <DesignCanvas>
      {SHOTS.map((shot) => (
        <DCArtboard key={shot.id} id={shot.id} label="x" width={10} height={10}>
          <Field label="Voice-over">{shot.vo}</Field>
          <Field label="Poznámka">{shot.note}</Field>
          <Field label="Zdroj">Archiv &amp; Hudl</Field>
        </DCArtboard>
      ))}
    </DesignCanvas>
  );
}
`;
const edit = (id: string, before: string, text: string, occurrence = 0) =>
  applyTextEdit('/c.tsx', SRC, id, text, { before, occurrence }).source;

describe('a text handed down through a component', () => {
  test('from a list: the words in the list change', () => {
    const out = edit('value', 'Kluk z obranné lajny.', 'Kluk, 97 kilo.', 3);
    expect(out).toContain('vo: "Kluk, 97 kilo."');
    expect(out).toContain('vo: "Finále 2025, fumble."');
  });

  test('written between the tags of the component: changed there, escaped', () => {
    expect(edit('value', 'Archiv & Hudl', 'Hudl < archiv', 2)).toContain(
      '<Field label="Zdroj">Hudl &lt; archiv</Field>'
    );
  });

  test('a non-breaking space typed by the tie rule is the same word', () => {
    expect(edit('value', 'Kluk z obranné lajny.', 'x y', 3)).toContain('vo: "x y"');
  });

  test('words written as often as the page shows them: the one in the same place', () => {
    const out = applyTextEdit('/c.tsx', SRC, 'value', 'jinde', {
      before: 'tam',
      same: { index: 1, count: 2 },
    }).source;
    expect(out).toContain('vo: "Finále 2025, fumble.", note: "tam"');
    expect(out).toContain('vo: "Kluk z obranné lajny.", note: "jinde"');
  });

  test('words written twice are not guessed; a name in the code is not a text', () => {
    expect(() => edit('value', 'tam', 'jinam', 1)).toThrow('dynamic');
    expect(() => edit('value', 'history', 'x')).toThrow('dynamic');
  });
});

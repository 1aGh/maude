// A line break typed in a text (⇧↵) stays one: JSX joins the lines of plain text, and a page folds them.
import { expect, test } from 'bun:test';

import { applyTextEdit } from '../canvas-edit.ts';

const SRC = `export default () => (
  <DCArtboard id="a"><p data-cd-id="t" style={{ margin: "0" }}>Hello</p></DCArtboard>
);
`;

test('⇧↵ keeps the line break, and says so in the style', () => {
  const one = applyTextEdit('a.tsx', SRC, 't', 'Jedna\nDva & "tři"').source;
  expect(one).toContain('>{"Jedna\\nDva & \\"tři\\""}</p>');
  expect(one).toContain('whiteSpace: "pre-line"');
  // edited again, back to one line: still a string, still editable
  expect(applyTextEdit('a.tsx', one, 't', 'Jedna').source).toContain('>{"Jedna"}</p>');
  // a plain edit is written as it always was
  expect(applyTextEdit('a.tsx', SRC, 't', 'Ahoj').source).toContain('>Ahoj</p>');
});

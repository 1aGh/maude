// Two people draw on the same artboard at the same moment: each new object goes in as the artboard's last child, so
// both insertions sit at one point of the source. One of them used to be refused and its author's object vanished.

import { describe, expect, test } from 'bun:test';

import { mergeSource } from '../sync/source-merge.ts';

const base = `<DCArtboard id="a"><div data-cd-id="rectangle" style={{ left: "1px" }} /></DCArtboard>\n`;
const add = (el: string) => base.replace('</DCArtboard>', `${el}</DCArtboard>`);
const rect = (id: string, left: number) =>
  `<div data-cd-id="${id}" style={{ left: "${left}px" }} />`;

const merged = (ours: string, theirs: string, from = base) => {
  const m = mergeSource(from, ours, theirs);
  return m.ok ? m.merged : m.reason;
};

describe('two insertions at one point', () => {
  test('both objects stay, the accepted one first', () => {
    expect(merged(add(rect('ellipse', 5)), add(rect('line', 9)))).toBe(
      add(rect('line', 9) + rect('ellipse', 5))
    );
  });

  test('the same id twice: ours takes the next free number', () => {
    expect(merged(add(rect('rectangle-2', 5)), add(rect('rectangle-2', 9)))).toBe(
      add(rect('rectangle-2', 9) + rect('rectangle-3', 5))
    );
  });

  test('elements with children, on lines of their own', () => {
    const lines = '<main>\n  <p>One</p>\n</main>\n';
    const put = (t: string) => lines.replace('</p>\n', `</p>\n  ${t}\n`);
    expect(merged(put('<p>Mine</p>'), put('<h2>Theirs</h2>'), lines)).toBe(
      '<main>\n  <p>One</p>\n  <h2>Theirs</h2>\n  <p>Mine</p>\n</main>\n'
    );
  });

  test('an empty artboard', () => {
    const empty = '<DCArtboard id="a"></DCArtboard>';
    const put = (t: string) => empty.replace('></', `>${t}</`);
    expect(merged(put('<p>A</p>'), put('<p>B</p>'), empty)).toBe(put('<p>B</p><p>A</p>'));
  });

  test('anything that is not whole elements is still an overlap', () => {
    const style = `<p style={{ color: "red" }}>x</p>`;
    const put = (t: string) => style.replace(' }}', `, ${t} }}`);
    expect(merged(put('top: 1'), put('left: 2'), style)).toBe('overlap');
    expect(merged('ab1', 'ab2', 'ab')).toBe('overlap');
  });

  test('beside an unrelated edit of either side', () => {
    const ours = add(rect('ellipse', 5)).replace('"1px"', '"7px"');
    const m = merged(ours, add(rect('line', 9)));
    // the order of the two depends on how the diff cut them; nothing else does
    expect([
      add(rect('line', 9) + rect('ellipse', 5)).replace('"1px"', '"7px"'),
      add(rect('ellipse', 5) + rect('line', 9)).replace('"1px"', '"7px"'),
    ]).toContain(m);
  });
});

describe('⌘Z of an object beside one a teammate has added since', () => {
  // the undo merges "take mine away" (ours) with "theirs went in" (theirs), both from the page that held mine
  const withMine = add(rect('ellipse', 5));

  test('theirs right after mine', () => {
    const theirs = add(rect('ellipse', 5) + rect('rectangle-2', 9));
    expect(merged(base, theirs, withMine)).toBe(add(rect('rectangle-2', 9)));
    expect(merged(theirs, base, withMine)).toBe(add(rect('rectangle-2', 9)));
  });

  test('theirs right before mine', () => {
    const theirs = add(rect('line', 9) + rect('ellipse', 5));
    expect(merged(base, theirs, withMine)).toBe(add(rect('line', 9)));
  });

  test('theirs taken back too: both neighbours go', () => {
    const both = add(rect('ellipse', 5) + rect('rectangle-2', 9));
    const withoutMine = add(rect('rectangle-2', 9));
    const withoutTheirs = add(rect('ellipse', 5));
    expect(merged(withoutMine, withoutTheirs, both)).toBe(base);
    expect(merged(withoutTheirs, withoutMine, both)).toBe(base);
  });

  test('something changed INSIDE mine is still an overlap', () => {
    expect(merged(base, withMine.replace('"5px"', '"55px"'), withMine)).toBe('overlap');
  });
});

// instance-place + edit-ops/make-component — what a change to one instance of a component writes, and where.
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  applyDeleteElement,
  applyDuplicateElement,
  applyEdit,
  applyInstanceText,
  editStyles,
  ownComponents,
  resolveEditScope,
  writeIdInArtboard,
  writeIdsInArtboard,
} from '../canvas-edit.ts';
import { transpileCanvasSource } from '../canvas-pipeline.ts';
import { componentInsert } from '../edit-ops/insert-component.ts';
import { componentName, makeComponent } from '../edit-ops/make-component.ts';
import type { ResolvedEditOp } from '../edit-ops/types.ts';

const F = '/abs/ui/Cards.tsx';
const canvas = (def: string, a: string, b = '', head = '') => `${head}${def}
export default function Cards() {
  return (
    <DesignCanvas>
      <DCArtboard id="a" label="A" width={700} height={600}>
        ${a}
      </DCArtboard>
      <DCArtboard id="b" label="B" width={700} height={600}>
        ${b}
      </DCArtboard>
    </DesignCanvas>
  );
}
`;
const CARD = `function Card({ title }: { title: string }) {
  return (
    <div data-cd-id="card" style={{ position: "absolute", left: "10px", top: "10px" }}>
      <p data-cd-id="card-title">{title}</p>
    </div>
  );
}
`;
const parses = (src: string) => transpileCanvasSource(F, src).js.length > 0;
const usages = (src: string) => src.match(/<Card [^>]*\/>/g) ?? [];

const dir = mkdtempSync(join(tmpdir(), 'maude-instance-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('where a change to an instance is written', () => {
  const src = canvas(CARD, '<Card title="One" />', '<Card title="Two" />');

  test('the like object is counted in its artboard, not in the file', () => {
    const id = writeIdInArtboard(F, src, 'card', 'b', 0);
    expect(id).not.toBe('card');
    const out = applyEdit(F, src, id, 'style.left', '"40px"').source;
    expect(usages(out)[0]).toBe('<Card title="One" />');
    expect(usages(out)[1]).toContain('left: "40px"');
    expect(parses(out)).toBe(true);
  });

  test('the component learns to take the style, and the instance wins over it', () => {
    const id = writeIdInArtboard(F, src, 'card', 'a', 0);
    let out = applyEdit(F, src, id, 'style.left', '"40px"').source;
    expect(out).toContain('function Card({ style, title }: { style?: object; title: string })');
    expect(out).toContain('top: "10px", ...style }}');
    // a later change of the component stays before the instance's own
    out = applyEdit(F, out, 'card', 'style.color', '"red"').source;
    expect(out).toContain('color: "red", ...style }}');
  });

  test.each([
    [
      'function Card() {\n  return <div data-cd-id="card">x</div>;\n}\n',
      'function Card({ style }) {',
    ],
    ['const Card = () => <div data-cd-id="card">x</div>;\n', 'const Card = ({ style }) =>'],
    [
      'function Card(props) {\n  return <div data-cd-id="card">x</div>;\n}\n',
      'style={props.style}',
    ],
  ])('%s takes a style too', (def, want) => {
    const s = canvas(def, '<Card />', '<Card />');
    const out = applyEdit(
      F,
      s,
      writeIdInArtboard(F, s, 'card', 'b', 0),
      'style.left',
      '"1px"'
    ).source;
    expect(out).toContain(want);
    expect(parses(out)).toBe(true);
  });

  test('a layer inside belongs to the component, whichever instance it was picked in', () => {
    expect(writeIdInArtboard(F, src, 'card-title', 'b', 0)).toBe('card-title');
    const out = applyEdit(F, src, 'card-title', 'style.color', '"red"', 1).source;
    expect(out).toContain('<p style={{ color: "red" }} data-cd-id="card-title">');
    const del = applyDeleteElement(F, src, 'card-title', 1).source;
    expect(usages(del)).toHaveLength(2);
    expect(del).not.toContain('card-title');
  });

  test('one object put beside another: a layer does not leave its component, the instances move', () => {
    const [a, b] = writeIdsInArtboard(
      F,
      src,
      [
        { id: 'card-title', artboard: 'a', index: 0 },
        { id: 'card', artboard: 'b', index: 0 },
      ],
      true
    );
    expect(a).not.toBe('card-title');
    expect(b).not.toBe('card');
    expect(a).not.toBe(b);
  });

  test('instances drawn by a loop stay one element of the file', () => {
    const s = canvas(
      CARD,
      '{["x", "y"].map((t) => <Card key={t} title={t} />)}',
      '<Card title="Two" />'
    );
    expect(writeIdInArtboard(F, s, 'card', 'a', 1)).toBe('card');
    expect(writeIdInArtboard(F, s, 'card', 'b', 0)).not.toBe('card');
  });

  test('an instance inside another component is found through it', () => {
    const s = canvas(
      `${CARD}function Row() {\n  return <div data-cd-id="row"><Card title="a" /><Card title="b" /></div>;\n}\n`,
      '<Row />'
    );
    const out = applyEdit(
      F,
      s,
      writeIdInArtboard(F, s, 'card', 'a', 1),
      'style.left',
      '"9px"'
    ).source;
    expect(usages(out)[1]).toContain('left: "9px"');
    expect(usages(out)[0]).not.toContain('9px');
  });

  test('a component used once: removed and copied as a whole, restyled where it is written', () => {
    const s = canvas(CARD, '<Card title="One" />');
    expect(applyDeleteElement(F, s, 'card', 0).source).not.toContain('<Card ');
    const dup = applyDuplicateElement(F, s, 'card', 0).source;
    expect(usages(dup)).toHaveLength(2);
    expect(parses(dup)).toBe(true);
    expect(applyEdit(F, s, 'card', 'style.color', '"red"').source).toContain(
      'top: "10px" , color: "red" }}>'
    );
  });
});

describe('the words of one instance', () => {
  const say = (src: string, artboard: string, text: string, id = 'card-title') =>
    applyInstanceText(F, src, { id, artboard, index: 0, text });

  test('a fixed text becomes a prop with the old words as its default', () => {
    const s = canvas(CARD.replace('{title}', 'Latte'), '<Card title="1" />', '<Card title="2" />');
    const out = say(s, 'b', 'Mocca "XL"') ?? '';
    expect(out).toContain('{ cardTitle = "Latte", title }: { cardTitle?: string; title: string }');
    expect(out).toContain('<p data-cd-id="card-title">{cardTitle}</p>');
    expect(out).toContain('<Card title="1" />');
    expect(out).toContain('<Card title="2" cardTitle={"Mocca \\"XL\\""} />');
    expect(parses(out)).toBe(true);
    // and the other one after it
    expect(say(out, 'a', 'Flat white')).toContain('<Card title="1" cardTitle="Flat white" />');
  });

  test('words that are a prop already are written on this instance', () => {
    const s = canvas(CARD, '<Card title="1" />', '<Card />');
    expect(say(s, 'a', 'x')).toContain('<Card title="x" />');
    expect(say(s, 'b', 'y')).toContain('<Card title="y" />');
  });

  test('used once, or drawn by a loop: not this writer', () => {
    expect(say(canvas(CARD, '<Card title="1" />'), 'a', 'x')).toBeNull();
    const loop = '{["x"].map((t) => <Card key={t} title={t} />)}';
    expect(say(canvas(CARD, loop, '<Card title="2" />'), 'a', 'x')).toBeNull();
  });
});

describe('a style that is a variable', () => {
  test('the shared look stays, the object says its own part after it', () => {
    const s = canvas('const box = { padding: 8 };\n', '<div data-cd-id="x" style={box}>x</div>');
    const out = applyEdit(F, s, 'x', 'style.left', '"4px"').source;
    expect(out).toContain('style={{ ...box, left: "4px" }}');
  });
});

describe('"All 2"', () => {
  test('the component changes and no instance keeps its own value', async () => {
    const f = join(dir, 'All.tsx');
    writeFileSync(
      f,
      canvas(
        CARD.replace('{ title }', '{ style, title }').replace('"10px" }}>', '"10px", ...style }}>'),
        '<Card title="One" style={{ left: "1px", color: "red" }} />',
        '<Card title="Two" style={{ left: "2px" }} />'
      )
    );
    await editStyles(f, [{ id: 'card' }], [{ key: 'left', value: '7px' }], undefined, true);
    const out = readFileSync(f, 'utf8');
    expect(out).toContain('left: "7px", top: "10px", ...style');
    expect(out).toContain('color: "red"');
    expect(out).not.toMatch(/left: "[12]px"/);
  });
});

describe('placing one of the canvas’s own components', () => {
  test('listed by name; a new instance starts from the values one has, at its own place', () => {
    const s = canvas(CARD, '<Card title="One" />', '');
    expect(ownComponents(F, s)).toEqual(['Card']);
    const out = componentInsert.apply(s, {
      op: 'component.insert',
      file: F,
      targets: [],
      params: { component: 'Card', artboard: 'b', at: { x: 30, y: 40 } },
    } as unknown as ResolvedEditOp).source;
    expect(out).toContain(
      '<Card style={{ position: "absolute" , left: "30px" , top: "40px" }} data-cd-id="card-2" title="One" />'
    );
    expect(out).toContain('...style }}');
    expect(out).not.toContain('@maude/ds');
    expect(parses(out)).toBe(true);
  });
});

describe('object.make-component', () => {
  const src = canvas(
    '// the canvas\n',
    `<div data-cd-id="karta-napoje" data-dc-element="Karta nápoje" style={{ position: "absolute", left: "5px", top: "6px", background: "red" }}>
          <p data-cd-id="nazev">Latte</p>
        </div>`
  );
  const run = (source: string, id = 'karta-napoje') =>
    makeComponent.apply(source, {
      op: 'object.make-component',
      file: F,
      targets: [{ artboard: 'a', element: id }],
      params: {},
    } as unknown as ResolvedEditOp).source;

  test('the look goes into the component, the place and the id stay with the instance', () => {
    const out = run(src);
    expect(out).toContain('function KartaNapoje({ style, ...rest }');
    expect(out).toContain('data-cd-id="karta-napoje-main"');
    expect(out).toContain('{ background: "red", ...style }');
    expect(out).toContain(
      '<KartaNapoje data-cd-id="karta-napoje" style={{ position: "absolute", left: "5px", top: "6px" }} />'
    );
    expect(out.indexOf('function KartaNapoje')).toBeLessThan(out.indexOf('// the canvas'));
    expect(parses(out)).toBe(true);
    const dup = applyDuplicateElement(F, out, 'karta-napoje').source;
    expect(dup.match(/<KartaNapoje /g)).toHaveLength(2);
    expect(resolveEditScope(F, dup, 'karta-napoje')).toMatchObject({
      reason: 'component',
      componentName: 'KartaNapoje',
      affects: 2,
      root: true,
    });
  });

  test('refused for a component and for what the code around fills in', () => {
    const made = run(src);
    expect(() => run(made)).toThrow('component already');
    const loop = canvas('', '{["x"].map((t) => <p data-cd-id="t" key={t}>{t}</p>)}');
    expect(() => run(loop, 't')).toThrow('filled in by the code');
  });

  test('names', () => {
    expect(componentName('Karta nabídky', new Set())).toBe('KartaNabidky');
    expect(componentName('Karta', new Set(['Karta', 'Karta2']))).toBe('Karta3');
    expect(componentName('123', new Set())).toBe('Component');
  });
});

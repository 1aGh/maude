// edit-ops/make-component.ts — `object.make-component` (⌥⌘K): what a person drew becomes a component of this canvas.
//
// The object's JSX moves into a function of its own, right above the canvas, and `<Card data-cd-id="card" style={{
// position, left, top }} />` stands where it was: the canvas looks exactly the same. From then on ⌘D, ⌥-drag and paste
// make instances of it, a change to an instance stays on that one, and a change to a layer inside shows in all.
//
// The instance keeps the object's id (its comments, arrows and history stay with it) and the component hands every
// attribute it is given on to its root (`...rest`): each instance has an id, a name, a lock and an eye of its own.
//
//   targets   [object]          one plain element; several objects are framed first
//   params    name?             what to call it; absent = the layer's own name
//
// Where it stands belongs to the instance (position, left, top …), how it looks to the component. Refused for a
// component, and for JSX that reads values of the code around it (a prop, a loop's item): moving it would break it.

import MagicString from 'magic-string';
import { parseSync } from 'oxc-parser';

import { CanvasEditError } from '../canvas-edit.ts';
import { generateElementId, usedIds, walkIdElements } from '../element-ids.ts';
import { lineIndent, reindent } from './siblings.ts';
import type { EditOp } from './types.ts';

// biome-ignore lint/suspicious/noExplicitAny: oxc-parser AST nodes are heterogeneous.
type AnyNode = any;

export const ONE_OBJECT = 'Select one object. Frame several first (⌥⌘G), then make a component.';
export const IS_COMPONENT = 'This is a component already.';
export const READS_AROUND =
  'This object is filled in by the code around it, so it cannot become a component here. Ask AI to do it.';

/** The keys that say where the object stands; everything else is how it looks. */
const PLACE = new Set([
  'position',
  'left',
  'top',
  'right',
  'bottom',
  'zIndex',
  'z-index',
  'order',
  'alignSelf',
  'align-self',
  'justifySelf',
  'justify-self',
  'gridColumn',
  'grid-column',
  'gridRow',
  'grid-row',
  'gridArea',
  'grid-area',
]);

const childrenOf = (node: AnyNode): AnyNode[] => {
  const out: AnyNode[] = [];
  for (const k of Object.keys(node)) {
    if (k === 'type' || k === 'start' || k === 'end' || k === 'loc' || k === 'range') continue;
    const v = node[k];
    if (Array.isArray(v)) {
      for (const c of v) if (c && typeof c.type === 'string') out.push(c);
    } else if (v && typeof v === 'object' && typeof v.type === 'string') out.push(v);
  }
  return out;
};

const attrOf = (el: AnyNode, name: string): AnyNode =>
  (el.openingElement?.attributes ?? []).find(
    (a: AnyNode) => a?.type === 'JSXAttribute' && a.name?.name === name
  );

/** "Karta nabídky" → "KartaNabidky"; free in this file ("Karta2" when Karta is taken). */
export function componentName(wanted: string, taken: ReadonlySet<string>): string {
  const plain = wanted
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join('')
    .replace(/^[0-9]+/, '')
    .slice(0, 48);
  const cased = plain.charAt(0).toUpperCase() + plain.slice(1);
  const base = cased || 'Component';
  let name = base;
  for (let n = 2; taken.has(name); n++) name = `${base}${n}`;
  return name;
}

/** Every name written in the file: a new component must not shadow one. */
function namesIn(program: AnyNode): Set<string> {
  const out = new Set<string>();
  const visit = (n: AnyNode): void => {
    if ((n.type === 'Identifier' || n.type === 'JSXIdentifier') && typeof n.name === 'string')
      out.add(n.name);
    for (const c of childrenOf(n)) visit(c);
  };
  visit(program);
  return out;
}

/** The names a statement or a parameter declares. */
function declared(node: AnyNode, into: Set<string>): void {
  if (!node) return;
  switch (node.type) {
    case 'Identifier':
      into.add(node.name);
      return;
    case 'ObjectPattern':
      for (const p of node.properties ?? []) declared(p.value ?? p.argument, into);
      return;
    case 'ArrayPattern':
      for (const e of node.elements ?? []) declared(e, into);
      return;
    case 'AssignmentPattern':
      declared(node.left, into);
      return;
    case 'RestElement':
      declared(node.argument, into);
      return;
    case 'VariableDeclaration':
      for (const d of node.declarations ?? []) declared(d.id, into);
      return;
    case 'FunctionDeclaration':
    case 'ClassDeclaration':
      declared(node.id, into);
  }
}

/** Does `el` read a name that only the function around it knows? */
function readsAround(program: AnyNode, el: AnyNode): boolean {
  const around = new Set<string>();
  const collect = (n: AnyNode): void => {
    if (!(n.start <= el.start && n.end >= el.end) || n === el) return;
    if (n.type === 'FunctionDeclaration' || /FunctionExpression$/.test(n.type))
      for (const p of n.params?.items ?? n.params ?? []) declared(p.pattern ?? p, around);
    if (n.type === 'BlockStatement' || n.type === 'FunctionBody')
      for (const st of n.body ?? n.statements ?? []) declared(st, around);
    for (const c of childrenOf(n)) collect(c);
  };
  for (const st of program.body ?? []) collect(st);
  if (around.size === 0) return false;
  let hit = false;
  const visit = (n: AnyNode, parent: AnyNode, key: string): void => {
    if (hit) return;
    if (n.type === 'Identifier' && around.has(n.name)) {
      const isName =
        (parent?.type === 'MemberExpression' && key === 'property' && !parent.computed) ||
        (parent?.type === 'Property' && key === 'key' && !parent.computed && !parent.shorthand);
      if (!isName) hit = true;
    }
    if (n.type === 'JSXIdentifier' && key === 'name' && around.has(n.name)) hit = true;
    for (const k of Object.keys(n)) {
      const v = n[k];
      for (const c of Array.isArray(v) ? v : [v])
        if (c && typeof c === 'object' && typeof c.type === 'string') visit(c, n, k);
    }
  };
  visit(el, null, '');
  return hit;
}

export const makeComponent: EditOp = {
  id: 'object.make-component',
  apply(source, req) {
    const id = req.targets[0]?.element ?? '';
    const fail = (message: string): never => {
      throw new CanvasEditError(message, { canvas: req.file, id });
    };
    if (req.targets.length !== 1) return fail(ONE_OBJECT);
    const parsed = parseSync(req.file, source, { sourceType: 'module' });
    if (parsed.errors?.length) return fail('This canvas does not parse.');
    const program = parsed.program as AnyNode;
    let el: AnyNode = null;
    const find = (n: AnyNode): void => {
      if (el) return;
      if (n.type === 'JSXElement' && attrOf(n, 'data-cd-id')?.value?.value === id) el = n;
      else for (const c of childrenOf(n)) find(c);
    };
    find(program);
    if (!el) return fail('That object is not on this canvas.');
    const tag = el.openingElement.name;
    if (tag?.type !== 'JSXIdentifier' || !/^[a-z]/.test(tag.name)) return fail(IS_COMPONENT);
    if (readsAround(program, el)) return fail(READS_AROUND);

    const wanted = req.params.name;
    const shown = attrOf(el, 'data-dc-element')?.value?.value;
    const name = componentName(
      typeof wanted === 'string' && wanted.trim()
        ? wanted
        : typeof shown === 'string' && shown.trim()
          ? shown
          : id.replace(/-\d+$/, ''),
      namesIn(program)
    );

    // the look stays, the place goes with the instance
    const look = new MagicString(source);
    const place: string[] = [];
    const style = attrOf(el, 'style');
    const obj = style?.value?.expression;
    if (!style) look.appendLeft(tag.end, ' style={style}');
    else if (obj?.type !== 'ObjectExpression')
      look.overwrite(
        style.value.start,
        style.value.end,
        obj ? `{{ ...(${source.slice(obj.start, obj.end)}), ...style }}` : '{style}'
      );
    else {
      const kept: string[] = [];
      for (const p of obj.properties ?? []) {
        const key = p.key?.name ?? p.key?.value;
        const text = source.slice(p.start, p.end);
        if (typeof key === 'string' && PLACE.has(key)) place.push(text);
        else kept.push(text);
      }
      look.overwrite(obj.start, obj.end, `{ ${[...kept, '...style'].join(', ')} }`);
    }
    const own = attrOf(el, 'data-cd-id');
    const walk = walkIdElements(source, req.file);
    const mainId = generateElementId(
      { tag: tag.name, dcElement: `${id}-main` },
      usedIds(walk.ok ? walk.elements : [])
    );
    look.overwrite(own.value.start, own.value.end, JSON.stringify(mainId));
    look.appendLeft(
      own.end,
      attrOf(el, 'data-dc-element')
        ? ' {...rest}'
        : ` data-dc-element=${JSON.stringify(name)} {...rest}`
    );
    for (const mark of ['data-cd-locked', 'data-cd-hidden']) {
      const at = attrOf(el, mark);
      if (at) look.remove(at.start, at.end);
    }
    const top = (program.body ?? []).find((n: AnyNode) => n.start <= el.start && n.end >= el.end);
    if (!top) return fail('That object is not on this canvas.');
    const jsx = reindent(look.slice(el.start, el.end), lineIndent(source, el.start), '    ');
    const typed = /\.tsx$/i.test(req.file) ? ': { style?: object; [attr: string]: unknown }' : '';
    const definition = `function ${name}({ style, ...rest }${typed}) {\n  return (\n    ${jsx}\n  );\n}\n\n`;

    const out = new MagicString(source);
    out.overwrite(
      el.start,
      el.end,
      `<${name} data-cd-id=${JSON.stringify(id)}${place.length ? ` style={{ ${place.join(', ')} }}` : ''} />`
    );
    // above the statement and its own comment
    const lead = (program.comments ?? parsed.comments ?? []).filter(
      (c: AnyNode) => c.end <= top.start && source.slice(c.end, top.start).trim() === ''
    );
    out.appendLeft(lead.length ? lead[0].start : top.start, definition);
    return {
      source: out.toString(),
      created: [{ artboard: req.targets[0]?.artboard ?? '', element: id }],
    };
  },
};

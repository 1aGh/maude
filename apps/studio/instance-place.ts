// instance-place.ts — which JSX element a change to a component INSTANCE belongs to.
//
// A component used three times draws three objects that all carry one `data-cd-id`: the id of the element at the top
// of its definition. What a person does to one of them (move, resize, recolour, delete) belongs to the `<Card/>` they
// touched; what they do to a layer inside it belongs to the definition, and shows in every instance. This module
// answers both questions from the source alone, and teaches a component to take a `style` when it does not yet —
// without that, a size or a place written on `<Card/>` would change nothing on the canvas.
//
// The words are the instance's too: typing in one card's title makes the title a prop of the component, with the old
// words as its default, and writes the new ones on that `<Card/>` ({@link instanceText}).
//
// Pure: bytes and a parsed program in, a node or new bytes out.

// biome-ignore lint/suspicious/noExplicitAny: oxc-parser AST nodes are heterogeneous.
type AnyNode = any;

/** One JSX element as the id walker reads it (canvas-edit.ts `collectElementsFull`). */
export interface WalkedElement {
  id: string;
  componentName: string;
  /** the first element of its component: what an instance looks like from outside */
  isFrameRoot: boolean;
  tag: string | null;
  node: AnyNode;
}

const kids = (node: AnyNode): AnyNode[] => {
  const out: AnyNode[] = [];
  for (const k of Object.keys(node)) {
    if (k === 'loc' || k === 'range' || k === 'start' || k === 'end' || k === 'type') continue;
    const v = node[k];
    if (Array.isArray(v)) {
      for (const c of v) if (c && typeof c.type === 'string') out.push(c);
    } else if (v && typeof v === 'object' && typeof v.type === 'string') out.push(v);
  }
  return out;
};

const isFn = (n: AnyNode): boolean =>
  n?.type === 'ArrowFunctionExpression' ||
  n?.type === 'FunctionExpression' ||
  n?.type === 'FunctionDeclaration';

const attrText = (el: AnyNode, name: string): string | null => {
  for (const a of el?.openingElement?.attributes ?? []) {
    if (a?.type !== 'JSXAttribute' || a.name?.name !== name) continue;
    const v = a.value?.type === 'JSXExpressionContainer' ? a.value.expression : a.value;
    return typeof v?.value === 'string' ? v.value : null;
  }
  return null;
};

/** The function a component name stands for in this file. */
function functionOf(program: AnyNode, name: string): AnyNode | null {
  let found: AnyNode = null;
  const visit = (n: AnyNode): void => {
    if (found || !n) return;
    if (n.type === 'FunctionDeclaration' && n.id?.name === name) found = n;
    else if (n.type === 'VariableDeclarator' && n.id?.name === name && isFn(n.init)) found = n.init;
    else for (const c of kids(n)) visit(c);
  };
  visit(program);
  return found;
}

/** Is `el` drawn once per item of a list? */
export function isRepeated(program: AnyNode, el: AnyNode): boolean {
  let hit = false;
  const visit = (n: AnyNode, loop: boolean): void => {
    if (hit || !(n.start <= el.start && n.end >= el.end)) return;
    if (n === el) {
      hit = loop;
      return;
    }
    const call = n.type === 'CallExpression';
    for (const c of kids(n)) visit(c, loop || (call && isFn(c)));
  };
  visit(program, false);
  return hit;
}

/** The instances of `name` drawn in one artboard, in the order they are drawn. */
export function drawnInstances(
  program: AnyNode,
  all: readonly WalkedElement[],
  name: string,
  artboard: string
): { usages: AnyNode[]; repeated: boolean } | null {
  const board = all.find(
    (e) => e.tag === 'DCArtboard' && attrText(e.node, 'id') === artboard
  )?.node;
  if (!board) return null;
  const local = new Set(all.map((e) => e.componentName).filter(Boolean));
  const usages: AnyNode[] = [];
  let repeated = false;
  const visit = (n: AnyNode, inside: readonly string[], loop: boolean): void => {
    if (n.type === 'JSXElement') {
      const tag =
        n.openingElement?.name?.type === 'JSXIdentifier' ? n.openingElement.name.name : null;
      if (tag === name) {
        usages.push(n);
        if (loop) repeated = true;
      }
      if (tag && local.has(tag) && tag !== name && !inside.includes(tag)) {
        const fn = functionOf(program, tag);
        if (fn?.body) visit(fn.body, [...inside, tag], loop);
      }
    }
    // a function handed to a call draws its elements once per item (`rows.map((r) => <Card/>)`)
    if (n.type === 'CallExpression') {
      visit(n.callee, inside, loop);
      for (const a of n.arguments ?? []) if (a) visit(a, inside, loop || isFn(a));
      return;
    }
    for (const c of kids(n)) visit(c, inside, loop);
  };
  visit(board, [], false);
  return { usages, repeated };
}

/**
 * The element a change to `id` is written on, for the object at `index` among the like ones of `artboard`: the
 * `<Card/>` it is drawn by when `id` is the top of a component, `id` itself for everything else — a plain object, a
 * layer inside a component, or an instance drawn by a loop (one element in the file, nothing to tell them apart).
 */
export function instanceWriteId(
  program: AnyNode,
  all: readonly WalkedElement[],
  id: string,
  artboard: string,
  index: number,
  opts: {
    /** a layer inside the component stands for the whole instance too */
    whole?: boolean;
    /** the object itself is moved, copied or wrapped (not restyled) */
    structural?: boolean;
  } = {}
): string {
  const target = all.find((e) => e.id === id);
  if (!target?.componentName || !(target.isFrameRoot || opts.whole)) return id;
  const drawn = drawnInstances(program, all, target.componentName, artboard);
  if (!drawn || drawn.repeated) return id;
  // a component used once is the object it draws: its look stays in the one place it is written, unless the
  // component was made to take one
  const once = all.filter((e) => e.tag === target.componentName).length === 1;
  if (once && !opts.structural && !takesStyle(program, target.componentName)) return id;
  const usage = drawn.usages[index];
  return (usage && all.find((e) => e.node === usage)?.id) ?? id;
}

const isStyleArg = (n: AnyNode): boolean =>
  (n?.type === 'Identifier' && n.name === 'style') ||
  ((n?.type === 'MemberExpression' || n?.type === 'StaticMemberExpression') &&
    n.property?.name === 'style');

/** `...style` / `...props.style`: the place in an inline style where the instance's own look comes in. */
export const isStyleSpread = (p: AnyNode): boolean =>
  p?.type === 'SpreadElement' && isStyleArg(p.argument);

const unwrap = (n: AnyNode): AnyNode => {
  let x = n;
  while (x?.type === 'ParenthesizedExpression') x = x.expression;
  return x;
};

/** The one element a component returns, or null when it may return different ones (or a fragment). */
function soleRoot(fn: AnyNode): AnyNode | null {
  const body = unwrap(fn.body);
  if (body?.type === 'JSXElement') return body;
  if (body?.type !== 'BlockStatement' && body?.type !== 'FunctionBody') return null;
  const returns: AnyNode[] = [];
  const visit = (n: AnyNode): void => {
    if (isFn(n)) return;
    if (n.type === 'ReturnStatement') returns.push(n);
    else for (const c of kids(n)) visit(c);
  };
  for (const st of body.body ?? body.statements ?? []) visit(st);
  const only = returns.length === 1 ? unwrap(returns[0].argument) : null;
  return only?.type === 'JSXElement' ? only : null;
}

const styleAttrOf = (root: AnyNode): AnyNode =>
  (root.openingElement?.attributes ?? []).find(
    (a: AnyNode) => a?.type === 'JSXAttribute' && a.name?.name === 'style'
  );

/** Does a `style` written on `<Name …>` already reach what it draws? */
export function takesStyle(program: AnyNode, name: string): boolean {
  const fn = functionOf(program, name);
  const root = fn && soleRoot(fn);
  if (!root) return false;
  const expr = styleAttrOf(root)?.value?.expression;
  if (!expr) return false;
  if (isStyleArg(expr)) return true;
  return expr.type === 'ObjectExpression' && (expr.properties ?? []).some(isStyleSpread);
}

interface Insertion {
  at: number;
  text: string;
}

/**
 * The insertions that make component `name` take a `style`: the prop in its parameters and `...style` at the end of
 * the inline style of its one root element. Null when that cannot be done without rewriting it (it is not in this
 * file, returns different elements, its root is another component, takes a computed style).
 */
export function styleDoor(program: AnyNode, name: string): Insertion[] | null {
  const fn = functionOf(program, name);
  const root = fn && soleRoot(fn);
  const tag = root?.openingElement?.name;
  if (!root || tag?.type !== 'JSXIdentifier' || !/^[a-z]/.test(tag.name)) return null;
  const out: Insertion[] = [];
  let word = 'style';
  const params = fn.params?.items ?? fn.params ?? [];
  const first = params[0]?.pattern ?? params[0];
  if (!first) {
    // `function Card() {` / `const Card = () =>`: the brackets are the first pair after the name
    return null;
  }
  if (first.type === 'Identifier') word = `${first.name}.style`;
  else if (first.type === 'ObjectPattern') {
    const has = (first.properties ?? []).some(
      (p: AnyNode) => p?.type === 'Property' && p.key?.name === 'style'
    );
    if (has) {
      const own = first.properties.find((p: AnyNode) => p?.key?.name === 'style');
      if (own.value?.type !== 'Identifier' || own.value.name !== 'style') return null;
    } else {
      out.push({ at: first.start + 1, text: first.properties?.length ? ' style,' : ' style ' });
      const type = first.typeAnnotation?.typeAnnotation;
      if (type?.type === 'TSTypeLiteral')
        out.push({ at: type.start + 1, text: ' style?: object;' });
    }
  } else return null;
  return withRootStyle(root, word, out);
}

function withRootStyle(root: AnyNode, word: string, out: Insertion[]): Insertion[] | null {
  const attr = styleAttrOf(root);
  if (!attr) {
    out.push({ at: root.openingElement.name.end, text: ` style={${word}}` });
    return out;
  }
  const obj = attr.value?.expression;
  if (obj?.type !== 'ObjectExpression') return null;
  const props = obj.properties ?? [];
  if (!props.some(isStyleSpread))
    out.push({
      at: props.length ? props[props.length - 1].end : obj.start + 1,
      text: `${props.length ? ', ' : ''}...${word}`,
    });
  return out;
}

/** {@link styleDoor} for a component written without parameters (`function Card() {`), which needs the source. */
export function openStyleDoor(program: AnyNode, source: string, name: string): string | null {
  if (takesStyle(program, name)) return source;
  let ins = styleDoor(program, name);
  if (!ins) {
    const fn = functionOf(program, name);
    const root = fn && soleRoot(fn);
    const tag = root?.openingElement?.name;
    if (!root || (fn.params?.items ?? fn.params ?? []).length) return null;
    if (tag?.type !== 'JSXIdentifier' || !/^[a-z]/.test(tag.name)) return null;
    const from = fn.type === 'ArrowFunctionExpression' ? fn.start : (fn.id?.end ?? fn.start);
    const empty = /\(\s*\)/.exec(source.slice(from, fn.body.start));
    if (!empty) return null;
    ins = withRootStyle(root, 'style', [{ at: from + empty.index + 1, text: '{ style }' }]);
  }
  if (!ins) return null;
  let next = source;
  for (const i of [...ins].sort((a, b) => b.at - a.at))
    next = next.slice(0, i.at) + i.text + next.slice(i.at);
  return next;
}

/** `{ … }` of a component's parameters gets one more name (and its type), before a `...rest`. Null = not that shape. */
function addParam(fn: AnyNode, source: string, text: string, type: string): Insertion[] | null {
  const params = fn.params?.items ?? fn.params ?? [];
  const first = params[0]?.pattern ?? params[0];
  if (!first) {
    const from = fn.type === 'ArrowFunctionExpression' ? fn.start : (fn.id?.end ?? fn.start);
    const empty = /\(\s*\)/.exec(source.slice(from, fn.body.start));
    return empty ? [{ at: from + empty.index + 1, text: `{ ${text} }` }] : null;
  }
  if (first.type !== 'ObjectPattern') return null;
  const out: Insertion[] = [
    { at: first.start + 1, text: first.properties?.length ? ` ${text},` : ` ${text} ` },
  ];
  const literal = first.typeAnnotation?.typeAnnotation;
  if (literal?.type === 'TSTypeLiteral') out.push({ at: literal.start + 1, text: ` ${type};` });
  return out;
}

const attrValue = (text: string): string =>
  /["{}<>&\\\n\r]/.test(text) ? `{${JSON.stringify(text)}}` : `"${text}"`;

/** The names a component's parameters bind, or null when it takes one whole object (or nothing). */
function boundNames(fn: AnyNode): Set<string> {
  const params = fn.params?.items ?? fn.params ?? [];
  const first = params[0]?.pattern ?? params[0];
  const out = new Set<string>();
  if (first?.type !== 'ObjectPattern') return out;
  for (const p of first.properties ?? []) {
    const v = p.value?.type === 'AssignmentPattern' ? p.value.left : p.value;
    if (p.type === 'Property' && p.key?.name && v?.name === p.key.name) out.add(p.key.name);
  }
  return out;
}

/**
 * The words `text` for the text `id` of ONE instance: the `index`-th like element of `artboard`. Null when the text is
 * not in a component drawn more than once, or when this cannot tell the instances apart (a loop, computed words): the
 * plain text writer then does what it always did.
 */
export function instanceText(
  program: AnyNode,
  source: string,
  all: readonly WalkedElement[],
  target: { id: string; artboard: string; index: number; text: string }
): string | null {
  let el = all.find((e) => e.id === target.id);
  if (!el) return null;
  let usage: AnyNode = null;
  const main = all.find((e) => e.isFrameRoot && e.componentName === el?.tag);
  if (main) {
    usage = el.node;
    el = main;
  }
  const name = el.componentName;
  if (!name || all.filter((e) => e.tag === name).length < 2) return null;
  const fn = functionOf(program, name);
  if (!fn || isRepeated(fn, el.node)) return null;
  if (!usage) {
    const drawn = drawnInstances(program, all, name, target.artboard);
    if (!drawn || drawn.repeated) return null;
    usage = drawn.usages[target.index];
  }
  if (!usage) return null;
  const real = (el.node.children ?? []).filter(
    (c: AnyNode) => !(c?.type === 'JSXText' && String(c.value).trim() === '')
  );
  const only = real.length === 1 ? real[0] : null;
  if (!only) return null;
  const expr = only.type === 'JSXExpressionContainer' ? only.expression : null;
  const ins: Array<Insertion & { end?: number }> = [];
  let prop: string;
  if (expr?.type === 'Identifier') {
    // the words come from a prop already: this instance gets its own
    prop = expr.name;
    if (!boundNames(fn).has(prop)) return null;
  } else {
    const was =
      only.type === 'JSXText'
        ? String(only.value)
            .split(/\r\n|\n|\r/)
            .map((l) => l.trim())
            .filter(Boolean)
            .join(' ')
        : typeof expr?.value === 'string'
          ? expr.value
          : null;
    if (was === null) return null;
    if (was === target.text) return source;
    const base =
      el.id
        .replace(/-main(?=-\d+$|$)/, '')
        .replace(/-+([a-z0-9])/g, (_m, c: string) => c.toUpperCase()) || 'text';
    const words = new Set(source.match(/[A-Za-z_$][\w$]*/g) ?? []);
    prop = /^[a-z][A-Za-z0-9]*$/.test(base) && !/^[0-9a-f]{8}$/.test(base) ? base : 'text';
    const stem = prop;
    for (let n = 2; words.has(prop) || prop === 'style' || prop === 'key' || prop === 'ref'; n++)
      prop = `${stem}${n}`;
    const add = addParam(fn, source, `${prop} = ${JSON.stringify(was)}`, `${prop}?: string`);
    if (!add) return null;
    ins.push(...add, { at: only.start, end: only.end, text: `{${prop}}` });
  }
  const own = (usage.openingElement?.attributes ?? []).find(
    (a: AnyNode) => a?.type === 'JSXAttribute' && a.name?.name === prop
  );
  if (own) {
    const v = own.value?.type === 'JSXExpressionContainer' ? own.value.expression : own.value;
    if (typeof v?.value !== 'string') return null;
    ins.push({ at: own.value.start, end: own.value.end, text: attrValue(target.text) });
  } else {
    const attrs = usage.openingElement.attributes ?? [];
    const at = attrs.length ? attrs[attrs.length - 1].end : usage.openingElement.name.end;
    ins.push({ at, text: ` ${prop}=${attrValue(target.text)}` });
  }
  let next = source;
  for (const i of ins.sort((a, b) => b.at - a.at))
    next = next.slice(0, i.at) + i.text + next.slice(i.end ?? i.at);
  return next;
}

/** The components of this canvas a person can place: each draws one plain element and is on the canvas already. */
export function placeableComponents(program: AnyNode, all: readonly WalkedElement[]): string[] {
  const out: string[] = [];
  for (const { componentName: name } of all) {
    if (!name || out.includes(name) || !all.some((e) => e.tag === name)) continue;
    const fn = functionOf(program, name);
    const tag = fn && soleRoot(fn)?.openingElement?.name;
    if (tag?.type === 'JSXIdentifier' && /^[a-z]/.test(tag.name)) out.push(name);
  }
  return out;
}

/** The plain values one instance of `name` is written with (`title="Latte" size={2}`): what a new one starts from. */
export function sampleProps(source: string, all: readonly WalkedElement[], name: string): string[] {
  const from = all.find((e) => e.tag === name)?.node;
  const out: string[] = [];
  for (const a of from?.openingElement?.attributes ?? []) {
    const key = a?.type === 'JSXAttribute' ? a.name?.name : null;
    if (typeof key !== 'string' || key === 'style' || key === 'key' || key.startsWith('data-'))
      continue;
    const v = a.value?.type === 'JSXExpressionContainer' ? a.value.expression : a.value;
    if (!a.value || /^(?:Literal|StringLiteral|NumericLiteral|BooleanLiteral)$/.test(v?.type))
      out.push(source.slice(a.start, a.end));
  }
  return out;
}

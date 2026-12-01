#!/usr/bin/env node
// Debug aid: print the shape of a recording's model requests (keys, tool surface, input item types).
//   node infra/agent/probe/show.mjs <dir> [request-number] [json-path]
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const [dir, n, at] = process.argv.slice(2);
const rec = JSON.parse(readFileSync(join(dir, 'recorded.json'), 'utf8'));
const pick = (o, p) => p.split('.').reduce((v, k) => (v == null ? v : v[k]), o);
for (const q of rec.requests) {
  if (n && String(q.n) !== n) continue;
  const b = q.body;
  console.log(
    `#${q.n} ${q.scenario} ${q.method} ${q.path}${q.query ? `?${q.query}` : ''} ${q.bytes}B keys=${Object.keys(b ?? {}).join(',')}`
  );
  if (!n) continue;
  if (at) console.log(JSON.stringify(pick(b, at), null, 1).slice(0, 6000));
  else {
    console.log('headers', JSON.stringify(q.headers.values).slice(0, 700));
    for (const [i, it] of (b.input ?? []).entries())
      console.log(
        ` input[${i}]`,
        it.type ?? '(untyped)',
        it.role ?? '',
        JSON.stringify(it).slice(0, 110)
      );
  }
}

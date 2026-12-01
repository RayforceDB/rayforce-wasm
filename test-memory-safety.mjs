// Memory-safety regressions: WASM stack headroom, views detached by memory
// growth while interning symbols, and the cell refs taken by Table.row().

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { init, Types } from './dist/index.js';

const rf = await init({ singleton: false });
const heap = () => rf._wasm.HEAPU8;
const results = [];
function check(name, fn) {
  try { fn(); results.push({ name, ok: true }); }
  catch (error) { results.push({ name, ok: false, error }); }
}

// ---- SYM vectors -----------------------------------------------------------
// Interning used to run while a typed-array view was held.  When it grew WASM
// memory the view detached and the remaining writes were dropped silently.
// Each case requires that memory really grew, or it would prove nothing.
function symbolsSurviveGrowth(prefix, count, build) {
  const names = Array.from({ length: count }, (_, i) => `${prefix}_a_fairly_long_symbol_name_${i}`);
  const before = heap().length;
  const obj = build(names);
  try {
    assert.ok(heap().length > before, 'memory did not grow: the case is not diagnostic');
    const vec = obj.vec();
    try {
      let bad = 0;
      for (let i = 0; i < count; i++) if (rf._symbolVecGet(vec.ptr, i) !== names[i]) bad++;
      assert.equal(bad, 0, `${bad} of ${count} symbols lost`);
    } finally { vec.drop(); }
  } finally { obj.drop(); }
}
check('vector(SYM) keeps every symbol when interning grows memory', () =>
  symbolsSurviveGrowth('vec', 400000, names => {
    const v = rf.vector(Types.SYM, names);
    return { vec: () => v.clone(), drop: () => v.drop() };
  }));
check('a string table column keeps every symbol when interning grows memory', () =>
  symbolsSurviveGrowth('col', 400000, names => {
    const t = rf.table({ s: names });
    return { vec: () => t.col('s'), drop: () => t.drop() };
  }));
check('dict keys keep every symbol when interning grows memory', () =>
  symbolsSurviveGrowth('key', 400000, names => {
    const d = rf.dict(Object.fromEntries(names.map(n => [n, true])));
    return { vec: () => d.keys(), drop: () => d.drop() };
  }));
check('control: small vectors, tables and dicts are unchanged', () => {
  const v = rf.vector(Types.SYM, ['x', 'y', 'x']);
  const t = rf.table({ a: [1, 2], s: ['p', 'q'] });
  const d = rf.dict({ k: 1, l: 2 });
  const e = rf.vector(Types.SYM, []);
  try {
    assert.deepEqual(v.toJS(), ['x', 'y', 'x']);
    assert.deepEqual(t.toJS(), { a: [1, 2], s: ['p', 'q'] });
    assert.deepEqual(d.toJS(), { k: 1, l: 2 });
    assert.deepEqual(e.toJS(), []);
  } finally { for (const o of [v, t, d, e]) o.drop(); }
});

// ---- Table.row() -----------------------------------------------------------
// vec_at_idx returns an owned ref and the row's list takes its own.
check('row() leaves the refcount of a LIST cell alone', () => {
  const t = rf.eval("(table [a] (list (list [1 2 3] 'x)))");
  const col = t.col('a');
  const cell = col.at(0);
  try {
    const before = cell.refCount;
    for (let i = 0; i < 100; i++) t.row(0).drop();
    assert.equal(cell.refCount, before);
    const row = t.row(0);
    try {
      assert.equal(cell.refCount, before + 1, 'a live row holds exactly one ref');
      assert.deepEqual(row.toJS().a, [1, 2, 3]);
    } finally { row.drop(); }
    assert.equal(cell.refCount, before);
  } finally { cell.drop(); col.drop(); t.drop(); }
});
check('row() does not grow the heap', () => {
  const t = rf.table({ a: [1, 2], b: [1.5, 2] });
  try {
    for (let i = 0; i < 1000; i++) t.row(0).drop();
    const before = heap().length;
    for (let i = 0; i < 2000000; i++) t.row(0).drop();
    assert.equal(heap().length, before);
    const row = t.row(1);
    try { assert.deepEqual(row.toJS(), { a: 2, b: 2 }); } finally { row.drop(); }
  } finally { t.drop(); }
});

// ---- Stack -----------------------------------------------------------------
// Release builds have no overflow check.  Grouped queries overran the 64 KB
// default, into the static data below it.
const MIN_STACK = 1048576;
let stackFlagOk = false;
check('every link profile sets the stack size', () => {
  const root = fileURLToPath(new URL('.', import.meta.url));
  const makefile = readFileSync(`${root}Makefile`, 'utf8');
  const growth = makefile.match(/-s ALLOW_MEMORY_GROWTH=1/g).length;
  const stack = makefile.match(/-s STACK_SIZE=\$\(WASM_STACK_SIZE\)/g)?.length;
  assert.equal(stack, growth, 'a profile links with the default stack');
  const out = spawnSync('make', ['-s', 'show-flags'], { cwd: root, encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  const size = Number(/STACK_SIZE=(\d+)/.exec(out.stdout)?.[1]);
  assert.ok(size >= MIN_STACK, `STACK_SIZE is ${size}`);
  stackFlagOk = true;
});

// The first mutable i32 global is __stack_pointer; its initial value is the
// top of the stack, which grows down.
function stackTop() {
  const b = readFileSync(new URL('./dist/rayforce.wasm', import.meta.url));
  let p = 8;
  const leb = () => {
    let r = 0, s = 0, x;
    do { x = b[p++]; r += (x & 127) * 2 ** s; s += 7; } while (x & 128);
    return r;
  };
  while (p < b.length) {
    const id = b[p++], size = leb(), end = p + size;
    if (id === 6) {
      leb();
      assert.deepEqual([b[p], b[p + 1], b[p + 2]], [0x7f, 1, 0x41], 'unexpected first global');
      p += 3;
      return leb();
    }
    p = end;
  }
  throw new Error('no global section');
}
// Paint the idle stack, run, and see how deep it was written.  This sees
// written bytes only, so it is a lower bound: hence the wide margin.
check('grouped queries stay well inside the stack', () => {
  assert.ok(stackFlagOk, 'stack size unknown: painting would hit static data');
  const t = rf.table({
    a: Array.from({ length: 2000 }, (_, i) => i),
    b: Array.from({ length: 2000 }, (_, i) => i + 0.5),
    g: Array.from({ length: 2000 }, (_, i) => `k${i % 70}`),
    h: Array.from({ length: 2000 }, (_, i) => `q${i % 3}`),
  });
  rf.set('__stk', t);
  const top = stackTop(), low = top - MIN_STACK, PAINT = 0xa5;
  try {
    for (const q of ['(select {from: __stk s: (sum a) by: g})',
                     '(select {from: __stk s: (med b) by: g})',
                     '(select {from: __stk s: (sum a) m: (avg b) by: {g: g h: h}})']) {
      heap().fill(PAINT, low, top);
      const r = rf.eval(q);
      try { assert.equal(r.isError, false, q); } finally { r.drop(); }
      const mem = heap();
      let deepest = low;
      while (deepest < top && mem[deepest] === PAINT) deepest++;
      const used = top - deepest;
      assert.ok(used > 1024, `painting did not observe the stack (${used} bytes)`);
      assert.ok(used < MIN_STACK / 2, `${q} used ${used} bytes of stack`);
    }
  } finally { rf.unset('__stk'); t.drop(); }
});

for (const r of results) {
  console.log(`  ${r.ok ? 'ok  ' : 'FAIL'} ${r.name}`);
  if (!r.ok) console.log(`       ${r.error.message}`);
}
const failed = results.filter(r => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

// Memory-safety regressions: WASM stack headroom, views detached by memory
// growth while interning symbols, and the cell refs taken by Table.row().

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { init, Types } from './dist/index.js';

// RAYFORCE_WASM_PATH selects another loader, e.g. the stack-checked link.
const wasmPath = process.env.RAYFORCE_WASM_PATH
  ? pathToFileURL(resolve(process.env.RAYFORCE_WASM_PATH)).href : undefined;
const checkedBuild = wasmPath !== undefined;
const rf = await init({ singleton: false, ...(wasmPath && { wasmPath }) });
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
});

// The Makefile describes the source configuration, not the module that is
// loaded, so painting is gated on the bounds the running instance reports.
// Emscripten's checked builds keep two cookie words at the stack end; the
// first 16 bytes are left alone so they survive.
const COOKIE_BYTES = 16;
const STACK_COOKIES = [0x02135467, 0x89bacdfe];
function liveStackBounds(wasm) {
  const fns = ['_emscripten_stack_get_base', '_emscripten_stack_get_end',
               '_emscripten_stack_get_current'];
  for (const f of fns) assert.equal(typeof wasm[f], 'function', `${f} is not exported`);
  const [base, end, current] = fns.map(f => wasm[f]() >>> 0);
  return { base, end, current, heapSize: wasm.HEAPU8.length };
}
// Pure: refuses rather than returning a range that could reach outside the
// reserved, currently free part of the stack.
function stackPaintRange({ base, end, current, heapSize }, minStack) {
  for (const [k, v] of Object.entries({ base, end, current, heapSize }))
    assert.ok(Number.isInteger(v) && v >= 0, `stack ${k} is not an address: ${v}`);
  assert.ok(end > 0 && end < base && base <= heapSize,
            `stack bounds [${end}, ${base}) are not inside a ${heapSize}-byte heap`);
  assert.equal(end % 16, 0, `stack end ${end} is not 16-byte aligned`);
  assert.ok(base - end >= minStack,
            `the loaded module reserves ${base - end} bytes of stack, below ${minStack}: refusing to paint`);
  assert.ok(current <= base && current >= end + COOKIE_BYTES + minStack / 2,
            `stack pointer ${current} is not idle inside [${end}, ${base}]`);
  return { low: end + COOKIE_BYTES, high: current };
}

check('stack painting refuses bounds it cannot trust', () => {
  const heapSize = 64 << 20;
  const refuses = (bounds, re) => assert.throws(() => stackPaintRange(bounds, MIN_STACK), re);
  // A stale artifact with the 64 KB default (the bounds of the v3.5.0 link).
  refuses({ base: 0x302240, end: 0x2f2240, current: 0x302240, heapSize }, /below 1048576: refusing/);
  refuses({ base: 0x302240, end: 0, current: 0x302240, heapSize }, /not inside/);
  refuses({ base: 0x2f2240, end: 0x302240, current: 0x2f2240, heapSize }, /not inside/);
  refuses({ base: heapSize + 16, end: 16, current: 16, heapSize }, /not inside/);
  refuses({ base: 0x2f2240 + MIN_STACK + 8, end: 0x2f2248, current: 0x2f2240 + MIN_STACK, heapSize }, /aligned/);
  refuses({ base: 0x400000, end: 0x2f0000, current: 0x400010, heapSize }, /not idle/);
  refuses({ base: 0x400000, end: 0x2f0000, current: 0x300000, heapSize }, /not idle/);
  refuses({ base: 0x400000, end: undefined, current: 0x400000, heapSize }, /not an address/);
  assert.throws(() => liveStackBounds({ HEAPU8: new Uint8Array(0) }), /is not exported/);
  assert.deepEqual(
    stackPaintRange({ base: 0x400000, end: 0x2f0000, current: 0x400000, heapSize }, MIN_STACK),
    { low: 0x2f0000 + COOKIE_BYTES, high: 0x400000 });
});

// Paint the free stack, run, and see how deep it was written.  This sees
// written bytes only, so it is a lower bound: hence the wide margin.
check(`grouped queries stay well inside the stack${checkedBuild ? ' (stack-checked build)' : ''}`, () => {
  const wasm = rf._wasm;
  const words = end => [wasm.HEAPU32[end >>> 2], wasm.HEAPU32[(end >>> 2) + 1]];
  const { end } = liveStackBounds(wasm);
  if (checkedBuild) assert.deepEqual(words(end), STACK_COOKIES, 'not a stack-checked build');
  const cookies = words(end);
  const t = rf.table({
    a: Array.from({ length: 2000 }, (_, i) => i),
    b: Array.from({ length: 2000 }, (_, i) => i + 0.5),
    g: Array.from({ length: 2000 }, (_, i) => `k${i % 70}`),
    h: Array.from({ length: 2000 }, (_, i) => `q${i % 3}`),
  });
  rf.set('__stk', t);
  const PAINT = 0xa5;
  try {
    for (const q of ['(select {from: __stk s: (sum a) by: g})',
                     '(select {from: __stk s: (med b) by: g})',
                     '(select {from: __stk s: (sum a) m: (avg b) by: {g: g h: h}})']) {
      // Re-read every time: nothing may be painted unless it is free now.
      const { low, high } = stackPaintRange(liveStackBounds(wasm), MIN_STACK);
      heap().fill(PAINT, low, high);
      const r = rf.eval(q);
      try { assert.equal(r.isError, false, q); } finally { r.drop(); }
      const mem = heap();
      let deepest = low;
      while (deepest < high && mem[deepest] === PAINT) deepest++;
      const used = high - deepest;
      assert.ok(used > 1024, `painting did not observe the stack (${used} bytes)`);
      assert.ok(used < MIN_STACK / 2, `${q} used ${used} bytes of stack`);
      assert.deepEqual(words(end), cookies, 'the stack-end words changed');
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

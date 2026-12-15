// Dict.has() answers "is this key in the dict", whatever is stored under it.
//
// It used to be `!get(key).isNull`.  dict_get returns a null for a missing
// key, so a key holding an untyped null read as absent; once the typed
// scalars learned their null sentinels (0Nl, 0Nd, ...) those read as absent
// too.  has() now asks the engine for the key's index (dict_has export).
//
// Plain JS keys are boxed to the atom type the dict's keys need, because the
// engine compares atom type to key type exactly: get(1) on an I64-keyed dict
// used to pass `undefined` as the key pointer and silently miss.
//
// Membership is checked against the engine's own answer, (in k (key d)),
// evaluated on the bound dict (see test-i64-scalars.mjs for the convention).

import assert from 'node:assert/strict';
import { init } from './dist/index.js';

const rf = await init({ singleton: false });
const results = [];
function check(name, fn) {
  try { fn(); results.push({ name, ok: true }); }
  catch (error) { results.push({ name, ok: false, error }); }
}
const evalJS = src => { const r = rf.eval(src); try { return r.toJS(); } finally { r.drop(); } };
function inEngine(obj, expr) {
  rf.set('__probe', obj);
  try { return evalJS(expr); } finally { rf.unset('__probe'); }
}
// `keyLiteral` is Rayfall source for the key, e.g. "'a" or "1".
const engineHasKey = (dict, keyLiteral) => inEngine(dict, `(in ${keyLiteral} (key __probe))`);

function evalDict(src) {
  const d = rf.eval(src);
  assert.equal(d.isError, false, `${src} failed: ${d.isError ? d.toString() : ''}`);
  assert.equal(d.constructor.name, 'Dict', `${src} is not a dict`);
  return d;
}
function withDict(src, fn) {
  const d = evalDict(src);
  try { fn(d); } finally { d.drop(); }
}
// Look a value up, describe it, release it.
function peek(dict, key) {
  const v = dict.get(key);
  try { return { cls: v.constructor.name, isNull: v.isNull }; } finally { v.drop(); }
}
// has() must agree with the engine for a present and for a missing key.
function assertPresent(dict, key, keyLiteral) {
  assert.strictEqual(engineHasKey(dict, keyLiteral), true, `engine: ${keyLiteral} should be a key`);
  assert.strictEqual(dict.has(key), true, `has(${keyLiteral})`);
}
function assertMissing(dict, key, keyLiteral) {
  assert.strictEqual(engineHasKey(dict, keyLiteral), false, `engine: ${keyLiteral} should not be a key`);
  assert.strictEqual(dict.has(key), false, `has(${keyLiteral})`);
}

// Refcount probe, as in test-bugs.mjs: a leaked handle to an existing object
// moves its refcount without allocating, so heap size cannot see it.
function rcProbe(makeHandle) {
  return () => { const h = makeHandle(); try { return h.refCount; } finally { h.drop(); } };
}
// Element i of the values, as a handle the caller owns.  values() hands back
// an owned ref to the container as well, so that one is dropped here.
function valueAt(dict, i) {
  const vals = dict.values();
  try { return vals.at(i); } finally { vals.drop(); }
}
function assertNoLeak(label, probe, fn, iterations = 200) {
  const before = probe();
  for (let i = 0; i < iterations; i++) fn();
  assert.equal(probe(), before, `${label} stranded a ref (+${probe() - before})`);
}
function assertNoGrowth(label, fn, iterations = 100_000) {
  for (let i = 0; i < 10_000; i++) fn();  // settle
  const before = rf._wasm.HEAPU8.length;
  for (let i = 0; i < iterations; i++) fn();
  assert.equal(rf._wasm.HEAPU8.length, before, `${label} grew the heap`);
}

// --- the semantics table, on a dict the engine built ------------------------

const NULLS = "(dict [plain i64 date time ts span i32 i16 f64 untyped]" +
  " (list 1 0Nl 0Nd 0Nt 0Np (as 'TIMESPAN 0Nl) 0Ni 0Nh 0Nf null))";

check('key with an ordinary value is present', () => withDict(NULLS, d => {
  assertPresent(d, 'plain', "'plain");
  assert.deepEqual(peek(d, 'plain'), { cls: 'I64', isNull: false });
}));
for (const [key, cls] of [
  ['i64', 'I64'], ['date', 'RayDate'], ['time', 'RayTime'], ['ts', 'RayTimestamp'],
  ['span', 'RayTimespan'], ['i32', 'I32'], ['i16', 'I16'],
]) {
  check(`key holding a typed null is present (${cls})`, () => withDict(NULLS, d => {
    // The stored value really is that type's null, and the key is still there.
    assert.deepEqual(peek(d, key), { cls, isNull: true });
    assertPresent(d, key, `'${key}`);
  }));
}
check('key holding a null float is present', () => withDict(NULLS, d => {
  assert.equal(peek(d, 'f64').cls, 'F64');
  assertPresent(d, 'f64', "'f64");
}));
check('key holding an untyped null is present', () => withDict(NULLS, d => {
  assert.deepEqual(peek(d, 'untyped'), { cls: 'RayNull', isNull: true });
  assertPresent(d, 'untyped', "'untyped");
}));
check('missing key is absent', () => withDict(NULLS, d => {
  assertMissing(d, 'zz', "'zz");
  // get() cannot tell this from the stored untyped null; has() can.
  assert.deepEqual(peek(d, 'zz'), peek(d, 'untyped'));
  assert.notEqual(d.has('zz'), d.has('untyped'));
}));
check('the handoff case: (dict [a b c] (list 1 0Nl null))', () => {
  withDict('(dict [a b c] (list 1 0Nl null))', d => {
    assert.deepEqual(['a', 'b', 'c', 'zz'].map(k => d.has(k)), [true, true, true, false]);
  });
});
check('empty dict has no keys', () => withDict('(dict [] (list))', d => {
  assert.strictEqual(d.has('a'), false);
}));

// --- a dict built from JS ----------------------------------------------------

check('rf.dict(): ordinary, typed-null, untyped-null and missing keys', () => {
  const nulls = { i64: rf.i64(null), date: rf.date(null), span: rf.timespan(null) };
  const d = rf.dict({ plain: 1, ...nulls, untyped: null });
  try {
    assertPresent(d, 'plain', "'plain");
    for (const [key, cls] of [['i64', 'I64'], ['date', 'RayDate'], ['span', 'RayTimespan']]) {
      assert.deepEqual(peek(d, key), { cls, isNull: true });
      assertPresent(d, key, `'${key}`);
    }
    assert.deepEqual(peek(d, 'untyped'), { cls: 'RayNull', isNull: true });
    assertPresent(d, 'untyped', "'untyped");
    assertMissing(d, 'zz', "'zz");
  } finally {
    d.drop();
    for (const v of Object.values(nulls)) v.drop();
  }
});
check('a Sym key object works like its string', () => {
  const nil = rf.i64(null);
  const d = rf.dict({ a: 1, b: nil });
  const a = rf.symbol('a'), b = rf.symbol('b'), zz = rf.symbol('zz');
  try {
    assert.deepEqual([d.has(a), d.has(b), d.has(zz)], [true, true, false]);
  } finally { zz.drop(); b.drop(); a.drop(); d.drop(); nil.drop(); }
});
check('a table row is a dict of its columns', () => {
  const t = rf.table({ id: [1, 2], name: ['x', 'y'] });
  const row = t.row(0);
  try {
    assert.deepEqual([row.has('id'), row.has('name'), row.has('zz')], [true, true, false]);
  } finally { row.drop(); t.drop(); }
});

// --- a JS null as a value -----------------------------------------------------
//
// null/undefined used to be boxed as a RayNull around pointer 0.  The glue
// reads a 0 argument as a failed call, so rf.dict({ b: null }) threw
// "List.set() failed: the engine returned null" and rf.set(name, null) left
// the name unbound.  They now cross as the engine's own null object.

check('rf.dict({ b: null }) stores an untyped null under a present key', () => {
  const d = rf.dict({ a: 1, b: null, c: undefined });
  try {
    assert.strictEqual(inEngine(d, "(nil? (at __probe 'b))"), true);
    assert.strictEqual(inEngine(d, "(nil? (at __probe 'c))"), true);
    assert.strictEqual(inEngine(d, "(nil? (at __probe 'a))"), false);
    assert.equal(inEngine(d, '(count __probe)'), 3);
    assert.deepEqual(d.toJS(), { a: 1, b: null, c: null });
    assertPresent(d, 'b', "'b");
    assertPresent(d, 'c', "'c");
  } finally { d.drop(); }
});
check('rf.list([1, null]) and List.set()/push() store a null element', () => {
  const l = rf.list([1, null, 3]);
  try {
    l.set(2, null);
    l.push(undefined);
    assert.equal(inEngine(l, '(count __probe)'), 4);
    assert.deepEqual([0, 1, 2, 3].map(i => inEngine(l, `(nil? (at __probe ${i}))`)), [false, true, true, true]);
    assert.deepEqual(l.toJS(), [1, null, null, null]);
  } finally { l.drop(); }
});
check('rf.set(name, null) binds a null', () => {
  rf.set('__nullbind', null);
  try {
    assert.strictEqual(evalJS('(nil? __nullbind)'), true);
  } finally { rf.unset('__nullbind'); }
});
check('storing JS nulls does not grow the heap', () => {
  const l = rf.list([1, 2]);
  try {
    assertNoGrowth('List.set(null)', () => { l.set(0, null); l.set(1, undefined); });
    assertNoGrowth('rf.dict({ a: null })', () => rf.dict({ a: null }).drop(), 20_000);
  } finally { l.drop(); }
});

// --- vector-valued dicts -----------------------------------------------------

check('vector-valued dict: (dict [a b] [3 4])', () => withDict('(dict [a b] [3 4])', d => {
  assertPresent(d, 'a', "'a");
  assertPresent(d, 'b', "'b");
  assertMissing(d, 'zz', "'zz");
  assert.deepEqual(peek(d, 'b'), { cls: 'I64', isNull: false });
}));
check('vector-valued dict with a null element', () => withDict('(dict [a b] [3 0Nl])', d => {
  assert.deepEqual(peek(d, 'b'), { cls: 'I64', isNull: true });
  assertPresent(d, 'b', "'b");
}));

// --- non-symbol keys -----------------------------------------------------------

const INT_KEYS = '(dict [1 2 3] (list 30 0Nl null))';
check('I64 keys: a RayObject key', () => withDict(INT_KEYS, d => {
  const keys = [1, 2, 3, 9].map(n => rf.i64(n));
  try {
    assert.deepEqual(keys.map(k => d.has(k)), [true, true, true, false]);
    assert.deepEqual(peek(d, keys[0]), { cls: 'I64', isNull: false });
  } finally { keys.forEach(k => k.drop()); }
}));
check('I64 keys: a plain number or bigint key is boxed, not silently missed', () => withDict(INT_KEYS, d => {
  assertPresent(d, 1, '1');
  assertPresent(d, 2, '2');   // typed null value
  assertPresent(d, 3, '3');   // untyped null value
  assertMissing(d, 9, '9');
  assert.deepEqual([d.has(1n), d.has(9n)], [true, false]);
  // get() takes the same keys; get(1) used to return a RayNull.
  const v = d.get(1);
  try { assert.equal(Number(v.toJS()), 30); } finally { v.drop(); }
  assert.deepEqual(peek(d, 9), { cls: 'RayNull', isNull: true });
}));
check('I64 keys: a key past 2^32 is matched exactly', () => {
  withDict('(dict [4294967301 5] (list 1 2))', d => {
    assertPresent(d, 4294967301, '4294967301');
    assertPresent(d, 4294967301n, '4294967301');
    assertMissing(d, 4294967296, '4294967296');
  });
});
check('I64 keys: a fractional number is rejected, not truncated onto a key', () => withDict(INT_KEYS, d => {
  assert.throws(() => d.has(1.5), TypeError);
  assert.throws(() => d.get(1.5), TypeError);
  assert.throws(() => d.has(NaN), TypeError);
}));
check('I64 keys: a string key is simply absent', () => withDict(INT_KEYS, d => {
  assert.strictEqual(d.has('1'), false);
}));
check('F64 keys: a plain number key', () => withDict('(dict [1.5 2.0] (list 1 null))', d => {
  assertPresent(d, 1.5, '1.5');
  assertPresent(d, 2, '2.0');
  assertMissing(d, 3.25, '3.25');
  assert.throws(() => d.has(2n), TypeError);
}));
check('I32 keys: a RayObject key works, a plain number asks for one', () => {
  withDict("(dict (as 'I32 [1 2]) (list 10 null))", d => {
    const one = rf.i32(1), two = rf.i32(2), nine = rf.i32(9);
    try {
      assert.deepEqual([d.has(one), d.has(two), d.has(nine)], [true, true, false]);
    } finally { nine.drop(); two.drop(); one.drop(); }
    assert.throws(() => d.has(1), /pass a RayObject key/);
    assert.throws(() => d.get(1), TypeError);
  });
});
check('STR keys: a plain string key', () => withDict('(dict ["a" "b"] (list 1 null))', d => {
  assertPresent(d, 'a', '"a"');
  assertPresent(d, 'b', '"b"');
  assertMissing(d, 'zz', '"zz"');
}));
check('SYM keys: a number key is rejected', () => withDict(NULLS, d => {
  assert.throws(() => d.has(1), TypeError);
  assert.throws(() => d.get(1n), TypeError);
}));
check('I64 keys: an integer outside the signed 64-bit range is a RangeError', () => withDict(INT_KEYS, d => {
  for (const big of [1n << 63n, -(1n << 63n) - 1n, 1e30]) {
    assert.throws(() => d.has(big), RangeError, `has(${big})`);
    assert.throws(() => d.get(big), RangeError, `get(${big})`);
  }
}));
check('a RayObject key of another type misses instead of throwing', () => withDict(INT_KEYS, d => {
  const sym = rf.symbol('a'), frac = rf.f64(2.5), str = rf.string('2');
  try {
    assert.deepEqual([d.has(sym), d.has(frac), d.has(str)], [false, false, false]);
  } finally { str.drop(); frac.drop(); sym.drop(); }
}));
// Core v3.6.0 compares a numeric probe of another type by value, as atom_eq.
check('a numeric RayObject key of another type matches by value', () => withDict(INT_KEYS, d => {
  const f = rf.f64(2), i = rf.i32(1), gone = rf.f64(4);
  try {
    assert.deepEqual([d.has(f), d.has(i), d.has(gone)], [true, true, false]);
    const v = d.get(i);
    try { assert.equal(v.toJS(), 30); } finally { v.drop(); }
  } finally { gone.drop(); i.drop(); f.drop(); }
}));
check('B8 and TIMESPAN probes match equal I64 keys', () => withDict(INT_KEYS, d => {
  const one = rf.b8(true), two = rf.timespan(2n), missing = rf.timespan(4n);
  try { assert.deepEqual([d.has(one), d.has(two), d.has(missing)], [true, true, false]); }
  finally { missing.drop(); two.drop(); one.drop(); }
}));
check('an I64 probe matches an equal F64 key', () => withDict('(dict [1.0 2.5] (list 1 null))', d => {
  const one = rf.i64(1);
  try { assert.equal(d.has(one), true); } finally { one.drop(); }
}));
check('unsupported key values throw', () => withDict(NULLS, d => {
  for (const bad of [null, undefined, true, {}, [], new Date(0)]) {
    assert.throws(() => d.has(bad), TypeError, `has(${String(bad)})`);
    assert.throws(() => d.get(bad), TypeError, `get(${String(bad)})`);
  }
}));

// --- get() is unchanged --------------------------------------------------------

check('get() on a missing key still returns a RayNull', () => withDict(NULLS, d => {
  assert.deepEqual(peek(d, 'zz'), { cls: 'RayNull', isNull: true });
}));

// --- no leaks --------------------------------------------------------------------

check('has() does not move the refcount of keys, values or elements', () => withDict(NULLS, d => {
  const n = evalJS(`(count ${NULLS})`);
  const valuesRc = rcProbe(() => d.values());
  const probes = [['keys', rcProbe(() => d.keys())], ['values', valuesRc]];
  for (let i = 0; i < n; i++) probes.push([`value ${i}`, rcProbe(() => valueAt(d, i))]);
  // The probes must not hold on to the containers they read through.
  assertNoLeak('element probes', valuesRc, () => { for (const [, probe] of probes) probe(); });
  const all = () => { for (const k of ['plain', 'i64', 'span', 'untyped', 'zz']) d.has(k); };
  for (const [label, probe] of probes) assertNoLeak(`has() ${label}`, probe, all);
  assertNoLeak('has() dict', () => d.refCount, all);
}));
check('has() does not move the refcount of a vector-valued dict', () => withDict('(dict [a b] [3 0Nl])', d => {
  const all = () => { d.has('a'); d.has('b'); d.has('zz'); };
  assertNoLeak('has() values', rcProbe(() => d.values()), all);
  assertNoLeak('has() keys', rcProbe(() => d.keys()), all);
}));
check("has() leaves the caller's key object alone", () => withDict(INT_KEYS, d => {
  const key = rf.i64(2), miss = rf.i64(9);
  try {
    assertNoLeak('has() key', () => key.refCount, () => { d.has(key); d.has(miss); });
    assertNoLeak('has() missing key', () => miss.refCount, () => { d.has(key); d.has(miss); });
    assert.equal(Number(key.toJS()), 2, 'the key is still usable');
  } finally { miss.drop(); key.drop(); }
}));
check('has() releases the key atoms it boxes', () => {
  const sym = evalDict(NULLS), int = evalDict(INT_KEYS), str = evalDict('(dict ["a" "b"] (list 1 null))');
  try {
    assertNoGrowth('has() temp keys', () => {
      sym.has('i64'); sym.has('zz'); int.has(2); int.has(9n); str.has('b'); str.has('zz');
    });
    assertNoGrowth('has() rejected keys', () => {
      try { int.has(1.5); } catch {}
      try { sym.has(1); } catch {}
    }, 20_000);
  } finally { str.drop(); int.drop(); sym.drop(); }
});

const failed = results.filter(r => !r.ok);
for (const { name, ok, error } of results) {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}`);
  if (!ok) console.log(`         ${String(error.message).split('\n').filter(Boolean).join(' | ')}`);
}
console.log(`
${results.length - failed.length}/${results.length} passed, ${failed.length} failed`);
if (failed.length) process.exitCode = 1;

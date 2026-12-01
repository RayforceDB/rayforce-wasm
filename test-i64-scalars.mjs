// Regression tests for I64 scalars crossing the JS boundary (see
// docs/open-abi-issues.md).  A bare int64_t parameter or return is legalized
// to (lo, hi) under WASM_BIGINT=0 and a one-'number' cwrap kept only the low
// word; rf.i64() and I64.value now use explicit lo/hi bridges.
//
// The temporal scalars use the same bridges and are covered, with the
// timezone rules, in test-temporal.mjs.
//
// A constructor error and a getter error can cancel in a JS round trip
// (rf.i64(-1).toJS() was -1 while the engine held 4294967295), so every
// constructor case checks the engine's own text of the value, and every
// getter case reads a value the engine parsed itself.
// Cases marked "control" passed before the fix.

import assert from 'node:assert/strict';
import { init, Types } from './dist/index.js';

const rf = await init({ singleton: false });
const results = [];
function check(name, fn) {
  try { fn(); results.push({ name, ok: true }); }
  catch (error) { results.push({ name, ok: false, error }); }
}
const evalJS = src => { const r = rf.eval(src); try { return r.toJS(); } finally { r.drop(); } };
const fmt = obj => { try { return rf.format(obj); } finally { obj.drop(); } };

// --- parameters: init_i64 / init_timestamp take int64_t, cwrapped as one 'number'
check('rf.i64(2**32 + 5) keeps the high word', () => {
  assert.equal(fmt(rf.i64(2 ** 32 + 5)), '4294967301');
});
check('rf.i64(2**31) does not go negative', () => {
  assert.equal(fmt(rf.i64(2 ** 31)), '2147483648');
});
check('rf.i64(-1) is -1 inside the engine', () => {
  // The high word arrives as 0, so the engine holds 4294967295.  JS reads the
  // low word back as a signed i32 and sees -1, which hides the damage.
  assert.equal(fmt(rf.i64(-1)), '-1');
  assert.equal(evalJS('(+ 0 (- 0 1))'), -1);
});

// --- returns: read_i64 / read_timestamp return int64_t, JS sees the low word
check('an i64 atom >= 2^31 reads back intact', () => {
  assert.equal(Number(evalJS('3000000000')), 3000000000);
});
check('an i64 atom >= 2^32 reads back intact', () => {
  assert.equal(Number(evalJS('1099511627776')), 1099511627776);
});

check('bigint input and output are exact past 2^53', () => {
  const big = rf.i64(9007199254740993n);
  assert.strictEqual(big.value, 9007199254740993n);
  assert.equal(fmt(big), '9007199254740993');                  // constructor, engine oracle
  assert.strictEqual(evalJS('9007199254740993'), 9007199254740993n);  // getter, engine-parsed
});
check('the extremes of the signed range round-trip', () => {
  // Constructor direction: the engine's text of what JS built.
  assert.equal(fmt(rf.i64((1n << 63n) - 1n)), '9223372036854775807');
  assert.equal(fmt(rf.i64(-(1n << 63n) + 1n)), '-9223372036854775807');
  assert.equal(fmt(rf.i64(-3000000000)), '-3000000000');
  // Getter direction: what JS reads of a value the engine parsed.
  assert.strictEqual(evalJS('9223372036854775807'), (1n << 63n) - 1n);
  assert.strictEqual(evalJS('-9223372036854775807'), -(1n << 63n) + 1n);
  assert.strictEqual(evalJS('-3000000000'), -3000000000);
});
check('values in the safe range stay plain numbers', () => {
  for (const n of [0, 1, -1, 2 ** 31, -(2 ** 31) - 1, 2 ** 32 + 5, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER]) {
    const atom = rf.i64(n);
    assert.strictEqual(atom.value, n);
    assert.equal(rf.format(atom), String(n));
    atom.drop();
  }
});
check('out-of-range and non-finite input is rejected', () => {
  assert.throws(() => rf.i64(1n << 63n), RangeError);
  assert.throws(() => rf.i64(-(1n << 63n) - 1n), RangeError);
  assert.throws(() => rf.i64(NaN), RangeError);
  assert.throws(() => rf.i64(Infinity), RangeError);
});
check('large integers survive list / dict / global conversion', () => {
  const list = rf.list([2 ** 40, -(2 ** 40), 7]);
  assert.equal(rf.format(list), '(1099511627776 -1099511627776 7)');
  assert.deepEqual(list.toJS(), [2 ** 40, -(2 ** 40), 7]);
  list.drop();
  const dict = rf.dict({ a: 2 ** 40, b: -5 });
  assert.equal(rf.format(dict), '{a:1099511627776 b:-5}');
  assert.deepEqual(dict.toJS(), { a: 2 ** 40, b: -5 });
  dict.drop();
  assert.deepEqual(evalJS('(list 1099511627776 -1099511627776)'), [2 ** 40, -(2 ** 40)]);
  rf.set('__i64_probe', -(2 ** 40));
  try { assert.equal(fmt(rf.eval('(+ __i64_probe 1)')), '-1099511627775'); }
  finally { rf.unset('__i64_probe'); }
});

// --- nulls: 0Nl is INT64_MIN in the engine and null in JS
check('a null I64 atom reads as null', () => {
  const atom = rf.eval('0Nl');
  assert.equal(atom.isNull, true);
  assert.equal(atom.toJS(), null);
  assert.equal(atom.value, -(1n << 63n), 'value keeps the raw sentinel');
  atom.drop();
  const one = rf.i64(1);
  assert.equal(one.isNull, false);
  one.drop();
});
check('rf.i64(null) builds the null atom', () => {
  const atom = rf.i64(null);
  assert.equal(rf.format(atom), '0Nl');
  assert.equal(atom.toJS(), null);
  atom.drop();
});
check('null cells in an I64 vector read as null', () => {
  const vec = rf.eval('[1 0Nl 3]');
  assert.deepEqual(vec.toJS(), [1, null, 3]);
  assert.equal(vec.at(1), null);
  assert.equal(vec.at(1, true), -(1n << 63n), 'raw access keeps the sentinel');
  vec.drop();
  const table = rf.eval('(table [a] (list [1 0Nl]))');
  assert.deepEqual(table.toRows(), [{ a: 1 }, { a: null }]);
  assert.deepEqual(table.toJS(), { a: [1, null] });
  table.drop();
  const list = rf.eval('(list 1 0Nl)');
  assert.deepEqual(list.toJS(), [1, null]);
  list.drop();
});

// --- I16 / I32 nulls follow the same rule (0Nh = INT16_MIN, 0Ni = INT32_MIN)
for (const [name, lit, make, sentinel] of [
  ['I16', '0Nh', v => rf.i16(v), -(2 ** 15)],
  ['I32', '0Ni', v => rf.i32(v), -(2 ** 31)],
]) {
  check(`a null ${name} atom and vector cell read as null`, () => {
    const atom = rf.eval(lit);
    assert.equal(atom.isNull, true);
    assert.equal(atom.toJS(), null);
    assert.equal(atom.value, sentinel, 'value keeps the raw sentinel');
    atom.drop();

    const built = make(null);
    assert.equal(rf.format(built), lit);
    built.drop();
    const seven = make(7);
    assert.equal(seven.isNull, false);
    assert.equal(seven.toJS(), 7);
    seven.drop();

    const vec = rf.eval(`(as '${name} [1 0Nl -3])`);
    assert.deepEqual(vec.toJS(), [1, null, -3]);
    assert.equal(vec.at(1), null);
    assert.equal(vec.at(1, true), sentinel, 'raw access keeps the sentinel');
    vec.drop();

    const table = rf.eval(`(table [a] (list (as '${name} [1 0Nl])))`);
    assert.deepEqual(table.toRows(), [{ a: 1 }, { a: null }]);
    table.drop();
  });
}
// --- controls: unaffected paths
check('control: i64 atoms in [0, 2^31) round-trip', () => {
  assert.equal(Number(evalJS('12345')), 12345);
  assert.equal(fmt(rf.i64(12345)), '12345');
});
check('control: the engine formats a large i64 it parsed itself', () => {
  assert.equal(fmt(rf.eval('1099511627776')), '1099511627776');
});
check('control: i64 / timestamp vectors are exact (typed-array path)', () => {
  const v = rf.vector(Types.I64, [2 ** 32 + 5]);
  assert.equal(v.typedArray[0], 4294967301n);
  v.drop();
  assert.equal(evalJS('[2026.01.01D00:00:00.000000000]')[0], 820540800000000000n);
});
check('control: TIMESPAN atoms are exact (lo/hi parts bridge)', () => {
  const d = rf.timespan(9007199254740993n);
  assert.equal(d.value, 9007199254740993n);
  d.drop();
});

const failed = results.filter(r => !r.ok);
for (const { name, ok, error } of results) {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}`);
  if (!ok) console.log(`         ${String(error.message).split('\n').filter(Boolean).join(' | ')}`);
}
console.log(`
${results.length - failed.length}/${results.length} passed, ${failed.length} failed`);
if (failed.length) process.exitCode = 1;

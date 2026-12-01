// Reproduction for the open i64 scalar ABI bug (see docs/open-abi-issues.md).
//
// NOT part of `npm test`: these cases fail today and are expected to until
// the scalar bridges are fixed.  Run with `npm run test:i64`; the script
// exits non-zero while any case is still wrong, so it can be wired into the
// gate as-is once they pass.  Cases marked "control" already pass and pin
// the paths that are not affected.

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
check('rf.timestamp(Date) builds the right instant', () => {
  assert.equal(fmt(rf.timestamp(new Date('2026-01-01T00:00:00Z'))), '2026.01.01D00:00:00.000000000');
});

// --- returns: read_i64 / read_timestamp return int64_t, JS sees the low word
check('an i64 atom >= 2^31 reads back intact', () => {
  assert.equal(Number(evalJS('3000000000')), 3000000000);
});
check('an i64 atom >= 2^32 reads back intact', () => {
  assert.equal(Number(evalJS('1099511627776')), 1099511627776);
});
check('a timestamp atom decodes to the right Date', () => {
  assert.equal(evalJS('2026.01.01D00:00:00.000000000').toISOString(), '2026-01-01T00:00:00.000Z');
});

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
console.log(`\n${results.length - failed.length}/${results.length} passed, ${failed.length} failed`);
if (failed.length) process.exitCode = 1;

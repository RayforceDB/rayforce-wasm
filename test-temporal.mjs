// Temporal scalars and vectors: DATE, TIME, TIMESTAMP.
//
//   - Values are UTC throughout, matching the engine: a JS Date is an instant
//     and is never converted through the host's local timezone.
//   - TIMESTAMP atoms are exact (lo/hi bridge; see docs/open-abi-issues.md).
//   - Null atoms and vector cells (0Nd, 0Nt, 0Np) read as null.
//
// The timezone bugs this covers are invisible on a UTC machine, so the file
// re-runs itself under several TZ settings and fails if any of them fails.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ZONES = ['UTC', 'Europe/Kyiv', 'America/New_York', 'Pacific/Kiritimati'];

if (!process.env.RF_TEMPORAL_CHILD) {
  let failed = false;
  for (const TZ of ZONES) {
    const run = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {
      env: { ...process.env, TZ, RF_TEMPORAL_CHILD: '1' },
      encoding: 'utf8',
    });
    const tail = run.stdout.trim().split('\n').filter(l => !l.startsWith('  ok') && !l.startsWith('WASM init'));
    console.log(`TZ=${TZ}: ${tail.join('\n')}${run.stderr.trim() ? '\n' + run.stderr.trim() : ''}`);
    if (run.status !== 0) failed = true;
  }
  process.exit(failed ? 1 : 0);
}

const { init, Types } = await import('./dist/index.js');
const rf = await init({ singleton: false });
const results = [];
function check(name, fn) {
  try { fn(); results.push({ name, ok: true }); }
  catch (error) { results.push({ name, ok: false, error }); }
}
const evalJS = src => { const r = rf.eval(src); try { assert.equal(r.isError, false, src); return r.toJS(); } finally { r.drop(); } };

// Engine-side oracle.  Bind the value to a global and compare it inside the
// engine, so the check depends on neither the SDK's readers nor the engine's
// display format.  `literal` is Rayfall source for the expected value.
function inEngine(obj, expr) {
  rf.set('__probe', obj);
  try { return evalJS(expr); } finally { rf.unset('__probe'); }
}
function engineHolds(obj, literal, type, { keep = false, count } = {}) {
  try {
    assert.strictEqual(inEngine(obj, '(type __probe)'), type, `engine type of ${literal}`);
    if (count !== undefined) assert.equal(inEngine(obj, '(count __probe)'), count, `engine count of ${literal}`);
    const eq = inEngine(obj, `(== __probe ${literal})`);
    const same = Array.isArray(eq) ? eq.length > 0 && eq.every(Boolean) : eq === true;
    assert.ok(same, `engine does not hold ${literal}`);
  } finally {
    if (!keep) obj.drop();
  }
}
function engineHoldsNull(obj, type, { keep = false } = {}) {
  try {
    assert.strictEqual(inEngine(obj, '(type __probe)'), type);
    assert.strictEqual(inEngine(obj, '(nil? __probe)'), true, `engine does not hold a null ${type}`);
  } finally {
    if (!keep) obj.drop();
  }
}

const summer = new Date('2026-07-01T12:34:56.789Z');   // DST in both northern test zones
const winter = new Date('2026-01-15T23:30:00.000Z');   // next calendar day east of UTC
const before = new Date('1999-12-31T23:59:59.999Z');   // one ms before the epoch

// --- TIMESTAMP ---------------------------------------------------------
check('rf.timestamp(Date) stores the UTC instant', () => {
  engineHolds(rf.timestamp(summer), '2026.07.01D12:34:56.789000000', 'timestamp');
  engineHolds(rf.timestamp(winter), '2026.01.15D23:30:00.000000000', 'timestamp');
  engineHolds(rf.timestamp(before), '1999.12.31D23:59:59.999000000', 'timestamp');
});
check('a timestamp atom decodes to the same instant', () => {
  assert.equal(evalJS('2026.07.01D12:34:56.789000000').getTime(), summer.getTime());
  assert.equal(evalJS('1999.12.31D23:59:59.999000000').getTime(), before.getTime());
  assert.equal(evalJS('2000.01.01D00:00:00.000000000').getTime(), Date.UTC(2000, 0, 1));
});
// A JS-only round trip: it cannot catch errors that cancel, which is why the
// two cases above pin each direction against the engine's own value.
check('Date -> timestamp -> Date round-trips', () => {
  for (const d of [summer, winter, before, new Date(0), new Date(Date.UTC(2100, 5, 1))]) {
    const atom = rf.timestamp(d);
    assert.equal(atom.toJS().getTime(), d.getTime());
    atom.drop();
  }
});
check('timestamp nanoseconds are exact bigints', () => {
  const atom = rf.timestamp(820540800123456789n);
  assert.equal(atom.value, 820540800123456789n);
  engineHolds(atom, '2026.01.01D00:00:00.123456789', 'timestamp', { keep: true });
  atom.drop();
  const parsed = rf.eval('2026.01.01D00:00:00.123456789');
  assert.equal(parsed.value, 820540800123456789n);
  assert.equal(parsed.toJS().toISOString(), '2026-01-01T00:00:00.123Z');
  parsed.drop();
  const neg = rf.timestamp(-1n);  // sub-millisecond before the epoch floors down
  assert.equal(neg.toJS().getTime(), Date.UTC(2000, 0, 1) - 1);
  neg.drop();
});
check('timestamp input is validated', () => {
  assert.throws(() => rf.timestamp(new Date(NaN)), RangeError);
  assert.throws(() => rf.timestamp(1n << 63n), RangeError);
});
check('a Date outside the signed 64-bit nanosecond range is rejected, not wrapped', () => {
  // Last and first whole milliseconds whose nanosecond count fits in int64.
  const maxMs = Date.UTC(2000, 0, 1) + 9223372036854;
  const minMs = Date.UTC(2000, 0, 1) - 9223372036854;
  engineHolds(rf.timestamp(new Date(maxMs)), '2292.04.10D23:47:16.854000000', 'timestamp');
  // The engine's own literal reader refuses 1707.09.22D00:12:43.146, the
  // minimum's spelling, as out of range; cast the nanosecond count instead.
  engineHolds(rf.timestamp(new Date(minMs)), "(as 'TIMESTAMP -9223372036854000000)", 'timestamp');
  const top = rf.timestamp(new Date(maxMs));
  assert.equal(top.value, 9223372036854000000n);
  assert.equal(top.toJS().getTime(), maxMs);
  top.drop();
  const bottom = rf.timestamp(new Date(minMs));
  assert.equal(bottom.value, -9223372036854000000n);
  assert.equal(bottom.toJS().getTime(), minMs);
  bottom.drop();

  const EPOCH = Date.UTC(2000, 0, 1);
  const outside = [maxMs + 1, minMs - 1, 8.64e15, -8.64e15,
    Date.UTC(2500, 0, 1),   // wrapped to 1915-06-14 before the check
    Date.UTC(1500, 0, 1)];  // wrapped to 2084
  const ok = new Date(maxMs);
  let allocations = 0;
  const initVector = rf._initVector;
  const temporal = [Types.TIMESTAMP, Types.DATE, Types.TIME];
  rf._initVector = (type, n) => { if (temporal.includes(type)) allocations++; return initVector(type, n); };
  try {
    for (const ms of outside) {
      const date = new Date(ms);
      assert.throws(() => rf.timestamp(date), RangeError, `atom ${ms}`);
      // Control: the same instant as a bigint was always refused.
      assert.throws(() => rf.timestamp(BigInt(ms - EPOCH) * 1000000n), RangeError, `bigint ${ms}`);
      // Rejected before anything is allocated, wherever the bad Date sits.
      assert.throws(() => rf.vector(Types.TIMESTAMP, [ok, date]), RangeError, `typed vector ${ms}`);
      assert.throws(() => rf.table({ t: [ok, date] }), RangeError, `table column ${ms}`);
      assert.throws(() => rf.list([date]), RangeError, `list ${ms}`);
    }
    assert.throws(() => rf.vector(Types.DATE, [ok, new Date(NaN)]), RangeError);
    assert.throws(() => rf.vector(Types.TIME, [ok, new Date(NaN)]), RangeError);
    assert.equal(allocations, 0, 'a refused Date vector was never allocated');
  } finally {
    rf._initVector = initVector;
  }

  // The boundaries themselves still build as vector cells.
  const edges = rf.vector(Types.TIMESTAMP, [new Date(minMs), new Date(maxMs)]);
  assert.deepEqual(Array.from(edges.typedArray), [-9223372036854000000n, 9223372036854000000n]);
  edges.drop();
});
check('the engine agrees with a UTC-offset string', () => {
  assert.equal(evalJS(`(as 'TIMESTAMP "2026-07-01T15:34:56.789+03:00")`).getTime(), summer.getTime());
});

// --- DATE ---------------------------------------------------------------
check('rf.date(Date) takes the UTC calendar day', () => {
  engineHolds(rf.date(summer), '2026.07.01', 'date');
  engineHolds(rf.date(winter), '2026.01.15', 'date');   // not the 16th, even east of UTC
  engineHolds(rf.date(new Date('2026-01-15T00:30:00Z')), '2026.01.15', 'date');  // not the 14th west of UTC
  engineHolds(rf.date(before), '1999.12.31', 'date');
  engineHolds(rf.date(0), '2000.01.01', 'date');
  engineHolds(rf.date(-1), '1999.12.31', 'date');
});
check('a date atom decodes to UTC midnight', () => {
  assert.equal(evalJS('2026.07.01').toISOString(), '2026-07-01T00:00:00.000Z');
  assert.equal(evalJS('1999.12.31').toISOString(), '1999-12-31T00:00:00.000Z');
  const atom = rf.date(summer);
  assert.equal(atom.toJS().toISOString(), '2026-07-01T00:00:00.000Z');
  atom.drop();
});

// --- TIME ---------------------------------------------------------------
check('rf.time(Date) takes the UTC time of day', () => {
  engineHolds(rf.time(summer), '12:34:56.789', 'time');
  engineHolds(rf.time(before), '23:59:59.999', 'time');
  engineHolds(rf.time(3723004), '01:02:03.004', 'time');
  assert.deepEqual(evalJS('12:34:56.789'), { hours: 12, minutes: 34, seconds: 56, milliseconds: 789 });
});

// --- vectors and tables ------------------------------------------------
check('Date arrays become UTC timestamp columns', () => {
  const table = rf.table({ ts: [summer, winter] });
  const col = table.col('ts');
  engineHolds(col, '[2026.07.01D12:34:56.789000000 2026.01.15D23:30:00.000000000]', 'TIMESTAMP', { keep: true, count: 2 });
  col.drop();
  table.drop();
});
check('rf.vector() converts Date elements for each temporal type', () => {
  for (const [type, name, expected] of [
    [Types.TIMESTAMP, 'TIMESTAMP', '[2026.07.01D12:34:56.789000000 2026.01.15D23:30:00.000000000]'],
    [Types.DATE, 'DATE', '[2026.07.01 2026.01.15]'],
    [Types.TIME, 'TIME', '[12:34:56.789 23:30:00.000]'],
  ]) engineHolds(rf.vector(type, [summer, winter]), expected, name, { count: 2 });
});

// --- nulls --------------------------------------------------------------
for (const [name, lit, make, sentinel] of [
  ['DATE', '0Nd', v => rf.date(v), -(2 ** 31)],
  ['TIME', '0Nt', v => rf.time(v), -(2 ** 31)],
  ['TIMESTAMP', '0Np', v => rf.timestamp(v), -(1n << 63n)],
]) {
  check(`a null ${name} atom and vector cell read as null`, () => {
    const atom = rf.eval(lit);
    assert.equal(atom.isNull, true);
    assert.equal(atom.toJS(), null);
    assert.equal(atom.value, sentinel, 'value keeps the raw sentinel');
    atom.drop();

    engineHoldsNull(make(null), name.toLowerCase());
    const real = make(1);
    assert.equal(real.isNull, false);
    real.drop();

    const vec = rf.eval(`(as '${name} [1 0Nl])`);
    assert.deepEqual(vec.toJS(), [1, null]);
    assert.equal(vec.at(1), null);
    assert.equal(vec.at(1, true), sentinel, 'raw access keeps the sentinel');
    vec.drop();

    const table = rf.eval(`(table [a] (list (as '${name} [1 0Nl])))`);
    assert.deepEqual(table.toRows(), [{ a: 1 }, { a: null }]);
    table.drop();
  });
}

const failed = results.filter(r => !r.ok);
for (const { name, ok, error } of results) {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}`);
  if (!ok) console.log(`         ${String(error.message).split('\n').filter(Boolean).join(' | ')}`);
}
console.log(`${results.length - failed.length}/${results.length} passed, ${failed.length} failed`);
if (failed.length) process.exitCode = 1;

// Bounded value controls for explicitly built release/debug artifacts.
// This never paints linear memory or infers stack bounds from a JS global.
import assert from 'node:assert/strict';

const profile = process.argv[2] ?? 'release';
assert.ok(['release', 'debug'].includes(profile), 'usage: node test-build-profiles.mjs release|debug');
assert.ok(process.argv.length <= 3, 'unexpected arguments');
const { default: createModule } = await import(new URL(`./dist/rayforce${profile === 'debug' ? '-debug' : ''}.js`, import.meta.url));
const { createRayforceSDK } = await import(new URL('./dist/rayforce.sdk.js', import.meta.url));
const rf = createRayforceSDK(await createModule());
const healthy = rf.eval('(+ 1 2)');
try { assert.equal(healthy.toJS(), 3); } finally { healthy.drop(); }

const a = Array.from({ length: 2000 }, (_, i) => i);
const b = a.map(i => i + 0.5);
const g = a.map(i => `k${i % 70}`);
const h = a.map(i => `q${i % 3}`);
const data = { a, b, g, h };
// Nine physical key columns exercise the pointer32 scratch sizing boundary,
// as well as the odd-key alignment exercised by the single-key controls.
const wideKeys = Array.from({ length: 9 }, (_, i) => `p${i}`);
for (let i = 0; i < wideKeys.length; ++i) data[wideKeys[i]] = i % 2 ? h : g;
const cases = [
  { query: '(select {from: __profile_smoke s: (sum a) by: g})', fields: ['g'] },
  { query: '(select {from: __profile_smoke s: (med b) by: g})', fields: ['g'], median: true },
  { query: '(select {from: __profile_smoke s: (sum a) m: (avg b) by: {g: g h: h}})', fields: ['g', 'h'], mean: true },
  { query: `(select {from: __profile_smoke s: (sum a) by: {${wideKeys.map(k => `${k}: ${k}`).join(' ')}}})`, fields: wideKeys },
];
const table = rf.table(data);
let bound = false;
try {
  rf.set('__profile_smoke', table);
  bound = true;
  for (const test of cases) {
    const expected = new Map();
    for (let i = 0; i < a.length; ++i) {
      const key = JSON.stringify(test.fields.map(f => data[f][i]));
      if (!expected.has(key)) expected.set(key, { sum: 0, values: [] });
      const entry = expected.get(key);
      entry.sum += a[i];
      entry.values.push(b[i]); // Ascending source values, hence ascending within each group.
    }
    const result = rf.eval(test.query);
    try {
      assert.equal(result.isError, false, test.query);
      const columns = result.toJS(); // Table.toJS returns column arrays, not row objects.
      assert.equal(result.rowCount, expected.size);
      const names = [...test.fields, 's', ...(test.mean ? ['m'] : [])];
      for (const name of names) assert.equal(columns[name].length, expected.size, name);
      const seen = new Set();
      for (let i = 0; i < result.rowCount; ++i) {
        const key = JSON.stringify(test.fields.map(f => columns[f][i]));
        assert.ok(expected.has(key), `unexpected key ${key}`);
        assert.equal(seen.has(key), false, `duplicate key ${key}`);
        seen.add(key);
        const entry = expected.get(key);
        if (test.median) {
          const n = entry.values.length, mid = Math.floor(n / 2);
          const median = n % 2 ? entry.values[mid] : (entry.values[mid - 1] + entry.values[mid]) / 2;
          assert.equal(Number(columns.s[i]), median);
        } else {
          assert.equal(Number(columns.s[i]), entry.sum);
          if (test.mean) {
            const mean = entry.values.reduce((x, y) => x + y, 0) / entry.values.length;
            assert.ok(Math.abs(Number(columns.m[i]) - mean) < 1e-9);
          }
        }
      }
      assert.equal(seen.size, expected.size);
    } finally { result.drop(); }
  }
} finally {
  try { if (bound) rf.unset('__profile_smoke'); } finally { table.drop(); }
}
console.log(`BUILD_PROFILE_${profile.toUpperCase()}_FOUR_GROUP_VALUE_ORACLES_PASS_NO_STACK_PAINT node=${process.version}`);

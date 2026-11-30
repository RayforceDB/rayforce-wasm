import assert from 'node:assert/strict';
import { init } from './dist/index.js';
const rf = await init({ singleton: false });
const dict = rf.eval('(dict [alpha beta] (list 1 2))');
assert.equal(dict.isError, false);
const keysOwner = dict.keys();
const valsOwner = dict.values();
const firstOwner = valsOwner.at(0);
const counts = [keysOwner.refCount, valsOwner.refCount, firstOwner.refCount];
try {
  assert.deepEqual(dict.toJS(), { alpha: 1, beta: 2 });
  assert.deepEqual([keysOwner.refCount, valsOwner.refCount, firstOwner.refCount], counts);
  const pairs = [];
  for (const [key, value] of dict) {
    try { pairs.push([key, value.toJS()]); } finally { value.drop(); }
  }
  assert.deepEqual(pairs, [['alpha', 1], ['beta', 2]]);
  // Closing an iterator releases its containers, not the owning dictionary.
  for (const [key, value] of dict) {
    try { assert.equal(key, 'alpha'); assert.equal(value.toJS(), 1); }
    finally { value.drop(); }
    break;
  }
  assert.deepEqual(dict.toJS(), { alpha: 1, beta: 2 });
  assert.deepEqual([keysOwner.refCount, valsOwner.refCount, firstOwner.refCount], counts);
} finally { firstOwner.drop(); valsOwner.drop(); keysOwner.drop(); dict.drop(); }
const special = rf.eval('(dict [__proto__ constructor] (list (dict [x] (list 7)) 2))');
try {
  assert.equal(special.isError, false);
  const out = special.toJS();
  assert.equal(Object.getPrototypeOf(out), Object.prototype);
  assert.deepEqual(Object.keys(out), ['__proto__', 'constructor']);
  assert.deepEqual(Object.getOwnPropertyDescriptor(out, '__proto__').value, { x: 7 });
  assert.equal(out.constructor, 2);
  assert.equal(JSON.stringify(out), '{"__proto__":{"x":7},"constructor":2}');
} finally { special.drop(); }
const spans = rf.eval('(dict [short wide missing] (list 0D00:00:00.000000001 (as \'TIMESPAN 9007199254740993) (as \'TIMESPAN 0Nl)))');
try {
  assert.equal(spans.isError, false);
  assert.deepEqual(spans.toJS(), { short: 1n, wide: 9007199254740993n, missing: null });
} finally { spans.drop(); }
const empty = rf.eval('(dict [] (list))');
try { assert.deepEqual(empty.toJS(), {}); assert.deepEqual([...empty], []); }
finally { empty.drop(); }
assert.equal(rf.eval('(+ 1 2)').toJS(), 3);
console.log('DICT_DECODE_KEYS_ITERATOR_PROTO_NESTED_TIMESPAN_REUSE_PASS');

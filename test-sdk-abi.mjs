import assert from 'node:assert/strict';
import {init, Types} from './dist/index.js';
const rf = await init({singleton:false});
let disposals=0;
const dispose=rf._disposeOwnedError;
rf._disposeOwnedError=(p)=>{disposals++;dispose(p);};
function value(expr) { const x=rf.eval(expr); try { assert.equal(x.isError,false,expr); return x.toJS(); } finally { x.drop(); } }
// Real nonfinal-index ABI plus retained input/COW and throwing errors.
const item=rf.i64(7);
const itemRC=item.refCount;
const list=rf.list([1,2,3]);
try {
  list.set(1,item); assert.deepEqual(list.toJS(),[1,7,3]);
  assert.equal(item.refCount,itemRC+1);
  list.set(-1,4); assert.deepEqual(list.toJS(),[1,7,4]);
  const old=list.clone();
  try { list.push(5); assert.deepEqual(old.toJS(),[1,7,4]); assert.deepEqual(list.toJS(),[1,7,4,5]); }
  finally {old.drop();}
  const before=list.ptr;
  for(const bad of [999,2**32,NaN,Infinity,1.25]) {
    const d=disposals;
    assert.throws(()=>list.set(bad,item),/List.set\(\) failed/);
    assert.equal(disposals,d+1,'newly owned range/index error disposed');
    assert.equal(list.ptr,before); assert.deepEqual(list.toJS(),[1,7,4,5]);
  }
  const miss=rf._vecAtIdx(list.ptr,2**32);
  assert.ok(rf._isObjNull(miss), 'large index must not truncate to slot zero');
  list._rebind(rf._vecInsert(list.ptr,1,item.ptr),'insert',item.ptr);
  assert.deepEqual(list.toJS(),[1,7,7,4,5]);
} finally {list.drop();}
assert.equal(item.refCount,itemRC); item.drop();
console.log('INDEX_ABI_LIST_COW_AND_NEW_ERROR_DISPOSAL_PASS');
// Guaranteed-before-allocation numeric rejections; never request a valid giant vector.
for(const type of [Types.U8,Types.I16,Types.I32,Types.I64,Types.SYM,Types.TIMESPAN]) {
  const d=disposals; assert.throws(()=>rf.vector(type,2**32),/vector\(\)/);
  assert.equal(disposals,d+1);
}
for(const n of [-1,NaN,Infinity,0.5]) assert.throws(()=>rf.vector(Types.I32,n),/vector\(\)/);
const badList=rf._initList(2**32);
assert.ok(rf._isObjError(badList));rf._disposeOwnedError(badList);
const empty=rf.vector(Types.I32,0);try{assert.equal(empty.length,0);}finally{empty.drop();}
console.log('PRE_NARROWING_CONSTRUCTOR_REFUSAL_PASS');
// Explicit byte lengths preserve storage, including NUL; C-string readback is not this oracle.
for(const text of ['abc','a\0b','long-prefix-with-NUL\0suffix','é🙂\0к']) {
 const x=rf.string(text);
 try {
  const bytes=new TextEncoder().encode(text).length;
  assert.equal(rf._strAtomLen(x.ptr),bytes);
  rf.set('__abi_text',x);
  assert.equal(value('(strlen __abi_text)'),bytes);
 } finally {rf.unset('__abi_text');x.drop();}
}
const sym=rf.symbol('clé_кол');try{assert.equal(sym.toJS(),'clé_кол');}finally{sym.drop();}
const syms=rf.vector(Types.SYM,['é','кол']);
try {assert.equal(syms.at(0),'é');assert.equal(syms.at(1),'кол');} finally {syms.drop();}
console.log('UTF8_AND_EMBEDDED_NUL_ENGINE_STORAGE_PASS');
// Caller-owned error alias is not a newly owned mutation failure.
const err=rf.eval('undefined_abi_probe');assert.equal(err.isError,true);
try {
 const code=err.code,d=disposals;
 const l=rf.list([1]);
 try {assert.throws(()=>l._rebind(err.ptr,'passthrough-control',err.ptr),/failed/);}
 finally {l.drop();}
 assert.equal(disposals,d);assert.equal(err.code,code);
 rf.set('__abi_borrowed_error',err);rf.unset('__abi_borrowed_error');
 assert.equal(disposals,d);assert.equal(err.code,code);
} finally {rf.unset('__abi_borrowed_error');rf._disposeOwnedError(err.release());}
const keep=rf.i64(9),keepRC=keep.refCount,d=disposals;
try {assert.throws(()=>rf.set('.sys.abi_probe',keep),/failed/);assert.equal(disposals,d+1);assert.equal(keep.refCount,keepRC);}
finally {keep.drop();}
console.log('BORROWED_ERROR_ALIAS_AND_GLOBAL_FAILURE_PASS');
// Temporary containers, Unicode keys, __proto__, and exact TIMESPAN rows survive composition.
const columns=Object.create(null);columns['clé']=[1,2];columns['кол']=[3,4];columns['__proto__']=[5,6];
const table=rf.table(columns);
try {
 assert.deepEqual(table.columnNames(),['clé','кол','__proto__']);
 const c=table.col('кол');try{assert.equal(c.at(1),4);}finally{c.drop();}
 const rows=table.toRows();
 assert.equal(rows[0]['clé'],1);assert.equal(rows[1]['кол'],4);
 assert.equal(Object.getOwnPropertyDescriptor(rows[0],'__proto__').value,5);
 assert.equal(Object.getPrototypeOf(rows[0]),Object.prototype);
}finally{table.drop();}
const spans=rf.eval('(table [d] (list (as \'TIMESPAN [1 9007199254740993 0Nl])))');
try{assert.equal(spans.isError,false);assert.deepEqual(spans.toRows(),[{d:1n},{d:9007199254740993n},{d:null}]);}finally{spans.drop();}
const dv=rf.vector(Types.TIMESPAN,[1n,null]);const alias=dv.clone();
try{dv.set(0,9007199254740993n);assert.equal(alias.at(0),1n);assert.equal(dv.at(0),9007199254740993n);assert.equal(dv.at(1),null);}finally{alias.drop();dv.drop();}
// JS conversion can throw before global_set; the already-created name is ours.
const originalSymbol=rf.symbol;let conversionName;
rf.symbol=function(name){const s=originalSymbol.call(this,name);if(name==='__abi_conversion_failure')conversionName=s;return s;};
try {
 const bad=new Proxy({}, {ownKeys(){throw new Error('expected conversion failure');}});
 assert.throws(()=>rf.set('__abi_conversion_failure',bad),/expected conversion failure/);
 assert.equal(conversionName.ptr,0,'temporary name released after conversion failure');
} finally {rf.symbol=originalSymbol;}
// Public raw fill exports also have a non-final/64-bit length boundary.
for (const [name,type,ArrayType,input] of [
 ['fill_i32_vec',Types.I32,Int32Array,[31,47]],
 ['fill_i64_vec',Types.I64,BigInt64Array,[11n,-9n]],
 ['fill_f64_vec',Types.F64,Float64Array,[1.25,-2.5]],
]) {
 const m=rf._wasm;
 const p=m._malloc(2*ArrayType.BYTES_PER_ELEMENT);
 assert.ok(p);
 const out=rf.vector(type,2);
 try {
  new ArrayType(m.HEAPU8.buffer,p,2).set(input);
  const fill=m.cwrap(name,null,['number','number','number']);
  fill(out.ptr,p,2**32); // safely clamped to the two-element destination
  const expected=input.map(x=>typeof x==='bigint'?Number(x):x);
  assert.deepEqual(out.toJS(),expected);
  new ArrayType(m.HEAPU8.buffer,p,2).fill(typeof input[0]==='bigint'?99n:99);
  fill(out.ptr,p,0.5); // invalid length, destination must stay intact
  assert.deepEqual(out.toJS(),expected);
 } finally {out.drop();m._free(p);}
}
const querySource=rf.table({x:[1,2]});const queryRC=querySource.refCount;
try {
 for(let i=0;i<1100;i++) {
  const result=querySource.select('x').execute();
  try {
   assert.equal(result.isError,false);assert.equal(result.rowCount,2);
   const col=result.col('x');try{assert.deepEqual(col.toJS(),[1,2]);}finally{col.drop();}
  } finally {result.drop();}
 }
 assert.equal(querySource.refCount,queryRC);
} finally {querySource.drop();}
console.log('FILL_LENGTH_ABI_AND_QUERY_BINDING_LIFETIME_PASS');
assert.equal(value('(+ 1 2)'),3);
rf._disposeOwnedError=dispose;
console.log('CORRECTED_ABI_FIRST_FOCUSED_PASS');

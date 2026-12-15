import assert from 'node:assert/strict';
import { init } from './dist/index.js';
import { RayforceSDK } from './dist/rayforce.sdk.js';
const rf = await init({singleton:false});
const value=rf.i64(7);
try {
  for(const [name,fn] of [['set',()=>rf.set('.sys.__sdk_diag_probe',value)],['unset',()=>rf.unset('.sys.__sdk_diag_probe')]]) {
    assert.throws(fn,error=>error instanceof Error && error.message.startsWith(name+'(') && /failed: \S/.test(error.message));
  }
  assert.equal(value.toJS(),7);
  const healthy=rf.eval('(+ 1 2)');try{assert.equal(healthy.toJS(),3);}finally{healthy.drop();}
} finally {value.drop();}
const text=RayforceSDK.prototype._errorText;
assert.equal(text.call({_getErrorMessage:()=> 'specific detail',_getErrorCode:()=> 'domain'},123),'specific detail');
assert.equal(text.call({_getErrorMessage:()=> '',_getErrorCode:()=> 'domain'},123),'domain');
assert.equal(text.call({_getErrorMessage:()=> '',_getErrorCode:()=> ''},123),'unknown engine error');
console.log('SDK_ERROR_MESSAGE_OR_CODE_AND_HEALTHY_REUSE_PASS');

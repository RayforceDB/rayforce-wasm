import assert from 'node:assert/strict';
import {List, RayforceSDK} from './dist/rayforce.sdk.js';

// A protocol seam, not native allocation-failure injection: assert that text
// is copied before disposal, and that borrowed passthrough errors stay owned
// by their caller. Production/native failure coverage is a separate concern.
function failure({message='',code='',borrowed=false,original=false,expected}) {
  const ptr=77,input=borrowed?77:13,originalPtr=original?77:41;
  let disposed=false;const dropped=[];
  const sdk={
    _isObjNull:()=>false,
    _isObjError:()=>true,
    _getErrorMessage:p=>{assert.equal(p,ptr);assert.equal(disposed,false);return message;},
    _getErrorCode:p=>{assert.equal(p,ptr);assert.equal(disposed,false);return code;},
    _errorText:RayforceSDK.prototype._errorText,
    _disposeOwnedError:p=>{assert.equal(p,ptr);assert.equal(disposed,false);disposed=true;dropped.push(p);},
  };
  const list={_ptr:originalPtr,_sdk:sdk};
  assert.throws(()=>List.prototype._rebind.call(list,ptr,'push',input),e=>e instanceof Error && e.message===`List.push() failed: ${expected}`);
  assert.equal(list._ptr,originalPtr);
  assert.deepEqual(dropped,borrowed||original?[]:[ptr]);
}
failure({code:'oom',expected:'oom'});
failure({code:'oom',borrowed:true,expected:'oom'});
// An error passed through as the original receiver is borrowed too.
failure({code:'oom',original:true,expected:'oom'});
failure({message:'specific detail',code:'range',expected:'specific detail'});
failure({expected:'unknown engine error'});
const nullList={_ptr:41,_sdk:{_isObjNull:()=>true}};
assert.throws(()=>List.prototype._rebind.call(nullList,0,'set',13),/engine returned null/);
assert.equal(nullList._ptr,41);
const successList={_ptr:41,_sdk:{_isObjNull:()=>false,_isObjError:()=>false}};
List.prototype._rebind.call(successList,99,'push',13);assert.equal(successList._ptr,99);
console.log('LIST_DIAGNOSTIC_SNAPSHOT_OWNED_BORROWED_AND_REBIND_PROTOCOL_PASS');

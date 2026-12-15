// Strict consumer check of the entry-point `create` helpers: each accepts the
// same input as the SDK constructor it forwards to, null included.
import { create, init, I64 } from '../src/index.js';
async function check() {
  const rf = await init();
  const viaSdk: I64 = rf.i64(null);
  const viaCreate: I64 = create.i64(null);
  const exact: I64 = create.i64(9007199254740993n);
  const plain: I64 = create.i64(42);
  const read: number | bigint | null = viaCreate.toJS();
  // @ts-expect-error undefined is not the null atom
  create.i64(undefined);
  // @ts-expect-error strings are not coerced
  create.i64('1');
  for (const atom of [viaSdk, viaCreate, exact, plain]) atom.drop();
  return read;
}
void check;

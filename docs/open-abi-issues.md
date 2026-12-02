# ABI fixes and remaining limits on the v3.5.0 branch

Two findings originally measured on `cc1b51d` (core v3.5.0, Emscripten
6.0.6). The scalar bridge defect below is now fixed; its examples preserve
the pre-fix observations.

**Status:** issue 1 is fixed on this branch for I64 and for the temporal
scalars. Raw string calls still require a readable span supplied by the caller,
as documented in the README; this is not an allocation-provenance API.

## 1. i64 scalars cross the JS boundary as 32 bits

### Cause before the scalar fix

The build links with `-s WASM_BIGINT=0`, which legalizes every `int64_t`
parameter into two i32 words (lo, hi) and every `int64_t` return into a low
word plus a side-channel high word. The original SDK cwrapped each as a single
`'number'`, so:

- a trailing `int64_t` **parameter** receives the JS value as its low word and
  0 as its high word;
- an `int64_t` **return** hands JS the low word only, as a signed i32.

PR #5 and PR #7 fixed this for indices and lengths by retyping them `double`
(`ray_jsidx_t`). That cannot fix scalars: a double is exact only to 2^53
(about 9e15), and timestamps are nanoseconds since 2000 (about 8e17 today).

### Affected exports

Parameters: `init_i64`, `init_date`, `init_time`, `init_timestamp`.

Returns: `read_i64`, `read_timestamp`, `read_symbol_id`, `get_obj_len`,
`str_atom_len`, `get_data_byte_size`, `intern_symbol`, `get_cmd_counter`,
`table_count`. The remaining legacy length/count/symbol-ID result bridges
still expose only a signed low 32-bit word. The wasm32 heap size is not a
general exactness guarantee for those values. SDK I64 and timestamp readers
now use the separate low/high-word bridges described below.

### Observed (before the I64 fix)

| Call | Result | Expected |
|---|---|---|
| `rf.format(rf.i64(2**32 + 5))` | `5` | `4294967301` |
| `rf.format(rf.i64(-1))` | `4294967295` | `-1` |
| `rf.eval('3000000000').toJS()` | `-1294967296` | `3000000000` |
| `rf.eval('1099511627776').toJS()` | `0` | `1099511627776` |
| `rf.format(rf.timestamp(new Date('2026-01-01T00:00:00Z')))` | `2000.01.01D00:00:02.612461568` | `2026.01.01D00:00:00.000000000` |
| `rf.eval('2026.01.01D00:00:00.000000000').toJS()` | `1999-12-31T23:59:58.317Z` | `2026-01-01T00:00:00.000Z` |

Negative values are wrong on the way in, not only large ones: the engine
holds 4294967295 for `rf.i64(-1)`. Reading it back through `read_i64` shows
`-1` again, because the low word is reinterpreted as signed, so a JS-only
round trip hides it.

Not affected: i64 and timestamp **vectors** and table columns (they are read
and written through `BigInt64Array` views), values the engine parses and
formats itself, and TIMESPAN atoms.

`test-i64-scalars.mjs` covers the I64 rows and `test-temporal.mjs` the
timestamp rows; both run in `npm test`.

### What the I64 fix changed

- `rf.i64(value)` accepts a number or a bigint, sends it as (lo, hi), and
  throws `RangeError` outside the signed 64-bit range or for NaN/Infinity.
- `I64.value` / `toJS()` return a number when the value is a safe integer and
  an exact bigint otherwise, matching `Vector.toJS()`. The typings are now
  `number | bigint`.
- A null I64 (`0Nl`, INT64_MIN) reads as `null` from `I64.toJS()`,
  `Vector.at()`, `Vector.toJS()` and table rows; `I64.isNull` is true and
  `rf.i64(null)` builds it. `I64.value` and `Vector.at(i, true)` keep the raw
  sentinel. Writing null into an I64 vector from JS is not supported.
  I16 (`0Nh`) and I32 (`0Ni`) atoms and vectors follow the same rule.
- The legacy `init_i64` / `read_i64` exports are unchanged for raw callers.

### Temporal scalars

Fixed the same way, together with two related defects:

- **Exact timestamps.** `rf.timestamp()` uses `init_timestamp_parts(lo, hi)`
  and `RayTimestamp.value` reads through `read_i64_lo` / `read_i64_hi`. `value`
  is always a bigint of nanoseconds. `init_date` / `init_time` now take
  `int32_t`, so negative values (pre-2000 dates) arrive sign-extended.
- **UTC throughout.** The SDK used `new Date(2000, 0, 1)` (local midnight) as
  its epoch and `getHours()` for times, so every converted value was shifted
  by the host's UTC offset, and by a further hour across a DST boundary. It
  was invisible on UTC machines, CI included. The epoch is now
  `Date.UTC(2000, 0, 1)`: a `Date` is stored as the instant it is,
  `rf.date(Date)` takes the UTC calendar day, `rf.time(Date)` the UTC time of
  day, and `RayDate.toJS()` returns UTC midnight. This matches the engine,
  whose timestamps are UTC (`.time.utc`, offset-aware string casts).
- **Nulls.** `0Nd`, `0Nt` and `0Np` read as `null` from atoms, vectors and
  table rows, with `isNull` true; `rf.date(null)` etc. build them.

`test-temporal.mjs` covers this and re-runs itself under four `TZ` settings.

Not changed: temporal **vector** cells still read as raw numbers (days,
milliseconds, nanoseconds), not `Date` objects; only their nulls are mapped.

### Bridge options considered (option 1 is implemented)

1. **lo/hi parts bridges** (recommended). PR #7 already does this for
   TIMESPAN: `init_timespan_parts(uint32_t lo, int32_t hi)`,
   `read_timespan_lo` / `read_timespan_hi`, with the SDK splitting and joining
   a BigInt. The same shape works for `init_i64`, `init_timestamp`, `read_i64`
   and `read_timestamp`; `init_date` / `init_time` hold 32-bit values and can
   simply take `int32_t`. No build-flag change, and existing callers that pass
   a Number keep working.
2. `-s WASM_BIGINT=1`. Fixes every export at once, but every i64 argument and
   return becomes a BigInt, which changes all cwrap call sites and the raw
   `Module._*` ABI for embedders.
3. Pass values as decimal strings. Works, but allocates per call.

The implemented `I64.toJS()` contract returns an exact BigInt for values
outside the safe Number range, rather than a rounded Number.

## 2. Raw string exports trust the caller's length

`init_string_str`, `init_symbol_str`, `intern_symbol` and `table_col` take a
pointer and an explicit byte length. PR #5 clamped the length at the first
NUL; that stopped over-reads but truncated legitimate embedded NULs
(`'a\0b'` was stored as one byte). PR #7 removed the clamp so embedded NULs
survive, which reopens the over-read for raw callers:

- `_init_string_str(p, 4096)` on a 3-byte buffer returns a 4096-byte string of
  adjacent heap contents;
- `_intern_symbol(p, 1e6)` permanently interns a megabyte of heap as a symbol.

The SDK is not affected: it always passes `lengthBytesUTF8(value)`. Only code
calling `Module._*` directly can trigger it.

A fix that keeps both properties: leave the explicit length, and reject any
call where `ptr + len` runs past the end of linear memory
(`__builtin_wasm_memory_size(0) * 65536`). That bounds the read to the heap
without scanning for a NUL. It does not prove the bytes belong to the caller's
allocation, so the README should still state that raw callers must pass a
valid extent.

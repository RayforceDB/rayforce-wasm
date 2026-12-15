/**
 * RayforceDB JavaScript SDK
 * 
 * Full-featured zero-copy wrapper for RayforceDB WASM module.
 * Provides TypedArray views over native Rayforce vectors for efficient data access.
 * 
 * @module rayforce
 * @version 0.3.0
 */

// ============================================================================
// SDK Factory
// ============================================================================

/**
 * Creates a new RayforceDB SDK instance.
 * @param {Object} wasmModule - The initialized Emscripten WASM module
 * @returns {RayforceSDK} The SDK instance
 */
export function createRayforceSDK(wasmModule) {
  return new RayforceSDK(wasmModule);
}

// ============================================================================
// Type Constants
// ============================================================================

// v2 type codes: RAY_F32 was inserted at slot 6, shifting F64 from 10→7,
// DATE 7→8, TIME 8→9, TIMESTAMP 9→10, GUID stays 11.  RAY_SYM is now 12
// (the v1 C8 slot) and RAY_STR is a new variable-length string column at 13.
export const Types = Object.freeze({
  LIST: 0,
  B8: 1,
  U8: 2,
  I16: 3,
  I32: 4,
  I64: 5,
  F32: 6,
  F64: 7,
  DATE: 8,
  TIME: 9,
  TIMESTAMP: 10,
  GUID: 11,
  SYM: 12,
  STR: 13,
  TIMESPAN: 16,
  TABLE: 98,
  DICT: 99,
  LAMBDA: 100,
  NULL: 126,
  ERR: 127,
  // Deprecated aliases for one release; emit warnings if you read these.
  SYMBOL: 12,
  C8: 12,
});

// Element sizes for each type (in bytes).  STR has no entry — RAY_STR
// vectors use per-cell ray_str_t structs that JS reads via _strVecGet.
const ELEMENT_SIZES = {
  [Types.B8]: 1,
  [Types.U8]: 1,
  [Types.I16]: 2,
  [Types.I32]: 4,
  [Types.I64]: 8,
  [Types.F32]: 4,
  [Types.F64]: 8,
  [Types.DATE]: 4,
  [Types.TIME]: 4,
  [Types.TIMESTAMP]: 8,
  [Types.TIMESPAN]: 8,
  [Types.SYM]: 8,
  [Types.GUID]: 16,
  [Types.LIST]: 4, // pointer size in WASM32
};

// TypedArray constructors for each type.  STR/LIST aren't typed-array-viewable.
const TYPED_ARRAY_MAP = {
  [Types.B8]: Int8Array,
  [Types.U8]: Uint8Array,
  [Types.I16]: Int16Array,
  [Types.I32]: Int32Array,
  [Types.I64]: BigInt64Array,
  [Types.F32]: Float32Array,
  [Types.F64]: Float64Array,
  [Types.DATE]: Int32Array,
  [Types.TIME]: Int32Array,
  [Types.TIMESTAMP]: BigInt64Array,
  [Types.TIMESPAN]: BigInt64Array,
  [Types.SYM]: BigInt64Array,
};

// Keys in decoded objects come from user data (dict keys, column names), so a
// plain `obj[key] = v` silently drops `__proto__`: it hits Object.prototype's
// setter instead of creating an own property, and an object value would even
// re-point the result's prototype.  defineProperty makes every key round-trip
// as an own enumerable data property while keeping Object.prototype available
// on the result (so `.hasOwnProperty`, spread and JSON.stringify behave).
function setOwn(obj, key, value) {
  Object.defineProperty(obj, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

// ============================================================================
// Main SDK Class
// ============================================================================

const TIMESPAN_NULL = -(1n << 63n);
const I64_NULL = -(1n << 63n);  // the engine's 0Nl sentinel (INT64_MIN)
const I32_NULL = -(2 ** 31);     // 0Ni (INT32_MIN)
const I16_NULL = -(2 ** 15);     // 0Nh (INT16_MIN)
// 32-bit-and-narrower vector types whose minimum value is the engine's null
// sentinel (0Nh, 0Ni, 0Nd, 0Nt).
const INT_NULLS = {
  [Types.I16]: I16_NULL, [Types.I32]: I32_NULL,
  [Types.DATE]: I32_NULL, [Types.TIME]: I32_NULL,
};

// Temporal values are UTC throughout, as in the engine: DATE counts days and
// TIMESTAMP nanoseconds from 2000-01-01T00:00:00Z, TIME is milliseconds since
// UTC midnight.  A JS Date is an instant; converting through the host's local
// timezone would shift every value by the machine's offset.
const EPOCH_MS = Date.UTC(2000, 0, 1);
const DAY_MS = 86400000;
function instantMs(date) {
  const ms = date.getTime();
  if (Number.isNaN(ms)) throw new RangeError('Invalid Date');
  return ms;
}
const dateToDays = date => Math.floor((instantMs(date) - EPOCH_MS) / DAY_MS);
const dateToDayMs = date => ((instantMs(date) % DAY_MS) + DAY_MS) % DAY_MS;
// A JS Date spans +/-8.64e15 ms, about a thousand times the signed 64-bit
// nanosecond range (1707-09-22 .. 2292-04-10), so the product is checked: both
// the lo/hi atom bridge and a BigInt64Array store would wrap it silently.
function dateToNs(date) {
  const ns = BigInt(instantMs(date) - EPOCH_MS) * 1000000n;
  if (ns < -(1n << 63n) || ns > (1n << 63n) - 1n) throw new RangeError('Date outside the TIMESTAMP range');
  return ns;
}
const DATE_CONVERTERS = {
  [Types.TIMESTAMP]: dateToNs, [Types.DATE]: dateToDays, [Types.TIME]: dateToDayMs,
};
function timestampBits(value) {
  if (value === null) return I64_NULL;
  if (value instanceof Date) return dateToNs(value);
  const ns = typeof value === 'bigint' ? value : BigInt(Math.trunc(Number(value)));
  if (ns < -(1n << 63n) || ns > (1n << 63n) - 1n) throw new RangeError('TIMESTAMP outside signed 64-bit range');
  return ns;
}
function timespanBits(value) {
  if (value === null) return TIMESPAN_NULL;
  if (typeof value !== 'bigint' && (typeof value !== 'number' || !Number.isSafeInteger(value))) {
    throw new TypeError('TIMESPAN requires bigint or a safe integer nanosecond count');
  }
  const ns = BigInt(value);
  if (ns < TIMESPAN_NULL || ns > (1n << 63n) - 1n) throw new RangeError('TIMESPAN outside signed 64-bit range');
  return ns;
}

class RayforceSDK {
  constructor(wasm) {
    this._wasm = wasm;
    this._cmdCounter = 0;
    this._setupBindings();
  }

  _setupBindings() {
    const w = this._wasm;

    // Core
    this._evalCmd        = w.cwrap('eval_cmd',         'number', ['string', 'string']);
    this._strOfObj       = w.cwrap('strof_obj',        'string', ['number']);
    this._versionStr     = w.cwrap('version_str',      'string', []);

    // Memory: ray_release / ray_retain are exported directly from the engine.
    this._release        = w.cwrap('ray_release',      null,     ['number']);
    this._retain         = w.cwrap('ray_retain',       null,     ['number']);

    // Type introspection
    this._getObjType     = w.cwrap('get_obj_type',     'number', ['number']);
    this._getObjLen      = w.cwrap('get_obj_len',      'number', ['number']);
    this._isObjAtom      = w.cwrap('is_obj_atom',      'number', ['number']);
    this._isObjVector    = w.cwrap('is_obj_vector',    'number', ['number']);
    this._isObjNull      = w.cwrap('is_obj_null',      'number', ['number']);
    this._isObjError     = w.cwrap('is_obj_error',     'number', ['number']);
    this._getObjRc       = w.cwrap('get_obj_rc',       'number', ['number']);

    // Error info
    this._getErrorCode    = w.cwrap('get_error_code',    'string', ['number']);
    this._getErrorMessage = w.cwrap('get_error_message', 'string', ['number']);
    // Only newly owned mutation errors; never borrowed input/result aliases.
    this._disposeOwnedError = w.cwrap('dispose_owned_error', null, ['number']);
    this._getErrorTrace   = w.cwrap('get_error_trace',   'number', []);

    // Memory access for zero-copy views
    this._getDataPtr      = w.cwrap('get_data_ptr',      'number', ['number']);
    this._getElementSize  = w.cwrap('get_element_size',  'number', ['number']);
    this._getDataByteSize = w.cwrap('get_data_byte_size','number', ['number']);

    // Atom constructors
    this._initB8         = w.cwrap('init_b8',          'number', ['number']);
    this._initU8         = w.cwrap('init_u8',          'number', ['number']);
    this._initI16        = w.cwrap('init_i16',         'number', ['number']);
    this._initI32        = w.cwrap('init_i32',         'number', ['number']);
    this._initI64        = w.cwrap('init_i64',         'number', ['number']);
    this._initF32        = w.cwrap('init_f32',         'number', ['number']);
    this._initF64        = w.cwrap('init_f64',         'number', ['number']);
    this._initDate       = w.cwrap('init_date',        'number', ['number']);
    this._initTime       = w.cwrap('init_time',        'number', ['number']);
    this._initTimestamp  = w.cwrap('init_timestamp',   'number', ['number']);
    this._initTimestampParts = w.cwrap('init_timestamp_parts', 'number', ['number', 'number']);
    this._initI64Parts   = w.cwrap('init_i64_parts',   'number', ['number', 'number']);
    this._readI64Lo      = w.cwrap('read_i64_lo',      'number', ['number']);
    this._readI64Hi      = w.cwrap('read_i64_hi',      'number', ['number']);
    this._initTimespanParts = w.cwrap('init_timespan_parts', 'number', ['number', 'number']);
    this._readTimespanLo = w.cwrap('read_timespan_lo', 'number', ['number']);
    this._readTimespanHi = w.cwrap('read_timespan_hi', 'number', ['number']);
    this._timespanVecMarkNulls = w.cwrap('timespan_vec_mark_nulls', null, ['number']);
    this._timespanVecSetParts = w.cwrap('timespan_vec_set_parts', 'number', ['number', 'number', 'number', 'number']);
    this._initSymbolStr  = w.cwrap('init_symbol_str',  'number', ['string', 'number']);
    this._initStringStr  = w.cwrap('init_string_str',  'number', ['string', 'number']);

    // Atom readers
    this._readB8         = w.cwrap('read_b8',          'number', ['number']);
    this._readU8         = w.cwrap('read_u8',          'number', ['number']);
    this._readI16        = w.cwrap('read_i16',         'number', ['number']);
    this._readI32        = w.cwrap('read_i32',         'number', ['number']);
    this._readI64        = w.cwrap('read_i64',         'number', ['number']);
    this._readF32        = w.cwrap('read_f32',         'number', ['number']);
    this._readF64        = w.cwrap('read_f64',         'number', ['number']);
    this._readDate       = w.cwrap('read_date',        'number', ['number']);
    this._readTime       = w.cwrap('read_time',        'number', ['number']);
    this._readTimestamp  = w.cwrap('read_timestamp',   'number', ['number']);
    this._readSymbolId   = w.cwrap('read_symbol_id',   'number', ['number']);
    this._symbolToStr    = w.cwrap('symbol_to_str',    'string', ['number']);
    this._symbolVecGet   = w.cwrap('symbol_vec_get',   'string', ['number', 'number']);

    // String helpers (RAY_STR atoms + RAY_STR vector cells)
    this._strAtomPtr     = w.cwrap('str_atom_ptr',     'string', ['number']);
    this._strAtomLen     = w.cwrap('str_atom_len',     'number', ['number']);
    this._strVecGet      = w.cwrap('str_vec_get',      'string', ['number', 'number']);

    // CSV
    this._readCSV        = w.cwrap('read_csv',         'number', ['string']);

    // Vector / list constructors and ops
    this._initVector     = w.cwrap('init_vector',      'number', ['number', 'number']);
    this._initList       = w.cwrap('init_list',        'number', ['number']);
    this._vecAtIdx       = w.cwrap('vec_at_idx',       'number', ['number', 'number']);
    this._vecSetIdx      = w.cwrap('vec_set_idx',      'number', ['number', 'number', 'number']);
    this._vecPush        = w.cwrap('vec_push',         'number', ['number', 'number']);
    this._vecInsert      = w.cwrap('vec_insert',       'number', ['number', 'number', 'number']);

    // Dict
    this._initDict       = w.cwrap('init_dict',        'number', ['number', 'number']);
    this._dictKeys       = w.cwrap('dict_keys',        'number', ['number']);
    this._dictVals       = w.cwrap('dict_vals',        'number', ['number']);
    this._dictGet        = w.cwrap('dict_get',         'number', ['number', 'number']);
    this._dictHas        = w.cwrap('dict_has',         'number', ['number', 'number']);
    this._dictKeyType    = w.cwrap('dict_key_type',    'number', ['number']);
    this._nullObj        = w.cwrap('null_obj',         'number', []);

    // Table
    this._initTable      = w.cwrap('init_table',       'number', ['number', 'number']);
    this._tableKeys      = w.cwrap('table_keys',       'number', ['number']);
    this._tableVals      = w.cwrap('table_vals',       'number', ['number']);
    this._tableCol       = w.cwrap('table_col',        'number', ['number', 'string', 'number']);
    this._tableRow       = w.cwrap('table_row',        'number', ['number', 'number']);
    this._tableCount     = w.cwrap('table_count',      'number', ['number']);

    // Query operations
    this._querySelect    = w.cwrap('query_select',     'number', ['number']);
    this._queryUpdate    = w.cwrap('query_update',     'number', ['number']);
    this._tableInsert    = w.cwrap('table_insert',     'number', ['number', 'number']);
    this._tableUpsert    = w.cwrap('table_upsert',     'number', ['number', 'number', 'number']);

    // Misc
    this._internSymbol   = w.cwrap('intern_symbol',    'number', ['string', 'number']);
    this._globalSet      = w.cwrap('global_set',       'number', ['number', 'number']);
    this._getTypeName    = w.cwrap('get_type_name',    'string', ['number']);
  }

  // ==========================================================================
  // Core Methods
  // ==========================================================================

  /**
   * Get RayforceDB version string
   * @returns {string}
   */
  get version() {
    return this._versionStr();
  }

  /**
   * Evaluate a Rayfall expression
   * @param {string} code - The expression to evaluate
   * @param {string} [sourceName] - Optional source name for error tracking
   * @returns {RayObject} The result wrapped in appropriate type
   */
  eval(code, sourceName) {
    const ptr = this._evalCmd(code, sourceName || `eval:${++this._cmdCounter}`);
    return this._wrapPtr(ptr);
  }

  /**
   * Evaluate and return raw result (for internal use)
   * @param {string} code
   * @returns {number} Raw pointer
   */
  _evalRaw(code) {
    return this._evalCmd(code, `eval:${++this._cmdCounter}`);
  }

  /**
   * Format any RayObject to string
   * @param {RayObject|number} obj
   * @returns {string}
   */
  format(obj) {
    const ptr = obj instanceof RayObject ? obj._ptr : obj;
    return this._strOfObj(ptr);
  }

  // ==========================================================================
  // Type Wrapping
  // ==========================================================================

  // Error text is transient: snapshot it before disposing the owned error.
  _errorText(ptr) {
    return this._getErrorMessage(ptr) || this._getErrorCode(ptr) || "unknown engine error";
  }

  // Fresh constructor results only, never borrowed inputs/passthrough errors.
  _constructorPtr(ptr, operation) {
    if (!ptr) throw new Error(`${operation}: engine allocation failed`);
    const type = this._getObjType(ptr);
    if (type === Types.ERR) {
      let message;
      try { message = this._errorText(ptr); }
      finally { this._disposeOwnedError(ptr); }
      throw new Error(`${operation}: ${message}`);
    }
    if (type === Types.NULL) throw new Error(`${operation}: engine returned null`);
    return ptr;
  }

  /**
   * Wrap a raw pointer in the appropriate RayObject subclass
   * @param {number} ptr
   * @returns {RayObject}
   */
  _wrapPtr(ptr) {
    if (ptr === 0) return new RayNull(this, 0);
    
    const type = this._getObjType(ptr);
    const isAtom = this._isObjAtom(ptr);
    const absType = type < 0 ? -type : type;
    
    // Check for error
    if (type === Types.ERR) {
      return new RayError(this, ptr);
    }
    
    // Check for null
    if (type === Types.NULL || this._isObjNull(ptr)) {
      return new RayNull(this, ptr);
    }
    
    // Atoms (scalars)
    if (isAtom) {
      switch (absType) {
        case Types.B8:        return new B8(this, ptr);
        case Types.U8:        return new U8(this, ptr);
        case Types.I16:       return new I16(this, ptr);
        case Types.I32:       return new I32(this, ptr);
        case Types.I64:       return new I64(this, ptr);
        case Types.F32:       return new F32(this, ptr);
        case Types.F64:       return new F64(this, ptr);
        case Types.DATE:      return new RayDate(this, ptr);
        case Types.TIME:      return new RayTime(this, ptr);
        case Types.TIMESTAMP: return new RayTimestamp(this, ptr);
        case Types.TIMESPAN:  return new RayTimespan(this, ptr);
        case Types.SYM:       return new Sym(this, ptr);
        case Types.STR:       return new RayString(this, ptr);
        case Types.GUID:      return new GUID(this, ptr);
        default:              return new RayObject(this, ptr);
      }
    }

    // Vectors and containers
    switch (type) {
      case Types.STR:    return new StrVector(this, ptr);
      case Types.LIST:   return new List(this, ptr);
      case Types.DICT:   return new Dict(this, ptr);
      case Types.TABLE:  return new Table(this, ptr);
      case Types.LAMBDA: return new Lambda(this, ptr);
      default:
        if (TYPED_ARRAY_MAP[type]) return new Vector(this, ptr, type);
        return new RayObject(this, ptr);
    }
  }

  // ==========================================================================
  // Constructors
  // ==========================================================================

  /**
   * Create a boolean value
   * @param {boolean} value
   * @returns {B8}
   */
  b8(value) {
    return new B8(this, this._initB8(value ? 1 : 0));
  }

  /**
   * Create an unsigned byte value
   * @param {number} value
   * @returns {U8}
   */
  u8(value) {
    return new U8(this, this._initU8(value & 0xFF));
  }

  /**
   * Create a 16-bit integer; `null` makes the null atom (0Nh)
   * @param {number|null} value
   * @returns {I16}
   */
  i16(value) {
    return new I16(this, this._initI16(value === null ? I16_NULL : value | 0));
  }

  /**
   * Create a 32-bit float
   * @param {number} value
   * @returns {F32}
   */
  f32(value) {
    return new F32(this, this._initF32(value));
  }

  /**
   * Create a 32-bit integer; `null` makes the null atom (0Ni)
   * @param {number|null} value
   * @returns {I32}
   */
  i32(value) {
    return new I32(this, this._initI32(value === null ? I32_NULL : value | 0));
  }

  /**
   * Create a 64-bit integer.  Pass a bigint for values beyond 2^53; a
   * fractional number is truncated toward zero.  `null` makes the null
   * atom (0Nl).
   * @param {number|bigint|null} value
   * @returns {I64}
   */
  i64(value) {
    // The value crosses as explicit (lo, hi) words: a bare int64_t parameter
    // is legalized into two i32s and a one-'number' cwrap drops the high one.
    const v = value === null ? I64_NULL
      : typeof value === 'bigint' ? value : BigInt(Math.trunc(Number(value)));
    if (v < -(1n << 63n) || v > (1n << 63n) - 1n) throw new RangeError('I64 outside signed 64-bit range');
    return new I64(this, this._constructorPtr(
      this._initI64Parts(Number(v & 0xffffffffn), Number(BigInt.asIntN(32, v >> 32n))), 'i64()'));
  }

  /**
   * Create a 64-bit float
   * @param {number} value
   * @returns {F64}
   */
  f64(value) {
    return new F64(this, this._initF64(value));
  }

  /**
   * Create a date (days since 2000-01-01).  A JS Date gives its UTC calendar
   * day; `null` makes the null atom (0Nd).
   * @param {number|Date|null} value - Days or JS Date object
   * @returns {RayDate}
   */
  date(value) {
    const days = value === null ? I32_NULL
      : value instanceof Date ? dateToDays(value) : value | 0;
    return new RayDate(this, this._initDate(days));
  }

  /**
   * Create a time (milliseconds since midnight).  A JS Date gives its UTC
   * time of day; `null` makes the null atom (0Nt).
   * @param {number|Date|null} value - Milliseconds or JS Date object
   * @returns {RayTime}
   */
  time(value) {
    const ms = value === null ? I32_NULL
      : value instanceof Date ? dateToDayMs(value) : value | 0;
    return new RayTime(this, this._initTime(ms));
  }

  /** Signed nanoseconds, with INT64_MIN reserved for NULL. */
  timespan(value) {
    const ns = timespanBits(value);
    const ptr = this._initTimespanParts(Number(ns & 0xffffffffn), Number(BigInt.asIntN(32, ns >> 32n)));
    if (!ptr) throw new Error('Failed to allocate TIMESPAN atom');
    return new RayTimespan(this, ptr);
  }

  /**
   * Create a timestamp (nanoseconds since 2000-01-01T00:00:00Z).  A JS Date
   * is converted as the UTC instant it is; pass a bigint for exact
   * nanoseconds; `null` makes the null atom (0Np).
   * @param {number|bigint|Date|null} value
   * @returns {RayTimestamp}
   */
  timestamp(value) {
    // (lo, hi) words: nanosecond counts are far past 2^32 and past 2^53.
    const ns = timestampBits(value);
    return new RayTimestamp(this, this._constructorPtr(
      this._initTimestampParts(Number(ns & 0xffffffffn), Number(BigInt.asIntN(32, ns >> 32n))), 'timestamp()'));
  }

  /**
   * Create a symbol (interned string)
   * @param {string} value
   * @returns {Sym}
   */
  symbol(value) {
    return new Sym(this, this._initSymbolStr(value, this._wasm.lengthBytesUTF8(value)));
  }

  /**
   * Create a string
   * @param {string} value
   * @returns {RayString}
   */
  string(value) {
    return new RayString(this, this._initStringStr(value, this._wasm.lengthBytesUTF8(value)));
  }

  /**
   * Create a vector of specified type
   * @param {number} type - Type code from Types
   * @param {number|Array} lengthOrData - Length or array of values
   * @returns {Vector}
   */
  vector(type, lengthOrData) {
    if (Array.isArray(lengthOrData)) {
      // Convert before allocating: a rejected input (an out-of-range or
      // invalid Date, a bad TIMESPAN) must not strand a half-filled vector.
      const fromDate = DATE_CONVERTERS[type];
      const arr = type === Types.TIMESPAN ? lengthOrData.map(timespanBits)
        : fromDate && lengthOrData.some(v => v instanceof Date)
          ? lengthOrData.map(v => (v instanceof Date ? fromDate(v) : v))
          : lengthOrData;
      // v2 vectors are growable; init_vector takes a capacity hint, then
      // each push appends.  For typed numeric vectors we still allocate
      // up-front and write through the typed-array view for speed.
      // Interning can grow WASM memory, which detaches any view taken before it
      // and silently discards later writes: intern everything first.
      const ids = type === Types.SYM
        ? arr.map(s => BigInt(this._internSymbol(s, this._wasm.lengthBytesUTF8(s)))) : null;
      const vec = new Vector(this, this._constructorPtr(this._initVector(type, arr.length), 'vector()'), type);
      const view = vec.typedArray;
      let hasTimespanNull = false;
      for (let i = 0; i < arr.length; i++) {
        if (type === Types.TIMESPAN) {
          view[i] = arr[i];
          hasTimespanNull ||= arr[i] === TIMESPAN_NULL;
        } else if (ids) {
          view[i] = ids[i];
        } else if (type === Types.I64 || type === Types.TIMESTAMP) {
          view[i] = BigInt(arr[i]);
        } else {
          view[i] = arr[i];
        }
      }
      if (hasTimespanNull) this._timespanVecMarkNulls(vec.ptr);
      return vec;
    }
    return new Vector(this, this._constructorPtr(this._initVector(type, lengthOrData), 'vector()'), type);
  }

  /**
   * Create a list (mixed-type container)
   * @param {Array} [items] - Optional array of items
   * @returns {List}
   */
  list(items) {
    const len = items ? items.length : 0;
    const list = new List(this, this._constructorPtr(this._initList(len), 'list()'));
    try {
      if (items) {
        for (let i = 0; i < items.length; i++) list.set(i, items[i]);
      }
      return list;
    } catch (err) {
      list.drop();
      throw err;
    }
  }

  /**
   * Create a dict (key-value mapping)
   * @param {Object} obj - JS object to convert
   * @returns {Dict}
   */
  dict(obj) {
    const keys = Object.keys(obj);
    const keyVec = this.vector(Types.SYM, keys);
    let valList;
    try {
      valList = this.list(Object.values(obj));
      // init_dict retains both sides; our wrappers remain ours.
      return new Dict(this, this._initDict(keyVec._ptr, valList._ptr));
    } finally {
      if (valList) valList.drop();
      keyVec.drop();
    }
  }

  /**
   * Create a table from column definitions
   * @param {Object} columns - Object with column names as keys and arrays as values
   * @returns {Table}
   */
  table(columns) {
    const colNames = Object.keys(columns);
    const keyVec = this.vector(Types.SYM, colNames);
    let valList;
    try {
      valList = this.list();
      for (const name of colNames) {
        const col = this._arrayToVector(columns[name]);
        try { valList.push(col); }
        finally { col.drop(); }
      }
      return new Table(this, this._initTable(keyVec._ptr, valList._ptr));
    } finally {
      if (valList) valList.drop();
      keyVec.drop();
    }
  }

  /**
   * Convert JS array to appropriate vector type
   * @param {Array} arr
   * @returns {Vector}
   */
  _arrayToVector(arr) {
    if (arr.length === 0) {
      return this.vector(Types.I64, 0);
    }
    
    const first = arr[0];
    let type;
    
    if (typeof first === 'boolean') {
      type = Types.B8;
    } else if (typeof first === 'number') {
      type = Number.isInteger(first) ? Types.I64 : Types.F64;
    } else if (typeof first === 'bigint') {
      type = Types.I64;
    } else if (typeof first === 'string') {
      return this.vector(Types.SYM, arr);
    } else if (first instanceof Date) {
      // vector() validates every Date before it allocates.
      return this.vector(Types.TIMESTAMP, arr);
    } else {
      // Default to list for mixed types (List.set owns the conversions)
      return this.list(arr);
    }

    const vec = this.vector(type, arr.length);
    const view = vec.typedArray;

    for (let i = 0; i < arr.length; i++) {
      if (type === Types.I64) {
        view[i] = BigInt(arr[i]);
      } else if (type === Types.B8) {
        view[i] = arr[i] ? 1 : 0;
      } else {
        view[i] = arr[i];
      }
    }

    return vec;
  }

  /**
   * Convert JS value to RayObject
   * @param {any} value
   * @returns {RayObject}
   */
  _toRayObject(value) {
    if (value instanceof RayObject) return value;
    // The engine's own null object, not a 0 pointer: the glue reads a 0
    // argument as a failed call, so a JS null could not be stored in a list
    // or dict, and rf.set(name, null) left the name unbound.
    if (value === null || value === undefined) return new RayNull(this, this._nullObj());
    if (typeof value === 'boolean') return this.b8(value);
    if (typeof value === 'number') {
      return Number.isInteger(value) ? this.i64(value) : this.f64(value);
    }
    if (typeof value === 'bigint') return this.i64(value);
    if (typeof value === 'string') return this.symbol(value);
    if (value instanceof Date) return this.timestamp(value);
    if (Array.isArray(value)) return this._arrayToVector(value);
    if (typeof value === 'object') return this.dict(value);
    return new RayNull(this, 0);
  }

  // ==========================================================================
  // Utility Methods
  // ==========================================================================

  /**
   * Set a global variable
   * @param {string} name
   * @param {RayObject|any} value
   */
  set(name, value) {
    const sym = this.symbol(name);
    const temp = !(value instanceof RayObject);
    let val;
    try {
      val = temp ? this._toRayObject(value) : value;
      // ray_env_set retains `val` into the binding, so both of our handles
      // are still ours to drop.  The pointer global_set returns is borrowed
      // from that binding — never wrap or drop it.
      const ptr = this._globalSet(sym._ptr, val._ptr);
      // A full env table (or a reserved name) comes back as an error block.
      // Swallowing it turned a failed bind into a baffling "name undefined"
      // from whatever read the binding next.
      if (ptr && ptr !== val._ptr && this._isObjError(ptr)) {
        // Success returns borrowed val, including an error-valued binding.
        // Snapshot before disposing only a newly allocated failure result.
        let message;
        try {
          message = this._errorText(ptr);
        } finally {
          if (ptr !== val._ptr && ptr !== sym._ptr) this._disposeOwnedError(ptr);
        }
        throw new Error(`set(${name}) failed: ${message}`);
      }
    } finally {
      if (temp && val) val.drop();
      sym.drop();
    }
  }

  /**
   * Delete a global binding, releasing the engine's ref to its value.
   * Deleting an absent name is a no-op.
   * @param {string} name
   */
  unset(name) {
    const sym = this.symbol(name);
    try {
      // global_set forwards a NULL value to ray_env_set, whose documented
      // contract for NULL is "delete the slot and release its value".
      const ptr = this._globalSet(sym._ptr, 0);
      if (ptr && this._isObjError(ptr)) {
        let message;
        try {
          message = this._errorText(ptr);
        } finally {
          if (ptr !== sym._ptr) this._disposeOwnedError(ptr);
        }
        throw new Error(`unset(${name}) failed: ${message}`);
      }
    } finally {
      sym.drop();
    }
  }

  /**
   * Load a CSV from a buffer.  v2 dropped the buffer-based reader, so we
   * write the buffer to Emscripten MEMFS at /tmp/<name>, call the
   * file-based ray_read_csv, and unlink afterwards.  Type inference is
   * delegated to the engine (sample-based) — numeric columns come back
   * as numeric vectors, not strings (an improvement over v1 behavior).
   * @param {Uint8Array|ArrayBuffer} buffer
   * @param {string} [name] - Filename hint for error messages.
   * @returns {Table|RayError}
   */
  readCSV(buffer, name = `mem-${Date.now()}.csv`) {
    const path = `/tmp/${name}`;
    const data = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    this._wasm.FS.writeFile(path, data);
    let ptr;
    try {
      ptr = this._readCSV(path);
    } finally {
      try { this._wasm.FS.unlink(path); } catch (_) {}
    }
    return this._wrapPtr(ptr);
  }

  /**
   * Get a global variable
   * @param {string} name
   * @returns {RayObject}
   */
  get(name) {
    return this.eval(name);
  }

  /**
   * Get type name string
   * @param {number} typeCode
   * @returns {string}
   */
  typeName(typeCode) {
    return this._getTypeName(typeCode);
  }

  /**
   * Create a column reference for the query builder.
   * @param {string} name
   * @returns {Expr}
   */
  col(name) {
    return Expr.col(this, name);
  }
}

// ============================================================================
// Base RayObject Class
// ============================================================================

class RayObject {
  constructor(sdk, ptr) {
    this._sdk = sdk;
    this._ptr = ptr;
    this._owned = true;
  }

  /**
   * Get raw pointer value
   * @returns {number}
   */
  get ptr() {
    return this._ptr;
  }

  /**
   * Get type code
   * @returns {number}
   */
  get type() {
    return this._sdk._getObjType(this._ptr);
  }

  /**
   * Get absolute type code (without sign)
   * @returns {number}
   */
  get absType() {
    const t = this.type;
    return t < 0 ? -t : t;
  }

  /**
   * Check if this is an atom (scalar)
   * @returns {boolean}
   */
  get isAtom() {
    return this._sdk._isObjAtom(this._ptr) !== 0;
  }

  /**
   * Check if this is a vector
   * @returns {boolean}
   */
  get isVector() {
    return this._sdk._isObjVector(this._ptr) !== 0;
  }

  /**
   * Check if this is null
   * @returns {boolean}
   */
  get isNull() {
    return this._sdk._isObjNull(this._ptr) !== 0;
  }

  /**
   * Check if this is an error
   * @returns {boolean}
   */
  get isError() {
    return this._sdk._isObjError(this._ptr) !== 0;
  }

  /**
   * Get length (1 for atoms)
   * @returns {number}
   */
  get length() {
    return this._sdk._getObjLen(this._ptr);
  }

  /**
   * Get reference count
   * @returns {number}
   */
  get refCount() {
    return this._sdk._getObjRc(this._ptr);
  }

  /**
   * Clone this object.  In v2 ray_t* values are reference-counted COW
   * blocks, so "clone" just bumps the refcount and shares the same
   * pointer — actual byte-level duplication happens lazily on write.
   * @returns {RayObject}
   */
  clone() {
    this._sdk._retain(this._ptr);
    return this._sdk._wrapPtr(this._ptr);
  }

  /**
   * Format to string
   * @returns {string}
   */
  toString() {
    return this._sdk.format(this._ptr);
  }

  /**
   * Convert to JavaScript value
   * @returns {any}
   */
  toJS() {
    return this.toString();
  }

  /**
   * Free this object's memory (decrements refcount; arena-flagged blocks
   * like RAY_NULL_OBJ are silently no-op'd inside ray_release).
   */
  drop() {
    if (this._owned && this._ptr !== 0) {
      this._sdk._release(this._ptr);
      this._ptr = 0;
      this._owned = false;
    }
  }

  /**
   * Release ownership (don't drop on GC)
   * @returns {number} The raw pointer
   */
  release() {
    this._owned = false;
    return this._ptr;
  }
}

// ============================================================================
// Scalar Types
// ============================================================================

class B8 extends RayObject {
  static typeCode = -Types.B8;
  
  get value() {
    return this._sdk._readB8(this._ptr) !== 0;
  }
  
  toJS() {
    return this.value;
  }
}

class U8 extends RayObject {
  static typeCode = -Types.U8;
  
  get value() {
    return this._sdk._readU8(this._ptr);
  }
  
  toJS() {
    return this.value;
  }
}

class I16 extends RayObject {
  static typeCode = -Types.I16;
  
  /** Raw value; the null atom shows its sentinel here (see isNull / toJS). */
  get value() {
    return this._sdk._readI16(this._ptr);
  }

  get isNull() { return this.value === I16_NULL; }
  
  toJS() {
    const v = this.value;
    return v === I16_NULL ? null : v;
  }
}

class I32 extends RayObject {
  static typeCode = -Types.I32;
  
  /** Raw value; the null atom shows its sentinel here (see isNull / toJS). */
  get value() {
    return this._sdk._readI32(this._ptr);
  }

  get isNull() { return this.value === I32_NULL; }
  
  toJS() {
    const v = this.value;
    return v === I32_NULL ? null : v;
  }
}

class I64 extends RayObject {
  static typeCode = -Types.I64;
  
  _bits() {
    return (BigInt(this._sdk._readI64Hi(this._ptr)) << 32n) |
      BigInt(this._sdk._readI64Lo(this._ptr) >>> 0);
  }

  /**
   * Exact raw value: a number when it is a safe integer, otherwise a bigint.
   * The null atom (0Nl) shows its INT64_MIN sentinel here; use isNull or
   * toJS() to see it as null.
   */
  get value() {
    const v = this._bits();
    const n = Number(v);
    return Number.isSafeInteger(n) ? n : v;
  }

  get isNull() { return this._bits() === I64_NULL; }
  
  toJS() {
    return this.isNull ? null : this.value;
  }
}

class F32 extends RayObject {
  static typeCode = -Types.F32;

  get value() {
    return this._sdk._readF32(this._ptr);
  }

  toJS() {
    return this.value;
  }
}

class F64 extends RayObject {
  static typeCode = -Types.F64;

  get value() {
    return this._sdk._readF64(this._ptr);
  }

  toJS() {
    return this.value;
  }
}

class RayDate extends RayObject {
  static typeCode = -Types.DATE;

  /** Days since 2000-01-01; the null atom shows its sentinel here. */
  get value() {
    return this._sdk._readDate(this._ptr);
  }

  get isNull() { return this.value === I32_NULL; }

  /** @returns {Date|null} UTC midnight of the day, or null for 0Nd */
  toJS() {
    const days = this.value;
    return days === I32_NULL ? null : new Date(EPOCH_MS + days * DAY_MS);
  }
}

class RayTime extends RayObject {
  static typeCode = -Types.TIME;

  /** Milliseconds since midnight; the null atom shows its sentinel here. */
  get value() {
    return this._sdk._readTime(this._ptr);
  }

  get isNull() { return this.value === I32_NULL; }

  toJS() {
    const ms = this.value;
    if (ms === I32_NULL) return null;
    const hours = Math.floor(ms / 3600000);
    const minutes = Math.floor((ms % 3600000) / 60000);
    const seconds = Math.floor((ms % 60000) / 1000);
    const millis = ms % 1000;
    return { hours, minutes, seconds, milliseconds: millis };
  }
}

class RayTimestamp extends RayObject {
  static typeCode = -Types.TIMESTAMP;

  /**
   * Exact nanoseconds since 2000-01-01T00:00:00Z, always a bigint (real
   * values are far past 2^53).  The null atom shows INT64_MIN here.
   */
  get value() {
    return (BigInt(this._sdk._readI64Hi(this._ptr)) << 32n) |
      BigInt(this._sdk._readI64Lo(this._ptr) >>> 0);
  }

  get isNull() { return this.value === I64_NULL; }

  /** @returns {Date|null} the instant at millisecond precision, or null for 0Np */
  toJS() {
    const ns = this.value;
    if (ns === I64_NULL) return null;
    let ms = ns / 1000000n;
    if (ns % 1000000n < 0n) ms -= 1n;  // floor, so pre-2000 instants round down
    return new Date(EPOCH_MS + Number(ms));
  }
}

class RayTimespan extends RayObject {
  static typeCode = -Types.TIMESPAN;
  get value() {
    return (BigInt(this._sdk._readTimespanHi(this._ptr)) << 32n) |
      BigInt(this._sdk._readTimespanLo(this._ptr) >>> 0);
  }
  get isNull() { return this.value === TIMESPAN_NULL; }
  toJS() { const ns = this.value; return ns === TIMESPAN_NULL ? null : ns; }
}

class Sym extends RayObject {
  static typeCode = -Types.SYM;

  /** Interned symbol ID (int64). */
  get id() {
    return this._sdk._readSymbolId(this._ptr);
  }

  /** Symbol string value (reverse-looked up from the intern table). */
  get value() {
    return this._sdk._symbolToStr(this.id);
  }

  toJS() {
    return this.value;
  }
}

// Backward-compat alias — the old Symbol export shadowed the global.
const SymbolClass = Sym;

class GUID extends RayObject {
  static typeCode = -Types.GUID;
  
  toJS() {
    // Format GUID bytes as string
    return this.toString();
  }
}

// ============================================================================
// Null and Error Types
// ============================================================================

class RayNull extends RayObject {
  static typeCode = Types.NULL;
  
  get isNull() {
    return true;
  }
  
  toJS() {
    return null;
  }
}

class RayError extends RayObject {
  static typeCode = Types.ERR;

  get isError() {
    return true;
  }

  /** Inline 7-byte error code (e.g. "type", "domain", "user", "oom"). */
  get code() {
    return this._sdk._getErrorCode(this._ptr);
  }

  /**
   * Per-VM error message text.  Snapshotted into a stable buffer on the
   * C side, so this getter is safe to read at any time after the error
   * was raised — but the snapshot is overwritten by the next ray_error()
   * call, so capture it eagerly if you need to compare across evals.
   */
  get message() {
    return this._sdk._getErrorMessage(this._ptr);
  }

  toString() {
    const c = this.code;
    const m = this.message;
    return m ? `${c}: ${m}` : c;
  }

  toJS() {
    throw new Error(this.toString());
  }
}

// ============================================================================
// Vector with Zero-Copy TypedArray View
// ============================================================================

class Vector extends RayObject {
  constructor(sdk, ptr, elementType) {
    super(sdk, ptr);
    this._elementType = elementType !== undefined ? elementType : sdk._getObjType(ptr);
    this._typedArray = null;
  }

  get elementType() {
    return this._elementType;
  }

  /**
   * Get zero-copy TypedArray view over the vector data.
   * WARNING: This view is only valid while the Vector exists.
   * @returns {TypedArray}
   */
  get typedArray() {
    if (this._typedArray === null) {
      const ArrayType = TYPED_ARRAY_MAP[this._elementType];
      if (!ArrayType) {
        throw new Error(`No TypedArray for type ${this._elementType}`);
      }
      
      const dataPtr = this._sdk._getDataPtr(this._ptr);
      const byteSize = this._sdk._getDataByteSize(this._ptr);
      const elementSize = ELEMENT_SIZES[this._elementType];
      const length = byteSize / elementSize;
      
      // Create view over WASM memory
      this._typedArray = new ArrayType(
        this._sdk._wasm.HEAPU8.buffer,
        dataPtr,
        length
      );
    }
    return this._typedArray;
  }

  /**
   * Get element at index
   * @param {number} idx
   * @param {boolean} [raw=false] - If true, return raw value without conversion
   * @returns {any}
   */
  at(idx, raw = false) {
    if (idx < 0) idx = this.length + idx;
    if (idx < 0 || idx >= this.length) {
      throw new RangeError(`Index ${idx} out of bounds [0, ${this.length})`);
    }
    const val = this.typedArray[idx];
    if (!raw && this._elementType === Types.TIMESPAN) return val === TIMESPAN_NULL ? null : val;
    
    // Convert symbol IDs to strings
    if (!raw && this._elementType === Types.SYM) {
      return this._sdk._symbolVecGet(this._ptr, idx);
    }
    
    if (!raw && (this._elementType === Types.I64 || this._elementType === Types.TIMESTAMP) && val === I64_NULL) return null;
    if (!raw && val === INT_NULLS[this._elementType]) return null;

    // Convert BigInt to Number if safe
    if (!raw && typeof val === 'bigint') {
      const n = Number(val);
      if (Number.isSafeInteger(n)) return n;
    }
    
    return val;
  }

  /**
   * Set element at index
   * @param {number} idx
   * @param {any} value
   */
  set(idx, value) {
    if (idx < 0) idx = this.length + idx;
    if (idx < 0 || idx >= this.length) {
      throw new RangeError(`Index ${idx} out of bounds [0, ${this.length})`);
    }
    if (this._elementType === Types.TIMESPAN) {
      if (!Number.isInteger(idx)) throw new RangeError('Vector index must be an integer');
      const ns = timespanBits(value);
      const next = this._sdk._timespanVecSetParts(this._ptr, idx,
        Number(ns & 0xffffffffn), Number(BigInt.asIntN(32, ns >> 32n)));
      if (!next) throw new Error('TIMESPAN vector update allocation failed');
      this._ptr = next;
      this._typedArray = null;
      return;
    }
    this.typedArray[idx] = value;
  }

  /**
   * Convert to JS array (copies data)
   * @returns {Array}
   */
  toJS() {
    const arr = Array.from(this.typedArray);
    if (this._elementType === Types.TIMESPAN) return arr.map(v => v === TIMESPAN_NULL ? null : v);
    
    // Convert BigInt to Number for I64 types if safe
    if (this._elementType === Types.I64 ||
        this._elementType === Types.TIMESTAMP ||
        this._elementType === Types.SYM) {
      return arr.map((v, idx) => {
        if (this._elementType === Types.SYM) {
          return this._sdk._symbolVecGet(this._ptr, idx);
        }
        if (v === I64_NULL && this._elementType !== Types.SYM) return null;
        const n = Number(v);
        return Number.isSafeInteger(n) ? n : v;
      });
    }
    
    const intNull = INT_NULLS[this._elementType];
    if (intNull !== undefined) return arr.map(v => v === intNull ? null : v);

    return arr;
  }

  /**
   * Iterator support
   */
  *[globalThis.Symbol.iterator]() {
    const view = this.typedArray;
    for (let i = 0; i < view.length; i++) {
      yield view[i];
    }
  }
}

// ============================================================================
// String atom (RAY_STR)
//
// v2 strings are atoms with SSO inline storage for ≤7 bytes and an
// extension-block ray_t* for longer strings.  str_atom_ptr / str_atom_len
// hide the layout difference; from JS we just see a const char* + length.
// ============================================================================

class RayString extends RayObject {
  static typeCode = -Types.STR;

  get value() {
    return this._sdk._strAtomPtr(this._ptr);
  }

  toJS() {
    return this.value;
  }

  toString() {
    return this.value;
  }
}

// ============================================================================
// String vector (RAY_STR vector)
//
// Per-cell ray_str_t structs aren't typed-array-viewable — read each cell
// via _strVecGet, which copies the bytes into a thread-local C buffer that
// Emscripten then turns into a JS string.
// ============================================================================

class StrVector extends RayObject {
  at(idx) {
    if (idx < 0) idx = this.length + idx;
    if (idx < 0 || idx >= this.length) {
      throw new RangeError(`Index ${idx} out of bounds [0, ${this.length})`);
    }
    return this._sdk._strVecGet(this._ptr, idx);
  }

  toJS() {
    const out = new Array(this.length);
    for (let i = 0; i < this.length; i++) out[i] = this.at(i);
    return out;
  }

  *[globalThis.Symbol.iterator]() {
    for (let i = 0; i < this.length; i++) yield this.at(i);
  }
}

// ============================================================================
// List (Mixed-Type Container)
// ============================================================================

class List extends RayObject {
  /**
   * Get element at index
   * @param {number} idx
   * @returns {RayObject}
   */
  at(idx) {
    if (idx < 0) idx = this.length + idx;
    if (idx < 0 || idx >= this.length) {
      throw new RangeError(`Index ${idx} out of bounds [0, ${this.length})`);
    }
    return this._sdk._wrapPtr(this._sdk._vecAtIdx(this._ptr, idx));
  }

  /**
   * Set element at index.  Note: v2 list ops are COW — a fresh ptr is
   * returned and we rebind so the JS handle keeps pointing at the live
   * version.  The returned ray_t* may share storage with the previous one.
   * @param {number} idx
   * @param {RayObject|any} value
   */
  set(idx, value) {
    if (idx < 0) idx = this.length + idx;
    const temp = !(value instanceof RayObject);
    const obj = temp ? this._sdk._toRayObject(value) : value;
    try {
      this._rebind(this._sdk._vecSetIdx(this._ptr, idx, obj._ptr), 'set', obj._ptr);
    } finally {
      // The list took its own ref; wrappers we minted here are ours to drop.
      // Caller-supplied RayObjects stay owned by the caller.
      if (temp) obj.drop();
    }
  }

  /**
   * Push element to end.  COW semantics: rebind self to the (possibly
   * new) parent pointer returned by ray_list_append.
   */
  push(value) {
    const temp = !(value instanceof RayObject);
    const obj = temp ? this._sdk._toRayObject(value) : value;
    try {
      this._rebind(this._sdk._vecPush(this._ptr, obj._ptr), 'push', obj._ptr);
    } finally {
      if (temp) obj.drop();
    }
  }

  /**
   * Adopt the pointer returned by a COW list op.  Rebinding unconditionally
   * would let a failed op replace a live list with null or an error object,
   * turning a binding fault into silent data loss — surface it instead.
   * @param {number} ptr
   * @param {string} op
   * @param {number} inputPtr borrowed item pointer (may itself be an error)
   */
  _rebind(ptr, op, inputPtr) {
    if (!ptr || this._sdk._isObjNull(ptr)) {
      throw new Error(`List.${op}() failed: the engine returned null`);
    }
    if (this._sdk._isObjError(ptr)) {
      // Native passthrough errors may alias an input. Only a fresh result is
      // ours to dispose; the caller's item and original list remain theirs.
      let message;
      try {
        message = this._sdk._errorText(ptr);
      } finally {
        if (ptr !== inputPtr && ptr !== this._ptr) this._sdk._disposeOwnedError(ptr);
      }
      throw new Error(`List.${op}() failed: ${message}`);
    }
    this._ptr = ptr;
  }

  /**
   * Convert to JS array
   * @returns {Array}
   */
  toJS() {
    const result = [];
    for (let i = 0; i < this.length; i++) {
      // at() hands back an owned ref (vec_at_idx retains list slots and boxes
      // everything else fresh); reading through it doesn't consume it.
      const el = this.at(i);
      try {
        result.push(el.toJS());
      } finally {
        el.drop();
      }
    }
    return result;
  }

  // Yielded elements are owned handles and become the consumer's to drop.
  *[globalThis.Symbol.iterator]() {
    for (let i = 0; i < this.length; i++) {
      yield this.at(i);
    }
  }
}

// ============================================================================
// Dict (Key-Value Mapping)
// ============================================================================

class Dict extends RayObject {
  /**
   * Get keys as symbol vector
   * @returns {Vector}
   */
  keys() {
    return this._sdk._wrapPtr(this._sdk._dictKeys(this._ptr));
  }

  /**
   * Get values as list
   * @returns {List}
   */
  values() {
    return this._sdk._wrapPtr(this._sdk._dictVals(this._ptr));
  }

  /**
   * Box a lookup key as the atom the engine compares against the keys
   * vector.  A plain JS value is boxed to suit this dict's keys:
   *   - a RayObject is used as given (and stays the caller's to drop);
   *   - a string becomes a symbol, or a string atom for STR keys;
   *   - an integer number or a bigint becomes an I64 for I64 keys;
   *   - a number becomes an F64 for F64 keys.
   * A key boxed this way is only compared, never converted.  A RayObject of
   * another type than the keys is compared as the engine compares atoms
   * (core v3.6.0+): a numeric atom finds a numeric key of equal value
   * (rf.f64(2) finds I64 key 2), a TIMESPAN follows duration equality, and
   * any other pair of types (a symbol on I64 keys, a string on a dict whose
   * keys are neither symbols nor strings) is simply not found.  What throws
   * is a plain value
   * that cannot be boxed for this dict:
   *   - TypeError for a non-integer number on I64 keys, a bigint on F64
   *     keys, or a number/bigint on keys that are neither I64 nor F64;
   *   - TypeError for any other JS value (null, undefined, boolean, object);
   *   - RangeError for an integer outside the signed 64-bit range on I64 keys.
   * @returns {{ atom: RayObject, temp: boolean }} temp: we minted it, drop it
   */
  _keyAtom(key) {
    if (key instanceof RayObject) return { atom: key, temp: false };
    const sdk = this._sdk;
    const kind = typeof key;
    if (kind === 'string') {
      const str = sdk._dictKeyType(this._ptr) === Types.STR;
      return { atom: str ? sdk.string(key) : sdk.symbol(key), temp: true };
    }
    if (kind === 'number' || kind === 'bigint') {
      const keyType = sdk._dictKeyType(this._ptr);
      if (keyType === Types.I64) {
        if (kind === 'number' && !Number.isInteger(key)) {
          throw new TypeError(`Dict key ${key} is not an integer; this dict has I64 keys`);
        }
        return { atom: sdk.i64(key), temp: true };
      }
      if (keyType === Types.F64 && kind === 'number') return { atom: sdk.f64(key), temp: true };
      throw new TypeError(
        `Cannot use a ${kind} as a key of this dict (key type code ${keyType}); pass a RayObject key`);
    }
    throw new TypeError(`Unsupported Dict key: ${key === null ? 'null' : kind}; pass a string, number, bigint or RayObject`);
  }

  /**
   * Get value by key.  A missing key gives a RayNull, the same as a key that
   * stores an untyped null; use has() to tell them apart.
   * @param {string|number|bigint|RayObject} key - see has() for how a plain
   *   JS key is matched
   * @returns {RayObject}
   * @throws {TypeError} for a number or bigint this dict's key type cannot
   *   take (a non-integer on I64 keys, a bigint on F64 keys, either on keys
   *   that are neither I64 nor F64), and for a key that is not a string,
   *   number, bigint or RayObject
   * @throws {RangeError} for an integer outside the signed 64-bit range on
   *   I64 keys
   */
  get(key) {
    const { atom, temp } = this._keyAtom(key);
    try {
      // ray_dict_get hands back an owned ref, so the wrapper we return owns
      // it; the key we minted to look it up is a separate handle.
      const ptr = this._sdk._dictGet(this._ptr, atom._ptr);
      return this._sdk._wrapPtr(ptr);
    } finally {
      if (temp) atom.drop();
    }
  }

  /**
   * Check whether a key is in the dict, whatever value is stored under it: a
   * key holding a null (typed, like 0Nl, or untyped) is still present.
   *
   * A string matches a symbol key (or a string key, for STR-keyed dicts).  An
   * integer number or a bigint matches an I64 key and a number matches an F64
   * key.  For any other key type pass a RayObject of that type, e.g.
   * `rf.i32(1)` or `rf.date(d)`.  A key of a different type than the dict's
   * keys is not an error.  Since core v3.6.0 a numeric RayObject matches a
   * numeric key of equal value (`rf.f64(2)` on I64 keys 1 2 3 is true), as
   * the engine's `=` compares atoms. B8 true and TIMESPAN 2n also match I64 1 and 2. A mismatch (a string on I64
   * keys, a symbol on numeric keys) is not in the dict, so the answer is false.
   * @param {string|number|bigint|RayObject} key
   * @returns {boolean}
   * @throws {TypeError} for a number or bigint this dict's key type cannot
   *   take (a non-integer on I64 keys, a bigint on F64 keys, either on keys
   *   that are neither I64 nor F64), and for a key that is not a string,
   *   number, bigint or RayObject
   * @throws {RangeError} for an integer outside the signed 64-bit range on
   *   I64 keys
   */
  has(key) {
    const { atom, temp } = this._keyAtom(key);
    try {
      return this._sdk._dictHas(this._ptr, atom._ptr) !== 0;
    } finally {
      if (temp) atom.drop();
    }
  }

  /**
   * Convert to JS object
   * @returns {Object}
   */
  toJS() {
    const result = {};
    const keys = this.keys();
    const vals = this.values();
    // Adapted from kurumpa's PR #5: SYM Vector.at() already returns text.
    // Accessor wrappers retain containers; List.at() retains each value.
    try {
      for (let i = 0; i < keys.length; i++) {
        const value = vals.at(i);
        try {
          Object.defineProperty(result, keys.at(i), {
            value: value.toJS(), writable: true, enumerable: true, configurable: true,
          });
        } finally {
          value.drop();
        }
      }
    } finally {
      vals.drop();
      keys.drop();
    }
    return result;
  }

  // Yielded value handles belong to the consumer, even on an early break.
  *[globalThis.Symbol.iterator]() {
    const keys = this.keys();
    const vals = this.values();
    try {
      for (let i = 0; i < keys.length; i++) {
        yield [keys.at(i), vals.at(i)];
      }
    } finally {
      vals.drop();
      keys.drop();
    }
  }
}

// ============================================================================
// Table
// ============================================================================

class Table extends RayObject {
  /**
   * Get column names
   * @returns {Vector}
   */
  columns() {
    return this._sdk._wrapPtr(this._sdk._tableKeys(this._ptr));
  }

  /**
   * Get column names as string array
   * @returns {string[]}
   */
  columnNames() {
    const cols = this.columns();  // table_keys builds a fresh sym vector
    try {
      const names = [];
      for (let i = 0; i < cols.length; i++) {
        // at() already converts symbol IDs to strings
        names.push(cols.at(i));
      }
      return names;
    } finally {
      cols.drop();
    }
  }

  /**
   * Get all values as list of vectors
   * @returns {List}
   */
  values() {
    return this._sdk._wrapPtr(this._sdk._tableVals(this._ptr));
  }

  /**
   * Get column by name
   * @param {string} name
   * @returns {Vector}
   */
  col(name) {
    return this._sdk._wrapPtr(this._sdk._tableCol(this._ptr, name, this._sdk._wasm.lengthBytesUTF8(name)));
  }

  /**
   * Get row by index
   * @param {number} idx
   * @returns {Dict}
   */
  row(idx) {
    return this._sdk._wrapPtr(this._sdk._tableRow(this._ptr, idx));
  }

  /**
   * Get row count
   * @returns {number}
   */
  get rowCount() {
    return this._sdk._tableCount(this._ptr);
  }

  /**
   * Create a select query builder
   * @param {...string} cols - Column names to select
   * @returns {SelectQuery}
   */
  select(...cols) {
    return new SelectQuery(this._sdk, this).select(...cols);
  }

  /**
   * Create a where clause
   * @param {Expression} condition
   * @returns {SelectQuery}
   */
  where(condition) {
    return new SelectQuery(this._sdk, this).where(condition);
  }

  /**
   * Insert data into table
   * @param {Object|Array} data
   * @returns {Table}
   */
  insert(data) {
    let insertData;
    if (Array.isArray(data)) {
      insertData = this._sdk.list(data);
    } else {
      insertData = this._sdk.dict(data);
    }
    try {
      const newPtr = this._sdk._tableInsert(this._ptr, insertData._ptr);
      return this._sdk._wrapPtr(newPtr);
    } finally {
      insertData.drop();
    }
  }

  /**
   * Convert to JS object with column arrays
   * @returns {Object}
   */
  toJS() {
    const result = {};
    const names = this.columnNames();
    const vals = this.values();  // table_vals builds a fresh owned list

    try {
      for (let i = 0; i < names.length; i++) {
        const col = vals.at(i);
        try {
          setOwn(result, names[i], col.toJS());
        } finally {
          col.drop();
        }
      }
    } finally {
      vals.drop();
    }

    return result;
  }

  /**
   * Convert to array of row objects
   * @returns {Object[]}
   */
  toRows() {
    const names = this.columnNames();
    const count = this.rowCount;
    const rows = [];

    // Each col() retains the column, so the old per-cell lookup leaked one
    // ref per cell — and re-resolved the name rows × columns times.  Resolve
    // each column once, read every row through it, then drop.
    const cols = names.map(name => this.col(name));
    try {
      for (let i = 0; i < count; i++) {
        const row = {};
        for (let c = 0; c < names.length; c++) {
          let cell = cols[c].at(i);
          if (typeof cell === 'bigint' && cols[c].elementType !== Types.TIMESPAN) {
            const n = Number(cell);
            if (Number.isSafeInteger(n)) cell = n;
          }
          setOwn(row, names[c], cell);
        }
        rows.push(row);
      }
    } finally {
      for (const col of cols) col.drop();
    }

    return rows;
  }
}

// ============================================================================
// Lambda (Function)
// ============================================================================

class Lambda extends RayObject {
  /**
   * Call the lambda with arguments
   * @param {...any} args
   * @returns {RayObject}
   */
  call(...args) {
    // Build call expression
    const argList = args.map(a => {
      if (a instanceof RayObject) return a.toString();
      if (typeof a === 'string') return `\`${a}`;
      return String(a);
    }).join(' ');
    
    const expr = `(${this.toString()} ${argList})`;
    return this._sdk.eval(expr);
  }
}

// ============================================================================
// Query Builder
// ============================================================================

const RAYFALL_NAME = /^[A-Za-z0-9_.-]+$/;

function assertRayfallName(name, role = 'column') {
  if (typeof name !== 'string' || name.length === 0 || !RAYFALL_NAME.test(name)) {
    throw new TypeError(
      `${role} name must contain only letters, numbers, underscores, dots, or hyphens`,
    );
  }
  return name;
}

/**
 * Expression builder for query conditions
 */
class Expr {
  constructor(sdk, parts) {
    this._sdk = sdk;
    this._parts = parts;
  }

  /**
   * Create a column reference
   * @param {string} name
   * @returns {Expr}
   */
  static col(sdk, name) {
    // Rayforce v2 uses a leading apostrophe for a quoted symbol. Inside a
    // query, quoted symbols resolve to columns just like bare names.
    return new Expr(sdk, [`'${assertRayfallName(name)}`]);
  }

  // Comparison operators
  eq(value) { return this._binOp('==', value); }
  ne(value) { return this._binOp('!=', value); }
  lt(value) { return this._binOp('<', value); }
  le(value) { return this._binOp('<=', value); }
  gt(value) { return this._binOp('>', value); }
  ge(value) { return this._binOp('>=', value); }
  
  // Logical operators
  and(other) { return this._logicOp('and', other); }
  or(other) { return this._logicOp('or', other); }
  not() { return new Expr(this._sdk, ['(not', ...this._parts, ')']); }
  
  // Aggregations
  sum() { return new Expr(this._sdk, ['(sum', ...this._parts, ')']); }
  avg() { return new Expr(this._sdk, ['(avg', ...this._parts, ')']); }
  min() { return new Expr(this._sdk, ['(min', ...this._parts, ')']); }
  max() { return new Expr(this._sdk, ['(max', ...this._parts, ')']); }
  count() { return new Expr(this._sdk, ['(count', ...this._parts, ')']); }
  first() { return new Expr(this._sdk, ['(first', ...this._parts, ')']); }
  last() { return new Expr(this._sdk, ['(last', ...this._parts, ')']); }
  distinct() { return new Expr(this._sdk, ['(distinct', ...this._parts, ')']); }
  
  _binOp(op, value) {
    const valStr = this._valueToStr(value);
    return new Expr(this._sdk, [`(${op}`, ...this._parts, valStr, ')']);
  }
  
  _logicOp(op, other) {
    if (!(other instanceof Expr)) {
      throw new TypeError(`${op}() expects an Expr`);
    }
    return new Expr(this._sdk, [`(${op}`, ...this._parts, ...other._parts, ')']);
  }
  
  _valueToStr(value) {
    if (value instanceof Expr) return value.toString();
    if (typeof value === 'string') return `"${value}"`;
    if (value instanceof Date) {
      // Format as Rayforce timestamp
      return value.toISOString();
    }
    return String(value);
  }
  
  toString() {
    return this._parts.join(' ');
  }
}

/**
 * SELECT query builder
 */
class SelectQuery {
  constructor(sdk, table) {
    this._sdk = sdk;
    this._table = table;
    this._selectCols = null;
    this._whereCond = null;
    this._byCols = null;
    this._computedCols = {};
  }

  /**
   * Specify columns to select
   * @param {...string|Expr} cols
   * @returns {SelectQuery}
   */
  select(...cols) {
    for (const col of cols) {
      if (typeof col === 'string') assertRayfallName(col);
      else if (!(col instanceof Expr)) throw new TypeError('select() expects column names or Expr values');
    }
    const q = this._clone();
    q._selectCols = cols;
    return q;
  }

  /**
   * Add computed column
   * @param {string} name
   * @param {Expr} expr
   * @returns {SelectQuery}
   */
  withColumn(name, expr) {
    assertRayfallName(name, 'output column');
    if (!(expr instanceof Expr)) throw new TypeError('withColumn() expects an Expr');
    const q = this._clone();
    q._computedCols[name] = expr;
    return q;
  }

  /**
   * Add WHERE condition
   * @param {Expr} condition
   * @returns {SelectQuery}
   */
  where(condition) {
    if (!(condition instanceof Expr)) throw new TypeError('where() expects an Expr');
    const q = this._clone();
    q._whereCond = q._whereCond ? q._whereCond.and(condition) : condition;
    return q;
  }

  /**
   * Add GROUP BY columns
   * @param {...string} cols
   * @returns {SelectQuery}
   */
  groupBy(...cols) {
    for (const col of cols) assertRayfallName(col, 'group-by column');
    const q = this._clone();
    q._byCols = cols;
    return q;
  }

  /**
   * Column reference helper
   * @param {string} name
   * @returns {Expr}
   */
  col(name) {
    return Expr.col(this._sdk, name);
  }

  /**
   * Execute the query.
   *
   * v2's ray_select_fn evaluates the dict body as an AST node — its `from:`
   * slot expects an unevaluated symbol/expression, not a raw ray_t* stuffed
   * in as an i64 atom.  We bind the live table to a temporary global, render
   * the query as a Rayfall string, eval, then unbind.
   *
   * The unbind is not optional: the global env is a fixed 1024-slot table, so
   * abandoning one binding per query used to pin every queried table in memory
   * and then fail outright — around the 700th call ray_env_set returned OOM
   * and the next eval reported the freshly-made name as undefined.
   * @returns {Table|RayError}
   */
  execute() {
    const sdk = this._sdk;
    const tableSym = `__rfq_${++sdk._cmdCounter}`;
    sdk.set(tableSym, this._table);
    try {
      return this._run(tableSym);
    } finally {
      sdk.unset(tableSym);
    }
  }

  /** @param {string} tableSym */
  _run(tableSym) {
    const sdk = this._sdk;
    const parts = [`from: ${tableSym}`];

    if (this._selectCols && this._selectCols.length) {
      for (const c of this._selectCols) {
        if (typeof c === 'string')   parts.push(`${c}: ${c}`);
        else if (c instanceof Expr)  parts.push(`${c.toString()}`);
      }
    }
    for (const [name, expr] of Object.entries(this._computedCols)) {
      parts.push(`${name}: ${expr.toString()}`);
    }
    if (this._whereCond) parts.push(`where: ${this._whereCond.toString()}`);
    if (this._byCols && this._byCols.length) {
      const by = this._byCols.map(c => `${c}: ${c}`).join(' ');
      parts.push(`by: {${by}}`);
    }

    const expr = `(select {${parts.join(' ')}})`;
    return sdk.eval(expr, 'select-query');
  }

  _clone() {
    const q = new SelectQuery(this._sdk, this._table);
    q._selectCols = this._selectCols;
    q._whereCond = this._whereCond;
    q._byCols = this._byCols;
    q._computedCols = { ...this._computedCols };
    return q;
  }
}

// ============================================================================
// Exports
// ============================================================================

export {
  RayforceSDK,
  RayObject,
  RayNull,
  RayError,
  B8, U8, I16, I32, I64, F32, F64,
  RayDate, RayTime, RayTimestamp, RayTimespan,
  Sym, GUID,
  Vector, RayString, StrVector, List, Dict, Table, Lambda,
  Expr, SelectQuery,
};

// Backward-compat alias — v0.x consumers imported `Symbol` from this module.
export { Sym as Symbol };

// Default export for UMD/CDN usage
export default {
  createRayforceSDK,
  Types,
  Expr,
};

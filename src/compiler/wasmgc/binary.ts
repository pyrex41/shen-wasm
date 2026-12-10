/**
 * Low-level WebAssembly GC (Wasm 3.0) Binary Encoder & Opcode Constants
 *
 * Zero-dependency binary serializer targeting V8 / SpiderMonkey / Wasmtime WasmGC + Tail Calls.
 */

export const VAL = {
  I32: 0x7f,
  I64: 0x7e,
  F32: 0x7d,
  F64: 0x7c,
  FUNCREF: 0x70,
  EXTERNREF: 0x6f,
  ANYREF: 0x6e,
  EQREF: 0x6d,
  I31REF: 0x6c,
  STRUCTREF: 0x6b,
  ARRAYREF: 0x6a,
  REF_NULL: 0x63,
  REF: 0x64,
} as const;

export const HEAP = {
  FUNC: 0x70,
  EXTERN: 0x6f,
  ANY: 0x6e,
  EQ: 0x6d,
  I31: 0x6c,
  STRUCT: 0x6b,
  ARRAY: 0x6a,
} as const;

export const OP = {
  UNREACHABLE: 0x00,
  NOP: 0x01,
  BLOCK: 0x02,
  LOOP: 0x03,
  IF: 0x04,
  ELSE: 0x05,
  THROW: 0x08,
  END: 0x0b,
  BR: 0x0c,
  BR_IF: 0x0d,
  RETURN: 0x0f,
  CALL: 0x10,
  RETURN_CALL: 0x12,
  CALL_REF: 0x14,
  RETURN_CALL_REF: 0x15,
  DROP: 0x1a,
  TRY_TABLE: 0x1f,
  LOCAL_GET: 0x20,
  LOCAL_SET: 0x21,
  LOCAL_TEE: 0x22,
  GLOBAL_GET: 0x23,
  GLOBAL_SET: 0x24,
  I32_CONST: 0x41,
  F64_CONST: 0x44,
  I32_EQZ: 0x45,
  I32_EQ: 0x46,
  I32_NE: 0x47,
  I32_LT_S: 0x48,
  I32_LT_U: 0x49,
  I32_GT_S: 0x4a,
  I32_LE_S: 0x4c,
  I32_GE_S: 0x4e,
  F64_EQ: 0x61,
  F64_NE: 0x62,
  F64_LT: 0x63,
  F64_GT: 0x64,
  F64_LE: 0x65,
  F64_GE: 0x66,
  I32_ADD: 0x6a,
  I32_SUB: 0x6b,
  I32_MUL: 0x6c,
  I32_REM_U: 0x70,
  I32_AND: 0x71,
  I32_OR: 0x72,
  I32_SHL: 0x74,
  I32_SHR_S: 0x75,
  F64_TRUNC: 0x9d,
  F64_ADD: 0xa0,
  F64_SUB: 0xa1,
  F64_MUL: 0xa2,
  F64_DIV: 0xa3,
  I32_TRUNC_F64_S: 0xaa,
  F64_CONVERT_I32_S: 0xb7,
  REF_NULL: 0xd0,
  REF_IS_NULL: 0xd1,
  REF_FUNC: 0xd2,
  REF_EQ: 0xd3,
  BR_ON_NON_NULL: 0xd6,
  SELECT: 0x1b,
  SELECT_T: 0x1c,
  GC_PREFIX: 0xfb,
} as const;

export const GC = {
  STRUCT_NEW: 0x00,
  STRUCT_NEW_DEFAULT: 0x01,
  STRUCT_GET: 0x02,
  STRUCT_SET: 0x05,
  ARRAY_NEW: 0x06,
  ARRAY_NEW_DEFAULT: 0x07,
  ARRAY_NEW_FIXED: 0x08,
  ARRAY_GET: 0x0b,
  ARRAY_SET: 0x0e,
  ARRAY_LEN: 0x0f,
  REF_TEST: 0x14,
  REF_TEST_NULL: 0x15,
  REF_CAST: 0x16,
  REF_CAST_NULL: 0x17,
  ANY_CONVERT_EXTERN: 0x1a,
  EXTERN_CONVERT_ANY: 0x1b,
  REF_I31: 0x1c,
  I31_GET_S: 0x1d,
  I31_GET_U: 0x1e,
} as const;

export function uleb128(value: number): number[] {
  let v = value >>> 0;
  const out: number[] = [];
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    out.push(byte);
  } while (v !== 0);
  return out;
}

export function sleb128(value: number): number[] {
  let v = Math.trunc(value);
  const out: number[] = [];
  let more = true;
  while (more) {
    let byte = v & 0x7f;
    v >>= 7;
    if ((v === 0 && (byte & 0x40) === 0) || (v === -1 && (byte & 0x40) !== 0)) {
      more = false;
    } else {
      byte |= 0x80;
    }
    out.push(byte);
  }
  return out;
}

export function encodeF64(value: number): number[] {
  const buf = new ArrayBuffer(8);
  new DataView(buf).setFloat64(0, value, true);
  return Array.from(new Uint8Array(buf));
}

const utf8Encoder = new TextEncoder();

export function encodeName(str: string): number[] {
  const bytes = Array.from(utf8Encoder.encode(str));
  return [...uleb128(bytes.length), ...bytes];
}

export function encodeSection(id: number, payload: number[]): number[] {
  if (payload.length === 0) return [];
  return [id, ...uleb128(payload.length), ...payload];
}

export function encodeVec(items: number[][]): number[] {
  const out: number[] = [...uleb128(items.length)];
  for (const item of items) {
    out.push(...item);
  }
  return out;
}

export function refNullType(typeIdx: number): number[] {
  return [VAL.REF_NULL, ...sleb128(typeIdx)];
}

export function refType(typeIdx: number): number[] {
  return [VAL.REF, ...sleb128(typeIdx)];
}

export function formatHexDump(bytes: Uint8Array, maxBytes = 512): string {
  const limit = Math.min(bytes.length, maxBytes);
  const lines: string[] = [];
  for (let offset = 0; offset < limit; offset += 16) {
    const slice = bytes.slice(offset, Math.min(offset + 16, limit));
    const hex = Array.from(slice)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join(' ')
      .padEnd(47, ' ');
    const ascii = Array.from(slice)
      .map((b) => (b >= 32 && b <= 126 ? String.fromCharCode(b) : '.'))
      .join('');
    lines.push(`${offset.toString(16).padStart(6, '0')}  ${hex}  |${ascii}|`);
  }
  if (bytes.length > maxBytes) {
    lines.push(`... (${bytes.length - maxBytes} more bytes; total ${bytes.length} bytes)`);
  }
  return lines.join('\n');
}

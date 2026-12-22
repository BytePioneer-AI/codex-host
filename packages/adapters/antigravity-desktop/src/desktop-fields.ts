// Only top-level protobuf fields count. Nested messages can contain the same tags.
export function metadataFields(data: Uint8Array, fields: number[]): Map<number, number> | undefined;
export function metadataFields(
  data: Uint8Array,
  fields: number[],
  bytes: true,
): Map<number, Uint8Array> | undefined;
export function metadataFields(data: Uint8Array, fields: number[], bytes = false) {
  let offset = 0;
  function integer() {
    let value = 0;
    for (let shift = 0; shift < 53; shift += 7) {
      const byte = data[offset++];
      if (byte === undefined) break;
      value += (byte & 127) * 2 ** shift;
      if (byte < 128 && Number.isSafeInteger(value)) return value;
    }
    throw new Error("Invalid Desktop metadata");
  }
  const values = new Map<number, number | Uint8Array>();
  while (offset < data.length) {
    const tag = integer();
    if (tag < 8 || tag > 0xffffffff) return;
    const field = tag >>> 3;
    const wire = tag & 7;
    if (fields.includes(field)) {
      if (wire !== (bytes ? 2 : 0) || values.has(field)) return;
      const value = integer();
      if (bytes) {
        values.set(field, data.subarray(offset, offset + value));
        offset += value;
      } else values.set(field, value);
    } else if (wire === 0) integer();
    else if (wire === 1) offset += 8;
    else if (wire === 2) {
      const length = integer();
      offset += length;
    } else if (wire === 5) offset += 4;
    else return;
    if (offset > data.length) return;
  }
  return values;
}

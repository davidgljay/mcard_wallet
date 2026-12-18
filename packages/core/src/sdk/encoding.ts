/**
 * UTF-8 and JSON <-> bytes for the local records. Written here because `core` is compiled without the DOM library
 * (no `TextEncoder` type); the logic is the standard UTF-8 algorithm. Records hold public data only.
 */

export function utf8Encode(text: string): Uint8Array {
  const out: number[] = [];
  for (const ch of text) {
    const cp = ch.codePointAt(0) as number;
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
  }
  return Uint8Array.from(out);
}

/** Strict decoder: throws on malformed input rather than guessing. */
export function utf8Decode(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; ) {
    const b0 = bytes[i] as number;
    let cp: number;
    let n: number;
    if (b0 < 0x80) [cp, n] = [b0, 1];
    else if (b0 >= 0xc2 && b0 < 0xe0) [cp, n] = [b0 & 0x1f, 2];
    else if (b0 >= 0xe0 && b0 < 0xf0) [cp, n] = [b0 & 0x0f, 3];
    else if (b0 >= 0xf0 && b0 < 0xf5) [cp, n] = [b0 & 0x07, 4];
    else throw new RangeError("utf8Decode: invalid lead byte");
    if (i + n > bytes.length) throw new RangeError("utf8Decode: truncated sequence");
    for (let k = 1; k < n; k++) {
      const b = bytes[i + k] as number;
      if ((b & 0xc0) !== 0x80) throw new RangeError("utf8Decode: invalid continuation byte");
      cp = (cp << 6) | (b & 0x3f);
    }
    if ((n === 3 && (cp < 0x800 || (cp >= 0xd800 && cp <= 0xdfff))) || (n === 4 && (cp < 0x10000 || cp > 0x10ffff))) {
      throw new RangeError("utf8Decode: invalid code point");
    }
    out += String.fromCodePoint(cp);
    i += n;
  }
  return out;
}

export const jsonToBytes = (value: unknown): Uint8Array => utf8Encode(JSON.stringify(value));
export const bytesToJson = (bytes: Uint8Array): unknown => JSON.parse(utf8Decode(bytes));

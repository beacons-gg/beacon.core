/**
 * Standard base64 over bytes, for the bodies that travel as JSON. Written out because React Native
 * has no `Uint8Array.toBase64`, and a generic radix coder is slow on the megabytes a save can reach.
 */
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
/** Each character code's 6-bit value, or 255 for a character base64 doesn't use. */
const VALUES = new Uint8Array(128).fill(255);
for (let i = 0; i < ALPHABET.length; i++) VALUES[ALPHABET.charCodeAt(i)] = i;

/** Bytes turned into text at a time: a multiple of 3, so every part but the last is unpadded. */
const PART = 0x6000;

export function toBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let start = 0; start < bytes.length; start += PART) {
    let part = "";
    const end = Math.min(start + PART, bytes.length);
    for (let i = start; i < end; i += 3) {
      const a = bytes[i]!;
      const b = bytes[i + 1] ?? 0;
      const c = bytes[i + 2] ?? 0;
      part += ALPHABET[a >> 2]! + ALPHABET[((a & 3) << 4) | (b >> 4)]!;
      part += i + 1 < bytes.length ? ALPHABET[((b & 15) << 2) | (c >> 6)]! : "=";
      part += i + 2 < bytes.length ? ALPHABET[c & 63]! : "=";
    }
    parts.push(part);
  }
  return parts.join("");
}

/** Throws when `text` is not what {@link toBase64} makes of some bytes. */
export function fromBase64(text: string): Uint8Array {
  if (text.length % 4 !== 0) throw new Error("invalid base64");
  const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  const length = text.length - padding;
  const out = new Uint8Array(Math.floor((length * 3) / 4));
  let bits = 0;
  let held = 0;
  let at = 0;
  for (let i = 0; i < length; i++) {
    const value = VALUES[text.charCodeAt(i)] ?? 255;
    if (value === 255) throw new Error("invalid base64");
    held = ((held << 6) | value) & 0xffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[at++] = (held >> bits) & 255;
    }
  }
  if ((held & ((1 << bits) - 1)) !== 0) throw new Error("invalid base64");
  return out;
}

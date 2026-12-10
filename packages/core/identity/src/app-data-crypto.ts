import { canonicalJson, MAX_APP_DATA_PLAIN_BYTES } from "@beaconsgg/protocol-types";
import { xchacha20poly1305 } from "@noble/ciphers/chacha";
import { x25519 } from "@noble/curves/ed25519";
import { hkdf } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha256";
import { concatBytes, randomBytes, utf8ToBytes } from "@noble/hashes/utils";
import { base64urlnopad } from "@scure/base";
import { deflateSync, Inflate } from "fflate";

// The encryption under app data (`doc/spec/app-data.md` §3.2). Module-private: `app-data.ts`,
// `app-data-readers.ts` and `app-data-servers.ts` build the documents over it. Pure JavaScript, since
// React Native has no `crypto.subtle`.

/**
 * The salt of every HKDF here, so no key of this feature is ever a key of another. The `v1` is the
 * version of these rules and changes only with a new `format`.
 */
const SALT = utf8ToBytes("beacon-appdata/v1");
const NONCE_BYTES = 24;
const TAG_BYTES = 16;
/** Safe only for a key that encrypts exactly one message, as a box's key does. */
const ZERO_NONCE = new Uint8Array(NONCE_BYTES);

/**
 * What a key or a ciphertext is for. The canonical JSON of the list is bound in, so a ciphertext
 * moved to another save, version or game doesn't open.
 */
export type Context = readonly (string | number)[];

const contextBytes = (context: Context): Uint8Array => utf8ToBytes(canonicalJson(context));

/** HKDF-SHA256 with this feature's salt and `context` as the info. */
export function derive(secret: Uint8Array, context: Context, length = 32): Uint8Array {
  return hkdf(sha256, secret, SALT, contextBytes(context), length);
}

/** An X25519 key pair derived from a 32-byte Ed25519 seed. Never the Ed25519 key itself converted. */
export function encryptionKeyPair(
  seed: Uint8Array,
  role: "account-key" | "device-key",
): { privateKey: Uint8Array; publicKey: string } {
  const privateKey = derive(seed, [role]);
  return { privateKey, publicKey: base64urlnopad.encode(x25519.getPublicKey(privateKey)) };
}

/** Encrypt `plain` under `key` with a random nonce, which goes in front. */
export function encrypt(key: Uint8Array, plain: Uint8Array, context: Context): Uint8Array {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = xchacha20poly1305(key, nonce, contextBytes(context));
  return concatBytes(nonce, cipher.encrypt(plain));
}

/** The plaintext of {@link encrypt}. Throws when the key, the context or the bytes are wrong. */
export function decrypt(key: Uint8Array, sealed: Uint8Array, context: Context): Uint8Array {
  if (sealed.length < NONCE_BYTES + TAG_BYTES) throw new Error("ciphertext is too short");
  const nonce = sealed.subarray(0, NONCE_BYTES);
  return xchacha20poly1305(key, nonce, contextBytes(context)).decrypt(sealed.subarray(NONCE_BYTES));
}

/**
 * The key that encrypts one box, from the X25519 shared secret. Both public keys and the reader's
 * name are bound in, so a box is good for one reader of one document.
 */
function boxKey(
  shared: Uint8Array,
  from: string,
  to: string,
  reader: string,
  context: Context,
): Uint8Array {
  return derive(shared, ["box", from, to, reader, ...context]);
}

/** Seal `secret` so that only the holder of `to`'s private key can open it. */
export function sealFor(
  reader: string,
  to: string,
  secret: Uint8Array,
  context: Context,
): { for: string; from: string; box: string } {
  const oneTime = x25519.utils.randomPrivateKey();
  const from = base64urlnopad.encode(x25519.getPublicKey(oneTime));
  // Throws on a low-order public key, whose shared secret anyone could compute.
  const shared = x25519.getSharedSecret(oneTime, base64urlnopad.decode(to));
  const key = boxKey(shared, from, to, reader, context);
  const box = xchacha20poly1305(key, ZERO_NONCE).encrypt(secret);
  return { for: reader, from, box: base64urlnopad.encode(box) };
}

/** Open a box {@link sealFor} made for this key pair. Throws when the box is not for it. */
export function openBox(
  entry: { for: string; from: string; box: string },
  own: { privateKey: Uint8Array; publicKey: string },
  context: Context,
): Uint8Array {
  const shared = x25519.getSharedSecret(own.privateKey, base64urlnopad.decode(entry.from));
  const key = boxKey(shared, entry.from, own.publicKey, entry.for, context);
  return xchacha20poly1305(key, ZERO_NONCE).decrypt(base64urlnopad.decode(entry.box));
}

/** A new random 32-byte key, used for one save or one list. */
export const newKey = (): Uint8Array => randomBytes(32);

/** Raw DEFLATE (RFC 1951). */
export const compress = (plain: Uint8Array): Uint8Array => deflateSync(plain);

const INFLATE_STEP = 16_384;

/**
 * Undo {@link compress}, stopping at `MAX_APP_DATA_PLAIN_BYTES`. The input goes in small steps, so
 * the memory a hostile body can claim stays near the limit. Throws past the limit, and for bytes that
 * are not DEFLATE.
 */
export function decompress(packed: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = [];
  let total = 0;
  const inflate = new Inflate((part) => {
    total += part.length;
    if (total > MAX_APP_DATA_PLAIN_BYTES) throw new Error("data is over the size limit");
    parts.push(part);
  });
  let at = 0;
  do {
    const end = at + INFLATE_STEP;
    inflate.push(packed.subarray(at, end), end >= packed.length);
    at = end;
  } while (at < packed.length);
  return concatBytes(...parts);
}

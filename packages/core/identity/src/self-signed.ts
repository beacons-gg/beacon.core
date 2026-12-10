import { canonicalJson, conformsTo, type DidKey, type Proof } from "@beaconsgg/protocol-types";
import type { Account, Device } from "./account";
import { signUtf8, verifyUtf8 } from "./crypto";
import { decodeDidKey } from "./did";

// A document signed with the key it names: a server's descriptor and news feed, and the account
// root's profile, profile removal and app data reader list. An app data save's header and a link
// request carry a device's bare `sig` in the same way. Module-private: each document exports its own
// sign and verify pair over these.

/** Sign `body` with the account root and add the `proof`. */
export function signSelfSigned<B extends object>(account: Account, body: B): B & { proof: Proof } {
  const sig = signUtf8(canonicalJson(body), account.root.privateKey);
  return { ...body, proof: { type: "Ed25519", key: account.did, sig } };
}

/**
 * Whether `doc`'s `proof` is `key`'s signature over the rest of `doc`, as received. Checks no shape
 * beyond the proof. Never throws.
 *
 * A body with a `minter` is refused. The same key signs the provenance of an item, where a game picks
 * the other fields and `minter` is always one (`provenance.ts`). An item made to look like a document
 * would otherwise pass for it.
 */
export function signedByKey(doc: { proof: Proof }, key: DidKey): boolean {
  const { proof, ...body } = doc;
  if (proof.key !== key || "minter" in body) return false;
  try {
    return verifyUtf8(canonicalJson(body), proof.sig, decodeDidKey(key));
  } catch {
    return false; // a bad key, or a body with no canonical form
  }
}

/** Sign `body` with a device key and add the `sig`. */
export function signAsDevice<B extends object>(device: Device, body: B): B & { sig: string } {
  return { ...body, sig: signUtf8(canonicalJson(body), device.key.privateKey) };
}

/** Whether `doc`'s `sig` is `device`'s signature over the rest of `doc`, as received. Never throws. */
export function signedByDevice(doc: { sig: string }, device: DidKey): boolean {
  const { sig, ...body } = doc;
  try {
    return verifyUtf8(canonicalJson(body), sig, decodeDidKey(device));
  } catch {
    return false; // a bad key, or a body with no canonical form
  }
}

/**
 * Return `true` when `doc` passes `readSchema` and is signed by the `key` it names. The signature is
 * checked over the raw body, so a field a newer signer added still verifies. Never throws.
 */
export function verifySelfSigned<T>(
  readSchema: Parameters<typeof conformsTo>[0],
  doc: unknown,
): doc is T {
  if (!conformsTo(readSchema, doc)) return false;
  const signed = doc as { proof: Proof; key: DidKey };
  return signedByKey(signed, signed.key);
}

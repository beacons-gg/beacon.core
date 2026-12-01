import { canonicalJson, conformsTo, type Proof } from "@beaconsgg/protocol-types";
import type { Account } from "./account";
import { signUtf8, verifyUtf8 } from "./crypto";
import { decodeDidKey } from "./did";

// A document a server signs with its own key and names that key in it: the descriptor and the news
// feed. Module-private: each document exports its own sign and verify pair over these two.

/** Sign `body` with the account root and add the `proof`. */
export function signSelfSigned<B extends object>(account: Account, body: B): B & { proof: Proof } {
  const sig = signUtf8(canonicalJson(body), account.root.privateKey);
  return { ...body, proof: { type: "Ed25519", key: account.did, sig } };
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
  const { proof, ...body } = doc as { proof: Proof; key: string };
  if (proof.key !== body.key) return false; // signed by the document's own key, or nothing
  try {
    return verifyUtf8(canonicalJson(body), proof.sig, decodeDidKey(proof.key));
  } catch {
    return false; // a bad key, or a body with no canonical form
  }
}

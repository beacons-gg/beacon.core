/**
 * `accept.mintedBy` names the keys whose items a room admits: a bounded, non-empty list of did:keys.
 */
import { describe, expect, it } from "vitest";
import { MAX_ACCEPT_MINTERS, policySchema, type Policy } from "../index";

const DID = "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK";
// MAX_ACCEPT_MINTERS + 1 distinct keys: a did:key may run to 64 characters after the `z`.
const KEYS = Array.from({ length: MAX_ACCEPT_MINTERS + 1 }, (_, i) => `${DID}${"a".repeat(i)}`);
const bank = (mintedBy: unknown): unknown => ({
  ops: { contribute: { role: "public" } },
  accept: { class: ["coin"], mintedBy },
});

describe("accept.mintedBy", () => {
  it("takes 1 to MAX_ACCEPT_MINTERS distinct keys", () => {
    expect(policySchema.safeParse(bank([DID])).success).toBe(true);
    expect(policySchema.safeParse(bank(KEYS.slice(0, -1))).success).toBe(true);
  });

  it("refuses a key listed twice", () => {
    expect(policySchema.safeParse(bank([DID, DID])).success).toBe(false);
  });

  it("refuses an empty list, a list past the bound and a value that isn't a did:key", () => {
    expect(policySchema.safeParse(bank([])).success).toBe(false);
    expect(policySchema.safeParse(bank(KEYS)).success).toBe(false);
    expect(policySchema.safeParse(bank(["coin-mint"])).success).toBe(false);
  });

  it("is optional: a policy without it keeps its type", () => {
    const policy: Policy = { ops: { add: { role: "public" } }, accept: { class: ["coin"] } };
    expect(policySchema.parse(policy)).toEqual(policy);
  });
});

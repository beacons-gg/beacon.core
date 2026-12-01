/**
 * `accept.mintedBy` (`doc/spec/item-properties.md` §6): a listed key minted the item, and its
 * `match` is the signed copy in `birth.match`. The signature itself is `verifyItemProvenance`'s job.
 */
import { describe, expect, it } from "vitest";
import { acceptsMinter, itemMatchIsSigned } from "../index";

const BANK = "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK";
const match = { class: "coin", levels: { value: 1 } };

describe("itemMatchIsSigned", () => {
  it("holds when match equals birth.match, whatever the key order", () => {
    const birth = { mint: "2026", match: { levels: { value: 1 }, class: "coin" } };
    expect(itemMatchIsSigned({ birth, match })).toBe(true);
  });

  it("fails for a match a holder changed after mint", () => {
    const changed = { ...match, levels: { value: 1000 } };
    expect(itemMatchIsSigned({ birth: { match }, match: changed })).toBe(false);
  });

  it("fails when only one side carries attributes", () => {
    expect(itemMatchIsSigned({ birth: {}, match })).toBe(false);
    expect(itemMatchIsSigned({ birth: { match } })).toBe(false);
  });

  it("holds for an item that claims no attributes, with or without an empty match", () => {
    expect(itemMatchIsSigned({ birth: { mint: "2026" } })).toBe(true);
    expect(itemMatchIsSigned({ birth: { mint: "2026" }, match: {} })).toBe(true);
  });

  it("returns false instead of throwing for a value with no canonical form", () => {
    expect(itemMatchIsSigned({ birth: { match: Infinity }, match: Infinity })).toBe(false);
  });
});

describe("acceptsMinter", () => {
  const accept = { mintedBy: [BANK] };
  const coin = (id: string, birth: Record<string, unknown> = { match }) => ({
    birth,
    match,
    mintedBy: { id },
  });

  it("admits a coin a listed key minted, with its match signed", () => {
    expect(acceptsMinter(accept, coin(BANK))).toBe(true);
  });

  it("refuses another minter, a match left out of birth and an item with no minter", () => {
    expect(acceptsMinter(accept, coin(`${BANK}a`))).toBe(false);
    expect(acceptsMinter(accept, coin(BANK, {}))).toBe(false);
    expect(acceptsMinter(accept, { birth: { match }, match })).toBe(false);
  });

  it("admits every item when accept names no mintedBy", () => {
    expect(acceptsMinter(undefined, { birth: {} })).toBe(true);
    expect(acceptsMinter({}, { birth: {} })).toBe(true);
  });
});

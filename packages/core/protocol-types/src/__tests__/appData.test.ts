/**
 * App data's wire shapes: the rules a header, a reader list and a reply hold beyond their field
 * types, and how a reply from a newer server reads. The signatures and the encryption are
 * `@beaconsgg/identity`'s.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  appDataCheckResultReadSchema,
  appDataDeletionSchema,
  appDataHeaderReadSchema,
  appDataHeaderSchema,
  appDataPutParamsSchema,
  appDataReadersSchema,
  appDataRefusalReadSchema,
  appDataSeenSchema,
  appDataServersSchema,
  ERROR_CODES,
  MAX_APP_DATA_BYTES,
  MAX_APP_DATA_READERS,
  MAX_APP_DATA_SEEN,
} from "../index";
import { codeFor } from "../server";

const did = (n: number) => `did:key:z6Mk${String(n).padStart(40, "1")}`;
const KEY = "A".repeat(43);
const sealed = (reader: string) => ({ for: reader, from: KEY, box: "B".repeat(64) });
const shared = {
  type: "appDataSave",
  format: 1,
  account: did(1),
  game: "example",
  name: "main",
  version: 1,
  install: "install1",
  seen: [["install1", 1]],
  savedAt: "2026-12-10T10:00:00Z",
  device: did(2),
  auth: { account: did(1), authorizes: did(2), issued: "2026-12-10T10:00:00Z", sig: "c2ln" },
  sig: "c2ln",
};
const save = { ...shared, hash: KEY, size: 100, keys: [sealed("account")], readers: 0 };
const fails = (schema: z.ZodType, value: unknown) => !schema.safeParse(value).success;

describe("a save's header", () => {
  it("is a save or a deletion, told apart by `deleted`", () => {
    expect(appDataHeaderSchema.parse(save)).toEqual(save);
    const deletion = { ...shared, deleted: true };
    expect(appDataHeaderSchema.parse(deletion)).toEqual(deletion);
    expect(fails(appDataHeaderSchema, { ...save, deleted: true })).toBe(true);
    expect(fails(appDataHeaderSchema, shared)).toBe(true);
    expect(fails(appDataDeletionSchema, save)).toBe(true);
  });

  it.each([
    ["`seen` that starts with another install", { seen: [["install2", 1]] }],
    ["a later format", { format: 2 }],
    ["a body over the cap", { size: MAX_APP_DATA_BYTES + 1 }],
    ["no key for the account", { keys: [sealed(did(3))] }],
    ["one reader twice", { keys: [sealed("account"), sealed("account")] }],
    [
      "more keys than readers",
      { keys: ["account", ...Array.from({ length: 9 }, (_, n) => did(n + 3))].map(sealed) },
    ],
    ["version 0", { version: 0 }],
    ["a name with a slash", { name: "a/b" }],
  ])("refuses %s", (_what, change) => {
    expect(fails(appDataHeaderSchema, { ...save, ...change })).toBe(true);
  });

  it("lists each install once, and at most 64", () => {
    const seen = (n: number) => Array.from({ length: n }, (_, i) => [`install${i}`, 1]);
    expect(fails(appDataSeenSchema, seen(MAX_APP_DATA_SEEN))).toBe(false);
    expect(fails(appDataSeenSchema, seen(MAX_APP_DATA_SEEN + 1))).toBe(true);
    expect(fails(appDataSeenSchema, [...seen(1), ...seen(1)])).toBe(true);
  });

  it("reads from a newer writer, and is refused by an older server", () => {
    const newer = { ...save, addedLater: 1 };
    expect(appDataHeaderReadSchema.safeParse(newer).success).toBe(true);
    expect(fails(appDataHeaderSchema, newer)).toBe(true);
  });
});

describe("a put", () => {
  const params = { host: "a.example", header: save, ifHash: null };

  it("always says what it replaces", () => {
    expect(fails(appDataPutParamsSchema, params)).toBe(false);
    expect(fails(appDataPutParamsSchema, { ...params, ifHash: KEY })).toBe(false);
    const { ifHash: _left, ...without } = params;
    expect(fails(appDataPutParamsSchema, without)).toBe(true);
    expect(fails(appDataPutParamsSchema, { ...params, host: undefined })).toBe(true);
    expect(fails(appDataPutParamsSchema, { ...params, use: "frozen" })).toBe(true);
  });
});

describe("a reader list", () => {
  const list = (count: number, same = false) => ({
    type: "appDataReaders",
    format: 1,
    account: did(1),
    game: "example",
    version: 1,
    accountKey: KEY,
    readers: Array.from({ length: count }, (_, n) => ({ device: did(same ? 2 : n + 2), key: KEY })),
    servers: { keys: [sealed("account")], data: "AAAA" },
    proof: {
      type: "Ed25519Signature2020",
      verificationMethod: did(1),
      created: "2026-12-10T10:00:00Z",
      proofValue: "c2ln",
    },
  });

  it("names at most 8 devices, each once", () => {
    const { error } = appDataReadersSchema.safeParse(list(MAX_APP_DATA_READERS));
    expect(error?.issues.filter((i) => i.path[0] === "readers") ?? []).toEqual([]);
    const about = (value: unknown) =>
      appDataReadersSchema.safeParse(value).error?.issues.some((i) => i.path[0] === "readers");
    expect(about(list(MAX_APP_DATA_READERS + 1))).toBe(true);
    expect(about(list(2, true))).toBe(true);
  });

  it("takes origins only", () => {
    expect(fails(appDataServersSchema, ["https://a.example", "http://localhost:3001"])).toBe(false);
    for (const bad of ["a.example", "https://a.example/", "https://u@a.example", "ftp://a"]) {
      expect(fails(appDataServersSchema, [bad]), bad).toBe(true);
    }
    expect(fails(appDataServersSchema, Array(5).fill("https://a.example"))).toBe(true);
  });
});

describe("a reply", () => {
  const limits = { hotBytes: 1, saveBytes: 2, accountBytes: 3, saves: 4 };

  it("keeps every field of a signed document, and reads an unknown tier as cold", () => {
    const header = { ...save, addedLater: { deep: 1 } };
    const read = appDataCheckResultReadSchema.parse({
      ok: true,
      saves: [{ header, tier: "frozen", movedFrom: "frozen", addedLater: 1 }],
      deletedAll: { anything: true },
      limits: { ...limits, addedLater: 5 },
    });
    expect(read).toEqual({
      ok: true,
      saves: [{ header, tier: "cold" }],
      deletedAll: { anything: true },
      limits,
    });
  });

  it("reads a refusal with a code this build doesn't know", () => {
    const refusal = { ok: false, error: "addedLater", message: "why" };
    expect(appDataRefusalReadSchema.parse({ ...refusal, detail: 1 })).toEqual(refusal);
  });
});

describe("the codes of the capability routes", () => {
  it.each([
    ["unknownProfile", 404],
    ["tooLarge", 413],
    ["quotaExceeded", 413],
  ] as const)("%s reaches every client as it is", (code, status) => {
    expect(ERROR_CODES).toContain(code);
    expect(codeFor(code, new Set(), { status })).toBe(code);
  });
});

import {
  appDataHeaderSchema,
  appDataLinkSchema,
  appDataReadersSchema,
  canonicalJson,
  MAX_APP_DATA_HEADER_BYTES,
  MAX_APP_DATA_PLAIN_BYTES,
  MAX_APP_DATA_SEEN,
  MAX_APP_DATA_WRITERS,
  MAX_PROFILE_BYTES,
  profileBytes,
  profileDocSchema,
  type AppDataHeader,
  type AppDataReaders,
  type AppDataSaveHeader,
  type AppDataSeen,
  type ProfileDoc,
} from "@beaconsgg/protocol-types";
import { deflateSync } from "fflate";
import { describe, expect, it } from "vitest";
import { decompress, openBox, sealFor, encryptionKeyPair } from "../app-data-crypto";
import {
  acceptAppDataLinkGrant,
  accountMinter,
  appDataAccountKey,
  appDataDeviceKey,
  AppDataError,
  appDataIncludes,
  appDataLinkText,
  appDataReadersReplace,
  appDataRecordHash,
  appDataReplaces,
  appDataWriters,
  authorizeDevice,
  buildAppDataDeletion,
  buildAppDataLink,
  buildAppDataLinkGrant,
  buildAppDataReaders,
  buildProfile,
  createAccount,
  createDevice,
  createWallet,
  decodeAppDataJson,
  encodeAppDataJson,
  isNewerAppData,
  mergeAppDataSeen,
  newAppDataInstall,
  newestAppDataReaders,
  openAppData,
  openAppDataServers,
  openProfileAppData,
  profileAppDataServers,
  readAppDataLink,
  sealAppData,
  signItemProvenance,
  signUtf8,
  verifyAppDataHeader,
  verifyAppDataReaders,
  verifyProfile,
  type LinkedWallet,
  type Wallet,
} from "../index";

const GAME = "example";
const NAME = "main";
const SERVERS = ["https://a.example", "https://b.example"];
const bytes = (text: string) => new TextEncoder().encode(text);
const text = (data: Uint8Array) => new TextDecoder().decode(data);

/** The reason an {@link AppDataError} was thrown for, or the value when nothing was. */
function reason(run: () => unknown): unknown {
  try {
    return { returned: run() };
  } catch (err) {
    return err instanceof AppDataError ? err.reason : err;
  }
}

function linkedTo(wallet: Wallet): LinkedWallet {
  const device = createDevice();
  return {
    account: { did: wallet.account.did },
    device,
    auth: authorizeDevice(wallet.account, device.did),
  };
}

const readerOf = (wallet: LinkedWallet) => ({
  device: wallet.device.did,
  key: appDataDeviceKey(wallet.device),
});

function listFor(wallet: Wallet, linked: LinkedWallet[], version = 1, servers = SERVERS) {
  return buildAppDataReaders(wallet.account, {
    game: GAME,
    version,
    readers: linked.map(readerOf),
    servers,
  });
}

const seen: AppDataSeen = [["install-a", 1]];
const write = { game: GAME, name: NAME, version: 1, seen };
const expected = (wallet: LinkedWallet) => ({
  account: wallet.account.did,
  game: GAME,
  name: NAME,
});

/** `header` with `changes`, signed again by `wallet`'s device. */
function resign<H extends AppDataHeader>(wallet: LinkedWallet, header: H, changes: object): H {
  const { sig: _old, ...body } = { ...header, ...changes } as AppDataHeader;
  return {
    ...body,
    sig: signUtf8(canonicalJson(body), wallet.device.key.privateKey),
  } as H;
}

describe("a save", () => {
  const wallet = createWallet();
  const data = bytes(JSON.stringify({ cards: Array.from({ length: 200 }, () => "fox") }));
  const { header, body } = sealAppData(wallet, { ...write, data });

  it("opens to what was sealed, and the header is what the wire takes", () => {
    expect(appDataHeaderSchema.parse(header)).toEqual(header);
    expect(verifyAppDataHeader(header, expected(wallet))).toEqual({ ok: true, header });
    expect(text(openAppData(wallet, header, body))).toBe(text(data));
    expect(header).toMatchObject({ size: body.length, readers: 0, install: "install-a" });
    expect(body.length).toBeLessThan(data.length); // compressed before it was encrypted
  });

  it("names every device the data came through when one seals it again", () => {
    const own = wallet.device.did;
    const [first, second] = [createDevice().did, createDevice().did];
    expect(header).not.toHaveProperty("writers");
    expect(appDataWriters(header)).toEqual([own]);
    const copy = sealAppData(wallet, { ...write, data, writers: [first, second] }).header;
    expect(verifyAppDataHeader(appDataHeaderSchema.parse(copy), expected(wallet)).ok).toBe(true);
    expect(appDataWriters(copy)).toEqual([own, first, second]);
    const claimed = { ...copy, writers: [own] };
    expect(verifyAppDataHeader(claimed, expected(wallet))).toEqual({ ok: false, reason: "badsig" });

    const writers = Array.from({ length: MAX_APP_DATA_WRITERS + 1 }, () => createDevice().did);
    const long = sealAppData(wallet, { ...write, data, writers }).header;
    expect(long.writers).toEqual(writers.slice(0, MAX_APP_DATA_WRITERS));
    expect(appDataHeaderSchema.safeParse(long).success).toBe(true);
  });

  it("opens on a new device of the same account, which shares only the root", () => {
    const device = createDevice();
    const other: Wallet = {
      account: wallet.account,
      device,
      auth: authorizeDevice(wallet.account, device.did),
    };
    expect(text(openAppData(other, header, body))).toBe(text(data));
  });

  it("does not open for another account, or for a device of the account without the root", () => {
    const stranger = createWallet();
    expect(reason(() => openAppData(stranger, header, body))).toBe("corrupt");
    expect(reason(() => openAppData(linkedTo(wallet), header, body))).toBe("notReader");
  });

  it("uses a new key and nonce every time", () => {
    const again = sealAppData(wallet, { ...write, data });
    expect(again.header.hash).not.toBe(header.hash);
    expect(again.header.keys[0]!.from).not.toBe(header.keys[0]!.from);
    expect(again.body).not.toEqual(body);
  });

  it("keeps empty data", () => {
    const empty = sealAppData(wallet, { ...write, data: new Uint8Array() });
    expect(openAppData(wallet, empty.header, empty.body)).toHaveLength(0);
  });

  it("refuses a body that is not the header's", () => {
    const changed = body.slice();
    changed[30]! ^= 1;
    expect(reason(() => openAppData(wallet, header, changed))).toBe("wrongBody");
  });

  it("gives a JSON value one spelling, so an unchanged value is seen as unchanged", () => {
    expect(encodeAppDataJson({ b: 1, a: ["é"] })).toEqual(encodeAppDataJson({ a: ["é"], b: 1 }));
    expect(decodeAppDataJson(encodeAppDataJson({ b: 1, a: ["é 🦊"] }))).toEqual({
      a: ["é 🦊"],
      b: 1,
    });
    expect(() => encodeAppDataJson({ a: Number.NaN })).toThrow();
    expect(() => decodeAppDataJson(bytes("not json"))).toThrow(SyntaxError);
  });

  it("is bound to its account, game, name and version: moved anywhere else it does not open", () => {
    for (const moved of [{ game: "other" }, { name: "second" }, { version: 2 }]) {
      const elsewhere = resign(wallet, header, moved);
      expect(reason(() => openAppData(wallet, elsewhere, body))).toBe("corrupt");
    }
  });

  it("refuses data over the size limits, before it is sealed", () => {
    const big = new Uint8Array(MAX_APP_DATA_PLAIN_BYTES + 1);
    expect(reason(() => sealAppData(wallet, { ...write, data: big }))).toBe("tooLarge");
    const noise = new Uint8Array(5_000_000);
    for (let at = 0; at < noise.length; at += 65_536) {
      crypto.getRandomValues(noise.subarray(at, at + 65_536));
    }
    expect(reason(() => sealAppData(wallet, { ...write, data: noise }))).toBe("tooLarge");
  });

  it("stops unpacking at the limit, whatever a small body would grow to", () => {
    const bomb = deflateSync(new Uint8Array(MAX_APP_DATA_PLAIN_BYTES + 1));
    expect(bomb.length).toBeLessThan(40_000);
    expect(() => decompress(bomb)).toThrow("size limit");
    expect(decompress(deflateSync(new Uint8Array(MAX_APP_DATA_PLAIN_BYTES)))).toHaveLength(
      MAX_APP_DATA_PLAIN_BYTES,
    );
  });

  it("reads a body cut short as corrupt, never as shorter data", () => {
    const packed = deflateSync(data);
    expect(() => decompress(packed.subarray(0, packed.length - 4))).toThrow();
  });
});

describe("verifyAppDataHeader", () => {
  const wallet = createWallet();
  const { header } = sealAppData(wallet, { ...write, data: bytes("x") });
  const verdict = (value: unknown, want = expected(wallet)) => {
    const checked = verifyAppDataHeader(value, want);
    return checked.ok ? "ok" : checked.reason;
  };

  it("refuses a changed field", () => {
    for (const change of [{ version: 9 }, { hash: "A".repeat(43) }, { seen: [["install-a", 5]] }]) {
      expect(verdict({ ...header, ...change })).toBe("badsig");
    }
  });

  it("refuses a save of another account, game or name, so a server can't swap one for another", () => {
    expect(verdict(header, { ...expected(wallet), account: createAccount().did })).toBe("mismatch");
    expect(verdict(header, { ...expected(wallet), game: "other" })).toBe("mismatch");
    expect(verdict(header, { ...expected(wallet), name: "second" })).toBe("mismatch");
    const { name: _any, ...anySave } = expected(wallet);
    expect(verifyAppDataHeader(header, anySave).ok).toBe(true);
  });

  it("refuses a header a server made up: sealing for the account needs only a public key", () => {
    const server = createWallet();
    const forged = resign(server, header, { device: server.device.did });
    expect(verdict(forged)).toBe("badauth"); // the authorization still names the real device
    expect(verdict(resign(server, forged, { auth: server.auth }))).toBe("badauth");
    expect(verdict({ ...header, sig: forged.sig })).toBe("badsig");
  });

  it("checks the authorization at the time of the save, so an old session's save still reads", () => {
    const device = createDevice();
    const auth = authorizeDevice(wallet.account, device.did, {
      issued: "2026-01-01T00:00:00Z",
      expires: "2026-01-08T00:00:00Z",
    });
    const session: Wallet = { account: wallet.account, device, auth };
    const at = (savedAt: string) =>
      sealAppData(session, { ...write, data: bytes("x"), savedAt }).header;
    expect(verdict(at("2026-01-07T00:00:00Z"))).toBe("ok");
    expect(verdict(at("2026-01-09T00:00:00Z"))).toBe("badauth");
  });

  it("tells a later format apart from a broken header, since it must never be written over", () => {
    expect(verdict({ ...header, format: 2 })).toBe("newer");
    expect(verdict({ type: "appDataSave", format: 2, anything: [] })).toBe("newer");
    expect(verdict({ ...header, format: "2" })).toBe("malformed");
    expect(verdict(null)).toBe("malformed");
    expect(verdict({ ...header, seen: [] })).toBe("malformed");
  });

  it("verifies a field a newer build signed, and refuses one added after signing", () => {
    expect(verdict(resign(wallet, header, { note: "later" }))).toBe("ok");
    expect(verdict({ ...header, note: "later" })).toBe("badsig");
  });

  it("refuses a header over the size cap", () => {
    const padded = resign(wallet, header, { note: "n".repeat(MAX_APP_DATA_HEADER_BYTES) });
    expect(verdict(padded)).toBe("malformed");
  });

  it("stays well under the size cap with every reader, install and writer there can be", () => {
    const linked = Array.from({ length: 8 }, () => linkedTo(wallet));
    const full: AppDataSeen = Array.from({ length: MAX_APP_DATA_SEEN }, (_, i) => [
      newAppDataInstall(),
      1_000_000 + i,
    ]);
    const big = sealAppData(wallet, {
      ...write,
      game: GAME,
      seen: full,
      data: bytes("x"),
      readers: listFor(wallet, linked),
      writers: Array.from({ length: MAX_APP_DATA_WRITERS }, () => createDevice().did),
    }).header;
    expect(appDataHeaderSchema.safeParse(big).success).toBe(true);
    expect(canonicalJson(big).length).toBeLessThan(MAX_APP_DATA_HEADER_BYTES / 2);
  });
});

describe("a deletion", () => {
  const wallet = createWallet();
  const deletion = buildAppDataDeletion(wallet, { ...write, version: 2, seen: [["install-a", 2]] });

  it("verifies as a header, with nothing to open", () => {
    expect(appDataHeaderSchema.parse(deletion)).toEqual(deletion);
    expect(verifyAppDataHeader(deletion, expected(wallet)).ok).toBe(true);
    expect(deletion).not.toHaveProperty("hash");
  });

  it("can't be a save at once: a header is one or the other", () => {
    const { header } = sealAppData(wallet, { ...write, data: bytes("x") });
    const both = resign(wallet, header, { deleted: true });
    expect(appDataHeaderSchema.safeParse(both).success).toBe(false);
    const { hash: _none, ...noHash } = header;
    expect(appDataHeaderSchema.safeParse(noHash).success).toBe(false);
  });

  it("covers the saves it lists and no other", () => {
    const save = (seen: AppDataSeen) =>
      sealAppData(wallet, { ...write, seen, data: bytes("x") }).header;
    expect(appDataIncludes(deletion, save([["install-a", 1]]))).toBe(true);
    expect(appDataIncludes(deletion, save([["install-b", 1]]))).toBe(false);
    expect(appDataIncludes(deletion, save([["install-a", 3]]))).toBe(false);
  });
});

describe("which save includes which", () => {
  const wallet = createWallet();
  const save = (seen: AppDataSeen): AppDataSaveHeader =>
    sealAppData(wallet, { ...write, seen, data: bytes("x") }).header;

  it("knows an old copy however far behind it is", () => {
    const old = save([["phone-1", 3]]);
    const now = save([
      ["tablet", 90],
      ["phone-1", 41],
    ]);
    expect(appDataIncludes(now, old)).toBe(true);
    expect(appDataIncludes(old, now)).toBe(false);
    expect(appDataIncludes(now, now)).toBe(true);
  });

  it("keeps two saves made at the same time apart", () => {
    const phone = save([
      ["phone-1", 4],
      ["tablet", 1],
    ]);
    const tablet = save([
      ["tablet", 2],
      ["phone-1", 3],
    ]);
    expect(appDataIncludes(phone, tablet)).toBe(false);
    expect(appDataIncludes(tablet, phone)).toBe(false);
  });

  it("keeps two different saves apart that claim one write, as a restored phone makes", () => {
    const first = save([["phone-1", 4]]);
    const second = save([["phone-1", 4]]);
    expect(appDataIncludes(first, second)).toBe(false);
    expect(appDataIncludes(second, first)).toBe(false);
  });

  it("replaces neither of two saves that each claim to hold the other", () => {
    const phone = save([
      ["phone-1", 4],
      ["tablet", 9],
    ]);
    const tablet = save([
      ["tablet", 2],
      ["phone-1", 9],
    ]);
    expect(appDataIncludes(phone, tablet) && appDataIncludes(tablet, phone)).toBe(true);
    expect(appDataReplaces(phone, tablet) || appDataReplaces(tablet, phone)).toBe(false);
  });

  it("holds nothing that was saved after its device's authorization expired", () => {
    const device = createDevice();
    const expires = "2026-12-11T10:00:00Z";
    const auth = authorizeDevice(wallet.account, device.did, {
      issued: "2026-12-10T10:00:00Z",
      expires,
    });
    const at = (savedAt: string) =>
      sealAppData(wallet, { ...write, seen: [["phone-1", 1]], data: bytes("x"), savedAt }).header;
    const { header: session } = sealAppData({ account: wallet.account, device, auth } as Wallet, {
      ...write,
      seen: [
        ["browser", 1],
        ["phone-1", 9],
      ],
      data: bytes("x"),
      savedAt: "2026-12-11T09:00:00Z",
    });
    expect(verifyAppDataHeader(session, expected(wallet)).ok).toBe(true);
    expect(appDataIncludes(session, at(expires))).toBe(true);
    expect(appDataIncludes(session, at("2026-12-11T10:00:01Z"))).toBe(false);
  });

  it("merges to the highest number of each install, its own write first", () => {
    const merged = mergeAppDataSeen(
      ["phone-1", 5],
      [
        [
          ["tablet", 2],
          ["phone-1", 3],
          ["desktop", 9],
        ],
        [
          ["phone-1", 4],
          ["desktop", 8],
          ["tablet", 1],
        ],
      ],
    );
    expect(merged[0]).toEqual(["phone-1", 5]);
    expect(new Map(merged)).toEqual(
      new Map([
        ["phone-1", 5],
        ["tablet", 2],
        ["desktop", 9],
      ]),
    );
  });

  it("drops the installs that have gone longest without a write once the list is full", () => {
    const full: AppDataSeen = Array.from({ length: MAX_APP_DATA_SEEN }, (_, i) => [
      `install-${i}`,
      1,
    ]);
    const merged = mergeAppDataSeen(["brand-new", 1], [full]);
    expect(merged).toHaveLength(MAX_APP_DATA_SEEN);
    expect(merged[0]).toEqual(["brand-new", 1]);
    expect(merged.some(([id]) => id === `install-${MAX_APP_DATA_SEEN - 1}`)).toBe(false);
    expect(merged.some(([id]) => id === "install-0")).toBe(true);
  });

  it("hashes the whole record, so two headers over one body are two records", () => {
    const header = save([["phone-1", 1]]);
    expect(appDataRecordHash(header)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(appDataRecordHash(resign(wallet, header, { version: 2 }))).not.toBe(
      appDataRecordHash(header),
    );
    // Key order doesn't count, so a server that stores JSON in a database gives the same hash.
    const reordered = Object.fromEntries(Object.entries(header).reverse());
    expect(appDataRecordHash(reordered)).toBe(appDataRecordHash(header));
  });
});

describe("linked devices", () => {
  const owner = createWallet();
  const tablet = linkedTo(owner);
  const list = listFor(owner, [tablet]);

  it("reads what the owner writes, and the owner reads what it writes", () => {
    const fromOwner = sealAppData(owner, { ...write, data: bytes("hello"), readers: list });
    expect(text(openAppData(tablet, fromOwner.header, fromOwner.body))).toBe("hello");
    const fromTablet = sealAppData(tablet, { ...write, data: bytes("back"), readers: list });
    expect(verifyAppDataHeader(fromTablet.header, expected(owner)).ok).toBe(true);
    expect(text(openAppData(owner, fromTablet.header, fromTablet.body))).toBe("back");
    expect(fromTablet.header.readers).toBe(1);
  });

  it("is left out of a save once the profile revokes it, though the list still names it", () => {
    const { header, body } = sealAppData(owner, {
      ...write,
      data: bytes("secret"),
      readers: list,
      revoked: [tablet.device.did],
    });
    expect(header.keys.map((k) => k.for)).toEqual(["account"]);
    expect(reason(() => openAppData(tablet, header, body))).toBe("notReader");
  });

  it("can't seal without the list, which is where it learns the account's key", () => {
    expect(reason(() => sealAppData(tablet, { ...write, data: bytes("x") }))).toBe("noAccountKey");
  });

  it("the owner seals for its own key, never for one a list names", () => {
    const evil = createWallet();
    const swapped = { ...list, accountKey: appDataAccountKey(evil.account) };
    const { header, body } = sealAppData(owner, { ...write, data: bytes("x"), readers: swapped });
    expect(reason(() => openAppData(evil, header, body))).toBe("corrupt");
    expect(text(openAppData(owner, header, body))).toBe("x");
  });

  it("refuses a list for another game", () => {
    const other = buildAppDataReaders(owner.account, {
      game: "other",
      version: 1,
      readers: [],
      servers: [],
    });
    expect(() => sealAppData(owner, { ...write, data: bytes("x"), readers: other })).toThrow();
  });
});

describe("a reader list", () => {
  const owner = createWallet();
  const tablet = linkedTo(owner);
  const want = { account: owner.account.did, game: GAME };
  const list = listFor(owner, [tablet]);

  it("verifies for its own account and game, and is what the wire takes", () => {
    expect(appDataReadersSchema.parse(list)).toEqual(list);
    expect(verifyAppDataReaders(JSON.parse(JSON.stringify(list)), want)).toBe(true);
    expect(verifyAppDataReaders(list, { ...want, game: "other" })).toBe(false);
    expect(verifyAppDataReaders(list, { ...want, account: tablet.device.did })).toBe(false);
  });

  it("only the account root can sign one: neither a server nor a linked device adds a reader", () => {
    const evil = linkedTo(createWallet());
    const added = { ...list, readers: [...list.readers, readerOf(evil)] };
    expect(verifyAppDataReaders(added, want)).toBe(false);
    const { proof: _p, ...body } = added;
    const sig = signUtf8(canonicalJson(body), tablet.device.key.privateKey);
    const byDevice = { ...body, proof: { type: "Ed25519", key: tablet.device.did, sig } };
    expect(verifyAppDataReaders(byDevice, want)).toBe(false);
  });

  it("tells the account and its linked devices the servers, and nobody else", () => {
    expect(openAppDataServers(owner, list)).toEqual(SERVERS);
    expect(openAppDataServers(tablet, list)).toEqual(SERVERS);
    expect(openAppDataServers(linkedTo(owner), list)).toBeNull();
    expect(openAppDataServers(createWallet(), list)).toBeNull();
  });

  it("the highest version that verifies wins, so an old list can't bring a device back", () => {
    const removed = listFor(owner, [], 2);
    const forged = { ...list, version: 9 };
    expect(newestAppDataReaders([list, forged, removed, null, 7], want)).toBe(removed);
    expect(newestAppDataReaders([forged], want)).toBeNull();
  });

  it("settles two lists of one version the same way in any order", () => {
    const [one, two] = [listFor(owner, [], 2), listFor(owner, [tablet], 2)];
    const winner = appDataReadersReplace(one, two) ? one : two;
    expect(newestAppDataReaders([one, two], want)).toBe(winner);
    expect(newestAppDataReaders([two, one], want)).toBe(winner);
    expect(appDataReadersReplace(two, one)).toBe(winner === two);
    expect(appDataReadersReplace(one, one)).toBe(false);
    expect(appDataReadersReplace(one, list)).toBe(true);
    expect(appDataReadersReplace(list, one)).toBe(false);
  });

  it("settles on what was signed, so a server can't turn a tie around with the proof", () => {
    const [one, two] = [listFor(owner, [], 2), listFor(owner, [tablet], 2)];
    const [winner, loser] = appDataReadersReplace(one, two) ? [one, two] : [two, one];
    for (let i = 0; i < 20; i++) {
      const padded = { ...loser, proof: { ...loser.proof, pad: i } };
      expect(verifyAppDataReaders(padded, want)).toBe(true); // a reader skips fields it doesn't know
      expect(newestAppDataReaders([winner, padded], want)).toBe(winner);
      expect(appDataReadersReplace(padded, loser)).toBe(false);
    }
  });

  it("is never an item that the player signed, however a game fills its fields in", () => {
    const { proof: _proof, ...birth } = listFor(owner, [linkedTo(owner)], 9);
    const item = { unique: "01J00000000000000000000000", birth };
    const { sig } = signItemProvenance(item, accountMinter(owner.account));
    const proof = { type: "Ed25519", key: owner.account.did, sig };
    const forged = { ...birth, unique: item.unique, minter: owner.account.did, proof };
    expect(verifyAppDataReaders(forged, want)).toBe(false);
  });

  it("refuses more readers or servers than the wire takes", () => {
    const nine = Array.from({ length: 9 }, () => linkedTo(owner));
    expect(() => listFor(owner, nine)).toThrow("at most 8");
    const five = Array.from({ length: 5 }, (_, i) => `https://${i}.example`);
    expect(() => listFor(owner, [], 1, five)).toThrow("at most 4");
    expect(() => listFor(owner, [], 1, ["beacon.example"])).toThrow("origin");
  });

  it("says when a list is in a later format, which a writer must not seal around", () => {
    expect(isNewerAppData({ ...list, format: 2 })).toBe(true);
    expect(isNewerAppData(list)).toBe(false);
    expect(isNewerAppData({ type: "other", format: 2 })).toBe(false);
    expect(isNewerAppData(null)).toBe(false);
  });

  it("fits the wire with four of the longest origins", () => {
    const longest = Array.from({ length: 4 }, (_, i) => `https://${i}${"a".repeat(260)}`);
    const big = listFor(owner, [tablet], 1, longest);
    expect(appDataReadersSchema.safeParse(big).success).toBe(true);
    expect(openAppDataServers(tablet, big)).toEqual(longest);
  });
});

describe("a box", () => {
  const pair = encryptionKeyPair(createDevice().key.privateKey, "device-key");
  const context = ["save", "acct", "game", "main", 1];
  const entry = sealFor("reader", pair.publicKey, new Uint8Array(32).fill(7), context);

  it("opens only for the reader, the key and the document it was sealed for", () => {
    expect(openBox(entry, pair, context)).toEqual(new Uint8Array(32).fill(7));
    expect(() => openBox({ ...entry, for: "other" }, pair, context)).toThrow();
    expect(() => openBox(entry, pair, ["save", "acct", "game", "main", 2])).toThrow();
    const other = encryptionKeyPair(createDevice().key.privateKey, "device-key");
    expect(() => openBox(entry, other, context)).toThrow();
  });

  it("refuses a low-order key, whose shared secret anyone could compute", () => {
    const zero = "A".repeat(43);
    expect(() => sealFor("reader", zero, new Uint8Array(32), context)).toThrow();
    expect(() => openBox({ ...entry, from: zero }, pair, context)).toThrow();
  });

  it("gives an account and a device with the same seed different keys", () => {
    const seed = createDevice().key.privateKey;
    expect(encryptionKeyPair(seed, "account-key").publicKey).not.toBe(
      encryptionKeyPair(seed, "device-key").publicKey,
    );
  });
});

describe("the profile's app data entries", () => {
  const { account } = createWallet();
  const profile = (version: number, supersedes: ProfileDoc | null, appData?: object) =>
    buildProfile(account, {
      version,
      devices: [],
      supersedes,
      ...(appData ? { appData: appData as { game: string; servers: string[] | null } } : {}),
    });
  const v1 = profile(1, null, { game: GAME, servers: SERVERS });

  it("hides the game and the servers, and opens with the root", () => {
    expect(profileDocSchema.parse(v1)).toEqual(v1);
    expect(verifyProfile(JSON.parse(JSON.stringify(v1)))).toBe(true);
    const json = JSON.stringify(v1);
    expect(json).not.toContain(GAME);
    expect(json).not.toContain("a.example");
    expect(profileAppDataServers(account, v1, GAME)).toEqual(SERVERS);
    expect(profileAppDataServers(account, v1, "other")).toBeNull();
    const stranger = createAccount();
    expect(openProfileAppData(stranger, v1)).toEqual([]);
    expect(openProfileAppData(stranger, { ...v1, id: stranger.did })).toEqual([]);
  });

  it("gives entries one length, whatever they hold", () => {
    const short = profile(1, null, { game: "g", servers: [] });
    const length = (doc: ProfileDoc) => Object.values(doc.appData ?? {})[0]!.length;
    expect(length(short)).toBe(length(v1));
  });

  it("keeps every other game's entry when one game changes its own", () => {
    const v2 = profile(2, v1, { game: "second", servers: ["https://c.example"] });
    expect(openProfileAppData(account, v2)).toHaveLength(2);
    expect(profileAppDataServers(account, v2, GAME)).toEqual(SERVERS);
    const v3 = profile(3, v2, { game: GAME, servers: null });
    expect(profileAppDataServers(account, v3, GAME)).toBeNull();
    expect(profileAppDataServers(account, v3, "second")).toEqual(["https://c.example"]);
    // A build that says nothing about app data republishes the entries as they are.
    expect(profile(4, v3).appData).toEqual(v3.appData);
  });

  it("tells turned off apart from never chosen", () => {
    const off = profile(2, v1, { game: GAME, servers: [] });
    expect(profileAppDataServers(account, off, GAME)).toEqual([]);
    const none = profile(2, v1, { game: GAME, servers: null });
    expect(none).not.toHaveProperty("appData"); // the last entry takes the field with it
  });

  it("leaves an entry that already says the same as it is", () => {
    const again = profile(2, v1, { game: GAME, servers: SERVERS });
    expect(again.appData).toEqual(v1.appData);
    const changed = profile(2, v1, { game: GAME, servers: [...SERVERS].reverse() });
    expect(changed.appData).not.toEqual(v1.appData);
  });

  it("does not open an entry moved under another label", () => {
    const [entry] = Object.values(v1.appData!);
    const [other] = Object.keys(profile(1, null, { game: "other", servers: [] }).appData!);
    const moved = { id: account.did, appData: { [other!]: entry! } };
    expect(openProfileAppData(account, moved)).toEqual([]);
    expect(profileAppDataServers(account, moved, "other")).toBeNull();
  });

  it("gives way to a revocation when the profile is full, and the caller's own entry stays", () => {
    const appData = Object.fromEntries(
      Array.from({ length: 80 }, (_, i) => [`label-${i}`, "x".repeat(740)]),
    );
    const { proof: _p, ...body } = v1;
    const full = { ...body, appData };
    const sig = signUtf8(canonicalJson(full), account.root.privateKey);
    const held = { ...full, proof: { type: "Ed25519" as const, key: account.did, sig } };
    const revoked = Array.from({ length: 200 }, () => createDevice().did);
    const next = buildProfile(account, {
      version: 2,
      devices: [],
      revoked,
      supersedes: held,
      appData: { game: GAME, servers: SERVERS },
    });
    expect(profileBytes(next)).toBeLessThan(MAX_PROFILE_BYTES);
    expect(next.revoked).toHaveLength(200);
    expect(openProfileAppData(account, next)).toEqual([{ game: GAME, servers: SERVERS }]);
  });
});

describe("linking a game to an account in another app", () => {
  const owner = createWallet();
  const device = createDevice();
  const request = buildAppDataLink(device, { game: GAME, servers: SERVERS });

  /** The owner's app's half: authorize the device and sign a list that names it. */
  function approve(link: { device: string; key: string }, by: Wallet = owner) {
    const auth = authorizeDevice(by.account, link.device);
    const readers = buildAppDataReaders(by.account, {
      game: GAME,
      version: 1,
      readers: [{ device: link.device, key: link.key }],
      servers: SERVERS,
    });
    return appDataLinkText(buildAppDataLinkGrant(auth, readers));
  }

  it("goes there and back as text a URL can carry", () => {
    const sent = appDataLinkText(request);
    expect(sent).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(appDataLinkSchema.parse(request)).toEqual(request);
    const asked = readAppDataLink(` ${sent}\n`)!;
    expect(asked).toEqual(request);

    const accepted = acceptAppDataLinkGrant(device, GAME, approve(asked))!;
    expect(accepted.wallet.account.did).toBe(owner.account.did);
    expect(accepted.wallet.account).not.toHaveProperty("root");
    expect(accepted.servers).toEqual(SERVERS);
    const { header, body } = sealAppData(owner, {
      ...write,
      data: bytes("hello"),
      readers: accepted.readers,
    });
    expect(text(openAppData(accepted.wallet, header, body))).toBe("hello");
  });

  it("holds no private key in either direction", () => {
    const secrets = [device.key.privateKey, owner.account.root.privateKey];
    for (const sent of [appDataLinkText(request), approve(request)]) {
      const raw = atob(sent.replace(/-/g, "+").replace(/_/g, "/"));
      for (const secret of secrets) {
        expect(raw).not.toContain(btoa(String.fromCharCode(...secret)).slice(0, 40));
      }
    }
  });

  it("refuses a request whose key was swapped on the way", () => {
    const swapped = { ...request, key: appDataDeviceKey(createDevice()) };
    expect(readAppDataLink(appDataLinkText(swapped))).toBeNull();
  });

  it("refuses text that is not a request", () => {
    for (const bad of ["", "hello world", "e30", "x".repeat(40_000), approve(request)]) {
      expect(readAppDataLink(bad)).toBeNull();
    }
  });

  it("refuses an answer for another device or another game, or one that leaves the device out", () => {
    const other = createDevice();
    expect(acceptAppDataLinkGrant(other, GAME, approve(request))).toBeNull();
    expect(acceptAppDataLinkGrant(device, "other", approve(request))).toBeNull();
    const otherKey = { device: device.did, key: appDataDeviceKey(other) };
    expect(acceptAppDataLinkGrant(device, GAME, approve(otherKey))).toBeNull();
    expect(acceptAppDataLinkGrant(device, GAME, appDataLinkText(request))).toBeNull();
  });

  it("refuses an answer that mixes one account's authorization with another's list", () => {
    const evil = createWallet();
    const readers = buildAppDataReaders(evil.account, {
      game: GAME,
      version: 1,
      readers: [{ device: device.did, key: appDataDeviceKey(device) }],
      servers: SERVERS,
    }) satisfies AppDataReaders;
    const auth = authorizeDevice(owner.account, device.did);
    const mixed = appDataLinkText(buildAppDataLinkGrant(auth, readers));
    expect(acceptAppDataLinkGrant(device, GAME, mixed)).toBeNull();
  });
});

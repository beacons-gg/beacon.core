import {
  acceptAppDataLinkGrant,
  appDataDeviceKey,
  appDataLinkText,
  appDataRecordHash,
  appDataSeenNumber,
  authorizeDevice,
  buildAppDataDeletion,
  buildAppDataLink,
  buildProfile,
  createDevice,
  createWallet,
  newAppDataInstall,
  readAppDataLink,
  sealAppData,
  sha256Base64url,
  signUtf8,
  type LinkedWallet,
  type SealedAppData,
  type Wallet,
} from "@beaconsgg/identity";
import {
  canonicalJson,
  type AppDataHeader,
  type AppDataReaders,
  type AppDataSaveHeader,
  type ProfileDoc,
} from "@beaconsgg/protocol-types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fromBase64, toBase64 } from "../base64";
import { createClient } from "../client";
import {
  deck,
  FakeServer,
  GAME,
  memoryStore,
  networkOf,
  TestDevice,
  union,
  type Deck,
} from "./appDataServer";

let a: FakeServer;
let b: FakeServer;
let wallet: Wallet;
let profile: ProfileDoc;

/** A device of the same player: the phrase gives each phone its own device key. */
const sibling = (of: Wallet): Wallet => {
  const device = createDevice();
  return { account: of.account, device, auth: authorizeDevice(of.account, device.did) };
};
const phone = (as: LinkedWallet = sibling(wallet)) => {
  const device = new TestDevice(as, [a, b]);
  device.profile = profile;
  return device;
};
const publish = (doc: ProfileDoc) => {
  profile = doc;
  for (const s of [a, b]) s.profiles.set(doc.id, doc);
};
const profileOf = (change: Partial<Parameters<typeof buildProfile>[1]>) =>
  buildProfile(wallet.account, {
    devices: [],
    version: profile.version + 1,
    supersedes: profile,
    ...change,
  });
const revoke = (lost: TestDevice) => publish(profileOf({ revoked: [lost.wallet.device.did] }));
/** Both servers refuse the next write of every save they hold, for a minute. */
const useUpWrites = () => {
  for (const s of [a, b]) s.rows.forEach((r) => (r.nextWriteAt = "2026-12-10T10:01:00Z"));
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-10T10:00:00Z") });
  a = new FakeServer("a.example");
  b = new FakeServer("b.example");
  wallet = createWallet();
  profile = buildProfile(wallet.account, { devices: [] });
  publish(profile);
});
afterEach(() => {
  vi.useRealTimers();
});

/** What the device's store has of its own writes, beside what it remembers of the profile. */
const installRecord = (of: TestDevice) =>
  [...of.store.map].find(([key]) => !key.endsWith(".profile"))?.[1];
const later = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);
const held = (s: FakeServer) => s.header(wallet.account.did) as AppDataSaveHeader;
const outcomes = (result: { servers: { ok: boolean; error?: string }[] }) =>
  result.servers.map((s) => (s.ok ? "ok" : s.error));

describe("syncAppData: one device", () => {
  it("saves to every server, and a new phone reads it back", async () => {
    const one = phone();
    one.add("ace");
    const first = await one.sync();
    expect(first).toMatchObject({ status: "synced", changed: false, behind: false });
    expect(first.data).toEqual(deck("ace"));
    expect(outcomes(first)).toEqual(["ok", "ok"]);
    expect(first.servers[0]).toMatchObject({ tier: "hot", limits: a.limits });
    expect(held(a)).toEqual(held(b));
    expect(JSON.stringify([...a.rows.values()])).not.toContain("ace");

    const two = phone();
    const read = await two.sync();
    expect(read).toMatchObject({ status: "synced", changed: true, writerRevoked: false });
    expect(two.data).toEqual(deck("ace"));
    expect(two.merges).toEqual([]);
    expect(a.count("/appdata")).toBe(1);
  });

  it("writes nothing when nothing changed", async () => {
    const one = phone();
    one.add("ace");
    await one.sync();
    const { base } = one;
    const again = await one.sync();
    expect(again).toMatchObject({ status: "synced", changed: false });
    expect(one.base).toEqual(base);
    expect(a.count("/appdata")).toBe(1);
    expect(a.count("/appdata/fetch")).toBe(0);
  });

  it("reads the data once when nothing changed, however large it is", async () => {
    const one = phone();
    one.add("ace");
    await one.sync();
    const encode = vi.fn((d: unknown) => new TextEncoder().encode(JSON.stringify(d)));
    const decode = (bytes: Uint8Array) => JSON.parse(new TextDecoder().decode(bytes)) as never;
    expect(await one.sync({ codec: { encode, decode } })).toMatchObject({ status: "synced" });
    expect(encode).toHaveBeenCalledTimes(1);
  });

  it("numbers its own writes and raises the version", async () => {
    const one = phone();
    for (const card of ["ace", "two", "three"]) {
      one.add(card);
      await one.sync();
    }
    const header = held(a);
    expect(header.version).toBe(3);
    expect(header.seen).toEqual([[header.install, 3]]);
  });

  it("tells a new player apart from one whose server is silent", async () => {
    expect(await phone().sync()).toMatchObject({ status: "empty", data: null, base: null });
    b.down = true;
    expect(await phone().sync()).toMatchObject({ status: "unknown", data: null });
    a.down = true;
    expect(await phone().sync()).toMatchObject({ status: "unknown", data: null });
    const one = phone();
    one.add("ace");
    const offline = await one.sync();
    expect(offline).toMatchObject({ status: "unsaved", data: deck("ace"), base: null });
    expect(outcomes(offline)).toEqual(["unreachable", "unreachable"]);
  });

  it("brings a server that missed writes up to date without a merge", async () => {
    const one = phone();
    one.add("ace");
    await one.sync();
    b.down = true;
    one.add("two");
    expect(await one.sync()).toMatchObject({ status: "partial" });
    one.add("three");
    await one.sync();
    b.down = false;
    const writes = a.count("/appdata");
    expect(await one.sync()).toMatchObject({ status: "synced" });
    expect(held(b)).toEqual(held(a));
    expect(a.count("/appdata")).toBe(writes);

    // Another phone does the same for a save it didn't write.
    a.rows.clear();
    const two = phone();
    expect(await two.sync()).toMatchObject({ status: "synced", data: deck("ace", "two", "three") });
    expect(held(a)).toEqual(held(b));
    expect(one.merges.concat(two.merges)).toEqual([]);
  });

  it("recognizes its own write when the reply was lost", async () => {
    const one = phone();
    one.servers = [a.entry];
    one.add("ace");
    a.loseReply = true;
    const lost = await one.sync();
    expect(lost.status).toBe("unsaved");
    expect(outcomes(lost)).toEqual(["unreachable"]);
    expect(await one.sync()).toMatchObject({ status: "synced", data: deck("ace") });
    expect(a.count("/appdata")).toBe(1);

    one.add("two");
    a.loseReply = true;
    await one.sync();
    one.add("three");
    expect(await one.sync()).toMatchObject({ status: "synced" });
    expect(one.data).toEqual(deck("ace", "two", "three"));
  });

  it("runs two syncs of one save in turn", async () => {
    const one = phone();
    one.add("ace");
    const options = { local: deck("ace", "two") };
    const both = await Promise.all([one.sync(), one.sync({ ...options, base: null })]);
    expect(both.map((r) => r.status)).toEqual(["synced", "synced"]);
    expect(both[1].data).toEqual(deck("ace", "two"));
    expect(a.count("/appdata")).toBe(2);
    expect(held(a).seen[0]?.[1]).toBe(2);
  });

  it("publishes the profile to a server that has none, and not after a removal", async () => {
    a.profiles.clear();
    b.profiles.clear();
    b.removed.add(wallet.account.did);
    const one = phone();
    one.add("ace");
    const result = await one.sync();
    expect(outcomes(result)).toEqual(["ok", "profileRemoved"]);
    expect(a.profiles.has(wallet.account.did)).toBe(true);
    expect(b.profiles.size).toBe(0);

    a.profiles.clear();
    one.add("two");
    expect(outcomes(await one.sync({ profile: null }))[0]).toBe("unknownProfile");
  });

  it("says when every server holds less than this device has seen", async () => {
    const one = phone();
    one.add("ace");
    await one.sync();
    const old = new Map(a.rows);
    one.add("two");
    await one.sync();
    for (const s of [a, b]) {
      s.rows.clear();
      for (const [key, row] of old) s.rows.set(key, row);
    }
    const restored = await one.sync();
    expect(restored).toMatchObject({ status: "synced", behind: true, data: deck("ace", "two") });
    expect(one.merges).toEqual([]);
    expect(await phone().sync()).toMatchObject({ behind: false, data: deck("ace", "two") });
  });

  it("keeps a save with the codec and the hint the game gives", async () => {
    const one = phone();
    one.add("ace");
    const codec = {
      encode: (d: { cards: string[] }) => new TextEncoder().encode(d.cards.join()),
      decode: (bytes: Uint8Array) => deck(...new TextDecoder().decode(bytes).split(",")),
    };
    const handle = vi.spyOn(a, "handle");
    await one.sync({ codec, use: "archive" });
    const body = handle.mock.calls.find(([path]) => path === "/appdata")?.[1];
    expect(JSON.parse(body ?? "")).toMatchObject({ env: { params: { use: "archive" } } });
    const two = phone();
    expect((await two.sync({ codec })).data).toEqual(deck("ace"));
  });

  it("finds its revoked devices also when the profile lists a device that expired", async () => {
    const [one, lost] = [phone(), phone()];
    lost.add("late");
    await lost.sync();
    const browser = createDevice();
    const auth = authorizeDevice(wallet.account, browser.did, {
      issued: "2026-12-10T10:00:00Z",
      expires: "2026-12-11T10:00:00Z",
    });
    const devices = [{ did: browser.did, auth }];
    publish(profileOf({ devices, revoked: [lost.wallet.device.did] }));
    later(7 * 86_400);
    expect(await one.sync()).toMatchObject({ data: deck("late"), writerRevoked: true });
  });
});

describe("syncAppData: several devices", () => {
  /** Two phones that hold the same save. */
  async function pair() {
    const one = phone();
    one.add("ace");
    await one.sync();
    const two = phone();
    await two.sync();
    return [one, two] as const;
  }

  it("takes a newer save over without a merge when nothing changed here", async () => {
    const [one, two] = await pair();
    one.add("two");
    await one.sync();
    expect(await two.sync()).toMatchObject({ status: "synced", changed: true });
    expect(two.data).toEqual(deck("ace", "two"));
    expect(two.merges).toEqual([]);
  });

  it("merges when both changed, and the first device then takes the result over", async () => {
    const [one, two] = await pair();
    one.add("two");
    await one.sync();
    later(60);
    two.add("three");
    expect(await two.sync()).toMatchObject({ status: "synced", changed: true });
    expect(two.data).toEqual(deck("ace", "two", "three"));
    expect(two.merges).toEqual([
      {
        local: deck("ace", "three"),
        remote: deck("ace", "two"),
        savedAt: "2026-12-10T10:00:00.000Z",
        device: one.wallet.device.did,
        writerRevoked: false,
      },
    ]);
    await one.sync();
    expect(one.data).toEqual(two.data);
    expect(one.merges).toEqual([]);
  });

  it("merges saves that were written to different servers", async () => {
    const [one, two] = await pair();
    b.down = true;
    one.add("two");
    expect((await one.sync()).status).toBe("partial");
    [a.down, b.down] = [true, false];
    two.add("three");
    expect((await two.sync()).status).toBe("partial");
    a.down = false;
    expect(held(a).version).toBe(held(b).version);
    const three = phone();
    expect(await three.sync()).toMatchObject({ status: "synced" });
    expect(three.data).toEqual(deck("ace", "two", "three"));
    expect(three.merges).toHaveLength(1);
    expect(held(a)).toEqual(held(b));
    for (const device of [one, two]) {
      await device.sync();
      expect(device.data).toEqual(three.data);
      expect(device.merges).toEqual([]);
    }
  });

  it("starts again when another device writes first", async () => {
    const [one, two] = await pair();
    two.add("two");
    one.add("three");
    a.before = async (path) => {
      if (path !== "/appdata") return;
      a.before = undefined;
      await two.sync();
    };
    expect(await one.sync()).toMatchObject({ status: "synced" });
    expect(one.data).toEqual(deck("ace", "three", "two"));
    expect(held(a)).toEqual(held(b));
  });

  it("gives up after a few tries and loses nothing", async () => {
    const [one, two] = await pair();
    one.add("mine");
    one.servers = two.servers = [a.entry];
    let n = 0;
    let nested = false;
    a.before = async (path) => {
      if (path !== "/appdata" || nested) return;
      nested = true;
      two.add(`other${n++}`);
      await two.sync();
      nested = false;
    };
    const result = await one.sync();
    expect(result.status).toBe("unsaved");
    expect(outcomes(result)).toEqual(["stale"]);
    expect(n).toBe(4);
    a.before = undefined;
    expect(await one.sync()).toMatchObject({ status: "synced" });
    expect(one.data).toEqual(deck("ace", "mine", "other0", "other1", "other2", "other3"));
  });

  it("reads again when a save changes between the check and the download", async () => {
    const [one, two] = await pair();
    one.add("two");
    await one.sync();
    a.before = async (path) => {
      if (path !== "/appdata/fetch") return;
      a.before = undefined;
      one.add("three");
      await one.sync();
    };
    two.servers = [a.entry];
    expect(await two.sync()).toMatchObject({ status: "synced" });
    expect(two.data).toEqual(deck("ace", "three", "two"));
    expect(two.merges).toEqual([]);
  });

  it("merges the saves of a phone and its restored copy, which number their writes alike", async () => {
    const [one] = await pair();
    const copy = one.clone();
    one.add("two");
    copy.add("three");
    copy.servers = [b.entry];
    b.down = true;
    await one.sync();
    b.down = false;
    await copy.sync();
    expect(held(a).seen).toEqual(held(b).seen);
    expect(await one.sync()).toMatchObject({ status: "synced" });
    expect(one.data).toEqual(deck("ace", "three", "two"));
    copy.servers = one.servers;
    copy.add("four");
    await copy.sync();
    expect(copy.data).toEqual(deck("ace", "four", "three", "two"));
    // The copy saw a higher number of its own than it remembers, so it starts over under a new id.
    expect(held(a).install).not.toBe(held(b).seen[1]?.[0]);
  });

  it("claims nothing it lost when the app ended between the upload and storing the result", async () => {
    const [one, two] = [phone(), phone()];
    one.add("ace");
    await one.sync();
    const key = a.key(wallet.account.did, "main");
    const old = b.rows.get(key)!;
    await two.sync();
    two.add("king", "queen");
    await two.sync();
    one.add("jack");
    const before = { data: one.data, base: one.base };
    await one.sync(); // merges and uploads, and then the app ends
    Object.assign(one, before);

    a.down = true;
    b.rows.set(key, old); // the one server that answers holds an old save
    await one.sync();
    a.down = false;
    const all = deck("ace", "jack", "king", "queen");
    expect(await one.sync()).toMatchObject({ status: "synced", data: all });
    expect((await two.sync()).data).toEqual(all);
    expect((await phone().sync()).data).toEqual(all);
  });

  it("stores the number before anything is sent", async () => {
    const one = phone();
    one.add("ace");
    let stored: string | undefined;
    a.before = (path) => {
      if (path === "/appdata") stored = installRecord(one);
    };
    await one.sync();
    expect(JSON.parse(stored ?? "")).toEqual({ install: held(a).install, number: 1 });
  });

  it("never loses a card, whatever is down and whoever writes", async () => {
    for (let seed = 1; seed <= 4; seed++) {
      let state = seed;
      const roll = (n: number) => {
        state = (state * 48271) % 2147483647;
        return state % n;
      };
      const servers = [1, 2, 3].map((n) => new FakeServer(`s${n}.example`));
      for (const s of servers) s.profiles.set(profile.id, profile);
      const make = () => {
        const device = new TestDevice(sibling(wallet), servers);
        device.profile = profile;
        return device;
      };
      const devices = [make(), make(), make()];
      const cards: string[] = [];
      for (let step = 0; step < 25; step++) {
        for (const s of servers) {
          s.down = roll(3) === 0;
          s.loseReply = roll(6) === 0;
        }
        const device = devices[roll(devices.length)]!;
        if (roll(2) === 0) {
          cards.push(`card${step}`);
          device.add(`card${step}`);
        }
        if (roll(12) === 0 && devices.length < 5) devices.push(device.clone());
        await device.sync();
      }
      for (const s of servers) {
        s.down = false;
        s.loseReply = false;
      }
      for (let round = 0; round < 2; round++) {
        for (const device of devices) expect((await device.sync()).status).toBe("synced");
      }
      for (const device of devices) expect(device.data, `seed ${seed}`).toEqual(deck(...cards));
      const hashes = servers.map((s) => appDataRecordHash(held(s)));
      expect(new Set(hashes).size).toBe(1);
      const puts = servers.map((s) => s.count("/appdata"));
      for (const device of devices) await device.sync();
      expect(servers.map((s) => s.count("/appdata"))).toEqual(puts);
    }
  }, 30_000);
});

describe("syncAppData: what stops it", () => {
  it("writes nothing when the game's merge or codec throws", async () => {
    const one = phone();
    one.add("ace");
    await one.sync();
    const two = phone();
    two.add("two");
    const merge = () => Promise.reject(new Error("a card from a newer release"));
    await expect(two.sync({ merge })).rejects.toThrow("newer release");
    const codec = {
      encode: (d: unknown) => new TextEncoder().encode(JSON.stringify(d)),
      decode: () => {
        throw new Error("can't read this");
      },
    };
    await expect(two.sync({ codec })).rejects.toThrow("can't read this");
    expect(a.count("/appdata")).toBe(1);
    expect((await two.sync()).data).toEqual(deck("ace", "two")); // and the next one still works
  });

  it("refuses a base of another save, and merges when the base is damaged", async () => {
    const one = phone();
    one.add("ace");
    await one.sync();
    await expect(one.sync({ name: "other" })).rejects.toThrow(TypeError);
    const base = { ...one.base!, seen: "gone" } as never;
    expect(await one.sync({ base })).toMatchObject({ status: "synced", changed: false });
    expect(one.merges).toHaveLength(1);
    expect(await one.sync({ base: { ...one.base!, v: 2 } as never })).toMatchObject({
      status: "synced",
    });
  });

  it("waits out a write limit the server announced", async () => {
    a.writeEverySec = b.writeEverySec = 60;
    const one = phone();
    one.add("ace");
    await one.sync();
    one.add("two");
    const early = await one.sync();
    expect(early.status).toBe("unsaved");
    expect(early.servers[0]).toMatchObject({ error: "rateLimited", retryAfterSec: 60 });
    expect(a.count("/appdata")).toBe(1);

    later(61);
    expect((await one.sync()).status).toBe("synced");
    expect(held(a).seen[0]?.[1]).toBe(2); // waiting used no number

    b.writeEverySec = 0;
    b.rows.forEach((row) => (row.nextWriteAt = undefined));
    one.add("three");
    const half = await one.sync();
    expect(half.status).toBe("partial");
    expect(outcomes(half)).toEqual(["rateLimited", "ok"]);
    later(61);
    expect((await one.sync()).status).toBe("synced");
    expect(held(a)).toEqual(held(b));
  });

  it("keeps a merge that no server took, and doesn't ask for the merge again", async () => {
    a.writeEverySec = 60;
    const [one, two] = [phone(), phone()];
    one.servers = two.servers = [a.entry];
    one.add("ace");
    await one.sync();
    two.add("two");
    expect((await two.sync()).status).toBe("unsaved");
    expect(two.data).toEqual(deck("ace", "two"));
    expect(two.base).not.toBeNull();
    later(61);
    expect((await two.sync()).status).toBe("synced");
    expect(two.merges).toHaveLength(1);
    expect((await phone().sync()).data).toEqual(deck("ace", "two"));
  });

  it("remembers the newest write it merged, also by the install its data came from", async () => {
    const one = phone();
    one.add("ace");
    await one.sync();
    const two = phone();
    await two.sync();
    const { install } = held(a);
    two.add("two");
    for (const card of ["three", "four"]) {
      one.add(card);
      await one.sync();
    }
    a.writeEverySec = b.writeEverySec = 60;
    useUpWrites();
    expect((await two.sync()).status).toBe("unsaved");
    expect(appDataSeenNumber(two.base!.seen, install)).toBe(3);
    expect((await two.sync()).status).toBe("unsaved");
    expect(two.merges).toHaveLength(1);
    later(61);
    expect((await two.sync()).status).toBe("synced");
    expect(held(a).seen).toContainEqual([install, 3]);
  });

  it("doesn't send a save that is over a server's limit", async () => {
    b.limits = { ...b.limits, saveBytes: 10 };
    const one = phone();
    one.add("ace");
    const result = await one.sync();
    expect(result.status).toBe("partial");
    expect(outcomes(result)).toEqual(["ok", "tooLarge"]);
    expect(b.count("/appdata")).toBe(0);
    await expect(one.sync({ local: { cards: ["x".repeat(17_000_000)] } })).rejects.toMatchObject({
      name: "AppDataError",
      reason: "tooLarge",
    });
  });

  it("downloads nothing for a server that can't take the copy", async () => {
    const one = phone();
    a.limits = { ...a.limits, saveBytes: 10 };
    one.add("ace");
    expect(outcomes(await one.sync())).toEqual(["tooLarge", "ok"]);
    const { requests } = b;
    requests.length = 0;
    expect(outcomes(await one.sync())).toEqual(["tooLarge", "ok"]);
    expect(requests).toEqual(["/appdata/check"]);

    a.limits = b.limits;
    b.rows.forEach((row) => a.rows.set(a.key(wallet.account.did, "main"), { ...row }));
    b.down = true;
    one.add("two");
    await one.sync();
    b.down = false;
    useUpWrites();
    a.requests.length = 0;
    expect(outcomes(await one.sync())).toEqual(["ok", "rateLimited"]);
    expect(a.requests).toEqual(["/appdata/check"]);
  });

  it("ends when a server stops in the middle of a reply, and the next sync runs", async () => {
    const network = networkOf([a, b]);
    const stalled = { ok: true, status: 200, json: () => new Promise<never>(() => undefined) };
    const one = phone();
    const fetch: typeof network = (url, init) =>
      url.startsWith(b.origin) ? Promise.resolve(stalled) : network(url, init);
    const client = createClient({ fetch, game: GAME, timeoutMs: 50 });
    const { servers, store } = one;
    const input = { servers, wallet: one.wallet, name: "main", store, base: null, merge: union };
    const syncs = [1, 2].map(() => client.syncAppData({ ...input, local: deck("ace") }));
    const results = await Promise.all(syncs);
    expect(results.map(outcomes)).toEqual([
      ["ok", "unreachable"],
      ["ok", "unreachable"],
    ]);
  });

  it("says that a save may be on a server that was never verified", async () => {
    const one = phone();
    one.add("ace");
    one.servers = [b.entry];
    await one.sync();
    const two = phone();
    two.servers = [a.entry, { ...b.entry, verified: false }];
    expect(await two.sync()).toMatchObject({ status: "unknown", data: null });
  });

  it("sends nothing to a server that isn't verified under its own name", async () => {
    const one = phone();
    one.add("ace");
    one.servers = [
      { ...a.entry, verified: false },
      { ...b.entry, descriptor: a.entry.descriptor },
    ];
    const result = await one.sync();
    expect(result.status).toBe("unsaved");
    expect(outcomes(result)).toEqual(["unverified", "unverified"]);
    expect(a.requests.concat(b.requests)).toEqual([]);
  });

  it("leaves a server alone that holds something it can't verify", async () => {
    const one = phone();
    one.add("ace");
    await one.sync();
    const key = a.key(wallet.account.did, "main");
    const good = b.rows.get(key)!;
    a.rows.set(key, { ...good, header: { ...good.header, version: 99 } });
    one.add("two");
    const result = await one.sync();
    expect(outcomes(result)).toEqual(["badRecord", "ok"]);
    expect(held(a).version).toBe(99);
  });

  it("goes on when a reply holds what no record is made of", async () => {
    const one = phone();
    one.add("ace");
    await one.sync();
    const handle = a.handle.bind(a);
    /** A reply of `a` to `path` with a number in it that JSON reads as Infinity. */
    const spoil = (path: string, keys: readonly string[]) => {
      a.handle = async (at, body) => {
        const answer = await handle(at, body);
        if (at !== path) return answer;
        const json = structuredClone(await answer.json()) as Record<string, never>;
        let into: Record<string, unknown> = json;
        for (const key of keys) into = into[key] as Record<string, unknown>;
        into["extra"] = Infinity;
        return { ...answer, json: () => Promise.resolve(json) };
      };
    };
    spoil("/appdata/check", ["saves", "0", "header"]);
    expect(outcomes(await one.sync())).toEqual(["badRecord", "ok"]);
    spoil("/appdata/fetch", ["save", "header"]);
    expect(await phone().sync()).toMatchObject({ data: deck("ace") });

    a.handle = handle;
    a.before = async (path) => {
      if (path !== "/appdata") return;
      a.before = undefined;
      const two = phone();
      two.add("two");
      await two.sync();
    };
    one.add("three");
    spoil("/appdata", ["save", "header"]);
    expect(await one.sync()).toMatchObject({
      status: "synced",
      data: deck("ace", "three", "two"),
    });
    a.handle = handle;

    a.rows.clear();
    a.deletedAll.set(wallet.account.did, { type: "op" } as never);
    expect(outcomes(await one.sync())).toEqual(["badRecord", "ok"]);
    a.deletedAll.clear();
    a.readers.set(`${wallet.account.did} ${GAME}`, { version: 1, n: Infinity } as never);
    expect((await one.sync()).status).toBe("synced");
  });

  it("reads a damaged body from another server", async () => {
    const one = phone();
    one.add("ace");
    await one.sync();
    const key = a.key(wallet.account.did, "main");
    a.rows.set(key, { ...a.rows.get(key)!, data: btoa("rubbish") });
    const two = phone();
    const result = await two.sync();
    expect(result).toMatchObject({ status: "partial", data: deck("ace") });
    expect(outcomes(result)).toEqual(["badRecord", "ok"]);
    b.down = true;
    expect(await phone().sync()).toMatchObject({ status: "unknown", data: null });
  });

  it("leaves a newer app's save alone and goes on with the other servers", async () => {
    const one = phone();
    one.add("ace");
    await one.sync();
    const key = a.key(wallet.account.did, "main");
    const newer = { ...held(a), format: 2 } as unknown as AppDataHeader;
    a.rows.set(key, { header: newer });
    one.add("two");
    const result = await one.sync();
    expect(result.status).toBe("partial");
    expect(outcomes(result)).toEqual(["newer", "ok"]);
    expect(a.rows.get(key)?.header).toBe(newer);
    b.rows.set(key, { header: newer });
    expect(await one.sync()).toMatchObject({ status: "newer", data: deck("ace", "two") });
    b.rows.clear();
    expect(await phone().sync()).toMatchObject({ status: "newer", data: null });
  });

  it("passes a refusal on, and throws for a call that can't be made", async () => {
    const one = phone();
    one.add("ace");
    a.handle = () =>
      Promise.resolve({
        ok: false,
        status: 403,
        json: () => Promise.resolve({ ok: false, error: "notMember", message: "ask first" }),
      });
    const result = await one.sync();
    expect(result.servers[0]).toMatchObject({ error: "notMember", message: "ask first" });
    expect(await one.sync({ servers: [] })).toMatchObject({ status: "unsaved", servers: [] });
    const linked: LinkedWallet = { ...wallet, account: { did: wallet.account.did } };
    await expect(one.sync({ wallet: linked })).rejects.toMatchObject({ reason: "noAccountKey" });
  });
});

describe("deleteAppData", () => {
  it("reaches the player's other devices, and a server that was down", async () => {
    const [one, two] = [phone(), phone()];
    one.add("ace");
    await one.sync();
    await two.sync();
    b.down = true;
    const result = await one.delete();
    expect(result.ok).toBe(false);
    expect(outcomes(result)).toEqual(["ok", "unreachable"]);
    expect(held(a).deleted).toBe(true);
    b.down = false;
    expect(held(b).deleted).toBeUndefined();

    two.add("two"); // a change the other phone never saw goes with the save it was made to
    const there = await two.sync();
    expect(there).toMatchObject({ status: "deleted", data: null, base: null, changed: true });
    expect(held(b)).toEqual(held(a));
    expect(await two.sync()).toMatchObject({ status: "deleted", changed: false });
  });

  it("lets the player start again, and a phone that missed all of it follows", async () => {
    const [one, two, three] = [phone(), phone(), phone()];
    one.add("ace");
    await one.sync();
    await two.sync();
    await three.sync();
    await one.delete();
    Object.assign(one, { data: null, base: null });
    one.add("new");
    expect(await one.sync()).toMatchObject({ status: "synced", data: deck("new") });
    expect(await two.sync()).toMatchObject({ status: "synced", data: deck("new") });
    expect(two.merges).toEqual([]);

    // With a change of its own, the game decides.
    three.add("two");
    expect(await three.sync()).toMatchObject({ status: "synced" });
    expect(three.merges).toMatchObject([{ local: deck("ace", "two"), remote: deck("new") }]);
  });

  it("keeps a save the deletion didn't know about", async () => {
    const [one, two] = [phone(), phone()];
    one.add("ace");
    await one.sync();
    await two.sync();
    two.add("two");
    a.down = true;
    await two.sync(); // only b has it
    [a.down, b.down] = [false, true];
    await one.delete(); // only a has that
    b.down = false;
    expect(await two.sync()).toMatchObject({ status: "synced", data: deck("ace", "two") });
    expect(held(a)).toEqual(held(b));
    expect(await phone().sync()).toMatchObject({ status: "synced", data: deck("ace", "two") });
  });

  it("covers every save there is when it runs, whichever server is asked later", async () => {
    const [one, two] = [phone(), phone()];
    one.add("ace");
    await one.sync();
    await two.sync();
    b.down = true;
    await one.delete();
    [a.down, b.down] = [true, false];
    two.add("two");
    await two.sync();
    a.down = false;
    expect((await one.delete()).ok).toBe(true);
    expect(held(a)).toEqual(held(b));
    b.down = true;
    expect((await two.sync()).status).toBe("deleted");
    const writes = a.count("/appdata");
    expect((await one.delete()).ok).toBe(false);
    expect(a.count("/appdata")).toBe(writes); // already covered
  });

  it("tries again when another device writes first", async () => {
    const [one, two] = [phone(), phone()];
    one.add("ace");
    await one.sync();
    await two.sync();
    two.add("two");
    a.before = async (path) => {
      if (path !== "/appdata") return;
      a.before = undefined;
      await two.sync();
    };
    expect((await one.delete()).ok).toBe(true);
    expect((await two.sync()).status).toBe("deleted");
  });

  it("has nothing to do when there is nothing", async () => {
    expect((await phone().delete()).ok).toBe(true);
    expect(a.count("/appdata") + a.rows.size).toBe(0);
  });
});

describe("deleteAllAppData", () => {
  it("deletes every save on each server, and the other devices learn about it", async () => {
    const [one, two] = [phone(), phone()];
    one.add("ace");
    await one.sync();
    await two.sync();
    later(60);
    const { servers } = one;
    const result = await one.client.deleteAllAppData({ servers, wallet: one.wallet });
    expect(result).toEqual({
      ok: true,
      servers: servers.map(({ origin }) => ({ origin, ok: true })),
    });
    expect(a.rows.size).toBe(0);
    expect(await two.sync()).toMatchObject({ status: "deleted", data: null });

    two.add("new");
    expect(await two.sync()).toMatchObject({ status: "synced" });
    expect(await phone().sync()).toMatchObject({ data: deck("new") });
  });

  it("says nothing about the other servers", async () => {
    const one = phone();
    one.add("ace");
    await one.sync();
    later(60);
    await one.client.deleteAllAppData({ servers: [a.entry], wallet: one.wallet });
    expect(await one.sync()).toMatchObject({ status: "synced", data: deck("ace") });
    expect(held(a)).toEqual(held(b));
  });

  it("waits for a server that may still have the save, and brings nothing back", async () => {
    const [one, two] = [phone(), phone()];
    one.add("ace");
    await one.sync();
    await two.sync();
    later(60);
    await one.client.deleteAllAppData({ servers: one.servers, wallet: one.wallet });
    b.down = true;
    two.add("two");
    const { base } = two;
    expect(await two.sync()).toMatchObject({ status: "unsaved", data: deck("ace", "two") });
    expect(two.base).toEqual(base);
    expect(a.rows.size).toBe(0);
    expect(await phone().sync()).toMatchObject({ status: "unknown", data: null });
    b.down = false;
    expect(await two.sync()).toMatchObject({ status: "deleted", data: null });
    expect(await phone().sync()).toMatchObject({ status: "deleted", data: null });
  });

  it("keeps data that holds a save from after the deletion", async () => {
    const [one, two] = [phone(), phone()];
    one.servers = two.servers = [a.entry];
    one.add("ace");
    await one.sync();
    later(60);
    await two.client.deleteAllAppData({ servers: two.servers, wallet: two.wallet });
    const deletion = a.deletedAll.get(wallet.account.did)!;
    later(60);
    two.add("new");
    await two.sync();
    a.rows.forEach((row) => (row.nextWriteAt = "2026-12-10T10:10:00Z"));
    one.add("mine");
    expect((await one.sync()).status).toBe("unsaved"); // merged, and waits to be written

    a.rows.clear(); // the server lost the new save and still has the record of the deletion
    a.deletedAll.set(wallet.account.did, deletion);
    const result = await one.sync();
    expect(result).toMatchObject({ status: "synced", data: deck("ace", "mine", "new") });
  });

  it("ignores a record that names another host, and writes over it", async () => {
    const one = phone();
    one.add("ace");
    await one.sync();
    later(60);
    // As a server has it whose name changed, or one that passes another server's record off.
    await one.client.deleteAllAppData({ servers: [a.entry], wallet: one.wallet });
    b.rows.clear();
    const record = a.deletedAll.get(wallet.account.did)!;
    b.deletedAll.set(wallet.account.did, record);
    const servers = [b.entry];
    expect(await one.sync({ servers })).toMatchObject({ status: "synced", data: deck("ace") });

    b.rows.clear();
    b.deletedAll.set(wallet.account.did, { ...record, nonce: "changed" });
    const result = await one.sync({ servers });
    expect(result).toMatchObject({ status: "unsaved", data: deck("ace") });
    expect(outcomes(result)).toEqual(["badRecord"]);
  });

  it("reports a server that can't be asked", async () => {
    b.down = true;
    const one = phone();
    const servers = [{ ...a.entry, verified: false }, b.entry];
    const result = await one.client.deleteAllAppData({ servers, wallet: one.wallet });
    expect(outcomes(result)).toEqual(["unverified", "unreachable"]);
  });
});

/** Put a save by `from` in the hands of `servers`, with any claim a thief would sign. */
function plant(
  from: TestDevice,
  servers: FakeServer[],
  data: unknown,
  claims: Partial<Parameters<typeof sealAppData>[1]> = {},
): void {
  const { header, body } = sealAppData(from.wallet, {
    game: GAME,
    name: "main",
    version: 1000,
    seen: [[newAppDataInstall(), 1]],
    data: new TextEncoder().encode(JSON.stringify(data)),
    ...claims,
  });
  const key = a.key(wallet.account.did, "main");
  for (const s of servers) s.rows.set(key, { header, data: toBase64(body) });
}

describe("a revoked device", () => {
  it("has its save merged, marked and never believed", async () => {
    const [one, lost] = [phone(), phone()];
    one.add("ace");
    await one.sync();
    await lost.sync();
    lost.data = deck("forged"); // a thief dropped the real card and added one
    await lost.sync();
    revoke(lost);
    one.profile = profile;

    const result = await one.sync();
    expect(result).toMatchObject({ status: "synced", data: deck("ace", "forged") });
    expect(one.merges).toMatchObject([{ remote: deck("forged"), writerRevoked: true }]);
    const { install } = JSON.parse(installRecord(lost)!) as { install: string };
    expect(appDataSeenNumber(held(b).seen, install)).toBe(0);
    one.add("two");
    await one.sync();
    expect(one.merges).toHaveLength(1);
    expect(outcomes(await lost.sync())).toEqual(["deviceRevoked", "deviceRevoked"]);
  });

  it("is merged once, also while a server still has its save", async () => {
    const [one, lost] = [phone(), phone()];
    one.add("ace");
    await one.sync();
    await lost.sync();
    lost.add("late");
    await lost.sync();
    revoke(lost);
    one.profile = profile;
    b.writeEverySec = 60;
    b.rows.forEach((row) => (row.nextWriteAt = "2026-12-10T10:01:00Z"));
    expect((await one.sync()).status).toBe("partial");
    expect((await one.sync()).status).toBe("partial");
    expect(one.merges).toHaveLength(1);
    later(61);
    expect((await one.sync()).status).toBe("synced");
    expect(one.merges).toHaveLength(1);
  });

  it("can't delete a save", async () => {
    const [one, lost] = [phone(), phone()];
    one.add("ace");
    await one.sync();
    await lost.sync();
    await lost.delete();
    revoke(lost);
    one.profile = profile;
    expect(await one.sync()).toMatchObject({ status: "synced", data: deck("ace") });
    expect(held(a).deleted).toBeUndefined();
  });

  it("is named when its save is all there is", async () => {
    const lost = phone();
    lost.add("late");
    await lost.sync();
    revoke(lost);
    const one = phone();
    expect(await one.sync()).toMatchObject({
      status: "unsaved",
      data: deck("late"),
      base: null,
      changed: true,
      writerRevoked: true,
    });
    expect([held(a), held(b)].map((h) => h.device)).toEqual([
      lost.wallet.device.did,
      lost.wallet.device.did,
    ]);
    // Every other device hears the same until one of them has checked the save.
    expect(await phone().sync()).toMatchObject({ status: "unsaved", writerRevoked: true });
  });

  it("has its save checked by the merge once the game kept some of it", async () => {
    const lost = phone();
    lost.add("late", "forged");
    await lost.sync();
    revoke(lost);
    const one = phone();
    await one.sync();
    one.data = deck("late"); // what the game takes over
    const merge = vi.fn(({ local }: { local: unknown }) => local as ReturnType<typeof deck>);
    const result = await one.sync({ merge });
    expect(merge).toHaveBeenCalledOnce();
    expect(merge).toHaveBeenCalledWith(expect.objectContaining({ writerRevoked: true }));
    expect(result).toMatchObject({ status: "synced", data: deck("late"), writerRevoked: false });
    expect(held(a).device).toBe(one.wallet.device.did);
    expect(await phone().sync()).toMatchObject({ data: deck("late"), writerRevoked: false });
  });

  it("doesn't stand in for a save of the player's that another server has", async () => {
    const [two, lost] = [phone(), phone()];
    lost.servers = [a.entry];
    two.servers = [b.entry];
    lost.add("forged");
    two.add("ace");
    await lost.sync();
    await two.sync();
    revoke(lost);
    const result = await phone().sync();
    expect(result).toMatchObject({ status: "synced", writerRevoked: false });
    expect(result.data).toEqual(deck("ace", "forged"));
  });

  it("doesn't stand in for one that can't be read now", async () => {
    const [two, lost] = [phone(), phone()];
    lost.servers = [a.entry];
    two.servers = [b.entry];
    lost.add("forged");
    two.add("ace");
    await lost.sync();
    await two.sync();
    revoke(lost);
    b.before = (path) => {
      if (path === "/appdata/fetch") throw new TypeError("fetch failed");
    };
    const one = phone();
    const result = await one.sync();
    expect(result).toMatchObject({ status: "unknown", data: null, writerRevoked: false });
    expect(outcomes(result)).toEqual(["ok", "unreachable"]);
    b.before = undefined;
    expect(await one.sync()).toMatchObject({ status: "synced", data: deck("ace", "forged") });
  });

  it("is offered when the player's own save is damaged everywhere", async () => {
    const [two, lost] = [phone(), phone()];
    lost.servers = [a.entry];
    two.servers = [b.entry];
    lost.add("late");
    two.add("ace");
    await lost.sync();
    await two.sync();
    revoke(lost);
    b.rows.forEach((row) => (row.data = toBase64(new Uint8Array(9))));
    const result = await phone().sync();
    expect(result).toMatchObject({ status: "unsaved", data: deck("late"), writerRevoked: true });
    expect(outcomes(result)).toEqual(["ok", "badRecord"]);
  });

  it("is never merged with another one before the game saw it", async () => {
    const [lost, stolen] = [phone(), phone()];
    plant(lost, [a], deck("late"), { version: 2 });
    plant(stolen, [b], deck("forged"), { version: 1 });
    publish(profileOf({ revoked: [lost, stolen].map((d) => d.wallet.device.did) }));
    const one = phone();
    const result = await one.sync();
    expect(result).toMatchObject({ status: "unsaved", data: deck("late"), writerRevoked: true });
    expect(one.merges).toEqual([]);
    expect(await one.sync()).toMatchObject({ status: "synced" });
    expect(one.merges.map((m) => m.writerRevoked)).toEqual([true, true]);
  });

  it("stays revoked for a new phone, though no data came with the memory of it", async () => {
    const before = profile;
    const lost = phone();
    lost.add("forged");
    await lost.sync();
    revoke(lost);
    const one = phone();
    one.profile = null; // it has only the recovery phrase
    const first = await one.sync();
    expect(first).toMatchObject({ status: "unsaved", writerRevoked: true, base: null });

    a.down = true;
    b.profiles.set(before.id, before);
    one.data = deck("new");
    await one.sync();
    expect(one.merges).toMatchObject([{ remote: deck("forged"), writerRevoked: true }]);
  });

  it("leaves its save to the player after a deletion that doesn't cover it", async () => {
    const [one, lost] = [phone(), phone()];
    one.servers = [a.entry];
    one.add("ace");
    await one.sync();
    const two = one.clone();
    plant(lost, [b], deck("forged"));
    revoke(lost);
    await one.delete();
    two.servers = [a.entry, b.entry];
    const asked = await two.sync();
    expect(asked).toMatchObject({
      status: "unsaved",
      data: deck("forged"),
      base: null, // the old one would clear the player's answer again
      writerRevoked: true,
    });

    expect((await two.delete()).ok).toBe(true); // the player wants none of it
    expect(await phone().sync()).toMatchObject({ status: "deleted", data: null });
  });

  it("leaves behind a save that the others seal again for a server that missed it", async () => {
    const [one, lost] = [phone(), phone()];
    lost.add("ace");
    await lost.sync();
    await one.sync();
    revoke(lost);
    b.rows.clear();
    expect(await one.sync()).toMatchObject({ status: "synced", changed: false });
    expect(held(a)).toEqual(held(b));
    expect(held(a).device).toBe(one.wallet.device.did);
    expect(one.merges).toEqual([]);
  });

  it("doesn't hide that every server is behind", async () => {
    const [one, lost] = [phone(), phone()];
    one.add("ace");
    await one.sync();
    one.add("two");
    await one.sync();
    revoke(lost);
    plant(lost, [a, b], deck("late")); // at version 1000, in place of the newest save
    expect((await one.sync()).behind).toBe(true);
  });

  it("stays revoked when a server serves the profile from before", async () => {
    const [one, lost] = [phone(), phone()];
    one.profile = null; // the game keeps no profile of its own
    one.add("ace", "two");
    await one.sync();
    const before = profile;
    const { install } = held(a);
    revoke(lost);
    await one.sync(); // learns about the revocation here

    a.down = true;
    b.profiles.set(before.id, before);
    const claims = { seen: [[newAppDataInstall(), 1] as const, [install, 9] as const] };
    plant(lost, [b], deck("forged"), claims as never);
    const result = await one.sync();
    expect(result.data).toEqual(deck("ace", "forged", "two"));
    expect(one.merges).toMatchObject([{ remote: deck("forged"), writerRevoked: true }]);
    expect(result.listed).toBeNull(); // an old profile says nothing about the servers of today

    // The old copy is not handed on to a server that has none either.
    a.down = false;
    a.profiles.clear();
    one.add("three");
    expect(outcomes(await one.sync())).toEqual(["unknownProfile", "ok"]);
    expect(a.profiles.size).toBe(0);
    publish(profile);
    expect((await one.sync()).status).toBe("synced");
  });

  describe("that left a save nobody can read", () => {
    /** The same for a save whose sealed bytes don't open. */
    const replant = (from: TestDevice, change: (save: SealedAppData) => SealedAppData) => {
      plant(from, [a, b], "no deck");
      const key = a.key(wallet.account.did, "main");
      const { header, data } = a.rows.get(key)!;
      const body = fromBase64(data!);
      const changed = change({ header: header as AppDataSaveHeader, body });
      const row = { header: changed.header, data: toBase64(changed.body) };
      for (const s of [a, b]) s.rows.set(key, row);
    };
    /** Read a deck, and throw for anything else, as a game's own codec does. */
    const codec = {
      encode: (d: Deck) => new TextEncoder().encode(JSON.stringify(d)),
      decode: (bytes: Uint8Array) => {
        const read = JSON.parse(new TextDecoder().decode(bytes)) as Deck;
        if (!Array.isArray(read.cards)) throw new Error("not a deck");
        return read;
      },
    };
    /** Sign a changed header again, as a thief who holds the device key can. */
    const resign = (from: TestDevice, header: AppDataSaveHeader, change: object) => {
      const { sig: _sig, ...body } = { ...header, ...change };
      const sig = signUtf8(canonicalJson(body), from.wallet.device.key.privateKey);
      return { ...body, sig } as AppDataSaveHeader;
    };

    it.each<[string, (from: TestDevice, save: SealedAppData) => SealedAppData]>([
      ["the game can't decode", (_, save) => save],
      [
        "has a key that doesn't open",
        (from, { header, body }) => {
          const keys = [{ ...header.keys[0]!, from: appDataDeviceKey(createDevice()) }];
          return { header: resign(from, header, { keys }), body };
        },
      ],
      [
        "doesn't decrypt",
        (from, { header }) => {
          const body = new Uint8Array(64);
          const hash = sha256Base64url(body);
          return { header: resign(from, header, { hash, size: body.length }), body };
        },
      ],
    ])("stops at one that %s, until the player goes on without it", async (_, change) => {
      const [one, lost] = [phone(), phone()];
      one.add("ace");
      await one.sync();
      revoke(lost);
      replant(lost, (save) => change(lost, save));
      const writes = a.count("/appdata");

      const stopped = await one.sync({ codec });
      expect(stopped).toMatchObject({ status: "unreadable", data: deck("ace") });
      expect(stopped.writerRevoked).toBe(true);
      expect(await phone().sync({ codec })).toMatchObject({ status: "unreadable", data: null });
      expect(a.count("/appdata")).toBe(writes);

      const fresh = await phone().sync({ codec, skipUnreadable: true });
      expect(fresh).toMatchObject({ status: "empty", data: null, writerRevoked: false });
      const result = await one.sync({ codec, skipUnreadable: true });
      expect(result).toMatchObject({ status: "synced", data: deck("ace"), changed: false });
      expect(held(b).device).toBe(one.wallet.device.did);
      expect((await one.sync()).status).toBe("synced");
      expect(one.merges).toEqual([]);
      expect((await phone().sync()).data).toEqual(deck("ace"));
    });

    it("is not asked about it again when a server still has it", async () => {
      const [one, lost] = [phone(), phone()];
      one.add("ace");
      await one.sync();
      revoke(lost);
      plant(lost, [a, b], "no deck");
      a.writeEverySec = b.writeEverySec = 60;
      useUpWrites();
      expect((await one.sync({ codec, skipUnreadable: true })).status).toBe("unsaved");
      expect((await one.sync({ codec })).status).toBe("unsaved");
      later(61);
      expect((await one.sync({ codec })).status).toBe("synced");
    });

    it("doesn't take the saves along that can be read", async () => {
      const [one, lost] = [phone(), phone()];
      one.add("ace");
      await one.sync();
      await lost.sync();
      lost.add("late");
      await lost.sync();
      revoke(lost);
      plant(lost, [b], "no deck");
      expect((await one.sync({ codec })).status).toBe("unreadable");
      const result = await one.sync({ codec, skipUnreadable: true });
      expect(result).toMatchObject({ status: "synced", data: deck("ace", "late") });
      expect(one.merges).toMatchObject([{ remote: deck("ace", "late"), writerRevoked: true }]);
    });
  });
});

describe("linked devices", () => {
  /** Link a new device to the phone's account, as two apps would. */
  async function link(
    one: TestDevice,
    servers = one.servers,
    newest: AppDataReaders | null = null, // the list the app remembers
  ) {
    const device = createDevice();
    const request = appDataLinkText(buildAppDataLink(device, { game: GAME }));
    const approved = await one.client.approveAppDataLink({
      wallet: one.wallet as Wallet,
      link: readAppDataLink(request)!,
      servers,
      profile,
      readers: newest,
    });
    const accepted = acceptAppDataLinkGrant(device, GAME, approved.text)!;
    const linked = phone(accepted.wallet);
    return { approved, accepted, linked, readers: accepted.readers };
  }

  it("reads and writes the save of the account it was linked to", async () => {
    const one = phone();
    one.add("ace");
    await one.sync();
    const { approved, accepted, linked, readers } = await link(one);
    expect(approved.ok).toBe(true);
    expect(accepted.servers).toEqual([a.origin, b.origin]);

    expect(await linked.sync({ readers })).toMatchObject({ status: "synced", data: deck("ace") });
    linked.add("two");
    const written = await linked.sync(); // the base remembers the list
    expect(written).toMatchObject({ status: "synced", listed: [a.origin, b.origin] });
    expect(await one.sync()).toMatchObject({ status: "synced", data: deck("ace", "two") });
    expect(one.merges.concat(linked.merges)).toEqual([]);

    one.add("three");
    await one.sync();
    expect(held(a).keys.map((k) => k.for)).toEqual(["account", linked.wallet.device.did]);
    expect((await linked.sync()).data).toEqual(deck("ace", "three", "two"));
  });

  it("gets every save sealed again when it is added, also ones that differ", async () => {
    const [one, two] = [phone(), phone()];
    one.add("ace");
    await one.sync();
    await two.sync();
    b.down = true;
    one.add("two");
    await one.sync();
    [a.down, b.down] = [true, false];
    two.add("three");
    await two.sync();
    a.down = false;
    const { linked, readers } = await link(one);
    expect(await linked.sync({ readers })).toMatchObject({ status: "synced" });
    expect(linked.data).toEqual(deck("ace", "three", "two"));
    expect(linked.merges).toHaveLength(1);
    for (const device of [one, two]) {
      await device.sync();
      expect(device.data).toEqual(linked.data);
    }
  });

  it("waits for a save it can't open, and the next writer seals one for it", async () => {
    const one = phone();
    one.add("ace");
    await one.sync();
    a.writeEverySec = b.writeEverySec = 60;
    useUpWrites();
    const { approved, linked, readers } = await link(one);
    expect(approved.ok).toBe(false);
    expect(outcomes(approved)).toEqual(["rateLimited", "rateLimited"]);
    linked.add("two");
    expect(await linked.sync({ readers })).toMatchObject({ status: "unreadable" });
    later(61);
    expect(await one.sync()).toMatchObject({ status: "synced", changed: false });
    expect(await linked.sync({ readers, base: null })).toMatchObject({ data: deck("ace", "two") });
  });

  it("follows the game to new servers, and is told when it is taken off", async () => {
    const one = phone();
    one.add("ace");
    one.servers = [a.entry];
    await one.sync();
    const { linked, readers } = await link(one);
    linked.servers = [a.entry];
    await linked.sync({ readers });

    const update = await one.client.updateAppDataReaders({
      wallet: one.wallet as Wallet,
      servers: [b.entry],
      formerServers: [a.entry],
    });
    expect(update).toMatchObject({ ok: true, readers: { version: 2 } });
    expect(await linked.sync()).toMatchObject({ listed: [b.origin] });

    const remove = [linked.wallet.device.did];
    const wallet = one.wallet as Wallet;
    const removed = await one.client.updateAppDataReaders({
      wallet,
      servers: [a.entry],
      remove,
    });
    expect(removed.readers?.readers).toEqual([]);
    linked.add("two");
    expect(await linked.sync()).toMatchObject({ status: "unlinked", data: deck("ace", "two") });
    one.add("three");
    await one.sync();
    expect(held(a).keys.map((k) => k.for)).toEqual(["account"]);
  });

  it("is refused once the profile revokes it, and can't be linked again", async () => {
    const one = phone();
    one.add("ace");
    await one.sync();
    const { linked, readers } = await link(one);
    revoke(linked);
    one.profile = linked.profile = profile;
    expect((await linked.sync({ readers })).status).toBe("unlinked");
    one.add("two");
    await one.sync();
    expect(held(a).keys).toHaveLength(1); // the list still names it

    const request = buildAppDataLink(linked.wallet.device, { game: GAME });
    const approval = { wallet: one.wallet as Wallet, link: request, servers: one.servers };
    await expect(one.client.approveAppDataLink(approval)).rejects.toThrow("revoked");
  });

  it("opens the save of the linked device it replaces, and the game hears whose it was", async () => {
    const one = phone();
    const { linked: lost, readers: first } = await link(one);
    lost.add("ace");
    await lost.sync({ readers: first });
    revoke(lost);

    const { approved, linked, readers } = await link(one);
    expect(approved.ok).toBe(true);
    expect(readers.readers.map((r) => r.device)).toEqual([linked.wallet.device.did]);
    expect(held(a)).toEqual(held(b));
    expect(held(a)).toMatchObject({
      device: one.wallet.device.did,
      writers: [lost.wallet.device.did],
      seen: [[held(a).install, 1]], // nothing the lost device claimed
    });
    b.readers.clear();
    const result = await linked.sync({ readers });
    expect(result).toMatchObject({ status: "unsaved", data: deck("ace"), writerRevoked: true });
    expect(held(a)).toHaveProperty("writers");
    expect([...b.readers.values()]).toEqual([readers]); // the list still went to the server without
    expect((await linked.sync()).status).toBe("synced");
    expect(held(a)).not.toHaveProperty("writers");
  });

  it("has no say in what a deletion covers once it is revoked", async () => {
    const [one, two] = [phone(), phone()];
    one.add("ace");
    await one.sync();
    await two.sync();
    two.add("king");
    await two.sync();
    const { install } = held(a); // of the second phone
    const { linked: lost, readers } = await link(one);
    const others = held(a).seen.filter(([id]) => id !== install);
    const seen = [[newAppDataInstall(), 1], [install, 9], ...others] as never;
    plant(lost, [a], deck("forged"), { seen, readers });
    b.rows.clear();
    await link(one); // seals it again, with what it claims
    expect(appDataSeenNumber(held(a).seen, install)).toBe(9);

    revoke(lost);
    one.profile = two.profile = profile;
    expect((await one.delete()).ok).toBe(true);
    expect(appDataSeenNumber(held(a).seen, install)).toBe(0);
  });

  it("stays the writer of a save that was sealed again, whoever it names", async () => {
    const [one, two] = [phone(), phone()];
    one.add("ace");
    await one.sync();
    await two.sync();
    const { linked: lost, readers } = await link(one);
    // A server keeps a save by the lost device that puts the blame on a good one.
    const seen = [[newAppDataInstall(), 1], ...held(a).seen] as never;
    plant(lost, [a], deck("forged"), { seen, readers, writers: [two.wallet.device.did] });
    b.rows.clear();
    await link(one); // seals it again, before anyone knows
    expect(held(a).device).toBe(one.wallet.device.did);

    revoke(lost);
    two.profile = profile;
    const result = await two.sync();
    expect(result).toMatchObject({ status: "synced", data: deck("ace", "forged") });
    const { did } = lost.wallet.device;
    expect(two.merges).toMatchObject([
      { remote: deck("forged"), writerRevoked: true, device: did },
    ]);
  });

  it("is not merged with later when a save only waited to be sealed again", async () => {
    const [one, two] = [phone(), phone()];
    one.add("ace", "two");
    await one.sync();
    await two.sync();
    a.writeEverySec = b.writeEverySec = 60;
    useUpWrites();
    await link(one);
    const waited = await one.sync();
    expect(waited).toMatchObject({ status: "partial", changed: false });
    expect(outcomes(waited)).toEqual(["rateLimited", "rateLimited"]);
    const three = phone();
    expect(await three.sync()).toMatchObject({ status: "partial", data: deck("ace", "two") });

    later(61);
    two.data = deck("ace"); // the player gave a card away
    await two.sync();
    for (const device of [one, three]) {
      expect(await device.sync()).toMatchObject({ status: "synced", data: deck("ace") });
      expect(device.merges).toEqual([]);
    }
  });

  it("gets a save that changes while it is linked, and hears when one stays closed", async () => {
    const [one, two] = [phone(), phone()];
    one.add("ace");
    await one.sync();
    await two.sync();
    const install = newAppDataInstall();
    /** Another device's write that doesn't know the new reader. */
    const write = (number: number) => {
      const { header, body } = sealAppData(two.wallet, {
        game: GAME,
        name: "main",
        version: 5 + number,
        seen: [[install, number], ...held(a).seen.filter(([id]) => id !== install)],
        data: new TextEncoder().encode(JSON.stringify(deck("ace", `n${number}`))),
      });
      a.rows.set(a.key(wallet.account.did, "main"), { header, data: toBase64(body) });
    };
    let number = 0;
    a.before = (path) => {
      if (path === "/appdata" && number === 0) write(++number);
    };
    const { approved, linked } = await link(one);
    expect(approved.ok).toBe(true);
    expect(held(a).keys.map((k) => k.for)).toContain(linked.wallet.device.did);

    a.before = (path) => {
      if (path === "/appdata") write(++number);
    };
    const late = await link(one);
    expect(outcomes(late.approved)).toEqual(["notSealed", "ok"]);
    expect(late.approved.ok).toBe(false);
  });

  it("leaves a save cold that the game keeps cold", async () => {
    const one = phone();
    one.add("ace");
    await one.sync({ use: "archive" });
    await link(one);
    const { tier } = (await one.sync({ use: "archive" })).servers[0]!;
    expect(tier).toBe("cold");
    expect(a.count("/appdata")).toBe(2);
  });

  describe("when two devices signed a list of the same version", () => {
    const list = (s: FakeServer) => s.readers.get(`${wallet.account.did} ${GAME}`)!;
    /** Link a device on both servers, and then one on each while the other is down. */
    const tie = async (one: TestDevice) => {
      const first = await link(one);
      const linked = [first.linked];
      for (const down of [a, b]) {
        [a.down, b.down] = [down === a, down === b];
        linked.push((await link(one, one.servers, first.readers)).linked);
      }
      [a.down, b.down] = [false, false];
      expect([list(a).version, list(b).version]).toEqual([2, 2]);
      expect(list(a)).not.toEqual(list(b));
      return linked.map((d) => d.wallet.device.did).sort();
    };

    it("settles every server on one of them", async () => {
      const one = phone();
      await tie(one);
      one.add("ace");
      await one.sync();
      expect(list(a)).toEqual(list(b));
      expect(held(a).keys).toHaveLength(3);
    });

    it("keeps the devices of both in the next one", async () => {
      const one = phone();
      const ids = await tie(one);
      const input = { wallet: one.wallet as Wallet, servers: one.servers };
      const { readers } = await one.client.updateAppDataReaders(input);
      expect(readers?.version).toBe(3);
      expect(readers?.readers.map((r) => r.device).sort()).toEqual(ids);
    });
  });

  it("never starts a second list while a server may hold the first", async () => {
    const one = phone();
    const { linked } = await link(one, [a.entry]);
    a.down = true;
    await expect(link(one)).rejects.toThrow("https://a.example didn't answer");
    expect(b.readers.size).toBe(0);
    a.down = false;
    const { readers } = await link(one);
    expect(readers.readers[0]?.device).toBe(linked.wallet.device.did);
    expect(readers).toMatchObject({ version: 2, readers: { length: 2 } });
  });

  it("changes no list while a server may hold a newer one, unless the app has the newest", async () => {
    const one = phone();
    const { linked: first } = await link(one);
    a.down = true;
    const { readers } = await one.client.updateAppDataReaders({
      wallet: one.wallet as Wallet,
      servers: one.servers,
      remove: [first.wallet.device.did],
      readers: [...b.readers.values()][0]!,
    });
    expect(readers).toMatchObject({ version: 2, readers: [] });
    [a.down, b.down] = [false, true];
    await expect(link(one)).rejects.toThrow("https://b.example didn't answer");
    expect([...a.readers.values()][0]?.version).toBe(1);

    const device = createDevice();
    const approved = await one.client.approveAppDataLink({
      wallet: one.wallet as Wallet,
      link: buildAppDataLink(device, { game: GAME }),
      servers: one.servers,
      readers,
    });
    expect(approved.readers).toMatchObject({ version: 3, readers: [{ device: device.did }] });
  });

  it("is never approved without a server to find the save on", async () => {
    await expect(link(phone(), [])).rejects.toThrow("at least one app data server");
  });

  it("needs no list without linked devices, and leaves a newer app's list alone", async () => {
    const one = phone();
    const input = { wallet: one.wallet as Wallet, servers: one.servers };
    expect(await one.client.updateAppDataReaders(input)).toMatchObject({ readers: null, ok: true });
    expect(a.readers.size).toBe(0);
    b.down = true;
    expect(await one.client.updateAppDataReaders(input)).toMatchObject({
      readers: null,
      ok: false,
    });
    b.down = false;
    a.readers.set(`${wallet.account.did} ${GAME}`, { type: "appDataReaders", format: 2 } as never);
    await expect(one.client.updateAppDataReaders(input)).rejects.toThrow("newer app");
    one.add("ace");
    expect(outcomes(await one.sync())).toEqual(["newer", "ok"]);
  });

  it("spreads the newest list to a server that missed it", async () => {
    const one = phone();
    one.add("ace");
    await one.sync();
    const { readers } = await link(one, [a.entry]);
    expect(b.readers.size).toBe(0);
    await one.sync();
    expect([...b.readers.values()]).toEqual([readers]);
  });
});

describe("the servers the account names", () => {
  it("reads them from the profile at every sync", async () => {
    const one = phone();
    one.add("ace");
    expect((await one.sync()).listed).toBeNull();
    const servers = [b.origin];
    publish(profileOf({ appData: { game: GAME, servers } }));
    expect((await one.sync()).listed).toEqual(servers);
  });
});

describe("a device whose authorization ran out", () => {
  it("can't replace what was saved since with a save it dates back", async () => {
    const device = createDevice();
    const auth = authorizeDevice(wallet.account, device.did, {
      issued: "2026-12-10T10:00:00Z",
      expires: "2026-12-11T10:00:00Z",
    });
    const leaked = phone({ account: wallet.account, device, auth } as Wallet);
    const one = phone();
    one.add("ace");
    await one.sync();
    vi.setSystemTime(new Date("2027-06-10T10:00:00Z"));
    one.add("king");
    await one.sync();
    const seen = [[newAppDataInstall(), 1], ...held(a).seen] as never;
    plant(leaked, [a], deck("forged"), { seen, savedAt: "2026-12-11T09:00:00Z" });
    const all = deck("ace", "forged", "king");
    expect(await one.sync()).toMatchObject({ status: "synced", data: all });
    expect(one.merges).toHaveLength(1);
  });
});

describe("another game's saves", () => {
  it("are out of reach without naming the game, and separate when named", async () => {
    const one = phone();
    one.add("ace");
    await one.sync();
    const options = { game: "other", local: null, base: null, store: memoryStore() };
    expect((await one.sync(options)).status).toBe("empty");
    const client = createClient({ fetch: networkOf([a, b]) });
    const input = { servers: one.servers, wallet, name: "main", store: memoryStore() };
    const call = client.syncAppData({ ...input, local: deck("x"), base: null, merge: union });
    await expect(call).rejects.toThrow("needs a game");
  });

  it("ignores a deletion that was signed for another save", async () => {
    const one = phone();
    one.add("ace");
    await one.sync();
    const other = buildAppDataDeletion(wallet, {
      game: GAME,
      name: "other",
      version: 9,
      seen: held(a).seen,
      savedAt: new Date().toISOString(),
    });
    const key = a.key(wallet.account.did, "main");
    a.rows.set(key, { header: { ...other, name: "main" } });
    expect(outcomes(await one.sync())).toEqual(["badRecord", "ok"]);
  });
});

import {
  authorizeDevice,
  buildProfile,
  createDevice,
  createWallet,
  openProfileAppData,
  profileAppDataServers,
  verifyProfile,
  type Wallet,
} from "@beaconsgg/identity";
import type { ProfileDoc } from "@beaconsgg/protocol-types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createClient } from "../client";
import type { ProfileUpdate, ProfileUpdateResult } from "../profileUpdate";
import type { WireFetch } from "../transport";
import { FakeServer, networkOf } from "./appDataServer";
import { reply } from "./fixtures";

let a: FakeServer;
let b: FakeServer;
let c: FakeServer;
let wallet: Wallet;
let first: ProfileDoc;

/** A device of the player's, as a profile lists it. */
const device = (expires?: string) => {
  const { did } = createDevice();
  return { did, auth: authorizeDevice(wallet.account, did, expires ? { expires } : {}) };
};
const did = () => wallet.account.did;
const on = (server: FakeServer) => server.profiles.get(did())!;
/** Puts a profile on servers as another device of the player would. */
const publish = (change: Partial<Parameters<typeof buildProfile>[1]>, ...servers: FakeServer[]) => {
  const doc = buildProfile(wallet.account, { devices: [], ...change });
  for (const s of servers) s.profiles.set(doc.id, doc);
  return doc;
};
/** The client's requests, which a test can answer in place of the server. */
let intercept: ((url: URL, method: string) => Promise<ReturnType<typeof reply> | undefined>) | null;
const update = (change: Partial<ProfileUpdate> = {}): Promise<ProfileUpdateResult> => {
  const network = networkOf([a, b, c]);
  const fetch: WireFetch = async (url, init) =>
    (await intercept?.(new URL(url), init.method ?? "GET")) ?? network(url, init);
  return createClient({ fetch }).updateProfile({
    wallet,
    origins: [a.origin, b.origin],
    ...change,
  });
};
const outcomes = ({ servers }: ProfileUpdateResult) =>
  servers.map((s) => `${new URL(s.origin).host} ${s.error ?? "ok"}`);

beforeEach(() => {
  [a, b, c] = ["a.example", "b.example", "c.example"].map((h) => new FakeServer(h)) as [
    FakeServer,
    FakeServer,
    FakeServer,
  ];
  wallet = createWallet();
  intercept = null;
  first = publish({ version: 5, displayName: "Alex", avatar: "emoji:🦊" }, a, b);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("updateProfile", () => {
  it("takes an origin with a slash at the end for the same server", async () => {
    const result = await update({
      origins: [`${a.origin}/`, b.origin],
      appData: { game: "example", servers: [a.origin] },
    });
    expect(outcomes(result)).toEqual(["a.example ok", "b.example ok"]);
    expect(on(a).version).toBe(6);
  });

  it("fails without a server, so the change isn't lost", async () => {
    const result = await update({ origins: [], displayName: "Zoe", profile: first });
    expect(result).toEqual({ status: "failed", profile: first, missed: [], servers: [] });
  });

  it("makes the first profile of an account", async () => {
    wallet = createWallet();
    const phone = { did: wallet.device.did, auth: wallet.auth };
    const result = await update({ displayName: "Zoe", addDevices: [phone] });
    expect(result).toMatchObject({
      status: "published",
      missed: [],
      profile: { version: 1, displayName: "Zoe" },
    });
    expect(result.profile?.devices.map((d) => d.key)).toEqual([phone.did]);
    expect(on(b)).toEqual(result.profile);
  });

  it("changes one part and keeps the rest", async () => {
    const [phone, lost] = [device(), device()];
    const services = [{ type: "mailbox", endpoint: "a.example" }];
    publish(
      {
        version: 6,
        displayName: "Alex",
        avatar: "emoji:🦊",
        handles: ["alex@a.example"],
        services,
        devices: [phone],
        revoked: [lost.did],
        appData: { game: "other", servers: [b.origin] },
      },
      a,
      b,
    );
    const { status, profile } = await update({ displayName: "Zoe" });
    expect(status).toBe("published");
    expect(profile).toMatchObject({
      version: 7,
      displayName: "Zoe",
      avatar: "emoji:🦊",
      handles: ["alex@a.example"],
      services,
      devices: [{ key: phone.did }],
      revoked: [lost.did],
    });
    expect(profileAppDataServers(wallet.account, profile!, "other")).toEqual([b.origin]);
    expect(verifyProfile(profile)).toBe(true);
  });

  it("removes a name or an avatar for `null`", async () => {
    const { profile } = await update({ displayName: null, avatar: null });
    expect(profile).not.toHaveProperty("displayName");
    expect(profile).not.toHaveProperty("avatar");
  });

  it("starts from the newest copy, wherever it is", async () => {
    publish({ version: 9, displayName: "Newer" }, b);
    const { profile } = await update({ profile: first, avatar: "emoji:🐢" });
    expect(profile).toMatchObject({ version: 10, displayName: "Newer", avatar: "emoji:🐢" });
    expect(on(a)).toEqual(profile);
  });

  it("starts from the app's own copy when the servers hold an old one", async () => {
    const lost = device();
    const newer = buildProfile(wallet.account, { devices: [], version: 8, revoked: [lost.did] });
    const { profile } = await update({ profile: newer });
    expect(profile).toMatchObject({ version: 9, revoked: [lost.did] });
  });

  it("never builds on a copy that the account didn't sign", async () => {
    const other = createWallet();
    const theirs = buildProfile(other.account, { devices: [], version: 50 });
    const forged = { ...first, version: 60, displayName: "Forged" };
    a.profiles.set(did(), forged);
    b.profiles.set(did(), theirs);
    const result = await update({ displayName: "Zoe", profile: first });
    expect(result).toMatchObject({ status: "failed", profile: first });
    expect(outcomes(result)).toEqual(["a.example stale", "b.example stale"]);
  });
});

describe("updateProfile: devices", () => {
  it("revokes a device and drops it from the list", async () => {
    const [phone, lost] = [device(), device()];
    publish({ version: 6, devices: [phone, lost] }, a, b);
    const { profile } = await update({ revokeDevices: [lost.did] });
    expect(profile?.devices.map((d) => d.key)).toEqual([phone.did]);
    expect(profile?.revoked).toEqual([lost.did]);
  });

  it("keeps the revocations of every copy, also of an older one", async () => {
    const [one, two, three] = [device(), device(), device()];
    publish({ version: 6, revoked: [one.did], devices: [two] }, a);
    publish({ version: 7, revoked: [two.did], devices: [one] }, b);
    const { profile } = await update({ addDevices: [one, three], revokeDevices: [two.did] });
    expect(new Set(profile?.revoked)).toEqual(new Set([one.did, two.did]));
    expect(profile?.devices.map((d) => d.key)).toEqual([three.did]);
  });

  it("drops a device whose authorization has expired, and still reads its profile", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const [phone, browser] = [device(), device(new Date(Date.now() + 60_000).toISOString())];
    publish({ version: 6, displayName: "Newer", devices: [phone, browser] }, a, b);
    vi.setSystemTime(Date.now() + 120_000);
    const { status, profile } = await update();
    expect(status).toBe("published");
    expect(profile).toMatchObject({ version: 7, displayName: "Newer" });
    expect(profile?.devices.map((d) => d.key)).toEqual([phone.did]);
  });
});

describe("updateProfile: app data servers", () => {
  it("sets one game's servers and reaches each of them", async () => {
    const servers = [a.origin, c.origin];
    const result = await update({ appData: { game: "example", servers } });
    expect(outcomes(result)).toEqual(["a.example ok", "b.example ok", "c.example ok"]);
    expect(openProfileAppData(wallet.account, on(c))).toEqual([{ game: "example", servers }]);
  });

  it("revokes a device on the servers of the player's other games too", async () => {
    const lost = device();
    const appData = { game: "other", servers: [c.origin] };
    publish({ version: 6, devices: [lost], appData }, a, c);
    const result = await update({ revokeDevices: [lost.did] });
    expect(result.status).toBe("published");
    expect(on(c).revoked).toEqual([lost.did]);
  });

  it("still reaches a server that the player dropped", async () => {
    publish({ version: 6, appData: { game: "example", servers: [c.origin] } }, a, b, c);
    const result = await update({ appData: { game: "example", servers: [a.origin] } });
    expect(outcomes(result)).toContain("c.example ok");
    expect(profileAppDataServers(wallet.account, on(c), "example")).toEqual([a.origin]);
  });
});

describe("updateProfile: a server that fails", () => {
  it("never stops the others, and gets the profile later", async () => {
    const lost = device();
    a.down = true;
    const result = await update({ revokeDevices: [lost.did] });
    expect(result).toMatchObject({ status: "partial", missed: [a.origin] });
    expect(outcomes(result)).toEqual(["a.example unreachable", "b.example ok"]);
    expect(on(b).revoked).toEqual([lost.did]);

    a.down = false;
    publish({ version: 8, displayName: "Newer" }, a); // another device, which only reached `a`
    const again = await update({ profile: result.profile });
    expect(again).toMatchObject({
      status: "published",
      profile: { version: 9, displayName: "Newer", revoked: [lost.did] },
    });
    expect(on(a)).toEqual(on(b));
  });

  it("still gets the profile later when the player dropped it meanwhile", async () => {
    const lost = device();
    publish({ version: 6, appData: { game: "example", servers: [c.origin] } }, a, b, c);
    c.down = true;
    const appData = { game: "example", servers: [a.origin] };
    const { profile, missed } = await update({ revokeDevices: [lost.did], appData });
    expect(missed).toEqual([c.origin]);
    c.down = false;
    const again = await update({ profile, origins: [a.origin, b.origin, ...missed] });
    expect(again.status).toBe("published");
    expect(on(c).revoked).toEqual([lost.did]);
  });

  it("gets nothing while it doesn't say what it holds", async () => {
    const lost = device();
    const revoked = publish({ version: 6, revoked: [lost.did] }, a);
    intercept = async ({ host }, method) =>
      host === "a.example" && method === "GET" ? reply({}, 503) : undefined;
    const result = await update({ displayName: "Zoe", profile: first });
    expect(outcomes(result)).toEqual(["a.example unreachable", "b.example ok"]);
    expect(on(a)).toEqual(revoked);
  });

  it("reports a refusal and a lock by their codes", async () => {
    intercept = async ({ host }, method) => {
      if (method === "GET") return undefined;
      return host === "a.example"
        ? reply({ ok: false, error: "denied" }, 403)
        : reply({ ok: false, error: "writeLocked" }, 503);
    };
    const result = await update({ displayName: "Zoe" });
    expect(outcomes(result)).toEqual(["a.example denied", "b.example writeLocked"]);
    expect(result).toMatchObject({ status: "failed", profile: first });
  });

  it("gives `null` when no server answers and the app has no profile", async () => {
    a.down = b.down = true;
    expect(await update({ displayName: "Zoe" })).toMatchObject({ status: "failed", profile: null });
  });
});

describe("updateProfile: another device at the same moment", () => {
  /** Runs `theirs` just before the first publish arrives. */
  const meanwhile = (theirs: () => void) => {
    let done = false;
    intercept = async (_, method) => {
      if (method === "POST" && !done) {
        done = true;
        theirs();
      }
      return undefined;
    };
  };

  it("keeps the other device's change of the same version", async () => {
    const tablet = device();
    meanwhile(() => publish({ version: 6, displayName: "Alex", devices: [tablet] }, a, b));
    const result = await update({ avatar: "emoji:🐢", profile: first });
    expect(result.status).toBe("published");
    expect(result.profile).toMatchObject({
      version: 7,
      avatar: "emoji:🐢",
      devices: [{ key: tablet.did }],
    });
    expect(on(a)).toEqual(on(b));
  });

  it("keeps it also when one server took this device's change first", async () => {
    const tablet = device();
    meanwhile(() => publish({ version: 6, devices: [tablet] }, b));
    const result = await update({ avatar: "emoji:🐢" });
    expect(outcomes(result)).toEqual(["a.example ok", "b.example ok"]);
    expect(on(a)).toMatchObject({ avatar: "emoji:🐢", devices: [{ key: tablet.did }] });
    expect(on(a)).toEqual(on(b));
  });

  it("never signs above a version that a server doesn't show", async () => {
    // What a server answers that keeps the record of a removal.
    a.profiles.delete(did());
    intercept = async ({ host }, method) =>
      host === "a.example" && method === "POST"
        ? reply({ ok: false, error: "stale", version: 7 }, 409)
        : undefined;
    const result = await update({ displayName: "Zoe" });
    expect(outcomes(result)).toEqual(["a.example stale", "b.example ok"]);
    expect(on(b).version).toBe(6);
  });

  it("passes the version of a removal when the app gives it", async () => {
    a.profiles.delete(did());
    const { status, profile } = await update({ above: 12 });
    expect(status).toBe("published");
    expect(profile?.version).toBe(13);
  });

  it("gives up on a server that stays ahead", async () => {
    let version = 100;
    intercept = async (_, method) => {
      if (method === "POST") publish({ version: (version += 10) }, a);
      return undefined;
    };
    const result = await update({ origins: [a.origin], displayName: "Zoe" });
    expect(outcomes(result)).toEqual(["a.example stale"]);
    expect(result.status).toBe("failed");
  });

  it("keeps what it built when a server answers `stale` for its own draft", async () => {
    // Such as a proxy that sends the request twice.
    let sent = 0;
    intercept = async ({ host }, method) => {
      if (host !== "b.example") return undefined;
      if (method === "GET" && sent === 1) b.profiles.set(did(), on(a));
      if (method === "GET" || sent++ > 0) return undefined;
      return reply({ ok: false, error: "stale" }, 409);
    };
    const { status, profile } = await update({ avatar: "emoji:🐢" });
    expect(status).toBe("published");
    expect(profile).toMatchObject({ displayName: "Alex", avatar: "emoji:🐢" });
  });

  it("returns its own profile when the connection drops halfway", async () => {
    const tablet = device();
    let posts = 0;
    intercept = async (_, method) => {
      if (method !== "POST") return undefined;
      if (posts++ === 0) publish({ version: 6, devices: [tablet] }, b);
      return posts > 2 ? reply({}, 503) : undefined;
    };
    const result = await update({ avatar: "emoji:🐢" });
    expect(result).toMatchObject({ status: "partial", missed: [a.origin, b.origin] });
    expect(result.profile?.avatar).toBe("emoji:🐢");
    intercept = null;
    expect((await update({ profile: result.profile })).status).toBe("published");
    expect(on(a)).toEqual(on(b));
  });

  it("publishes to a server that another device's newer profile names", async () => {
    a.profiles.delete(did());
    let posts = 0;
    intercept = async ({ host }, method) => {
      if (method !== "POST") return undefined;
      if (posts++ === 1) publish({ version: 7, appData: { game: "x", servers: [c.origin] } }, b);
      return host === "a.example" ? reply({ ok: false, error: "stale" }, 409) : undefined;
    };
    const result = await update({ displayName: "Zoe" });
    expect(outcomes(result)).toEqual(["a.example stale", "b.example ok", "c.example ok"]);
  });
});

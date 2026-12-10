/**
 * appData.ts and base64.ts: one signed request each, what is signed into it, and what comes back.
 * The sync over these calls is `appDataSync.test.ts`'s.
 */
import { createWallet, sealAppData, verifyOp, appDataRecordHash } from "@beaconsgg/identity";
import type { OpEnvelope } from "@beaconsgg/protocol-types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appDataCalls, appDataHost, type AppDataCalls, type AppDataTransport } from "../appData";
import { fromBase64, toBase64 } from "../base64";
import { createClient } from "../client";
import type { ServerEntry } from "../servers";
import { ApiError, REQUEST_TIMEOUT_MS, RequestTimeoutError, ServerError } from "../transport";
import { FakeServer, GAME, networkOf } from "./appDataServer";
import { fetchReturning, LOCKED, platformReply, sent, signDescriptorFor } from "./fixtures";

const wallet = createWallet();
const { entry } = new FakeServer("a.example");
const limits = { hotBytes: 1, saveBytes: 2, accountBytes: 3, saves: 4 };

describe("base64", () => {
  it("matches the platform for every length around a group and a part", () => {
    for (const length of [0, 1, 2, 3, 4, 5, 255, 256, 24_575, 24_576, 24_577, 70_000]) {
      const bytes = Uint8Array.from({ length }, (_, i) => (i * 31 + (i >> 8)) & 255);
      const text = toBase64(bytes);
      expect(text).toBe(Buffer.from(bytes).toString("base64"));
      expect(fromBase64(text)).toEqual(bytes);
    }
  });

  const broken = ["A", "AA", "AAA", "A===", "AA=A", "A-_A", "AAA\n", "é===", "AB==", "AAB="];
  it.each(broken)("refuses %j", (text) => {
    expect(() => fromBase64(text)).toThrow("invalid base64");
  });
});

describe("appDataHost", () => {
  const at = (origin: string, host: string, verified = true): ServerEntry => ({
    origin,
    descriptor: signDescriptorFor(host),
    verified,
  });

  it("is the server's own name, only when that is the address it is called at", () => {
    expect(appDataHost(at("https://a.example", "a.example"))).toBe("a.example");
    expect(appDataHost(at("https://A.example/", "a.example"))).toBe("a.example");
    expect(appDataHost(at("https://a.example:8443", "a.example:8443"))).toBe("a.example:8443");
    expect(appDataHost(at("https://evil.example", "a.example"))).toBeNull();
    expect(appDataHost(at("https://a.example", "a.example", false))).toBeNull();
    expect(
      appDataHost({ origin: "https://a.example", descriptor: null, verified: true }),
    ).toBeNull();
    const changed = { ...at("https://a.example", "a.example"), keyRefused: true as const };
    expect(appDataHost(changed)).toBeNull();
  });

  it("takes a development server at its word", () => {
    expect(appDataHost(at("http://192.168.1.5:3001", "localhost:3001"))).toBe("localhost:3001");
  });

  it("believes neither a local server nor a local-looking name about a public one", () => {
    expect(appDataHost(at("http://192.168.1.5:3001", "a.example"))).toBeNull();
    expect(appDataHost(at("https://a.example", "localhost:3001"))).toBeNull();
    for (const host of ["10.evil.example", "127.evil.example", "192.168.evil.example"]) {
      expect(appDataHost(at(`http://${host}`, "a.example"))).toBeNull();
      expect(appDataHost(at(`http://${host}`, "localhost:3001"))).toBeNull();
    }
  });
});

describe("the app data calls", () => {
  const ok = { ok: true, saves: [], limits };

  it("signs the server's name and the game into each request", async () => {
    const fetch = fetchReturning(ok);
    const client = createClient({ fetch, game: GAME });
    await client.checkAppData(entry, wallet);
    await client.checkAppData(entry, wallet, ["main"], { game: "other" });
    expect(sent(fetch).url).toBe("https://a.example/appdata/check");
    const envs = [0, 1].map((n) => JSON.parse(sent(fetch, n).init.body ?? "") as OpEnvelope);
    expect(envs[0]).toMatchObject({
      op: "appdata.check",
      game: GAME,
      params: { host: "a.example" },
    });
    expect(envs[1]).toMatchObject({ game: "other", params: { names: ["main"] } });
    expect(envs.every((e) => verifyOp(e).ok)).toBe(true);
    expect(client.sign(wallet, { op: "x", params: {} }).game).toBe(GAME); // the client's own stays
  });

  it("uploads, checks, downloads and deletes one save", async () => {
    const server = new FakeServer("a.example");
    const client = createClient({ fetch: networkOf([server]), game: GAME });
    const save = sealAppData(wallet, {
      game: GAME,
      name: "main",
      version: 1,
      seen: [["install1", 1]],
      data: new Uint8Array([1, 2, 3]),
    });
    const put = { ...save, ifHash: null };
    expect(await client.putAppData(entry, wallet, put)).toEqual({
      ok: false,
      error: "unknownProfile",
    });
    server.profiles.set(wallet.account.did, {} as never);
    expect(await client.putAppData(entry, wallet, put)).toMatchObject({ ok: true });
    const other = { ...put, header: { ...save.header, savedAt: "2026-01-01T00:00:00Z" } };
    expect(await client.putAppData(entry, wallet, other)).toMatchObject({ error: "invalid" });

    const fetched = await client.fetchAppData(entry, wallet, "main");
    if (!fetched.ok) throw new Error(fetched.error);
    expect(fetched.save?.header).toEqual(save.header);
    expect(fromBase64(fetched.data ?? "")).toEqual(save.body);
    const checked = await client.checkAppData(entry, wallet, ["main"]);
    if (!checked.ok) throw new Error(checked.error);
    expect(appDataRecordHash(checked.saves[0]!.header)).toBe(appDataRecordHash(save.header));
  });

  it("returns a refusal with its details, and throws a lock and a fault", async () => {
    const refusal = { ok: false, error: "rateLimited", retryAfter: 9, addedLater: true };
    const answer = (body: unknown, status: number) =>
      createClient({ fetch: fetchReturning(body, status), game: GAME }).checkAppData(entry, wallet);
    expect(await answer(refusal, 429)).toEqual({ ok: false, error: "rateLimited", retryAfter: 9 });
    await expect(answer(LOCKED, 503)).rejects.toMatchObject({ code: "writeLocked" });
    await expect(answer({ ok: true, saves: 3 }, 200)).rejects.toBeInstanceOf(ServerError);
    await expect(answer({ ok: false, error: "x", retryAfter: "soon" }, 400)).rejects.toThrow(
      ApiError,
    );
    const fetch = vi.fn().mockResolvedValue(platformReply("gateway", 502));
    const call = createClient({ fetch, game: GAME }).checkAppData(entry, wallet);
    await expect(call).rejects.toBeInstanceOf(ServerError);
  });

  it("sends nothing without a game or a verified server", async () => {
    const fetch = fetchReturning(ok);
    const noGame = createClient({ fetch }).checkAppData(entry, wallet);
    await expect(noGame).rejects.toThrow(TypeError);
    const client = createClient({ fetch, game: GAME });
    const unverified = client.checkAppData({ ...entry, verified: false }, wallet);
    await expect(unverified).rejects.toThrow("not verified");
    expect(fetch).not.toHaveBeenCalled();
  });

  describe("the time a call has", () => {
    beforeEach(() => void vi.useFakeTimers());
    afterEach(() => void vi.useRealTimers());

    const header = {} as never;
    const data = toBase64(new Uint8Array(960_000)); // 40 seconds at the slowest speed
    /** How long a call waits for a server that never answers, or `null` for ever. */
    async function waits(
      timeoutMs: number | null,
      run: (calls: AppDataCalls) => Promise<unknown>,
      request: AppDataTransport["request"] = () => new Promise(() => undefined),
    ): Promise<number | null> {
      const sign = () => ({}) as OpEnvelope;
      const calls = appDataCalls({ request, sign, game: GAME, timeoutMs });
      let ended: unknown;
      const start = Date.now();
      let waited: number | null = null;
      void run(calls).catch((err: unknown) => {
        ended = err;
        waited = Date.now() - start;
      });
      await vi.advanceTimersByTimeAsync(600_000);
      if (waited !== null) expect(ended).toBeInstanceOf(RequestTimeoutError);
      return waited;
    }

    it("grows with a save, in both directions, and with the uploads that share it", async () => {
      const put = { header, data, ifHash: null };
      const base = REQUEST_TIMEOUT_MS;
      expect(await waits(base, (c) => c.check(entry, wallet))).toBe(base);
      expect(await waits(base, (c) => c.put(entry, wallet, put))).toBe(base + 40_000);
      const shared = { ...put, sharedBy: 3 };
      expect(await waits(base, (c) => c.put(entry, wallet, shared))).toBe(base + 120_000);
      const fetch = (options: object) => (c: AppDataCalls) =>
        c.fetch(entry, wallet, "main", options);
      expect(await waits(base, fetch({ size: 960_000 }))).toBe(base + 40_000);
      expect(await waits(base, fetch({}))).toBeGreaterThan(base + 120_000);
      expect(await waits(null, (c) => c.check(entry, wallet))).toBeNull();
    });

    it("covers a reply that stops halfway, and frees its connection", async () => {
      let signal: AbortSignal | undefined;
      const stalled: AppDataTransport["request"] = (_url, init) => {
        signal = init.signal;
        return Promise.resolve({ ok: true, status: 200, json: () => new Promise(() => undefined) });
      };
      expect(await waits(5_000, (c) => c.check(entry, wallet), stalled)).toBe(5_000);
      expect(signal?.aborted).toBe(true);
    });
  });
});

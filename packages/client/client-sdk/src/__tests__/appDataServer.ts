/**
 * An in-memory Beacon server that keeps app data by the rules of `doc/spec/app-data.md` §4, and a
 * device that syncs with it. The server checks every signature and every `ifHash` for real, so the
 * sync is tested against what a server would accept.
 */
import {
  appDataReadersReplace,
  appDataRecordHash,
  createWallet,
  isDeviceRevoked,
  sha256Base64url,
  verifyAppDataHeader,
  verifyAppDataReaders,
  verifyOp,
  verifyProfile,
  type LinkedWallet,
} from "@beaconsgg/identity";
import {
  appDataUploadSchema,
  opEnvelopeSchema,
  type AppDataHeader,
  type AppDataLimits,
  type AppDataReaders,
  type AppDataRefusal,
  type DidKey,
  type OpEnvelope,
  type ProfileDoc,
} from "@beaconsgg/protocol-types";
import { createClient } from "../client";
import { fromBase64 } from "../base64";
import type { AppDataBase, AppDataSides, AppDataStore, AppDataSyncInput } from "../appDataSync";
import type { ServerEntry } from "../servers";
import type { WireFetch, WireResponse } from "../transport";
import { reply, signDescriptorFor } from "./fixtures";

export const GAME = "example";

/** What a refusal carries beside its code. */
type Extra = Partial<Omit<AppDataRefusal, "ok" | "error">>;
const refuse = (status: number, error: string, extra: Extra = {}) =>
  reply({ ok: false, error, ...extra }, status);

interface Row {
  header: AppDataHeader;
  data?: string | undefined;
  nextWriteAt?: string | undefined;
  /** Kept cold at any size, as the writer asked. */
  archive?: boolean;
}

export class FakeServer {
  readonly origin: string;
  readonly entry: ServerEntry;
  limits: AppDataLimits = {
    hotBytes: 131_072,
    saveBytes: 1_048_576,
    accountBytes: 4_194_304,
    saves: 4,
  };
  /** Unreachable while `true`. */
  down = false;
  /** Every app data request that arrived, by path. */
  readonly requests: string[] = [];
  readonly profiles = new Map<string, ProfileDoc>();
  readonly removed = new Set<string>();
  readonly rows = new Map<string, Row>();
  readonly readers = new Map<string, AppDataReaders>();
  readonly deletedAll = new Map<string, OpEnvelope>();
  /** Runs before a request is handled, such as to let another device write first. */
  before: ((path: string) => void | Promise<void>) | undefined;
  /** Handle the next put and lose its reply. */
  loseReply = false;
  /** Seconds each save has to wait between writes. 0 is no limit. */
  writeEverySec = 0;
  private readonly nonces = new Set<string>();

  constructor(readonly host: string) {
    this.origin = `https://${host}`;
    this.entry = { origin: this.origin, descriptor: signDescriptorFor(host), verified: true };
  }

  key = (account: DidKey, name: string, game = GAME) => `${account} ${game} ${name}`;
  header = (account: DidKey, name = "main") => this.rows.get(this.key(account, name))?.header;
  count = (path: string) => this.requests.filter((r) => r === path).length;

  async handle(path: string, body: string | undefined): Promise<WireResponse> {
    if (path.startsWith("/profiles/")) {
      const profile = this.profiles.get(decodeURIComponent(path.slice("/profiles/".length)));
      return profile ? reply(profile) : refuse(404, "unknownProfile");
    }
    const sent = JSON.parse(body ?? "null") as unknown;
    if (path === "/profiles") return this.publish(sent as ProfileDoc);
    this.requests.push(path);
    await this.before?.(path);
    const upload = path === "/appdata" ? appDataUploadSchema.parse(sent) : undefined;
    const env = upload?.env ?? opEnvelopeSchema.parse(sent);
    if (!verifyOp(env).ok) return refuse(401, "badsig");
    if (env.params["host"] !== this.host) return refuse(400, "invalid");
    if (env.game === undefined) return refuse(403, "gameNotAdmitted");
    const profile = this.profiles.get(env.actor);
    if (profile && isDeviceRevoked(profile, env.device)) return refuse(403, "deviceRevoked");
    if (this.nonces.has(env.nonce)) return refuse(409, "replayed");
    this.nonces.add(env.nonce);
    const { actor: account, game } = env;
    switch (path) {
      case "/appdata/check":
        return this.check(account, game, env.params["names"] as string[] | undefined);
      case "/appdata/fetch":
        return this.fetch(this.key(account, env.params["name"] as string, game));
      case "/appdata":
        return this.put(env, game, upload?.data);
      case "/appdata/readers":
        return this.putReaders(account, game, env.params["readers"]);
      case "/appdata/delete":
        return this.deleteAll(env);
      default:
        return refuse(404, "unknownRoute");
    }
  }

  private publish(profile: ProfileDoc): WireResponse {
    if (!verifyProfile(profile)) return refuse(401, "badsig");
    if ((this.profiles.get(profile.id)?.version ?? 0) >= profile.version) {
      return refuse(409, "stale");
    }
    this.profiles.set(profile.id, profile);
    return reply({ ok: true });
  }

  private held(row: Row) {
    const { header, nextWriteAt } = row;
    const size = header.deleted === true ? 0 : header.size;
    return {
      header: header as unknown as Record<string, unknown>,
      tier: row.archive || size > this.limits.hotBytes ? ("cold" as const) : ("hot" as const),
      ...(nextWriteAt !== undefined && Date.parse(nextWriteAt) > Date.now() ? { nextWriteAt } : {}),
    };
  }

  private check(account: DidKey, game: string, names: string[] | undefined): WireResponse {
    const saves = [...this.rows.values()].filter(
      ({ header: h }) =>
        h.account === account && h.game === game && (names === undefined || names.includes(h.name)),
    );
    const readers = this.readers.get(`${account} ${game}`);
    const deletedAll = this.deletedAll.get(account);
    return reply({
      ok: true,
      saves: saves.map((row) => this.held(row)),
      ...(readers ? { readers } : {}),
      ...(deletedAll ? { deletedAll } : {}),
      limits: this.limits,
    });
  }

  private fetch(key: string): WireResponse {
    const row = this.rows.get(key);
    const { limits } = this;
    if (!row) return reply({ ok: true, limits });
    return reply({
      ok: true,
      save: this.held(row),
      limits,
      ...(row.data ? { data: row.data } : {}),
    });
  }

  private put(env: OpEnvelope, game: string, data: string | undefined): WireResponse {
    const { header, ifHash } = env.params as { header: AppDataHeader; ifHash: string | null };
    const account = env.actor;
    const checked = verifyAppDataHeader(header, { account, game });
    if (!checked.ok) return refuse(400, "invalid");
    const deletion = header.deleted === true;
    const profile = this.profiles.get(account);
    if (!deletion && !profile) {
      return refuse(404, "unknownProfile", this.removed.has(account) ? { removed: true } : {});
    }
    if (profile && isDeviceRevoked(profile, header.device)) return refuse(400, "invalid");
    if (Date.parse(header.savedAt) > Date.now() + 300_000) return refuse(400, "invalid");
    if (deletion !== (data === undefined)) return refuse(400, "invalid");
    if (header.deleted !== true) {
      const bytes = fromBase64(data ?? "");
      if (sha256Base64url(bytes) !== header.hash || bytes.length !== header.size) {
        return refuse(400, "invalid");
      }
      if (bytes.length > this.limits.saveBytes) {
        return refuse(413, "tooLarge", { limit: this.limits.saveBytes });
      }
    }
    const key = this.key(account, header.name, game);
    const row = this.rows.get(key);
    const deletedAll = this.deletedAll.get(account);
    const record = row?.header ?? deletedAll;
    const hash = record === undefined ? null : appDataRecordHash(record);
    const { limits } = this;
    if (row && hash === appDataRecordHash(header)) {
      return reply({ ok: true, save: this.held(row), limits });
    }
    if (hash !== ifHash) {
      const now = row ? { save: this.held(row) } : deletedAll ? { deletedAll } : {};
      return refuse(409, "stale", now as Extra);
    }
    if (!deletion && row?.nextWriteAt !== undefined) {
      const wait = Date.parse(row.nextWriteAt) - Date.now();
      if (wait > 0) return refuse(429, "rateLimited", { retryAfter: Math.ceil(wait / 1000) });
    }
    const nextWriteAt =
      this.writeEverySec > 0 && !deletion
        ? new Date(Date.now() + this.writeEverySec * 1000).toISOString()
        : undefined;
    const written: Row = { header, data, nextWriteAt, archive: env.params["use"] === "archive" };
    this.rows.set(key, written);
    if (this.loseReply) {
      this.loseReply = false;
      throw new TypeError("socket hang up");
    }
    return reply({ ok: true, save: this.held(written), limits });
  }

  private putReaders(account: DidKey, game: string, list: unknown): WireResponse {
    if (!verifyAppDataReaders(list, { account, game })) return refuse(400, "invalid");
    if (!this.profiles.has(account)) return refuse(404, "unknownProfile");
    const key = `${account} ${game}`;
    const held = this.readers.get(key);
    if (held && !appDataReadersReplace(list, held)) {
      // Neither replaces the other when they are the same list.
      if (!appDataReadersReplace(held, list)) return reply({ ok: true, version: held.version });
      return refuse(409, "stale", { readers: held as unknown as Record<string, unknown> });
    }
    this.readers.set(key, list);
    return reply({ ok: true, version: list.version });
  }

  private deleteAll(env: OpEnvelope): WireResponse {
    const keys = [...this.rows].filter(([, r]) => r.header.account === env.actor).map(([k]) => k);
    for (const key of keys) this.rows.delete(key);
    this.deletedAll.set(env.actor, env);
    return reply({ ok: true, deleted: keys.length });
  }
}

/** A `fetch` that reaches `servers` by their origins. */
export function networkOf(servers: readonly FakeServer[]): WireFetch {
  return async (url, init) => {
    const { origin, pathname } = new URL(url);
    const server = servers.find((s) => s.origin === origin);
    if (!server || server.down) throw new TypeError("fetch failed");
    return server.handle(pathname, init.body);
  };
}

/** An {@link AppDataStore} in memory. */
export function memoryStore(entries: Iterable<[string, string]> = []): AppDataStore & {
  readonly map: Map<string, string>;
} {
  const map = new Map(entries);
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
  };
}

/** The test game's data: cards that are only ever added, so a lost one always shows. */
export interface Deck {
  cards: string[];
}

export const deck = (...cards: string[]): Deck => ({ cards: [...cards].sort() });
export const union = ({ local, remote }: AppDataSides<Deck>): Deck =>
  deck(...new Set([...local.cards, ...remote.cards]));

/** One install of the test game: its data, its base and its store, as a game keeps them. */
export class TestDevice {
  data: Deck | null = null;
  base: AppDataBase | null = null;
  store = memoryStore();
  /** The other side of every merge the game was asked for. */
  merges: AppDataSides<Deck>[] = [];
  profile: ProfileDoc | null = null;
  servers: ServerEntry[];
  readonly client;

  constructor(
    readonly wallet: LinkedWallet = createWallet(),
    readonly network: readonly FakeServer[] = [],
  ) {
    this.servers = network.map((s) => s.entry);
    this.client = createClient({ fetch: networkOf(network), game: GAME });
  }

  add(...cards: string[]): void {
    this.data = deck(...(this.data?.cards ?? []), ...cards);
  }

  /** Sync, and keep the result as a game would. */
  async sync(options: Partial<AppDataSyncInput<Deck>> = {}) {
    const result = await this.client.syncAppData<Deck>({
      servers: this.servers,
      wallet: this.wallet,
      name: "main",
      local: this.data,
      base: this.base,
      store: this.store,
      profile: this.profile,
      merge: (sides) => {
        this.merges.push(sides);
        return union(sides);
      },
      ...options,
    });
    // As a game stores them, so nothing in a base may depend on surviving JSON by identity.
    const stored = JSON.stringify({ data: result.data, base: result.base });
    Object.assign(this, JSON.parse(stored) as object);
    return result;
  }

  delete() {
    const { servers, wallet, base, store, profile } = this;
    return this.client.deleteAppData({ servers, wallet, name: "main", base, store, profile });
  }

  /** A copy as a backup would restore it: the same data, base and store, on the same wallet. */
  clone(): TestDevice {
    const copy = new TestDevice(this.wallet, this.network);
    copy.data = this.data;
    copy.base = this.base;
    copy.store = memoryStore(this.store.map);
    copy.profile = this.profile;
    return copy;
  }
}

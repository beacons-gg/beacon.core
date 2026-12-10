/**
 * The app data calls (`doc/spec/app-data.md` §4): one signed request to one server each, with the
 * reply read through its read twin and nothing in it trusted. `appDataSync.ts` builds the merge, the
 * deletion and the linking on them.
 */
import type { LinkedWallet } from "@beaconsgg/identity";
import {
  appDataCheckResultReadSchema,
  appDataDeleteResultReadSchema,
  appDataFetchResultReadSchema,
  appDataPutResultReadSchema,
  appDataReadersResultReadSchema,
  appDataRefusalReadSchema,
  MAX_APP_DATA_BYTES,
  originForHost,
  type AppDataCheckResult,
  type AppDataDeleteResult,
  type AppDataFetchResult,
  type AppDataHeader,
  type AppDataName,
  type AppDataPutResult,
  type AppDataReaders,
  type AppDataReadersResult,
  type AppDataRefusal,
  type AppDataUse,
  type GameSlug,
  type OpEnvelope,
} from "@beaconsgg/protocol-types";
import { mailboxEndpoint, type ServerEntry } from "./servers";
import {
  inTime,
  jsonOrThrow,
  jsonPost,
  routeUrl,
  ServerError,
  type ReadSchema,
  type WireRequest,
  type WireResponse,
} from "./transport";

/**
 * The slowest connection a save gets through on: 32 bytes a millisecond, about 256 kbit/s. The
 * normal timeout is too short for a megabyte on a phone, so a save's own bytes add to it.
 */
const SLOWEST_BYTES_PER_MS = 32;

/** The settings every app data call takes. */
export interface AppDataCallOptions {
  /**
   * The game whose saves the call is about. Defaults to the client's own `game`. An app that holds
   * the recovery phrase passes another game's slug to approve a link for that game.
   */
  game?: GameSlug;
}

/** The settings of `client.fetchAppData`. */
export interface AppDataFetchOptions extends AppDataCallOptions {
  /**
   * The save's `size` from its header, which the timeout grows with. Without it the call allows for
   * the largest save there is, and so waits minutes for a server that doesn't answer.
   */
  size?: number;
}

/** What `client.putAppData` sends. */
export interface AppDataPutInput {
  /** The signed header from `sealAppData`, or a deletion from `buildAppDataDeletion`. */
  header: AppDataHeader;
  /** The encrypted body from `sealAppData`. Leave it out for a deletion. */
  body?: Uint8Array;
  /**
   * `appDataRecordHash` of what the server holds under the name, or `null` for nothing. The server
   * refuses the write as `stale` when it holds anything else.
   */
  ifHash: string | null;
  /** `archive` for a save you rarely change. Defaults to `active`. */
  use?: AppDataUse;
}

/** {@link AppDataPutInput} with the body as base64, so one text serves every server. */
export interface AppDataUploadInput extends Omit<AppDataPutInput, "body"> {
  data?: string | undefined;
  /** How many uploads of the same size go out at once and share the connection. Defaults to 1. */
  sharedBy?: number;
}

/** What the app data calls need from the client. */
export interface AppDataTransport {
  request(url: string, init: WireRequest, timeoutMs?: number | null): Promise<WireResponse>;
  sign(
    wallet: LinkedWallet,
    intent: { op: string; params: Record<string, unknown> },
    game: GameSlug,
  ): OpEnvelope;
  /** The client's own game, when it has one. */
  game: GameSlug | undefined;
  timeoutMs: number | null;
}

/**
 * The `host` to sign into an op for `entry`, or `null` when there is none to trust.
 *
 * The host is what keeps one server from sending an op on to another. A server that gave another
 * server's name as its own would get ops it can replay there, so the name must be the address the
 * client really calls. Two local addresses may differ: a phone reaches a development server by an
 * address the server doesn't know. A server refused for a changed key has no name to trust.
 */
export function appDataHost(entry: ServerEntry): string | null {
  const host = entry.verified && !entry.keyRefused ? entry.descriptor?.host : undefined;
  if (host === undefined) return null;
  const address = mailboxEndpoint(entry.origin);
  if (address.toLowerCase() === host.toLowerCase()) return host;
  const local = (authority: string) => originForHost(authority).startsWith("http://");
  return local(address) && local(host) ? host : null;
}

/** The length of `bytes` bytes as base64. */
const base64Length = (bytes: number): number => Math.ceil(bytes / 3) * 4;

/** The five app data calls, over the client's transport. */
export function appDataCalls(transport: AppDataTransport) {
  /** The game a call is about. Throws when there is none, since a server refuses such an op. */
  function gameOf(options: AppDataCallOptions): GameSlug {
    const game = options.game ?? transport.game;
    if (game === undefined) {
      throw new TypeError("app data needs a game: pass `game` here or to createClient");
    }
    return game;
  }

  async function call<T>(
    server: ServerEntry,
    path: string,
    wallet: LinkedWallet,
    op: string,
    params: Record<string, unknown>,
    options: AppDataCallOptions,
    schema: ReadSchema<T>,
    /** A body to send beside the envelope, and the base64 that shares the connection. */
    { upload, bytes = 0 }: { upload?: { data: string | undefined }; bytes?: number } = {},
  ): Promise<T | AppDataRefusal> {
    const game = gameOf(options);
    const host = appDataHost(server);
    if (host === null) {
      throw new TypeError(
        `${server.origin} is not verified under its own name, so nothing can be signed for it`,
      );
    }
    const env = transport.sign(wallet, { op, params: { host, ...params } }, game);
    const url = routeUrl(server.origin, path);
    const init = jsonPost(upload === undefined ? env : { env, ...upload });
    const { timeoutMs } = transport;
    const limit = timeoutMs === null ? null : timeoutMs + Math.ceil(bytes / SLOWEST_BYTES_PER_MS);
    return inTime(url, limit, async (signal) => {
      const res = await transport.request(url, { ...init, ...(signal ? { signal } : {}) }, null);
      const parsed = (res.ok ? schema : appDataRefusalReadSchema).safeParse(await jsonOrThrow(res));
      if (!parsed.success) throw new ServerError(res.status);
      return parsed.data as T | AppDataRefusal;
    });
  }

  return {
    gameOf,
    check(
      server: ServerEntry,
      wallet: LinkedWallet,
      names?: readonly AppDataName[],
      options: AppDataCallOptions = {},
    ): Promise<AppDataCheckResult | AppDataRefusal> {
      const params = names === undefined ? {} : { names: [...names] };
      const schema = appDataCheckResultReadSchema;
      return call(server, "/appdata/check", wallet, "appdata.check", params, options, schema);
    },
    fetch(
      server: ServerEntry,
      wallet: LinkedWallet,
      name: AppDataName,
      options: AppDataFetchOptions = {},
    ): Promise<AppDataFetchResult | AppDataRefusal> {
      const schema = appDataFetchResultReadSchema;
      const bytes = base64Length(options.size ?? MAX_APP_DATA_BYTES);
      const op = "appdata.fetch";
      return call(server, "/appdata/fetch", wallet, op, { name }, options, schema, { bytes });
    },
    put(
      server: ServerEntry,
      wallet: LinkedWallet,
      input: AppDataUploadInput,
      options: AppDataCallOptions = {},
    ): Promise<AppDataPutResult | AppDataRefusal> {
      const { header, ifHash, use, data, sharedBy = 1 } = input;
      const params = { header, ifHash, ...(use === undefined ? {} : { use }) };
      const schema = appDataPutResultReadSchema;
      const body = { upload: { data }, bytes: (data?.length ?? 0) * sharedBy };
      return call(server, "/appdata", wallet, "appdata.put", params, options, schema, body);
    },
    putReaders(
      server: ServerEntry,
      wallet: LinkedWallet,
      readers: AppDataReaders,
    ): Promise<AppDataReadersResult | AppDataRefusal> {
      const schema = appDataReadersResultReadSchema;
      const options = { game: readers.game };
      const path = "/appdata/readers";
      return call(server, path, wallet, "appdata.readers", { readers }, options, schema);
    },
    deleteAll(
      server: ServerEntry,
      wallet: LinkedWallet,
      options: AppDataCallOptions = {},
    ): Promise<AppDataDeleteResult | AppDataRefusal> {
      const schema = appDataDeleteResultReadSchema;
      const path = "/appdata/delete";
      return call(server, path, wallet, "appdata.delete", { all: true }, options, schema);
    },
  };
}

/** See {@link appDataCalls}. */
export type AppDataCalls = ReturnType<typeof appDataCalls>;

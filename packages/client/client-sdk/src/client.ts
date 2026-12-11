/**
 * The Beacon client: sign ops with `@beaconsgg/identity` and POST them over REST, and read the
 * platform capabilities with plain GETs. The live channel is read-only; every state-changing op
 * goes over REST (the transport rule, `doc/spec/mailbox-client.md` §0.1).
 *
 * Endpoints:
 *   placeRoom             → POST /rooms          resolveRoom → GET /rooms/:id
 *   sendOp                → POST /rooms/:id/ops   discoverCells → GET /discovery
 *   reportScout/cancel    → POST /scouts          getDescriptor → GET /server/descriptor
 *
 * Nonce discipline (beacon.server `doc/spec/room-operation.md` §6.2): a fresh ULID nonce per op; on
 * a lost reply, retry with the **same** nonce so the server replays the original committed result
 * (exactly-once-ish). `sendOp` takes an optional `nonce` so a caller can drive that retry;
 * `sendOpWithRetry` does it for you.
 *
 * One client per app, built by {@link createClient}. Its methods close over the config rather than
 * reading `this`, so an app can destructure them and re-export them under its own names.
 */
import {
  bestVerifiedProfile,
  signOpWithWallet,
  verifyDescriptor,
  verifyNews,
  type LinkedWallet,
} from "@beaconsgg/identity";
import {
  accessResultReadSchema,
  conformsTo,
  newsFeedReadSchema,
  type NewsPost,
  type ReceivedNewsFeed,
  gameSlugSchema,
  gamesFilterSchema,
  geocodeResultReadSchema,
  placeDetailReadSchema,
  placesQueryResultReadSchema,
  placeTaxonomyReadSchema,
  profileDocReadSchema,
  type AccessStatus,
  type DidKey,
  type MyReport,
  type ReportReason,
  type ReportTarget,
  type ReportsMineParams,
  reportsFileResultReadSchema,
  reportsMineResultReadSchema,
  type DiscoveryResponse,
  type GeocodeResult,
  type MailboxMessage,
  type MintedBy,
  type Movement,
  type OpEnvelope,
  type OpResult,
  type PlaceCategory,
  type PlaceDetail,
  type PlaceParams,
  type PlaceProposal,
  type PlaceProposalsFetchParams,
  type PlaceProposeParams,
  type PlacesQueryResult,
  type PlaceTaxonomy,
  type ProfileDoc,
  type ProfileRemoval,
  type ReceivedDescriptor,
  type Room,
  type ScoutConfig,
  type ServerAccessLevel,
  formatUnderstands,
  knownServerForHost,
  originForHost,
  UNDERSTANDS_HEADER,
} from "@beaconsgg/protocol-types";
import { ulid } from "ulid";
import { appDataCalls, type AppDataCallOptions, type AppDataPutInput } from "./appData";
import { appDataSync } from "./appDataSync";
import { toBase64 } from "./base64";
import { profileUpdate } from "./profileUpdate";
import { ID_HOST_RE, isHostAt, normalizeServerUrl, type ServerEntry } from "./servers";
import {
  answerOrAbsent,
  answerOrRefusal,
  inTime,
  isFault,
  jsonOrRefuse,
  jsonOrThrow,
  jsonPost,
  parseOrThrow,
  refusalCode,
  REQUEST_TIMEOUT_MS,
  routeUrl,
  ServerError,
  timedFetch,
  trimUrl,
  type ReadSchema,
  type WireFetch,
  type WireResponse,
} from "./transport";
import { hostLookup } from "./hostLookup";
import { liveChannel, type LiveConnect } from "./live";

/**
 * The settings of {@link createClient}: your game's slug, and the platform pieces the SDK does not
 * import itself. Every field is optional.
 */
export interface ClientConfig {
  /**
   * The `fetch` the client calls. Defaults to the global `fetch`.
   */
  // Looked up on every call rather than captured, so a test that swaps `globalThis.fetch` is still
  // the one called.
  fetch?: WireFetch;
  /**
   * The clock, in milliseconds since the epoch. The client uses it for a scout report's expiry and
   * to time a ping. Defaults to `Date.now`.
   */
  now?: () => number;
  /**
   * The timeout of each request in milliseconds, or `null` for no timeout. Defaults to
   * {@link REQUEST_TIMEOUT_MS} (15000).
   *
   * Use `null` only where the caller limits its own waiting, such as an operator console.
   * `Infinity` does not mean no timeout, since `setTimeout` turns it into 1 ms.
   */
  timeoutMs?: number | null;
  /**
   * The markers your game declares it understands, such as `code:deviceRevoked` for an error code
   * your game has a message for.
   *
   * A marker is `<namespace>:<name>`, and an entry in another form is skipped. The client declares
   * the markers on every write and on every live socket. A server then sends a newer code only to a
   * client that declared it, and sends an older code in its place otherwise. Leave the field out to
   * declare nothing, which a server reads as the protocol baseline.
   */
  understands?: readonly string[];
  /**
   * Your game's slug, such as `my-game` (`doc/game-author.md` §5.6).
   *
   * The client adds the slug to every op it signs. Discovery, room reads and the live map channel
   * then return only what this game owns or may act on. A room's live channel is not filtered,
   * since you subscribe by the room's id, and the mailbox channel receives only mail for this game.
   * Leave the field out only for a tool that is not a game, such as an operator console: the client
   * then adds no slug and filters nothing.
   */
  game?: string;
  /**
   * The function that opens live sockets: socket.io-client's `io`.
   *
   * There is no default, since the SDK depends on no socket library. Without it, the REST methods
   * work and the `subscribe...` methods throw.
   */
  connect?: LiveConnect;
}

/**
 * The result of `client.placeRoom`: the new room on success, or the server's refusal.
 */
export interface PlaceResult {
  /** `true` when the server placed the room. */
  ok: boolean;
  /** The new room's `unique@host` id. */
  id?: string;
  /** The new room's version. */
  version?: number;
  /** The new room as the server stored it. */
  room?: Room;
  /** The refusal code, such as `invalid` or `gameNotAdmitted`. */
  error?: string;
  /** The server's explanation of a refusal, in English. */
  message?: string;
  /** The parts of the placement this server does not know, on a refusal for that reason. */
  fields?: string[];
}

/** The result of `client.reportScout` and `client.cancelScout`: success, or the server's refusal. */
export interface ScoutResult {
  /** `true` when the server accepted the report or the cancel. */
  ok: boolean;
  /** The scout's id, when the server returns one. */
  id?: string;
  /** The refusal code. */
  error?: string;
  /** The server's explanation of a refusal, in English. */
  message?: string;
}

/**
 * A scout trip to report with `client.reportScout`: the scout's identity and signed provenance, its
 * movement, and how long the server keeps the report.
 *
 * The SDK builds the signed report from it. `ScoutReport` in `@beaconsgg/protocol-types` is the
 * stored report a server keeps.
 */
export interface ScoutReportInput<C extends ScoutConfig = ScoutConfig> {
  /** The scout's id, chosen by the client when the scout was made. */
  unique: string;
  /** Your game's configuration for this kind of scout, as signed in `mintedBy`. */
  config: C;
  /** The scout's provenance, from `signScoutProvenance` in `@beaconsgg/identity`. */
  mintedBy: MintedBy;
  /** The name the owner gave the scout, shown to other players. */
  name?: string | undefined;
  /** Where the scout was, when, where the scout is heading and how fast. */
  movement: Movement;
  /** How long the server keeps the report, in seconds. Defaults to 300. */
  ttlSec?: number;
}

/** The result of `client.putMedia`: the file's address on success, or the server's refusal. */
export interface MediaPutResult {
  /** `true` when the server stored the file. */
  ok: boolean;
  /** The file's address, `<hash>@host`, to put in a resource's `media[].uris`. */
  id?: string;
  /** The refusal code. */
  error?: string;
  /** The server's explanation of a refusal, in English. */
  message?: string;
}

/** The result of `client.proposePlace`: the recorded proposal, or the server's refusal. */
export interface ProposeResult {
  /** `true` when the server recorded the proposal for review. */
  ok: boolean;
  /** The recorded proposal, with `status` `pending`. */
  proposal?: PlaceProposal;
  /** The refusal code, such as `rateLimited` or `tooManyPending`. */
  error?: string;
  /** The server's explanation of a refusal, in English. */
  message?: string;
}

/** The result of `client.fetchMyProposals`: the player's own proposals and what became of them. */
export interface MyProposalsResult {
  /** `true` when the server answered with the list. */
  ok: boolean;
  /** The player's proposals, each with its `status`. */
  proposals?: PlaceProposal[];
  /**
   * The `cursor` that asks for the next page: the last proposal's `id`, present when the page is
   * full. Absent on the last page. A last page that is exactly full gives a cursor whose page is
   * empty.
   */
  nextCursor?: string;
  /** The refusal code. */
  error?: string;
  /** The server's explanation of a refusal, in English. */
  message?: string;
}

/** The result of `client.sendMail`: the message's id on success, or the server's refusal. */
export interface MailboxSendResult {
  /** `true` when the server accepted the message. */
  ok: boolean;
  /** The message's id. */
  id?: string;
  /** The refusal code. */
  error?: string;
  /** The server's explanation of a refusal, in English. */
  message?: string;
}

/** The result of `client.fetchMail`: the waiting messages, or the server's refusal. */
export interface MailboxFetchResult {
  /** `true` when the server answered with the messages. */
  ok: boolean;
  /** The messages that have not expired or been deleted. */
  messages?: MailboxMessage[];
  /** The refusal code. */
  error?: string;
  /** The server's explanation of a refusal, in English. */
  message?: string;
}

/** The result of `client.ackMail`: how many messages were deleted, or the server's refusal. */
export interface MailboxAckResult {
  /** `true` when the server processed the request. */
  ok: boolean;
  /** The number of messages deleted. */
  deleted?: number;
  /** The refusal code. */
  error?: string;
  /** The server's explanation of a refusal, in English. */
  message?: string;
}

/**
 * The result of `client.requestAccess` and `client.fetchAccess`: the server's access level and
 * where the player stands, or the server's refusal.
 */
export interface AccessReply {
  /** `true` when the server answered with the player's standing. */
  ok: boolean;
  /** The server's access level. */
  accessLevel?: ServerAccessLevel;
  /** Where the player stands: `member`, `pending`, `declined` or `none`. */
  status?: AccessStatus;
  /** The refusal code, such as `denied` from a `private` server. */
  error?: string;
  /** The server's explanation of a refusal, in English. */
  message?: string;
}

/** The result of `client.report`: the new report's id, or the server's refusal. */
export interface ReportReply {
  /** `true` when the server recorded the report. */
  ok: boolean;
  /** The report's ULID. */
  id?: string;
  /** The refusal code, such as `invalid` for a target the server doesn't hold. */
  error?: string;
  /** The server's explanation of a refusal, in English. */
  message?: string;
}

/** The result of `client.fetchMyReports`: the player's reports, or the server's refusal. */
export interface MyReportsReply {
  /** `true` when the server answered with the reports. */
  ok: boolean;
  /** The player's reports on the server, the latest filed first. */
  reports?: MyReport[];
  /** The `cursor` that asks for the next page. Absent on the last page. */
  nextCursor?: string | undefined;
  /** The refusal code. */
  error?: string;
  /** The server's explanation of a refusal, in English. */
  message?: string;
}

/** What `client.discoverCells` asks a server for: room types, scouts and the games to read. */
export interface DiscoverOptions {
  /**
   * The room types to return, such as `["jar"]`. There is no default, so name every type your game
   * shows. Pass `[]` to ask for scouts only, or `null` for rooms of every type, as a tool that has
   * to see everything in the cells does.
   */
  rooms: readonly string[] | null;
  /** `true` to return the scouts in the cells too. Required, so that leaving scouts out is a choice. */
  scouts: boolean;
  /**
   * Return only rooms these games own or may act on, and their scouts. Defaults to this client's
   * own game. Pass `null` for every game. The live map channel stays filtered to this client's own
   * game whatever you pass here.
   */
  games?: readonly string[] | null;
}

/**
 * What `client.probeDevice` found out about a device on one server.
 *
 * - `allowed`: the server accepts ops from the device.
 * - `revoked`: the player revoked the device from another device.
 * - `blocked`: the server's operator blocked the account. A revoked device on a blocked account
 *   reads as `blocked`, since the server checks the block first.
 * - `unknown`: the server refused the probe with another code, such as `clockSkew`, `rateLimited`
 *   or `gameNotAdmitted`, which `code` holds.
 *
 * A server that fails or cannot be reached gives no `DeviceProbe`: `probeDevice` throws a fault, as
 * every call does.
 */
export type DeviceProbe =
  | { status: "allowed" }
  | { status: "revoked" }
  | { status: "blocked" }
  | { status: "unknown"; code: string };

/** How `client.sendOpWithRetry` retries: the number of attempts and the first wait. */
export interface RetryOptions {
  /** The attempts in all, the first one included. Defaults to 3. */
  attempts?: number;
  /**
   * The wait before the second attempt, in milliseconds. Defaults to 500. Each later wait is three
   * times the one before, up to 10 times this value, and each is jittered by up to a quarter either
   * way. Pass `0` to retry at once, as a test does.
   */
  delayMs?: number;
}

/** The options of `client.verifyServer`. */
export interface VerifyServerOptions {
  /**
   * `true` to keep the origin made from the typed address, instead of switching to the server's
   * own host name. An operator console that reaches a server by an internal address sets it.
   */
  keepAddress?: boolean;
}

/** The parts of an op you choose for `client.signFor`, `client.postSigned` and the other signed calls. */
export interface SignIntent {
  /** The op name, such as `mailbox.fetch`. */
  op: string;
  /** The op's params. */
  params: Record<string, unknown>;
  /** A ULID. Pass the first attempt's to retry an op whose reply was lost. Defaults to a new one. */
  nonce?: string;
}

/** How a signed op goes out, when not as the bare envelope with the usual headers. */
interface SendOptions {
  headers?: Record<string, string>;
  /** The body to POST for an envelope, for a route that takes more than the envelope. */
  bodyOf?: (env: OpEnvelope) => unknown;
}

const MAILBOX_SUBSCRIBE: SignIntent = { op: "mailbox.subscribe", params: {} };

/**
 * Create the client your game uses to talk to Beacon servers. Create one client per app.
 *
 * The methods do not use `this`, so you can destructure them. See {@link ClientConfig} for each
 * setting and its default.
 *
 * @throws `TypeError` when `config.game` is not a valid game slug.
 *
 * @example
 * ```ts
 * import { io } from "socket.io-client";
 * import { createClient } from "@beaconsgg/client-sdk";
 *
 * const client = createClient({ game: "my-game", connect: io });
 * const entry = await client.addServer("beacon.example");
 * ```
 */
export function createClient(config: ClientConfig = {}) {
  const now = config.now ?? (() => Date.now());
  // Not `??`: an explicit `null` (no timeout) must survive the default.
  const timeoutMs = config.timeoutMs === undefined ? REQUEST_TIMEOUT_MS : config.timeoutMs;
  const request = timedFetch({
    fetch: config.fetch ?? ((url, init) => fetch(url, init)),
    timeoutMs,
    understands: config.understands,
  });

  // Checked here, once: the slug goes into every envelope and every read, so a malformed one would
  // fail every call later with nothing pointing at the config.
  if (config.game !== undefined && !conformsTo(gameSlugSchema, config.game)) {
    throw new TypeError(`createClient: ${JSON.stringify(config.game)} is not a game slug`);
  }
  const game = config.game === undefined ? {} : { game: config.game };
  const ownGames = config.game === undefined ? null : [config.game];

  /**
   * The `games` query value for a game-filtered read: `override` when given (`null` for every
   * game), otherwise this client's own game, otherwise no filter.
   */
  function gamesParam(override: readonly string[] | null | undefined): Record<string, string> {
    const games = override !== undefined ? override : ownGames;
    if (games === null) return {};
    if (!conformsTo(gamesFilterSchema, games)) {
      throw new TypeError("games: one or more game slugs, or null for every game");
    }
    return { games: games.join(",") };
  }

  /**
   * Sign `intent`: a fresh ULID nonce unless one is pinned, and this client's game slug. Every
   * signed envelope the client produces comes from here, so every write names its game.
   */
  function sign(
    wallet: LinkedWallet,
    intent: SignIntent & { room?: string; host?: string | undefined },
    named: { game?: string } = game,
  ): OpEnvelope {
    return signOpWithWallet(wallet, {
      op: intent.op,
      ...(intent.room !== undefined ? { room: intent.room } : {}),
      ...(intent.host !== undefined ? { host: intent.host } : {}),
      nonce: intent.nonce ?? ulid(),
      ...named,
      params: intent.params,
    });
  }

  const hosts = hostLookup({
    // Limited for a client without a timeout too: every signed call to the server waits for this, so
    // one read that hangs would hold up all of them.
    readDescriptor: (server) =>
      inTime(server, timeoutMs ?? REQUEST_TIMEOUT_MS, async (signal) => {
        const url = `${trimUrl(server)}/server/descriptor`;
        const res = await request(url, signal ? { signal } : {}, null);
        return res.ok ? await res.json().catch(() => undefined) : undefined;
      }),
    now,
  });

  /** {@link sign} for an op without a `room`, made out to `server` when the server takes that. */
  async function signFor(
    server: string,
    wallet: LinkedWallet,
    intent: SignIntent,
  ): Promise<OpEnvelope> {
    return sign(wallet, { ...intent, host: await hosts.hostFor(server) });
  }

  /**
   * `refused` signed again, with its nonce, when the server's descriptor has changed since: another
   * version of the server may take no `host`, or have another name. Otherwise nothing.
   */
  async function signAgain(
    server: string,
    wallet: LinkedWallet,
    intent: SignIntent,
    refused: OpEnvelope,
  ): Promise<OpEnvelope | undefined> {
    const changed = await hosts.changedFrom(server, refused.host);
    return changed && sign(wallet, { ...intent, nonce: refused.nonce, ...changed });
  }

  /** Sign `intent` for `server` and POST the body `bodyOf` makes of it, as {@link signAgain} says. */
  async function sendSigned(
    server: string,
    path: string,
    wallet: LinkedWallet,
    intent: SignIntent,
    { headers, bodyOf = (env) => env }: SendOptions = {},
  ): Promise<WireResponse> {
    const url = routeUrl(server, path);
    const send = (env: OpEnvelope) => request(url, jsonPost(bodyOf(env), headers));
    const env = await signFor(server, wallet, intent);
    const res = await send(env);
    // A server refuses the `host` as 400 before it does anything, so the op can be sent again.
    const again = res.status === 400 ? await signAgain(server, wallet, intent, env) : undefined;
    return again ? send(again) : res;
  }

  // The shared shape behind the placement, mailbox, scout and places routes: a signed envelope
  // POSTed to a standalone capability path (`doc/spec/mailbox-client.md` §0.1, §5).
  async function postSigned<T>(
    server: string,
    path: string,
    wallet: LinkedWallet,
    intent: SignIntent,
  ): Promise<T> {
    return jsonOrThrow(await sendSigned(server, path, wallet, intent));
  }

  // Same-nonce retry is the server's replay rule (beacon.server `doc/spec/room-operation.md` §6.2).
  function sendOp(
    server: string,
    wallet: LinkedWallet,
    roomId: string,
    op: string,
    params: Record<string, unknown>,
    nonce: string = ulid(),
  ): Promise<OpResult> {
    return postOp(server, wallet, roomId, { op, params, nonce });
  }

  /** Sign a room op and POST it to the room's ops route, with any extra headers. */
  async function postOp(
    server: string,
    wallet: LinkedWallet,
    room: string,
    intent: { op: string; params: Record<string, unknown>; nonce?: string },
    headers?: Record<string, string>,
  ): Promise<OpResult> {
    const env = sign(wallet, { ...intent, room });
    const url = `${trimUrl(server)}/rooms/${encodeURIComponent(room)}/ops`;
    return jsonOrThrow(await request(url, jsonPost(env, headers)));
  }

  // Every attempt carries the same ULID nonce, so a server that committed an earlier attempt replays
  // its `OpResult` instead of applying the op again (beacon.server `doc/spec/room-operation.md` §6.2).
  async function sendOpWithRetry(
    server: string,
    wallet: LinkedWallet,
    roomId: string,
    op: string,
    params: Record<string, unknown>,
    retry: number | RetryOptions = {},
  ): Promise<OpResult> {
    const { attempts = 3, delayMs = RETRY_DELAY_MS } =
      typeof retry === "number" ? { attempts: retry } : retry;
    const nonce = ulid();
    let lastErr: unknown;
    for (let i = 0; i < attempts; i++) {
      if (i > 0) await sleep(retryDelayMs(i, delayMs));
      try {
        return await sendOp(server, wallet, roomId, op, params, nonce);
      } catch (err) {
        // Only a fault is worth another try. A refusal, `writeLocked` included, is the server's
        // answer: a lock lasts minutes, far past any retry here, so the caller hears of it at once.
        if (!isFault(err)) throw err;
        lastErr = err; // retry with the SAME nonce (idempotent recovery)
      }
    }
    // Every error kept above is a fault, so only `attempts <= 0` reaches the fallback.
    throw lastErr ?? new Error("sendOpWithRetry: exhausted attempts");
  }

  function placeRoom(
    server: string,
    wallet: LinkedWallet,
    params: PlaceParams,
  ): Promise<PlaceResult> {
    return postSigned(server, "/rooms", wallet, { op: "place", params });
  }

  function reportScout<C extends ScoutConfig>(
    server: string,
    wallet: LinkedWallet,
    scout: ScoutReportInput<C>,
  ): Promise<ScoutResult> {
    const expiresAt = new Date(now() + (scout.ttlSec ?? 300) * 1000).toISOString();
    return postSigned(server, "/scouts", wallet, {
      op: "report",
      params: {
        unique: scout.unique,
        config: scout.config,
        mintedBy: scout.mintedBy,
        ...(scout.name !== undefined ? { name: scout.name } : {}),
        movement: scout.movement,
        expiresAt,
      },
    });
  }

  function cancelScout(server: string, wallet: LinkedWallet, unique: string): Promise<ScoutResult> {
    return postSigned(server, "/scouts", wallet, { op: "cancel", params: { unique } });
  }

  // `/media` takes a `{env, data}` wrapper rather than a bare envelope: the signed `media.put`
  // envelope attests `{hash, type, size}`, and the bytes ride beside it as base64 (beacon.server
  // `doc/spec/mailbox-and-media.md` §5.3).
  async function putMedia(
    server: string,
    wallet: LinkedWallet,
    media: { hash: string; type: string; size: number; base64: string },
  ): Promise<MediaPutResult> {
    const params = { hash: media.hash, type: media.type, size: media.size };
    const bodyOf = (env: OpEnvelope) => ({ env, data: media.base64 });
    return jsonOrThrow(
      await sendSigned(server, "/media", wallet, { op: "media.put", params }, { bodyOf }),
    );
  }

  async function getDescriptor(server: string): Promise<unknown> {
    return jsonOrRefuse(await request(`${trimUrl(server)}/server/descriptor`));
  }

  async function getOrThrow<T>(server: string, path: string): Promise<T> {
    return parseOrThrow(await request(routeUrl(server, path), { headers: JSON_ACCEPT }));
  }

  async function postSignedOrThrow<T>(
    server: string,
    path: string,
    wallet: LinkedWallet,
    intent: SignIntent,
  ): Promise<T> {
    return parseOrThrow(await sendSigned(server, path, wallet, intent, { headers: JSON_ACCEPT }));
  }

  // Bytes are hashed, never signed: the hash in the signed params is the integrity link.
  async function uploadSignedOrThrow<T>(
    server: string,
    path: string,
    wallet: LinkedWallet,
    intent: { op: string; params: Record<string, unknown> },
    dataBase64: string,
  ): Promise<T> {
    const bodyOf = (env: OpEnvelope) => ({ env, data: dataBase64 });
    return parseOrThrow(
      await sendSigned(server, path, wallet, intent, { headers: JSON_ACCEPT, bodyOf }),
    );
  }

  async function verifyServer(
    address: string,
    options: VerifyServerOptions = {},
  ): Promise<ServerEntry & { descriptor: ReceivedDescriptor }> {
    const origin = normalizeServerUrl(address);
    // A blank address has no server to ask; fetching "" would ask whatever origin the caller runs on.
    if (origin === null) throw new Error("no server address");
    // Handed over as received; `verifyDescriptor` shape-checks it and signs off on the raw body, so
    // a field a newer server signed still verifies.
    const descriptor: unknown = await getOrThrow(origin, "/server/descriptor");
    if (!verifyDescriptor(descriptor))
      throw new Error("descriptor is malformed or does not verify");
    const found =
      options.keepAddress === true
        ? { origin, descriptor }
        : await canonicalOrigin(origin, descriptor);
    hosts.learn(found.origin, found.descriptor);
    return { ...found, verified: true };
  }

  // `doc/spec/discovery.md` §7. An unreachable or unverifiable server comes back `verified: false`,
  // so the caller can flag it instead of trusting an unsigned coverage claim.
  async function addServer(address: string): Promise<ServerEntry> {
    try {
      return await verifyServer(address);
    } catch {
      return { origin: normalizeServerUrl(address) ?? "", descriptor: null, verified: false };
    }
  }

  /**
   * The origin a verified server is saved under: its own, from the descriptor's `host`, when the
   * player reached it by another name (a domain in front of a hosted server, say) and its own name
   * answers with the same key; the typed one otherwise. Every id the server mints carries its own
   * name, and {@link resolveServerForId} routes an id to the saved origin whose authority matches,
   * so a server saved under an alias would send its own ids elsewhere. A name that does not answer
   * (`localhost:3001` reached over the LAN from a phone) is not adopted: the typed origin stays.
   */
  async function canonicalOrigin(
    origin: string,
    descriptor: ReceivedDescriptor,
  ): Promise<{ origin: string; descriptor: ReceivedDescriptor }> {
    const typed = { origin, descriptor };
    // The router's own rule: an id's host already finds this origin, so nothing to adopt.
    if (knownServerForHost(descriptor.host, [origin]) !== undefined) return typed;
    // A host outside the id host class can be nobody's `@host`, so it names nothing to adopt; and a
    // name the server chose never takes a player from https to http.
    if (!ID_HOST_RE.test(descriptor.host)) return typed;
    const own = originForHost(descriptor.host);
    if (origin.startsWith("https://") && !own.startsWith("https://")) return typed;
    try {
      const again: unknown = await getDescriptor(own);
      if (verifyDescriptor(again) && again.key === descriptor.key)
        return { origin: own, descriptor: again };
    } catch {
      // Not reachable by its own name from here; the typed address is how this client finds it.
    }
    return typed;
  }

  // `/health` is cheap and checks no dependency. The short default timeout makes a stalled ping fail
  // fast instead of waiting out the normal request timeout.
  async function pingServer(server: string, timeoutMs = 5000): Promise<number | null> {
    const start = now();
    try {
      const res = await request(`${trimUrl(server)}/health`, {}, timeoutMs);
      return res.ok ? now() - start : null;
    } catch {
      return null;
    }
  }

  // `rooms` has no default on purpose, so no game's list becomes another's. The wire still takes one
  // `types` list, with `scout` among the room types. The live map socket is not widened by `games`:
  // a socket carries the client's own game for its whole life.
  async function discoverCells(
    server: string,
    cells: readonly string[],
    options: DiscoverOptions,
  ): Promise<DiscoveryResponse> {
    const { rooms, scouts, games } = options;
    if (rooms?.includes(SCOUT_TYPE))
      throw new TypeError('discoverCells: "scout" is not a room type; pass scouts: true');
    if (rooms?.length === 0 && !scouts)
      throw new TypeError("discoverCells: ask for at least one room type or for scouts");
    const q = new URLSearchParams({ cells: cells.join(","), ...gamesParam(games) });
    // An absent `types` is every room and every scout, and an empty one every room and no scout.
    if (rooms !== null) q.set("types", (scouts ? [...rooms, SCOUT_TYPE] : rooms).join(","));
    else if (!scouts) q.set("types", "");
    return jsonOrRefuse(await request(`${trimUrl(server)}/discovery?${q.toString()}`));
  }

  async function resolveRoom(
    server: string,
    id: string,
    games?: readonly string[] | null,
  ): Promise<Room | null> {
    const q = new URLSearchParams(gamesParam(games)).toString();
    const res = await request(
      `${trimUrl(server)}/rooms/${encodeURIComponent(id)}${q === "" ? "" : `?${q}`}`,
    );
    // A caller may delete a saved room on `null`, so only the server's own `unknownRoom` gives it.
    // Handed back as received, so `mintedBy` verifies over the raw room and a field a newer server
    // adds still reads; but a body that is no object at all, a JSON `null` included, is no room.
    return answerOrAbsent(res, "unknownRoom", (room) =>
      typeof room === "object" && room !== null && !Array.isArray(room)
        ? (room as Room)
        : undefined,
    );
  }

  // A server's news feed (`GET /server/news`). The feed is signed, so it is checked over the raw body before any
  // post is read, and a feed that fails the check is a fault: no server sends one.
  async function fetchNews(
    server: string,
    key: string,
    options: { game?: string | null } = {},
  ): Promise<NewsRead | null> {
    const game = options.game === undefined ? config.game : options.game;
    if (game != null && !conformsTo(gameSlugSchema, game))
      throw new TypeError(`fetchNews: ${JSON.stringify(game)} is not a game slug`);
    const q = game == null ? "" : `?${new URLSearchParams({ game }).toString()}`;
    const res = await request(`${trimUrl(server)}/server/news${q}`);
    return answerOrAbsent(res, "unknownRoute", (body) => {
      if (!verifyNews(body) || body.key !== key) return undefined;
      return { feed: body, posts: newsFeedReadSchema.parse(body).posts as NewsPost[] };
    });
  }

  /**
   * The status split shared by the opt-in location reads (`getGeocode`/`getPlaces`/…): each is an
   * unsigned GET to a capability that 404s when disabled. The server's own `unknownRoute` 404 ⇒
   * `null` (capability off, or an unknown place), as `resolveRoom` reads `unknownRoom`. Any other
   * refusal (a `400` for a malformed or too-coarse geohash, a `429`) throws its `ApiError`, and a
   * fault (a 5xx, the `503` upstream-unavailable, a proxy's page) a `ServerError`. A 2xx body is
   * `safeParse`d, and a body that is not JSON or not of the read's shape is a fault too, so `null`
   * never stands for a reply the server did not mean.
   */
  async function readLocation<T>(url: string, schema: ReadSchema<T>): Promise<T | null> {
    return answerOrAbsent(await request(url), "unknownRoute", (body) => {
      const parsed = schema.safeParse(body);
      return parsed.success ? parsed.data : undefined;
    });
  }

  async function getGeocode(server: string, geohash: string): Promise<GeocodeResult | null> {
    const q = new URLSearchParams({ geohash });
    return readLocation(`${trimUrl(server)}/geocode?${q.toString()}`, geocodeResultReadSchema);
  }

  // beacon.server `doc/spec/places.md` §5. An unsigned read, so the body is `safeParse`d.
  async function getPlaces(
    server: string,
    cells: string[],
    categories?: PlaceCategory[],
  ): Promise<PlacesQueryResult | null> {
    const q = new URLSearchParams({
      cells: cells.join(","),
      ...(categories && categories.length > 0 ? { categories: categories.join(",") } : {}),
    });
    return readLocation(`${trimUrl(server)}/places?${q.toString()}`, placesQueryResultReadSchema);
  }

  // beacon.server `doc/spec/place-proposals.md` §4.2. The subcategory is a bounded slug rather than a
  // wire enum, so this read is the only way a client knows what to offer.
  async function getPlaceTaxonomy(server: string): Promise<PlaceTaxonomy | null> {
    return readLocation(`${trimUrl(server)}/places/taxonomy`, placeTaxonomyReadSchema);
  }

  // beacon.server `doc/spec/places.md` §5. An unsigned read, so the body is `safeParse`d.
  async function getPlaceDetail(server: string, unique: string): Promise<PlaceDetail | null> {
    return readLocation(
      `${trimUrl(server)}/places/${encodeURIComponent(unique)}`,
      placeDetailReadSchema,
    );
  }

  // beacon.server `doc/spec/place-proposals.md` §5. The first player write to a places server, so the
  // submission is attributed, rate-limited and block-gated like any other signed op.
  function proposePlace(
    server: string,
    wallet: LinkedWallet,
    params: PlaceProposeParams,
    nonce?: string,
  ): Promise<ProposeResult> {
    return postSigned(server, "/places/propose", wallet, {
      op: "places.propose",
      params,
      ...(nonce ? { nonce } : {}),
    });
  }

  // A signed read, scoped by the server to the verified actor, with no way to list anyone else's: a
  // contribution ties a DID to a point in the world, so an open listing would disclose locations.
  // Always sends a `limit`, so a full page is known to be full and `nextCursor` can say so.
  async function fetchMyProposals(
    server: string,
    wallet: LinkedWallet,
    params: PlaceProposalsFetchParams = {},
  ): Promise<MyProposalsResult> {
    const limit = params.limit ?? PROPOSALS_PAGE;
    const result = await postSigned<MyProposalsResult>(server, "/places/proposals/fetch", wallet, {
      op: "places.proposals.fetch",
      params: { ...params, limit },
    });
    const last =
      result.ok && result.proposals?.length === limit ? result.proposals.at(-1) : undefined;
    return last ? { ...result, nextCursor: last.id } : result;
  }

  function sendMail(
    server: string,
    wallet: LinkedWallet,
    to: DidKey,
    body: string,
  ): Promise<MailboxSendResult> {
    return postSigned(server, "/mailbox", wallet, { op: "mailbox.send", params: { to, body } });
  }

  // A signed op whose answer is read through `schema`, a read twin, and whose refusal is returned. A
  // body the twin cannot read is no answer, so a fault.
  async function postSignedRead<T>(
    server: string,
    path: string,
    wallet: LinkedWallet,
    intent: { op: string; params: Record<string, unknown> },
    schema: ReadSchema<T>,
  ): Promise<T> {
    const res = await sendSigned(server, path, wallet, intent);
    return answerOrRefusal<T, T>(res, (body) => {
      const read = schema.safeParse(body);
      return read.success ? read.data : undefined;
    });
  }

  // Read through the read twin, so a player never shows as admitted on a value this build cannot read.
  function requestAccess(
    server: string,
    wallet: LinkedWallet,
    note?: string,
  ): Promise<AccessReply> {
    return postSignedRead<AccessReply>(
      server,
      "/access/request",
      wallet,
      {
        op: "access.request",
        params: note ? { note } : {}, // an empty note is no note, not a refused request
      },
      accessResultReadSchema,
    );
  }

  function fetchAccess(server: string, wallet: LinkedWallet): Promise<AccessReply> {
    return postSignedRead<AccessReply>(
      server,
      "/access/status",
      wallet,
      { op: "access.status", params: {} },
      accessResultReadSchema,
    );
  }

  function report(
    server: string,
    wallet: LinkedWallet,
    target: ReportTarget,
    reason: ReportReason,
    note?: string,
  ): Promise<ReportReply> {
    return postSignedRead<ReportReply>(
      server,
      "/reports",
      wallet,
      {
        op: "reports.file",
        params: { target, reason, ...(note ? { note } : {}) }, // an empty note is no note
      },
      reportsFileResultReadSchema,
    );
  }

  // Read through the read twin, so a report about a target this build cannot read is left out and
  // an unknown state reads as `open`.
  function fetchMyReports(
    server: string,
    wallet: LinkedWallet,
    params: ReportsMineParams = {},
  ): Promise<MyReportsReply> {
    return postSignedRead<MyReportsReply>(
      server,
      "/reports/mine",
      wallet,
      { op: "reports.mine", params: { ...params } },
      reportsMineResultReadSchema,
    );
  }

  // A fresh nonce every call: the server answers a reused read nonce with 409 instead of replaying a
  // captured inbox read.
  function fetchMail(server: string, wallet: LinkedWallet): Promise<MailboxFetchResult> {
    return postSigned(server, "/mailbox/fetch", wallet, { op: "mailbox.fetch", params: {} });
  }

  function ackMail(server: string, wallet: LinkedWallet, ids: string[]): Promise<MailboxAckResult> {
    return postSigned(server, "/mailbox/ack", wallet, { op: "mailbox.ack", params: { ids } });
  }

  // `doc/spec/mailbox-client.md` §8. Kept beside the REST mailbox ops so every mailbox op name and
  // the fresh-nonce rule live in one place.
  function buildMailboxSubscribe(wallet: LinkedWallet): OpEnvelope {
    return sign(wallet, MAILBOX_SUBSCRIBE);
  }

  // Rejects only when the wallet can't sign: the socket is open by now, and an envelope without a
  // host still subscribes.
  async function signMailboxSubscribe(server: string, wallet: LinkedWallet): Promise<OpEnvelope> {
    const host = await hosts.hostFor(server).catch(() => undefined);
    return sign(wallet, { ...MAILBOX_SUBSCRIBE, host });
  }

  async function publishProfile(server: string, profile: ProfileDoc): Promise<ProfileWriteResult> {
    return profileWrite(await request(`${trimUrl(server)}/profiles`, jsonPost(profile)));
  }

  async function removeProfile(
    server: string,
    removal: ProfileRemoval,
  ): Promise<ProfileWriteResult> {
    // Good on the server it names, so no other gets it. The answer is the one that server would give.
    if (!isHostAt(removal.host, server)) return { ok: false, error: "invalid" };
    return profileWrite(await request(`${trimUrl(server)}/profiles/remove`, jsonPost(removal)));
  }

  async function fetchProfile(server: string, did: string): Promise<ProfileDoc | null> {
    try {
      const res = await request(`${trimUrl(server)}/profiles/${encodeURIComponent(did)}`);
      if (!res.ok) return null; // 404 (not here) or 5xx (transient): try elsewhere
      // Shape-checked, handed back as received for `verifyProfile`, so a field a newer
      // app signed still verifies.
      const body: unknown = await res.json().catch(() => null);
      return conformsTo(profileDocReadSchema, body) ? body : null;
    } catch {
      return null; // network/timeout: best-effort, never throws
    }
  }

  async function fetchBestProfile(
    origins: readonly string[],
    did: string,
  ): Promise<ProfileDoc | null> {
    return bestVerifiedProfile(
      did,
      await Promise.all(origins.map((origin) => fetchProfile(origin, did))),
    );
  }

  /**
   * The read behind {@link updateProfile}, which must not write over a copy it couldn't see: only the
   * server's own `unknownProfile` means that there is none.
   */
  async function readProfile(server: string, did: DidKey): Promise<ProfileDoc | null> {
    const res = await request(`${trimUrl(server)}/profiles/${encodeURIComponent(did)}`);
    return answerOrAbsent(res, "unknownProfile", (body) =>
      conformsTo(profileDocReadSchema, body) ? body : undefined,
    );
  }

  const updateProfile = profileUpdate({
    // Bounded to the end of the reply: an update waits for every server.
    readProfile: (server, did) => inTime(server, timeoutMs, () => readProfile(server, did)),
    publishProfile: (server, profile) =>
      inTime(server, timeoutMs, () => publishProfile(server, profile)),
    now,
  });

  // `doc/spec/identity.md` §10.3. The engine checks the block, then revocation, before it loads the
  // room, so a signed `list` on a room that does not exist answers `denied` for a blocked account,
  // `deviceRevoked` for a revoked device and `unknownRoom` for a valid one, with no side effects. The
  // probe declares `code:deviceRevoked` whatever this client declares: every server in the skew
  // window knows the code, so `denied` then means only the block.
  async function probeDevice(server: string, wallet: LinkedWallet): Promise<DeviceProbe> {
    const room = `${ulid()}@probe.invalid`; // valid GlobalId shape, never placed
    // First, so a server that keeps only the first markers of a long declaration still reads it.
    const declared = formatUnderstands(["code:deviceRevoked", ...(config.understands ?? [])]);
    // A fault throws, as from every call: no verdict is ever made up from a server that failed.
    const res: unknown = await postOp(
      server,
      wallet,
      room,
      { op: "list", params: {} },
      { [UNDERSTANDS_HEADER]: declared },
    );
    if ((res as { ok?: unknown } | null)?.ok === true) return { status: "allowed" }; // can't happen
    const code = refusalCode(res);
    if (code === "unknownRoom") return { status: "allowed" };
    if (code === "deviceRevoked") return { status: "revoked" };
    if (code === "denied") return { status: "blocked" };
    // A refusal always carries its code, so only a 2xx body that is neither `ok: true` nor a
    // refusal gets here: no answer from the server, and so a fault. An op answers 200.
    if (code === undefined) throw new ServerError(200);
    return { status: "unknown", code };
  }

  // `doc/spec/app-data.md`. The calls sign one request each, and the sync is built on them.
  const appData = appDataCalls({
    request,
    sign: (wallet, intent, slug) => sign(wallet, intent, { game: slug }),
    game: config.game,
    timeoutMs,
  });
  const saves = appDataSync({
    calls: appData,
    // Bounded to the end of the reply, as the calls are: the sync waits for every server.
    fetchProfile: (server, did) =>
      inTime(server, timeoutMs, () => fetchProfile(server, did)).catch(() => null),
    publishProfile: (server, profile) =>
      inTime(server, timeoutMs, () => publishProfile(server, profile)),
    now,
  });

  // The methods' reader-facing docs sit on this object, where the type of `BeaconClient` (and so an
  // editor's hover and the SDK reference) picks them up; the functions above keep only notes for
  // maintainers.
  const live = liveChannel({
    connect: config.connect,
    understands: config.understands,
    game: config.game,
    signSubscribe: signMailboxSubscribe,
    signSubscribeAgain: (server, wallet, refused) =>
      signAgain(server, wallet, MAILBOX_SUBSCRIBE, refused),
  });

  return {
    /**
     * Sign an op without sending it, for a route whose body the client does not build. An example
     * is a binary upload with the envelope in a header.
     *
     * The envelope gets a new nonce unless `intent.nonce` is set, and this client's game slug. Use
     * {@link signFor} for an op without a `room`, so the envelope names the server it is for.
     *
     * @returns The signed envelope.
     */
    sign,
    /**
     * Sign an op for one server without sending it, for a route whose body the client does not build
     * and an op that names no room.
     *
     * The envelope is {@link sign}'s, with the server's `host` when the server takes the field
     * (`takesEnvelopeHost`) and the name is the address you call ({@link signingHost}). The client
     * reads the server's descriptor for this and keeps what it says for 10 minutes. The other signed
     * calls do the same.
     *
     * A server that was updated in between can refuse the envelope as `invalid`. The other signed calls
     * then read the descriptor again and send the op once more. Call {@link verifyServer} and then
     * `signFor` again to do that yourself.
     *
     * @param server - The origin you send the envelope to.
     * @returns The signed envelope.
     * @throws A fault ({@link isFault}) when the server can't be reached: {@link RequestTimeoutError}
     * or {@link NetworkError}.
     */
    signFor,
    /**
     * Sign an op and POST the envelope to `path` on `server`, for a signed route the client has no
     * method for.
     *
     * The game-facing methods such as `placeRoom` and `sendMail` work this way.
     *
     * @returns The reply's JSON body. The server's refusal is returned as its `{ ok: false, error }`
     * body.
     * @throws {@link ApiError} with the code `writeLocked` from a locked server, and a fault
     * ({@link isFault}): {@link ServerError}, {@link RequestTimeoutError} or {@link NetworkError}.
     * @throws `TypeError` when `path` doesn't start with `/`, before anything is signed or sent.
     */
    postSigned,
    /**
     * Send a GET to `path` on `server` and return the reply's JSON body.
     *
     * Use the `...OrThrow` methods in an operator console, where a refusal is an error to show.
     *
     * @throws {@link ApiError} for the server's refusal, with its `message` and `code`, and a
     * fault ({@link isFault}): {@link ServerError}, {@link RequestTimeoutError} or
     * {@link NetworkError}.
     * @throws `TypeError` when `path` doesn't start with `/`, before anything is signed or sent.
     */
    getOrThrow,
    /**
     * Sign an op, POST it to `path` on `server` and return the reply's JSON body.
     *
     * Every operator route takes this shape. {@link postSigned} is the game-facing form, which
     * returns a refusal instead of throwing.
     *
     * @throws {@link ApiError} for the server's refusal, with its `message` and `code`, and a
     * fault ({@link isFault}): {@link ServerError}, {@link RequestTimeoutError} or
     * {@link NetworkError}.
     * @throws `TypeError` when `path` doesn't start with `/`, before anything is signed or sent.
     */
    postSignedOrThrow,
    /**
     * Sign an op that describes a file and POST the op with the file's bytes to `path` on `server`.
     *
     * The body is `{ env, data }`: the signed envelope, and the bytes as standard base64. The bytes
     * are not signed, so the op's params must carry their hash.
     *
     * @throws {@link ApiError} for the server's refusal, with its `message` and `code`, and a
     * fault ({@link isFault}): {@link ServerError}, {@link RequestTimeoutError} or
     * {@link NetworkError}.
     * @throws `TypeError` when `path` doesn't start with `/`, before anything is signed or sent.
     */
    uploadSignedOrThrow,
    /**
     * Fetch a server's descriptor and verify its signature, and throw with the reason when the
     * server cannot be added.
     *
     * Use this where you show the player why a server failed. {@link addServer} is the form that
     * never throws, and both save a server the same way. When the descriptor names a host other
     * than the address typed, and the server answers at that host with the same key, the entry uses
     * the server's own host as its origin. A name the server gives never takes an `https` address
     * to `http`.
     *
     * @param address - The address as the player typed it, such as `beacon.example`.
     * @param options - `keepAddress: true` keeps the origin made from `address`, for an operator
     * console that reaches a server by an internal address.
     * @returns The server's entry, with `verified: true`.
     * @throws `Error` when `address` is blank or the descriptor is malformed or does not verify,
     * {@link ApiError} for the server's refusal, and a fault ({@link isFault}): {@link ServerError},
     * {@link RequestTimeoutError} or {@link NetworkError}.
     */
    verifyServer,
    /**
     * Sign an op on a room and send it to `POST /rooms/:id/ops` on `server`.
     *
     * To retry a request that failed, pass the `nonce` of the first attempt. A server that already
     * applied the op then returns the first result instead of applying the op twice.
     * {@link sendOpWithRetry} does this for you.
     *
     * @param roomId - The room's `unique@host` id.
     * @param op - The op name, such as `take` or one your room's policy declares.
     * @param nonce - The op's ULID. Defaults to a new one.
     * @returns The server's result. A refusal such as `full` or `denied` is a result with `ok:
     * false`.
     * @throws {@link ApiError} with the code `writeLocked` from a locked server, and a fault
     * ({@link isFault}): {@link ServerError}, {@link RequestTimeoutError} or {@link NetworkError}.
     */
    sendOp,
    /**
     * Send a signed op on a room and retry with the same nonce after a fault, with 3 tries in all
     * by default.
     *
     * A server that applied an earlier attempt returns that attempt's result, so the op is applied
     * once. A fault ({@link isFault}) is retried after a short wait: about 0.5 seconds before the
     * second attempt and 1.5 seconds before the third. A refusal such as `full` or `denied` is an
     * answer and is returned without a retry. A locked server's `writeLocked` is thrown at once,
     * since a lock lasts longer than the retries.
     *
     * @param retry - The number of attempts, or {@link RetryOptions} with `attempts` and `delayMs`,
     * the wait before the second attempt. A test passes `{ delayMs: 0 }` to retry at once.
     * @returns The server's result, as {@link sendOp} returns it.
     * @throws {@link ApiError} with the code `writeLocked` at once, and the last attempt's fault
     * when every attempt fails.
     */
    sendOpWithRetry,
    /**
     * Place a new room on `server` with a signed `place` op.
     *
     * Your game builds `params`: the room's type, its policy and its starting contents. Pick the
     * server with `selectCoveringServer(registry, location)`.
     *
     * @returns The result. On success `id` is the new room's `unique@host` id. On a refusal `error`
     * holds the code, and `fields` names any part of the placement the server does not know.
     * @throws {@link ApiError} with the code `writeLocked` from a locked server, and a fault
     * ({@link isFault}): {@link ServerError}, {@link RequestTimeoutError} or {@link NetworkError}.
     */
    placeRoom,
    /**
     * Report a scout's trip to `server`, so players who read that server can see the scout.
     *
     * The server computes the scout's position along the route from `scout.movement`, so a report
     * needs no position updates during the trip. The server forgets the report after `scout.ttlSec`
     * seconds (default 300), so send the same report again before then to keep the scout visible. A
     * Beacon server refuses a TTL over 1 hour by default, with `invalid`. Pick the servers with
     * `scoutReportServers`.
     *
     * @throws {@link ApiError} with the code `writeLocked` from a locked server, and a fault
     * ({@link isFault}): {@link ServerError}, {@link RequestTimeoutError} or {@link NetworkError}.
     */
    reportScout,
    /**
     * Remove a scout's report from `server` before the report expires.
     *
     * @param unique - The scout's `unique`, as in its report.
     * @throws {@link ApiError} with the code `writeLocked` from a locked server, and a fault
     * ({@link isFault}): {@link ServerError}, {@link RequestTimeoutError} or {@link NetworkError}.
     */
    cancelScout,
    /**
     * Upload a file such as an image to the media store of `server`. Compute `hash` with
     * `sha256Base64url` from `@beaconsgg/identity`.
     *
     * `hash` is the sha256 of the bytes as base64url without padding, and `size` is the byte count
     * before base64 encoding. The server hashes the bytes again and refuses the upload when either
     * does not match. The server also refuses bytes that carry EXIF or GPS metadata. A file the
     * server already holds is not stored twice: the server answers with its existing `id`, so a
     * retry is safe. Upload to the player's media host from `selectMediaHost`.
     *
     * @returns On success `id` is the file's address, `<hash>@host`, to put in a resource's
     * `media[].uris`. A refusal is returned as `{ ok: false, error }`.
     * @throws {@link ApiError} with the code `writeLocked` from a locked server, and a fault
     * ({@link isFault}): {@link ServerError}, {@link RequestTimeoutError} or {@link NetworkError}.
     */
    putMedia,
    /**
     * Fetch a server's descriptor from `GET /server/descriptor`, without checking it.
     *
     * Pass the result to `verifyDescriptor` from `@beaconsgg/identity` before you read any of it.
     * {@link addServer} fetches and verifies in one call.
     *
     * @throws {@link ApiError} for the server's refusal, such as `rateLimited`, and a fault
     * ({@link isFault}): {@link ServerError}, {@link RequestTimeoutError} or {@link NetworkError}.
     */
    getDescriptor,
    /**
     * Fetch and verify a server's descriptor, to add the server to the player's list.
     *
     * The method is best-effort and never throws. A server that cannot be reached, or whose
     * descriptor does not verify, comes back with `verified: false` and `descriptor: null`, so you
     * can show it as unverified. A verified server is saved as {@link verifyServer} saves it, under the server's
     * own host when the server answers there with the same key.
     *
     * @param address - The address as the player typed it, such as `beacon.example`. The method
     * turns the address into an origin with {@link normalizeServerUrl}.
     * @returns The entry to pass to the registry in an `add` action.
     */
    addServer,
    /**
     * Measure a server's round trip time in milliseconds with `GET /health`.
     *
     * @param timeoutMs - How long to wait, in milliseconds. Defaults to 5000.
     * @returns The time in milliseconds, or `null` when the server cannot be reached, answers
     * outside the 2xx range or runs out of time. The method is best-effort and never throws.
     */
    pingServer,
    /**
     * List the rooms of the given types and, when asked, the scouts that a server holds in `cells`,
     * with `GET /discovery`.
     *
     * Send the request to each server from `serversForCells` and merge the answers. Use the
     * client's live map channel (`client.subscribeMap`) to keep the result up to date.
     *
     * @param cells - Geohash cells, from `cellsForView` in `@beaconsgg/geo`. A
     * server takes at most 256.
     * @param options - The room types in `rooms`, whether to return `scouts`, and the `games` to
     * read (see {@link DiscoverOptions}).
     * @throws {@link ApiError} with the refusal `code` when the server refuses the query, such as
     * for too many cells or an unknown game, and a fault ({@link isFault}). Before any request the
     * method throws `TypeError` for an invalid slug in `games`, for `"scout"` in `rooms` and for
     * options that ask for nothing.
     */
    discoverCells,
    /**
     * Fetch a room's current state by its id, with `GET /rooms/:id`.
     *
     * The read is filtered by game like {@link discoverCells}. `null` therefore means the room is
     * gone, or that the room is not open to these games. Before you delete a saved room on `null`,
     * ask again with `games` set to `null`.
     *
     * Only the server's own `unknownRoom` refusal gives `null`. A reverse proxy in front of a server
     * answers its own 404 page for a few seconds while the server restarts, and that reply throws a
     * {@link ServerError} with `status` 404, like a server you cannot reach. Never delete anything
     * on a throw.
     *
     * @param id - The room's `unique@host` id.
     * @param games - Defaults to this client's own game. Pass `null` for every game.
     * @returns The room, or `null` when the server answers 404 `unknownRoom`.
     * @throws {@link ApiError} for another refusal, such as `rateLimited`, and a fault
     * ({@link isFault}), such as a proxy's 404 page while the server restarts or a 2xx reply that is
     * not a JSON object.
     */
    resolveRoom,
    /**
     * Read a server's news feed: the posts its operator published, pinned posts first and then the
     * newest. The server must offer the `news` capability (`NEWS_MARKER`).
     *
     * The feed is signed by the server's key, and `key` is the key you know for the server: the
     * `key` of the descriptor `addServer` verified. A feed signed by any other key is refused, so a
     * mirror can't put words in the server's mouth. Render a post's `body` with `parseNews` from
     * `@beaconsgg/protocol-types`.
     *
     * @param key - The server's `did:key`, from its verified descriptor.
     * @param options.game - Leaves out posts meant for other games. Defaults to this client's own
     * game. Pass `null` for every post.
     * @returns The verified feed as received and its posts as read, or `null` when the server serves
     * no news (404 `unknownRoute`).
     * @throws `TypeError` when `options.game` is not a game slug, {@link ServerError} for a feed
     * that doesn't verify or names another key, {@link ApiError} for another refusal, and a fault
     * ({@link isFault}).
     */
    fetchNews,
    /**
     * Look up the place a geohash is in, such as its city and neighborhood. The server must offer
     * the `geocode` capability.
     *
     * Pass the finest geohash you have, since the answer is as precise as the request.
     *
     * @returns The place's labels, source and attribution, or `null` when the server does not offer
     * `geocode` (its 404 `unknownRoute`).
     * @throws {@link ApiError} for another refusal, such as `invalid` or `rateLimited`, and a fault
     * ({@link isFault}), such as a proxy's 404 page while the server restarts or a 2xx reply that is
     * not of the read's shape.
     */
    getGeocode,
    /**
     * List the places in `cells` from a server that offers the `places` capability, optionally only
     * those in `categories`.
     *
     * The server answers from its own dataset, so an area it has no data for gives an empty list.
     *
     * @returns The places, or `null` when the server does not offer `places` (its 404
     * `unknownRoute`).
     * @throws {@link ApiError} for another refusal, such as `invalid` or `rateLimited`, and a fault
     * ({@link isFault}), such as a proxy's 404 page while the server restarts or a 2xx reply that is
     * not of the read's shape.
     */
    getPlaces,
    /**
     * Fetch the place categories and subcategories a server accepts, for a form that proposes a
     * place.
     *
     * A new place needs both a category and a subcategory, and each subcategory belongs to one
     * category, so always read the pair. The list changes only with a server release, so you can
     * cache it for a long time.
     *
     * @returns The categories, or `null` when the server does not offer `places` (its 404
     * `unknownRoute`).
     * @throws {@link ApiError} for another refusal, such as `invalid` or `rateLimited`, and a fault
     * ({@link isFault}), such as a proxy's 404 page while the server restarts or a 2xx reply that is
     * not of the read's shape.
     */
    getPlaceTaxonomy,
    /**
     * Fetch one place's full detail with the fields the list leaves out: `geometry`, the longer
     * description fields and a summary of where the data came from.
     *
     * @param unique - The place's `unique`.
     * @returns The place, or `null` when the server does not offer `places`, does not know the
     * place or has retired it (its 404 `unknownRoute`).
     * @throws {@link ApiError} for another refusal, such as `invalid` or `rateLimited`, and a fault
     * ({@link isFault}), such as a proxy's 404 page while the server restarts or a 2xx reply that is
     * not of the read's shape.
     */
    getPlaceDetail,
    /**
     * Submit a new place or a change to a place for an operator to review.
     *
     * Success means the server recorded a `pending` proposal. Nothing is published until an
     * operator approves it. A refusal is returned as `{ ok: false, error, message }`: `rateLimited`
     * or `tooManyPending` for a limit, `unknownRoute` for a server that takes no proposals, and
     * other codes for a bad field.
     *
     * @param nonce - Pass the same ULID when you retry the same proposal. The server keeps one
     * result per nonce, so a retry after a lost reply does not create a second pending proposal or
     * use up another of the player's pending slots.
     * @throws {@link ApiError} with the code `writeLocked` from a locked server, and a fault
     * ({@link isFault}): {@link ServerError}, {@link RequestTimeoutError} or {@link NetworkError}.
     */
    proposePlace,
    /**
     * List the player's own place proposals and what became of them, with a request signed by
     * `wallet`.
     *
     * Each proposal carries its `status`. A decided proposal also names the reviewer, the time and
     * the reason. No player can list anyone else's proposals. The list is newest first, one page at
     * a time.
     *
     * @param params - An optional `status` filter, a `limit` from 1 to 200 (default 50) and a
     * `cursor`: the previous page's `nextCursor`.
     * @returns The page, with `nextCursor` when the page is full.
     * @throws {@link ApiError} with the code `writeLocked` from a locked server, and a fault
     * ({@link isFault}): {@link ServerError}, {@link RequestTimeoutError} or {@link NetworkError}.
     */
    fetchMyProposals,
    /**
     * Ask the operator of `server` to let the `wallet` account write there, with an optional note
     * of up to 280 characters.
     *
     * Only a server at the `request` level that lists the `access:members` marker
     * (`enforcesAccess`) takes a request. Publish the player's profile there first (see
     * `AccessRequestParams`). Bound a note with `accessNoteSchema`.
     *
     * @returns The server's access level and the player's `status` afterwards. A `private` server
     * refuses with `denied`, returned as `{ ok: false, error }`.
     * @throws {@link ApiError} with the code `writeLocked` from a locked server, and a fault
     * ({@link isFault}): {@link ServerError}, {@link RequestTimeoutError} or {@link NetworkError}.
     */
    requestAccess,
    /**
     * Ask `server` where the `wallet` account stands: `member`, `pending`, `declined` or `none`.
     *
     * Every player is a member of an `open` server. Ask only a server that lists the
     * `access:members` marker (`enforcesAccess`); another refuses with `unknownRoute`.
     *
     * @returns The server's access level and the player's `status`. A refusal is returned as
     * `{ ok: false, error }`.
     * @throws {@link ApiError} with the code `writeLocked` from a locked server, and a fault
     * ({@link isFault}): {@link ServerError}, {@link RequestTimeoutError} or {@link NetworkError}.
     */
    fetchAccess,
    /**
     * Report a player, room, item, media file or scout to the operator of `server`, signed by
     * `wallet` and naming this client's game. The server must offer the `reports` service
     * (`REPORTS_MARKER`).
     *
     * The server keeps a snapshot of the target as it is now. The player has one open report per
     * target. Reporting the same target again while that report is open replaces its reason and
     * note and returns the same `id`. Any account the server hasn't blocked may report, whether or
     * not it is a member.
     *
     * @param target - What the report is about (`ReportTarget`). A room or an item names the room
     * by its `unique@host` id, and the server refuses a host that isn't its own.
     * @param reason - Why, such as `harassment` (`REPORT_REASONS`).
     * @param note - Details for the operator, up to 500 characters (`MAX_REPORT_NOTE`). An empty
     * note is sent as none.
     * @returns On success `id` is the report's ULID. A refusal is returned as `{ ok: false, error }`,
     * such as `invalid` for a target the server doesn't hold or `rateLimited`.
     * @throws {@link ApiError} with the code `writeLocked` from a locked server, and a fault
     * ({@link isFault}): {@link ServerError}, {@link RequestTimeoutError} or {@link NetworkError}.
     */
    report,
    /**
     * List the reports the `wallet` account filed on `server`, the latest filed first, with the
     * `state` of each: `open`, `actioned` or `dismissed`. The list comes one page at a time.
     *
     * The operator's note and the action taken are never shown to the player. A report about a
     * target type this build doesn't know is left out, and an unknown state reads as `open`.
     *
     * @param params - An optional `limit` from 1 to 100 and a `cursor`: the previous page's
     * `nextCursor`. The server picks the page size when `limit` is absent.
     * @returns The page, with `nextCursor` when another page follows. A refusal is returned as
     * `{ ok: false, error }`.
     * @throws {@link ApiError} with the code `writeLocked` from a locked server, and a fault
     * ({@link isFault}): {@link ServerError}, {@link RequestTimeoutError} or {@link NetworkError}.
     */
    fetchMyReports,
    /**
     * Send a message to the account `to` through the mailbox on `server`.
     *
     * The server never reads `body`, so encode it in your game's own format. Send to the
     * recipient's mailbox host, as their profile names it. A Beacon server accepts 256 bytes of
     * UTF-8 by default (`BEACON_MAILBOX_MAX_BODY`), and answers `tooLarge` for a longer body. No
     * server accepts more than `MAX_MAILBOX_BODY` bytes. Measure a body with `mailboxBodyBytes`
     * from `@beaconsgg/protocol-types`.
     *
     * @param to - The recipient's account `did:key`.
     * @returns On success `id` is the message's id. A refusal is returned as `{ ok: false, error
     * }`.
     * @throws {@link ApiError} with the code `writeLocked` from a locked server, and a fault
     * ({@link isFault}): {@link ServerError}, {@link RequestTimeoutError} or {@link NetworkError}.
     */
    sendMail,
    /**
     * Fetch the messages waiting for the `wallet` account on `server` that have not expired.
     *
     * A message stays until the message expires or you delete it with {@link ackMail}.
     *
     * @throws {@link ApiError} with the code `writeLocked` from a locked server, and a fault
     * ({@link isFault}): {@link ServerError}, {@link RequestTimeoutError} or {@link NetworkError}.
     */
    fetchMail,
    /**
     * Delete delivered messages from the `wallet` account's mailbox on `server`, by id.
     *
     * @param ids - The ids of the messages to delete, at most `MAX_MAILBOX_ACK_IDS` (256).
     * @returns On success `deleted` is the number of messages deleted.
     * @throws {@link ApiError} with the code `writeLocked` from a locked server, and a fault
     * ({@link isFault}): {@link ServerError}, {@link RequestTimeoutError} or {@link NetworkError}.
     */
    ackMail,
    /**
     * Sign the subscription for the live mailbox channel.
     *
     * The envelope carries this client's game slug, so the socket receives only this game's mail.
     *
     * @deprecated Pass the wallet to `client.subscribeMailbox` instead, which signs a subscription
     * that names the server. Leaves in 3.0.0 at the earliest.
     */
    buildMailboxSubscribe,
    /**
     * Change the player's profile and publish it on every server: the name, the avatar, the devices,
     * the services or the app data servers (`doc/spec/identity.md` §6).
     *
     * A profile is signed whole, and the newest version replaces the one before. The method reads
     * every server's copy first and starts from the newest one, so a change by another device or
     * another game stays. It keeps each revocation that any copy has, drops devices whose authorization
     * has expired, and starts again when another device publishes at the same moment. The profile also
     * goes to the servers that keep the player's saves for other games.
     *
     * @example
     * ```ts
     * const { status, profile, missed } = await client.updateProfile({
     *   wallet,
     *   origins: registry.servers.map((s) => s.origin),
     *   profile: saved.profile, // the newest one your app holds
     *   revokeDevices: [lostPhone],
     * });
     * await store({ profile, missed }); // on `partial`, go on later with the servers in `missed`
     * ```
     *
     * @returns How the change came out on each server. A server that fails never stops the others.
     * @throws `ProfileTooLargeError` from `@beaconsgg/identity` when the profile is over 64 KiB.
     */
    updateProfile,
    /**
     * Publish the player's signed profile to `server` with `POST /profiles`.
     *
     * Use {@link updateProfile} to change a profile. This method sends one that you built yourself with
     * `buildProfile` from `@beaconsgg/identity`.
     *
     * @returns `{ ok: true }`, or `{ ok: false, error }` with the server's refusal code, such as
     * `stale` (409) when the server holds the same or a newer version. A server that can remove
     * profiles sends the held `version` with `stale`, also after a removal, when `fetchProfile`
     * finds nothing to read the version from.
     * @throws {@link ApiError} with the code `writeLocked` from a locked server, and a fault
     * ({@link isFault}): {@link ServerError}, {@link RequestTimeoutError} or {@link NetworkError}.
     * A fault is never returned as a failed publish.
     */
    publishProfile,
    /**
     * Ask `server` to drop the player's published profile with `POST /profiles/remove`.
     *
     * Build the removal with `buildProfileRemoval` from `@beaconsgg/identity`, made out to the host
     * that `signingHost` returns and at a version above every profile the player published. The server keeps
     * only the account, the version and the revoked devices, and `fetchProfile` then answers `null`.
     * Publish a profile at a higher version to bring it back. Sending the same removal again
     * answers `{ ok: true }`, so retry it after a fault.
     *
     * @returns `{ ok: true }`, or `{ ok: false, error }` with the server's refusal code: `stale`
     * (409) with the held `version` when the server holds the same or a newer version, `invalid`
     * (400) for a bad signature or a removal made out to another host, and `unknownRoute` (404)
     * from a server that predates profile removal. A removal whose `host` isn't the address in
     * `server` is answered `invalid` here and not sent.
     * @throws {@link ApiError} with the code `writeLocked` from a locked server, and a fault
     * ({@link isFault}), as from {@link publishProfile}.
     */
    removeProfile,
    /**
     * Fetch an account's profile from one server with `GET /profiles/:id`, without verifying it.
     *
     * Check the profile with `verifyProfile` from `@beaconsgg/identity` before you show its name or
     * picture. A server cannot forge a signed profile, but it can serve an old one or another
     * account's. {@link fetchBestProfile} asks several servers and verifies.
     *
     * @param did - The account's `did:key`.
     * @returns The profile, or `null` when the server has none, cannot be reached or sends a
     * malformed reply. The method is best-effort and never throws, even for a fault.
     */
    fetchProfile,
    /**
     * Fetch an account's profile from every server in `origins` and return the newest copy that
     * verifies.
     *
     * @param did - The account's `did:key`.
     * @returns The verified profile with the highest `version`, or `null` when no server holds a
     * copy that verifies. The method is best-effort and never throws, even for a fault.
     */
    fetchBestProfile,
    /**
     * Ask `server` whether it still accepts ops from the device in `wallet`, without changing
     * anything.
     *
     * Use this to find out whether the player revoked this device from another device, or the
     * server's operator blocked the account. Ask each server on the player's list, and catch per
     * server: a server that fails gives no verdict.
     *
     * @returns The verdict in `status`: `allowed`, `revoked`, `blocked` or `unknown`. On `unknown`,
     * `code` holds the server's refusal code (see {@link DeviceProbe}).
     * @throws {@link ApiError} with the code `writeLocked` from a locked server, and a fault
     * ({@link isFault}): {@link ServerError}, {@link RequestTimeoutError} or {@link NetworkError}.
     */
    probeDevice,
    /**
     * Keep one of the game's saves in step on every app data server: read what each server holds,
     * merge what this device hasn't seen and write the result back (`doc/spec/app-data.md` §7).
     *
     * Call the method when the game opens, after a change worth keeping and when the player leaves.
     * Pass the data and the `base` the last sync returned, then store the returned `data` and `base`
     * together in one write. Your `merge` runs only when another device changed the save too.
     *
     * With the status `unsaved` and `writerRevoked`, the data is the save of a device the player
     * revoked. Ask the player before you store that data.
     *
     * The save is encrypted before it leaves the device, so no server can read it. One server that
     * is down or full never stops the others: read `status`, and each server's outcome in `servers`.
     * Two syncs of one save with the same `store` run one after the other.
     *
     * @throws `TypeError` when neither `game` nor the client names a game, or when `base` belongs to
     * another save. `AppDataError` with `tooLarge` for data over the size cap, and with
     * `noAccountKey` for a linked device that has no reader list. Any error from your `merge` or
     * `codec`. Nothing is written when the method throws before the first write.
     *
     * @example
     * ```ts
     * const result = await client.syncAppData({
     *   servers: selectAppDataServers(registry),
     *   wallet,
     *   name: "main",
     *   local: saved.data,
     *   base: saved.base,
     *   store: AsyncStorage,
     *   profile,
     *   merge: ({ local, remote }) => ({ cards: [...new Set([...local.cards, ...remote.cards])] }),
     * });
     * if (result.status === "unsaved" && result.writerRevoked) askAboutLostPhone(result);
     * else await save({ data: result.data, base: result.base });
     * ```
     */
    syncAppData: saves.sync,
    /**
     * Delete one save on every server given, and record the deletion so the player's other devices
     * delete their copy at their next sync. A deletion needs no membership and has no write limit.
     *
     * Delete the data on this device yourself, with its `base`. A server that didn't answer keeps its
     * copy until you call the method again or another device syncs.
     *
     * @returns Each server's outcome, and `ok` when all of them deleted the save.
     */
    deleteAppData: saves.deleteOne,
    /**
     * Delete everything the account keeps on the servers given, in every game.
     *
     * Use this when a player deletes their account. `openProfileAppData` in `@beaconsgg/identity`
     * lists the servers of every game, so read that list first and remove the profile last. Pass each
     * origin to {@link addServer} to get its entry. The servers you don't pass keep their copies.
     *
     * @returns Each server's outcome, and `ok` when all of them deleted everything.
     */
    deleteAllAppData: saves.deleteEverything,
    /**
     * Change which linked devices can open a game's saves, or tell them that the game's servers
     * changed. Needs the account root (`doc/spec/app-data.md` §6).
     *
     * Call the method after the player removes a linked device or picks other servers for the game.
     * A new list goes to every server, and existing saves are encrypted once more for a device that
     * was added. Without linked devices there is nothing to do, and `readers` comes back `null`.
     *
     * Taking a device off the list keeps it from opening later saves. Also revoke the device in the
     * player's profile, so servers refuse its requests.
     *
     * Pass the list your app keeps as `readers`. A server that doesn't answer may have a newer list
     * than the others, which would later undo this change. Without `readers` the method therefore needs
     * an answer from every server. Leave a server that is gone for good out of `formerServers`.
     *
     * @throws `Error` when a server didn't answer and you passed no `readers`, when a newer app wrote the
     * list and when the list would have more than 8 devices.
     */
    updateAppDataReaders: saves.updateReaders,
    /**
     * Approve another game's request to be linked to this account, for that one game
     * (`doc/spec/app-data.md` §6.2). Needs the account root.
     *
     * Read the request with `readAppDataLink`. Show the player which game is asking and that linking
     * lets the game act as their account, and call this only after they agree. Then publish a profile
     * that lists the new device and names the game's servers, and send `text` back to the game.
     *
     * @returns The new device's authorization, the new reader list and the answer as `text`.
     * @throws `TypeError` without a server, `Error` when the profile revokes the device, and as
     * {@link updateAppDataReaders} does.
     */
    approveAppDataLink: saves.approveLink,
    /**
     * Ask one server which saves it holds for this account and game, without downloading any of
     * them. {@link syncAppData} does this for you.
     *
     * Nothing in the reply is verified. Check a header with `verifyAppDataHeader` in
     * `@beaconsgg/identity`, the reader list with `verifyAppDataReaders` and `deletedAll` with
     * `verifyAppDataDeleteAll`.
     *
     * @param server - The server's entry. The request is signed for the server's own name, so the
     * entry has to be verified.
     * @param names - The saves to ask about, at most 64. Leave the list out for every save.
     * @returns The saves, or the server's refusal as `{ ok: false, error }`.
     * @throws {@link ApiError} with the code `writeLocked` from a locked server, a fault
     * ({@link isFault}), and `TypeError` for an unverified server or a missing `game`.
     */
    checkAppData: appData.check,
    /**
     * Download one save from one server, still encrypted. {@link syncAppData} does this for you.
     *
     * Check the header with `verifyAppDataHeader`, and open `data`, which is base64, with
     * `openAppData`. Both are in `@beaconsgg/identity`.
     *
     * @param options - Pass the `size` from the header {@link checkAppData} returned. The timeout then
     * fits the save.
     * @returns The save, or the server's refusal as `{ ok: false, error }`. `save` is absent when the
     * server holds nothing under the name.
     * @throws As {@link checkAppData} does.
     */
    fetchAppData: appData.fetch,
    /**
     * Write one encrypted save, or the record of its deletion, to one server. {@link syncAppData}
     * does this for you.
     *
     * The write goes through only while the server holds exactly the record that `ifHash` names.
     * Otherwise the server refuses it as `stale` and sends what it holds in `save`.
     *
     * @returns The save as the server now holds it, or the refusal as `{ ok: false, error }`.
     * @throws As {@link checkAppData} does.
     */
    putAppData: (
      server: ServerEntry,
      wallet: LinkedWallet,
      { body, ...input }: AppDataPutInput,
      options?: AppDataCallOptions,
    ) => appData.put(server, wallet, { ...input, data: body && toBase64(body) }, options),
    /**
     * Give one server a newer reader list, from any device of the account. {@link syncAppData} does
     * this for you.
     *
     * @returns The version the server now holds, or the refusal as `{ ok: false, error }`: `stale`
     * with the newer list in `readers` when the server already has one.
     * @throws As {@link checkAppData} does.
     */
    putAppDataReaders: appData.putReaders,
    /**
     * Open a socket to a room's live channel and call `onDelta` with each change to the room.
     *
     * Apply the changes in `version` order. When a `version` is skipped, read the room again with
     * `client.resolveRoom`. `onReconnect` runs after each reconnect, but not after the first
     * connect. Read the room again there too, since a change made while the socket was down may
     * have no later change to reveal the gap.
     *
     * @param origin - The origin of the server that holds the room.
     * @param roomId - The room's `unique@host` id.
     * @returns A handle for this subscription: `disconnect()` ends it, and `connected` is `true`
     * while its socket is connected. Only those two members are promised. A later release may share
     * one socket between the subscriptions to a server, and `disconnect()` then still ends only this
     * one.
     * @throws `Error` when the client was created without `connect`.
     */
    subscribeRoom: live.subscribeRoom,
    /**
     * Open a socket to a server's live map channel and call `onMap` with each change to the rooms
     * and scouts in the watched cells.
     *
     * Open one socket for each server that covers the view. `cellsToWatch` returns the cells to
     * watch, from `liveCellsForView` in `@beaconsgg/geo`. The socket sends the cells again after
     * each reconnect. After a pan or zoom, send the new cells with `pushCells`. When
     * `liveCellsForView` reports `capped`, return `[]` and poll discovery instead with
     * `pollDiscovery`.
     *
     * Apply each change with `applyMapDelta`. `onReconnect` runs after each reconnect, but not
     * after the first connect. Read discovery again there, since changes made while the socket was
     * down are not sent again.
     *
     * Every cell must be a geohash of 5 characters, at most 256 of them. `subscribeMap` calls
     * `cellsToWatch` once before it returns, to check the first set. `onRefused` runs with a later
     * set that breaks the rule or that the server refuses. The server then keeps the cells it had,
     * which on a new connection is none.
     *
     * @returns The socket. Call `disconnect()` on it to stop.
     * @throws `Error` when the client was created without `connect`.
     * @throws `RangeError` when the first `cellsToWatch()` breaks the rule above.
     */
    subscribeMap: live.subscribeMap,
    /**
     * Open a socket to the player's mailbox host and call `onMail` with each message as it arrives.
     *
     * Pass the player's wallet: the socket signs a new subscription on each connect, so only the
     * account owner receives the mail, and only this client's game's. Only mail sent while the socket
     * is connected arrives here. `onReconnect` runs after each reconnect, and after the socket had to
     * sign its subscription a second time, but not after an ordinary first connect. Call
     * `client.fetchMail` there to catch up.
     *
     * @param server - The origin of the player's mailbox host, from `selectMailboxHost`.
     * @param subscriber - The wallet. A function that returns a signed subscription still works, for
     * a game written before 1.11.0.
     * @returns A handle for this subscription: `disconnect()` ends it, and `connected` is `true`
     * while its socket is connected. Only those two members are promised. A later release may share
     * one socket between the subscriptions to a server, and `disconnect()` then still ends only this
     * one.
     * @throws `Error` when the client was created without `connect`.
     */
    subscribeMailbox: live.subscribeMailbox,
    /**
     * Open a socket to a server's live channel and call `onNotice` when its operator publishes or
     * updates a news post. The notice carries the post without its body: read the whole post with
     * `fetchNews` when the player opens it.
     *
     * The server sends a notice for a post meant for every game, and for a post meant for this
     * client's game. Read the feed again in `onReconnect`, since notices sent while the socket was
     * down are not sent again.
     *
     * @param origin - The origin of the server.
     * @returns A handle for this subscription: `disconnect()` ends it, and `connected` is `true`
     * while its socket is connected.
     * @throws `Error` when the client was created without `connect`.
     */
    subscribeNews: live.subscribeNews,
  };
}

/**
 * What `client.fetchNews` returns: the feed exactly as the server signed it, and its posts as this
 * build reads them, with unknown fields dropped and an unknown kind read as `news`.
 */
export interface NewsRead {
  feed: ReceivedNewsFeed;
  posts: NewsPost[];
}

/**
 * The type of the client that {@link createClient} returns: the methods that sign ops, read servers
 * and open live channels.
 *
 * Every call except a best-effort one throws a fault and never returns it, so whatever such a call
 * returns is the server's own answer. The best-effort calls are `fetchProfile`, `fetchBestProfile`,
 * `pingServer` and `addServer`. The app data calls that take several servers report each one's fault
 * as `unreachable` instead of throwing it. A fault is a 5xx, a reply the server did not send (such as a proxy's
 * page), a timeout or a lost connection, and {@link isFault} is `true` for its error. A refusal is
 * the server's own `{ ok: false, error }`: a call returns it where its result has a place for it,
 * and throws it as an {@link ApiError} everywhere else ({@link isRefusal}). A locked server's
 * `writeLocked` answers no single request, so every call throws it.
 */
export type BeaconClient = ReturnType<typeof createClient>;

/**
 * The wait before retry `n` of `sendOpWithRetry` (1 for the second attempt): about `first` ms,
 * then three times longer for each retry after it, up to 10 times `first` (5 s by default). Each wait is jittered by up to a quarter
 * either way, so the clients a server fault hit together do not all retry at the same moment.
 */
function retryDelayMs(n: number, first: number): number {
  return Math.min(first * 3 ** (n - 1), first * 10) * (0.75 + Math.random() * 0.5);
}

/** The wait before the second attempt of `sendOpWithRetry` when the caller gives none. */
const RETRY_DELAY_MS = 500;

/** The `types` entry that asks discovery for scouts. */
const SCOUT_TYPE = "scout";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The `limit` `fetchMyProposals` sends when the caller gives none: 50, the server's own default. */
const PROPOSALS_PAGE = 50;

/** Asks for JSON back: sent by the `...OrThrow` calls, for a strict caller reading the reply. */
const JSON_ACCEPT = { accept: "application/json" };

/**
 * The result of `client.publishProfile` and `client.removeProfile`: `ok`, or the server's refusal
 * code in `error`. With `stale` a server that can remove profiles also sends the `version` it holds,
 * so the next profile or removal can pass that version.
 */
export interface ProfileWriteResult {
  ok: boolean;
  error?: string;
  version?: number;
}

/** A profile route's reply as a {@link ProfileWriteResult}. A fault throws, never a failed write. */
async function profileWrite(res: WireResponse): Promise<ProfileWriteResult> {
  // A 2xx with no JSON body, such as a captive portal's page, throws here as a fault.
  const refused = await jsonOrThrow<{ error: string; version?: unknown }>(res);
  if (res.ok) return { ok: true };
  return {
    ok: false,
    error: refused.error,
    ...(typeof refused.version === "number" ? { version: refused.version } : {}),
  };
}

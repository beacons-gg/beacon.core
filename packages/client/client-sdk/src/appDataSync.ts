/**
 * Keeping a game's save on several servers (`doc/spec/app-data.md` §7): check them all, merge what
 * the device hasn't seen, and write the result back. Each server is written only where it holds
 * exactly what was read, so nothing is ever replaced unseen. The game supplies the merge, since only
 * the game can read a save.
 */
import {
  appDataIncludes,
  appDataLinkText,
  appDataReadersReplace,
  appDataRecordHash,
  appDataReplaces,
  appDataSeenNumber,
  appDataWriters,
  AppDataError,
  authorizeDevice,
  bestVerifiedProfile,
  buildAppDataDeletion,
  buildAppDataLinkGrant,
  buildAppDataReaders,
  decodeAppDataJson,
  encodeAppDataJson,
  holdsAccountRoot,
  isNewerAppData,
  mergeAppDataSeen,
  newAppDataInstall,
  newestAppDataReaders,
  openAppData,
  openAppDataServers,
  profileAppDataServers,
  sealAppData,
  sha256Base64url,
  verifyAppDataDeleteAll,
  verifyAppDataHeader,
  verifyAppDataReaders,
  type LinkedWallet,
  type Wallet,
} from "@beaconsgg/identity";
import {
  appDataSeenSchema,
  conformsTo,
  type AppDataCheckResult,
  type AppDataHeader,
  type AppDataHeld,
  type AppDataInstall,
  type AppDataLimits,
  type AppDataLink,
  type AppDataName,
  type AppDataReader,
  type AppDataReaders,
  type AppDataRefusal,
  type AppDataSaveHeader,
  type AppDataSeen,
  type AppDataTier,
  type AppDataUse,
  type DeviceAuthorization,
  type DidKey,
  type GameSlug,
  type IsoTimestamp,
  type ProfileDoc,
} from "@beaconsgg/protocol-types";
import { appDataHost, type AppDataCallOptions, type AppDataCalls } from "./appData";
import { fromBase64, toBase64 } from "./base64";
import type { ServerEntry } from "./servers";
import { ApiError, isFault } from "./transport";

/** How many times a sync starts again after another device wrote in between. */
const MAX_RETRIES = 3;
/** How many revoked devices' saves a device remembers having merged. */
const MAX_REMEMBERED = 16;

/**
 * Where the SDK keeps two small records for each save: this install's id with the number of its last
 * write, and the devices the player has revoked. Any storage that survives a restart will do, such as
 * `AsyncStorage` or `localStorage`. The records hold nothing secret.
 *
 * Use storage that belongs to this install, and keep it out of device backups. Two copies of an app
 * that share one store would number their writes alike, and one could hide the other's.
 */
export interface AppDataStore {
  /** Read the value stored under `key`, or `null` when there is none. */
  getItem(key: string): Promise<string | null> | string | null;
  /** Store `value` under `key`, replacing any value already there. */
  setItem(key: string, value: string): Promise<void> | void;
}

/** How a game's data becomes bytes and back. The default is JSON. */
export interface AppDataCodec<T> {
  /**
   * Turn the data into bytes. Equal data must give equal bytes, since a sync compares them to see
   * whether the player changed anything.
   */
  encode(data: T): Uint8Array;
  /**
   * Read the data back, and throw for anything your game can't read, such as a save from a newer
   * release of it. The error stops the sync before anything is written, so the save stays as it is.
   * For a save by a revoked device the sync ends as `unreadable` instead of throwing.
   */
  decode(bytes: Uint8Array): T;
}

/**
 * What a device's data was last synced with. Store it with the data, in the same write, and pass
 * both back to the next sync. Treat the contents as opaque.
 *
 * A base that says more than the stored data holds would make the next sync drop what is missing.
 * That is why the two have to be stored together.
 */
export interface AppDataBase {
  /** The form of this record. */
  v: 1;
  /** The account, game and save the base is for, hashed. */
  save: string;
  /** The save the data came from: the install that wrote it and the number of the write. */
  from: [AppDataInstall, number];
  /** The record hash of that save. */
  hash: string;
  /** When that save, or a newer one merged into the data since, was written. */
  savedAt: IsoTimestamp;
  /** The highest version this device has seen on a server. */
  version: number;
  /** Every write the data contains. */
  seen: AppDataSeen;
  /** Saves by revoked devices that are merged already, by record hash. */
  merged: string[];
  /** The sha256 of the encoded data, or `""` while the data holds a merge no server has. */
  digest: string;
  /** The newest reader list this device has seen. */
  readers?: AppDataReaders;
  /**
   * The version and the revoked devices of the newest profile this device has seen. A server can't
   * bring a revoked device back with an older one.
   */
  profile?: Pick<ProfileDoc, "version" | "revoked">;
}

/** The two sides of a merge, as `client.syncAppData` hands them to the game. */
export interface AppDataSides<T> {
  /** The data on this device. */
  local: T;
  /** The data of the other save. */
  remote: T;
  /** When the other save was written, by the clock of the device that wrote it. */
  savedAt: IsoTimestamp;
  /** The device that wrote the other save, as far as the save says. */
  device: DidKey;
  /**
   * `true` when the player has revoked the device that wrote the other save. The save may be the
   * last one from a lost phone, or one a thief made. Decide what your game can safely take from it.
   */
  writerRevoked: boolean;
}

/** The input of `client.syncAppData`. */
export interface AppDataSyncInput<T> extends AppDataCallOptions {
  /**
   * Every app data server the player has for the game, from `selectAppDataServers`. Pass the ones that
   * can't be used now too. A server you leave out counts as having no save.
   */
  servers: readonly ServerEntry[];
  /** The player's wallet, or a linked device's. */
  wallet: LinkedWallet;
  /** The save's name. */
  name: AppDataName;
  /** The data on this device, or `null` when there is none. */
  local: T | null;
  /** The `base` the last sync returned with `local`, or `null` for data that was never synced. */
  base: AppDataBase | null;
  /**
   * Merge another save into this device's data and return the result.
   *
   * The function may run several times in one sync, and more than once for the same save. Return new
   * data and leave the game's own state alone until the sync returns. An error you throw stops the
   * sync before anything is written.
   */
  merge(sides: AppDataSides<T>): T | Promise<T>;
  /** Where the SDK keeps this install's write number. */
  store: AppDataStore;
  /**
   * Set to `true` to go on without a revoked device's save that can't be read, and let this sync
   * replace it. The saves that can be read are merged as usual. Ask the player first, since the save
   * can be the last one from a lost phone. Use it after `unreadable` with `writerRevoked`. After a
   * sync with no data here, pass it with the player's first save too.
   */
  skipUnreadable?: boolean;
  /** How the data becomes bytes. Defaults to JSON. */
  codec?: AppDataCodec<T>;
  /** `archive` for a save you rarely change. Defaults to `active`. */
  use?: AppDataUse;
  /**
   * The account's newest profile that your app holds. The sync also reads the servers' copies and
   * uses the newest. Pass it whenever you have one: a new phone can then tell a revoked device's save
   * apart without trusting a server. A server keeps saves only for an account with a profile there, so
   * the sync publishes the profile to a server that has none.
   */
  profile?: ProfileDoc | null;
  /** The newest reader list your app holds, such as from `acceptAppDataLinkGrant`. */
  readers?: AppDataReaders | null;
}

/**
 * How a server came out of a sync, a deletion or a reader list update.
 *
 * `error` is the server's refusal code, such as `rateLimited`, `notMember` or `quotaExceeded`, or one
 * of the SDK's own:
 *
 * - `unreachable`: the server failed or gave no answer. Try again later.
 * - `unverified`: the server is not verified under its own name, so nothing was signed for it.
 * - `badRecord`: the server holds something that doesn't verify or open. Nothing was written there.
 * - `newer`: the server holds a save or a reader list from a newer app, in a form this build can't
 *   read. Nothing was written there.
 * - `notSealed`: the server's save doesn't open on every linked device yet. The next sync by a device
 *   that can read the save seals it again.
 * - `profileRemoved`: the player removed their profile from this server. Publish it again only if
 *   the player wants to come back.
 */
export interface AppDataServerReport {
  /** The server's origin. */
  origin: string;
  /** `true` when the server now holds what it should. */
  ok: boolean;
  /** Why the server doesn't, when `ok` is `false`. */
  error?: string;
  /** The server's explanation of a refusal, in English. */
  message?: string;
  /** With `rateLimited`: the seconds to wait before the save can be written again. */
  retryAfterSec?: number;
  /** Where the server keeps the save. */
  tier?: AppDataTier;
  /** The tier the save was in before this sync moved it. */
  movedFrom?: AppDataTier;
  /** When the server deletes the save if nothing touches it. */
  expiresAt?: IsoTimestamp;
  /** The server's limits. */
  limits?: AppDataLimits;
}

/**
 * How a sync ended.
 *
 * - `synced`: every server holds this data.
 * - `partial`: at least one server holds this data. `servers` says what went wrong with the others.
 * - `unsaved`: no server holds this data yet. Keep it and sync again later. The status is the same
 *   when a server deleted everything and another one, which may still have the save, didn't answer.
 *   With `writerRevoked` the data is a revoked device's save. Ask the player before you keep it.
 * - `deleted`: the player deleted the save on another device. Clear the data on this one. To keep it
 *   anyway, sync again with the old data as `local` and `null` as `base`.
 * - `empty`: there is no data here, and every server answered that it has none.
 * - `unknown`: there is no data here, and a server that may have some didn't answer. Tell the player
 *   before you start them from nothing, and sync again later.
 * - `newer`: a newer app wrote the save in a form this build can't read. Nothing was written. Ask
 *   the player to update.
 * - `unlinked`: this linked device was removed, so it can no longer read or write the save.
 * - `unreadable`: there is a save this device can't read, and nothing was written. With
 *   `writerRevoked` the save is by a device the player revoked: a newer release of your game may read
 *   it, and `skipUnreadable` goes on without it. On a linked device the save may not be sealed for the
 *   device yet. The app that linked the device then has to call `updateAppDataReaders`, or a device
 *   that can read the save has to sync.
 */
export type AppDataSyncStatus =
  | "synced"
  | "partial"
  | "unsaved"
  | "deleted"
  | "empty"
  | "unknown"
  | "newer"
  | "unlinked"
  | "unreadable";

/** The result of `client.syncAppData`. Store `data` and `base` together in one write. */
export interface AppDataSyncResult<T> {
  status: AppDataSyncStatus;
  /** The data the device should hold now, or `null` after `deleted` and `empty`. */
  data: T | null;
  /** What to pass as `base` next time, with `data`. */
  base: AppDataBase | null;
  /** `true` when `data` differs from the `local` you passed, so the game should show it. */
  changed: boolean;
  /**
   * `true` when every server that answered held less than this device has seen: an older save, or
   * none. The servers are new, were restored from a backup or are holding the newest save back.
   */
  behind: boolean;
  /**
   * `true` when there is no data here, and the only save found is by a device the player has revoked.
   * `data` is then that save as it is, the status is `unsaved` and no save was written. It can be the
   * last one from a lost phone, or one a thief made, so don't store it before the player said it is
   * theirs. Look at `servers` first: one that failed may have a save of the player's own.
   *
   * Then sync again with this `base` and that data as `local`, or your starting data when the player
   * doesn't want it. That sync calls your `merge` with the same save and `writerRevoked`, and writes
   * what you return. Return `local` there to keep to the player's answer. `deleteAppData` deletes the
   * save instead.
   *
   * With the status `unreadable`, `true` means that the save in the way is by such a device.
   */
  writerRevoked: boolean;
  /** How each server came out, in the order you passed them. */
  servers: AppDataServerReport[];
  /**
   * The app data servers the account names for this game now, or `null` when they can't be read.
   * When the list differs from yours the player changed it on another device, so take it over.
   */
  listed: string[] | null;
}

/** The input of `client.deleteAppData`. */
export interface AppDataDeleteInput extends AppDataCallOptions {
  /** Every server that may hold the save. */
  servers: readonly ServerEntry[];
  /** The player's wallet, or a linked device's. */
  wallet: LinkedWallet;
  /** The save's name. */
  name: AppDataName;
  /** The `base` stored with the data, or `null` when the device has none. */
  base: AppDataBase | null;
  /** The `store` the save is synced with. */
  store: AppDataStore;
  /** The account's newest profile that your app holds. */
  profile?: ProfileDoc | null;
}

/** The result of `client.deleteAppData` and `client.deleteAllAppData`. */
export interface AppDataDeleteReport {
  /** `true` when every server deleted what was asked. */
  ok: boolean;
  /** How each server came out, in the order you passed them. */
  servers: AppDataServerReport[];
}

/** The input of `client.updateAppDataReaders`. */
export interface AppDataReadersUpdate extends AppDataCallOptions {
  /** A wallet with the account root, which signs the list. */
  wallet: Wallet;
  /** The app data servers the game uses from now on. */
  servers: readonly ServerEntry[];
  /**
   * Servers the game no longer uses. They get the new list too, so a linked device that asks one of
   * them learns where the saves went.
   */
  formerServers?: readonly ServerEntry[];
  /** Linked devices to add. A device that is on the list already gets the key given here. */
  add?: readonly AppDataReader[];
  /** Linked devices to take off the list. Revoke them in the profile too. */
  remove?: readonly DidKey[];
  /**
   * The newest reader list your app holds, such as the one the last update returned. Needed while a
   * server doesn't answer, since it may have a newer list than the others.
   */
  readers?: AppDataReaders | null;
  /** The account's newest profile that your app holds. */
  profile?: ProfileDoc | null;
}

/** The result of `client.updateAppDataReaders`. */
export interface AppDataReadersReport {
  /** The new list, or `null` when the game has no linked devices and so needs none. */
  readers: AppDataReaders | null;
  /**
   * `true` when every server in `servers` has the list, and its saves open on each listed device. A
   * server that missed either gets it at the next sync.
   */
  ok: boolean;
  /** How each server came out: the ones in `servers`, then the ones in `formerServers`. */
  servers: AppDataServerReport[];
}

/** The input of `client.approveAppDataLink`. */
export interface AppDataLinkApproval {
  /** A wallet with the account root. */
  wallet: Wallet;
  /** The request, from `readAppDataLink`. */
  link: AppDataLink;
  /** The app data servers the game uses, at least one. Start from `link.servers` for a new game. */
  servers: readonly ServerEntry[];
  /** The newest reader list of that game your app holds. Needed while a server doesn't answer. */
  readers?: AppDataReaders | null;
  /** The account's newest profile that your app holds. */
  profile?: ProfileDoc | null;
}

/** The result of `client.approveAppDataLink`. */
export interface AppDataLinkApproved extends AppDataReadersReport {
  readers: AppDataReaders;
  /** The new device's authorization. Publish a profile that lists the device with it. */
  auth: DeviceAuthorization;
  /** The answer to send back to the linked game, as text for a QR code or a deep link. */
  text: string;
}

/** What the sync needs from the client beside the calls. */
export interface AppDataSyncDeps {
  calls: AppDataCalls;
  fetchProfile(origin: string, did: DidKey): Promise<ProfileDoc | null>;
  publishProfile(origin: string, profile: ProfileDoc): Promise<{ ok: boolean; error?: string }>;
  now(): number;
}

// ── What a server holds ──

/** One server's answer to a check, verified. */
interface Held {
  entry: ServerEntry;
  /** The record under the save's name, or `null` for nothing: a save, a deletion or neither. */
  header: AppDataHeader | null;
  /** When the player last deleted everything here, if that is what the server holds. */
  clearedAt: number | null;
  /** The record hash to write against. */
  hash: string | null;
  /** The raw reader list. */
  readers: unknown;
  limits: AppDataLimits;
  nextWriteAt: IsoTimestamp | undefined;
  report: AppDataServerReport;
}

/** The report of a request or a server that came to nothing. */
type Failure = AppDataServerReport & { ok: false };

/** One server's answer to a check, before its records are verified. */
type Asked = { ok: true; entry: ServerEntry; host: string; answer: AppDataCheckResult } | Failure;

/** What was read from a save's body, or why it can't be read now. */
type Download<R> =
  { ok: true; value: R; data: string } | { ok: false; reason: "moved" | "failed" | "unreadable" };

/** A record to write, with a save's body as base64. */
interface Upload {
  header: AppDataHeader;
  data?: string;
  /** How many servers get the record at once. */
  sharedBy?: number;
}

/** The save every server should end up with. Without `data` it is downloaded when it is needed. */
interface Target extends Upload {
  header: AppDataSaveHeader;
}

/** This device's data with every unseen save merged in. */
interface Gathered<T> {
  data: T | null;
  /** The digest of `data`. */
  digest: string | null;
  /** Whether the data differed from the base before anything was merged. */
  dirty: boolean;
  /** The saves that were merged, in order. */
  added: AppDataSaveHeader[];
  /** The revoked devices' saves that were left out, as the caller asked. */
  skipped: AppDataSaveHeader[];
  /** The save on a server that already holds exactly `data`, or `null` when a new one is needed. */
  target: Target | null;
  /** Whether `data`, or the save that stopped this, is a revoked device's. */
  writerRevoked: boolean;
  stop?: "moved" | "unreadable";
}

/** A server's outcome: what it holds, or why it can't be used in this sync. */
type View = { ok: true; held: Held } | Failure;

const heldIn = (views: readonly View[]): Held[] => views.flatMap((v) => (v.ok ? [v.held] : []));
const reportOf = (view: View): AppDataServerReport => (view.ok ? view.held.report : view);

const isSave = (header: AppDataHeader): header is AppDataSaveHeader => header.deleted !== true;

/** {@link appDataRecordHash} of something a server sent, or `null` when it can't be a record. */
function receivedHash(record: unknown): string | null {
  try {
    return appDataRecordHash(record as object);
  } catch {
    return null; // JSON can hold numbers no record is made of, such as 1e400
  }
}

/** The record of a header's own write, as a base names where its data came from. */
const ownWrite = (header: AppDataHeader): [AppDataInstall, number] => [
  header.install,
  appDataSeenNumber(header.seen, header.install),
];

/** Whether the base's data already holds what `header` wrote. */
const baseHolds = (base: AppDataBase | null, header: AppDataHeader): boolean =>
  base !== null &&
  (base.merged.includes(appDataRecordHash(header)) || appDataIncludes(base, header));

/** What to do about the records the servers hold. */
interface Plan {
  /** The saves nothing else replaces, in the order to merge them. */
  live: AppDataSaveHeader[];
  /** The live saves this device's data doesn't hold yet. */
  unseen: AppDataSaveHeader[];
  /** Whether the save the device's data came from was deleted. */
  deleted: boolean;
  /**
   * Whether a server deleted everything after the save the data came from, while a server that may
   * still have the save didn't answer. Writing would then bring back what the player deleted.
   */
  doubtful: boolean;
  /** The deletions no save replaces. A new write lists them, so it replaces them in turn. */
  deletions: AppDataHeader[];
  /** Whether a server deleted everything and nothing has been written there since. */
  cleared: boolean;
}

/**
 * The records no other replaces (`doc/spec/app-data.md` §7.1). A record by a revoked device never
 * replaces another, whatever it claims, and a save by one is still offered to the game.
 */
function standing(
  held: readonly Held[],
  byRevoked: Session["byRevoked"],
): Pick<Plan, "live" | "deletions"> {
  const unique = new Map<string, AppDataHeader>();
  for (const { header, hash } of held) {
    if (header !== null && hash !== null) unique.set(hash, header);
  }
  const all = [...unique.values()];
  const trusted = all.filter((h) => !byRevoked(h));
  const kept = all.filter((h) => !trusted.some((o) => appDataReplaces(o, h)));
  const live = kept
    .filter(isSave)
    .sort(
      (a, b) =>
        Number(byRevoked(a)) - Number(byRevoked(b)) ||
        b.version - a.version ||
        Date.parse(b.savedAt) - Date.parse(a.savedAt),
    );
  return { live, deletions: kept.filter((h) => !isSave(h) && !byRevoked(h)) };
}

/**
 * Sort out what the servers' records mean for this device's data.
 *
 * @param complete - Whether every server answered with something this build can read.
 */
function planSync(
  held: readonly Held[],
  base: AppDataBase | null,
  byRevoked: Session["byRevoked"],
  complete: boolean,
): Plan {
  const { live, deletions } = standing(held, byRevoked);
  // A deletion of everything on one server says nothing about the others, where the player may have
  // kept the save. It counts only once every server answered and none has one.
  const cleared = held.flatMap((h) => h.clearedAt ?? []);
  const covered =
    base !== null && deletions.some((d) => appDataIncludes(d, base) && !baseHolds(base, d));
  const wiped =
    base !== null && live.length === 0 && cleared.some((at) => at >= Date.parse(base.savedAt));
  const deleted = covered || (wiped && complete);
  return {
    live,
    unseen: live.filter((h) => deleted || !baseHolds(base, h)),
    deleted,
    doubtful: wiped && !deleted,
    deletions,
    cleared: cleared.length > 0,
  };
}

// ── The install's own number ──

interface InstallRecord {
  install: AppDataInstall;
  number: number;
}

async function readInstall(store: AppDataStore, key: string): Promise<InstallRecord | null> {
  const raw = await store.getItem(key);
  if (raw === null || raw === undefined) return null;
  try {
    const { install, number } = JSON.parse(raw) as Partial<InstallRecord>;
    const own = [[install, number]];
    return conformsTo(appDataSeenSchema, own) ? { install: install!, number: number! } : null;
  } catch {
    return null;
  }
}

/** What a device remembers of the newest profile it has seen. */
type KnownProfile = AppDataBase["profile"];

const isKnownProfile = (known: KnownProfile): known is NonNullable<KnownProfile> =>
  Number.isSafeInteger(known?.version) && Array.isArray(known?.revoked ?? []);

const profileKey = (save: string) => `beacon.appdata.v1.${save}.profile`;

/** The newest profile any sync of the save has seen. A base goes with the data, this one stays. */
async function readProfile(store: AppDataStore, save: string): Promise<KnownProfile> {
  const raw = await store.getItem(profileKey(save));
  try {
    const known = JSON.parse(raw ?? "null") as KnownProfile | null;
    return known && isKnownProfile(known) ? known : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The `seen` of a new write over `base` and `headers`. Its own number is stored before anything is
 * sent, so a crash after the upload never uses one twice.
 *
 * An install counts on only from its own last write. Otherwise it takes a new id, since a number
 * claims every earlier one. When someone has seen it write more than it remembers, it was restored or
 * copied. When it remembers more than the data holds, a write was sent and the app ended before the
 * game stored the result, so the data can lack what that write had merged.
 *
 * @param headers - None by a revoked device, whose list may claim any write as its own.
 */
async function nextSeen(
  store: AppDataStore,
  save: string,
  base: AppDataBase | null,
  headers: readonly AppDataHeader[],
): Promise<AppDataSeen> {
  const key = `beacon.appdata.v1.${save}`;
  const sources = [...(base === null ? [] : [base]), ...headers].map((s) => s.seen);
  const own = await readInstall(store, key);
  const claimed =
    own === null ? 0 : Math.max(0, ...sources.map((s) => appDataSeenNumber(s, own.install)));
  const next =
    own === null || claimed !== own.number || own.number >= Number.MAX_SAFE_INTEGER
      ? { install: newAppDataInstall(), number: 1 }
      : { install: own.install, number: own.number + 1 };
  await store.setItem(key, JSON.stringify(next));
  return mergeAppDataSeen([next.install, next.number], sources);
}

/** The highest version among records, a base or a list, or 0 for none. */
const highest = (of: readonly ({ version: number } | null)[]): number =>
  Math.max(0, ...of.map((o) => o?.version ?? 0));

/** One more than the highest version, held at the largest integer JSON carries exactly. */
const nextVersion = (of: readonly ({ version: number } | null)[]): number =>
  Math.min(Number.MAX_SAFE_INTEGER, highest(of) + 1);

/** Runs one at a time for each save of a store, since two at once would take the same number. */
const running = new WeakMap<AppDataStore, Map<string, Promise<unknown>>>();

async function oneAtATime<R>(store: AppDataStore, key: string, run: () => Promise<R>): Promise<R> {
  let queues = running.get(store);
  if (queues === undefined) running.set(store, (queues = new Map()));
  const before = queues.get(key) ?? Promise.resolve();
  const turn = before.then(run);
  const done = turn.catch(() => undefined);
  queues.set(key, done);
  try {
    return await turn;
  } finally {
    if (queues.get(key) === done) queues.delete(key);
  }
}

/** A short name for one save of one account, safe as a key in any store. */
const saveId = (account: DidKey, game: GameSlug, name: AppDataName): string =>
  sha256Base64url(encodeAppDataJson([account, game, name]));

const jsonCodec: AppDataCodec<unknown> = { encode: encodeAppDataJson, decode: decodeAppDataJson };

/** The report of a refusal. */
function refused(origin: string, refusal: AppDataRefusal): Failure {
  const { error, removed, message, retryAfter } = refusal;
  return {
    origin,
    ok: false,
    error: error === "unknownProfile" && removed === true ? "profileRemoved" : error,
    ...(message === undefined ? {} : { message }),
    ...(retryAfter === undefined ? {} : { retryAfterSec: retryAfter }),
  };
}

/**
 * Run one server's request and turn a failure into its report, so one server that is down or locked
 * never stops the others. A mistake in the call itself still throws.
 */
async function reported<R extends { ok: true }>(
  origin: string,
  run: () => Promise<R | AppDataRefusal>,
): Promise<R | Failure> {
  try {
    const answer = await run();
    return answer.ok ? answer : refused(origin, answer);
  } catch (err) {
    if (isFault(err)) return { origin, ok: false, error: "unreachable", message: err.message };
    if (err instanceof ApiError) {
      return {
        origin,
        ok: false,
        error: err.code ?? "unreachable",
        message: err.message,
        ...(err.retryAfterSec === undefined ? {} : { retryAfterSec: err.retryAfterSec }),
      };
    }
    throw err;
  }
}

/** A base as the game stored it, checked. Throws for the base of another save. */
function readBase(base: AppDataBase | null, save: string): AppDataBase | null {
  if (base === null || typeof base !== "object") return null;
  if (base.save !== save && typeof base.save === "string") {
    throw new TypeError("`base` belongs to another account, game or save");
  }
  // A form this build doesn't know, or a record that was cut short, reads as never synced: the data
  // is then merged with what the servers hold, which is always safe.
  const { profile } = base;
  const usable =
    base.v === 1 &&
    conformsTo(appDataSeenSchema, base.seen) &&
    conformsTo(appDataSeenSchema, [base.from]) &&
    Array.isArray(base.merged) &&
    Number.isSafeInteger(base.version) &&
    !Number.isNaN(Date.parse(base.savedAt)) &&
    (profile === undefined || isKnownProfile(profile));
  return usable ? base : null;
}

/** What a device knows once `data` is on a server as `header`, or came from there. */
function savedBase(
  before: AppDataBase | null,
  header: AppDataHeader,
  facts: { save: string; digest: string; version: number; merged: string[] },
): AppDataBase {
  const from = ownWrite(header);
  return {
    v: 1,
    save: facts.save,
    from,
    hash: appDataRecordHash(header),
    savedAt: header.savedAt,
    version: Math.max(before?.version ?? 0, facts.version, header.version),
    seen: mergeAppDataSeen(from, [header.seen, ...(before === null ? [] : [before.seen])]),
    merged: facts.merged,
    digest: facts.digest,
  };
}

/**
 * The base of data that holds `merged` and is on no server. The empty digest marks it as changed, so
 * the next sync writes it. `null` when the data was never synced and holds nothing from a server.
 */
function unsavedBase(
  before: AppDataBase | null,
  merged: readonly AppDataHeader[],
  facts: { save: string; version: number; merged: string[] },
): AppDataBase | null {
  const [first] = merged;
  const start =
    before ?? (first === undefined ? null : savedBase(null, first, { ...facts, digest: "" }));
  if (start === null) return null;
  const sources = [start, ...merged].map((s) => s.seen);
  const version = Math.max(start.version, facts.version);
  // A deletion of everything covers the data only when it came after all of this.
  const { savedAt } = [start, ...merged].reduce((a, b) =>
    Date.parse(b.savedAt) > Date.parse(a.savedAt) ? b : a,
  );
  // A merged save can hold a later write by the install this data came from.
  const [install] = start.from;
  const newest = Math.max(...sources.map((s) => appDataSeenNumber(s, install)));
  const seen = mergeAppDataSeen([install, newest], sources);
  return { ...start, savedAt, version, seen, merged: facts.merged, digest: "" };
}

/** Whether every linked device that may read the save can open it. */
function sealedForAll(
  header: AppDataSaveHeader,
  readers: AppDataReaders | null,
  isRevoked: (device: DidKey) => boolean,
): boolean {
  const sealed = new Set<string>(header.keys.map((k) => k.for));
  return (readers?.readers ?? []).every((r) => sealed.has(r.device) || isRevoked(r.device));
}

/** The report of a server whose save can't be written yet, or `null` when it can. */
function waiting(held: Held, now: number): AppDataServerReport | null {
  const wait = held.nextWriteAt === undefined ? 0 : Date.parse(held.nextWriteAt) - now;
  if (wait <= 0) return null;
  const retryAfterSec = Math.ceil(wait / 1000);
  const { origin } = held.entry;
  return { origin, ok: false, error: "rateLimited", retryAfterSec, limits: held.limits };
}

/**
 * Whether a server takes `header` now, as far as its last answer says. The reason it doesn't goes into
 * its report. Asked before a save is sent, or downloaded only to be sent.
 */
function accepts(held: Held, header: AppDataSaveHeader, now: number): boolean {
  const { entry, limits } = held;
  const refusal =
    header.size > limits.saveBytes
      ? { origin: entry.origin, ok: false, error: "tooLarge", limits }
      : waiting(held, now);
  if (refusal !== null) held.report = refusal;
  return refusal === null;
}

/** Whether a server keeps the save cold though it is small enough to be hot. */
function keptCold({ header, limits, report }: Held): boolean {
  return (
    report.tier === "cold" && header !== null && isSave(header) && header.size <= limits.hotBytes
  );
}

/** The parts of a server's description of a save that a report repeats. */
function placed(save: AppDataHeld): Pick<AppDataServerReport, "tier" | "movedFrom" | "expiresAt"> {
  const { tier, movedFrom, expiresAt } = save;
  return {
    tier,
    ...(movedFrom === undefined ? {} : { movedFrom }),
    ...(expiresAt === undefined ? {} : { expiresAt }),
  };
}

/** What one sync, deletion or list update works with. */
interface Session {
  wallet: LinkedWallet;
  game: GameSlug;
  account: DidKey;
  /** The newest profile, to publish where it is missing, or `null` when every copy is an old one. */
  profile: ProfileDoc | null;
  /** What to remember of the newest profile. */
  known: KnownProfile;
  revoked: readonly DidKey[];
  isRevoked(device: DidKey): boolean;
  /** Whether a record, or the data in it, comes from a revoked device. */
  byRevoked(header: AppDataHeader): boolean;
  /** The headers that verified, by record hash: servers mostly hold the same ones. */
  verified: Map<string, AppDataHeader>;
}

/** The sync, the deletion and the linking, over the client's calls. */
export function appDataSync(deps: AppDataSyncDeps) {
  const { calls } = deps;
  const nowIso = (): IsoTimestamp => new Date(deps.now()).toISOString();

  /**
   * Read the newest profile among the servers' copies and the caller's own.
   *
   * @param memory - Where the device keeps what it has seen of the newest profile.
   */
  async function begin(
    wallet: LinkedWallet,
    game: GameSlug,
    servers: readonly ServerEntry[],
    own: ProfileDoc | null | undefined,
    memory?: { store: AppDataStore; save: string; base: AppDataBase | null },
  ): Promise<Session> {
    const account = wallet.account.did;
    const [stored, ...copies] = await Promise.all([
      memory && readProfile(memory.store, memory.save),
      // Only a server that may hear the account's name is asked for its profile.
      ...servers
        .filter((s) => appDataHost(s) !== null)
        .map((s) => deps.fetchProfile(s.origin, account)),
    ]);
    const based = memory?.base?.profile;
    const remembered = (based?.version ?? 0) > (stored?.version ?? 0) ? based : stored;
    // As of 1970, when nothing had expired: a device whose authorization ran out since doesn't make
    // the player's revocations any less theirs.
    const newest = bestVerifiedProfile(account, [own ?? null, ...copies], 0);
    const old = remembered !== undefined && (newest?.version ?? 0) < remembered.version;
    const profile = old ? null : newest;
    const { version = 0, revoked = [] } = profile ?? remembered ?? {};
    const isRevoked = (device: DidKey) => revoked.includes(device);
    const known = version === 0 ? undefined : { version, revoked };
    if (memory && known && version > (stored?.version ?? 0)) {
      await memory.store.setItem(profileKey(memory.save), JSON.stringify(known));
    }
    return {
      wallet,
      game,
      account,
      profile,
      known,
      revoked,
      isRevoked,
      byRevoked: (header) =>
        isSave(header) ? appDataWriters(header).some(isRevoked) : isRevoked(header.device),
      verified: new Map(),
    };
  }

  /** Ask one server about some saves, or about every save of the game. */
  async function ask(
    { wallet, game }: Pick<Session, "wallet" | "game">,
    entry: ServerEntry,
    names?: readonly AppDataName[],
  ): Promise<Asked> {
    const { origin } = entry;
    const host = appDataHost(entry);
    if (host === null) return { origin, ok: false, error: "unverified" };
    const answer = await reported(origin, () => calls.check(entry, wallet, names, { game }));
    return answer.ok ? { ok: true, entry, host, answer } : answer;
  }

  /** A header as a server sent it, checked once for all the servers that hold it. */
  function verified(session: Session, header: unknown, name: AppDataName) {
    const { account, game } = session;
    const hash = receivedHash(header) ?? "";
    const known = session.verified.get(hash);
    if (known !== undefined) return { header: known, hash };
    const checked = verifyAppDataHeader(header, { account, game, name });
    if (!checked.ok) return checked.reason === "newer" ? "newer" : "badRecord";
    session.verified.set(hash, checked.header);
    return { header: checked.header, hash };
  }

  /** What an answer says the server holds under `name`, verified. */
  function under(session: Session, asked: Asked, name: AppDataName): View {
    if (!asked.ok) return asked;
    const { entry, host, answer } = asked;
    const { origin } = entry;
    const unusable = (error: string): View => ({ origin, ok: false, error });
    const { limits, readers, deletedAll } = answer;
    // Without the newest list a save can't be sealed for everyone who should read it.
    if (isNewerAppData(readers)) return unusable("newer");
    const save = answer.saves.find((s) => s.header["name"] === name);
    const held: Held = {
      entry,
      header: null,
      clearedAt: null,
      hash: null,
      readers,
      limits,
      nextWriteAt: save?.nextWriteAt,
      report: { origin, ok: true, limits },
    };
    if (save !== undefined) {
      const checked = verified(session, save.header, name);
      if (typeof checked === "string") return unusable(checked);
      Object.assign(held, checked);
      Object.assign(held.report, placed(save));
    } else if (deletedAll !== undefined) {
      const cleared = verifyAppDataDeleteAll(deletedAll, { account: session.account, host });
      if (cleared === null) return unusable("badRecord");
      if (cleared.here && !session.isRevoked(cleared.device)) held.clearedAt = cleared.at;
      held.hash = appDataRecordHash(deletedAll);
    }
    return { ok: true, held };
  }

  /** Ask every server about one save. */
  const look = (
    who: Pick<Session, "wallet" | "game">,
    servers: readonly ServerEntry[],
    name: AppDataName,
  ) => Promise.all(servers.map((s) => ask(who, s, [name])));

  /**
   * Download one save from any server that holds it and `read` its body. A server that fails is marked
   * in its report, so nothing is written over a save that was not read.
   *
   * @param read - Throws an {@link AppDataError} for a body that isn't the header's or doesn't open.
   */
  async function download<R>(
    session: Session,
    held: readonly Held[],
    header: AppDataSaveHeader,
    read: (body: Uint8Array) => R,
  ): Promise<Download<R>> {
    const { wallet, game } = session;
    const hash = appDataRecordHash(header);
    let moved = false;
    for (const one of held.filter((h) => h.hash === hash)) {
      const { origin } = one.entry;
      const answer = await reported(origin, () =>
        calls.fetch(one.entry, wallet, header.name, { game, size: header.size }),
      );
      if (!answer.ok) {
        one.report = answer;
        continue;
      }
      // Another device wrote since the check, or the server found that it had lost the body.
      if (answer.save === undefined || receivedHash(answer.save.header) !== hash) {
        moved = true;
        continue;
      }
      const { data = "" } = answer;
      try {
        const value = read(fromBase64(data));
        Object.assign(one.report, placed(answer.save)); // a read can make an idle save hot again
        return { ok: true, value, data };
      } catch (err) {
        // The body is the one the header names, so no other server has a better one.
        const { reason } = err instanceof AppDataError ? err : { reason: undefined };
        if (reason === "notReader" || (reason === "corrupt" && session.byRevoked(header))) {
          return { ok: false, reason: "unreadable" };
        }
        one.report = { origin, ok: false, error: "badRecord" };
      }
    }
    return { ok: false, reason: moved ? "moved" : "failed" };
  }

  /** Run a write, and once more after publishing the profile to a server that has none. */
  async function withProfile<R extends { ok: true }>(
    session: Session,
    origin: string,
    run: () => Promise<R | AppDataRefusal>,
  ): Promise<R | Failure> {
    const answer = await reported(origin, run);
    const { profile } = session;
    // `profileRemoved` is another error: publishing would bring back an account the player took off.
    if (answer.ok || answer.error !== "unknownProfile" || profile === null) return answer;
    const published = await reported(origin, async () => {
      const { ok, error = "" } = await deps.publishProfile(origin, profile);
      return ok ? { ok } : { ok, error };
    });
    return published.ok ? reported(origin, run) : answer;
  }

  /** Write one record to one server, against what the server held when it was read. */
  async function write(
    session: Session,
    held: Held,
    record: Upload,
    use?: AppDataUse,
  ): Promise<"stale" | "done"> {
    const { entry, limits } = held;
    const { origin } = entry;
    const { header } = record;
    if (isSave(header) && !accepts(held, header, deps.now())) return "done";
    const hash = appDataRecordHash(header);
    const answer = await withProfile(session, origin, async () => {
      const input = { ...record, ifHash: held.hash, ...(use === undefined ? {} : { use }) };
      const put = await calls.put(entry, session.wallet, input, { game: session.game });
      if (put.ok || put.save === undefined) return put;
      // A `stale` with this very record is a write that landed before its reply was lost.
      const landed = receivedHash(put.save.header) === hash;
      return landed ? { ok: true as const, save: put.save, limits } : put;
    });
    if (!answer.ok) {
      held.report = answer;
      return answer.error === "stale" ? "stale" : "done";
    }
    held.header = header;
    held.hash = hash;
    held.report = { origin, ok: true, ...placed(answer.save), limits: answer.limits };
    return "done";
  }

  /** Give a server a reader list it doesn't have yet. */
  async function giveReaders(
    session: Session,
    entry: ServerEntry,
    readers: AppDataReaders,
  ): Promise<AppDataServerReport> {
    const { origin } = entry;
    const answer = await withProfile(session, origin, () =>
      calls.putReaders(entry, session.wallet, readers),
    );
    return answer.ok ? { origin, ok: true } : answer;
  }

  /** Bring servers with an older list up to date. A failure waits for the next sync. */
  async function shareReaders(
    session: Session,
    held: readonly Held[],
    readers: AppDataReaders | null,
  ): Promise<void> {
    if (readers === null) return;
    // `readers` is the newest list there is, so any other one is older or no list at all.
    const behind = held.filter((h) => {
      try {
        return appDataReadersReplace(readers, h.readers as AppDataReaders);
      } catch {
        return true;
      }
    });
    await Promise.all(behind.map((h) => giveReaders(session, h.entry, readers)));
  }

  /** Run one at a time for each save of a store, with the save's id. */
  async function inTurn<R>(
    input: Pick<AppDataDeleteInput, "wallet" | "game" | "name" | "store">,
    run: (save: string) => Promise<R>,
  ): Promise<R> {
    const save = saveId(input.wallet.account.did, calls.gameOf(input), input.name);
    return oneAtATime(input.store, save, () => run(save));
  }

  async function sync<T>(input: AppDataSyncInput<T>, save: string): Promise<AppDataSyncResult<T>> {
    const { wallet, name, merge, store, use, servers, skipUnreadable = false } = input;
    const game = calls.gameOf(input);
    const codec = input.codec ?? (jsonCodec as AppDataCodec<T>);
    const digestOf = (value: T) => sha256Base64url(codec.encode(value));

    const given = readBase(input.base, save);
    let data = input.local;
    const startDigest = data === null ? null : digestOf(data);
    let digest = startDigest;
    const [session, first] = await Promise.all([
      begin(wallet, game, servers, input.profile, { store, save, base: given }),
      look({ wallet, game }, servers, name),
    ]);
    const { profile, known, revoked, isRevoked, byRevoked } = session;
    let readers: AppDataReaders | null = null;
    let base = data === null ? null : given;
    let behind = false;
    let writerRevoked = false;

    for (let attempt = 0; ; attempt++) {
      const last = attempt === MAX_RETRIES;
      const asked = attempt === 0 ? first : await look(session, servers, name);
      const views = asked.map((a) => under(session, a, name));
      const held = heldIn(views);
      const lists = [readers, input.readers, given?.readers, ...held.map((h) => h.readers)];
      readers = newestAppDataReaders(lists, session);

      const end = (status: AppDataSyncStatus): AppDataSyncResult<T> => ({
        status,
        data,
        base: base && {
          ...base,
          ...(readers === null ? {} : { readers }),
          ...(known === undefined ? {} : { profile: known }),
        },
        changed: digest !== startDigest,
        behind,
        writerRevoked,
        servers: views.map(reportOf),
        listed: holdsAccountRoot(wallet)
          ? profile && profileAppDataServers(wallet.account, profile, game)
          : readers && openAppDataServers(wallet, readers),
      });

      if (!holdsAccountRoot(wallet)) {
        const own = wallet.device.did;
        if (readers === null) {
          throw new AppDataError("noAccountKey", "a linked device needs the game's reader list");
        }
        if (isRevoked(own) || !readers.readers.some((r) => r.device === own)) {
          return end("unlinked");
        }
      }
      // One server's newer save stops nothing on the others, where an old app can still write. The
      // newer app merges the two.
      const newer = views.some((v) => reportOf(v).error === "newer");
      if (held.length === 0) {
        return end(newer ? "newer" : data === null ? "unknown" : "unsaved");
      }

      const complete = views.every((v) => v.ok);
      const plan = planSync(held, base, byRevoked, complete);
      // Any version at all can come from a revoked device, so its records don't count.
      const newest = highest(held.map((h) => (h.header && !byRevoked(h.header) ? h.header : null)));
      const nothing = () => {
        if (newer) return "newer";
        return views.every((v) => reportOf(v).ok) ? "empty" : "unknown";
      };
      if (attempt === 0 && given !== null && !plan.deleted) {
        behind = newest < given.version;
      }
      if (plan.doubtful) return end(newer ? "newer" : "unsaved");
      if (plan.deleted) data = digest = base = null;
      if (data === null && plan.live.length === 0) {
        if (plan.deletions.length === 0 && !(plan.cleared && complete)) return end(nothing());
        const missed = held.flatMap((h) => {
          const { header } = h;
          const deletion =
            header && isSave(header) && plan.deletions.find((d) => appDataReplaces(d, header));
          return deletion ? [write(session, h, { header: deletion })] : [];
        });
        if ((await Promise.all(missed)).includes("stale") && !last) continue;
        return end("deleted");
      }

      const from = { data, digest, base, codec, merge, skipUnreadable };
      const gathered = await gather(session, held, plan, from);
      if (gathered.stop === "unreadable") {
        writerRevoked = gathered.writerRevoked;
        return end("unreadable");
      }
      // Thrown away whole: the next round reads again from the same starting point.
      if (gathered.stop === "moved" && !last) continue;
      if (gathered.data === null || gathered.digest === null) {
        return end(gathered.stop === "moved" ? "unknown" : nothing());
      }

      ({ data, digest } = gathered);
      const usable = held.filter((h) => h.report.ok);
      // Sealing the save again would make it this device's own, and every other device would then trust
      // it. The game checks it first, and the next sync merges and writes what the game kept.
      if (gathered.writerRevoked) {
        writerRevoked = true;
        await shareReaders(session, usable, readers);
        return end("unsaved");
      }
      const { added, skipped, dirty } = gathered;
      const trusted = added.filter((h) => !byRevoked(h));
      const facts = {
        save,
        version: newest,
        digest: gathered.digest,
        merged: [
          ...(base?.merged ?? []),
          ...[...added.filter(byRevoked), ...skipped].map(appDataRecordHash),
        ].slice(-MAX_REMEMBERED),
      };
      let target = gathered.target;
      const unchanged = added.length === 0 && !dirty ? base : null;
      if (unchanged !== null) {
        // Nothing is new on either side: the save this data came from, where a server still has it.
        const from = held.find((h) => h.hash === unchanged.hash)?.header;
        if (from && isSave(from)) target = { header: from };
      }
      // What the device keeps when no server takes a new save. Data that a server holds already is no
      // change, or the next sync would merge where it can take a newer save over.
      const source = target?.header ?? null;
      const before = unchanged
        ? { ...unchanged, merged: facts.merged }
        : source
          ? savedBase(base, source, facts)
          : unsavedBase(base, trusted, facts);
      // A new save is needed to replace a deletion it wasn't written over, and to add a reader. No
      // server takes a copy of a save by a device that is revoked by now.
      const copies = source !== null && plan.deletions.length === 0 && !byRevoked(source);
      if (!copies || !sealedForAll(source, readers, isRevoked)) target = null;

      if (target === null && usable.some((h) => waiting(h, deps.now()) === null)) {
        const seen = await nextSeen(store, save, base, [...trusted, ...plan.deletions]);
        const sealed = sealAppData(wallet, {
          game,
          name,
          version: nextVersion([facts, base]),
          seen,
          data: codec.encode(gathered.data),
          readers,
          revoked,
          savedAt: nowIso(),
        });
        target = { header: sealed.header, data: toBase64(sealed.body) };
      }
      await shareReaders(session, usable, readers);
      if (target === null) {
        for (const h of usable) h.report = waiting(h, deps.now()) ?? h.report;
        base = before;
        return end(source ? "partial" : "unsaved");
      }

      const { header } = target;
      const hash = appDataRecordHash(header);
      const lagging = usable.filter((h) => h.hash !== hash && accepts(h, header, deps.now()));
      let stale = false;
      if (lagging.length > 0) {
        const copy = target.data === undefined ? await copyOf(session, held, header) : target;
        if (copy === null) {
          for (const h of lagging) {
            h.report = { origin: h.entry.origin, ok: false, error: "unreachable" };
          }
        } else {
          const record = { ...copy, sharedBy: lagging.length };
          const results = await Promise.all(lagging.map((h) => write(session, h, record, use)));
          stale = results.includes("stale");
        }
      }
      const saved = held.some((h) => h.hash === hash);
      base = saved ? savedBase(base, header, facts) : before;
      if (stale && !last) continue;
      if (!saved) {
        const there = source && appDataRecordHash(source);
        const still = held.some((h) => h.hash === there && h.report.error !== "stale");
        return end(there !== null && still ? "partial" : "unsaved");
      }
      return end(views.every((v) => reportOf(v).ok) ? "synced" : "partial");
    }
  }

  /** A save that a server holds, still sealed, to copy to one that missed it. */
  async function copyOf(
    session: Session,
    held: readonly Held[],
    header: AppDataSaveHeader,
  ): Promise<Target | null> {
    const got = await download(session, held, header, (body) => {
      if (sha256Base64url(body) !== header.hash)
        throw new AppDataError("wrongBody", "not the body");
    });
    return got.ok ? { header, data: got.data } : null;
  }

  /** Read every save this device hasn't seen, and merge each into its data. */
  async function gather<T>(
    session: Session,
    held: readonly Held[],
    plan: Plan,
    from: {
      data: T | null;
      digest: string | null;
      base: AppDataBase | null;
      codec: AppDataCodec<T>;
      merge: AppDataSyncInput<T>["merge"];
      skipUnreadable: boolean;
    },
  ): Promise<Gathered<T>> {
    const { base, codec, merge, skipUnreadable } = from;
    const digestOf = (value: T) => sha256Base64url(codec.encode(value));
    let { data, digest } = from;
    const dirty = data !== null && digest !== base?.digest;
    const added: AppDataSaveHeader[] = [];
    const skipped: AppDataSaveHeader[] = [];
    let target: Target | null = null;
    let moved = false;
    let missed = false; // whether a save of the player's own can't be read now, but maybe later
    let writerRevoked = false;
    const end = (stop?: "moved" | "unreadable"): Gathered<T> => ({
      data,
      digest,
      dirty,
      added,
      skipped,
      target,
      writerRevoked,
      ...(stop === undefined ? {} : { stop }),
    });
    for (const header of plan.unseen) {
      const revoked = session.byRevoked(header);
      const hash = appDataRecordHash(header);
      // The revoked devices' saves come last. They don't stand in for one that can be read later.
      if (revoked && data === null && missed) break;
      const open = (body: Uint8Array) => openAppData(session.wallet, header, body);
      const got = await download(session, held, header, open);
      if (!got.ok) {
        if (got.reason === "unreadable") {
          if (revoked && skipUnreadable) {
            skipped.push(header);
            continue;
          }
          writerRevoked = revoked;
          return end("unreadable");
        }
        moved ||= got.reason === "moved";
        missed ||= !revoked && held.some((h) => h.hash === hash && h.report.error !== "badRecord");
        continue;
      }
      let remote: T;
      try {
        remote = codec.decode(got.value);
      } catch (err) {
        if (!revoked) throw err;
        if (skipUnreadable) {
          skipped.push(header);
          continue;
        }
        writerRevoked = true; // the player can go on without it, which the game has to ask
        return end("unreadable");
      }
      if (revoked && data === null) {
        // The game gets this one as it is. A merge would take it for the device's own data.
        data = remote;
        digest = digestOf(data);
        writerRevoked = true;
        break;
      }
      // A save that holds everything this data came from, by a device that can be believed.
      const ahead =
        added.length === 0 && !revoked && (base === null || appDataIncludes(header, base));
      let same = ahead; // whether this save now holds exactly `data`
      if (data === null || (ahead && !dirty)) {
        data = remote; // nothing changed here, so there is nothing to merge
        digest = digestOf(data);
      } else {
        const { savedAt } = header;
        const writers = appDataWriters(header);
        const device = writers.find(session.isRevoked) ?? writers[writers.length - 1]!;
        data = await merge({ local: data, remote, savedAt, device, writerRevoked: revoked });
        // A merge that added nothing to the other save needs no new one.
        digest = digestOf(data);
        same = ahead && digest === digestOf(remote);
      }
      target = same ? { header, data: got.data } : null;
      added.push(header);
    }
    return end(moved ? "moved" : undefined);
  }

  async function deleteOne(input: AppDataDeleteInput, save: string): Promise<AppDataDeleteReport> {
    const { wallet, name, store, servers } = input;
    const game = calls.gameOf(input);
    const base = readBase(input.base, save);
    const [session, first] = await Promise.all([
      begin(wallet, game, servers, input.profile, { store, save, base }),
      look({ wallet, game }, servers, name),
    ]);
    for (let attempt = 0; ; attempt++) {
      const asked = attempt === 0 ? first : await look(session, servers, name);
      const views = asked.map((a) => under(session, a, name));
      const held = heldIn(views);
      const headers = held.flatMap((h) => h.header ?? []);
      const trusted = headers.filter((h) => !session.byRevoked(h));
      // Every server has to hold a deletion that covers this device's data and each save there is. A
      // device that asks only one of them then still learns about it.
      const covers = (h: Held) => {
        const { header, clearedAt } = h;
        if (header === null) {
          if (base !== null) return clearedAt !== null && clearedAt >= Date.parse(base.savedAt);
          return !headers.some(isSave);
        }
        return (
          !isSave(header) &&
          !session.byRevoked(header) &&
          (base === null || appDataIncludes(header, base)) &&
          trusted.every((t) => !isSave(t) || appDataIncludes(header, t))
        );
      };
      const remaining = held.filter((h) => !covers(h));
      if (remaining.length > 0) {
        const seen = await nextSeen(store, save, base, trusted);
        const header = buildAppDataDeletion(wallet, {
          game,
          name,
          version: nextVersion([base, ...trusted]),
          seen,
          savedAt: nowIso(),
        });
        const results = await Promise.all(remaining.map((h) => write(session, h, { header })));
        if (results.includes("stale") && attempt < MAX_RETRIES) continue;
      }
      const reports = views.map(reportOf);
      return { ok: reports.every((r) => r.ok), servers: reports };
    }
  }

  async function deleteEverything(input: {
    servers: readonly ServerEntry[];
    wallet: LinkedWallet;
    game?: GameSlug;
  }): Promise<AppDataDeleteReport> {
    const game = calls.gameOf(input);
    const reports = await Promise.all(
      input.servers.map(async (entry): Promise<AppDataServerReport> => {
        const { origin } = entry;
        if (appDataHost(entry) === null) return { origin, ok: false, error: "unverified" };
        const answer = await reported(origin, () => calls.deleteAll(entry, input.wallet, { game }));
        return answer.ok ? { origin, ok: true } : answer;
      }),
    );
    return { ok: reports.every((r) => r.ok), servers: reports };
  }

  async function updateReaders(input: AppDataReadersUpdate): Promise<AppDataReadersReport> {
    const { wallet, servers, formerServers = [], profile } = input;
    const everyone = [...servers, ...formerServers];
    const session = await begin(wallet, calls.gameOf(input), everyone, profile);
    return updateReadersIn(session, input);
  }

  async function updateReadersIn(
    session: Session,
    input: AppDataReadersUpdate,
  ): Promise<AppDataReadersReport> {
    const { wallet, servers, formerServers = [], add = [], remove = [] } = input;
    const { account, game } = session;
    const asked = await Promise.all([...servers, ...formerServers].map((s) => ask(session, s)));
    const lists = asked.map((a) => (a.ok ? a.answer.readers : undefined));
    if (lists.some(isNewerAppData)) {
      throw new Error("a newer app wrote the reader list, so this build must not replace it");
    }
    const report = (readers: AppDataReaders | null, reports: AppDataServerReport[]) => ({
      readers,
      ok: reports.slice(0, servers.length).every((r) => r.ok),
      servers: reports,
    });
    const all = [input.readers, ...lists];
    const current = newestAppDataReaders(all, { account, game });
    if (current === null && add.length === 0) {
      return report(
        null,
        asked.map((a) => (a.ok ? { origin: a.entry.origin, ok: true } : a)),
      );
    }
    // A silent server may hold a newer list than any that was found. That list would win later over
    // the one made here, and undo this change. Only the app can know that it has the newest.
    const silent = asked.flatMap((a) => (a.ok ? [] : [a.origin]));
    if (silent.length > 0 && !verifyAppDataReaders(input.readers, { account, game })) {
      throw new Error(
        `${silent.join(", ")} didn't answer and may have a newer reader list: pass \`readers\`, or try again later`,
      );
    }
    const gone = (device: DidKey) => remove.includes(device) || session.isRevoked(device);
    // Two devices of the player can sign a list of the same version at the same time. The new list
    // keeps the linked devices of both, so neither change is lost.
    const tied = all.filter(
      (list): list is AppDataReaders =>
        verifyAppDataReaders(list, { account, game }) && list.version === current?.version,
    );
    const joined = [...tied.flatMap((list) => list.readers), ...(current?.readers ?? []), ...add];
    const byDevice = new Map(joined.map((r) => [r.device, r])); // the last key given for a device
    const readers = buildAppDataReaders(wallet.account, {
      game,
      version: nextVersion([current]),
      readers: [...byDevice.values()].filter((r) => !gone(r.device)),
      servers: servers.map((s) => s.origin),
    });
    const given = await Promise.all(
      asked.map((a) => (a.ok ? giveReaders(session, a.entry, readers) : a)),
    );
    const failures = await resealAll(session, servers, asked.slice(0, servers.length), readers);
    return report(
      readers,
      given.map((r, i) => (r.ok ? (failures.get(i) ?? r) : r)),
    );
  }

  /**
   * Seal every save of the game once more, for the devices on a new list. Returns the servers where
   * that failed, by their place in `asked`.
   */
  async function resealAll(
    session: Session,
    servers: readonly ServerEntry[],
    asked: readonly Asked[],
    readers: AppDataReaders,
  ): Promise<Map<number, AppDataServerReport>> {
    const failures = new Map<number, AppDataServerReport>();
    const names = new Set(
      asked.flatMap((a) => (a.ok ? a.answer.saves.map((s) => String(s.header["name"])) : [])),
    );
    for (const name of names) {
      let views = asked.map((a) => under(session, a, name));
      for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
        if (await reseal(session, views, name, readers)) break;
        // Another device wrote in between.
        views = (await look(session, servers, name)).map((a) => under(session, a, name));
      }
      const held = heldIn(views);
      const { live } = standing(held, session.byRevoked);
      const closed = live.filter((h) => !sealedForAll(h, readers, session.isRevoked));
      const hashes = new Set<string | null>(closed.map(appDataRecordHash));
      views.forEach((v, i) => {
        const report = reportOf(v);
        const { origin } = report;
        if (!report.ok) failures.set(i, report);
        else if (v.ok && hashes.has(v.held.hash)) {
          failures.set(i, { origin, ok: false, error: "notSealed" });
        }
      });
    }
    return failures;
  }

  /** Seal one save once more where it is needed. Returns `false` when it changed in the meantime. */
  async function reseal(
    session: Session,
    views: readonly View[],
    name: AppDataName,
    readers: AppDataReaders,
  ): Promise<boolean> {
    const held = heldIn(views);
    const { live, deletions } = standing(held, session.byRevoked);
    const alone = live.length === 1;
    let settled = true;
    for (const header of live) {
      if (sealedForAll(header, readers, session.isRevoked)) continue;
      const open = (body: Uint8Array) => openAppData(session.wallet, header, body);
      const got = await download(session, held, header, open);
      if (!got.ok) {
        if (got.reason === "moved") settled = false;
        continue;
      }
      const sealed = sealAppData(session.wallet, {
        game: session.game,
        name,
        version: nextVersion([header]),
        // An install of its own for every copy. Two saves that were apart then stay apart. The list
        // of a revoked device may claim any write as its own, so it is never taken over.
        seen: mergeAppDataSeen(
          [newAppDataInstall(), 1],
          [
            ...(session.byRevoked(header) ? [] : [header.seen]),
            ...(alone ? deletions.map((d) => d.seen) : []),
          ],
        ),
        data: got.value,
        readers,
        revoked: session.revoked,
        savedAt: nowIso(),
        // Whoever reads the copy still learns where the data came from, and can revoke it later.
        writers: appDataWriters(header),
      });
      const hash = appDataRecordHash(header);
      // One save replaces whatever a server still has in its place. Of several, each replaces only
      // itself, since merging them is the game's.
      const places = held.filter((h) => h.report.ok && (alone || h.hash === hash));
      const copy = {
        header: sealed.header,
        data: toBase64(sealed.body),
        sharedBy: places.length,
      };
      const results = await Promise.all(
        places.map((h) => write(session, h, copy, keptCold(h) ? "archive" : undefined)),
      );
      if (results.includes("stale")) settled = false;
    }
    return settled;
  }

  async function approveLink(input: AppDataLinkApproval): Promise<AppDataLinkApproved> {
    const { wallet, link, servers } = input;
    const { game, device, key } = link;
    if (servers.length === 0) {
      throw new TypeError("a linked game needs at least one app data server");
    }
    const session = await begin(wallet, game, servers, input.profile);
    if (session.isRevoked(device)) {
      throw new Error("this device was revoked: the game has to make a new link request");
    }
    const update = { ...input, game, add: [{ device, key }] };
    const report = await updateReadersIn(session, update);
    const readers = report.readers as AppDataReaders; // a list with a device to add is never null
    const auth = authorizeDevice(wallet.account, device, { issued: nowIso() });
    return {
      ...report,
      readers,
      auth,
      text: appDataLinkText(buildAppDataLinkGrant(auth, readers)),
    };
  }

  return {
    sync: <T>(input: AppDataSyncInput<T>): Promise<AppDataSyncResult<T>> =>
      inTurn(input, (save) => sync(input, save)),
    deleteOne: (input: AppDataDeleteInput): Promise<AppDataDeleteReport> =>
      inTurn(input, (save) => deleteOne(input, save)),
    deleteEverything,
    updateReaders,
    approveLink,
  };
}

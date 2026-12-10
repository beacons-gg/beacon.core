import {
  appDataDeleteParamsSchema,
  appDataHeaderReadSchema,
  canonicalJson,
  canonicalJsonFits,
  conformsTo,
  MAX_APP_DATA_BYTES,
  MAX_APP_DATA_HEADER_BYTES,
  MAX_APP_DATA_PLAIN_BYTES,
  MAX_APP_DATA_SEEN,
  MAX_APP_DATA_WRITERS,
  opEnvelopeSchema,
  type AppDataDeletion,
  type AppDataHeader,
  type AppDataInstall,
  type AppDataName,
  type AppDataReaders,
  type AppDataSaveHeader,
  type AppDataSealedKey,
  type AppDataSeen,
  type DidKey,
  type GameSlug,
  type IsoTimestamp,
} from "@beaconsgg/protocol-types";
import { randomBytes, utf8ToBytes } from "@noble/hashes/utils";
import { base64urlnopad } from "@scure/base";
import { strFromU8 } from "fflate";
import type { Account, Device } from "./account";
import {
  compress,
  type Context,
  decompress,
  decrypt,
  encrypt,
  encryptionKeyPair,
  newKey,
  openBox,
  sealFor,
} from "./app-data-crypto";
import { verifyDeviceAuthorization } from "./authorization";
import { sha256Base64url } from "./crypto";
import { verifyOp } from "./op";
import { signAsDevice, signedByDevice } from "./self-signed";
import { holdsAccountRoot, walletIdentity, type LinkedWallet } from "./wallet";

// A game's private saves (`doc/spec/app-data.md`): sealing and opening a body, signing and checking a
// header, and telling which save contains which. Everything here is offline. The client SDK talks to
// the servers and runs the merge.

/**
 * Return the account's X25519 public key, which saves are sealed for. The key is derived from the
 * account root, so the recovery phrase alone opens every save.
 */
export function appDataAccountKey(account: Account): string {
  return encryptionKeyPair(account.root.privateKey, "account-key").publicKey;
}

/**
 * Return a device's X25519 public key, which a save is sealed for when the device is linked. The key
 * is derived from the device key, so a linked device stores no second secret.
 */
export function appDataDeviceKey(device: Device): string {
  return encryptionKeyPair(device.key.privateKey, "device-key").publicKey;
}

/**
 * Write a JSON value as the bytes to seal: its canonical JSON in UTF-8. Two equal values give the same
 * bytes whatever order their keys were set in, so a sync sees that nothing changed.
 *
 * @throws `Error` when the value has no canonical form, such as one that holds `NaN` or a `BigInt`.
 */
export function encodeAppDataJson(value: unknown): Uint8Array {
  return utf8ToBytes(canonicalJson(value));
}

/** Read the JSON value in an opened save. Throws a `SyntaxError` when the bytes are not JSON. */
export function decodeAppDataJson(bytes: Uint8Array): unknown {
  return JSON.parse(strFromU8(bytes)) as unknown; // not every React Native has `TextDecoder`
}

/** Make a new random install id, for a copy of an app that has none yet. */
export function newAppDataInstall(): AppDataInstall {
  return base64urlnopad.encode(randomBytes(12));
}

/** Why a save could not be sealed or opened, as {@link AppDataError} carries it. */
export type AppDataErrorReason =
  | "tooLarge" // over `MAX_APP_DATA_BYTES` sealed, or `MAX_APP_DATA_PLAIN_BYTES` unpacked
  | "noAccountKey" // a linked device has no reader list, so it can't seal for the account
  | "wrongBody" // the body is not the one the header names
  | "notReader" // the save was not sealed for this wallet
  | "corrupt"; // the key or the body does not decrypt or unpack

/**
 * The error {@link sealAppData} and {@link openAppData} throw. Switch on `reason`:
 *
 * - `tooLarge`: the save is over `MAX_APP_DATA_BYTES` sealed or `MAX_APP_DATA_PLAIN_BYTES` unpacked.
 * - `noAccountKey`: a linked device needs the game's reader list to seal a save.
 * - `wrongBody`: the body is not the one the header was signed for.
 * - `notReader`: the save was not sealed for this wallet. A linked device gets this for a save that
 *   was written before the device was linked or after the device was removed.
 * - `corrupt`: the key or the body doesn't decrypt or unpack.
 */
export class AppDataError extends Error {
  constructor(
    readonly reason: AppDataErrorReason,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "AppDataError";
  }
}

/** What every ciphertext of one save is bound to. */
const saveContext = (h: { account: DidKey; game: string; name: string; version: number }) =>
  ["save", h.account, h.game, h.name, h.version] as const satisfies Context;

/** The fields of a header the writer chooses, for {@link sealAppData} and {@link buildAppDataDeletion}. */
export interface AppDataWrite {
  /** The game the save belongs to. */
  game: GameSlug;
  /** The save's name. */
  name: AppDataName;
  /** One more than the highest version of this save the device has seen. */
  version: number;
  /**
   * The writes that go into this one, with the write's own entry first. Make the list with
   * {@link mergeAppDataSeen}.
   */
  seen: AppDataSeen;
  /** When the device writes this, as an ISO 8601 timestamp. Defaults to now. */
  savedAt?: IsoTimestamp;
}

/** What {@link sealAppData} makes a save from. */
export interface AppDataSealInput extends AppDataWrite {
  /** The data to keep, at most `MAX_APP_DATA_PLAIN_BYTES`. Don't compress it: the seal does. */
  data: Uint8Array;
  /**
   * The newest reader list of the game, already verified, or `null` when the game has no linked
   * devices. A linked device always passes one, since the list holds the account's key.
   */
  readers?: AppDataReaders | null;
  /** The devices the account's profile revokes. The save is never sealed for one of them. */
  revoked?: readonly DidKey[];
  /**
   * The devices the data came through, for a save that is sealed again as it was: pass
   * {@link appDataWriters} of that save. Leave it out for data this device wrote or merged.
   */
  writers?: readonly DidKey[];
}

/** A save ready to upload: the signed header, and the encrypted body as bytes. */
export interface SealedAppData {
  header: AppDataSaveHeader;
  body: Uint8Array;
}

/** The fields a save and a deletion share, as `wallet` signs them. */
function headerBase(wallet: LinkedWallet, write: AppDataWrite) {
  const own = write.seen[0];
  if (own === undefined) throw new Error("`seen` needs the write's own entry");
  return {
    type: "appDataSave" as const,
    format: 1 as const,
    ...walletIdentity(wallet),
    game: write.game,
    name: write.name,
    version: write.version,
    install: own[0],
    seen: write.seen,
    savedAt: write.savedAt ?? new Date().toISOString(),
  };
}

/** Seal a new 32-byte key for the account and for each of `readers`. */
export function sealKeyFor(
  accountKey: string,
  readers: AppDataReaders["readers"],
  key: Uint8Array,
  context: Context,
): AppDataSealedKey[] {
  return [
    sealFor("account", accountKey, key, context),
    ...readers.map((r) => sealFor(r.device, r.key, key, context)),
  ] as AppDataSealedKey[];
}

/** The key sealed for `wallet` in `keys`. Throws {@link AppDataError}. */
export function openKeyWith(
  wallet: LinkedWallet,
  keys: readonly AppDataSealedKey[],
  context: Context,
): Uint8Array {
  const root = holdsAccountRoot(wallet) ? wallet.account.root : undefined;
  const reader = root ? "account" : wallet.device.did;
  const entry = keys.find((k) => k.for === reader);
  if (entry === undefined) throw new AppDataError("notReader", "not sealed for this wallet");
  const own = root
    ? encryptionKeyPair(root.privateKey, "account-key")
    : encryptionKeyPair(wallet.device.key.privateKey, "device-key");
  try {
    return openBox(entry, own, context);
  } catch (cause) {
    throw new AppDataError("corrupt", "the sealed key does not open", { cause });
  }
}

/**
 * Encrypt a game's data for the player and sign its header, ready for `client.putAppData`.
 *
 * Every call makes a new key. The data is compressed and encrypted with that key, and the key is
 * sealed for the account and for each linked device on `readers`. A device in `revoked` is left out.
 *
 * `client.syncAppData` calls this for you and works out `version` and `seen`.
 *
 * @throws {@link AppDataError} with the reason `tooLarge`, or `noAccountKey` when a linked device
 * passes no `readers`.
 */
export function sealAppData(wallet: LinkedWallet, input: AppDataSealInput): SealedAppData {
  const { data, readers = null, revoked = [] } = input;
  if (data.length > MAX_APP_DATA_PLAIN_BYTES) {
    throw new AppDataError(
      "tooLarge",
      `the data is ${data.length} bytes; the cap is ${MAX_APP_DATA_PLAIN_BYTES}`,
    );
  }
  if (readers && (readers.account !== wallet.account.did || readers.game !== input.game)) {
    throw new Error("the reader list is for another account or game");
  }
  // The account's own key when the wallet can derive it, so a list never decides who the owner is.
  const accountKey = holdsAccountRoot(wallet)
    ? appDataAccountKey(wallet.account)
    : readers?.accountKey;
  if (accountKey === undefined) {
    throw new AppDataError("noAccountKey", "a linked device needs the game's reader list to seal");
  }
  const base = headerBase(wallet, input);
  const context = saveContext(base);
  const key = newKey();
  const body = encrypt(key, compress(data), context);
  if (body.length > MAX_APP_DATA_BYTES) {
    throw new AppDataError(
      "tooLarge",
      `the save is ${body.length} bytes; the cap is ${MAX_APP_DATA_BYTES}`,
    );
  }
  const linked = (readers?.readers ?? []).filter((r) => !revoked.includes(r.device));
  const header = signAsDevice(wallet.device, {
    ...base,
    hash: sha256Base64url(body),
    size: body.length,
    keys: sealKeyFor(accountKey, linked, key, context),
    readers: readers?.version ?? 0,
    ...(input.writers === undefined
      ? {}
      : { writers: input.writers.slice(0, MAX_APP_DATA_WRITERS) }),
  });
  return { header, body };
}

/**
 * Sign the record that a save is deleted, ready for `client.putAppData` without a body.
 *
 * Give `seen` every write the deletion covers. A save with a write the deletion doesn't list is a
 * newer one, and a sync keeps it.
 */
export function buildAppDataDeletion(wallet: LinkedWallet, write: AppDataWrite): AppDataDeletion {
  return signAsDevice(wallet.device, { ...headerBase(wallet, write), deleted: true as const });
}

/**
 * Decrypt a save's body and return the data, as it was given to {@link sealAppData}.
 *
 * Verify the header with {@link verifyAppDataHeader} first. This function checks that `body` is the
 * one the header names, and not who wrote the header.
 *
 * @throws {@link AppDataError} with the reason `wrongBody`, `notReader` or `corrupt`.
 */
export function openAppData(
  wallet: LinkedWallet,
  header: AppDataSaveHeader,
  body: Uint8Array,
): Uint8Array {
  if (sha256Base64url(body) !== header.hash) {
    throw new AppDataError("wrongBody", "the body is not the one the header names");
  }
  const context = saveContext(header);
  const key = openKeyWith(wallet, header.keys, context);
  try {
    return decompress(decrypt(key, body, context));
  } catch (cause) {
    throw new AppDataError("corrupt", "the save does not decrypt", { cause });
  }
}

/** Which save a header should be for, as {@link verifyAppDataHeader} checks it. */
export interface AppDataExpected {
  account: DidKey;
  game: GameSlug;
  /** Leave the name out to accept any save of the game. */
  name?: AppDataName;
}

/**
 * The result of {@link verifyAppDataHeader}: the header, or why it can't be trusted.
 *
 * - `newer`: the header has a `format` this build doesn't know. Leave the save alone and ask the
 *   player to update the app. Never write over it.
 * - `malformed`: the header doesn't match the schema, or is over `MAX_APP_DATA_HEADER_BYTES`.
 * - `mismatch`: the header is for another account, game or save.
 * - `badauth`: the account root didn't authorize the device, or the authorization had expired when
 *   the save was written.
 * - `badsig`: the device's signature doesn't verify.
 */
export type AppDataVerification =
  | { ok: true; header: AppDataHeader }
  | { ok: false; reason: "newer" | "malformed" | "mismatch" | "badauth" | "badsig" };

/**
 * Check, offline, that a header is for the save you asked about and was signed by a device of the
 * account.
 *
 * Pass the header as it was received. The authorization is checked at the header's `savedAt` and not
 * at the current time, since a browser session's authorization expires after days and its saves last
 * for years. Revocation is not checked, since it needs the account's profile: ask
 * {@link isDeviceRevoked} with `header.device`.
 */
export function verifyAppDataHeader(
  header: unknown,
  expected: AppDataExpected,
): AppDataVerification {
  if (isNewerAppData(header)) return { ok: false, reason: "newer" };
  if (
    !canonicalJsonFits(header, MAX_APP_DATA_HEADER_BYTES) ||
    !conformsTo(appDataHeaderReadSchema, header)
  ) {
    return { ok: false, reason: "malformed" };
  }
  if (
    header.account !== expected.account ||
    header.game !== expected.game ||
    (expected.name !== undefined && header.name !== expected.name)
  ) {
    return { ok: false, reason: "mismatch" };
  }
  const { auth } = header;
  if (
    auth.account !== header.account ||
    auth.authorizes !== header.device ||
    !verifyDeviceAuthorization(auth, Date.parse(header.savedAt))
  ) {
    return { ok: false, reason: "badauth" };
  }
  if (!signedByDevice(header, header.device)) return { ok: false, reason: "badsig" };
  return { ok: true, header };
}

/**
 * Return `true` when an app data document says it has a later `format` than this build reads: a
 * save's header, a reader list, a link request or its answer.
 *
 * Nothing in such a document can be checked. Treat `true` as a reason to leave what is there alone
 * and to ask the player to update the app.
 */
export function isNewerAppData(document: unknown): boolean {
  if (typeof document !== "object" || document === null) return false;
  const { type, format } = document as { type?: unknown; format?: unknown };
  return (
    typeof type === "string" &&
    type.startsWith("appData") &&
    typeof format === "number" &&
    format > 1
  );
}

/**
 * Return the record hash of what a server holds under a save's name: a save's header, a deletion, or
 * the signed `appdata.delete` envelope. A conditional write names the record it replaces by this
 * hash (`ifHash`).
 *
 * The hash is the sha256 of the record's canonical JSON, signature included. Pass the record as it
 * was received.
 *
 * @throws `Error` when the record has no canonical form.
 */
export function appDataRecordHash(record: object): string {
  return sha256Base64url(encodeAppDataJson(record));
}

/** The number of `install`'s newest write in `seen`, or 0 when the install isn't listed. */
export function appDataSeenNumber(seen: AppDataSeen, install: AppDataInstall): number {
  return seen.find(([id]) => id === install)?.[1] ?? 0;
}

/**
 * List the devices a save's data came through, newest first: the one that signed the header, and the
 * ones named in `writers` when the save was only sealed again. Each signer vouches for the rest of
 * the list and for nothing more, so a save counts as a revoked device's when any of them is revoked.
 */
export function appDataWriters(header: AppDataSaveHeader): DidKey[] {
  return [...new Set([header.device, ...(header.writers ?? [])])];
}

/** What a device remembers of the data it holds, in place of a header, for {@link appDataIncludes}. */
export interface AppDataContents {
  /** The newest write in the data: the install that made it and its number. */
  from: readonly [AppDataInstall, number];
  /** The record hash of the save that write made. */
  hash: string;
  /** Every write the data contains. */
  seen: AppDataSeen;
  /** When that save was written. */
  savedAt: IsoTimestamp;
}

const writeOf = (record: AppDataHeader | AppDataContents): readonly [AppDataInstall, number] =>
  "from" in record ? record.from : [record.install, appDataSeenNumber(record.seen, record.install)];
const hashOf = (record: AppDataHeader | AppDataContents): string =>
  "from" in record ? record.hash : appDataRecordHash(record);

/**
 * Return `true` when everything in `older` is already in `newer`. A header includes itself. Verify
 * both first, and ask {@link appDataReplaces} whether `older` can be dropped.
 *
 * Neither of two saves written on different devices at the same time includes the other. The game
 * merges those. The same goes for two different saves that claim the same write, which happens when a
 * phone is restored from a backup.
 *
 * A header can't include what was saved after its device's authorization expired. A key that leaks
 * later could otherwise sign a save with an earlier date and have it replace newer ones.
 */
export function appDataIncludes(
  newer: AppDataHeader | AppDataContents,
  older: AppDataHeader | AppDataContents,
): boolean {
  const [install, number] = writeOf(older);
  const [writer, own] = writeOf(newer);
  if (writer === install && own === number) return hashOf(newer) === hashOf(older);
  const expires = "auth" in newer ? newer.auth.expires : undefined;
  if (expires !== undefined && Date.parse(older.savedAt) > Date.parse(expires)) return false;
  return appDataSeenNumber(newer.seen, install) >= number;
}

/**
 * Return `true` when `newer` makes `older` redundant, so a sync drops `older` without reading it.
 *
 * Two records that each claim to include the other replace neither. Honest writers never make such a
 * pair, and dropping both would lose the save. Verify both first, and never let a record by a revoked
 * device replace another, since its `seen` can claim anything.
 */
export function appDataReplaces(newer: AppDataHeader, older: AppDataHeader): boolean {
  return appDataIncludes(newer, older) && !appDataIncludes(older, newer);
}

/** What {@link verifyAppDataDeleteAll} reads from the record of a deletion of everything. */
export interface AppDataCleared {
  /** When the player deleted everything, in milliseconds since the epoch. */
  at: number;
  /** The device that asked for it. Check that the account's profile doesn't revoke it. */
  device: DidKey;
  /**
   * Whether the request was made out to the server you got it from. `false` is a request to another
   * host, such as an earlier name of the same server, and says nothing about this one.
   */
  here: boolean;
}

/**
 * Check, offline, the signed request a server keeps after it deleted every save of an account:
 * `deletedAll` in the reply of `client.checkAppData`. Pass it as it was received.
 *
 * The server holds the record under every save name that has none of its own, so a write still names
 * it in `ifHash` when `here` is `false` or the device is revoked.
 *
 * @param expected - The account, and the `host` in the descriptor of the server that sent it.
 * @returns What the record says, or `null` when the account didn't sign it.
 */
export function verifyAppDataDeleteAll(
  envelope: unknown,
  expected: { account: DidKey; host: string },
): AppDataCleared | null {
  if (!conformsTo(opEnvelopeSchema, envelope) || envelope.op !== "appdata.delete") return null;
  const { params, actor, device, issuedAt } = envelope;
  if (actor !== expected.account || !conformsTo(appDataDeleteParamsSchema, params)) return null;
  const at = Date.parse(issuedAt);
  const here = params.host.toLowerCase() === expected.host.toLowerCase();
  return verifyOp(envelope, at).ok ? { at, device, here } : null;
}

/**
 * Make the `seen` of a new write from the writes that go into it: the write's own entry first, then
 * the newest number of every install in `sources`.
 *
 * The list holds at most `MAX_APP_DATA_SEEN` installs. Past that the installs that have gone longest
 * without a write are dropped, which can cost an extra merge later and never loses a save.
 *
 * @param own - This install's id and the number of the write being made.
 * @param sources - The `seen` of each save that went into the write.
 */
export function mergeAppDataSeen(
  own: readonly [AppDataInstall, number],
  sources: readonly AppDataSeen[],
): AppDataSeen {
  // Each list runs from newest to oldest, so an install's best place in any list is the closest
  // there is to when it last wrote.
  const best = new Map<AppDataInstall, { number: number; place: number }>();
  for (const seen of sources) {
    seen.forEach(([install, number], place) => {
      const held = best.get(install);
      best.set(install, {
        number: Math.max(number, held?.number ?? 0),
        place: Math.min(place, held?.place ?? place),
      });
    });
  }
  best.delete(own[0]);
  const others = [...best]
    .sort(([, a], [, b]) => a.place - b.place)
    .slice(0, MAX_APP_DATA_SEEN - 1)
    .map(([install, { number }]): [string, number] => [install, number]);
  return [[own[0], own[1]], ...others];
}

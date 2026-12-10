import {
  appDataLinkGrantReadSchema,
  appDataLinkReadSchema,
  appDataReadersReadSchema,
  conformsTo,
  MAX_APP_DATA_READERS,
  type AppDataLink,
  type AppDataLinkGrant,
  type AppDataReader,
  type AppDataReaders,
  type DeviceAuthorization,
  type DidKey,
  type GameSlug,
} from "@beaconsgg/protocol-types";
import { base64urlnopad } from "@scure/base";
import type { Account, Device } from "./account";
import {
  appDataAccountKey,
  appDataDeviceKey,
  appDataRecordHash,
  decodeAppDataJson,
  encodeAppDataJson,
} from "./app-data";
import { openAppDataServers, sealServers } from "./app-data-servers";
import { verifyDeviceAuthorization } from "./authorization";
import { signAsDevice, signedByDevice, signedByKey, signSelfSigned } from "./self-signed";
import type { LinkedWallet } from "./wallet";

// Linked devices (`doc/spec/app-data.md` §6): the root-signed list of the devices that can open one
// game's saves, and the request and answer that put a device on it.

/** What {@link buildAppDataReaders} builds a list from. */
export interface AppDataReadersInput {
  /** The one game the list is for. */
  game: GameSlug;
  /** One more than the version of the newest list for the game, or 1 for the first. */
  version: number;
  /** The linked devices, at most 8. An empty list takes every device off. */
  readers: readonly AppDataReader[];
  /** The game's app data servers, at most 4 origins. */
  servers: readonly string[];
}

/**
 * Build a game's reader list and sign it with the account root, ready for `client.putAppDataReaders`.
 *
 * The list names the linked devices that can open the game's saves. It also carries the game's
 * servers, sealed so that only the account and those devices can read them.
 *
 * @throws `Error` for more than 8 readers, more than 4 servers or a server that isn't an origin.
 */
export function buildAppDataReaders(account: Account, input: AppDataReadersInput): AppDataReaders {
  if (input.readers.length > MAX_APP_DATA_READERS) {
    throw new Error(`a game can have at most ${MAX_APP_DATA_READERS} linked devices`);
  }
  const base = {
    type: "appDataReaders" as const,
    format: 1 as const,
    account: account.did,
    game: input.game,
    version: input.version,
    accountKey: appDataAccountKey(account),
    readers: input.readers.map(({ device, key }) => ({ device, key })),
  };
  return signSelfSigned(account, { ...base, servers: sealServers(base, input.servers) });
}

/**
 * Return `true` when `list` is a well-formed reader list for this account and game, signed by the
 * account root. Pass the list as it was received. Never throws.
 */
export function verifyAppDataReaders(
  list: unknown,
  expected: { account: DidKey; game: GameSlug },
): list is AppDataReaders {
  return (
    conformsTo(appDataReadersReadSchema, list) &&
    list.account === expected.account &&
    list.game === expected.game &&
    signedByKey(list, list.account)
  );
}

/** The hash of what the account signed. A `proof` can carry a field that nobody signed. */
function signedHash({ proof: _proof, ...body }: AppDataReaders): string {
  return appDataRecordHash(body);
}

/**
 * Return `true` when `next` takes the place of `current`: its version is higher, or the versions are
 * equal and the hash of `next` without its `proof` sorts later as text. A server stores a list only
 * when this holds for the one it has. Verify both first.
 *
 * Two devices of a player can sign a list of the same version at the same time. The hash then makes
 * every server and every device settle on the same one. `false` both ways means the lists are the
 * same.
 */
export function appDataReadersReplace(next: AppDataReaders, current: AppDataReaders): boolean {
  if (next.version !== current.version) return next.version > current.version;
  return signedHash(next) > signedHash(current);
}

/** {@link appDataReadersReplace} for a copy nothing is known about yet. */
function mayReplace(list: unknown, current: AppDataReaders): boolean {
  try {
    return appDataReadersReplace(list as AppDataReaders, current);
  } catch {
    return false; // not an object, or one with no canonical form
  }
}

/**
 * Pick the list to use among copies from several servers: the one that verifies for this account and
 * game and replaces every other ({@link appDataReadersReplace}).
 *
 * Pass the newest list the device remembers along with the fetched copies. A server that serves an
 * old list then can't bring back a device the player removed.
 *
 * @returns The list, or `null` when no copy verifies.
 */
export function newestAppDataReaders(
  lists: readonly unknown[],
  expected: { account: DidKey; game: GameSlug },
): AppDataReaders | null {
  let best: AppDataReaders | null = null;
  for (const list of lists) {
    // The order first, so a copy that can't win costs no signature check: most copies are the same.
    if (best !== null && !mayReplace(list, best)) continue;
    if (verifyAppDataReaders(list, expected)) best = list;
  }
  return best;
}

// ── Linking ──

/**
 * Build a game's request to be linked to an account that lives in another app, signed with the new
 * device's key.
 *
 * Show {@link appDataLinkText} of the request as a QR code, or send it as a deep link. Keep the
 * device key in secure storage until the answer comes back.
 *
 * @param input - The game's slug, and the servers to suggest when the player has none for the game.
 */
export function buildAppDataLink(
  device: Device,
  input: { game: GameSlug; servers?: readonly string[] },
): AppDataLink {
  const body = {
    type: "appDataLink" as const,
    format: 1 as const,
    game: input.game,
    device: device.did,
    key: appDataDeviceKey(device),
    servers: [...(input.servers ?? [])],
  };
  return signAsDevice(device, body);
}

/** Build the answer to a link request from the device's authorization and the new reader list. */
export function buildAppDataLinkGrant(
  auth: DeviceAuthorization,
  readers: AppDataReaders,
): AppDataLinkGrant {
  return { type: "appDataLinkGrant", format: 1, auth, readers };
}

/**
 * Write a link request or its answer as text for a QR code or a deep link: base64url of the JSON,
 * which needs no escaping in a URL.
 */
export function appDataLinkText(link: AppDataLink | AppDataLinkGrant): string {
  return base64urlnopad.encode(encodeAppDataJson(link));
}

/** More text than any request or answer makes, so a huge scan or paste is not decoded. */
const MAX_LINK_TEXT = 32_768;

/** The JSON value in `text`, or `undefined` when there is none. */
function linkJson(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed.length > MAX_LINK_TEXT) return undefined;
  try {
    return decodeAppDataJson(base64urlnopad.decode(trimmed));
  } catch {
    return undefined;
  }
}

/**
 * Read a link request from its text and check the new device's signature.
 *
 * The signature proves the request was made by the device it names. Who holds that device is for the
 * player to decide, so show them the game and say what linking allows before you approve it.
 *
 * @returns The request, or `null` when the text is not a valid one.
 */
export function readAppDataLink(text: string): AppDataLink | null {
  const link = linkJson(text);
  if (!conformsTo(appDataLinkReadSchema, link)) return null;
  return signedByDevice(link, link.device) ? link : null;
}

/** A linked game's wallet and reader list, from {@link acceptAppDataLinkGrant}. */
export interface AcceptedAppDataLink {
  /** The wallet that signs as the new device. Store its `auth` beside the device key. */
  wallet: LinkedWallet;
  /** The game's reader list. Pass it to `client.syncAppData`. */
  readers: AppDataReaders;
  /** The game's app data servers. */
  servers: string[];
}

/**
 * Read the answer to a link request, and check that it authorizes this device and lists it as a
 * reader of this game.
 *
 * The answer decides which account the game plays as. Show the player the account and ask them to
 * confirm it, since an app that intercepts a deep link could answer for an account of its own.
 *
 * @param device - The device the request was made with.
 * @returns The wallet to sign with, or `null` when the answer is not for this device and game.
 */
export function acceptAppDataLinkGrant(
  device: Device,
  game: GameSlug,
  text: string,
): AcceptedAppDataLink | null {
  const grant = linkJson(text);
  if (!conformsTo(appDataLinkGrantReadSchema, grant)) return null;
  const { auth, readers } = grant;
  if (auth.authorizes !== device.did || !verifyDeviceAuthorization(auth)) return null;
  if (!verifyAppDataReaders(readers, { account: auth.account, game })) return null;
  const wallet: LinkedWallet = { account: { did: auth.account }, device, auth };
  const key = appDataDeviceKey(device);
  if (!readers.readers.some((r) => r.device === device.did && r.key === key)) return null;
  const servers = openAppDataServers(wallet, readers);
  return servers === null ? null : { wallet, readers, servers };
}

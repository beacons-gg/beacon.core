import {
  appDataServersSchema,
  conformsTo,
  type AppDataReaders,
  type AppDataSealedServers,
  type DidKey,
  type GameSlug,
  type ProfileDoc,
} from "@beaconsgg/protocol-types";
import { utf8ToBytes } from "@noble/hashes/utils";
import { base64urlnopad } from "@scure/base";
import type { Account } from "./account";
import { decodeAppDataJson, openKeyWith, sealKeyFor } from "./app-data";
import { type Context, decrypt, derive, encrypt, newKey } from "./app-data-crypto";
import type { LinkedWallet } from "./wallet";

// Which servers hold a game's saves (`doc/spec/app-data.md` §5): an entry in the player's profile
// that only the account root opens, and the copy in a reader list that linked devices open too.

/** A list is padded to a multiple of this, so its length doesn't tell how many servers it holds. */
const PAD_TO = 512;

/** `value` as JSON, padded with spaces, which a JSON parse ignores. */
function paddedJson(value: unknown): Uint8Array {
  const json = utf8ToBytes(JSON.stringify(value));
  const padded = new Uint8Array(Math.ceil(json.length / PAD_TO) * PAD_TO).fill(0x20);
  padded.set(json);
  return padded;
}

function checkServers(servers: readonly string[]): void {
  if (!conformsTo(appDataServersSchema, servers)) {
    throw new Error("expected at most 4 app data servers, each an origin like https://host");
  }
}

// ── The profile's entries ──

/** The app data servers a player picked for one game. */
export interface AppDataServerList {
  /** The game's slug. */
  game: GameSlug;
  /** The servers' origins, in the player's order. An empty list means app data is off. */
  servers: string[];
}

/** The profile's label for a game: the same for every app with the phrase, and noise to anyone else. */
function profileLabel(account: Account, game: GameSlug): string {
  return base64urlnopad.encode(derive(account.root.privateKey, ["profile-label", game], 16));
}

const profileKey = (account: Account) => derive(account.root.privateKey, ["profile-key"]);
const profileContext = (account: DidKey, label: string): Context => ["profile", account, label];

/** The list sealed under `label` in `entry`, or `null` when it doesn't open or isn't a list. */
function openEntry(key: Uint8Array, account: DidKey, label: string, entry: unknown) {
  if (typeof entry !== "string") return null;
  try {
    const opened = decodeAppDataJson(
      decrypt(key, base64urlnopad.decode(entry), profileContext(account, label)),
    );
    const { game, servers } = opened as { game?: unknown; servers?: unknown };
    if (typeof game !== "string" || !conformsTo(appDataServersSchema, servers)) return null;
    return { game, servers: [...servers] };
  } catch {
    return null;
  }
}

/**
 * Read every game's app data servers from the account's own profile, with the account root.
 *
 * Use this to delete an account: the profile is the only place that lists the servers of every game,
 * so read the list before you remove the profile. For one game, use {@link profileAppDataServers}.
 * An entry that doesn't open is left out. Verify the profile first.
 */
export function openProfileAppData(
  account: Account,
  profile: Pick<ProfileDoc, "id" | "appData">,
): AppDataServerList[] {
  if (profile.id !== account.did) return [];
  const key = profileKey(account);
  return Object.entries(profile.appData ?? {}).flatMap(([label, entry]) => {
    const opened = openEntry(key, account.did, label, entry);
    return opened === null ? [] : [opened];
  });
}

/**
 * Read one game's app data servers from the account's own profile, with the account root.
 *
 * @returns The servers, `[]` when the player turned app data off, or `null` when the profile has no
 * entry for the game, as before the player's first choice.
 */
export function profileAppDataServers(
  account: Account,
  profile: Pick<ProfileDoc, "id" | "appData">,
  game: GameSlug,
): string[] | null {
  if (profile.id !== account.did) return null;
  const label = profileLabel(account, game);
  const opened = openEntry(profileKey(account), account.did, label, profile.appData?.[label]);
  return opened?.game === game ? opened.servers : null;
}

/** A change to one game's entry in a profile, as `buildProfile` takes it. */
export interface ProfileAppDataInput {
  /** The game's slug. */
  game: GameSlug;
  /**
   * The servers' origins, at most 4. An empty list records that the player turned app data off.
   * `null` removes the entry.
   */
  servers: readonly string[] | null;
}

/**
 * `held`'s entries with one game's entry set or removed. An entry that already says the same is kept
 * as it is, so publishing again doesn't show which game changed.
 */
export function withAppDataEntry(
  account: Account,
  held: Readonly<Record<string, string>>,
  input: ProfileAppDataInput,
): Record<string, string> {
  const label = profileLabel(account, input.game);
  const { [label]: current, ...others } = held;
  if (input.servers === null) return others;
  checkServers(input.servers);
  const key = profileKey(account);
  const opened = openEntry(key, account.did, label, current);
  if (opened?.game === input.game && sameList(opened.servers, input.servers)) return { ...held };
  const plain = paddedJson({ game: input.game, servers: input.servers });
  const entry = base64urlnopad.encode(encrypt(key, plain, profileContext(account.did, label)));
  return { ...others, [label]: entry };
}

const sameList = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((value, i) => value === b[i]);

// ── The copy in a reader list ──

type ListBase = Pick<AppDataReaders, "account" | "game" | "version" | "accountKey" | "readers">;

const listContext = (list: Pick<ListBase, "account" | "game" | "version">): Context => [
  "servers",
  list.account,
  list.game,
  list.version,
];

/** `servers` sealed for the account and each reader of `list`. */
export function sealServers(list: ListBase, servers: readonly string[]): AppDataSealedServers {
  checkServers(servers);
  const context = listContext(list);
  const key = newKey();
  return {
    keys: sealKeyFor(list.accountKey, list.readers, key, context),
    data: base64urlnopad.encode(encrypt(key, paddedJson({ servers }), context)),
  };
}

/**
 * Read a game's app data servers from its reader list. A linked device finds its servers this way,
 * since only the account root opens the profile's entry. Verify the list first.
 *
 * @returns The servers, or `null` when the list doesn't name this wallet's device or doesn't open.
 */
export function openAppDataServers(wallet: LinkedWallet, list: AppDataReaders): string[] | null {
  const context = listContext(list);
  try {
    const key = openKeyWith(wallet, list.servers.keys, context);
    const opened = decodeAppDataJson(
      decrypt(key, base64urlnopad.decode(list.servers.data), context),
    );
    const { servers } = opened as { servers?: unknown };
    return conformsTo(appDataServersSchema, servers) ? [...servers] : null;
  } catch {
    return null;
  }
}

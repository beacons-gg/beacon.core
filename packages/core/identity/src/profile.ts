import {
  conformsTo,
  MAX_PROFILE_BYTES,
  profileBytes,
  profileDocReadSchema,
  profileRemovalSchema,
  type DeviceAuthorization,
  type DidKey,
  type IsoTimestamp,
  type ProfileDoc,
  type ProfileRemoval,
  type Proof,
} from "@beaconsgg/protocol-types";
import type { Account } from "./account";
import { withAppDataEntry, type ProfileAppDataInput } from "./app-data-servers";
import { verifyDeviceAuthorization } from "./authorization";
import { PROFILE_OWNED_FIELDS } from "./profile-fields";
import { signedByKey, signSelfSigned } from "./self-signed";

// Profile document support (`doc/spec/identity.md` §6): the signed snapshot of an account's current
// device key set (`devices`) and revocations (`revoked`). The account root authorizes per-device
// keys, and the profile is the published, self-signed record of them.
//
// The signed `version` is the rollback guard. Revocation is online and best-effort (§2.1), so a
// consumer must reject a profile whose `version` is at or below the highest it has accepted, or an
// attacker replays the profile from before a revocation. `acceptProfile` folds the verify and that
// check together. Device `expires` (offline expiry, §10.3) also rides in each profile entry, so the
// offline-expiry mitigation applies to profile-listed devices too.

/**
 * What {@link buildProfile} builds a profile from: the account's devices, revocations, public name
 * and services.
 */
export interface ProfileInput {
  /** The account's current devices, each with its `did:key` and its authorization from the root. */
  devices: { did: DidKey; auth: DeviceAuthorization }[];
  /**
   * The profile's version. Defaults to 1. Raise the version by at least one on every change, since
   * a server or player keeps the highest version it has seen and refuses a lower or equal one.
   */
  version?: number;
  /**
   * The `did:key`s of devices the account revoked. A server refuses ops from a revoked device once
   * the server holds this profile.
   */
  revoked?: DidKey[];
  /** Handles the player claims, such as `zoe@beacon.example`. */
  handles?: string[];
  /** The name other players see. */
  displayName?: string;
  /**
   * The account's avatar, with a scheme: `"emoji:🦊"`, or `"image:<hash>@host"` for an uploaded
   * image (`doc/spec/identity.md` §6).
   */
  avatar?: string;
  /**
   * The services the account publishes, such as `{ type: "mailbox", endpoint: "beacon.example" }`
   * for the host other players send mail to (`doc/spec/mailbox-client.md` §6).
   */
  services?: { type: string; endpoint: string }[];
  /**
   * The app data servers the player picked for your game, to set or remove your game's entry. The
   * entry is sealed, so nobody without the account root learns the game or the servers. Leave the
   * field out to keep every entry of `supersedes` as it is.
   */
  appData?: ProfileAppDataInput;
  /** When the profile was last changed, as an ISO 8601 timestamp. Defaults to now. */
  updated?: IsoTimestamp;
  /**
   * The profile this one replaces: the best published copy, such as `client.fetchBestProfile`
   * returns. Fields this version of the SDK does not manage are copied forward from it (see
   * {@link buildProfile}).
   *
   * The profile is ignored unless it belongs to this account and its signature verifies, so the
   * root never signs a field a server added to a copy.
   */
  supersedes?: ProfileDoc | null;
}

/**
 * Whether `doc`'s root self-signature covers its body: a profile (not its devices: see
 * {@link verifyProfile}) or a profile removal.
 */
function selfSigned(doc: { id: DidKey; proof: Proof }): boolean {
  return signedByKey(doc, doc.id);
}

/**
 * What a rebuild for `account` takes from `supersedes`: the top-level fields no build here owns, and
 * the app data entries. See {@link buildProfile}.
 */
function carriedFields(account: Account, supersedes: ProfileDoc | null | undefined) {
  if (!supersedes || supersedes.id !== account.did || !selfSigned(supersedes)) {
    return { fields: {}, appData: {} };
  }
  return {
    fields: Object.fromEntries(
      Object.entries(supersedes).filter(([key]) => !PROFILE_OWNED_FIELDS.has(key)),
    ),
    appData: supersedes.appData ?? {},
  };
}

/**
 * The error {@link buildProfile} throws for a profile larger than `MAX_PROFILE_BYTES`, which no
 * server accepts. `bytes` holds the profile's size.
 */
export class ProfileTooLargeError extends Error {
  constructor(readonly bytes: number) {
    super(`profile is ${bytes} bytes; the cap is ${MAX_PROFILE_BYTES}`);
    this.name = "ProfileTooLargeError";
  }
}

/**
 * Build the account's profile and sign it with the account root, ready for `client.publishProfile`.
 *
 * The function owns these top-level fields: `id`, `version`, `handles`, `displayName`, `avatar`,
 * `devices`, `revoked`, `services`, `appData`, `updated`, `proof` and `keyAgreement`. The function
 * writes each of them, from the account, from `input` or by signing, except `keyAgreement`, which it
 * drops, so a key never outlives a revocation on a build that does not manage keys. Every other
 * top-level field of `input.supersedes` belongs to a newer build and is copied forward, since a
 * profile is signed whole and a rebuild without the field would publish a higher version without it.
 * Only top-level fields are copied: what sits inside a device or service entry is rebuilt from
 * `input`.
 *
 * The `appData` entries of `input.supersedes` are copied forward too, one for each game the player
 * plays, and `input.appData` changes your own game's entry.
 *
 * When the copied parts would push the profile over `MAX_PROFILE_BYTES`, the newer build's fields are
 * dropped first and the `appData` entries of other games after them. They never block what you
 * publish, such as a revocation.
 *
 * @throws {@link ProfileTooLargeError} when the profile is still over `MAX_PROFILE_BYTES`, so you
 * learn it here and not from every server refusing it.
 */
export function buildProfile(account: Account, input: ProfileInput): ProfileDoc {
  const carried = carriedFields(account, input.supersedes);
  const own = input.appData;
  const entries = (held: Record<string, string>) =>
    own === undefined ? held : withAppDataEntry(account, held, own);
  const all = entries(carried.appData);
  // Built in order until one fits. The last holds only what the caller asked for.
  const attempts = [
    () => signedProfile(account, input, carried.fields, all),
    () => signedProfile(account, input, {}, all),
    () => signedProfile(account, input, {}, entries({})),
  ];
  let bytes = 0;
  for (const attempt of attempts) {
    const doc = attempt();
    bytes = profileBytes(doc);
    if (bytes <= MAX_PROFILE_BYTES) return doc;
  }
  throw new ProfileTooLargeError(bytes);
}

/** {@link buildProfile}'s doc with `carried` under the fields it owns, signed. */
function signedProfile(
  account: Account,
  input: ProfileInput,
  carried: Record<string, unknown>,
  appData: Record<string, string>,
): ProfileDoc {
  const updated = input.updated ?? new Date().toISOString();
  const body = {
    ...carried,
    id: account.did,
    version: input.version ?? 1,
    ...(input.handles ? { handles: input.handles } : {}),
    ...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
    ...(input.avatar !== undefined ? { avatar: input.avatar } : {}),
    devices: input.devices.map((d) => ({
      key: d.did,
      auth: {
        issued: d.auth.issued,
        ...(d.auth.expires !== undefined ? { expires: d.auth.expires } : {}),
        sig: d.auth.sig,
      },
    })),
    ...(input.revoked && input.revoked.length > 0 ? { revoked: input.revoked } : {}),
    ...(input.services && input.services.length > 0 ? { services: input.services } : {}),
    ...(Object.keys(appData).length > 0 ? { appData } : {}),
    updated,
  };
  return signSelfSigned(account, body);
}

/**
 * Return `true` when a received profile is well formed and signed by its own account root, and
 * every device it lists has a valid and unexpired authorization from that root.
 *
 * Pass the body exactly as it came from the server, without parsing it first: a profile from a
 * newer app, with fields this version does not know, still verifies. `true` narrows `profile` to
 * `ProfileDoc`. The check does not read `revoked` or `version`: use {@link isDeviceRevoked} and
 * {@link acceptProfile} for those.
 *
 * The rule matches `verifyDescriptor`: the shape check uses the read schema, and the signature is
 * checked over the raw body.
 *
 * @param now - The time to check device expiry against, in milliseconds since the epoch. Defaults
 * to now.
 */
export function verifyProfile(profile: unknown, now: number = Date.now()): profile is ProfileDoc {
  if (!conformsTo(profileDocReadSchema, profile) || !selfSigned(profile)) return false;

  for (const device of profile.devices) {
    if (!verifyDeviceAuthorization(authorizationFromProfileEntry(profile.id, device), now)) {
      return false;
    }
  }
  return true;
}

/**
 * Rebuild a device's full `DeviceAuthorization` from its entry in a profile's `devices`.
 *
 * A profile leaves out each authorization's `authorizes` and `account`, since they are the entry's
 * `key` and the profile's `id`. Use this when recovering an account, to keep the devices its
 * published profile lists.
 *
 * {@link buildProfile} strips the two fields, and this is the exact inverse. {@link verifyProfile}
 * uses it too. If the two ever disagreed, a recovered device's republished authorization would stop
 * verifying.
 *
 * @param accountDid - The profile's `id`.
 */
export function authorizationFromProfileEntry(
  accountDid: DidKey,
  entry: ProfileDoc["devices"][number],
): DeviceAuthorization {
  return {
    authorizes: entry.key,
    account: accountDid,
    issued: entry.auth.issued,
    ...(entry.auth.expires !== undefined ? { expires: entry.auth.expires } : {}),
    sig: entry.auth.sig,
  };
}

/**
 * Pick the profile to believe among copies of one account's profile fetched from several servers:
 * the copy with the highest `version` that is for `did` and verifies.
 *
 * Pass the copies as fetched. Anything that is not a profile is skipped. On a tie the earlier copy
 * wins, so pass copies in the order of the player's server list. `client.fetchBestProfile` fetches
 * and calls this for you.
 *
 * The version check runs before the costly {@link verifyProfile}, so a copy that cannot win is
 * never verified. Every client uses this one rule, since a rule about trust must not have two
 * spellings.
 *
 * @param now - The time to check device expiry against, in milliseconds since the epoch. Defaults
 * to now. Pass 0 to read what the account signed last, such as its `revoked` list, also when the
 * authorization of a device it lists has expired since.
 * @returns The profile, or `null` when no copy verifies.
 */
export function bestVerifiedProfile(
  did: DidKey | string,
  docs: readonly unknown[],
  now: number = Date.now(),
): ProfileDoc | null {
  let best: ProfileDoc | null = null;
  for (const doc of docs) {
    if (
      conformsTo(profileDocReadSchema, doc) &&
      doc.id === did &&
      (best === null || doc.version > best.version) &&
      verifyProfile(doc, now)
    ) {
      best = doc;
    }
  }
  return best;
}

/**
 * The result of {@link acceptProfile}: the accepted profile, or `invalid` when the profile does not
 * verify, or `stale` when its version is not higher than the profile already held.
 */
export type ProfileAcceptance =
  { ok: true; profile: ProfileDoc } | { ok: false; reason: "invalid" | "stale" };

/**
 * What a holder must keep of an account's profile to order the next one: the account and the
 * highest version accepted. A whole profile is one, and so is what a server keeps after a removal,
 * which also sets `removed`.
 */
export type HeldProfile = Pick<ProfileDoc, "id" | "version"> & { removed?: boolean };

/**
 * Decide whether to replace a stored profile with `next`: accept `next` only when it verifies and
 * its `version` is higher than that of `current` for the same account.
 *
 * Use this wherever you keep profiles, such as a cache of other players. An old profile from before
 * a revocation is then refused as `stale` and never replaces a newer one. The version is compared
 * only when `next.id` equals `current.id`, so check that `next` is for the account you asked about.
 *
 * @param current - The profile you hold for this account, or what you kept of the profile after a
 * removal, or `undefined` for none.
 * @param now - The time to check device expiry against, in milliseconds since the epoch.
 * Defaults to now.
 */
export function acceptProfile(
  current: HeldProfile | undefined,
  next: unknown,
  now: number = Date.now(),
): ProfileAcceptance {
  if (!verifyProfile(next, now)) return { ok: false, reason: "invalid" };
  if (current && current.id === next.id && next.version <= current.version) {
    return { ok: false, reason: "stale" };
  }
  return { ok: true, profile: next };
}

/**
 * Return `true` when the profile lists `deviceDid` in `revoked`.
 *
 * Revocation reaches only those who read the newest profile, so the check is only as fresh as the
 * profile you pass. A server that removed a profile passes the `revoked` list it kept.
 */
export function isDeviceRevoked(profile: Pick<ProfileDoc, "revoked">, deviceDid: DidKey): boolean {
  return (profile.revoked ?? []).includes(deviceDid);
}

/**
 * Build the account's request that the server at `host` drop its published profile, signed with
 * the account root, ready for `client.removeProfile`.
 *
 * Removals and profiles share one version sequence. Pass a `version` higher than any profile the
 * account published, and publish any later profile at a higher version still. Take `host` from the
 * client SDK's `signingHost(entry)`. A server refuses a removal made out to another host, and a
 * descriptor can give another server's name.
 *
 * Spec: `doc/spec/identity.md` §6.3.
 */
export function buildProfileRemoval(
  account: Account,
  input: { version: number; host: string },
): ProfileRemoval {
  return signSelfSigned(account, {
    type: "profileRemoval" as const,
    id: account.did,
    version: input.version,
    host: input.host,
  });
}

/**
 * Return `true` when `removal` is a well-formed profile removal signed by the account root it
 * names. A removal with a field this build doesn't know is refused.
 *
 * The check does not read `host` or `version`: {@link acceptProfileRemoval} checks both. Never
 * throws.
 */
export function verifyProfileRemoval(removal: unknown): removal is ProfileRemoval {
  return conformsTo(profileRemovalSchema, removal) && selfSigned(removal);
}

/**
 * The result of {@link acceptProfileRemoval}: the accepted removal, or why it was refused.
 *
 * - `invalid`: the removal does not verify, or names another host.
 * - `stale`: the version does not pass the version held.
 */
export type ProfileRemovalAcceptance =
  { ok: true; removal: ProfileRemoval } | { ok: false; reason: "invalid" | "stale" };

/**
 * Decide whether the server at `host` takes a profile removal: the removal must verify, name
 * `host` and pass the version held for the account.
 *
 * A server keeps the account and the removal's version in place of the profile, also when it held
 * nothing for the account, so no copy of an older profile can be published there later.
 * {@link acceptProfile} refuses such a copy as `stale`, and this function refuses a replayed
 * removal once the player publishes a newer profile. The same removal sent again is accepted, so a
 * player whose first attempt lost its reply can retry.
 *
 * @param current - What the server holds for the account: the profile, what it kept of an earlier
 * removal (with `removed` set), or `undefined` for nothing.
 * @param host - The server's own `host`, as in its descriptor. Case is ignored, as in DNS.
 */
export function acceptProfileRemoval(
  current: HeldProfile | undefined,
  next: unknown,
  host: string,
): ProfileRemovalAcceptance {
  // The host before the signature, so a removal made out to another server costs no curve check.
  if (
    !conformsTo(profileRemovalSchema, next) ||
    next.host.toLowerCase() !== host.toLowerCase() ||
    !selfSigned(next)
  ) {
    return { ok: false, reason: "invalid" };
  }
  if (current?.id === next.id && !removalAdvances(current, next.version)) {
    return { ok: false, reason: "stale" };
  }
  return { ok: true, removal: next };
}

/** Whether a removal at `version` passes `held`: a higher version, or the same removal again. */
function removalAdvances(held: HeldProfile, version: number): boolean {
  return version > held.version || (held.removed === true && version === held.version);
}

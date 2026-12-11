/**
 * `client.updateProfile`: change the player's profile on every server without undoing what another
 * device or another game published (`doc/spec/identity.md` §6).
 *
 * A profile is signed whole, so a change replaces the document. The change therefore starts from the
 * newest copy there is, every revocation of every copy is kept, and a server gets the new profile only
 * after it said what it holds.
 */
import {
  authorizationFromProfileEntry,
  buildProfile,
  openProfileAppData,
  verifyProfile,
  type Account,
  type ProfileAppDataInput,
  type ProfileInput,
  type Wallet,
} from "@beaconsgg/identity";
import type { DidKey, ProfileDoc } from "@beaconsgg/protocol-types";
import { ApiError, isFault, trimUrl } from "./transport";

/**
 * The input of `client.updateProfile`: who signs, where the profile goes and what to change. A part
 * of the profile that you leave out stays as the newest copy has it.
 */
export interface ProfileUpdate {
  /** A wallet with the account root, which signs the profile. */
  wallet: Wallet;
  /**
   * The origins of every server the player uses. The profile also goes to each server that keeps the
   * player's saves, for any game. Leave out a server the player removed their profile from: a later
   * version brings the profile back there.
   */
  origins: readonly string[];
  /** The newest profile your app holds, so a server with an old copy can't undo anything. */
  profile?: ProfileDoc | null;
  /** The name other players see. `null` removes it. */
  displayName?: string | null;
  /** The avatar, such as `"emoji:🦊"`. `null` removes it. */
  avatar?: string | null;
  /** The handles the player claims, all of them. */
  handles?: ProfileInput["handles"];
  /** The services the account publishes, all of them. */
  services?: ProfileInput["services"];
  /** The app data servers the player picked for your game. */
  appData?: ProfileAppDataInput;
  /** Devices to add, such as `{ did: wallet.device.did, auth: wallet.auth }` on a new phone. */
  addDevices?: ProfileInput["devices"];
  /** Devices to revoke for good. Nothing brings a revoked device back. */
  revokeDevices?: readonly DidKey[];
  /**
   * A version the profile has to pass. Pass the version of a profile removal to bring the profile back
   * to the server it was removed from.
   */
  above?: number;
}

/** How one server came out of `client.updateProfile`. */
export interface ProfileServerReport {
  /** The server's origin. */
  origin: string;
  /** `true` when the server took the profile. */
  ok: boolean;
  /**
   * Why the server didn't, when `ok` is `false`: its refusal code, or `unreachable`. `stale` means
   * that the server holds a newer version that it doesn't show, such as the record of a removal.
   */
  error?: string;
}

/** The result of `client.updateProfile`. */
export interface ProfileUpdateResult {
  /**
   * How the change came out.
   *
   * - `published`: every server took the profile.
   * - `partial`: at least one server took it. Call `updateProfile` again later without the change, with
   *   this `profile` and with `missed` among the `origins`. Until then a device you revoked still works
   *   on the servers in `missed`.
   * - `failed`: no server took it. Make the same change again later.
   */
  status: "published" | "partial" | "failed";
  /** The newest profile there is, or `null` for none. Store it and pass it to the next call. */
  profile: ProfileDoc | null;
  /** The origins of the servers that didn't take the profile. */
  missed: string[];
  /** How each server came out: your `origins` first, then the other servers that keep saves. */
  servers: ProfileServerReport[];
}

/** What the update needs from the client. */
export interface ProfileUpdateDeps {
  /** The server's copy as received, or `null` when the server says it has none. Throws a fault. */
  readProfile(origin: string, did: DidKey): Promise<ProfileDoc | null>;
  publishProfile(origin: string, profile: ProfileDoc): Promise<{ ok: boolean; error?: string }>;
  now(): number;
}

/** How often a change starts again from what the servers hold after one of them had something newer. */
const ATTEMPTS = 3;

const same = (a: ProfileDoc, b: ProfileDoc): boolean => a.proof.sig === b.proof.sig;

/** The copy with the highest version. On a tie the earlier one wins. */
const newestOf = (copies: readonly ProfileDoc[]): ProfileDoc | null =>
  copies.reduce<ProfileDoc | null>((a, b) => (a !== null && a.version >= b.version ? a : b), null);

/** The servers that keep the player's saves, for every game in `copy`. */
const savesOf = (account: Account, copy: ProfileDoc | null): string[] =>
  copy === null ? [] : openProfileAppData(account, copy).flatMap((game) => game.servers);

/** The held value, a new one, or nothing for `null`. */
const changed = <T>(change: T | null | undefined, held: T | undefined): T | undefined =>
  change === undefined ? held : (change ?? undefined);

/** The report of a request that failed. A mistake in the call itself still throws. */
function failed(origin: string, err: unknown): ProfileServerReport {
  if (isFault(err)) return { origin, ok: false, error: "unreachable" };
  if (err instanceof ApiError) return { origin, ok: false, error: err.code ?? "unreachable" };
  throw err;
}

export function profileUpdate(deps: ProfileUpdateDeps) {
  /**
   * What each server holds: the copy that the account signed, or `null` for none. A server that didn't
   * answer gets its report instead. `origins` grows by each server that a copy names for app data,
   * since a device revoked in the profile could otherwise still open the saves there.
   */
  async function readCopies(
    { account }: Wallet,
    origins: Set<string>,
    reports: Map<string, ProfileServerReport>,
  ): Promise<Map<string, ProfileDoc | null>> {
    const copies = new Map<string, ProfileDoc | null>();
    const asked = new Set<string>();
    const ask = async (origin: string) => {
      asked.add(origin);
      try {
        const copy = await deps.readProfile(origin, account.did);
        // As of 1970, when nothing had expired: a device whose authorization ran out since doesn't
        // make the player's revocations any less theirs.
        const own = copy !== null && copy.id === account.did && verifyProfile(copy, 0);
        copies.set(origin, own ? copy : null);
      } catch (err) {
        reports.set(origin, failed(origin, err));
      }
    };
    for (
      let next = [...origins];
      next.length > 0;
      next = [...origins].filter((o) => !asked.has(o))
    ) {
      await Promise.all(next.map(ask));
      for (const copy of copies.values()) for (const o of savesOf(account, copy)) origins.add(o);
    }
    return copies;
  }

  async function publish(origin: string, profile: ProfileDoc): Promise<ProfileServerReport> {
    try {
      const { ok, error } = await deps.publishProfile(origin, profile);
      return ok ? { origin, ok } : { origin, ok, error: error ?? "unreachable" };
    } catch (err) {
      return failed(origin, err);
    }
  }

  /** The profile that `base` becomes with the change in `input`. */
  function rebuilt(
    input: ProfileUpdate,
    base: ProfileDoc | null,
    version: number,
    revoked: ReadonlySet<DidKey>,
  ): ProfileDoc {
    const { account } = input.wallet;
    const listed = (base?.devices ?? []).map((entry) => ({
      did: entry.key,
      auth: authorizationFromProfileEntry(account.did, entry),
    }));
    const devices = new Map([...listed, ...(input.addDevices ?? [])].map((d) => [d.did, d]));
    // A server refuses a profile that lists a device whose authorization has expired.
    const usable = ({ did, auth }: ProfileInput["devices"][number]) =>
      !revoked.has(did) && (auth.expires === undefined || Date.parse(auth.expires) > deps.now());
    const displayName = changed(input.displayName, base?.displayName);
    const avatar = changed(input.avatar, base?.avatar);
    const handles = input.handles ?? base?.handles;
    const services = input.services ?? base?.services;
    return buildProfile(account, {
      version,
      devices: [...devices.values()].filter(usable),
      revoked: [...revoked],
      ...(displayName === undefined ? {} : { displayName }),
      ...(avatar === undefined ? {} : { avatar }),
      ...(handles === undefined ? {} : { handles }),
      ...(services === undefined ? {} : { services }),
      ...(input.appData === undefined ? {} : { appData: input.appData }),
      supersedes: base,
    });
  }

  return async function updateProfile(input: ProfileUpdate): Promise<ProfileUpdateResult> {
    const { wallet, profile } = input;
    const { account } = wallet;
    const held =
      profile && profile.id === account.did && verifyProfile(profile, 0) ? [profile] : [];
    const origins = new Set(
      [
        ...input.origins,
        ...(input.appData?.servers ?? []),
        ...held.flatMap((copy) => savesOf(account, copy)),
      ].map(trimUrl),
    );
    const reports = new Map<string, ProfileServerReport>();
    const isStale = (origin: string) => reports.get(origin)?.error === "stale";
    /** What the last read found, with the copy the caller has and what this call built. */
    let known: ProfileDoc[] = held;
    const drafts: ProfileDoc[] = [];
    let published: ProfileDoc | null = null;
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      const last = drafts.at(-1)?.version ?? 0;
      const read = await readCopies(wallet, origins, reports);
      const copies = [...read.values()].filter((copy) => copy !== null);
      // Another device's copy comes first, since it wins a tie: this call makes its own change again,
      // and the other device doesn't.
      const own = [...held, ...drafts];
      known = [...copies.filter((c) => !own.some((d) => same(c, d))), ...own];
      // A server with something newer than the last draft has to show it first. What it holds can be a
      // revocation, or the record of a removal.
      const open = [...read.keys()].filter(
        (origin) => !isStale(origin) || (read.get(origin)?.version ?? 0) >= last,
      );
      if (attempt > 1 && !open.some((origin) => isStale(origin) || !reports.has(origin))) break;

      const version = 1 + Math.max(input.above ?? 0, ...known.map((copy) => copy.version));
      const revoked = new Set([
        ...known.flatMap((copy) => copy.revoked ?? []),
        ...(input.revokeDevices ?? []),
      ]);
      const draft = rebuilt(input, newestOf(known), version, revoked);
      drafts.push(draft);
      for (const report of await Promise.all(open.map((origin) => publish(origin, draft)))) {
        reports.set(report.origin, report);
        if (report.ok) published = draft;
      }
      if (!open.some(isStale)) break;
    }
    const servers = [...origins].map((origin) => reports.get(origin)!);
    const missed = servers.filter((s) => !s.ok).map((s) => s.origin);
    return {
      status: published === null ? "failed" : missed.length === 0 ? "published" : "partial",
      profile: newestOf([
        ...(published ? [published] : []),
        ...known.filter((c) => !drafts.includes(c)),
      ]),
      missed,
      servers,
    };
  };
}

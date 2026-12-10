import { z } from "zod";
import { deviceAuthorizationSchema, proofSchema } from "./identity";
import { opEnvelopeSchema } from "./op";
import { didKeySchema, gameSlugSchema, isoTimestampSchema, signatureSchema } from "./primitives";
import { absentOnRead, readAsOnRead, readVariant } from "./read";

// App data wire shapes (`doc/spec/app-data.md`): a game's private saves for each player, encrypted
// on the player's device and kept on the servers the player picked. A save is a signed header and an
// encrypted body. A server reads the header and stores the body as opaque bytes.
//
// `@beaconsgg/identity` seals, opens, signs and verifies these shapes, and the client SDK syncs them.

/**
 * The capability a server lists in its descriptor's `capabilities` when it keeps app data:
 * `appdata`. Pass it to `serversWithCapability` in `@beaconsgg/client-sdk`.
 */
export const APP_DATA_CAPABILITY = "appdata";

/**
 * The largest save body any server accepts: 4,194,304 bytes (4 MiB), compressed and encrypted.
 *
 * Each server has its own lower limit, 1 MiB by default, and sends it in `limits.saveBytes` of every
 * reply. Plan around that limit, not this one.
 */
export const MAX_APP_DATA_BYTES = 4_194_304;

/**
 * The most bytes a save can hold before compression: 16,777,216 (16 MiB). A reader stops there, so
 * a small body that unpacks into gigabytes can't exhaust a phone's memory.
 */
export const MAX_APP_DATA_PLAIN_BYTES = 16_777_216;

/**
 * The largest save header a server accepts: 16,384 bytes (16 KiB) of canonical JSON. A header with
 * the most readers and installs a save can name is under half of that.
 */
export const MAX_APP_DATA_HEADER_BYTES = 16_384;

/** The most installs a save's `seen` can list: 64. */
export const MAX_APP_DATA_SEEN = 64;

/** The most devices a save's `writers` can name: 16. */
export const MAX_APP_DATA_WRITERS = 16;

/** The most linked devices one game's reader list can name: 8. */
export const MAX_APP_DATA_READERS = 8;

/** The most app data servers a player can pick for one game: 4. */
export const MAX_APP_DATA_SERVERS = 4;

/**
 * The pattern a save's name matches: 1 to 32 characters that start with a lowercase letter or a
 * digit. After the first character a name may also hold `.`, `_` and `-`.
 */
export const APP_DATA_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
/** Validates an {@link AppDataName} against {@link APP_DATA_NAME_RE}. */
export const appDataNameSchema = z.string().regex(APP_DATA_NAME_RE, "expected a save name");
/**
 * The name your game gives one of its saves, such as `main`. A game that splits its data uses one
 * name for each part, such as `progress` and `replays`. The server sees the name.
 */
export type AppDataName = z.infer<typeof appDataNameSchema>;

/** Exactly 32 bytes as base64url without padding. */
const BYTES_32_RE = /^[A-Za-z0-9_-]{43}$/;
/** A 48-byte sealed key (32 bytes and a 16-byte tag) as base64url without padding. */
const SEALED_KEY_RE = /^[A-Za-z0-9_-]{64}$/;
/**
 * The longest sealed server list, in characters. The list of four of the longest origins pads to
 * 1,536 bytes, and the nonce, the tag and base64url bring that to 2,102 characters.
 */
const MAX_SEALED_SERVERS_LEN = 2400;
/** The `host` of a server's descriptor: a DNS name of up to 253 characters and a port. */
const hostSchema = z.string().min(1).max(261);

/** Validates a sha256 as base64url without padding: exactly 43 characters. */
export const appDataHashSchema = z.string().regex(BYTES_32_RE, "expected a sha256 in base64url");

/** Validates an X25519 public key as base64url without padding: exactly 43 characters. */
export const appDataKeySchema = z.string().regex(BYTES_32_RE, "expected a 32-byte key");

/** Validates an {@link AppDataInstall}: 6 to 32 characters of the base64url alphabet. */
export const appDataInstallSchema = z.string().regex(/^[A-Za-z0-9_-]{6,32}$/);
/**
 * The random id of one copy of an app. Each install numbers its own writes, so a save can say which
 * writes went into it (`seen`).
 */
export type AppDataInstall = z.infer<typeof appDataInstallSchema>;

/** Validates an {@link AppDataSealedKey}. */
export const appDataSealedKeySchema = z
  .object({
    /** `account`, or the `did:key` of the linked device that opens this entry. */
    for: z.union([z.literal("account"), didKeySchema]),
    /** The one-time X25519 public key this entry was sealed with. */
    from: appDataKeySchema,
    /** The 32-byte key, encrypted for the reader. */
    box: z.string().regex(SEALED_KEY_RE, "expected a sealed key"),
  })
  .strict();
/**
 * One reader's copy of a save's key, sealed so that only that reader can open it: the account, whose
 * key comes from the recovery phrase, or a linked device.
 */
export type AppDataSealedKey = z.infer<typeof appDataSealedKeySchema>;

/** The sealed keys of a save or a server list: one for the account, and one for each linked device. */
const sealedKeysSchema = z
  .array(appDataSealedKeySchema)
  .min(1)
  .max(MAX_APP_DATA_READERS + 1)
  .refine((keys) => new Set(keys.map((k) => k.for)).size === keys.length, {
    message: "a reader is listed twice",
  })
  .refine((keys) => keys.some((k) => k.for === "account"), {
    message: "the account itself must be a reader",
  });

/** Validates an {@link AppDataSeen}: 1 to 64 entries, with each install listed once. */
export const appDataSeenSchema = z
  .array(z.tuple([appDataInstallSchema, z.number().int().positive().safe()]))
  .min(1)
  .max(MAX_APP_DATA_SEEN)
  .refine((seen) => new Set(seen.map(([install]) => install)).size === seen.length, {
    message: "an install is listed twice",
  });
/**
 * The writes that went into a save: for each install, the number of its newest write the save
 * contains. The save's own write comes first and the rest follow from newest to oldest.
 *
 * Compare two saves with `appDataIncludes` in `@beaconsgg/identity`.
 */
export type AppDataSeen = z.infer<typeof appDataSeenSchema>;

/** The fields a save and a deletion share. */
const headerShape = {
  /** Always `appDataSave`, so the signed bytes never pass for an op or a profile. */
  type: z.literal("appDataSave"),
  /** The form of the header and the body. A reader that doesn't know the number leaves it alone. */
  format: z.literal(1),
  /** The player's account. */
  account: didKeySchema,
  /** The game the save belongs to. */
  game: gameSlugSchema,
  /** The save's name. */
  name: appDataNameSchema,
  /**
   * One more than the highest version the writer had seen. The number orders saves for a reader and
   * decides nothing: `seen` tells which save is the newer one.
   */
  version: z.number().int().positive().safe(),
  /** The copy of the app that wrote this. */
  install: appDataInstallSchema,
  /** The writes that went into this one, its own first. */
  seen: appDataSeenSchema,
  /** When the device wrote this, by its own clock. */
  savedAt: isoTimestampSchema,
  /** The device that signed this header. */
  device: didKeySchema,
  /** The account root's authorization of `device`. */
  auth: deviceAuthorizationSchema,
  /** The device's signature over the canonical JSON of the other fields. */
  sig: signatureSchema,
};

/** Validates an {@link AppDataSaveHeader}. */
export const appDataSaveHeaderSchema = z
  .object({
    ...headerShape,
    /** Absent on a save. */
    deleted: z.literal(false).optional(),
    /** The sha256 of the encrypted body. */
    hash: appDataHashSchema,
    /** The size of the encrypted body in bytes. */
    size: z.number().int().positive().max(MAX_APP_DATA_BYTES),
    /** The save's key, sealed for each reader. */
    keys: sealedKeysSchema,
    /** The version of the reader list the save was sealed for, or 0 when the game has no list. */
    readers: z.number().int().nonnegative().safe(),
    /**
     * The devices the data came through, newest first, when `device` only sealed a save again for a
     * new reader: the device that signed that save, and then the `writers` in it. Absent on every
     * other save. The player can revoke any of them later, so a chain never drops one.
     */
    writers: z.array(didKeySchema).min(1).max(MAX_APP_DATA_WRITERS).optional(),
  })
  .strict();
/**
 * The signed header of a save: who wrote the save, which writes it contains and the keys that open
 * its encrypted body.
 *
 * The header and the body travel apart. A version check reads headers only. `sealAppData` in
 * `@beaconsgg/identity` makes both, and `verifyAppDataHeader` checks a header before anything in it
 * is trusted.
 *
 * Spec: `doc/spec/app-data.md` §3.
 */
export type AppDataSaveHeader = z.infer<typeof appDataSaveHeaderSchema>;

/** Validates an {@link AppDataDeletion}. */
export const appDataDeletionSchema = z
  .object({
    ...headerShape,
    /** Always `true`: the save is deleted and there is no body. */
    deleted: z.literal(true),
  })
  .strict();
/**
 * The signed record that a save was deleted. The record has a version and `seen` as a save does, so
 * the deletion reaches a server that missed it at the next sync.
 */
export type AppDataDeletion = z.infer<typeof appDataDeletionSchema>;

/** Validates an {@link AppDataHeader}. */
export const appDataHeaderSchema = z
  .discriminatedUnion("deleted", [appDataSaveHeaderSchema, appDataDeletionSchema])
  .refine((header) => header.seen[0]?.[0] === header.install, {
    message: "`seen` starts with the header's own install",
    path: ["seen"],
  });
/** What a server holds under a save's name: a save's header, or the record that it was deleted. */
export type AppDataHeader = z.infer<typeof appDataHeaderSchema>;
/**
 * {@link AppDataHeader} as a reader checks it, with unknown fields dropped. The header is signed, so
 * verify it as received with `verifyAppDataHeader` in `@beaconsgg/identity` instead of parsing it.
 */
export const appDataHeaderReadSchema = readVariant(appDataHeaderSchema);

/** Validates an {@link AppDataSealedServers}. */
export const appDataSealedServersSchema = z
  .object({
    /** The list's key, sealed for the account and each linked device. */
    keys: sealedKeysSchema,
    /** The encrypted list. */
    data: z.string().min(1).max(MAX_SEALED_SERVERS_LEN),
  })
  .strict();
/** A game's app data servers, sealed so that only the account and its linked devices can read them. */
export type AppDataSealedServers = z.infer<typeof appDataSealedServersSchema>;

/** Validates an {@link AppDataReader}. */
export const appDataReaderSchema = z
  .object({
    /** The linked device. */
    device: didKeySchema,
    /** The device's X25519 public key, which saves are sealed for. */
    key: appDataKeySchema,
  })
  .strict();
/** One linked device on a game's reader list. */
export type AppDataReader = z.infer<typeof appDataReaderSchema>;

/** Validates an {@link AppDataReaders}: at most 8 devices, each listed once. */
export const appDataReadersSchema = z
  .object({
    /** Always `appDataReaders`. */
    type: z.literal("appDataReaders"),
    /** The form of the list. */
    format: z.literal(1),
    /** The account whose root signed the list. */
    account: didKeySchema,
    /** The one game the list is for. */
    game: gameSlugSchema,
    /** Higher than every earlier list for the game. The highest version wins. */
    version: z.number().int().positive().safe(),
    /** The account's X25519 public key. A linked device can't derive the key, so it reads it here. */
    accountKey: appDataKeySchema,
    /** The linked devices that can open the game's saves. */
    readers: z
      .array(appDataReaderSchema)
      .max(MAX_APP_DATA_READERS)
      .refine((readers) => new Set(readers.map((r) => r.device)).size === readers.length, {
        message: "a device is listed twice",
      }),
    /** The game's app data servers, sealed for the account and each reader. */
    servers: appDataSealedServersSchema,
    /** The account root's self-signature over the rest of the document. */
    proof: proofSchema,
  })
  .strict();
/**
 * The linked devices that can open one game's saves, signed by the account root.
 *
 * A linked device holds a device key and never the recovery phrase. Every device that writes a save
 * seals it for each device on the newest list, except a device the account's profile revokes. Only
 * the account root can sign a list, so a server can't add a reader.
 *
 * Spec: `doc/spec/app-data.md` §6.
 */
export type AppDataReaders = z.infer<typeof appDataReadersSchema>;
/**
 * {@link AppDataReaders} as a reader checks it, with unknown fields dropped. The list is signed, so
 * verify it as received with `verifyAppDataReaders` in `@beaconsgg/identity`.
 */
export const appDataReadersReadSchema = readVariant(appDataReadersSchema);

/** An app data server's origin, as a list or a link carries it. */
const serverOriginSchema = z
  .string()
  .max(269) // `https://` and a host of 261
  .regex(/^https?:\/\/[^/?#\s@]+$/, "expected a server origin");
/** Validates the app data servers of one game: at most 4 origins, such as `https://beacon.example`. */
export const appDataServersSchema = z.array(serverOriginSchema).max(MAX_APP_DATA_SERVERS);

/** Validates an {@link AppDataLink}. */
export const appDataLinkSchema = z
  .object({
    /** Always `appDataLink`. */
    type: z.literal("appDataLink"),
    /** The form of the request. */
    format: z.literal(1),
    /** The game that asks to be linked. */
    game: gameSlugSchema,
    /** The new device key of the game that asks. */
    device: didKeySchema,
    /** The new device's X25519 public key. */
    key: appDataKeySchema,
    /** The app data servers the game suggests, for a player who has none for this game yet. */
    servers: appDataServersSchema,
    /** The new device's signature over the canonical JSON of the other fields. */
    sig: signatureSchema,
  })
  .strict();
/**
 * A game's request to be linked to an account that lives in another app, shown as a QR code or sent
 * as a deep link. The request holds public keys only.
 *
 * Spec: `doc/spec/app-data.md` §6.2.
 */
export type AppDataLink = z.infer<typeof appDataLinkSchema>;
/** {@link AppDataLink} as the approving app reads it, with unknown fields dropped. */
export const appDataLinkReadSchema = readVariant(appDataLinkSchema);

/** Validates an {@link AppDataLinkGrant}. */
export const appDataLinkGrantSchema = z
  .object({
    /** Always `appDataLinkGrant`. */
    type: z.literal("appDataLinkGrant"),
    /** The form of the grant. */
    format: z.literal(1),
    /** The account root's authorization of the new device. */
    auth: deviceAuthorizationSchema,
    /** The game's reader list, which names the new device. */
    readers: appDataReadersSchema,
  })
  .strict();
/**
 * The answer to an {@link AppDataLink}: the new device's authorization and the reader list that
 * names the device. Neither opens a save without the new device's private key.
 */
export type AppDataLinkGrant = z.infer<typeof appDataLinkGrantSchema>;
/** {@link AppDataLinkGrant} as the linked game reads it, with unknown fields dropped. */
export const appDataLinkGrantReadSchema = readVariant(appDataLinkGrantSchema);

// ── The ops. Every op names the server it is for: an envelope doesn't, so without `host` one server
// could send an op it received on to another, where the signature is valid too. ──

/** Validates {@link AppDataCheckParams}: `names` lists 1 to 64 saves when it is present. */
export const appDataCheckParamsSchema = z
  .object({ host: hostSchema, names: z.array(appDataNameSchema).min(1).max(64).optional() })
  .strict();
/**
 * The params of an `appdata.check` op (`POST /appdata/check`): the server's own `host`, and the
 * saves to describe. Without `names` the reply describes every save of the game.
 *
 * The reply holds headers and no bodies, and reads only the server's database.
 */
export type AppDataCheckParams = z.infer<typeof appDataCheckParamsSchema>;

/** Validates {@link AppDataFetchParams}. */
export const appDataFetchParamsSchema = z
  .object({ host: hostSchema, name: appDataNameSchema })
  .strict();
/** The params of an `appdata.fetch` op (`POST /appdata/fetch`): the server and the save to download. */
export type AppDataFetchParams = z.infer<typeof appDataFetchParamsSchema>;

/** Validates an {@link AppDataUse}. */
export const appDataUseSchema = z.enum(["active", "archive"]);
/**
 * How a game plans to use a save.
 *
 * - `active`: the default. A save within the hot limit is kept hot.
 * - `archive`: the save goes to cold storage at any size.
 *
 * The hint never makes a save over the hot limit hot.
 */
export type AppDataUse = z.infer<typeof appDataUseSchema>;

/** Validates {@link AppDataPutParams}. `ifHash` is required, as a hash or `null`. */
export const appDataPutParamsSchema = z
  .object({
    host: hostSchema,
    /** The save's header, or the record that the save is deleted. */
    header: appDataHeaderSchema,
    /** The record hash of what the server holds now, or `null` for nothing. */
    ifHash: appDataHashSchema.nullable(),
    use: appDataUseSchema.optional(),
  })
  .strict();
/**
 * The params of an `appdata.put` op (`POST /appdata`): the save's header and the record the write
 * replaces.
 *
 * `ifHash` is `appDataRecordHash` of what the server holds under the name: a header, a deletion or
 * the record of an `appdata.delete`. Pass `null` when the server holds nothing. The server refuses a
 * write that names anything else as `stale` and sends what it holds, so a write never replaces a
 * save the writer hasn't seen.
 */
export type AppDataPutParams = z.infer<typeof appDataPutParamsSchema>;

/** Validates {@link AppDataReadersParams}. */
export const appDataReadersParamsSchema = z
  .object({ host: hostSchema, readers: appDataReadersSchema })
  .strict();
/**
 * The params of an `appdata.readers` op (`POST /appdata/readers`): a newer reader list for the op's
 * game. Any device of the account may bring a server up to date, since the list carries the account
 * root's own signature.
 */
export type AppDataReadersParams = z.infer<typeof appDataReadersParamsSchema>;

/** Validates {@link AppDataDeleteParams}. */
export const appDataDeleteParamsSchema = z
  .object({ host: hostSchema, all: z.literal(true) })
  .strict();
/**
 * The params of an `appdata.delete` op (`POST /appdata/delete`): delete every save of the account on
 * this server, in every game. To delete one save, put an {@link AppDataDeletion}.
 */
export type AppDataDeleteParams = z.infer<typeof appDataDeleteParamsSchema>;

/** Validates an {@link AppDataUpload}. */
export const appDataUploadSchema = z
  .object({
    env: opEnvelopeSchema,
    /** Absent when the header is a deletion. */
    data: z
      .string()
      .max(4 * Math.ceil(MAX_APP_DATA_BYTES / 3))
      .optional(),
  })
  .strict();
/**
 * The body of `POST /appdata`: the signed `appdata.put` envelope in `env` and the encrypted save as
 * standard base64 in `data`, as `POST /media` takes a file. The header's `hash` ties the two
 * together.
 */
export type AppDataUpload = z.infer<typeof appDataUploadSchema>;

// ── The replies ──

/** Validates an {@link AppDataTier}. */
export const appDataTierSchema = z.enum(["hot", "cold"]);
/**
 * Where a server keeps a save. A hot save can be written often. A cold save is large or idle and has
 * a lower write limit.
 */
export type AppDataTier = z.infer<typeof appDataTierSchema>;

/** Validates an {@link AppDataLimits}. */
export const appDataLimitsSchema = z
  .object({
    /** The largest body a hot save can have, in bytes. */
    hotBytes: z.number().int().nonnegative(),
    /** The largest body this server accepts, in bytes. */
    saveBytes: z.number().int().nonnegative(),
    /** The most bytes one account can keep on this server over every game. */
    accountBytes: z.number().int().nonnegative(),
    /** The most saves one account can keep for one game. */
    saves: z.number().int().nonnegative(),
  })
  .strict();
/** A server's app data limits. Read them from a reply, since an operator can change some of them. */
export type AppDataLimits = z.infer<typeof appDataLimitsSchema>;

/**
 * A signed document inside a reply, passed through as it was received. A read that dropped a field a
 * newer writer signed would break the signature, so `@beaconsgg/identity` checks the shape together
 * with the signature.
 */
const signedDocumentSchema = z.record(z.string(), z.unknown());

/** Validates an {@link AppDataHeld}. */
export const appDataHeldSchema = z
  .object({
    /** The {@link AppDataHeader}, unchecked. Pass it to `verifyAppDataHeader`. */
    header: signedDocumentSchema,
    /** An unknown tier reads as `cold`, which has the lower write limit. */
    tier: readAsOnRead(appDataTierSchema, "cold"),
    /** The tier the save was in before this request moved it. Absent when the save didn't move. */
    movedFrom: absentOnRead(appDataTierSchema.optional()),
    /** When the server deletes the save if nothing touches it. Absent on a server that keeps saves. */
    expiresAt: isoTimestampSchema.optional(),
    /** When the save can be written again. Present only while its write limit is used up. */
    nextWriteAt: isoTimestampSchema.optional(),
  })
  .strict();
/**
 * What a server says about one save it holds. `header` is the signed {@link AppDataHeader} as the
 * server sent it: verify it with `verifyAppDataHeader` in `@beaconsgg/identity` before you use it.
 */
export type AppDataHeld = z.infer<typeof appDataHeldSchema>;

/** Validates an {@link AppDataCheckResult}. */
export const appDataCheckResultSchema = z
  .object({
    ok: z.literal(true),
    /** The saves and deletion records the server holds. */
    saves: z.array(appDataHeldSchema),
    /** The game's {@link AppDataReaders}, unchecked. Absent when the server holds no list. */
    readers: signedDocumentSchema.optional(),
    /**
     * The signed `appdata.delete` envelope of the account's last deletion of everything here,
     * unchecked. Absent when there was none.
     */
    deletedAll: signedDocumentSchema.optional(),
    limits: appDataLimitsSchema,
  })
  .strict();
/** The reply to `appdata.check`. An empty `saves` means the server holds none of the saves asked for. */
export type AppDataCheckResult = z.infer<typeof appDataCheckResultSchema>;
/** {@link AppDataCheckResult} as a client reads it, with unknown fields dropped. */
export const appDataCheckResultReadSchema = readVariant(appDataCheckResultSchema);

/** Validates an {@link AppDataFetchResult}. */
export const appDataFetchResultSchema = z
  .object({
    ok: z.literal(true),
    /** Absent when the server holds nothing under the name. */
    save: appDataHeldSchema.optional(),
    /** The encrypted body as standard base64. Absent when `save` is absent or a deletion. */
    data: z.string().optional(),
    limits: appDataLimitsSchema,
  })
  .strict();
/** The reply to `appdata.fetch`: one save and its encrypted body. */
export type AppDataFetchResult = z.infer<typeof appDataFetchResultSchema>;
/** {@link AppDataFetchResult} as a client reads it, with unknown fields dropped. */
export const appDataFetchResultReadSchema = readVariant(appDataFetchResultSchema);

/** Validates an {@link AppDataPutResult}. */
export const appDataPutResultSchema = z
  .object({ ok: z.literal(true), save: appDataHeldSchema, limits: appDataLimitsSchema })
  .strict();
/** The reply to `appdata.put`: the save as the server now holds it. */
export type AppDataPutResult = z.infer<typeof appDataPutResultSchema>;
/** {@link AppDataPutResult} as a client reads it, with unknown fields dropped. */
export const appDataPutResultReadSchema = readVariant(appDataPutResultSchema);

/** Validates an {@link AppDataReadersResult}. */
export const appDataReadersResultSchema = z
  .object({ ok: z.literal(true), version: z.number().int().positive() })
  .strict();
/** The reply to `appdata.readers`: the version of the reader list the server now holds. */
export type AppDataReadersResult = z.infer<typeof appDataReadersResultSchema>;
/** {@link AppDataReadersResult} as a client reads it, with unknown fields dropped. */
export const appDataReadersResultReadSchema = readVariant(appDataReadersResultSchema);

/** Validates an {@link AppDataDeleteResult}. */
export const appDataDeleteResultSchema = z
  .object({ ok: z.literal(true), deleted: z.number().int().nonnegative() })
  .strict();
/** The reply to `appdata.delete`: how many saves the server deleted. */
export type AppDataDeleteResult = z.infer<typeof appDataDeleteResultSchema>;
/** {@link AppDataDeleteResult} as a client reads it, with unknown fields dropped. */
export const appDataDeleteResultReadSchema = readVariant(appDataDeleteResultSchema);

/** Validates an {@link AppDataRefusal}. */
export const appDataRefusalSchema = z
  .object({
    ok: z.literal(false),
    error: z.string(),
    message: z.string().optional(),
    /** Field paths this server doesn't know, on an `invalid` for that reason. */
    fields: z.array(z.string()).optional(),
    /** With `stale` on a put: what the server holds under the name, when it holds something. */
    save: appDataHeldSchema.optional(),
    /** With `stale`: the record of a deletion of everything, when that is what the server holds. */
    deletedAll: signedDocumentSchema.optional(),
    /** With `stale` on a reader list: the newer list the server holds. */
    readers: signedDocumentSchema.optional(),
    /** With `tooLarge`: the largest body this server accepts, in bytes. */
    limit: z.number().int().nonnegative().optional(),
    /** With `rateLimited`: the seconds to wait. The `Retry-After` header has the same number. */
    retryAfter: z.number().int().nonnegative().optional(),
    /** With `rateLimited` on a cold save: how many bytes the save is over the hot limit. */
    overHotBytes: z.number().int().nonnegative().optional(),
    /** With `unknownProfile`: `true` when the player removed the profile, so don't publish again. */
    removed: z.literal(true).optional(),
  })
  .strict();
/**
 * A refusal of an app data op: the code in `error`, with the details the code comes with.
 *
 * Spec: `doc/spec/app-data.md` §4.3.
 */
export type AppDataRefusal = z.infer<typeof appDataRefusalSchema>;
/** {@link AppDataRefusal} as a client reads it, with unknown fields dropped. */
export const appDataRefusalReadSchema = readVariant(appDataRefusalSchema);

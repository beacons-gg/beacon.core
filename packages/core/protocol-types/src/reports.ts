import { z } from "zod";
import { opaqueItemSchema } from "./item";
import { canonicalJsonFits } from "./jcs";
import { mediaHashSchema } from "./media";
import {
  cursorSchema,
  didKeySchema,
  globalIdSchema,
  isoTimestampSchema,
  pageParamsShape,
  ulidSchema,
} from "./primitives";
import { readAsOnRead, readVariant, rowsDroppedOnRead } from "./read";
import { scoutReportSchema } from "./scout";

// Player reports: a signed player tells a server's operator about a player, room, item, media file
// or scout. Both player ops are signed `OpEnvelope`s that any account the server hasn't blocked may
// send, at every access level. The admin ops that read and resolve reports are in `admin.ts`.

/**
 * The marker a server lists in its descriptor's `capabilities` when it takes player reports at
 * `POST /reports` and `POST /reports/mine`: `reports`. Offer a report button only on a server that
 * lists it.
 */
export const REPORTS_MARKER = "reports";

/** The longest a player's note on a report may be: 500 characters. */
export const MAX_REPORT_NOTE = 500;

/**
 * The most a report's snapshot may hold: 65,536 bytes of canonical JSON, counted as
 * {@link reportSnapshotFits} counts them.
 */
export const MAX_REPORT_SNAPSHOT_BYTES = 65_536;

/** Validates a {@link ReportTarget}, refusing unknown fields and an unknown `type`. */
export const reportTargetSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("player"), did: didKeySchema }).strict(),
  z.object({ type: z.literal("room"), room: globalIdSchema }).strict(),
  z
    .object({
      type: z.literal("item"),
      room: globalIdSchema,
      unique: opaqueItemSchema.shape.unique,
    })
    .strict(),
  z.object({ type: z.literal("media"), hash: mediaHashSchema }).strict(),
  z.object({ type: z.literal("scout"), unique: scoutReportSchema.shape.unique }).strict(),
]);
/**
 * What a report is about, told apart by `type`.
 *
 * - `player`: the account `did`. The player needs no profile on the server.
 * - `room`: the room's `unique@host` id in `room`.
 * - `item`: the item `unique` in the room `room`.
 * - `media`: the media file `hash`, bare and without `@host`.
 * - `scout`: the scout's `unique`.
 *
 * Send a report to the server that holds the target. The server refuses a room whose host isn't
 * its own with `invalid`. The server keys "one open report per reporter and target" and
 * `admin.reports.resolve` on the room's `unique` part, which never changes. The server returns a
 * room as `unique@<its host>`, so a target stays the same target if the host changes.
 *
 * A list of reports a player reads leaves out a report whose target `type` this build doesn't
 * know.
 */
export type ReportTarget = z.infer<typeof reportTargetSchema>;

/** The reasons a player can give for a report, a closed set a later version may extend. */
export const REPORT_REASONS = [
  "harassment",
  "hate",
  "sexual",
  "violence",
  "spam",
  "cheating",
  "illegal",
  "other",
] as const;
/** Validates a {@link ReportReason}. */
export const reportReasonSchema = z.enum(REPORT_REASONS);
/**
 * Why a player reports a target: `harassment`, `hate`, `sexual`, `violence`, `spam`, `cheating`,
 * `illegal` or `other`. Put the details in the report's note.
 *
 * A player's read of their own reports reads an unknown reason as `other`. An admin's read fails on
 * one.
 */
export type ReportReason = z.infer<typeof reportReasonSchema>;

/** Where a report can stand, a closed set a later version may extend. */
export const REPORT_STATES = ["open", "actioned", "dismissed"] as const;
/** Validates a {@link ReportState}. */
export const reportStateSchema = z.enum(REPORT_STATES);
/**
 * Where a report stands.
 *
 * - `open`: no operator has resolved the report yet.
 * - `actioned`: an operator resolved the report and acted on the target.
 * - `dismissed`: an operator resolved the report and left the target as it was.
 *
 * A player's read of their own reports reads an unknown state as `open`, so the player never sees
 * a decision the operator didn't make. An admin's read fails on one.
 */
export type ReportState = z.infer<typeof reportStateSchema>;

/** The actions an operator records when resolving reports, a closed set a later version may extend. */
export const REPORT_ACTIONS = ["none", "roomRemoved", "mediaRemoved", "playerBlocked"] as const;
/** Validates a {@link ReportAction}. */
export const reportActionSchema = z.enum(REPORT_ACTIONS);
/**
 * What an operator did about a target when resolving its reports: `none`, `roomRemoved`,
 * `mediaRemoved` or `playerBlocked`. The console runs the admin op that does the action and then
 * records it. Only an admin reads the action, and an admin's read fails on an unknown one.
 */
export type ReportAction = z.infer<typeof reportActionSchema>;

/**
 * The one action that resolves a target type as `actioned`, which `admin.reports.resolve` checks:
 *
 * - a player or a scout: `playerBlocked`, which blocks the player or the scout's owner;
 * - a room or an item in it: `roomRemoved`;
 * - a media file: `mediaRemoved`.
 *
 * A console offers this action when an admin acts on a target.
 */
export const REPORT_ACTION_FOR: Readonly<Record<ReportTarget["type"], ReportAction>> = {
  player: "playerBlocked",
  room: "roomRemoved",
  item: "roomRemoved",
  media: "mediaRemoved",
  scout: "playerBlocked",
};

/** Validates a player's note on a report: 1 to {@link MAX_REPORT_NOTE} characters. */
export const reportNoteSchema = z.string().min(1).max(MAX_REPORT_NOTE);

/** Validates {@link ReportsFileParams}, refusing unknown fields. */
export const reportsFileParamsSchema = z
  .object({
    target: reportTargetSchema,
    reason: reportReasonSchema,
    note: reportNoteSchema.optional(),
  })
  .strict();
/**
 * The params of a `reports.file` op (`POST /reports`): the target, the reason and an optional note
 * of up to {@link MAX_REPORT_NOTE} characters.
 *
 * The server records the reporter's account, the game the envelope names and a snapshot of the
 * target as the target is now. The server refuses a target it doesn't hold with `invalid`. A
 * player is the exception and needs no profile on the server. Reports have a rate limit of their
 * own.
 *
 * A reporter has at most one open report per target. Filing again while that report is open keeps
 * the report's `id` and its first snapshot, and replaces its reason and note. The new filing also
 * moves `filedAt`, so the queue shows the report as recent. The target need not still exist then.
 * Filing on a target whose earlier report is resolved creates a new report.
 *
 * The reply is a {@link ReportsFileResult}.
 */
export type ReportsFileParams = z.infer<typeof reportsFileParamsSchema>;

/** Validates a {@link ReportsFileResult}, refusing unknown fields. */
export const reportsFileResultSchema = z.object({ ok: z.literal(true), id: ulidSchema }).strict();
/**
 * The reply to `reports.file`: `id` is the report's ULID. After a filing that replaced an open
 * report the id is that report's.
 */
export type ReportsFileResult = z.infer<typeof reportsFileResultSchema>;
/** {@link ReportsFileResult} as a client reads it, with unknown fields dropped. */
export const reportsFileResultReadSchema = readVariant(reportsFileResultSchema);

/** Validates {@link ReportsMineParams}: `limit` is 1 to 100. */
export const reportsMineParamsSchema = z.object(pageParamsShape).strict();
/**
 * The params of a `reports.mine` op (`POST /reports/mine`): which page of the signing player's
 * reports to list.
 *
 * - `cursor`: the `nextCursor` of the previous page. Leave it out for the first page.
 * - `limit`: rows per page, 1 to 100. The server picks a default when it is absent.
 */
export type ReportsMineParams = z.infer<typeof reportsMineParamsSchema>;

/** Validates a {@link MyReport}, refusing unknown fields. */
export const myReportSchema = z
  .object({
    id: ulidSchema,
    target: reportTargetSchema,
    reason: readAsOnRead(reportReasonSchema, "other"),
    note: reportNoteSchema.optional(),
    state: readAsOnRead(reportStateSchema, "open"),
    filedAt: isoTimestampSchema,
    resolvedAt: isoTimestampSchema.optional(),
  })
  .strict();
/**
 * One report as the player who filed it reads it.
 *
 * - `id`: the report's ULID.
 * - `target`, `reason` and `note`: as the player filed them, with the latest reason and note when
 *   the player filed again.
 * - `state`: where the report stands ({@link ReportState}).
 * - `filedAt` and `resolvedAt`: ISO 8601 UTC times. `filedAt` is the latest filing, and
 *   `resolvedAt` is absent while the report is open.
 *
 * The operator's note and the action taken are never shown to the player.
 */
export type MyReport = z.infer<typeof myReportSchema>;

/** Validates a {@link ReportsMineResult}, refusing unknown fields. */
export const reportsMineResultSchema = z
  .object({
    ok: z.literal(true),
    // A report about a target this build can't read is dropped on read, so the rest still arrive.
    reports: rowsDroppedOnRead(z.array(myReportSchema)),
    nextCursor: cursorSchema.optional(),
  })
  .strict();
/**
 * The reply to `reports.mine`: one page of the signing player's reports on this server, the latest
 * filed first, and `nextCursor` when another page follows.
 *
 * A resolved report leaves the list after the server's retention period, 180 days by default. An
 * open report stays.
 */
export type ReportsMineResult = z.infer<typeof reportsMineResultSchema>;
/**
 * {@link ReportsMineResult} as a client reads it: unknown fields dropped, a report about an unknown
 * target type left out, an unknown reason read as `other` and an unknown state read as `open`.
 */
export const reportsMineResultReadSchema = readVariant(reportsMineResultSchema);

/**
 * Return `true` when a report's snapshot fits in {@link MAX_REPORT_SNAPSHOT_BYTES} bytes of UTF-8
 * canonical JSON ({@link canonicalJsonFits}). A value that has no canonical JSON form doesn't fit.
 *
 * A server checks the snapshot it builds with this function, and leaves out the largest parts of
 * one that doesn't fit, such as a room's policy. That is the one place the limit applies, and a
 * reader takes what a server sends.
 */
export function reportSnapshotFits(snapshot: unknown): boolean {
  return canonicalJsonFits(snapshot, MAX_REPORT_SNAPSHOT_BYTES);
}

/** Validates a {@link ReportSnapshot}: any JSON object. */
export const reportSnapshotSchema = z.record(z.string(), z.unknown());
/**
 * The target as the server held it when the report was last filed, so the evidence stays after
 * the target changes or is removed. The object holds what the server had:
 *
 * - a room: its `type`, its place and its `policy`;
 * - an item: the item as the room stored it;
 * - a player: the display name from the player's profile;
 * - a media file: its media `type` and `size`;
 * - a scout: its last scout report.
 *
 * The keys are for display and may grow, so show the object as data. The object is empty when the
 * server held nothing, such as for a player with no profile there. A server keeps the object
 * within {@link MAX_REPORT_SNAPSHOT_BYTES} of canonical JSON ({@link reportSnapshotFits}).
 */
export type ReportSnapshot = z.infer<typeof reportSnapshotSchema>;

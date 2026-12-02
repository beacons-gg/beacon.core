/**
 * Player reports: the target, reason and note a player files, the reports a player reads back, and
 * the admin ops that read and resolve them.
 */
import { describe, expect, it } from "vitest";
import {
  MAX_REPORT_NOTE,
  MAX_REPORT_SNAPSHOT_BYTES,
  REPORT_ACTION_FOR,
  REPORT_ACTIONS,
  REPORT_REASONS,
  adminReportSchema,
  adminReportsFetchParamsSchema,
  adminReportsFetchResultReadSchema,
  adminReportsResolveParamsSchema,
  reportSnapshotFits,
  reportTargetSchema,
  reportsFileParamsSchema,
  reportsFileResultReadSchema,
  reportsMineResultReadSchema,
  reportsMineResultSchema,
  type AdminReport,
  type MyReport,
  type ReportTarget,
} from "../index";

const DID = "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK";
const ADMIN = "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doL";
const ULID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const ROOM = `${ULID}@beacon.example`;
const AT = "2026-12-01T10:00:00Z";

const player = { type: "player", did: DID } as const;
const room = { type: "room", room: ROOM } as const;
const item = { type: "item", room: ROOM, unique: "sword-1" } as const;
const media = { type: "media", hash: "Zx1hcd8qTq0bS5mIo2tL-9vRk_u3Wc7yPfAeNbGsJdk" } as const;
const scout = { type: "scout", unique: "scout-1" } as const;
const targets: ReportTarget[] = [player, room, item, media, scout];
const mine: MyReport = { id: ULID, target: room, reason: "spam", state: "open", filedAt: AT };

describe("a report's target", () => {
  it.each(targets)("takes a $type target", (target) => {
    expect(reportTargetSchema.parse(target)).toEqual(target);
  });

  it("names a room by its unique@host id", () => {
    expect(reportTargetSchema.safeParse({ ...room, room: ULID }).success).toBe(false);
    expect(reportTargetSchema.safeParse({ ...item, room: ULID }).success).toBe(false);
  });

  it("refuses an unknown type, a missing field, a bad id and an unknown field", () => {
    expect(reportTargetSchema.safeParse({ type: "guild", id: "g1" }).success).toBe(false);
    expect(reportTargetSchema.safeParse({ type: "item", room: ROOM }).success).toBe(false);
    expect(reportTargetSchema.safeParse({ type: "player", did: "sam" }).success).toBe(false);
    expect(reportTargetSchema.safeParse({ type: "scout", unique: "" }).success).toBe(false);
    expect(reportTargetSchema.safeParse({ type: "scout", id: "scout-1" }).success).toBe(false);
    expect(reportTargetSchema.safeParse({ ...media, x: 1 }).success).toBe(false);
  });
});

describe("filing a report", () => {
  it.each(REPORT_REASONS)("takes the reason %s", (reason) => {
    const params = { target: player, reason };
    expect(reportsFileParamsSchema.parse(params)).toEqual(params);
  });

  it("bounds the note, and refuses an unknown reason or field", () => {
    const params = { target: room, reason: "hate" };
    const note = (n: number) => ({ ...params, note: "x".repeat(n) });
    expect(reportsFileParamsSchema.safeParse(note(MAX_REPORT_NOTE)).success).toBe(true);
    expect(reportsFileParamsSchema.safeParse(note(MAX_REPORT_NOTE + 1)).success).toBe(false);
    expect(reportsFileParamsSchema.safeParse(note(0)).success).toBe(false);
    expect(reportsFileParamsSchema.safeParse({ ...params, reason: "rude" }).success).toBe(false);
    expect(reportsFileParamsSchema.safeParse({ ...params, extra: 1 }).success).toBe(false);
  });

  it("reads the reply with unknown fields dropped", () => {
    expect(reportsFileResultReadSchema.parse({ ok: true, id: ULID, later: 1 })).toEqual({
      ok: true,
      id: ULID,
    });
  });
});

describe("a player's own reports", () => {
  it("parse as sent, with a resolved time, a next cursor and no operator note", () => {
    const resolved = { ...mine, state: "dismissed", resolvedAt: AT };
    const reply = { ok: true, reports: [resolved, mine], nextCursor: "next" };
    expect(reportsMineResultSchema.parse(reply)).toEqual(reply);
    expect(
      reportsMineResultSchema.safeParse({ ok: true, reports: [{ ...mine, by: ADMIN }] }).success,
    ).toBe(false);
  });

  it("read an unknown reason as other and an unknown state as open", () => {
    const read = reportsMineResultReadSchema.parse({
      ok: true,
      reports: [{ ...mine, reason: "scam", state: "escalated" }],
    });
    expect(read.reports).toEqual([{ ...mine, reason: "other", state: "open" }]);
  });

  it("drop a report about a target type this build can't read, and keep the rest", () => {
    const guild = { ...mine, id: "01ARZ3NDEKTSV4RRFFQ69G5FAW", target: { type: "guild", id: "g" } };
    const read = reportsMineResultReadSchema.parse({ ok: true, reports: [guild, mine] });
    expect(read.reports).toEqual([mine]);
    // The strict shape a server sends refuses it.
    expect(reportsMineResultSchema.safeParse({ ok: true, reports: [guild] }).success).toBe(false);
  });
});

describe("the admin report reads", () => {
  const report: AdminReport = {
    ...mine,
    reporter: DID,
    game: "kites",
    snapshot: { type: "jar", policy: {} },
    state: "actioned",
    resolution: { action: "roomRemoved", by: ADMIN, at: AT, note: "spam" },
  };
  const read = (row: unknown) =>
    adminReportsFetchResultReadSchema.safeParse({ ok: true, reports: [row] });

  it("filter by state and target", () => {
    expect(adminReportsFetchParamsSchema.safeParse({ state: "open", target: item }).success).toBe(
      true,
    );
    expect(adminReportsFetchParamsSchema.safeParse({ state: "dismissed" }).success).toBe(false);
    expect(adminReportsFetchParamsSchema.safeParse({ target: { type: "guild" } }).success).toBe(
      false,
    );
  });

  it("read a report with its reporter, game, snapshot and resolution", () => {
    const reply = { ok: true, reports: [report], nextCursor: "next" };
    expect(adminReportsFetchResultReadSchema.parse(reply)).toEqual(reply);
    const open = { ...mine, reporter: DID, snapshot: {} };
    expect(read(open).success).toBe(true);
  });

  it("fail on an unknown target type, reason, state or action instead of falling back", () => {
    expect(read({ ...report, target: { type: "guild", id: "g" } }).success).toBe(false);
    expect(read({ ...report, reason: "scam" }).success).toBe(false);
    expect(read({ ...report, state: "escalated" }).success).toBe(false);
    expect(read({ ...report, resolution: { ...report.resolution, action: "nuked" } }).success).toBe(
      false,
    );
  });

  it("hold a resolution exactly when the state is not open", () => {
    expect(adminReportSchema.safeParse({ ...report, state: "dismissed" }).success).toBe(true);
    expect(adminReportSchema.safeParse({ ...report, state: "open" }).success).toBe(false);
    const { resolution: _r, ...unresolved } = report;
    expect(adminReportSchema.safeParse(unresolved).success).toBe(false);
    expect(adminReportSchema.safeParse({ ...unresolved, state: "open" }).success).toBe(true);
  });
});

describe("resolving a target's reports", () => {
  const ok = (params: object) => adminReportsResolveParamsSchema.safeParse(params).success;

  it("dismisses with no action or none, and with a note", () => {
    expect(ok({ target: room, outcome: "dismissed" })).toBe(true);
    expect(ok({ target: room, outcome: "dismissed", action: "none", note: "fine" })).toBe(true);
    expect(ok({ target: room, outcome: "dismissed", action: "roomRemoved" })).toBe(false);
  });

  it.each(targets)("actions a $type with its one action and nothing else", (target) => {
    const fits = REPORT_ACTION_FOR[target.type];
    expect(ok({ target, outcome: "actioned", action: fits })).toBe(true);
    expect(ok({ target, outcome: "actioned" })).toBe(false);
    for (const other of REPORT_ACTIONS.filter((a) => a !== fits)) {
      expect(ok({ target, outcome: "actioned", action: other })).toBe(false);
    }
  });

  it("blocks the player or a scout's owner, and removes the room of a room or an item", () => {
    expect(REPORT_ACTION_FOR).toEqual({
      player: "playerBlocked",
      room: "roomRemoved",
      item: "roomRemoved",
      media: "mediaRemoved",
      scout: "playerBlocked",
    });
  });

  it("takes the newest filing the admin saw, as an ISO time", () => {
    const at = "2026-12-02T10:00:00Z";
    expect(ok({ target: room, outcome: "dismissed", filedBefore: at })).toBe(true);
    expect(ok({ target: room, outcome: "dismissed", filedBefore: "yesterday" })).toBe(false);
  });

  it("never resolves as open", () => {
    expect(ok({ target: room, outcome: "open" })).toBe(false);
  });
});

describe("the snapshot", () => {
  it("measures canonical JSON as UTF-8", () => {
    expect(reportSnapshotFits({})).toBe(true);
    const fill = (n: number) => ({ s: "é".repeat(n) }); // 2 bytes each, plus 8 for {"s":""}
    expect(reportSnapshotFits(fill((MAX_REPORT_SNAPSHOT_BYTES - 8) / 2))).toBe(true);
    expect(reportSnapshotFits(fill((MAX_REPORT_SNAPSHOT_BYTES - 8) / 2 + 1))).toBe(false);
    expect(reportSnapshotFits({ n: 1n })).toBe(false);
    expect(reportSnapshotFits({ n: Infinity })).toBe(false);
  });
});

/**
 * The room clock reads a room the way the server gates ops: the phase from the transitions in state
 * and the clock, and the reactions that still count under `ops.react.ttl`.
 */
import { describe, expect, it } from "vitest";
import { activeReactions, nextPhase, roomPhase, type Policy, type Room } from "../index";

const lifecycle = {
  phases: ["open", "settled", "done"],
  transitions: { settled: "settleAt", done: "doneAt" },
};
const policy: Policy = { ops: { contribute: { role: "public", phase: "open" } }, lifecycle };
const room = (
  state: Record<string, unknown>,
  p: Policy = policy,
): Pick<Room, "policy" | "state"> => ({
  policy: p,
  state,
});

const by = "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK";
const reaction = (unique: string, at: number) => ({ unique, by, at, target: "t", kind: "here" });
const ttl: Policy = { ops: { react: { role: "public", ttl: "1m" } } };

describe("roomPhase", () => {
  it("starts in the first phase and moves to each phase whose time has passed", () => {
    const r = room({ phase: "open", settleAt: 100, doneAt: 200 });
    expect(roomPhase(r, 99)).toBe("open");
    expect(roomPhase(r, 100)).toBe("settled");
    expect(roomPhase(r, 250)).toBe("done");
  });

  it("ignores the stored phase when the room has a lifecycle", () => {
    expect(roomPhase(room({ phase: "open", settleAt: 100 }), 150)).toBe("settled");
  });

  it("stops at the first phase whose time is missing", () => {
    // doneAt has passed, but settled has no time yet, so the room can't reach done.
    expect(roomPhase(room({ doneAt: 50 }), 150)).toBe("open");
    expect(roomPhase(room({ settleAt: "soon" }), 150)).toBe("open");
  });

  it("returns the stored phase for a room without a lifecycle", () => {
    const plain: Policy = { ops: { add: { role: "public" } } };
    expect(roomPhase(room({ phase: "live" }, plain), 0)).toBe("live");
    expect(roomPhase(room({ phase: 3 }, plain), 0)).toBeUndefined();
  });
});

describe("nextPhase", () => {
  it("names the next phase and its start time", () => {
    const r = room({ settleAt: 100, doneAt: 200 });
    expect(nextPhase(r, 50)).toEqual({ phase: "settled", at: 100 });
    expect(nextPhase(r, 150)).toEqual({ phase: "done", at: 200 });
  });

  it("gives no time while the state doesn't hold one", () => {
    expect(nextPhase(room({}), 50)).toEqual({ phase: "settled", at: undefined });
  });

  it("returns undefined in the last phase and without a lifecycle", () => {
    expect(nextPhase(room({ settleAt: 100, doneAt: 200 }), 300)).toBeUndefined();
    expect(nextPhase(room({}, { ops: {} }), 0)).toBeUndefined();
  });

  it("keeps its place when a phase name repeats", () => {
    const loop: Policy = {
      ops: {},
      lifecycle: {
        phases: ["open", "paused", "open", "done"],
        transitions: { paused: "pauseAt", open: "reopenAt", done: "doneAt" },
      },
    };
    // Both "open" entries share one transition key, so the walk reaches the second "open" at 200.
    const r = room({ pauseAt: 100, reopenAt: 200, doneAt: 300 }, loop);
    expect(roomPhase(r, 250)).toBe("open");
    expect(nextPhase(r, 250)).toEqual({ phase: "done", at: 300 });
  });
});

describe("activeReactions", () => {
  const a = reaction("01J0000000000000000000000A", 100);
  const b = reaction("01J0000000000000000000000B", 160);

  it("leaves out reactions at least ttl old", () => {
    const r = room({ reactions: [a, b] }, ttl);
    expect(activeReactions(r, 159)).toEqual([a, b]);
    expect(activeReactions(r, 160)).toEqual([b]);
    expect(activeReactions(r, 220)).toEqual([]);
  });

  it("keeps every reaction in a room without ttl", () => {
    const plain: Policy = { ops: { react: { role: "public" } } };
    expect(activeReactions(room({ reactions: [a, b] }, plain), 10_000)).toEqual([a, b]);
  });

  it("returns the stored entries themselves", () => {
    expect(activeReactions(room({ reactions: [a] }, ttl), 100)[0]).toBe(a);
  });

  it("leaves out entries without a numeric at", () => {
    const r = room({ reactions: [a, { unique: "x" }, { at: "100" }, null, "b"] }, ttl);
    expect(activeReactions(r, 100)).toEqual([a]);
  });

  it("returns [] when the state holds no ledger", () => {
    expect(activeReactions(room({}, ttl), 0)).toEqual([]);
    expect(activeReactions(room({ reactions: {} }, ttl), 0)).toEqual([]);
  });
});

describe("every function", () => {
  it("reads the device clock by default", () => {
    const now = Math.floor(Date.now() / 1000);
    const r = room({ settleAt: now - 10, doneAt: now + 3_600 });
    expect(roomPhase(r)).toBe("settled");
    expect(nextPhase(r)).toEqual({ phase: "done", at: now + 3_600 });
    const fresh = reaction("01J0000000000000000000000C", now);
    const old = reaction("01J0000000000000000000000D", now - 120);
    expect(activeReactions(room({ reactions: [old, fresh] }, ttl))).toEqual([fresh]);
  });

  it("names no phase for a lifecycle with no phases", () => {
    const empty: Policy = { ...policy, lifecycle: { phases: [], transitions: {} } };
    expect(roomPhase(room({}, empty), 0)).toBeUndefined();
    expect(nextPhase(room({}, empty), 0)).toBeUndefined();
  });

  it("reads a malformed room without throwing", () => {
    const broken = { ops: undefined, lifecycle: { phases: ["a", "b"] } } as unknown as Policy;
    expect(roomPhase(room({}, broken), 0)).toBe("a");
    expect(nextPhase(room({}, broken), 0)).toEqual({ phase: "b", at: undefined });
    expect(activeReactions(room({ reactions: [] }, broken), 0)).toEqual([]);
  });
});

import type { Reaction } from "./reaction";
import { parseDuration, type Room } from "./room";

/**
 * What a room looks like by the clock. A room's state is written only by ops and by the server's
 * phase timer, so two parts of it lag behind time: the stored `phase` and expired reactions. These
 * functions read a room the way the server gates ops, at a time you pass.
 */

/** The current epoch second, the clock every function in this file defaults to. */
const nowSeconds = (): number => Math.floor(Date.now() / 1000);

/**
 * The phase a room is in at `nowSec`, by the rule the server gates ops with.
 *
 * The room starts in the lifecycle's first phase and moves to each later phase whose start time has
 * passed. A phase's start time is the number in `state` under the key `transitions` names for that
 * phase. The walk stops at the first phase whose start time is missing or still ahead. A room
 * without a lifecycle returns its stored `state.phase`.
 *
 * The stored `state.phase` lags behind this: only the server's phase timer moves it, and a
 * read-only server doesn't move it at all.
 *
 * @param room - The room, or any value with its `policy` and `state`.
 * @param nowSec - The time in seconds since the Unix epoch. Defaults to the device clock.
 * @returns The phase name, or `undefined` for a lifecycle with no phases or a room without a
 * lifecycle or a stored phase.
 */
export function roomPhase(
  room: Pick<Room, "policy" | "state">,
  nowSec: number = nowSeconds(),
): string | undefined {
  if (!room.policy.lifecycle) {
    const stored = room.state["phase"];
    return typeof stored === "string" ? stored : undefined;
  }
  return room.policy.lifecycle.phases?.[phaseIndex(room, nowSec)];
}

/**
 * The phase that follows the one the room is in at `nowSec`, for a countdown.
 *
 * `at` is the next phase's start time in seconds since the Unix epoch. `at` is `undefined` while
 * the room's state doesn't hold that time yet, such as a deadline that the first contribution
 * sets.
 *
 * @param room - The room, or any value with its `policy` and `state`.
 * @param nowSec - The time in seconds since the Unix epoch. Defaults to the device clock.
 * Pass the same `nowSec` you pass to {@link roomPhase}, so the two calls agree at a phase boundary.
 *
 * @returns The next phase and its start time, or `undefined` in the last phase and for a room
 * without a lifecycle.
 */
export function nextPhase(
  room: Pick<Room, "policy" | "state">,
  nowSec: number = nowSeconds(),
): { phase: string; at: number | undefined } | undefined {
  const phase = room.policy.lifecycle?.phases?.[phaseIndex(room, nowSec) + 1];
  return phase === undefined ? undefined : { phase, at: phaseStart(room, phase) };
}

/**
 * The index in `phases` of the phase the room is in at `nowSec`: the walk the server's op gate
 * makes. The index stays 0 for a lifecycle with no phases, which then names no phase.
 */
function phaseIndex(room: Pick<Room, "policy" | "state">, nowSec: number): number {
  const phases = room.policy.lifecycle?.phases ?? [];
  let index = 0;
  for (const next of phases.slice(1)) {
    const at = phaseStart(room, next);
    if (at === undefined || nowSec < at) break;
    index++;
  }
  return index;
}

/** The start time of `phase`: the number in `state` under the key `transitions` names for it. */
function phaseStart(room: Pick<Room, "policy" | "state">, phase: string): number | undefined {
  const key = room.policy.lifecycle?.transitions?.[phase];
  const at = key === undefined ? undefined : room.state[key];
  return typeof at === "number" ? at : undefined;
}

/**
 * The reactions in a room that still count at `nowSec`.
 *
 * In a room whose policy sets `ops.react.ttl`, a reaction counts until it is `ttl` old. The server
 * drops expired reactions only on the next successful `react`, so a read between writes still
 * returns them. This function leaves them out, by the rule the server applies. In a room without
 * `ttl` every reaction counts, so the function returns the whole ledger.
 *
 * An entry without a numeric `at` is left out. A reaction whose target has left the room is kept:
 * filter those against the contents and contributors you draw.
 *
 * @param room - The room, or any value with its `policy` and `state`.
 * @param nowSec - The time in seconds since the Unix epoch. Defaults to the device clock.
 * @returns The reactions that count, in ledger order.
 */
export function activeReactions(
  room: Pick<Room, "policy" | "state">,
  nowSec: number = nowSeconds(),
): Reaction[] {
  const stored = room.state["reactions"];
  if (!Array.isArray(stored)) return [];
  const ttl = room.policy.ops?.["react"]?.ttl;
  const ttlSec = (ttl === undefined ? undefined : parseDuration(ttl)) ?? Infinity;
  // The same light check the server makes: the ledger is the server's own write, so only `at`,
  // which the expiry reads, is checked.
  return stored.filter((entry): entry is Reaction => {
    const at = (entry as Partial<Reaction> | null)?.at;
    return typeof at === "number" && at + ttlSec > nowSec;
  });
}

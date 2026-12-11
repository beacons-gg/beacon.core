/**
 * live.ts: the socket wiring, against an injected socket factory. The factory is the seam that keeps
 * socket.io-client out of the SDK, so this suite drives a fake socket by hand: fire `connect`, check
 * what the channel emitted.
 */
import { createWallet, verifyOp } from "@beaconsgg/identity";
import {
  ENVELOPE_HOST_MARKER,
  formatUnderstands,
  type OpEnvelope,
} from "@beaconsgg/protocol-types";
import { describe, expect, it, vi } from "vitest";
import { createClient } from "../client";
import { pushCells, type LiveConnect, type LiveSocket, type LiveSocketOptions } from "../live";
import type { WireFetch, WireResponse } from "../transport";
import { reply, signDescriptorFor } from "./fixtures";

/** A socket whose events a test fires by hand, recording every emit. */
class FakeSocket implements LiveSocket {
  connected = false;
  readonly emitted: [string, unknown][] = [];
  private readonly handlers = new Map<string, ((...args: unknown[]) => void)[]>();

  on(event: string, listener: (...args: never[]) => void): this {
    const list = this.handlers.get(event) ?? [];
    list.push(listener as (...args: unknown[]) => void);
    this.handlers.set(event, list);
    return this;
  }
  /** The acknowledgement callbacks sent with `emit`, in order: call one to answer for the server. */
  readonly acks: ((answer: unknown) => void)[] = [];
  emit(event: string, payload?: unknown, ack?: (answer: unknown) => void): this {
    this.emitted.push([event, payload]);
    if (ack) this.acks.push(ack);
    return this;
  }
  disconnect(): this {
    this.connected = false;
    return this;
  }
  /** The server side: fire `event` at every listener. */
  fire(event: string, ...args: unknown[]): void {
    if (event === "connect") this.connected = true;
    for (const h of this.handlers.get(event) ?? []) h(...args);
  }
}

/** A factory that hands out fake sockets and remembers what each was opened with. */
function fakeConnect() {
  const opened: { url: string; options: LiveSocketOptions; socket: FakeSocket }[] = [];
  const connect: LiveConnect = (url, options) => {
    const socket = new FakeSocket();
    opened.push({ url, options, socket });
    return socket;
  };
  return { connect, opened };
}

describe("opening a socket", () => {
  it("declares the configured codes in the handshake, on websocket only", () => {
    const { connect, opened } = fakeConnect();
    createClient({ connect, understands: ["code:clockSkew"] }).subscribeRoom(
      "http://srv",
      "r",
      () => {},
    );
    expect(opened[0]?.url).toBe("http://srv");
    expect(opened[0]?.options).toStrictEqual({
      transports: ["websocket"],
      auth: { understands: formatUnderstands(["code:clockSkew"]) },
    });
  });

  it("names the client's game in every socket's handshake, which scopes what it receives", () => {
    const { connect, opened } = fakeConnect();
    const client = createClient({ connect, understands: ["code:clockSkew"], game: "kites" });
    client.subscribeRoom("http://srv", "r", () => {});
    client.subscribeMap(
      "http://srv",
      () => [],
      () => {},
    );
    client.subscribeMailbox(
      "http://srv",
      () => ({}) as never,
      () => {},
    );
    for (const { options } of opened) {
      expect(options.auth).toStrictEqual({
        understands: formatUnderstands(["code:clockSkew"]),
        game: "kites",
      });
    }
    expect(opened[0]?.options.auth).not.toBe(opened[1]?.options.auth);
  });

  it("declares nothing when the client configured nothing, as on REST", () => {
    const { connect, opened } = fakeConnect();
    createClient({ connect }).subscribeRoom("http://srv", "r", () => {});
    expect(opened[0]?.options.auth).toStrictEqual({});
  });

  it("hands every socket its own options, since socket.io writes into them", () => {
    const { connect, opened } = fakeConnect();
    const client = createClient({ connect, understands: [] });
    client.subscribeRoom("http://a", "r", () => {});
    client.subscribeRoom("http://b", "r", () => {});
    expect(opened[0]?.options).not.toBe(opened[1]?.options);
  });

  it("calls the factory as a plain function", () => {
    const connect = vi.fn(function (this: unknown): LiveSocket {
      if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
      return new FakeSocket();
    });
    expect(() =>
      createClient({ connect }).subscribeRoom("http://srv", "r", () => {}),
    ).not.toThrow();
  });

  it("says what is missing when no factory was configured", () => {
    expect(() => createClient().subscribeRoom("http://srv", "r", () => {})).toThrow(
      "pass `connect` to createClient",
    );
  });
});

describe("the room channel", () => {
  it("subscribes on every connect, delivers deltas, and reports reconnects only", () => {
    const { connect, opened } = fakeConnect();
    const onDelta = vi.fn();
    const onReconnect = vi.fn();
    createClient({ connect }).subscribeRoom("http://srv", "r@srv", onDelta, onReconnect);
    const socket = opened[0]!.socket;

    socket.fire("connect");
    expect(socket.emitted).toEqual([["subscribe", { room: "r@srv" }]]);
    expect(onReconnect).not.toHaveBeenCalled();

    socket.fire("delta", { version: 2 });
    expect(onDelta).toHaveBeenCalledWith({ version: 2 });

    socket.fire("connect");
    expect(socket.emitted).toEqual([
      ["subscribe", { room: "r@srv" }],
      ["subscribe", { room: "r@srv" }],
    ]);
    expect(onReconnect).toHaveBeenCalledTimes(1);
  });
});

describe("the map channel", () => {
  it("re-declares the current cells on every connect and reports reconnects only", () => {
    const { connect, opened } = fakeConnect();
    let cells = ["9q8yy"];
    const onMap = vi.fn();
    const onReconnect = vi.fn();
    createClient({ connect }).subscribeMap("http://srv", () => cells, onMap, onReconnect);
    const socket = opened[0]!.socket;

    socket.fire("connect");
    cells = ["9q8yz"];
    socket.fire("connect");
    expect(socket.emitted).toEqual([
      ["setCells", { cells: ["9q8yy"] }],
      ["setCells", { cells: ["9q8yz"] }],
    ]);
    expect(onReconnect).toHaveBeenCalledTimes(1);

    socket.fire("map", { kind: "roomGone", id: "x" });
    expect(onMap).toHaveBeenCalledWith({ kind: "roomGone", id: "x" });
  });

  it("pushCells re-declares on an open socket and does nothing on a closed one", () => {
    const socket = new FakeSocket();
    pushCells(socket, ["u173z"]);
    expect(socket.emitted).toEqual([]);
    socket.fire("connect");
    pushCells(socket, ["u176b"]);
    expect(socket.emitted).toEqual([["setCells", { cells: ["u176b"] }]]);
  });

  it("refuses a set the server would refuse, before anything is sent", () => {
    const socket = new FakeSocket();
    socket.fire("connect");
    expect(() => pushCells(socket, ["u176b", "u173"])).toThrow(/"u173" is not one/);
    expect(() => pushCells(socket, ["u173zz"])).toThrow(RangeError);
    expect(() => pushCells(socket, ["u17a!"])).toThrow(RangeError); // not a geohash
    expect(() => pushCells(socket, Array<string>(257).fill("u173z"))).toThrow(/256/);
    expect(socket.emitted).toEqual([]);
    pushCells(socket, []);
    expect(socket.emitted).toEqual([["setCells", { cells: [] }]]);
  });

  it("subscribeMap checks the first set of cells and opens no socket for a bad one", () => {
    const { connect, opened } = fakeConnect();
    const client = createClient({ connect });
    expect(() => client.subscribeMap("http://srv", () => ["u17"], vi.fn())).toThrow(RangeError);
    expect(() => client.subscribeMap("http://srv", () => [5 as never], vi.fn())).toThrow(
      RangeError,
    );
    expect(opened).toEqual([]);
  });

  it("subscribeMap reports a later set it can't send, and one the server refuses", () => {
    const { connect, opened } = fakeConnect();
    let cells = ["u173z"];
    const onRefused = vi.fn();
    createClient({ connect }).subscribeMap("http://srv", () => cells, vi.fn(), vi.fn(), onRefused);
    const socket = opened[0]!.socket;

    socket.fire("connect");
    socket.acks[0]!({ ok: true, cells: 1 });
    expect(onRefused).not.toHaveBeenCalled();

    // A set the server would refuse is reported on reconnect and never sent.
    cells = ["u173zz"];
    socket.fire("connect");
    expect(onRefused).toHaveBeenLastCalledWith(["u173zz"]);
    expect(socket.emitted).toHaveLength(1);

    // A set the server refuses for a reason of its own is reported from its ack.
    cells = ["u176b"];
    socket.fire("connect");
    socket.acks[1]!({ ok: false });
    expect(onRefused).toHaveBeenLastCalledWith(["u176b"]);
    expect(onRefused).toHaveBeenCalledTimes(2);
  });
});

describe("the news channel", () => {
  it("passes each news notice it can read and reports reconnects only", () => {
    const { connect, opened } = fakeConnect();
    const onNotice = vi.fn();
    const onReconnect = vi.fn();
    createClient({ connect }).subscribeNews("http://srv", onNotice, onReconnect);
    const socket = opened[0]!.socket;
    socket.fire("connect");
    socket.fire("connect");
    expect(socket.emitted).toEqual([]);
    expect(onReconnect).toHaveBeenCalledTimes(1);

    const notice = {
      id: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      title: "Event weekend",
      summary: "Double rewards.",
      kind: "event",
      pinned: false,
      publishedAt: "2026-12-01T10:00:00Z",
      updatedAt: "2026-12-01T10:00:00Z",
    };
    socket.fire("news", { ...notice, mood: "festive" });
    socket.fire("news", { title: "no id" });
    expect(onNotice).toHaveBeenCalledTimes(1);
    expect(onNotice).toHaveBeenCalledWith(notice);
  });
});

describe("the mailbox channel", () => {
  it("opens the /mailbox namespace and signs a fresh subscribe on every connect", () => {
    const { connect, opened } = fakeConnect();
    let n = 0;
    const build = vi.fn(() => ({ nonce: `n${++n}` }) as unknown as OpEnvelope);
    const onMail = vi.fn();
    const onReconnect = vi.fn();
    createClient({ connect }).subscribeMailbox("http://mail", build, onMail, onReconnect);
    const socket = opened[0]!.socket;
    expect(opened[0]?.url).toBe("http://mail/mailbox");

    socket.fire("connect");
    socket.fire("connect");
    expect(socket.emitted).toEqual([
      ["mailbox:subscribe", { env: { nonce: "n1" } }],
      ["mailbox:subscribe", { env: { nonce: "n2" } }],
    ]);
    expect(onReconnect).toHaveBeenCalledTimes(1);

    socket.fire("mail", { id: "m1" });
    expect(onMail).toHaveBeenCalledWith({ id: "m1" });
  });

  describe("given the wallet", () => {
    const wallet = createWallet();
    /** Subscribe at `https://mail.example`, whose descriptor `descriptor` answers. */
    function subscribed(descriptor: () => Promise<WireResponse>, onReconnect?: () => void) {
      const { connect, opened } = fakeConnect();
      const fetch = vi.fn<WireFetch>(descriptor);
      const client = createClient({ connect, fetch, game: "kites" });
      client.subscribeMailbox("https://mail.example", wallet, () => {}, onReconnect);
      const { socket } = opened[0]!;
      const envelopes = () =>
        socket.emitted.map(([, payload]) => (payload as { env: OpEnvelope }).env);
      /** Answer the last subscribe, as the server does. */
      const acknowledge = (answer: unknown) => socket.acks.at(-1)!(answer);
      return { socket, envelopes, acknowledge };
    }
    const named = () =>
      Promise.resolve(reply(signDescriptorFor("mail.example", [ENVELOPE_HOST_MARKER])));

    it("signs each subscribe for the server, and lets the caller catch up after it", async () => {
      const onReconnect = vi.fn(() => expect(envelopes()).toHaveLength(2));
      const { socket, envelopes } = subscribed(named, onReconnect);
      socket.fire("connect");
      await vi.waitFor(() => expect(envelopes()).toHaveLength(1));
      expect(onReconnect).not.toHaveBeenCalled();
      socket.fire("connect");
      await vi.waitFor(() => expect(onReconnect).toHaveBeenCalledTimes(1));
      const [first, second] = envelopes();
      expect(first).toMatchObject({ op: "mailbox.subscribe", host: "mail.example", game: "kites" });
      expect(verifyOp(first!).ok).toBe(true);
      expect(second!.nonce).not.toBe(first!.nonce);
    });

    it("subscribes without a host when the descriptor can't be read", async () => {
      const { socket, envelopes } = subscribed(() => Promise.reject(new TypeError("offline")));
      socket.fire("connect");
      await vi.waitFor(() => expect(envelopes()).toHaveLength(1));
      expect(envelopes()[0]).not.toHaveProperty("host");
    });

    it("signs it once more when the server changed and refuses the one it got", async () => {
      const older = () => Promise.resolve(reply(signDescriptorFor("mail.example", ["mailbox"])));
      let descriptor = named;
      const onReconnect = vi.fn();
      const { socket, envelopes, acknowledge } = subscribed(() => descriptor(), onReconnect);
      socket.fire("connect");
      await vi.waitFor(() => expect(envelopes()).toHaveLength(1));
      acknowledge({ ok: true });
      descriptor = older; // rolled back, which drops the socket
      socket.fire("connect");
      await vi.waitFor(() => expect(onReconnect).toHaveBeenCalledTimes(1));
      acknowledge({ ok: false, error: "invalid" });
      // Again for the mail that came before the second subscribe.
      await vi.waitFor(() => expect(onReconnect).toHaveBeenCalledTimes(2));
      expect(envelopes().map((env) => env.host)).toEqual([
        "mail.example",
        "mail.example",
        undefined,
      ]);
    });

    it("leaves another refusal, and one that signing again wouldn't change", async () => {
      const { socket, envelopes, acknowledge } = subscribed(named);
      socket.fire("connect");
      await vi.waitFor(() => expect(envelopes()).toHaveLength(1));
      acknowledge({ ok: false, error: "denied" });
      acknowledge({ ok: false, error: "invalid" });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(envelopes()).toHaveLength(1);
    });

    it("doesn't let the caller catch up after it ended the subscription", async () => {
      const onReconnect = vi.fn();
      const { socket, envelopes } = subscribed(named, onReconnect);
      socket.fire("connect");
      await vi.waitFor(() => expect(envelopes()).toHaveLength(1));
      socket.fire("connect");
      socket.disconnect();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(envelopes()).toHaveLength(1);
      expect(onReconnect).not.toHaveBeenCalled();
    });

    it("leaves the subscribe to the next connect when the socket dropped meanwhile", async () => {
      let answer: (res: WireResponse) => void = () => {};
      const { socket, envelopes } = subscribed(
        () => new Promise<WireResponse>((resolve) => (answer = resolve)),
      );
      socket.fire("connect");
      socket.disconnect();
      socket.fire("connect");
      socket.disconnect();
      socket.fire("connect");
      answer(await named());
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(envelopes()).toHaveLength(1); // for the connection that is up, not for each
    });
  });
});

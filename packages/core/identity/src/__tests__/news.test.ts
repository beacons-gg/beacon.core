/** The news feed is signed by its server's key, like the descriptor. */
import { describe, expect, it } from "vitest";
import { createAccount, signNews, verifyNews, type NewsFeedBody } from "../index";

const server = createAccount();
const body: NewsFeedBody = {
  host: "beacon.example",
  key: server.did,
  posts: [
    {
      id: "01JD3Q5V7K2M8N4P6R0S9T1W3X",
      title: "Maintenance",
      summary: "Down for an hour on Sunday.",
      body: "The server is **read-only** from 02:00 to 03:00 UTC.",
      kind: "maintenance",
      pinned: true,
      publishedAt: "2026-12-01T10:00:00Z",
      updatedAt: "2026-12-01T10:00:00Z",
    },
  ],
  updated: "2026-12-01T10:00:00Z",
};

describe("signNews and verifyNews", () => {
  it("verifies a feed its server signed", () => {
    expect(verifyNews(signNews(server, body))).toBe(true);
  });

  it("refuses a changed post, another key and a malformed feed", () => {
    const feed = signNews(server, body);
    const changed = { ...feed, posts: [{ ...feed.posts[0]!, title: "Shutdown" }] };
    expect(verifyNews(changed)).toBe(false);
    const other = createAccount();
    expect(verifyNews(signNews(other, body))).toBe(false); // body.key isn't the signer
    expect(verifyNews({ ...feed, posts: "none" })).toBe(false);
    expect(verifyNews(null)).toBe(false);
  });

  it("verifies a feed carrying a field and a kind a newer server added", () => {
    const later = {
      ...body,
      posts: [{ ...body.posts[0]!, kind: "party", mood: "festive" }],
    } as unknown as NewsFeedBody;
    expect(verifyNews(signNews(server, later))).toBe(true);
  });
});

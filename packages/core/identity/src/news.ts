import {
  newsFeedReadSchema,
  type NewsFeed,
  type ReceivedNewsFeed,
} from "@beaconsgg/protocol-types";
import type { Account } from "./account";
import { signSelfSigned, verifySelfSigned } from "./self-signed";

// News feed signing and verifying: the server signs its feed with its
// account root, as it signs its descriptor, so a game shows a post under the server's name and a
// mirror can't change one.

/** A news feed without its `proof`: what {@link signNews} signs. */
export type NewsFeedBody = Omit<NewsFeed, "proof">;

/**
 * Sign a news feed with the server's account root, for a server to publish at `GET /server/news`.
 *
 * `body.key` must be `account.did`, or {@link verifyNews} refuses the result.
 */
export function signNews(account: Account, body: NewsFeedBody): NewsFeed {
  return signSelfSigned(account, body);
}

/**
 * Return `true` when a received news feed is well formed and signed by its own `key`.
 *
 * Pass the body exactly as it came from the server, without parsing it first, so a field a newer
 * server signed still verifies. Then check that `key` is the key of the server you asked, which
 * `client.fetchNews` does for you. Any problem returns `false`, and the function never throws.
 */
export function verifyNews(feed: unknown): feed is ReceivedNewsFeed {
  return verifySelfSigned<ReceivedNewsFeed>(newsFeedReadSchema, feed);
}

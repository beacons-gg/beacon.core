import { z } from "zod";
import { proofSchema } from "./identity";
import { didKeySchema, gameSlugSchema, isoTimestampSchema, ulidSchema } from "./primitives";
import { readAsOnRead, readVariant, rowsDroppedOnRead } from "./read";
import { MAX_RULE_GAMES } from "./room";

// A server's news feed: posts an operator writes in a small Markdown
// subset (`newsMarkdown.ts`), served signed at `GET /server/news`, as RSS and on the home page.

/**
 * The marker a server lists in its descriptor's `capabilities` when it serves a news feed at
 * `GET /server/news`: `news`.
 */
export const NEWS_MARKER = "news";

/** The longest a post's `title` may be: 120 characters. */
export const MAX_NEWS_TITLE = 120;
/** The longest a post's `summary` may be: 280 characters, one notification line. */
export const MAX_NEWS_SUMMARY = 280;
/** The longest a post's Markdown `body` may be: 20,000 characters. */
export const MAX_NEWS_BODY = 20_000;
/** The most images one post's body may show: 10. */
export const MAX_NEWS_IMAGES = 10;
/** The most posts one feed carries: 100, pinned posts first and then the newest. */
export const MAX_NEWS_POSTS = 100;

/** The kinds of post, a closed set a later version may extend. */
export const NEWS_KINDS = ["news", "event", "maintenance", "shutdown", "rules"] as const;

/** Validates a {@link NewsKind}. */
export const newsKindSchema = z.enum(NEWS_KINDS);
/**
 * What a post is about, so a game can style it or choose where to show it.
 *
 * - `news`: anything else the operator wants players to know.
 * - `event`: something happening on the server, such as an event weekend.
 * - `maintenance`: a window when the server is down or read-only.
 * - `shutdown`: the server is closing. The beacons.gg listing rules ask for three months' notice.
 * - `rules`: the server's rules for players, usually pinned.
 *
 * On read an unknown kind reads as `news`.
 */
export type NewsKind = z.infer<typeof newsKindSchema>;

/** The fields an operator writes: everything in a post but its id and times. */
const newsContentShape = {
  title: z.string().min(1).max(MAX_NEWS_TITLE),
  summary: z.string().min(1).max(MAX_NEWS_SUMMARY),
  body: z.string().max(MAX_NEWS_BODY),
  kind: readAsOnRead(newsKindSchema, "news"),
  pinned: z.boolean(),
  until: isoTimestampSchema.optional(),
  games: z.array(gameSlugSchema).min(1).max(MAX_RULE_GAMES).optional(),
};

/** Validates a {@link NewsPost}, refusing unknown fields. A client reads with {@link newsPostReadSchema}. */
export const newsPostSchema = z
  .object({
    id: ulidSchema,
    ...newsContentShape,
    publishedAt: isoTimestampSchema,
    updatedAt: isoTimestampSchema,
  })
  .strict();
/**
 * One post in a server's news feed.
 *
 * - `id`: the post's ULID.
 * - `title` and `summary`: a heading and one line for a notification.
 * - `body`: the post in the news Markdown subset. Read it with `parseNews`, which a game renders
 *   natively, or `newsToHtml`.
 * - `kind`: what the post is about ({@link NewsKind}).
 * - `pinned`: `true` for a post that stays at the top of the feed, such as the rules.
 * - `publishedAt` and `updatedAt`: ISO 8601 UTC times.
 * - `until`: when the post leaves the feed, if it does.
 * - `games`: the games the post is for. Absent means every game.
 */
export type NewsPost = z.infer<typeof newsPostSchema>;
/** {@link NewsPost} as a client reads it: unknown fields dropped and an unknown kind read as `news`. */
export const newsPostReadSchema = readVariant(newsPostSchema);

/** Validates a {@link NewsNotice}. */
export const newsNoticeSchema = newsPostSchema.omit({ body: true });
/**
 * A post without its body: what the live channel's `news` event carries when a post is published
 * or updated. Read the whole post from the feed when the player opens it.
 */
export type NewsNotice = z.infer<typeof newsNoticeSchema>;
/** {@link NewsNotice} as a client reads it. */
export const newsNoticeReadSchema = readVariant(newsNoticeSchema);

/** Validates a {@link NewsFeed}, refusing unknown fields. A client reads with {@link newsFeedReadSchema}. */
export const newsFeedSchema = z
  .object({
    host: z.string(), // the server's host, as in its descriptor
    key: didKeySchema, // the server's key; the feed is signed by it
    // A post this build can't read is dropped on read, so one new field doesn't hide the rest.
    posts: rowsDroppedOnRead(z.array(newsPostSchema).max(MAX_NEWS_POSTS)),
    updated: isoTimestampSchema, // when the feed was signed
    proof: proofSchema,
  })
  .strict();
/**
 * A server's news feed from `GET /server/news`, signed by the server's key like its descriptor.
 *
 * Check the feed with `verifyNews` from `@beaconsgg/identity`, and check that `key` is the key of
 * the server you asked. `client.fetchNews` does both. `posts` holds the current posts, pinned
 * posts first and then the newest, at most {@link MAX_NEWS_POSTS}.
 */
export type NewsFeed = z.infer<typeof newsFeedSchema>;
/** {@link NewsFeed} as a client reads it. */
export const newsFeedReadSchema = readVariant(newsFeedSchema);
/**
 * A news feed as `verifyNews` accepts it: the body as the server sent it. A field a newer server
 * added stays in the body so the signature still verifies, and a kind this build doesn't know is
 * typed `string`. Parse the posts with {@link newsPostReadSchema} to read them.
 */
export type ReceivedNewsFeed = z.input<typeof newsFeedReadSchema>;

/**
 * Validates the fields an operator writes in a post: everything but its id and times. The admin
 * news ops in `admin.ts` build on it.
 */
export const newsContentSchema = z.object({ ...newsContentShape, kind: newsKindSchema }).strict();

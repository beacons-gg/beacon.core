/**
 * A server's news: the post and feed schemas, and the Markdown subset every reader parses the same
 * way.
 */
import { describe, expect, it } from "vitest";
import {
  MAX_NEWS_BODY,
  adminNewsPostParamsSchema,
  newsImages,
  newsPostReadSchema,
  newsPostSchema,
  newsProblems,
  newsToHtml,
  parseNews,
  newsFeedReadSchema,
  type NewsBlock,
  type NewsPost,
} from "../index";

const HASH = "Zx1hcd8qTq0bS5mIo2tL-9vRk_u3Wc7yPfAeNbGsJdk";
const post: NewsPost = {
  id: "01JD3Q5V7K2M8N4P6R0S9T1W3X",
  title: "Event weekend",
  summary: "Double rewards at every capsule on Saturday and Sunday.",
  body: "## What changes\n\nEvery capsule pays **twice**.",
  kind: "event",
  pinned: false,
  publishedAt: "2026-12-01T10:00:00Z",
  updatedAt: "2026-12-01T10:00:00Z",
};
const mediaUrl = (hash: string) => `https://beacon.example/media/${hash}`;
const html = (markdown: string) => newsToHtml(parseNews(markdown), { mediaUrl });

describe("the post schema", () => {
  it("takes a post", () => {
    expect(newsPostSchema.parse(post)).toEqual(post);
  });

  it("refuses an empty title, a body past the bound and an unknown kind", () => {
    expect(newsPostSchema.safeParse({ ...post, title: "" }).success).toBe(false);
    const long = "x".repeat(MAX_NEWS_BODY + 1);
    expect(newsPostSchema.safeParse({ ...post, body: long }).success).toBe(false);
    expect(newsPostSchema.safeParse({ ...post, kind: "party" }).success).toBe(false);
  });

  it("drops a post this build can't read and keeps the rest of the feed", () => {
    const feed = {
      host: "beacon.example",
      key: "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK",
      posts: [post, { ...post, title: "x".repeat(500) }],
      updated: "2026-12-01T10:00:00Z",
      proof: {
        type: "Ed25519",
        key: "did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK",
        sig: "AA",
      },
    };
    const read = newsFeedReadSchema.safeParse(feed);
    expect(read.success && read.data.posts).toEqual([post]);
  });

  it("reads a kind a later server adds as news", () => {
    expect(newsPostReadSchema.parse({ ...post, kind: "party" }).kind).toBe("news");
  });

  it("takes an operator's post without id or times, and refuses an unknown kind there", () => {
    const { id: _id, publishedAt: _p, updatedAt: _u, ...content } = post;
    expect(adminNewsPostParamsSchema.parse(content)).toEqual(content);
    expect(adminNewsPostParamsSchema.safeParse({ ...content, kind: "party" }).success).toBe(false);
  });
});

describe("parseNews", () => {
  it("reads headings, paragraphs with line breaks, lists and images", () => {
    const blocks = parseNews(
      `## Rules\n\nBe kind.\nNo cheating.\n\n- one\n- two\n\n1. first\n\n![The map](media:${HASH})`,
    );
    expect(blocks).toEqual([
      { type: "heading", level: 2, children: [{ type: "text", text: "Rules" }] },
      {
        type: "paragraph",
        children: [
          { type: "text", text: "Be kind." },
          { type: "break" },
          { type: "text", text: "No cheating." },
        ],
      },
      {
        type: "list",
        ordered: false,
        items: [[{ type: "text", text: "one" }], [{ type: "text", text: "two" }]],
      },
      { type: "list", ordered: true, start: 1, items: [[{ type: "text", text: "first" }]] },
      { type: "image", hash: HASH, alt: "The map" },
    ]);
  });

  it("reads bold, italic and safe links, nested", () => {
    expect(parseNews("**big *and* bold** [the *site*](https://beacons.gg)")).toEqual([
      {
        type: "paragraph",
        children: [
          {
            type: "strong",
            children: [
              { type: "text", text: "big " },
              { type: "emphasis", children: [{ type: "text", text: "and" }] },
              { type: "text", text: " bold" },
            ],
          },
          { type: "text", text: " " },
          {
            type: "link",
            href: "https://beacons.gg",
            children: [
              { type: "text", text: "the " },
              { type: "emphasis", children: [{ type: "text", text: "site" }] },
            ],
          },
        ],
      },
    ]);
  });

  it("keeps a list item's indented next line in the item", () => {
    expect(parseNews("- one\n  more\n- two")).toEqual([
      {
        type: "list",
        ordered: false,
        items: [[{ type: "text", text: "one more" }], [{ type: "text", text: "two" }]],
      },
    ]);
  });

  it("keeps raw HTML, unmatched stars and spaced stars as text", () => {
    const text = (markdown: string) => {
      const [block] = parseNews(markdown);
      return block?.type === "paragraph" ? block.children : undefined;
    };
    expect(text("<script>alert(1)</script>")).toEqual([
      { type: "text", text: "<script>alert(1)</script>" },
    ]);
    expect(text("5 * 3 * 2 and **open")).toEqual([{ type: "text", text: "5 * 3 * 2 and **open" }]);
    expect(text("\\*not italic\\*")).toEqual([{ type: "text", text: "*not italic*" }]);
    expect(text("**a \\** b**")).toEqual([
      { type: "strong", children: [{ type: "text", text: "a ** b" }] },
    ]);
  });

  it("drops a link to an address that isn't https or mailto, and keeps its text", () => {
    for (const href of ["javascript:alert`1`", "http://beacons.gg", "data:text/html,hi"]) {
      expect(parseNews(`[click](${href})`)).toEqual([
        { type: "paragraph", children: [{ type: "text", text: "click" }] },
      ]);
    }
    expect(parseNews("[mail us](mailto:ops@beacon.example)")[0]).toMatchObject({
      children: [{ type: "link", href: "mailto:ops@beacon.example" }],
    });
  });

  it("keeps a heading's own # and a numbered line inside a paragraph", () => {
    expect(parseNews("## Learn C#")[0]).toEqual({
      type: "heading",
      level: 2,
      children: [{ type: "text", text: "Learn C#" }],
    });
    expect(parseNews("## Closed ##")[0]).toMatchObject({ children: [{ text: "Closed" }] });
    expect(parseNews("We grew.\n2026. Was a good year")).toHaveLength(1);
    expect(parseNews("Steps:\n1. Stop")[1]).toMatchObject({ type: "list", ordered: true });
  });

  it("counts an ordered list from its first number", () => {
    expect(parseNews("3. Restart\n4. Check")[0]).toMatchObject({ type: "list", start: 3 });
    expect(html("3. Restart")).toBe('<ol start="3"><li>Restart</li></ol>');
  });

  it("reads a link whose address holds balanced parentheses", () => {
    const href = "https://en.wikipedia.org/wiki/Foo_(bar)";
    expect(parseNews(`[wiki](${href}) after`)[0]).toMatchObject({
      children: [
        { type: "link", href },
        { type: "text", text: " after" },
      ],
    });
    expect(newsProblems(`[wiki](${href})`)).toEqual([]);
  });

  it("shows an image anywhere but alone on its line, or not from media, as its alt text", () => {
    expect(parseNews(`See ![the logo](media:${HASH}) here`)).toEqual([
      { type: "paragraph", children: [{ type: "text", text: "See the logo here" }] },
    ]);
    expect(parseNews("![map](https://evil.example/x.png)")).toEqual([
      { type: "paragraph", children: [{ type: "text", text: "map" }] },
    ]);
  });

  it("parses hostile lines in about linear time", () => {
    // Four times the input must cost well under the sixteen times a quadratic parse would. The
    // fastest of three runs, and a margin, keep a busy CI runner's pauses out of the comparison.
    const time = (body: string) => {
      let best = Infinity;
      for (let run = 0; run < 3; run++) {
        const started = performance.now();
        parseNews(body);
        best = Math.min(best, performance.now() - started);
      }
      return best;
    };
    for (const make of [
      (n: number) => "** a *".repeat(n),
      (n: number) => `## a${" ".repeat(n * 6)}b`,
      (n: number) => "[a](x ".repeat(n),
    ]) {
      time(make(500)); // warm up
      const small = time(make(2500));
      const large = time(make(10_000));
      expect(large).toBeLessThan(small * 10 + 100);
    }
  });

  it("never throws, whatever the body", () => {
    for (const body of ["", "\n\n", "**", "[", "[a](", "![", "#", "## ", "1.", "*".repeat(5000)]) {
      expect(() => parseNews(body)).not.toThrow();
    }
  });
});

describe("newsImages and newsProblems", () => {
  it("lists each image hash once", () => {
    const body = `![a](media:${HASH})\n\ntext\n\n![b](media:${HASH})\n\n![c](media:other)`;
    expect(newsImages(body)).toEqual([HASH, "other"]);
  });

  it("names what the subset drops, by line, and nothing parseNews keeps", () => {
    const body = [
      "[ok](https://beacons.gg) [bad](http://beacons.gg)",
      `inline ![x](media:${HASH})`,
      "![y](https://evil.example/y.png)",
    ].join("\n");
    expect(newsProblems(body)).toEqual([
      "Line 1: a link must start with https:// or mailto:, so http://beacons.gg shows as text.",
      "Line 2: an image must stand alone on its line.",
      "Line 3: an image must come from this server's media, as media:<hash>.",
    ]);
    expect(newsProblems(post.body)).toEqual([]);
    expect(newsProblems("\\[x](javascript:void) and [](http://x)")).toEqual([]);
  });
});

describe("newsToHtml", () => {
  it("renders the subset and escapes every text node and attribute", () => {
    expect(html('**<b>** & "q" [x](https://a.example/?a=1&b=2) [y](https://a.example/"z")')).toBe(
      '<p><strong>&lt;b&gt;</strong> &amp; &quot;q&quot; <a href="https://a.example/?a=1&amp;b=2" rel="nofollow noopener noreferrer">x</a> y</p>',
    );
    expect(html("## Hi\n\n- a\n\n1. b")).toBe(
      "<h2>Hi</h2>\n<ul><li>a</li></ul>\n<ol><li>b</li></ol>",
    );
    expect(html("[site](https://beacons.gg)")).toBe(
      '<p><a href="https://beacons.gg" rel="nofollow noopener noreferrer">site</a></p>',
    );
  });

  it("checks a hand-built tree again, so no script URL or odd tag gets through", () => {
    const tree = [
      {
        type: "paragraph",
        children: [
          { type: "link", href: "javascript:alert(1)", children: [{ type: "text", text: "x" }] },
        ],
      },
      { type: "heading", level: "1 onclick=x" as never, children: [{ type: "text", text: "h" }] },
      { type: "image", hash: '" onerror="x', alt: "pic" },
      { type: "list", ordered: true, start: "2><script>" as never, items: [] },
    ] as NewsBlock[];
    expect(newsToHtml(tree, { mediaUrl })).toBe("<p>x</p>\n<h2>h</h2>\n<p>pic</p>\n<ol></ol>");
  });

  it("renders an image from the server's media, or its alt text when there is none", () => {
    const body = `![The "map"](media:${HASH})`;
    expect(html(body)).toBe(
      `<p><img src="https://beacon.example/media/${HASH}" alt="The &quot;map&quot;" loading="lazy"></p>`,
    );
    expect(newsToHtml(parseNews(body), { mediaUrl: () => undefined })).toBe(
      "<p>The &quot;map&quot;</p>",
    );
  });
});

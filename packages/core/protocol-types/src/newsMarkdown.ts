// The Markdown subset of a server's news posts. One parser to a small
// tree, so a game, the server's RSS feed and its home page read a post by the same rules. Raw HTML
// is never markup: a `<` is text, and the HTML renderer escapes every text node.

/** A span of text inside a block. */
export type NewsInline =
  | { type: "text"; text: string }
  | { type: "strong"; children: NewsInline[] }
  | { type: "emphasis"; children: NewsInline[] }
  | { type: "link"; href: string; children: NewsInline[] }
  | { type: "break" };

/** A block of a post's body. An ordered list counts from `start`. */
export type NewsBlock =
  | { type: "paragraph"; children: NewsInline[] }
  | { type: "heading"; level: 2 | 3; children: NewsInline[] }
  | { type: "list"; ordered: false; items: NewsInline[][] }
  | { type: "list"; ordered: true; start: number; items: NewsInline[][] }
  | { type: "image"; hash: string; alt: string };

const HASH = "[A-Za-z0-9_-]{1,64}";
const MEDIA_HASH = new RegExp(`^${HASH}$`);
const IMAGE_LINE = new RegExp(`^!\\[([^\\]\\n]*)\\]\\(media:(${HASH})\\)$`);
const HEADING_OPEN = /^(#{2,3})[ \t]+/;
const BULLET = /^[-*][ \t]+(.*)$/;
const NUMBERED = /^(\d{1,9})[.)][ \t]+(.*)$/;
const CONTINUATION = /^[ \t]{2,}(\S.*)$/;
const SAFE_HREF = /^(https:\/\/[^\s<>"]+|mailto:[^\s<>"]+)$/i;
/** The longest address a link may have: a longer one is text, which also bounds each scan. */
const MAX_HREF = 2048;

/** Note one thing the subset drops or shows as text, as a sentence for an editor. */
type Drop = (problem: string) => void;

/**
 * Parse a post's body into blocks a game renders natively.
 *
 * The subset:
 * - blocks: paragraphs separated by a blank line, `##` and `###` headings, `-` or `*` lists and
 *   `1.` lists, and an image alone on its line;
 * - inline: `**bold**`, `*italic*`, `[text](https://…)` and `[text](mailto:…)` links, and a line
 *   break wherever the body has one;
 * - an image is `![alt](media:<hash>)`, where `<hash>` is a media hash on the post's own server;
 * - a backslash before a punctuation character makes the character text.
 *
 * Anything else is text, raw HTML included. A link to any other kind of address keeps its text
 * and loses the link, and an image anywhere but alone on its line shows its alt text. Only `1.`
 * starts a list inside a paragraph. The function never throws.
 */
export function parseNews(markdown: string): NewsBlock[] {
  return parseBody(markdown, () => {});
}

/**
 * The things in a post's body that the subset drops or shows as text, each as a sentence an editor
 * can show before the post is published: a link that isn't `https:` or `mailto:`, an image that
 * isn't alone on its line, and an image that isn't `media:<hash>`. An empty list means the body
 * renders as written.
 */
export function newsProblems(markdown: string): string[] {
  const problems: string[] = [];
  parseBody(markdown, (problem) => problems.push(problem));
  return problems;
}

/** The media hashes a post's body shows as images, in order and without repeats. */
export function newsImages(markdown: string): string[] {
  const hashes = parseNews(markdown).flatMap((block) =>
    block.type === "image" ? [block.hash] : [],
  );
  return [...new Set(hashes)];
}

function parseBody(markdown: string, drop: Drop): NewsBlock[] {
  const blocks: NewsBlock[] = [];
  let paragraph: { text: string; line: number }[] = [];
  let list:
    { ordered: boolean; start: number; items: { text: string; line: number }[] } | undefined;
  const inline = (text: string, line: number) =>
    parseInline(text, (problem) => drop(`Line ${line}: ${problem}`));

  const flush = () => {
    if (paragraph.length > 0) {
      const children: NewsInline[] = [];
      paragraph.forEach(({ text, line }, i) => {
        if (i > 0) children.push({ type: "break" });
        children.push(...inline(text.trim(), line));
      });
      blocks.push({ type: "paragraph", children });
      paragraph = [];
    }
    if (list) {
      const items = list.items.map(({ text, line }) => inline(text, line));
      blocks.push(
        list.ordered
          ? { type: "list", ordered: true, start: list.start, items }
          : { type: "list", ordered: false, items },
      );
      list = undefined;
    }
  };

  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  lines.forEach((raw, index) => {
    const line = index + 1;
    if (raw.trim() === "") return flush();
    if (list) {
      const continued = CONTINUATION.exec(raw);
      if (continued) {
        list.items[list.items.length - 1]!.text += ` ${continued[1]}`;
        return;
      }
    }
    const heading = readHeading(raw);
    if (heading) {
      flush();
      blocks.push({ type: "heading", level: heading.level, children: inline(heading.text, line) });
      return;
    }
    const image = IMAGE_LINE.exec(raw.trim());
    if (image) {
      flush();
      blocks.push({ type: "image", hash: image[2]!, alt: image[1]! });
      return;
    }
    const bullet = BULLET.exec(raw);
    const numbered = NUMBERED.exec(raw);
    // Only `1.` starts a list inside a paragraph, so a line such as `2026. Was a good year` is text.
    const item = bullet
      ? { ordered: false, start: 1, text: bullet[1]! }
      : numbered && (paragraph.length === 0 || numbered[1] === "1")
        ? { ordered: true, start: Number(numbered[1]), text: numbered[2]! }
        : undefined;
    if (item) {
      if (paragraph.length > 0 || (list && list.ordered !== item.ordered)) flush();
      list ??= { ordered: item.ordered, start: item.start, items: [] };
      list.items.push({ text: item.text, line });
      return;
    }
    if (list) flush();
    paragraph.push({ text: raw, line });
  });
  flush();
  return blocks;
}

/**
 * A `##` or `###` heading line, without a closing run of `#` that follows a space. Done with string
 * steps, since a regex for the closing run backtracks on a long run of spaces.
 */
function readHeading(raw: string): { level: 2 | 3; text: string } | undefined {
  const open = HEADING_OPEN.exec(raw);
  if (!open) return undefined;
  let text = raw.slice(open[0].length).trimEnd();
  let end = text.length;
  while (end > 0 && text[end - 1] === "#") end -= 1;
  if (end < text.length && (end === 0 || text[end - 1] === " " || text[end - 1] === "\t")) {
    text = text.slice(0, end).trimEnd();
  }
  if (text === "") return undefined;
  return { level: open[1]!.length === 2 ? 2 : 3, text };
}

/** Parse one line's inline markup. Unmatched delimiters stay as text. */
function parseInline(source: string, drop: Drop): NewsInline[] {
  const out: NewsInline[] = [];
  let text = "";
  const pushText = () => {
    if (text !== "") out.push({ type: "text", text });
    text = "";
  };
  // `i` only moves forward, so once a search finds no closer, none later can: a line full of
  // unmatched stars costs one scan, not one per star.
  let strongMayClose = true;
  let starMayClose = true;
  let i = 0;
  while (i < source.length) {
    const c = source[i]!;
    if (c === "\\" && i + 1 < source.length && /[!-/:-@[-`{-~]/.test(source[i + 1]!)) {
      text += source[i + 1];
      i += 2;
      continue;
    }
    if (c === "*") {
      const strong = source[i + 1] === "*";
      const from = i + (strong ? 2 : 1);
      let end = -1;
      if (strong && strongMayClose) end = findCloser(source, from, true);
      else if (!strong && starMayClose) end = findCloser(source, from, false);
      if (end < 0) {
        if (strong) strongMayClose = false;
        else starMayClose = false;
      } else if (end > from && flanks(source, from, end)) {
        pushText();
        const children = parseInline(source.slice(from, end), drop);
        out.push(strong ? { type: "strong", children } : { type: "emphasis", children });
        i = end + (strong ? 2 : 1);
        continue;
      }
    } else if (c === "[" || (c === "!" && source[i + 1] === "[")) {
      const image = c === "!";
      const link = readLink(source, image ? i + 1 : i);
      if (link && (image || link.label !== "")) {
        pushText();
        const children = parseInline(link.label, drop);
        if (image) {
          drop(
            link.href.startsWith("media:")
              ? "an image must stand alone on its line."
              : "an image must come from this server's media, as media:<hash>.",
          );
          out.push(...children);
        } else if (SAFE_HREF.test(link.href)) {
          out.push({ type: "link", href: link.href, children });
        } else {
          drop(`a link must start with https:// or mailto:, so ${link.href} shows as text.`);
          out.push(...children);
        }
        i = link.end;
        continue;
      }
    }
    text += c;
    i += 1;
  }
  pushText();
  return mergeText(out);
}

/** Whether `source[from..to)` hugs its delimiters, as in `*word*` and not `5 * 3 * 2`. */
function flanks(source: string, from: number, to: number): boolean {
  return !/\s/.test(source[from]!) && !/\s/.test(source[to - 1]!);
}

/**
 * The index of the delimiter that closes a span opened before `from`, skipping escaped stars: `**`
 * for bold, or a single `*` (not part of a `**`) for italic.
 */
function findCloser(source: string, from: number, strong: boolean): number {
  for (let j = from; j < source.length; j++) {
    if (source[j] === "\\") j += 1;
    else if (source[j] === "*") {
      if (source[j + 1] === "*") {
        if (strong) return j;
        j += 1;
      } else if (!strong) return j;
    }
  }
  return -1;
}

/**
 * A `[label](href)` starting at `start`, or `undefined` when there isn't one. Parentheses inside
 * the address must balance, as in `https://en.wikipedia.org/wiki/Foo_(bar)`, and an address longer
 * than {@link MAX_HREF} is no link.
 */
function readLink(
  source: string,
  start: number,
): { label: string; href: string; end: number } | undefined {
  const close = source.indexOf("](", start + 1);
  if (close < 0) return undefined;
  const label = source.slice(start + 1, close);
  if (label.includes("[")) return undefined;
  const last = Math.min(source.length, close + 2 + MAX_HREF);
  let depth = 0;
  for (let j = close + 2; j < last; j++) {
    if (source[j] === "(") depth += 1;
    else if (source[j] === ")") {
      if (depth === 0) return { label, href: source.slice(close + 2, j).trim(), end: j + 1 };
      depth -= 1;
    }
  }
  return undefined;
}

/** Join neighboring text nodes. */
function mergeText(nodes: NewsInline[]): NewsInline[] {
  const out: NewsInline[] = [];
  for (const node of nodes) {
    const last = out[out.length - 1];
    if (node.type === "text" && last?.type === "text") last.text += node.text;
    else out.push(node);
  }
  return out;
}

/** What {@link newsToHtml} needs to know about the server the post came from. */
export interface NewsHtmlOptions {
  /**
   * The URL of a media hash on the post's server, or `undefined` when the server serves no media.
   * An image without a URL renders as its alt text.
   */
  mediaUrl: (hash: string) => string | undefined;
}

/**
 * Render parsed news blocks to HTML, for an RSS feed or a web page.
 *
 * Every text node and attribute is escaped, so the result holds no markup but the subset's own.
 * The renderer checks links, heading levels and image hashes again, so a tree built by hand renders
 * as safely as one from {@link parseNews}. Links open with `rel="nofollow noopener noreferrer"`.
 */
export function newsToHtml(blocks: readonly NewsBlock[], options: NewsHtmlOptions): string {
  return blocks
    .map((block) => {
      switch (block.type) {
        case "paragraph":
          return `<p>${inlineHtml(block.children)}</p>`;
        case "heading": {
          const tag = block.level === 3 ? "h3" : "h2";
          return `<${tag}>${inlineHtml(block.children)}</${tag}>`;
        }
        case "list": {
          const items = block.items.map((item) => `<li>${inlineHtml(item)}</li>`).join("");
          if (!block.ordered) return `<ul>${items}</ul>`;
          return Number.isSafeInteger(block.start) && block.start !== 1
            ? `<ol start="${block.start}">${items}</ol>`
            : `<ol>${items}</ol>`;
        }
        case "image": {
          const src = MEDIA_HASH.test(block.hash) ? options.mediaUrl(block.hash) : undefined;
          if (src === undefined) return block.alt === "" ? "" : `<p>${escapeHtml(block.alt)}</p>`;
          return `<p><img src="${escapeHtml(src)}" alt="${escapeHtml(block.alt)}" loading="lazy"></p>`;
        }
      }
    })
    .join("\n");
}

function inlineHtml(nodes: readonly NewsInline[]): string {
  return nodes
    .map((node) => {
      switch (node.type) {
        case "text":
          return escapeHtml(node.text);
        case "strong":
          return `<strong>${inlineHtml(node.children)}</strong>`;
        case "emphasis":
          return `<em>${inlineHtml(node.children)}</em>`;
        case "link":
          return SAFE_HREF.test(node.href)
            ? `<a href="${escapeHtml(node.href)}" rel="nofollow noopener noreferrer">${inlineHtml(node.children)}</a>`
            : inlineHtml(node.children);
        case "break":
          return "<br>";
      }
    })
    .join("");
}

/** Escape the five characters HTML gives meaning to. */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

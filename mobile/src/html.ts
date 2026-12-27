import {
  parseStrictPublicHttpsUrl,
  resolveStrictPublicHttpsUrl,
} from "../../src/shared/url-policy";
import { assertPublicUrl } from "./net/publicUrl";
import { extract, type Item } from "./model";

export const KNOWN_HTML_TAGS = new Set([
  "html",
  "head",
  "body",
  "div",
  "span",
  "p",
  "a",
  "img",
  "picture",
  "source",
  "figure",
  "figcaption",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "ul",
  "ol",
  "li",
  "dl",
  "dt",
  "dd",
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "th",
  "td",
  "caption",
  "colgroup",
  "col",
  "pre",
  "code",
  "kbd",
  "samp",
  "var",
  "blockquote",
  "q",
  "cite",
  "strong",
  "b",
  "em",
  "i",
  "u",
  "s",
  "del",
  "ins",
  "mark",
  "small",
  "sub",
  "sup",
  "br",
  "hr",
  "wbr",
  "abbr",
  "time",
  "address",
  "article",
  "section",
  "nav",
  "aside",
  "header",
  "footer",
  "main",
  "hgroup",
  "details",
  "summary",
  "dialog",
  "form",
  "input",
  "button",
  "select",
  "option",
  "optgroup",
  "textarea",
  "label",
  "fieldset",
  "legend",
  "script",
  "style",
  "noscript",
  "template",
  "iframe",
  "video",
  "audio",
  "track",
  "canvas",
  "svg",
  "path",
  "g",
  "circle",
  "rect",
  "line",
  "polyline",
  "polygon",
  "object",
  "embed",
  "param",
  "link",
  "meta",
  "title",
  "base",
  "area",
  "map",
  "ruby",
  "rt",
  "rp",
  "bdi",
  "bdo",
  "data",
  "meter",
  "progress",
  "output",
  "font",
  "center",
  "nobr",
  "lite-youtube",
  "lite-vimeo",
]);

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  bull: "•",
  middot: "·",
  copy: "©",
  reg: "®",
  trade: "™",
  rarr: "→",
  larr: "←",
  uarr: "↑",
  darr: "↓",
  harr: "↔",
  times: "×",
  divide: "÷",
  plusmn: "±",
  ne: "≠",
  le: "≤",
  ge: "≥",
  approx: "≈",
  infin: "∞",
  deg: "°",
  prime: "′",
  Prime: "″",
  euro: "€",
  pound: "£",
  yen: "¥",
  cent: "¢",
  sect: "§",
  para: "¶",
  dagger: "†",
  Dagger: "‡",
  laquo: "«",
  raquo: "»",
  ensp: "\u2002",
  emsp: "\u2003",
  thinsp: "\u2009",
  zwj: "\u200d",
  zwnj: "\u200c",
  shy: "\u00ad",
};

function validCodePoint(value: number): string | null {
  if (
    !Number.isInteger(value) ||
    value < 0 ||
    value > 0x10ffff ||
    (value >= 0xd800 && value <= 0xdfff) ||
    (value >= 0 && value <= 0x08) ||
    value === 0x0b ||
    value === 0x0c ||
    (value >= 0x0e && value <= 0x1f)
  )
    return null;
  if (value === 0xa0) return " ";
  try {
    return String.fromCodePoint(value);
  } catch {
    return null;
  }
}

export function decodeHtmlEntities(input: string): string {
  return String(input ?? "")
    .replace(
      /&#(\d{1,7});/g,
      (full, digits: string) => validCodePoint(Number(digits)) ?? full,
    )
    .replace(
      /&#x([0-9a-fA-F]{1,6});/g,
      (full, digits: string) =>
        validCodePoint(Number.parseInt(digits, 16)) ?? full,
    )
    .replace(
      /&([A-Za-z][A-Za-z0-9]+);/g,
      (full, name: string) => NAMED_ENTITIES[name] ?? full,
    );
}

const STRUCTURAL_TAGS =
  /<\/?(?:p|div|a|img|h[1-6]|ul|ol|li|table|blockquote|pre|code|br|figure|section|article|span|strong|em|b|i)\b/i;
const ESCAPED_STRUCTURAL_TAGS =
  /&lt;\/?(?:p|div|a|img|h[1-6]|ul|ol|li|table|blockquote|pre|code|br|figure|section|article|span|strong|em|b|i)\b/i;

const MAX_HTML_INPUT = 120_000;

function tagEnd(input: string, start: number): number {
  let quote = "";
  for (let i = start; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === ">") return i + 1;
  }
  return -1;
}

function tagBoundary(ch: string | undefined): boolean {
  return !ch || ch === ">" || ch === "/" || /\s/.test(ch);
}

function nextTagStart(
  input: string,
  lower: string,
  tags: readonly string[],
  from: number,
): { index: number; tag: string } | null {
  let best = -1;
  let bestTag = "";
  for (const tag of tags) {
    let index = lower.indexOf(`<${tag}`, from);
    while (index >= 0 && !tagBoundary(lower[index + 1 + tag.length]))
      index = lower.indexOf(`<${tag}`, index + 1);
    if (index >= 0 && (best < 0 || index < best)) {
      best = index;
      bestTag = tag;
    }
  }
  return best < 0 ? null : { index: best, tag: bestTag };
}

function closingTagStart(
  lower: string,
  tag: string,
  from: number,
): number {
  let index = lower.indexOf(`</${tag}`, from);
  while (index >= 0 && !tagBoundary(lower[index + 2 + tag.length]))
    index = lower.indexOf(`</${tag}`, index + 1);
  return index;
}

/**
 * Replace paired HTML blocks with a forward-only scanner. When a closer is
 * absent, the remaining input is handled once. Dangerous blocks are stripped
 * to the end, while ordinary malformed blocks are left for the tag stripper.
 */
function replacePairedTagBlocks(
  input: string,
  tags: readonly string[],
  replace: (full: string, tag: string, opener: string, inner: string) => string,
  dangerous: ReadonlySet<string> = new Set(),
): string {
  const lower = input.toLowerCase();
  let cursor = 0;
  let output = "";
  while (cursor < input.length) {
    const opener = nextTagStart(input, lower, tags, cursor);
    if (!opener) {
      output += input.slice(cursor);
      break;
    }
    output += input.slice(cursor, opener.index);
    const openEnd = tagEnd(input, opener.index + 1 + opener.tag.length);
    if (openEnd < 0) {
      if (!dangerous.has(opener.tag)) output += input.slice(opener.index);
      break;
    }
    const closeStart = closingTagStart(lower, opener.tag, openEnd);
    if (closeStart < 0) {
      if (!dangerous.has(opener.tag)) output += input.slice(opener.index);
      break;
    }
    const closeEnd = tagEnd(input, closeStart + 2 + opener.tag.length);
    if (closeEnd < 0) {
      if (!dangerous.has(opener.tag)) output += input.slice(opener.index);
      break;
    }
    output += replace(
      input.slice(opener.index, closeEnd),
      opener.tag,
      input.slice(opener.index, openEnd),
      input.slice(openEnd, closeStart),
    );
    cursor = closeEnd;
  }
  return output;
}

function stripCommentsLinear(input: string): string {
  let cursor = 0;
  let output = "";
  while (cursor < input.length) {
    const start = input.indexOf("<!--", cursor);
    if (start < 0) return output + input.slice(cursor);
    output += input.slice(cursor, start);
    const end = input.indexOf("-->", start + 4);
    if (end < 0) return output;
    cursor = end + 3;
  }
  return output;
}

function unwrapCdataLinear(input: string): string {
  const lower = input.toLowerCase();
  let cursor = 0;
  let output = "";
  while (cursor < input.length) {
    const start = lower.indexOf("<![cdata[", cursor);
    if (start < 0) return output + input.slice(cursor);
    output += input.slice(cursor, start);
    const end = lower.indexOf("]]>", start + 9);
    if (end < 0) return output + input.slice(start + 9);
    output += input.slice(start + 9, end);
    cursor = end + 3;
  }
  return output;
}

export function unwrapEscapedFeedHtml(raw: string): string {
  const limited = String(raw ?? "").slice(0, MAX_HTML_INPUT);
  let value = unwrapCdataLinear(limited);
  if (!STRUCTURAL_TAGS.test(value) && ESCAPED_STRUCTURAL_TAGS.test(value)) {
    value = value
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&quot;/gi, '"')
      .replace(/&apos;/gi, "'")
      .replace(/&#39;/gi, "'")
      .replace(/&#x27;/gi, "'")
      // Keep this last so &amp;lt; remains &lt; after one XML layer.
      .replace(/&amp;/gi, "&");
  }
  return value;
}

function valueString(value: unknown): string {
  return String(
    (value as { "#text"?: string } | null | undefined)?.["#text"] ??
      value ??
      "",
  );
}

function stripKnownTags(
  value: string,
  replacement?: (tag: string, name: string) => string,
): string {
  return value.replace(
    /<\/?([A-Za-z][\w:-]*)(?:\s[^<>]*?)?\s*\/?>/g,
    (full, rawName: string) => {
      const name = rawName.toLowerCase();
      if (!KNOWN_HTML_TAGS.has(name)) return full;
      return replacement ? replacement(full, name) : "";
    },
  );
}

const BLOCK_TAGS = new Set([
  "p",
  "div",
  "section",
  "article",
  "figure",
  "main",
  "aside",
  "header",
  "footer",
  "details",
  "summary",
  "dl",
  "dt",
  "dd",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "blockquote",
  "li",
  "tr",
  "table",
  "thead",
  "tbody",
  "tfoot",
  "td",
  "th",
  "caption",
]);

export function htmlToPlainText(value: unknown): string {
  const limited = String(value ?? "").slice(0, MAX_HTML_INPUT);
  let raw = unwrapEscapedFeedHtml(limited);
  raw = stripCommentsLinear(raw);
  raw = replacePairedTagBlocks(
    raw,
    ["script", "style", "noscript", "svg", "template", "head"],
    () => " ",
    new Set(["script", "style", "noscript", "svg", "template", "head"]),
  );
  raw = stripKnownTags(raw, (_tag, name) =>
    BLOCK_TAGS.has(name) || name === "br" || name === "hr" ? " " : "",
  );
  return decodeHtmlEntities(raw).replace(/\s+/g, " ").trim();
}

function attrs(raw: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const match of raw.matchAll(
    /\s([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g,
  ))
    out.set(
      match[1]!.toLowerCase(),
      decodeHtmlEntities(match[2] ?? match[3] ?? match[4] ?? ""),
    );
  return out;
}

function safePublicUrl(
  raw: string | undefined,
  baseUrl?: string,
): string | null {
  if (!raw) return null;
  const value = raw.trim();
  if (!value) return null;
  try {
    const href = assertPublicUrl(value, baseUrl);
    return parseStrictPublicHttpsUrl(href)?.href ?? null;
  } catch {
    const parsed = baseUrl
      ? resolveStrictPublicHttpsUrl(value, baseUrl)
      : parseStrictPublicHttpsUrl(value);
    return parsed?.href ?? null;
  }
}

function escapeImageUrl(url: string): string {
  return url.replaceAll("(", "%28").replaceAll(")", "%29");
}

function imageUrl(tag: string, baseUrl?: string): string | null {
  const map = attrs(tag);
  if (
    ["width", "height"].some((key) =>
      /^(?:0|1|2)(?:px)?$/i.test(map.get(key) ?? ""),
    )
  )
    return null;
  const candidates = [
    "data-src",
    "data-original",
    "data-lazy-src",
    "data-actualsrc",
    "src",
  ];
  for (const key of candidates) {
    const candidate = map.get(key);
    const url = safePublicUrl(candidate, baseUrl);
    if (
      !url ||
      /open\.substack\.com\/pub\/.*\/open|pixel|beacon|1x1|spacer\.gif/i.test(
        url,
      )
    )
      continue;
    return escapeImageUrl(url);
  }
  const sets = [map.get("srcset"), map.get("data-srcset")].filter(
    Boolean,
  ) as string[];
  let best: string | null = null;
  let score = 0;
  for (const set of sets) {
    for (const match of set.matchAll(
      /(?:^|,\s*)(\S+?)(?:\s+([\d.]+)[wx])?(?=,\s|$)/g,
    )) {
      const url = safePublicUrl(match[1], baseUrl);
      const resolution = Number(match[2] ?? 1);
      if (
        url &&
        resolution >= score &&
        !/open\.substack\.com\/pub\/.*\/open|pixel|beacon|1x1|spacer\.gif/i.test(
          url,
        )
      ) {
        best = escapeImageUrl(url);
        score = resolution;
      }
    }
  }
  return best;
}

function inlineMarkupToMarkdown(raw: string, baseUrl?: string): string {
  let value = raw.replace(/<br\b[^>]*\/?\s*>/gi, "\n").replace(/<\/?(?:p|div)\b[^>]*>/gi, " ");
  value = replacePairedTagBlocks(value, ["strong", "b"], (_full, _tag, _opener, inner) => `**${inner}**`);
  value = replacePairedTagBlocks(value, ["em", "i"], (_full, _tag, _opener, inner) => `_${inner}_`);
  value = replacePairedTagBlocks(value, ["del", "s"], (_full, _tag, _opener, inner) => `~~${inner}~~`);
  value = replacePairedTagBlocks(value, ["a"], (_full, _tag, opener, inner) => {
    const href = safePublicUrl(attrs(opener).get("href"), baseUrl);
    const text = inlineMarkupToMarkdown(inner, baseUrl);
    return href ? `[${text}](${href})` : text;
  });
  value = stripKnownTags(value);
  return decodeHtmlEntities(value).replace(/\s+/g, " ").trim();
}

function videoLink(
  tag: string,
  attrText: string,
  inner: string,
  baseUrl?: string,
): string | null {
  const map = attrs(attrText);
  const lowerTag = tag.toLowerCase();
  let url: string | null = null;
  if (lowerTag === "lite-youtube") {
    const id = map.get("videoid") ?? "";
    if (/^[\w-]{6,20}$/.test(id))
      url = safePublicUrl(`https://www.youtube.com/watch?v=${id}`);
  } else if (lowerTag === "lite-vimeo") {
    const id = map.get("videoid") ?? "";
    if (/^\d{6,20}$/.test(id)) url = safePublicUrl(`https://vimeo.com/${id}`);
  } else {
    const src =
      map.get("src") ||
      (lowerTag === "video"
        ? attrs(inner.match(/<source\b([^>]*)>/i)?.[1] ?? "").get("src")
        : undefined);
    const direct = safePublicUrl(src, baseUrl);
    if (!direct) return null;
    const parsed = parseStrictPublicHttpsUrl(direct);
    if (!parsed) return null;
    const host = parsed.hostname.replace(/^www\./i, "").toLowerCase();
    const embed = parsed.pathname.match(/^\/embed\/([\w-]+)\/?$/i)?.[1];
    const vimeo = parsed.pathname.match(/^\/video\/(\d+)\/?$/i)?.[1];
    if (lowerTag === "video") url = direct;
    else if (
      embed &&
      /^(?:youtube|youtube-nocookie)\.com$/.test(host) &&
      /^[\w-]{6,20}$/.test(embed)
    )
      url = safePublicUrl(`https://www.youtube.com/watch?v=${embed}`);
    else if (host === "loom.com" && embed)
      url = safePublicUrl(`https://www.loom.com/share/${embed}`);
    else if (host === "player.vimeo.com" && vimeo)
      url = safePublicUrl(`https://vimeo.com/${vimeo}`);
    else if (
      host === "player.bilibili.com" &&
      parsed.pathname === "/player.html"
    ) {
      const bvid = parsed.searchParams.get("bvid") ?? "";
      const aid = parsed.searchParams.get("aid") ?? "";
      const code = /^BV\w+$/i.test(bvid)
        ? bvid
        : /^\d+$/.test(aid)
          ? `av${aid}`
          : "";
      if (code) url = safePublicUrl(`https://www.bilibili.com/video/${code}`);
    }
  }
  return url ? `\n\n[▶ Video](${url})\n\n` : null;
}

function codeText(raw: string): string {
  return decodeHtmlEntities(
    stripKnownTags(raw.replace(/<br\b[^>]*\/?\s*>/gi, "\n")),
  );
}

function codeSpan(value: string): string {
  if (!value.includes("`")) return "`" + value + "`";
  return " ``" + value + " `` ";
}

function convertTable(table: string, baseUrl?: string): string {
  const rows: { raw: string; cells: { header: boolean; raw: string; text: string }[] }[] = [];
  replacePairedTagBlocks(table, ["tr"], (_full, _tag, _opener, rowRaw) => {
    const cells: { header: boolean; raw: string; text: string }[] = [];
    replacePairedTagBlocks(rowRaw, ["td", "th"], (_cell, tag, _cellOpener, cellRaw) => {
      cells.push({
        header: tag === "th",
        raw: cellRaw,
        text: inlineMarkupToMarkdown(cellRaw, baseUrl)
          .replace(/\|/g, "\\|")
          .trim(),
      });
      return "";
    });
    rows.push({ raw: rowRaw, cells });
    return "";
  });
  const hasHeader = rows.some((row) => row.cells.some((cell) => cell.header));
  if (!hasHeader && rows.every((row) => row.cells.length <= 1))
    return rows
      .flatMap((row) =>
        row.cells.map((cell) =>
          inlineMarkupToMarkdown(
            cell.raw
              .replace(/<br\b[^>]*\/?\s*>/gi, "\n")
              .replace(/<\/?(?:p|div)\b[^>]*>/gi, "\u0000"),
            baseUrl,
          ).replace(/\u0000/g, "\n\n"),
        ),
      )
      .filter(Boolean)
      .join("\n\n");
  const width = Math.max(1, ...rows.map((row) => row.cells.length));
  const normalized = rows.map((row) =>
    Array.from({ length: width }, (_, i) => row.cells[i]?.text ?? ""),
  );
  const header =
    normalized.shift() ??
    Array.from({ length: width }, (_, i) => `Col ${i + 1}`);
  const line = (cells: string[]) => `| ${cells.join(" | ")} |`;
  return [
    line(header),
    line(header.map(() => "---")),
    ...normalized.map(line),
  ].join("\n");
}

function protectMarkdownCode(raw: string): {
  value: string;
  restore: (value: string) => string;
} {
  const fenced: string[] = [];
  let value = raw.replace(
    /(?:^|\n)(```|~~~)[\s\S]*?(?:\n\1(?=\n|$)|$)/g,
    (match) => {
      const leading = match.startsWith("\n") ? "\n" : "";
      fenced.push(match.slice(leading.length));
      return leading + `@@MERIDIANFENCE${fenced.length - 1}@@`;
    },
  );
  const inline: string[] = [];
  const runs: Array<{ start: number; end: number; length: number }> = [];
  for (let i = 0; i < value.length; ) {
    if (value[i] !== "`") {
      i++;
      continue;
    }
    const start = i;
    while (i < value.length && value[i] === "`") i++;
    runs.push({ start, end: i, length: i - start });
  }
  const closing = new Map<number, number>();
  const pending = new Map<number, number>();
  for (const run of runs) {
    const open = pending.get(run.length);
    if (open === undefined) pending.set(run.length, run.start);
    else {
      closing.set(open, run.end);
      pending.delete(run.length);
    }
  }
  let rebuilt = "";
  let cursor = 0;
  for (const run of runs) {
    if (run.start < cursor) continue;
    const end = closing.get(run.start);
    if (end === undefined) continue;
    rebuilt += value.slice(cursor, run.start);
    const match = value.slice(run.start, end);
    inline.push(match);
    rebuilt += `@@MERIDIANINLINE${inline.length - 1}@@`;
    cursor = end;
  }
  value = rebuilt + value.slice(cursor);
  return {
    value,
    restore(next) {
      return next
        .replace(
          /@@MERIDIANINLINE(\d+)@@/g,
          (_full, n) => inline[Number(n)] ?? "",
        )
        .replace(
          /@@MERIDIANFENCE(\d+)@@/g,
          (_full, n) => fenced[Number(n)] ?? "",
        );
    },
  };
}

export function htmlToMarkdown(value: unknown, baseUrl?: string): string {
  const limited = valueString(value).slice(0, MAX_HTML_INPUT);
  const protectedMarkdown = protectMarkdownCode(
    unwrapEscapedFeedHtml(limited),
  );
  let raw = stripCommentsLinear(protectedMarkdown.value);
  raw = replacePairedTagBlocks(
    raw,
    ["script", "style", "noscript", "svg", "form", "button", "input", "select", "textarea", "template", "head"],
    () => "",
    new Set(["script", "style", "noscript", "svg", "form", "button", "input", "select", "textarea", "template", "head"]),
  );

  const preBlocks: string[] = [];
  raw = replacePairedTagBlocks(raw, ["pre"], (_full, _tag, opener, inner) => {
    let codeInner: string | undefined;
    let codeOpener = "";
    const withoutCode = replacePairedTagBlocks(inner, ["code"], (_code, _name, codeOpen, codeBody) => {
      codeOpener = codeOpen;
      codeInner = codeBody;
      return "";
    });
    const className = attrs(opener).get("class") ?? (codeInner !== undefined ? attrs(codeOpener).get("class") ?? "" : "");
    const language = className.match(/(?:^|\s)language-([\w+-]+)/i)?.[1];
    const text = codeText(codeInner !== undefined ? codeInner : withoutCode)
      .replace(/\r\n?/g, "\n")
      .replace(/^\n|\n$/g, "");
    preBlocks.push(`\`\`\`${language ?? ""}\n${text}\n\`\`\``);
    return `@@MERIDIANPRE${preBlocks.length - 1}@@`;
  });
  const inlineCodes: string[] = [];
  raw = replacePairedTagBlocks(raw, ["code"], (_full, _tag, _opener, inner) => {
    inlineCodes.push(codeSpan(codeText(inner)));
    return `@@MERIDIANCODE${inlineCodes.length - 1}@@`;
  });

  raw = raw.replace(
    /<(lite-youtube|lite-vimeo|iframe|video)\b([^>]*?)\/\s*>/gi,
    (full, tag: string, attrText: string) =>
      videoLink(tag, attrText, full, baseUrl) ?? "",
  );
  raw = replacePairedTagBlocks(raw, ["lite-youtube", "lite-vimeo"], (full, tag, opener) =>
    videoLink(tag, opener, full, baseUrl) ?? "",
  );
  raw = replacePairedTagBlocks(raw, ["iframe", "video"], (full, tag, opener) =>
    videoLink(tag, opener, full, baseUrl) ?? "",
    new Set(["iframe", "video"]),
  );
  raw = replacePairedTagBlocks(raw, ["table"], (full) => convertTable(full, baseUrl));

  raw = replacePairedTagBlocks(raw, ["a"], (_full, _tag, opener, inner) => {
    const img = inner.match(/<img\b[^>]*>/i)?.[0];
    if (!img) return inner;
    const src = imageUrl(img, baseUrl);
    if (!src) return "";
    const alt = decodeHtmlEntities(attrs(img).get("alt") ?? "").replace(
      /[\[\]\\\r\n]/g,
      "",
    );
    const href = safePublicUrl(attrs(opener).get("href"), baseUrl);
    const markdown = `![${alt}](${src})`;
    return href ? `\n\n[${markdown}](${href})\n\n` : `\n\n${markdown}\n\n`;
  });
  raw = raw.replace(/<img\b[^>]*>/gi, (tag) => {
    const src = imageUrl(tag, baseUrl);
    if (!src) return "";
    const alt = decodeHtmlEntities(attrs(tag).get("alt") ?? "").replace(
      /[\[\]\\\r\n]/g,
      "",
    );
    return `\n\n![${alt}](${src})\n\n`;
  });

  raw = replacePairedTagBlocks(raw, ["a"], (_full, _tag, opener, inner) => {
    const href = safePublicUrl(decodeHtmlEntities(attrs(opener).get("href") ?? ""), baseUrl);
    const text = inlineMarkupToMarkdown(inner, baseUrl);
    return href ? `[${text}](${href})` : text;
  });

  raw = replacePairedTagBlocks(raw, ["h1", "h2", "h3", "h4", "h5", "h6"], (_full, tag, _opener, inner) =>
    `\n\n${"#".repeat(Number(tag.slice(1)))} ${inlineMarkupToMarkdown(inner, baseUrl)}\n\n`,
  );
  raw = replacePairedTagBlocks(raw, ["blockquote"], (_full, _tag, _opener, inner) =>
    `\n\n${inlineMarkupToMarkdown(inner, baseUrl).split("\n").map((line) => `> ${line}`).join("\n")}\n\n`,
  );
  raw = replacePairedTagBlocks(raw, ["ol", "ul"], (_full, tag, _opener, inner) => {
    let n = 0;
    const body = replacePairedTagBlocks(inner, ["li"], (_li, _name, _liOpen, item) =>
      `${tag === "ol" ? ++n + ". " : "- "}${inlineMarkupToMarkdown(item, baseUrl)}\n`,
    );
    return `\n\n${body.trim()}\n\n`;
  });
  raw = replacePairedTagBlocks(raw, ["strong", "b"], (_full, _tag, _opener, inner) => `**${inner}**`);
  raw = replacePairedTagBlocks(raw, ["em", "i"], (_full, _tag, _opener, inner) => `_${inner}_`);
  raw = replacePairedTagBlocks(raw, ["del", "s"], (_full, _tag, _opener, inner) => `~~${inner}~~`);
  raw = replacePairedTagBlocks(raw, ["figcaption"], (_full, _tag, _opener, inner) => `\n\n${inner}\n\n`);
  raw = raw
    .replace(/<hr\b[^>]*\/?>/gi, "\n\n---\n\n")
    .replace(/<br\b[^>]*\/?>/gi, "\n")
    .replace(
      /<\/?(?:p|div|section|article|figure|main|aside|header|footer|details|summary|dl|dt|dd)\b[^>]*>/gi,
      "\n\n",
    );

  raw = stripKnownTags(raw);
  raw = decodeHtmlEntities(raw);
  raw = raw
    .replace(/@@MERIDIANPRE(\d+)@@/g, (_full, n) => preBlocks[Number(n)] ?? "")
    .replace(
      /@@MERIDIANCODE(\d+)@@/g,
      (_full, n) => inlineCodes[Number(n)] ?? "",
    );
  return protectedMarkdown
    .restore(raw)
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const RAW_HTML_TAG =
  /<\/?(?:table|tbody|thead|tfoot|tr|td|th|p|div|span|a|img|ul|ol|li|h[1-6]|blockquote|pre|code|br|hr|strong|em|b|i|figure|figcaption|section|article|details|summary)\b/i;
const ENTITY_HTML_TAG =
  /&lt;\/?(?:p|div|a|img|table|h[1-6]|ul|ol|li|blockquote|pre|code)\b/i;
const UNDECODED_ENTITY =
  /&(?:#\d+|#x[0-9a-fA-F]+|nbsp|amp|lt|gt|quot|apos|mdash|ndash|hellip|lsquo|rsquo|ldquo|rdquo|bull|middot|copy);/i;

function proseOnly(value: string): string {
  return protectMarkdownCode(value.slice(0, MAX_HTML_INPUT)).value;
}

function needsRepair(value: unknown): boolean {
  const text = proseOnly(String(value ?? ""));
  return (
    RAW_HTML_TAG.test(text) ||
    ENTITY_HTML_TAG.test(text) ||
    UNDECODED_ENTITY.test(text)
  );
}

export function repairCachedItemHtml(item: Item): {
  item: Item;
  changed: boolean;
} {
  if (item.sample) return { item, changed: false };
  let changed = false;
  const next: Item = { ...item };
  if (needsRepair(item.title)) {
    next.title = htmlToPlainText(item.title);
    changed ||= next.title !== item.title;
  }
  if (item.author && needsRepair(item.author)) {
    next.author = htmlToPlainText(item.author);
    changed ||= next.author !== item.author;
  }
  if (item.summaryText && needsRepair(item.summaryText)) {
    next.summaryText = extract(htmlToPlainText(item.summaryText), 1);
    changed ||= next.summaryText !== item.summaryText;
  }
  if (item.contentMd && needsRepair(item.contentMd)) {
    next.contentMd = htmlToMarkdown(item.contentMd, item.url);
    changed ||= next.contentMd !== item.contentMd;
  }
  return { item: next, changed };
}

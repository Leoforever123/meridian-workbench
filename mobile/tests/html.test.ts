import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import {
  decodeHtmlEntities,
  htmlToMarkdown,
  htmlToPlainText,
  repairCachedItemHtml,
} from "../src/html";
import { Store, type SQL } from "../src/db/store";
import type { Item } from "../src/model";

test("decodes safe HTML entities and preserves technical angle-bracket tokens", () => {
  assert.equal(decodeHtmlEntities("A&nbsp;&amp; &#x1F600; &#160;"), "A & 😀  ");
  assert.equal(
    decodeHtmlEntities("&#0; &#xD800; &#x110000;"),
    "&#0; &#xD800; &#x110000;",
  );
  assert.equal(
    htmlToPlainText(
      "The <datasette-lite> Web Component and GenericRepository<T>",
    ),
    "The <datasette-lite> Web Component and GenericRepository<T>",
  );
});

test("unwraps Atom entity HTML once and keeps escaped code-like angle brackets intact", () => {
  const raw =
    "&lt;p&gt;Hello &lt;strong&gt;world&lt;/strong&gt; &amp;lt;T&amp;gt; &amp;#x27;quote&amp;#x27;&lt;/p&gt;";
  const markdown = htmlToMarkdown(raw, "https://example.com/posts/one");
  assert.equal(markdown, "Hello **world** <T> 'quote'");
  assert.doesNotMatch(markdown, /<\/?p>/i);
});

test("converts headerless multi-column and single-column tables to readable Markdown", () => {
  const table =
    "<table><tbody><tr><td><p><strong>If you...</strong></p></td><td><p><strong>Do this</strong></p></td></tr><tr><td>Keep cells readable</td><td>Wrap long sentences</td></tr></tbody></table>";
  assert.equal(
    htmlToMarkdown(table, "https://example.com/posts/one"),
    "| **If you...** | **Do this** |\n| --- | --- |\n| Keep cells readable | Wrap long sentences |",
  );
  assert.equal(
    htmlToMarkdown(
      "<table><tr><td><p>First</p><p>Second</p></td></tr></table>",
    ),
    "First\n\nSecond",
  );
});

test("Store v3 migration repairs cached HTML and rebuilds FTS", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE items(id TEXT PRIMARY KEY,url TEXT NOT NULL,data TEXT NOT NULL,remote TEXT UNIQUE);
    CREATE VIRTUAL TABLE items_fts USING fts5(id UNINDEXED,title,body,tokenize='unicode61');
    PRAGMA user_version=2;`);
  const item: Item = {
    id: "legacy",
    url: "https://example.com/legacy",
    title: "<p>Legacy title</p>",
    medium: "article",
    revision: 1,
    publishedAt: new Date().toISOString(),
    author: "<b>Author</b>",
    summaryText: "&lt;p&gt;Summary&lt;/p&gt;",
    contentMd:
      "<table><tbody><tr><td><p><strong>Legacy body</strong></p></td><td>Second</td></tr></tbody></table>",
  };
  db.prepare("INSERT INTO items VALUES(?,?,?,?)").run(
    item.id,
    item.url,
    JSON.stringify(item),
    null,
  );
  db.prepare("INSERT INTO items_fts VALUES(?,?,?)").run(
    item.id,
    "Legacy title",
    "raw",
  );
  const sql: SQL = {
    execSync: (s) => db.exec(s),
    runSync: (s, ...args) => db.prepare(s).run(...args),
    getFirstSync: <T>(s: string, ...args: (number | string | null)[]) =>
      (db.prepare(s).get(...args) as T) ?? null,
    getAllSync: <T>(s: string, ...args: (number | string | null)[]) =>
      db.prepare(s).all(...args) as T[],
    withTransactionSync: (fn) => {
      db.exec("BEGIN");
      try {
        fn();
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
  const store = new Store(sql, randomUUID);
  assert.equal(
    (db.prepare("PRAGMA user_version").get() as { user_version: number })
      .user_version,
    3,
  );
  const healed = store.get("legacy")!;
  assert.equal(healed.title, "Legacy title");
  assert.equal(healed.author, "Author");
  assert.match(healed.contentMd ?? "", /^\| \*\*Legacy body\*\* \| Second \|/);
  assert.equal(store.search("Legacy body")[0]?.id, "legacy");
});

test("repairCachedItemHtml leaves samples and valid Markdown alone", () => {
  const valid: Item = {
    id: "valid",
    url: "https://example.com/valid",
    title: "GenericRepository<T>",
    medium: "article",
    revision: 1,
    publishedAt: new Date().toISOString(),
    summaryText: "A clean summary",
    contentMd: "# Heading\n\n`<table>`",
    sample: false,
  };
  assert.equal(repairCachedItemHtml(valid).changed, false);
  assert.equal(
    repairCachedItemHtml({ ...valid, sample: true, title: "<p>Sample</p>" })
      .changed,
    false,
  );
});

test("Reader math tokenization ignores currency and protects code spans", async () => {
  const { tokenizeReaderMath } = await import("../src/readerMath");
  const calls: Array<{ tex: string; display: boolean }> = [];
  const tokenized = tokenizeReaderMath(
    "costs $10 and $20 today, `$PATH`, and $P(\\text{retry}) = 1 - p$",
    (tex, display) => {
      calls.push({ tex, display });
      return `<math>${tex}</math>`;
    },
  );
  assert.deepEqual(calls, [
    { tex: "P(\\text{retry}) = 1 - p", display: false },
  ]);
  const html = tokenized.restore(tokenized.markdown, (text) =>
    text.replaceAll("<", "&lt;"),
  );
  assert.match(html, /costs \$10 and \$20 today/);
  assert.match(html, /<code>\$PATH<\/code>/);
  assert.match(html, /<math>P\(\\text\{retry\}\) = 1 - p<\/math>/);
});

test("putItem heals raw HTML arriving from Desktop before indexing", () => {
  const db = new DatabaseSync(":memory:");
  const sql: SQL = {
    execSync: (s) => db.exec(s),
    runSync: (s, ...args) => db.prepare(s).run(...args),
    getFirstSync: <T>(s: string, ...args: (number | string | null)[]) =>
      (db.prepare(s).get(...args) as T) ?? null,
    getAllSync: <T>(s: string, ...args: (number | string | null)[]) =>
      db.prepare(s).all(...args) as T[],
    withTransactionSync: (fn) => {
      db.exec("BEGIN");
      try {
        fn();
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
  const store = new Store(sql, randomUUID);
  store.putItem({
    id: "incoming",
    url: "https://example.com/incoming",
    title: "<p>Incoming</p>",
    medium: "article",
    revision: 1,
    publishedAt: new Date().toISOString(),
    summaryText: "<p>Incoming summary</p>",
    contentMd: "<p>Incoming body</p>",
  });
  assert.equal(store.get("incoming")?.title, "Incoming");
  assert.equal(store.get("incoming")?.contentMd, "Incoming body");
  assert.equal(store.search("Incoming body")[0]?.id, "incoming");
});

test("pathological HTML and inline backticks stay linear under the audit budget", async () => {
  const { performance } = await import("node:perf_hooks");
  for (const opener of ["<script>", "<iframe src=\"https://example.com\">"]) {
    const input = opener.repeat(2_500);
    const started = performance.now();
    htmlToMarkdown(input);
    assert.ok(performance.now() - started < 120, `${opener} scan exceeded 120ms`);
  }
  for (const [label, input] of [
    ["unclosed tr", `<table>${"<tr>".repeat(2_500)}</table>`],
    ["unclosed td", `<table><tr>${"<td>".repeat(2_500)}</tr></table>`],
    ["unclosed a", `<p>${'<a href="https://example.com">'.repeat(2_500)}</p>`],
  ] as const) {
    const started = performance.now();
    htmlToMarkdown(input);
    assert.ok(performance.now() - started < 120, `${label} scan exceeded 120ms`);
  }
  const cdata = "<![CDATA[".repeat(2_500);
  const cdataStarted = performance.now();
  htmlToMarkdown(cdata);
  assert.ok(performance.now() - cdataStarted < 120, "CDATA scan exceeded 120ms");

  const { tokenizeReaderMath } = await import("../src/readerMath");
  const tickStarted = performance.now();
  tokenizeReaderMath("`".repeat(4_000), () => "");
  assert.ok(performance.now() - tickStarted < 120, "backtick scan exceeded 120ms");
});

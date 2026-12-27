import { describe, expect, it } from "vitest";
import {
  purifyHtmlToMarkdown,
  stripHtmlToPlainText,
} from "../src/core/pipelines/markdown.js";

describe("HTML entity and table hardening", () => {
  it("promotes headerless data tables and unwraps cell paragraphs", () => {
    const html =
      "<table><tbody><tr><td><p><strong>If you...</strong></p></td><td><p><strong>Do this</strong></p></td></tr><tr><td><p>Keep cells readable</p></td><td><p>Wrap long sentences</p></td></tr></tbody></table>";
    expect(
      purifyHtmlToMarkdown(html, "https://example.com/posts/table").markdown,
    ).toBe(
      "| **If you...** | **Do this** |\n| --- | --- |\n| Keep cells readable | Wrap long sentences |",
    );
  });

  it("keeps technical angle-bracket identifiers in plain text", () => {
    expect(
      stripHtmlToPlainText(
        "The <datasette-lite> Web Component and GenericRepository<T> <request-id>",
      ),
    ).toBe(
      "The <datasette-lite> Web Component and GenericRepository<T> <request-id>",
    );
  });
});

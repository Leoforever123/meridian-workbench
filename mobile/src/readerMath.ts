export type MathRender = (tex: string, displayMode: boolean) => string;

function fencedCodeHtml(source: string, escapeHtml: (value: string) => string): string {
  const match = source.match(/^(```|~~~)([^\n]*)\n([\s\S]*?)(?:\n\1\s*)?$/);
  if (!match) return '<pre><code>' + escapeHtml(source) + '</code></pre>';
  const language = match[2]!.trim().split(/\s+/, 1)[0];
  const className = language ? ` class="language-${escapeHtml(language)}"` : '';
  return `<pre><code${className}>${escapeHtml(match[3] ?? '')}</code></pre>`;
}

type BacktickRun = { start: number; end: number; length: number };

function backtickRuns(source: string): BacktickRun[] {
  const runs: BacktickRun[] = [];
  for (let i = 0; i < source.length; ) {
    if (source[i] !== "`") {
      i++;
      continue;
    }
    const start = i;
    while (i < source.length && source[i] === "`") i++;
    runs.push({ start, end: i, length: i - start });
  }
  return runs;
}

function protectInlineCode(source: string, protectedInline: string[]): string {
  const runs = backtickRuns(source);
  const pending = new Map<number, BacktickRun>();
  const closing = new Map<number, BacktickRun>();
  for (const run of runs) {
    const open = pending.get(run.length);
    if (!open) pending.set(run.length, run);
    else {
      closing.set(open.start, run);
      pending.delete(run.length);
    }
  }
  let output = "";
  let cursor = 0;
  for (const run of runs) {
    if (run.start < cursor) continue;
    const end = closing.get(run.start);
    if (!end) continue;
    output += source.slice(cursor, run.start);
    protectedInline.push(source.slice(run.start, end.end));
    output += `MERIDIANINLINECODE${protectedInline.length - 1}END`;
    cursor = end.end;
  }
  return output + source.slice(cursor);
}

function inlineCodeText(source: string): string | null {
  const runs = backtickRuns(source);
  if (runs.length < 2) return null;
  const first = runs[0]!;
  for (let i = 1; i < runs.length; i++) {
    const candidate = runs[i]!;
    if (candidate.length === first.length)
      return source.slice(first.end, candidate.start);
  }
  return null;
}

export function tokenizeReaderMath(raw: string, renderMath: MathRender) {
  const protectedCode: string[] = [];
  let markdown = raw.replace(
    /(?:^|\n)(```|~~~)[\s\S]*?(?:\n\1(?=\n|$)|$)/g,
    (match) => {
      const leading = match.startsWith("\n") ? "\n" : "";
      protectedCode.push(match.slice(leading.length));
      return `${leading}\n\nMERIDIANCODEBLOCK${protectedCode.length - 1}END\n\n`;
    },
  );
  const protectedInline: string[] = [];
  markdown = protectInlineCode(markdown, protectedInline);
  const formulas: string[] = [];
  const formula = (tex: string, displayMode: boolean) => {
    const i = formulas.push(renderMath(tex, displayMode));
    return "MERIDIANFORMULA" + i + "END";
  };
  markdown = markdown.replace(/\$\$([\s\S]+?)\$\$/g, (_full, tex: string) =>
    formula(tex, true),
  );
  markdown = markdown.replace(/\$([^$\n]+)\$/g, (full, tex: string) => {
    if (!tex || /^\s|\s$/.test(tex) || /^\d[\d,.]*(?:\s+[a-zA-Z]|$)/.test(tex))
      return full;
    return formula(tex, false);
  });
  return {
    markdown,
    formulas,
    protectedInline,
    protectedCode,
    restore(markedHtml: string, escapeHtml: (value: string) => string) {
      return markedHtml
        .replace(
          /MERIDIANFORMULA(\d+)END/g,
          (_full, n) => formulas[Number(n) - 1] || "",
        )
        .replace(/MERIDIANINLINECODE(\d+)END/g, (_full, n) => {
          const source = protectedInline[Number(n)] || "";
          const content = inlineCodeText(source);
          return content !== null
            ? "<code>" + escapeHtml(content) + "</code>"
            : escapeHtml(source);
        })
        .replace(/MERIDIANCODEBLOCK(\d+)END/g, (_full, n) => {
          const code = protectedCode[Number(n)] || "";
          return fencedCodeHtml(code, escapeHtml);
        })
        .replace(/<p>\s*(<pre>[\s\S]*?<\/pre>)\s*<\/p>/g, "$1");
    },
  };
}

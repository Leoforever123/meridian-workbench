// Some newsletter exports put blank lines inside an image link, splitting it
// into three paragraphs. Repair saved Markdown before splitting it into blocks.
export function normalizeLinkedImages(markdown: string): string {
  return markdown.replace(
    /\[\s*\n[ \t]*(!\[[^\]\n]*\]\([^)\n]+\))\s*\n[ \t]*\]\(([^)\n]+)\)/g,
    '[$1]($2)'
  );
}

export function buildMarkdownLink(
  fileName: string,
  fileUri: string,
  isImage: boolean,
  insertImageAsEmbed: boolean,
  defaultImageWidth: number,
  imageWidth?: number
): string {
  if (isImage && insertImageAsEmbed) {
    const shouldConstrain =
      Number.isFinite(defaultImageWidth) &&
      defaultImageWidth > 0 &&
      Number.isFinite(imageWidth) &&
      (imageWidth as number) > defaultImageWidth;
    const width = shouldConstrain ? String(Math.floor(defaultImageWidth)) : "";
    return `![${width}](${fileUri})`;
  }
  return `[${fileName}](${fileUri})`;
}

export function extractFileUris(markdown: string): string[] {
  // pathToFileUri() (node:url pathToFileURL) does not escape parentheses, so a file
  // name such as "foo(1).pdf" puts one level of balanced parentheses inside the link
  // destination. Allow one nested level, or the match stops at the first ")".
  const matches = markdown.match(/\((file:\/\/\/(?:[^()\s]|\([^()\s]*\))+)\)/g) ?? [];
  return matches.map((m) => m.slice(1, -1));
}

export interface LinkReplacementRange {
  start: number;
  end: number;
}

/**
 * When the cursor or selection is inside an existing `[text](file:///...)` link, return
 * that link's range in the line. A plain replaceSelection would put the new link inside
 * the old destination, producing `[a](file:///[a](file:///new))`; callers should replace
 * the whole range instead. Single line only; an unclosed destination also matches.
 */
export function findEnclosingFileLink(line: string, fromCh: number, toCh: number): LinkReplacementRange | null {
  const before = line.slice(0, fromCh);
  const after = line.slice(toCh);
  // Case 1: the cursor is inside the destination (file:///...).
  const inDest = before.match(/!?\[[^\]\n]*\]\(file:[^()\s]*(?:\([^()\s]*\)[^()\s]*)*$/);
  if (inDest) {
    const tail = after.match(/^(?:[^()\s]|\([^()\s]*\))*\)/);
    return { start: inDest.index ?? 0, end: toCh + (tail ? tail[0].length : 0) };
  }
  // Case 2: the cursor is inside the link text [...] followed by a file:// destination.
  const inText = before.match(/!?\[[^\]\n]*$/);
  if (inText) {
    const tail = after.match(/^[^\]\n]*\]\(file:(?:[^()\s]|\([^()\s]*\))*\)/);
    if (tail) return { start: inText.index ?? 0, end: toCh + tail[0].length };
  }
  return null;
}

/** Return the destination URI of the `[text](file:///...)` or `![w](file:///...)` link covering position ch. */
export function findFileUriAtPosition(line: string, ch: number): string | null {
  const re = /!?\[[^\]\n]*\]\((file:\/\/\/(?:[^()\s]|\([^()\s]*\))+)\)/g;
  for (const m of line.matchAll(re)) {
    const start = m.index ?? 0;
    if (ch >= start && ch <= start + m[0].length) return m[1];
  }
  return null;
}

/** File clipboard content that Finder can paste on macOS (NSFilenamesPboardType plist). */
export function buildFinderFilenamesPlist(paths: string[]): string {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
    '<plist version="1.0"><array>' +
    paths.map((p) => `<string>${esc(p)}</string>`).join("") +
    "</array></plist>"
  );
}

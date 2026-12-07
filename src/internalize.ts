import { execFile } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { formatTimestamp, sanitizeFilename, shortHashFromBuffer } from "./filename-utils";

/**
 * Move into vault: copy a note's file:/// external attachments into the attachment
 * folder of the vault that really contains the note, and rewrite the links to
 * ![[name]], which resolve by file name.
 *
 * Why a wikilink instead of a path: when a folder is shared into more than one vault
 * (for example through a symlink), the same attachment has a different path in each
 * vault, so any path form breaks somewhere. A unique file name resolves everywhere.
 */

export interface FileLinkMatch {
  full: string;
  isEmbed: boolean;
  label: string;
  uri: string;
}

const FILE_LINK_RE = /(!?)\[([^\]\n]*)\]\((file:\/\/\/(?:[^()\s]|\([^()\s]*\))+)\)/g;

export function findFileLinks(markdown: string): FileLinkMatch[] {
  const out: FileLinkMatch[] = [];
  for (const m of markdown.matchAll(FILE_LINK_RE)) {
    out.push({ full: m[0], isEmbed: m[1] === "!", label: m[2], uri: m[3] });
  }
  return out;
}

export function uriToLocalPath(uri: string): string | null {
  try {
    return fileURLToPath(uri);
  } catch {
    try {
      return decodeURIComponent(uri.replace(/^file:\/\//, ""));
    } catch {
      return null;
    }
  }
}

/** Canonical path for comparison: resolve symlinks and normalize to NFC (macOS file names may be NFD). */
export function canonicalPath(path: string): string {
  let p = path;
  try {
    if (existsSync(p)) p = realpathSync(p);
  } catch {
    // Keep the original value.
  }
  return p.normalize("NFC");
}

/**
 * New link: an image width (digits only) or a label without conflicting characters is
 * kept as a |alias. Inside a table row the alias pipe must be written as \| so it does
 * not split the cell.
 */
export function buildVaultLink(
  fileName: string,
  match: Pick<FileLinkMatch, "isEmbed" | "label">,
  inTable = false
): string {
  const label = match.label.trim();
  const keep = label && label !== fileName && !/[|[\]]/.test(label);
  const sep = inTable ? "\\|" : "|";
  return `${match.isEmbed ? "!" : ""}[[${fileName}${keep ? `${sep}${label}` : ""}]]`;
}

/** Fixed strings for rg: the file name as written, URI-encoded, and with only spaces encoded. */
export function referenceNeedles(paths: string[]): string[] {
  const set = new Set<string>();
  for (const p of paths) {
    const name = basename(p);
    for (const form of [name, name.normalize("NFD"), encodeURIComponent(name), name.replace(/ /g, "%20")]) {
      if (form) set.add(form);
    }
  }
  return [...set];
}

export function buildInternalName(originalName: string, content: Uint8Array, date: Date): string {
  const safe = sanitizeFilename(originalName);
  const ext = extname(safe);
  const base = safe.slice(0, Math.max(0, safe.length - ext.length));
  return `${formatTimestamp(date)}-${shortHashFromBuffer(content)}-${base}${ext}`;
}

/** Walk up from the note's real path to the folder containing .obsidian: the vault that really owns the note. */
export function findVaultRoot(realNotePath: string): string | null {
  let dir = dirname(realNotePath);
  while (true) {
    try {
      if (statSync(join(dir, ".obsidian")).isDirectory()) return dir;
    } catch {
      // Keep walking up.
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** Resolve the attachment root from that vault's app.json attachmentFolderPath (without date subfolders). */
export function resolveAttachmentRoot(vaultRoot: string, realNotePath: string): string {
  // Obsidian's default attachment location is the vault root ("/").
  let folder = "/";
  try {
    const appJson = JSON.parse(readFileSync(join(vaultRoot, ".obsidian", "app.json"), "utf8"));
    if (typeof appJson.attachmentFolderPath === "string") folder = appJson.attachmentFolderPath.trim();
  } catch {
    // Use the default.
  }
  if (folder === "./" || folder === ".") return dirname(realNotePath);
  if (folder.startsWith("./")) return join(dirname(realNotePath), folder.slice(2));
  if (!folder || folder === "/") return vaultRoot;
  return join(vaultRoot, folder);
}

const RG_CANDIDATES = ["/opt/homebrew/bin/rg", "/usr/local/bin/rg", "/usr/bin/rg"];

export function findRipgrep(configured: string): string | null {
  if (configured && existsSync(configured)) return configured;
  return RG_CANDIDATES.find((p) => existsSync(p)) ?? null;
}

/**
 * Find notes under roots that link to targets. rg first filters .md files by file name,
 * then each hit's file:/// links are compared by exact path. Returns
 * target (canonical) -> real paths of the linking notes. Output is still used when rg
 * exits with code 2 (broken symlinks and the like). Errors are thrown so the caller
 * can fall back to copying.
 */
export async function scanReferences(
  rgPath: string,
  roots: string[],
  targets: string[]
): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>(targets.map((t) => [t, []]));
  const liveRoots = roots.filter((r) => r && existsSync(r));
  if (!liveRoots.length || !targets.length) return result;

  const args = [
    "-l", "-F", "--no-ignore", "--follow", "--no-messages",
    "-g", "*.md", "-g", "!.trash", "-g", "!.obsidian", "-g", "!node_modules",
    ...referenceNeedles(targets).flatMap((n) => ["-e", n]),
    "--", ...liveRoots
  ];
  const stdout = await new Promise<string>((resolve, reject) => {
    execFile(rgPath, args, { maxBuffer: 256 * 1024 * 1024 }, (error, out) => {
      const code = (error as { code?: number } | null)?.code;
      if (!error || code === 1 || (code === 2 && out)) resolve(out ?? "");
      else reject(error);
    });
  });

  const seen = new Set<string>();
  for (const hit of stdout.split("\n").filter(Boolean)) {
    const real = canonicalPath(hit);
    if (seen.has(real)) continue;
    seen.add(real);
    let content: string;
    try {
      content = await readFile(hit, "utf8");
    } catch {
      continue;
    }
    for (const link of findFileLinks(content)) {
      const local = uriToLocalPath(link.uri);
      if (!local) continue;
      const refs = result.get(canonicalPath(local));
      if (refs && !refs.includes(real)) refs.push(real);
    }
  }
  return result;
}

/** A line that starts or ends with | is treated as a table row (including list continuations inside a cell). */
function isTableLine(markdown: string, offset: number): boolean {
  const start = markdown.lastIndexOf("\n", offset - 1) + 1;
  const endIdx = markdown.indexOf("\n", offset);
  const line = markdown.slice(start, endIdx === -1 ? markdown.length : endIdx).trim();
  return line.startsWith("|") || line.endsWith("|");
}

/** Replace file:/// links one by one; a null return from the callback keeps the link unchanged. */
export function rewriteFileLinks(
  markdown: string,
  replace: (match: FileLinkMatch, inTable: boolean) => string | null
): string {
  return markdown.replace(FILE_LINK_RE, (full, bang: string, label: string, uri: string, offset: number) => {
    return replace({ full, isEmbed: bang === "!", label, uri }, isTableLine(markdown, offset)) ?? full;
  });
}

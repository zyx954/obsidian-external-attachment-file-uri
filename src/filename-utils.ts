import { extname } from "node:path";
import { createHash } from "node:crypto";

const MAX_BASENAME_LENGTH = 120;

export function sanitizeFilename(originalName: string): string {
  const fallback = "file";
  const extension = extname(originalName || "");
  const rawBase = originalName.slice(0, Math.max(0, originalName.length - extension.length)) || fallback;

  let base = rawBase
    .replace(/[\/\\]/g, "-")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[<>:"|?*]/g, "-");

  if (!base) base = fallback;
  if (base.length > MAX_BASENAME_LENGTH) {
    base = base.slice(0, MAX_BASENAME_LENGTH).trim();
  }
  if (!base) base = fallback;

  return `${base}${extension}`;
}

export function shortHashFromBuffer(buffer: Uint8Array): string {
  return createHash("sha1").update(buffer).digest("hex").slice(0, 6);
}

export function formatTimestamp(date: Date): string {
  const y = date.getFullYear().toString().padStart(4, "0");
  const m = (date.getMonth() + 1).toString().padStart(2, "0");
  const d = date.getDate().toString().padStart(2, "0");
  const hh = date.getHours().toString().padStart(2, "0");
  const mm = date.getMinutes().toString().padStart(2, "0");
  const ss = date.getSeconds().toString().padStart(2, "0");
  return `${y}${m}${d}-${hh}${mm}${ss}`;
}

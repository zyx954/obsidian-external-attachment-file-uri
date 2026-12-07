import type { App } from "obsidian";
import { isSubPath } from "./path-utils";

export function isPathInsideVault(app: App, targetPath: string): boolean {
  const vaultPath = (app.vault.adapter as { getBasePath?: () => string }).getBasePath?.();
  if (!vaultPath) return false;
  return isSubPath(vaultPath, targetPath);
}

export function isImageLike(filename: string, mimeType?: string): boolean {
  const lower = filename.toLowerCase();
  if (mimeType?.startsWith("image/")) return true;
  return [".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg"].some((ext) => lower.endsWith(ext));
}

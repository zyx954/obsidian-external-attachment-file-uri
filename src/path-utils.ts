import { existsSync, realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

export function pathToFileUri(filePath: string): string {
  return pathToFileURL(filePath).toString();
}

export function isSubPath(parentPath: string, targetPath: string): boolean {
  const parent = normalizePathForCompare(parentPath);
  const target = normalizePathForCompare(targetPath);
  return target === parent || target.startsWith(`${parent}${sep}`);
}

function normalizePathForCompare(path: string): string {
  const resolved = resolve(path);
  if (!existsSync(resolved)) return resolved;
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

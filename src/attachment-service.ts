import { mkdir, stat, writeFile, copyFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { formatTimestamp, sanitizeFilename, shortHashFromBuffer } from "./filename-utils";
import { pathToFileUri } from "./path-utils";
import { isImageLike } from "./validators";
import type { ExternalAttachmentSettings, SavedAttachment } from "./types";

interface SaveInput {
  originalName: string;
  content: Uint8Array;
  sourcePath?: string;
  mimeType?: string;
}

export class AttachmentService {
  constructor(private settings: ExternalAttachmentSettings) {}

  updateSettings(settings: ExternalAttachmentSettings): void {
    this.settings = settings;
  }

  async save(input: SaveInput): Promise<SavedAttachment> {
    const targetDir = await this.resolveTargetDir();
    const safeName = sanitizeFilename(input.originalName);
    const hashed = shortHashFromBuffer(input.content);
    const stamp = formatTimestamp(new Date());
    const ext = extname(safeName);
    const base = safeName.slice(0, Math.max(0, safeName.length - ext.length));
    const composed = `${stamp}-${hashed}-${base}${ext}`;
    const outputPath = await allocateUniquePath(targetDir, composed);

    if (input.sourcePath) {
      await copyFile(input.sourcePath, outputPath);
    } else {
      await writeFile(outputPath, input.content);
    }

    return {
      originalName: input.originalName,
      savedPath: outputPath,
      fileUri: pathToFileUri(outputPath),
      isImage: isImageLike(input.originalName, input.mimeType)
    };
  }

  private async resolveTargetDir(): Promise<string> {
    const root = this.settings.externalAttachmentRoot;
    const now = new Date();
    const folder =
      this.settings.folderStrategy === "year-month"
        ? join(now.getFullYear().toString(), (now.getMonth() + 1).toString().padStart(2, "0"))
        : "";
    const dir = folder ? join(root, folder) : root;
    await mkdir(dir, { recursive: true });
    return dir;
  }
}

export async function allocateUniquePath(directory: string, fileName: string): Promise<string> {
  const ext = extname(fileName);
  const base = basename(fileName, ext);
  let index = 0;
  while (true) {
    const candidate = index === 0 ? join(directory, fileName) : join(directory, `${base}-${index}${ext}`);
    try {
      await stat(candidate);
      index += 1;
    } catch {
      return candidate;
    }
  }
}

export async function fileToBuffer(file: File): Promise<Uint8Array> {
  const data = await file.arrayBuffer();
  return new Uint8Array(data);
}

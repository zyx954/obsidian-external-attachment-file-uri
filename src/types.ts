export type FolderStrategy = "year-month" | "flat";
export type FilenameStrategy = "timestamp-hash-original";

export interface ExternalAttachmentSettings {
  externalAttachmentRoot: string;
  folderStrategy: FolderStrategy;
  filenameStrategy: FilenameStrategy;
  insertImageAsEmbed: boolean;
  defaultImageWidth: number;
  showSourceLinkBelowExternalImages: boolean;
  enablePasteHandler: boolean;
  enableDropHandler: boolean;
  blockIfRootInsideVault: boolean;
  excludedFolders: string[];
  internalizeScanRoots: string[];
  ripgrepPath: string;
}

export interface SavedAttachment {
  originalName: string;
  savedPath: string;
  fileUri: string;
  isImage: boolean;
}

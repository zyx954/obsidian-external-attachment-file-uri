import { Editor, Menu, Notice, Plugin, MarkdownView, Platform, TFile, normalizePath } from "obsidian";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { stat, readdir, readFile, mkdir, writeFile } from "node:fs/promises";
import { basename, extname, isAbsolute, join } from "node:path";
import { AttachmentService, allocateUniquePath, fileToBuffer } from "./src/attachment-service";
import {
  buildInternalName,
  buildVaultLink,
  canonicalPath,
  findFileLinks,
  findRipgrep,
  findVaultRoot,
  resolveAttachmentRoot,
  rewriteFileLinks,
  scanReferences,
  uriToLocalPath
} from "./src/internalize";
import { InternalizeModal, willMove, type InternalizePlan, type InternalizePlanItem } from "./src/internalize-modal";
import {
  buildFinderFilenamesPlist,
  buildMarkdownLink,
  extractFileUris,
  findEnclosingFileLink,
  findFileUriAtPosition
} from "./src/link-utils";
import { ExternalAttachmentSettingTab, DEFAULT_SETTINGS } from "./src/settings";
import type { ExternalAttachmentSettings } from "./src/types";
import { isPathInsideVault } from "./src/validators";
import { pathToFileUri } from "./src/path-utils";

const MAX_NOTICE_ITEMS = 8;

// Render structured failure reasons in the notice itself instead of only pointing
// the user to the console.
function showNoticeReport(
  title: string,
  items: string[],
  footer?: string,
  duration = 10000
): void {
  const notice = new Notice("", duration);
  notice.noticeEl.empty();
  notice.noticeEl.createDiv({ text: title });

  const shown = items.slice(0, MAX_NOTICE_ITEMS);
  const list = notice.noticeEl.createEl("ul");
  for (const item of shown) {
    list.createEl("li", { text: item });
  }
  if (items.length > shown.length) {
    notice.noticeEl.createDiv({
      text: `… and ${items.length - shown.length} more (${items.length} in total)`
    });
  }
  if (footer) {
    notice.noticeEl.createDiv({ text: footer });
  }
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message || error.name;
  }
  return String(error);
}

export default class ExternalAttachmentFileUriPlugin extends Plugin {
  settings: ExternalAttachmentSettings = { ...DEFAULT_SETTINGS };
  private attachmentService: AttachmentService = new AttachmentService(this.settings);
  private handledEvents = new WeakSet<Event>();
  private shell: {
    openPath?: (target: string) => Promise<string>;
    showItemInFolder?: (fullPath: string) => void;
    trashItem?: (fullPath: string) => Promise<void>;
  } | null = null;
  private imageLinkObserver: MutationObserver | null = null;
  private imageLinkRefreshTimer: number | null = null;
  private rootMissingNoticeShown = false;

  async onload(): Promise<void> {
    await this.loadSettings();
    this.attachmentService.updateSettings(this.settings);
    this.shell = this.loadShell();
    this.addSettingTab(new ExternalAttachmentSettingTab(this.app, this));

    this.registerEvent(
      this.app.workspace.on("editor-paste", (evt, editor) => {
        if (this.handledEvents.has(evt)) return;
        void this.handlePaste(evt, this.makeInsert(editor));
      })
    );
    this.registerEvent(
      this.app.workspace.on("editor-drop", (evt, editor) => {
        if (this.handledEvents.has(evt)) return;
        void this.handleDrop(evt, this.makeInsert(editor));
      })
    );
    this.registerDomEvent(
      document,
      "paste",
      (evt: ClipboardEvent) => {
        if (evt.defaultPrevented || this.handledEvents.has(evt)) return;
        const insert = this.getActiveEditorInsert();
        if (!insert) return;
        void this.handlePaste(evt, insert);
      },
      { capture: true }
    );
    this.registerDomEvent(
      document,
      "drop",
      (evt: DragEvent) => {
        if (evt.defaultPrevented || this.handledEvents.has(evt)) return;
        const files = Array.from(evt.dataTransfer?.files ?? []);
        if (!files.length) return;

        let shouldIntercept = false;
        const items = Array.from(evt.dataTransfer?.items ?? []);

        for (let i = 0; i < files.length; i++) {
          const file = files[i];
          const path = (file as unknown as { path?: string }).path;

          if (path) {
            if (isPathInsideVault(this.app, path)) {
              shouldIntercept = false;
              break;
            }
            shouldIntercept = true;
          } else {
            const item = items[i];
            if (item && typeof item.webkitGetAsEntry === "function") {
              const entry = item.webkitGetAsEntry();
              if (entry) {
                if (entry.isFile) {
                  shouldIntercept = true;
                } else if (entry.isDirectory) {
                  shouldIntercept = false;
                  break;
                }
              }
            }
          }
        }

        if (!shouldIntercept) return;

        const insert = this.getActiveEditorInsert();
        if (!insert) return;
        void this.handleDrop(evt, insert);
      },
      { capture: true }
    );
    this.registerExternalImageClickHandler();
    this.registerExternalImageContextMenuHandler();
    this.registerFileLinkMenus();
    this.registerExternalImageSourceLinkRenderer();

    this.addCommand({
      id: "insert-external-attachment",
      name: "Insert external attachment",
      editorCallback: async (editor) => {
        if (!this.hasExternalRoot()) {
          this.notifyRootMissing(true);
          return;
        }
        const files = await this.pickFiles();
        if (!files.length) return;
        await this.insertFiles(this.makeInsert(editor), files);
      }
    });

    this.addCommand({
      id: "check-external-attachment-links-current-file",
      name: "Check external attachment links in current file",
      checkCallback: (checking) => {
        const view = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (!view?.file) return false;
        if (!checking) void this.checkCurrentFileLinks(view.file);
        return true;
      }
    });

    this.addCommand({
      id: "internalize-external-attachments-current-file",
      name: "Move external attachments in current note into vault",
      checkCallback: (checking) => {
        const view = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (!view?.file) return false;
        if (!checking) void this.internalizeExternalAttachments(view.file);
        return true;
      }
    });
  }

  onunload(): void {
    this.disconnectExternalImageSourceLinkObserver();
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
    this.attachmentService.updateSettings(this.settings);
  }

  private async loadSettings(): Promise<void> {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  /** True when the active note is inside one of the excluded folders. */
  private isActiveFileExcluded(): boolean {
    const file = this.app.workspace.getActiveFile();
    if (!file) return false;
    const path = normalizePath(file.path);
    return this.settings.excludedFolders.some((folder) => {
      const scope = normalizePath(folder);
      return path === scope || path.startsWith(`${scope}/`);
    });
  }

  private hasExternalRoot(): boolean {
    const root = this.settings.externalAttachmentRoot.trim();
    return root !== "" && isAbsolute(root);
  }

  /** Ask the user to configure the external folder; once per session unless forced. */
  private notifyRootMissing(force = false): void {
    if (this.rootMissingNoticeShown && !force) return;
    this.rootMissingNoticeShown = true;
    new Notice(
      "External Attachment File URI: set an absolute external attachment folder in the plugin settings first. Until then, attachments are handled by Obsidian as usual.",
      10000
    );
  }

  private async handlePaste(evt: ClipboardEvent, insert: (text: string) => void): Promise<void> {
    if (!this.settings.enablePasteHandler) return;
    if (this.isActiveFileExcluded()) return;
    const items = Array.from(evt.clipboardData?.items ?? []);
    const files = items
      .filter((item) => item.kind === "file")
      .map((item) => item.getAsFile())
      .filter((file): file is File => !!file);
    if (!files.length) return;

    const validFiles: File[] = [];
    for (const file of files) {
      const path = (file as unknown as { path?: string }).path;
      if (path && isPathInsideVault(this.app, path)) {
        continue;
      }
      validFiles.push(file);
    }
    if (!validFiles.length) return;
    if (!this.hasExternalRoot()) {
      this.notifyRootMissing();
      return;
    }

    evt.preventDefault();
    evt.stopPropagation();
    evt.stopImmediatePropagation?.();
    this.handledEvents.add(evt);
    await this.insertFiles(insert, validFiles);
  }

  private async handleDrop(evt: DragEvent, insert: (text: string) => void): Promise<void> {
    if (!this.settings.enableDropHandler) return;
    if (this.isActiveFileExcluded()) return;
    const files = Array.from(evt.dataTransfer?.files ?? []);
    if (!files.length) return;

    let shouldIntercept = false;
    const items = Array.from(evt.dataTransfer?.items ?? []);

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const path = (file as unknown as { path?: string }).path;

      if (path) {
        if (isPathInsideVault(this.app, path)) {
          shouldIntercept = false;
          break;
        }
        shouldIntercept = true;
      } else {
        const item = items[i];
        if (item && typeof item.webkitGetAsEntry === "function") {
          const entry = item.webkitGetAsEntry();
          if (entry) {
            if (entry.isFile) {
              shouldIntercept = true;
            } else if (entry.isDirectory) {
              shouldIntercept = false;
              break;
            }
          }
        }
      }
    }

    if (!shouldIntercept) return;
    if (!this.hasExternalRoot()) {
      this.notifyRootMissing();
      return;
    }

    evt.preventDefault();
    evt.stopPropagation();
    evt.stopImmediatePropagation?.();
    this.handledEvents.add(evt);
    await this.insertFiles(insert, files);
  }

  private registerExternalImageClickHandler(): void {
    // Only take over "click": preventDefault on pointerdown/mousedown would also block
    // native text selection and cursor placement, and dblclick is not needed to open a
    // file. click covers the left button; auxclick covers the middle and other buttons.
    const eventNames = ["click", "auxclick"] as const;
    const handler = (evt: Event) => {
      if (!(evt instanceof MouseEvent) && !(evt instanceof PointerEvent)) return;
      const targetPath = this.findExternalPathFromEvent(evt);
      if (!targetPath) return;

      evt.preventDefault();
      evt.stopPropagation();
      evt.stopImmediatePropagation?.();
      void this.openPathInDefaultApp(targetPath);
    };

    for (const eventName of eventNames) {
      document.addEventListener(eventName, handler, true);
      this.register(() => document.removeEventListener(eventName, handler, true));
    }
  }

  private registerExternalImageContextMenuHandler(): void {
    const handler = (evt: MouseEvent) => {
      const targetPath = this.findExternalPathFromEvent(evt);
      if (!targetPath) return;

      evt.preventDefault();
      evt.stopPropagation();
      evt.stopImmediatePropagation?.();

      const menu = new Menu();
      this.addFileMenuItems(menu, targetPath);
      menu.showAtMouseEvent(evt);
    };

    document.addEventListener("contextmenu", handler, true);
    this.register(() => document.removeEventListener("contextmenu", handler, true));
  }

  /**
   * In Live Preview and Source mode, links have no href (the URL is hidden in a folded
   * cm-url span), so the DOM contextmenu handler cannot see the path. Use Obsidian's
   * url-menu and editor-menu events instead.
   */
  private registerFileLinkMenus(): void {
    const decorated = new WeakSet<Menu>();
    const decorate = (menu: Menu, uri: string | null) => {
      if (!uri || decorated.has(menu)) return;
      const path = this.tryResolveLocalPath(uri);
      if (!path || !existsSync(path)) return;
      decorated.add(menu);
      menu.addSeparator();
      this.addFileMenuItems(menu, path);
    };
    this.registerEvent(
      this.app.workspace.on("url-menu", (menu, url) => {
        decorate(menu, url.startsWith("file://") ? url : null);
      })
    );
    this.registerEvent(
      this.app.workspace.on("editor-menu", (menu, editor) => {
        const cursor = editor.getCursor();
        decorate(menu, findFileUriAtPosition(editor.getLine(cursor.line), cursor.ch));
      })
    );
  }

  private addFileMenuItems(menu: Menu, path: string): void {
    menu.addItem((item) =>
      item.setTitle("Show in system explorer").setIcon("folder-open").onClick(() => this.revealPathInFolder(path))
    );
    // Copying a file object uses the macOS pasteboard format, so it is offered on macOS only.
    if (Platform.isMacOS) {
      menu.addItem((item) =>
        item.setTitle("Copy file (paste in Finder)").setIcon("copy").onClick(() => this.copyFileToClipboard(path))
      );
    }
    menu.addItem((item) =>
      item.setTitle("Copy file path").setIcon("clipboard-copy").onClick(() => this.copyPathToClipboard(path))
    );
    const note = this.app.workspace.getActiveFile();
    if (note?.extension === "md") {
      menu.addItem((item) =>
        item
          .setTitle("Move into vault")
          .setIcon("import")
          .onClick(() => void this.internalizeExternalAttachments(note, path))
      );
    }
  }

  /**
   * Move into vault: copy the note's file:/// attachments into the attachment folder of
   * the vault that really contains the note and rewrite them to ![[name]].
   * Other notes are checked first: no other links -> the original goes to the system
   * trash (move); other links, or the check is unavailable -> copy only.
   * With onlyPath, only that one external file is handled (context menu entry).
   */
  private async internalizeExternalAttachments(file: TFile, onlyPath?: string): Promise<void> {
    const basePath = (this.app.vault.adapter as { getBasePath?: () => string }).getBasePath?.();
    if (!basePath) {
      new Notice("Moving attachments into the vault is available on desktop only.");
      return;
    }
    try {
      const content = await this.app.vault.cachedRead(file);
      const onlyKey = onlyPath ? canonicalPath(onlyPath) : null;
      const byPath = new Map<string, InternalizePlanItem>();
      for (const link of findFileLinks(content)) {
        const local = uriToLocalPath(link.uri);
        if (!local) continue;
        const key = canonicalPath(local);
        if (onlyKey && key !== onlyKey) continue;
        const existing = byPath.get(key);
        if (existing) {
          existing.isEmbed ||= link.isEmbed;
          existing.selected = existing.exists && (existing.isEmbed || !!onlyKey);
          continue;
        }
        let exists = false;
        let size = 0;
        try {
          const st = await stat(local);
          exists = st.isFile();
          size = st.size;
        } catch {
          // Missing file.
        }
        byPath.set(key, {
          uri: link.uri,
          sourcePath: local,
          exists,
          size,
          isEmbed: link.isEmbed,
          referrers: [],
          noteCopies: [],
          // Only image embeds are selected by default; plain file links (PDF, ZIP, ...) must be
          // selected by hand, except when a single file is chosen from the context menu.
          selected: exists && (link.isEmbed || !!onlyKey)
        });
      }
      if (!byPath.size) {
        new Notice("This note has no file:/// external attachment links to move.", 4000);
        return;
      }

      const now = new Date();
      const noteReal = canonicalPath(join(basePath, file.path));
      const vaultRoot = findVaultRoot(noteReal) ?? basePath;
      const attachmentRoot = resolveAttachmentRoot(vaultRoot, noteReal);
      const targetDir =
        this.settings.folderStrategy === "year-month"
          ? join(attachmentRoot, now.getFullYear().toString(), (now.getMonth() + 1).toString().padStart(2, "0"))
          : attachmentRoot;
      const plan: InternalizePlan = {
        notePath: file.path,
        targetDir,
        referenceCheck: "ok",
        items: [...byPath.values()]
      };

      const rg = findRipgrep(this.settings.ripgrepPath);
      if (!rg) {
        plan.referenceCheck = "unavailable";
        plan.referenceCheckError = "ripgrep not found";
      } else {
        const progress = new Notice("Checking other notes for links to these attachments…", 0);
        try {
          const roots = [...new Set([basePath, ...this.settings.internalizeScanRoots])];
          const refs = await scanReferences(rg, roots, [...byPath.keys()]);
          const noteName = basename(noteReal);
          for (const [key, item] of byPath) {
            for (const ref of refs.get(key) ?? []) {
              if (ref === noteReal) continue;
              // A file with the same name is treated as a backup or archived copy of this note and does not block the move.
              if (basename(ref) === noteName) item.noteCopies.push(ref);
              else item.referrers.push(ref);
            }
          }
        } catch (error) {
          plan.referenceCheck = "unavailable";
          plan.referenceCheckError = describeError(error);
        } finally {
          progress.hide();
        }
      }

      const confirmed = await new Promise<boolean>((resolve) => new InternalizeModal(this.app, plan, resolve).open());
      if (!confirmed) return;
      await this.executeInternalize(file, plan, now);
    } catch (error) {
      console.error("[external-attachment-file-uri] internalize failed", error);
      showNoticeReport("Moving into vault failed", [`${file.path}: ${describeError(error)}`], "See the developer console for the full error.");
    }
  }

  private async executeInternalize(file: TFile, plan: InternalizePlan, now: Date): Promise<void> {
    const chosen = plan.items.filter((item) => item.selected && item.exists);
    if (!chosen.length) {
      new Notice("No attachment selected.", 3000);
      return;
    }
    await mkdir(plan.targetDir, { recursive: true });

    const done = new Map<string, { item: InternalizePlanItem; name: string }>();
    const failures: string[] = [];
    for (const item of chosen) {
      try {
        const buffer = await readFile(item.sourcePath);
        const outPath = await allocateUniquePath(plan.targetDir, buildInternalName(basename(item.sourcePath), buffer, now));
        await writeFile(outPath, buffer, { flag: "wx" });
        const written = await stat(outPath);
        if (written.size !== buffer.length) throw new Error(`written size mismatch ${written.size}/${buffer.length}`);
        done.set(canonicalPath(item.sourcePath), { item, name: basename(outPath) });
      } catch (error) {
        failures.push(`${basename(item.sourcePath)}: copy failed: ${describeError(error)}`);
      }
    }
    if (!done.size) {
      showNoticeReport("Moving into vault failed; the note was not changed", failures);
      return;
    }

    await this.app.vault.process(file, (data) =>
      rewriteFileLinks(data, (match, inTable) => {
        const local = uriToLocalPath(match.uri);
        const hit = local ? done.get(canonicalPath(local)) : undefined;
        return hit ? buildVaultLink(hit.name, match, inTable) : null;
      })
    );

    // Handle originals only after the links are rewritten. Move = original goes to the
    // system trash (recoverable); nothing is deleted outright.
    let moved = 0;
    for (const { item } of done.values()) {
      if (!willMove(plan, item)) continue;
      try {
        if (!this.shell?.trashItem) throw new Error("electron.shell.trashItem is not available");
        await this.shell.trashItem(item.sourcePath);
        moved += 1;
      } catch (error) {
        failures.push(`${basename(item.sourcePath)}: copied, but the original could not be moved to the trash: ${describeError(error)}`);
      }
    }

    // The target may live in another vault mounted here through a symlink; confirm this
    // vault can resolve the new files by name.
    const unresolved = await this.waitForLinkResolution(
      [...done.values()].map((d) => d.name),
      file.path
    );
    for (const name of unresolved) failures.push(`${name}: not indexed by this vault yet; the link may show as unresolved`);

    const lines = [...done.values()].map(({ item, name }) => {
      const action = willMove(plan, item)
        ? "Moved"
        : `Copied (${item.referrers.length ? `linked from ${item.referrers.length} other note(s)` : "links not checked"})`;
      return `${action}: ${basename(item.sourcePath)} → ${name}`;
    });
    showNoticeReport(
      `Moved ${done.size} item(s) into the vault (${moved} moved, ${done.size - moved} copied) → ${plan.targetDir}`,
      [...lines, ...failures],
      failures.length ? `${failures.length} item(s) had problems; see above.` : undefined,
      failures.length ? 20000 : 8000
    );
  }

  private async waitForLinkResolution(names: string[], sourcePath: string, timeoutMs = 6000): Promise<string[]> {
    const deadline = Date.now() + timeoutMs;
    let pending = names;
    while (pending.length && Date.now() < deadline) {
      pending = pending.filter((name) => !this.app.metadataCache.getFirstLinkpathDest(name, sourcePath));
      if (pending.length) await new Promise((resolve) => window.setTimeout(resolve, 300));
    }
    return pending;
  }

  private copyFileToClipboard(path: string): void {
    try {
      const { clipboard } = require("electron") as {
        clipboard: { writeBuffer: (format: string, buffer: Buffer) => void };
      };
      clipboard.writeBuffer("NSFilenamesPboardType", Buffer.from(buildFinderFilenamesPlist([path]), "utf8"));
      new Notice(`Copied file: ${basename(path)}`, 2500);
    } catch (error) {
      showNoticeReport("Copying the file failed", [path], describeError(error));
    }
  }

  private copyPathToClipboard(path: string): void {
    void navigator.clipboard.writeText(path).then(
      () => new Notice(`Copied path: ${path}`, 3000),
      (error) => showNoticeReport("Copying the path failed", [path], describeError(error))
    );
  }

  private registerExternalImageSourceLinkRenderer(): void {
    this.registerMarkdownPostProcessor((element) => {
      this.decorateExternalImagesInContainer(element);
    });

    const root = this.app.workspace.containerEl;
    if (!root.instanceOf(HTMLElement)) return;

    const schedule = () => this.scheduleExternalImageSourceLinkRefresh();
    // The callback only rescans everything and never reads attribute records, so no
    // attribute observation is needed. Attribute-level changes (such as a late src or
    // class) are covered by layout-change, file-open and the Markdown post processor.
    this.imageLinkObserver = new MutationObserver(() => schedule());
    this.imageLinkObserver.observe(root, {
      childList: true,
      subtree: true
    });

    this.register(() => this.disconnectExternalImageSourceLinkObserver());
    this.registerEvent(this.app.workspace.on("layout-change", () => schedule()));
    this.registerEvent(this.app.workspace.on("file-open", () => schedule()));
    schedule();
  }

  private scheduleExternalImageSourceLinkRefresh(): void {
    if (this.imageLinkRefreshTimer !== null) {
      window.clearTimeout(this.imageLinkRefreshTimer);
    }
    this.imageLinkRefreshTimer = window.setTimeout(() => {
      this.imageLinkRefreshTimer = null;
      this.refreshExternalImageSourceLinks();
    }, 150);
  }

  private disconnectExternalImageSourceLinkObserver(): void {
    if (this.imageLinkRefreshTimer !== null) {
      window.clearTimeout(this.imageLinkRefreshTimer);
      this.imageLinkRefreshTimer = null;
    }
    this.imageLinkObserver?.disconnect();
    this.imageLinkObserver = null;
  }

  refreshExternalImageSourceLinks(): void {
    const root = this.app.workspace.containerEl;
    if (!root.instanceOf(HTMLElement)) return;
    this.decorateExternalImagesInContainer(root);
  }

  private decorateExternalImagesInContainer(container: ParentNode): void {
    // Never touch the editor: an element added inside CodeMirror's contenteditable is
    // read back as typed text, so Live Preview would write the link into the note.
    for (const stray of container.querySelectorAll(".cm-editor .external-attachment-source-link")) {
      stray.remove();
    }
    if (this.settings.showSourceLinkBelowExternalImages) {
      const images = container.querySelectorAll("img[src], .image-embed[src]");
      for (const image of images) {
        if (!image.instanceOf(HTMLElement)) continue;
        this.ensureExternalImageSourceLink(image);
      }
      return;
    }

    const links = container.querySelectorAll(".external-attachment-source-link");
    for (const link of links) {
      link.remove();
    }
  }

  private ensureExternalImageSourceLink(element: HTMLElement): void {
    // Older Obsidian versions keep the file:/// URL in img.src; newer versions rewrite it
    // to an app:// resource URL. Accept both and always show the file:/// form.
    const localPath = this.collectExternalPathCandidates(element)
      .filter((candidate) => candidate.startsWith("file://") || candidate.startsWith("app://"))
      .map((candidate) => this.tryResolveLocalPath(candidate))
      .find((candidate): candidate is string => Boolean(candidate));
    if (!localPath || !existsSync(localPath) || isPathInsideVault(this.app, localPath)) return;
    const rawSrc = pathToFileUri(localPath);

    // Reading view only (see decorateExternalImagesInContainer).
    if (element.closest(".cm-editor, [contenteditable='true']")) return;
    const host = this.findImageHostElement(element);
    if (!host?.instanceOf(HTMLElement) || host.closest(".cm-editor, [contenteditable='true']")) return;

    const next = host.nextElementSibling;
    if (next?.instanceOf(HTMLElement) && next.classList.contains("external-attachment-source-link")) {
      const anchor = next.querySelector("a");
      if (anchor?.instanceOf(HTMLAnchorElement)) {
        anchor.href = rawSrc;
        anchor.textContent = rawSrc;
      }
      return;
    }

    const wrapper = createDiv();
    wrapper.className = "external-attachment-source-link";
    const anchor = createEl("a");
    anchor.href = rawSrc;
    anchor.textContent = rawSrc;
    anchor.setAttribute("target", "_blank");
    anchor.setAttribute("rel", "noopener noreferrer");
    wrapper.appendChild(anchor);
    host.insertAdjacentElement("afterend", wrapper);
  }

  private findImageHostElement(element: HTMLElement): HTMLElement | null {
    return (
      element.closest(".image-embed") ||
      element.closest(".internal-embed") ||
      element.closest("figure") ||
      element
    );
  }

  private loadShell(): {
    openPath?: (target: string) => Promise<string>;
    showItemInFolder?: (fullPath: string) => void;
    trashItem?: (fullPath: string) => Promise<void>;
  } | null {
    type ShellApi = {
      openPath?: (target: string) => Promise<string>;
      showItemInFolder?: (fullPath: string) => void;
      trashItem?: (fullPath: string) => Promise<void>;
    };
    try {
      return require("electron").shell as ShellApi;
    } catch {
      try {
        const globalRequire = (window as {
          require?: (id: string) => { shell?: ShellApi };
        }).require;
        return globalRequire?.("electron")?.shell ?? null;
      } catch {
        return null;
      }
    }
  }

  private async getAllFilesRecursively(dirPath: string): Promise<string[]> {
    const entries = await readdir(dirPath);
    const files: string[] = [];
    for (const name of entries) {
      if (name.startsWith(".")) continue;
      const fullPath = join(dirPath, name);
      try {
        const fileStat = await stat(fullPath);
        if (fileStat.isDirectory()) {
          const subFiles = await this.getAllFilesRecursively(fullPath);
          files.push(...subFiles);
        } else if (fileStat.isFile()) {
          files.push(fullPath);
        }
      } catch (err) {
        console.error(`[external-attachment-file-uri] failed to stat child: ${fullPath}`, err);
      }
    }
    return files;
  }

  private async insertFiles(insert: (text: string) => void, files: File[]): Promise<void> {
    if (!this.hasExternalRoot()) {
      this.notifyRootMissing(true);
      return;
    }
    if (this.settings.blockIfRootInsideVault && isPathInsideVault(this.app, this.settings.externalAttachmentRoot)) {
      new Notice("The external attachment folder is inside the vault. Saving blocked.");
      return;
    }

    let failed = 0;
    const failures: string[] = [];
    const links: string[] = [];
    const savedNames: string[] = [];

    interface PendingFile {
      name: string;
      sourcePath: string;
      mimeType?: string;
      buffer?: Uint8Array;
    }

    const pendingFiles: PendingFile[] = [];

    for (const file of files) {
      const name = file.name || "pasted-image.png";
      const sourcePath = (file as unknown as { path?: string }).path;

      if (sourcePath) {
        try {
          const fileStat = await stat(sourcePath);
          if (fileStat.isDirectory()) {
            const childrenPaths = await this.getAllFilesRecursively(sourcePath);
            for (const childPath of childrenPaths) {
              pendingFiles.push({
                name: basename(childPath),
                sourcePath: childPath,
              });
            }
          } else {
            pendingFiles.push({
              name: name,
              sourcePath: sourcePath,
              mimeType: file.type
            });
          }
        } catch (e) {
          console.error(`[external-attachment-file-uri] failed to stat path ${sourcePath}`, e);
          failed += 1;
          failures.push(`${name}: cannot read the source path ${sourcePath} (${describeError(e)})`);
        }
      } else {
        try {
          const buffer = await fileToBuffer(file);
          pendingFiles.push({
            name: name,
            sourcePath: "",
            mimeType: file.type,
            buffer: buffer
          });
        } catch (e) {
          console.error(`[external-attachment-file-uri] failed to read buffer of file ${name}`, e);
          failed += 1;
          failures.push(`${name}: cannot read the file content (${describeError(e)})`);
        }
      }
    }

    for (const pf of pendingFiles) {
      try {
        let content: Uint8Array;
        if (pf.buffer) {
          content = pf.buffer;
        } else {
          if (!pf.sourcePath) {
            continue;
          }
          let isDir = false;
          try {
            const checkStat = await stat(pf.sourcePath);
            isDir = checkStat.isDirectory();
          } catch (statErr) {
            failures.push(`${pf.name}: cannot read the source path (${describeError(statErr)})`);
            continue;
          }
          if (isDir) {
            continue;
          }
          let fsData: Buffer;
          try {
            fsData = await readFile(pf.sourcePath);
          } catch (readErr: unknown) {
            const code = (readErr as NodeJS.ErrnoException).code;
            if (code === "EISDIR" || code === "EACCES" || code === "EPERM") {
              failures.push(`${pf.name}: the source file is not readable (${code})`);
              continue;
            }
            throw readErr;
          }
          content = new Uint8Array(fsData.buffer, fsData.byteOffset, fsData.byteLength);
        }

        const imageWidth = await this.getImageWidth(pf.name, content, pf.mimeType);
        const saved = await this.attachmentService.save({
          originalName: pf.name,
          content,
          mimeType: pf.mimeType
        });
        savedNames.push(saved.savedPath);
        links.push(
          buildMarkdownLink(
            pf.name,
            saved.fileUri,
            saved.isImage,
            this.settings.insertImageAsEmbed,
            this.settings.defaultImageWidth,
            imageWidth
          )
        );
      } catch (error) {
        failed += 1;
        console.error(`[external-attachment-file-uri] failed to save attachment ${pf.name}`, error);
        failures.push(`${pf.name}: saving failed (${describeError(error)})`);
      }
    }

    if (links.length) {
      insert(`${links.join("\n")}\n`);
      new Notice(
        `Saved ${links.length} attachment(s) to ${this.settings.externalAttachmentRoot} and inserted ${links.length} link(s): ${savedNames[0]}`,
        6000
      );
    }
    if (failed > 0 || failures.length > 0) {
      showNoticeReport(
        `${failures.length} attachment(s) could not be saved`,
        failures,
        "See the developer console for the full error."
      );
    }
  }

  private async checkCurrentFileLinks(file: TFile): Promise<void> {
    try {
      const content = await this.app.vault.cachedRead(file);
      const uris = extractFileUris(content);
      const missing = uris.filter((uri) => {
        try {
          return !existsSync(fileURLToPath(uri));
        } catch {
          return true;
        }
      });
      if (!missing.length) {
        new Notice(`Checked ${uris.length} external attachment link(s); all are valid.`, 5000);
        return;
      }
      console.error("[external-attachment-file-uri] broken links", missing);
      showNoticeReport(
        `Found ${missing.length} broken external attachment link(s)`,
        missing,
        "These file:/// links point to files that do not exist on this device. They may have been moved or deleted."
      );
    } catch (error) {
      console.error("[external-attachment-file-uri] link check failed", error);
      showNoticeReport(
        "Checking external attachment links failed",
        [`${file.path}: ${describeError(error)}`],
        "See the developer console for the full error."
      );
    }
  }

  private findExternalPathFromEvent(evt: MouseEvent): string | null {
    const target = evt.target;
    if (!(target instanceof HTMLElement)) return null;

    const sourcePath = this.collectExternalPathCandidates(target)
      .map((candidate) => this.tryResolveLocalPath(candidate))
      .find((candidate): candidate is string => Boolean(candidate));

    if (!sourcePath) return null;
    if (!existsSync(sourcePath)) return null;
    if (isPathInsideVault(this.app, sourcePath)) return null;
    return sourcePath;
  }

  private collectExternalPathCandidates(element: HTMLElement): string[] {
    const candidates: string[] = [];
    const push = (value: string | null | undefined) => {
      const normalized = String(value ?? "").trim();
      if (!normalized || candidates.includes(normalized)) return;
      candidates.push(normalized);
    };

    let current: HTMLElement | null = element;
    while (current) {
      push(current.getAttribute("src"));
      push(current.getAttribute("data-src"));
      push(current.getAttribute("href"));
      push(current.getAttribute("data-href"));
      push(current.getAttribute("alt"));

      if (current.instanceOf(HTMLImageElement)) {
        push(current.currentSrc);
        push(current.src);
      }

      if (current.instanceOf(HTMLAnchorElement)) {
        push(current.href);
      }

      current = current.parentElement;
    }

    return candidates;
  }

  private tryResolveLocalPath(raw: string): string | null {
    const value = raw.trim();
    if (!value) return null;

    if (value.startsWith("file://")) {
      try {
        return fileURLToPath(value);
      } catch {
        return null;
      }
    }

    if (value.startsWith("app://")) {
      return this.resourceUrlToPath(value);
    }

    if (value.startsWith("/")) {
      return value;
    }

    return null;
  }

  /**
   * Convert an app:// resource URL back to an absolute local path. Obsidian renders
   * file:/// images as app://<host>/<absolute path>[?<mtime>], the same form that
   * vault.adapter.getResourcePath() returns. Only the host Obsidian uses for local
   * resources (or the legacy "local" host) is accepted.
   */
  private resourceUrlToPath(value: string): string | null {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return null;
    }
    if (url.protocol !== "app:") return null;
    if (url.host !== "local" && url.host !== this.getResourceHost()) return null;
    let path: string;
    try {
      path = decodeURIComponent(url.pathname);
    } catch {
      return null;
    }
    // Windows: app://<host>/C:/dir/file.png -> C:/dir/file.png
    if (/^\/[A-Za-z]:[\\/]/.test(path)) path = path.slice(1);
    return path || null;
  }

  private resourceHost: string | null | undefined;

  private getResourceHost(): string | null {
    if (this.resourceHost !== undefined) return this.resourceHost;
    this.resourceHost = null;
    try {
      const adapter = this.app.vault.adapter as { getResourcePath?: (path: string) => string };
      const sample = adapter.getResourcePath?.("probe");
      if (sample?.startsWith("app://")) this.resourceHost = new URL(sample).host || null;
    } catch {
      this.resourceHost = null;
    }
    return this.resourceHost;
  }

  private async openPathInDefaultApp(path: string): Promise<void> {
    if (!this.shell?.openPath) {
      showNoticeReport(
        "Cannot open with the default app",
        [path],
        "This needs the Electron shell, which is available on desktop only and could not be loaded."
      );
      return;
    }

    const errorMessage = await this.shell.openPath(path);
    if (errorMessage) {
      console.error(`[external-attachment-file-uri] shell.openPath failed: ${path}`, errorMessage);
      showNoticeReport(
        "Cannot open with the default app",
        [path],
        errorMessage
      );
      return;
    }

    new Notice(`Opened with the default app: ${basename(path)}`, 2500);
  }

  private revealPathInFolder(path: string): void {
    if (!this.shell?.showItemInFolder) {
      showNoticeReport(
        "Cannot show in system explorer",
        [path],
        "This needs the Electron shell, which is available on desktop only and could not be loaded."
      );
      return;
    }

    this.shell.showItemInFolder(path);
    new Notice(`Shown in system explorer: ${basename(path)}`, 2500);
  }

  private async pickFiles(): Promise<File[]> {
    const input = createEl("input");
    input.type = "file";
    input.multiple = true;
    input.hide();
    document.body.appendChild(input);

    const files = await new Promise<File[] | null>((resolve) => {
      let settled = false;
      let fallbackTimer: number | null = null;

      const finish = (value: File[] | null) => {
        if (settled) return;
        settled = true;
        if (fallbackTimer !== null) {
          window.clearTimeout(fallbackTimer);
          fallbackTimer = null;
        }
        input.removeEventListener("change", onChange);
        input.removeEventListener("cancel", onCancel);
        resolve(value);
      };

      const onChange = () => finish(Array.from(input.files ?? []));
      // Modern Chromium fires "cancel" when the user dismisses the file picker.
      const onCancel = () => finish(null);

      input.addEventListener("change", onChange);
      input.addEventListener("cancel", onCancel);
      // Fallback: if "cancel" never fires (for example the dialog is closed by the system),
      // do not let the await hang forever and leak a hidden input on every cancel.
      fallbackTimer = window.setTimeout(() => finish(null), 300000);
      input.click();
    });

    input.remove();
    return files ?? [];
  }

  private getActiveEditorInsert(): ((text: string) => void) | null {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view) return null;
    return this.makeInsert(view.editor);
  }

  /** Insert links; when the cursor is inside an existing file:// link, replace the whole link to avoid nesting. */
  private makeInsert(editor: Editor): (text: string) => void {
    return (text: string) => {
      const from = editor.getCursor("from");
      const to = editor.getCursor("to");
      if (from.line === to.line) {
        const range = findEnclosingFileLink(editor.getLine(from.line), from.ch, to.ch);
        if (range) {
          editor.replaceRange(
            text.replace(/\n$/, ""),
            { line: from.line, ch: range.start },
            { line: from.line, ch: range.end }
          );
          return;
        }
      }
      editor.replaceSelection(text);
    };
  }

  private async getImageWidth(name: string, content: Uint8Array, mimeType?: string): Promise<number | undefined> {
    const ext = extname(name).toLowerCase();
    const isImage = (mimeType && mimeType.startsWith("image/")) || 
                    [".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp"].includes(ext);
    if (!isImage) return undefined;

    const blob = new Blob([new Uint8Array(content)], { type: mimeType || "image/png" });
    const objectUrl = URL.createObjectURL(blob);
    try {
      const width = await new Promise<number | undefined>((resolve) => {
        const image = new Image();
        image.onload = () => resolve(image.naturalWidth || undefined);
        image.onerror = () => resolve(undefined);
        image.src = objectUrl;
      });
      return width;
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  }
}

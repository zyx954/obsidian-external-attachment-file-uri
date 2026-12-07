import { App, PluginSettingTab, Setting } from "obsidian";
import type ExternalAttachmentFileUriPlugin from "../main";
import type { ExternalAttachmentSettings } from "./types";

export const DEFAULT_SETTINGS: ExternalAttachmentSettings = {
  externalAttachmentRoot: "",
  folderStrategy: "year-month",
  filenameStrategy: "timestamp-hash-original",
  insertImageAsEmbed: true,
  defaultImageWidth: 500,
  showSourceLinkBelowExternalImages: true,
  enablePasteHandler: true,
  enableDropHandler: true,
  blockIfRootInsideVault: true,
  excludedFolders: [],
  internalizeScanRoots: [],
  ripgrepPath: ""
};

export class ExternalAttachmentSettingTab extends PluginSettingTab {
  plugin: ExternalAttachmentFileUriPlugin;

  constructor(app: App, plugin: ExternalAttachmentFileUriPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl)
      .setName("External attachment folder")
      .setDesc("Absolute path to a folder outside the vault. Pasted and dropped files are saved here. Required before the plugin handles any attachment.")
      .addText((text) =>
        text
          .setPlaceholder("/absolute/path")
          .setValue(this.plugin.settings.externalAttachmentRoot)
          .onChange(async (value) => {
            this.plugin.settings.externalAttachmentRoot = value.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Folder strategy")
      .setDesc("Also used for the folder that attachments are moved into when you move them into the vault.")
      .addDropdown((dropdown) =>
        dropdown
          .addOption("year-month", "Year and month subfolders (YYYY/MM)")
          .addOption("flat", "Flat")
          .setValue(this.plugin.settings.folderStrategy)
          .onChange(async (value) => {
            this.plugin.settings.folderStrategy = value as ExternalAttachmentSettings["folderStrategy"];
            await this.plugin.saveSettings();
          })
      );

    // Only one naming strategy exists, so this is a description, not a dropdown.
    new Setting(containerEl)
      .setName("Filename strategy")
      .setDesc(
        descWithCode(
          "Fixed: `<timestamp>-<short hash>-<file name>`, for example `20260916-131500-a1b2c3-image.png`. " +
            "If the name is taken, `-1`, `-2` and so on are appended. Existing files are never overwritten."
        )
      );

    new Setting(containerEl)
      .setName("Insert image as embed")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.insertImageAsEmbed).onChange(async (value) => {
          this.plugin.settings.insertImageAsEmbed = value;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Default image width")
      .setDesc("Applied to inserted image embeds. Use 0 to insert ![](...) without a width.")
      .addText((text) =>
        text
          .setPlaceholder("500")
          .setValue(String(this.plugin.settings.defaultImageWidth))
          .onChange(async (value) => {
            const parsed = Number.parseInt(value.trim(), 10);
            this.plugin.settings.defaultImageWidth = Number.isFinite(parsed) && parsed >= 0 ? parsed : 500;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Show source link below external images")
      .setDesc("Display the original file:/// link under rendered external images.")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.showSourceLinkBelowExternalImages).onChange(async (value) => {
          this.plugin.settings.showSourceLinkBelowExternalImages = value;
          await this.plugin.saveSettings();
          this.plugin.refreshExternalImageSourceLinks();
        })
      );

    new Setting(containerEl)
      .setName("Enable paste handler")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.enablePasteHandler).onChange(async (value) => {
          this.plugin.settings.enablePasteHandler = value;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Enable drop handler")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.enableDropHandler).onChange(async (value) => {
          this.plugin.settings.enableDropHandler = value;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Block if root inside vault")
      .setDesc("Refuse to save when the external attachment folder is inside the vault. Recommended.")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.blockIfRootInsideVault).onChange(async (value) => {
          this.plugin.settings.blockIfRootInsideVault = value;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Excluded folders")
      .setDesc("Vault-relative folders, one per line. Paste and drop in notes inside these folders are left to Obsidian.")
      .addTextArea((text) => {
        text
          .setPlaceholder("Folder/subfolder")
          .setValue(this.plugin.settings.excludedFolders.join("\n"))
          .onChange(async (value) => {
            this.plugin.settings.excludedFolders = value
              .split("\n")
              .map((line) => line.trim().replace(/^\/+|\/+$/g, ""))
              .filter(Boolean);
            await this.plugin.saveSettings();
          });
        text.inputEl.rows = 3;
        text.inputEl.addClass("external-attachment-setting-textarea");
      });

    new Setting(containerEl).setName("Move into vault").setHeading();

    new Setting(containerEl)
      .setName("Reference scan roots")
      .setDesc(
        "Before moving, Markdown files in these folders are searched for other links to the same external file. " +
          "The original is moved to the system trash only if nothing else links to it; otherwise it is copied. " +
          "One absolute path per line. The current vault is always included."
      )
      .addTextArea((text) => {
        text
          .setValue(this.plugin.settings.internalizeScanRoots.join("\n"))
          .onChange(async (value) => {
            this.plugin.settings.internalizeScanRoots = value
              .split("\n")
              .map((line) => line.trim())
              .filter(Boolean);
            await this.plugin.saveSettings();
          });
        text.inputEl.rows = 4;
        text.inputEl.addClass("external-attachment-setting-textarea");
      });

    new Setting(containerEl)
      .setName("Ripgrep path")
      .setDesc(
        "Path to the ripgrep (rg) executable used for the link search. Leave empty to look in /opt/homebrew/bin, /usr/local/bin and /usr/bin. " +
          "Without ripgrep, other links cannot be checked, so files are always copied, never moved."
      )
      .addText((text) =>
        text
          .setPlaceholder("/usr/local/bin/rg")
          .setValue(this.plugin.settings.ripgrepPath)
          .onChange(async (value) => {
            this.plugin.settings.ripgrepPath = value.trim();
            await this.plugin.saveSettings();
          })
      );
  }
}

/** Setting descriptions are plain text; render `backticked` parts as <code> elements. */
function descWithCode(text: string): DocumentFragment {
  const fragment = document.createDocumentFragment();
  text.split("`").forEach((part, index) => {
    if (!part) return;
    if (index % 2 === 1) {
      const code = document.createElement("code");
      code.textContent = part;
      fragment.appendChild(code);
    } else {
      fragment.appendChild(document.createTextNode(part));
    }
  });
  return fragment;
}

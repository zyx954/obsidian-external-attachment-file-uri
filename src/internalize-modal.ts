import { App, Modal, Setting } from "obsidian";
import { basename } from "node:path";

export interface InternalizePlanItem {
  uri: string;
  sourcePath: string;
  exists: boolean;
  size: number;
  isEmbed: boolean;
  /** Other notes that link to this file (real paths). If any, the file is copied, not moved. */
  referrers: string[];
  /** Files with the same name as the current note (backups or archived copies). They do not block a move; shown for information. */
  noteCopies: string[];
  selected: boolean;
}

export interface InternalizePlan {
  notePath: string;
  targetDir: string;
  referenceCheck: "ok" | "unavailable";
  referenceCheckError?: string;
  items: InternalizePlanItem[];
}

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function willMove(plan: InternalizePlan, item: InternalizePlanItem): boolean {
  return plan.referenceCheck === "ok" && item.referrers.length === 0;
}

export class InternalizeModal extends Modal {
  private resolved = false;

  constructor(
    app: App,
    private plan: InternalizePlan,
    private onDone: (confirmed: boolean) => void
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl, plan } = this;
    contentEl.empty();
    contentEl.addClass("eafu-internalize-modal");
    this.setTitle("Move external attachments into vault");

    contentEl.createEl("div", { text: `Note: ${plan.notePath}` });
    contentEl.createEl("div", { text: `Target folder: ${plan.targetDir}` });
    contentEl.createEl("div", { text: "Links are rewritten to ![[file name]], which resolve by file name on every device." });
    if (plan.referenceCheck === "unavailable") {
      contentEl.createEl("div", {
        cls: "mod-warning",
        text: `Other links could not be checked (${plan.referenceCheckError ?? "unknown reason"}). Every file will be copied; no original is moved.`
      });
    }

    const list = contentEl.createDiv({ cls: "eafu-internalize-list" });
    const summary = contentEl.createDiv({ cls: "eafu-internalize-summary" });
    const refresh = () => {
      const chosen = plan.items.filter((i) => i.selected);
      const total = chosen.reduce((sum, i) => sum + i.size, 0);
      const moves = chosen.filter((i) => willMove(plan, i)).length;
      summary.setText(`${chosen.length} selected, ${formatSize(total)} in total: ${moves} to move, ${chosen.length - moves} to copy`);
    };

    for (const item of plan.items) {
      const action = !item.exists
        ? "File not found, skipped"
        : willMove(plan, item)
          ? "Move (original goes to the system trash)"
          : plan.referenceCheck === "ok"
            ? `Copy (linked from ${item.referrers.length} other note(s))`
            : "Copy";
      const desc = [`${action} · ${item.exists ? formatSize(item.size) : "-"}`];
      if (item.referrers.length) desc.push(...item.referrers.slice(0, 3).map((r) => `Linked from: ${r}`));
      if (item.noteCopies.length) desc.push(`Copies of this note also link to it (does not block the move; links in the copies will break): ${item.noteCopies.length}`);

      const setting = new Setting(list)
        .setName(`${item.isEmbed ? "🖼 " : "🔗 "}${basename(item.sourcePath)}`)
        .setDesc(desc.join("\n"));
      setting.descEl.addClass("eafu-internalize-desc");
      setting.addToggle((toggle) => {
        toggle.setValue(item.selected).setDisabled(!item.exists).onChange((value) => {
          item.selected = value;
          refresh();
        });
      });
    }
    refresh();

    new Setting(contentEl)
      .addButton((btn) => btn.setButtonText("Cancel").onClick(() => this.finish(false)))
      .addButton((btn) =>
        btn
          .setButtonText("Move into vault")
          .setCta()
          .onClick(() => this.finish(true))
      );
  }

  onClose(): void {
    this.contentEl.empty();
    if (!this.resolved) {
      this.resolved = true;
      this.onDone(false);
    }
  }

  private finish(confirmed: boolean): void {
    if (this.resolved) return;
    this.resolved = true;
    this.onDone(confirmed);
    this.close();
  }
}

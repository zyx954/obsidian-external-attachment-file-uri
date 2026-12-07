# Attachments Outside Vault

*Formerly named External Attachment File URI. The plugin id `external-attachment-file-uri` is unchanged.*

Save pasted and dropped attachments to a folder outside your vault and insert `file:///` links to them, so large binaries never enter your vault.

![Screenshot](assets/screenshot.png)

## Features

- **Paste and drop to an external folder**: images and other files pasted or dropped into a note are saved to your external attachment folder and linked with `file:///` Markdown links. Images become embeds (`![500](file:///...)`); other files become links (`[report.pdf](file:///...)`).
- **Safe file names**: files are saved as `<timestamp>-<short hash>-<file name>`, optionally in `YYYY/MM` subfolders. Existing files are never overwritten.
- **Open and reveal**: clicking an external image opens it in the default app. Right-click an external image or a `file:///` link to show it in the system explorer, copy its path, copy the file itself (macOS), or move it into the vault.
- **Source link under images**: optionally show the original `file:///` link under each rendered external image.
- **Broken link check**: find `file:///` links in the current note that point to files that no longer exist.
- **Move into vault**: copy a note's external attachments into the vault's attachment folder and rewrite the links to `![[file name]]`. The original is moved to the system trash only when no other note links to it; otherwise it is copied.

## Getting started

After enabling the plugin, open its settings and set **External attachment folder** to an absolute path outside your vault. Until it is set, the plugin leaves paste and drop to Obsidian and shows a reminder the first time you paste or drop a file.

## Commands

| Command | What it does |
| --- | --- |
| Insert external attachment | Pick files with the system file picker and save them to the external folder. |
| Check external attachment links in current file | Report `file:///` links in the active note whose files are missing. |
| Move external attachments in current note into vault | Opens a dialog listing the note's external attachments; choose which to move or copy into the vault. |

No hotkeys are assigned by default. To add one, go to **Settings → Hotkeys** and search for "Attachments Outside Vault".

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| External attachment folder | _(empty, required)_ | Absolute path to a folder outside the vault. |
| Folder strategy | Year and month | `YYYY/MM` subfolders or a flat folder. Also used when moving attachments into the vault. |
| Insert image as embed | On | Insert images as `![](...)` instead of plain links. |
| Default image width | 500 | Images wider than this get a width in the embed. 0 = no width. |
| Show source link below external images | On | Show the `file:///` link under rendered external images. |
| Enable paste handler / Enable drop handler | On | Turn paste or drop handling on or off. |
| Block if root inside vault | On | Refuse to save when the external folder is inside the vault. |
| Excluded folders | _(empty)_ | Vault-relative folders where paste and drop are left to Obsidian. |
| Reference scan roots | _(empty)_ | Extra absolute folders searched for other notes linking to the same file before a move. The current vault is always searched. |
| Ripgrep path | _(empty)_ | Path to `rg`. Empty = look in `/opt/homebrew/bin`, `/usr/local/bin` and `/usr/bin`. |

### Moving attachments into the vault

- Files go to the attachment folder from **Settings → Files and links → Default location for new attachments** of the vault that contains the note, plus `YYYY/MM` if the folder strategy says so.
- Only image embeds are selected by default; select other files by hand.
- The link search uses [ripgrep](https://github.com/BurntSushi/ripgrep). Without it, other links cannot be checked, so every file is copied and no original is moved.
- Originals go to the system trash, never deleted outright.

## Limitations

- `file:///` links are absolute paths. They break when the folder moves or on another computer unless the same path exists there.
- Mobile devices cannot open these links; the plugin is desktop only.
- Obsidian does not track external attachments when notes are renamed or moved.
- **Copy file** in the context menu uses the macOS pasteboard and is shown on macOS only.

## Data and privacy

Settings are saved in the plugin's own `data.json` inside your vault's `.obsidian/plugins/external-attachment-file-uri/`. Attachments are written only to the external folder you configure, or into your vault when you move them in. The move-into-vault link search runs ripgrep locally on the folders you list.

The plugin makes no network requests. Nothing leaves your device.

## Installation

From Obsidian: **Settings → Community plugins → Browse**, search for "Attachments Outside Vault".

Manual: download `main.js`, `manifest.json` and `styles.css` from the latest release into `<vault>/.obsidian/plugins/external-attachment-file-uri/`, then enable the plugin in **Settings → Community plugins**.

## Development

```bash
npm install
npm run build   # type-check and bundle main.js
```

## License

MIT

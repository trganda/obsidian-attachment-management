import { App, DataAdapter, TFile, TextFileView, normalizePath } from "obsidian";
import { SETTINGS_ROOT_INFOLDER, SETTINGS_ROOT_NEXTTONOTE, SETTINGS_ROOT_OBSFOLDER } from "./lib/constant";
import { path } from "./lib/path";
import { getOverrideSetting } from "./override";
import {
  AttachmentManagementPluginSettings,
  AttachmentPathSettings,
  ExtensionOverrideSettings,
} from "./settings/settings";
import { isMarkdownFile } from "./utils";

/**
 * Return the active text file, `md` or `canvas`
 * @returns - the active file or undefined if no active file
 */
export function getActiveFile(app: App): TFile | undefined {
  const view = getActiveView(app);
  if (view == null) {
    return undefined;
  } else if (view.file == null) {
    return undefined;
  } else {
    return view.file;
  }
}

/**
 * Return the active view of text file
 * @returns - the active view of text file
 */
export function getActiveView(app: App): TextFileView | null {
  return app.workspace.getActiveViewOfType(TextFileView);
}

/**
 * Get root path to save attachment file
 * @param notePath - path of note
 * @param setting
 * @returns root path to save attachment file
 */
export function getRootPath(notePath: string, setting: AttachmentPathSettings | ExtensionOverrideSettings): string {
  let root: string;

  //@ts-ignore
  const obsmediadir = app.vault.getConfig("attachmentFolderPath");
  // debugLog("obsmediadir", obsmediadir);
  switch (setting.saveAttE) {
    case `${SETTINGS_ROOT_INFOLDER}`:
      root = path.join(setting.attachmentRoot);
      break;
    case `${SETTINGS_ROOT_NEXTTONOTE}`:
      root = path.join(notePath, setting.attachmentRoot.replace("./", ""));
      break;
    default:
      if (obsmediadir === "/") {
        // in vault root folder case
        root = obsmediadir;
      } else if (obsmediadir === "./") {
        // in current folder case
        root = path.join(notePath);
      } else if (obsmediadir.match(/\.\/.+/g) !== null) {
        // in subfolder case
        root = path.join(notePath, obsmediadir.replace("./", ""));
      } else {
        // in specified folder case
        root = obsmediadir;
      }
  }

  return root === "/" ? root : normalizePath(root);
}

/**
 * Fixed attachment root shared by every note that uses this setting.
 * `inFolderBelow` uses `attachmentRoot`. `obsFolder` counts only when Obsidian
 * itself is set to one fixed folder (not vault root, current folder, or `./sub`).
 * Returns null for `nextToNote` and for an empty, `.`, or `/` root.
 */
export function getSpecifiedFolder(app: App, setting: AttachmentPathSettings): string | null {
  let raw = "";

  if (setting.saveAttE === SETTINGS_ROOT_INFOLDER) {
    raw = setting.attachmentRoot;
  } else if (setting.saveAttE === SETTINGS_ROOT_OBSFOLDER) {
    //@ts-ignore
    const obsmediadir = app.vault.getConfig("attachmentFolderPath");
    if (typeof obsmediadir !== "string") {
      return null;
    }
    if (obsmediadir === "/" || obsmediadir === "./" || obsmediadir.match(/\.\/.+/g) !== null) {
      return null;
    }
    raw = obsmediadir;
  } else {
    return null;
  }

  const folder = normalizePath(path.join(raw));
  if (folder === "" || folder === "." || folder === "/") {
    return null;
  }
  return folder;
}

/** True when `filePath` is strictly below `folder` (`folder/…`, not `folder.md`). */
export function isInsideFolder(filePath: string, folder: string): boolean {
  return normalizePath(filePath).startsWith(normalizePath(folder) + "/");
}

/**
 * True when `note`'s own setting has a specified folder and the note lives inside it.
 * Such a note is not a rearrange source.
 */
export function isNoteInsideSpecifiedFolder(
  app: App,
  settings: AttachmentManagementPluginSettings,
  note: TFile,
): boolean {
  const { setting } = getOverrideSetting(settings, note);
  const folder = getSpecifiedFolder(app, setting);
  if (folder === null) {
    return false;
  }
  return isInsideFolder(note.path, folder);
}

/**
 * True when `owner` is outside its specified folder and `targetPath` is a markdown
 * file inside that same folder. Those linked notes are managed as attachments.
 */
export function isReferencedMarkdownAttachment(
  app: App,
  settings: AttachmentManagementPluginSettings,
  owner: TFile,
  targetPath: string,
): boolean {
  const target = app.vault.getAbstractFileByPath(targetPath);
  if (!(target instanceof TFile) || !isMarkdownFile(target.extension)) {
    return false;
  }

  const { setting } = getOverrideSetting(settings, owner);
  const folder = getSpecifiedFolder(app, setting);
  if (folder === null || isInsideFolder(owner.path, folder)) {
    return false;
  }
  return isInsideFolder(target.path, folder);
}

/** True when `filePath` lies in the global specified folder or any override's. */
export function isInsideAnySpecifiedFolder(
  app: App,
  settings: AttachmentManagementPluginSettings,
  filePath: string,
): boolean {
  const folders: string[] = [];
  const globalFolder = getSpecifiedFolder(app, settings.attachPath);
  if (globalFolder !== null) {
    folders.push(globalFolder);
  }
  for (const setting of Object.values(settings.overridePath)) {
    const folder = getSpecifiedFolder(app, setting);
    if (folder !== null) {
      folders.push(folder);
    }
  }
  return folders.some((folder) => isInsideFolder(filePath, folder));
}

export async function checkEmptyFolder(adapter: DataAdapter, path: string): Promise<boolean> {
  const exist = await adapter.exists(path, true);
  if (!exist) {
    return true;
  }

  const data = await adapter.list(path);
  if (data.files.length > 0) {
    return false;
  }

  if (data.folders.length > 0) {
    for (let i = 0; i < data.folders.length; i++) {
      return checkEmptyFolder(adapter, data.folders[i]);
    }
  }

  return true;
}

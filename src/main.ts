import { Notice, Plugin, TAbstractFile, TFile, TFolder } from "obsidian";
import {
  AttachmentManagementPluginSettings,
  AttachmentPathSettings,
  DEFAULT_SETTINGS,
  SETTINGS_TYPES,
  AttachmentManagementSettingTab,
} from "./settings/settings";
import { debugLog } from "./lib/log";
import { OverrideModal } from "./model/override";
import { initI18n, t } from "./i18n/index";
import { ConfirmModal } from "./model/confirm";
import {
  checkEmptyFolder,
  getActiveFile,
  isInsideAnySpecifiedFolder,
  isNoteInsideSpecifiedFolder,
  isReferencedMarkdownAttachment,
} from "./commons";
import { deleteOverrideSetting, getOverrideSetting, getRenameOverrideSetting, updateOverrideSetting } from "./override";
import { isAttachment, isMarkdownFile, isCanvasFile, matchExtension, md5sum } from "./utils";
import { ArrangeHandler, RearrangeType } from "./arrange";
import { CreateHandler } from "./create";
import { isExcluded } from "./exclude";
import { getMetadata } from "./settings/metadata";

export default class AttachmentManagementPlugin extends Plugin {
  settings!: AttachmentManagementPluginSettings;
  createdQueue: TFile[] = [];

  async onload() {
    await this.loadSettings();

    // Initilize i18n
    initI18n();

    console.log(`Plugin loading: ${this.manifest.name} v.${this.manifest.version}`);

    this.app.workspace.onLayoutReady(() => {
      this.initCommands();

      this.registerEvent(
        this.app.workspace.on("file-menu", async (menu, file) => {
          if (
            (file.parent && isExcluded(file.parent.path, this.settings)) ||
            isAttachment(this.app, this.settings, file)
          ) {
            return;
          }
          menu.addItem((item) => {
            item
              .setTitle(t("override.menuTitle"))
              .setIcon("image-plus")
              .onClick(async () => {
                const { setting } = getOverrideSetting(this.settings, file);
                // Deep copy
                const fileSetting = Object.assign({}, setting);
                this.overrideConfiguration(file, fileSetting);
              });
          });
        }),
      );

      this.registerEvent(
        this.app.vault.on("create", async (file: TAbstractFile) => {
          debugLog("on create event - file:", file.path);
          // only processing creatation of file, ignore folder creation
          if (!(file instanceof TFile)) {
            return;
          }

          // if the file was modified/create more than 1 second ago, the event is most likely be fired by copy file to
          // vault folder without using obsidian or sync file from remote (e.g. file manager of os), we should ignore it.
          const curentTime = new Date().getTime();
          const timeGapMs = curentTime - file.stat.mtime;
          const timeGapCs = curentTime - file.stat.ctime;
          // Canvas stays out. Markdown is queued only when it already lies in a
          // specified attachment folder; notes elsewhere are not attachments.
          if (timeGapMs > 1000 || timeGapCs > 1000 || isCanvasFile(file.extension)) {
            return;
          }
          if (isMarkdownFile(file.extension)) {
            if (!isInsideAnySpecifiedFolder(this.app, this.settings, file.path)) {
              return;
            }
          } else if (matchExtension(file.extension, this.settings.excludeExtensionPattern)) {
            debugLog("create - excluded file by extension", file);
            return;
          }

          // add the created file to queue for processing in modify event (obsidian will add link to the file that will trigger modify event)
          this.createdQueue.push(file);
        }),
      );

      this.registerEvent(
        this.app.vault.on("modify", (file: TAbstractFile) => {
          debugLog("on modify event - create queue:", this.createdQueue);
          // ignore if no file in the created queue
          if (this.createdQueue.length < 1 || !(file instanceof TFile)) {
            return;
          }

          debugLog("on modify event - file:", file.path);
          // Use cachedRead instead of adapter.process to avoid writing the file back,
          // which would cause the editor to refresh and lose cursor position/focus.
          this.app.vault.cachedRead(file).then(async (data) => {
            // One attachment per modify. Skip queue entries this note does not link,
            // so a markdown file waiting for its owner does not block a later image.
            for (const f of [...this.createdQueue]) {
              const exist = await this.app.vault.adapter.exists(f.path, true);
              if (!exist) {
                debugLog("on modify event - file does not exist:", f.path);
                this.createdQueue.remove(f);
                continue;
              }

              const link = this.app.fileManager.generateMarkdownLink(f, file.path);
              const linked =
                (file.extension == "md" && data.indexOf(link) != -1) ||
                (file.extension == "canvas" && data.indexOf(f.path) != -1);
              if (!linked) {
                continue;
              }

              if (
                isMarkdownFile(f.extension) &&
                !isReferencedMarkdownAttachment(this.app, this.settings, file, f.path)
              ) {
                continue;
              }

              new CreateHandler(this, this.settings).processAttach(f, file);
              this.createdQueue.remove(f);
              break;
            }
          });
        }),
      );

      this.registerEvent(
        // when trigger a rename event on folder, for each file/folder in this renamed folder (include itself) will trigger this event
        this.app.vault.on("rename", async (file: TAbstractFile, oldPath: string) => {
          debugLog("on rename event - new path and old path:", file.path, oldPath);

          // ignore attachment
          if (isAttachment(this.app, this.settings, file)) {
            debugLog("rename - not processing rename on attachment:", file.path);
            return;
          }

          const { setting } = getRenameOverrideSetting(this.settings, file, oldPath);
          // update the override setting
          debugLog("rename - using settings:", setting);
          if (setting.type === SETTINGS_TYPES.FOLDER || setting.type === SETTINGS_TYPES.FILE) {
            updateOverrideSetting(this.settings, file, oldPath);
            this.saveSettings();
          }
          debugLog("rename - updated settings:", setting);

          if (!this.settings.autoRenameAttachment) {
            debugLog("rename - auto rename not enabled:", this.settings.autoRenameAttachment);
            return;
          }

          if (file instanceof TFile) {
            if (file.parent && isExcluded(file.parent.path, this.settings)) {
              debugLog("rename - exclude path:", file.parent.path);
              new Notice(t("notices.fileExcluded", { path: file.path }));
              return;
            }

            // A note living in the specified folder is not rearranged. This also
            // stops a renamed in-folder markdown attachment from rearranging itself.
            if (isNoteInsideSpecifiedFolder(this.app, this.settings, file)) {
              return;
            }

            await new ArrangeHandler(this.settings, this.app).rearrangeAttachment(RearrangeType.FILE, file, oldPath);

            const oldMetadata = getMetadata(oldPath);
            const oldAttachPath = oldMetadata.getAttachmentPath(setting);
            this.app.vault.adapter.exists(oldAttachPath, true).then((exists) => {
              if (exists) {
                // check and remove the old attachment folder if it is empty
                checkEmptyFolder(this.app.vault.adapter, oldAttachPath).then((empty) => {
                  if (empty) {
                    this.app.vault.adapter.rmdir(oldAttachPath, true);
                  }
                });
              }
            });
          } else if (file instanceof TFolder) {
            // ignore rename event of folder
            return;
          }
        }),
      );

      this.registerEvent(
        this.app.vault.on("delete", async (file: TAbstractFile) => {
          debugLog("on delete event - file path:", file.path);

          if (
            (file.parent && isExcluded(file.parent.path, this.settings)) ||
            isAttachment(this.app, this.settings, file)
          ) {
            debugLog("delete - exclude path or the file is an attachment:", file.path);
            return;
          }

          if (file instanceof TFile) {
            const oldMetadata = getMetadata(file.path);
            const { setting } = getOverrideSetting(this.settings, file);
            const oldAttachPath = oldMetadata.getAttachmentPath(setting);
            this.app.vault.adapter.exists(oldAttachPath, true).then((exists) => {
              if (exists) {
                // check and remove the old attachment folder if it is empty
                checkEmptyFolder(this.app.vault.adapter, oldAttachPath).then((empty) => {
                  if (empty) {
                    this.app.vault.adapter.rmdir(oldAttachPath, true);
                  }
                });
              }
            });
          }

          if (deleteOverrideSetting(this.settings, file)) {
            await this.saveSettings();
            new Notice(t("notices.overrideRemoved", { path: file.path }));
          }
        }),
      );

      // This adds a settings tab so the user can configure various aspects of the plugin
      this.addSettingTab(new AttachmentManagementSettingTab(this.app, this));
    });
  }

  async overrideConfiguration(file: TAbstractFile, setting: AttachmentPathSettings) {
    new OverrideModal(this, file, setting).open();
  }

  /**
   * Initializes and registers the plugin's commands
   * This method is responsible for setting up the user interface by adding various commands.
   * These commands include settings overrides, resetting settings, clearing unused original name storage,
   * and rearranging attachments.
   *
   * Note: The actual implementation of each command is not included in this method and needs to be
   * defined separately asynchronously.
   *
   * Warning: Make sure you have checked for errors while implementing the functionality of each command.
   */
  initCommands() {
    this.addCommand({
      id: "attachment-management-rearrange-all-links",
      name: t("commands.rearrangeAllLinks"),
      callback: async () => {
        new ConfirmModal(this).open();
      },
    });

    this.addCommand({
      id: "attachment-management-rearrange-active-links",
      name: t("commands.rearrangeActiveLinks"),
      callback: async () => {
        new ArrangeHandler(this.settings, this.app).rearrangeAttachment(RearrangeType.ACTIVE).finally(() => {
          new Notice(t("notices.arrangeCompleted"));
        });
      },
    });

    this.addCommand({
      id: "attachment-management-override-setting",
      name: "Overriding setting",
      checkCallback: (checking: boolean) => {
        const file = getActiveFile(this.app);

        if (file) {
          if (isAttachment(this.app, this.settings, file)) {
            return true;
          }

          if (!checking) {
            if (file.parent && isExcluded(file.parent.path, this.settings)) {
              new Notice(t("notices.fileExcluded", { path: file.path }));
              return true;
            }
            const { setting } = getOverrideSetting(this.settings, file);
            const fileSetting = Object.assign({}, setting);
            this.overrideConfiguration(file, fileSetting);
          }
          return true;
        }
        return false;
      },
    });

    this.addCommand({
      id: "attachment-management-reset-override-setting",
      name: t("commands.resetOverrideSetting"),
      checkCallback: (checking: boolean) => {
        const file = getActiveFile(this.app);
        if (file) {
          if (isAttachment(this.app, this.settings, file)) {
            return true;
          }

          if (!checking) {
            if (file.parent && isExcluded(file.parent.path, this.settings)) {
              new Notice(t("notices.fileExcluded", { path: file.path }));
              return true;
            }
            delete this.settings.overridePath[file.path];
            this.saveSettings().finally(() => {
              new Notice(t("notices.resetAttachmentSetting", { path: file.path }));
            });
          }
          return true;
        }
        return false;
      },
    });

    this.addCommand({
      id: "attachment-management-clear-unused-originalname-storage",
      name: t("commands.clearUnusedStorage"),
      callback: async () => {
        const attachments = await new ArrangeHandler(this.settings, this.app).getAttachmentsInVault(
          this.settings,
          RearrangeType.LINKS,
        );
        const validMd5s = new Set<string>();
        for (const attachs of Object.values(attachments)) {
          for (const attach of attachs) {
            const link = decodeURI(attach);
            const linkFile = this.app.vault.getAbstractFileByPath(link);
            if (linkFile instanceof TFile) {
              validMd5s.add(await md5sum(this.app.vault.adapter, linkFile));
            }
          }
        }
        this.settings.originalNameStorage = this.settings.originalNameStorage.filter((s) => validMd5s.has(s.md5));
        debugLog("clearUnusedOriginalNameStorage - storage:", this.settings.originalNameStorage);
        await this.saveSettings();
      },
    });
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  async onunload() {
    console.log("unloading attachment management.");
    // Clear the queue of created file.
    this.createdQueue = [];
  }
}

import { ItemView, WorkspaceLeaf, Menu, Notice, setIcon } from "obsidian";
import {
  VIEW_TYPE_TERMINAL,
  DEFAULT_SETTINGS,
  PluginSettings,
  LayoutNode,
  SplitDirection,
  DropSide,
} from "./types";
import { TerminalManager, TerminalGroup, paneIds } from "./TerminalManager";
import { TerminalInstance, PaneDirection } from "./TerminalInstance";
import { getTheme } from "./ThemeManager";
import { getAllProfiles } from "./ShellProfile";
import { RenameModal, ConfirmCloseModal, ConfirmModal } from "./modals";

type SplitNode = Extract<LayoutNode, { type: "split" }>;

/** What is being dragged: one terminal (a row of the side list) or a whole tab (a header tab). */
type DragSource = { kind: "pane"; id: string } | { kind: "group"; id: string };

/** Where a drag over the side list or the header tabs would put the dragged terminal or tab. */
interface TabSlot {
  beforeGroupId: string | null; // null: at the end
  markEl: HTMLElement | null; // the item that shows the insertion line
  markCls: "drop-before" | "drop-after";
  hoverGroupId: string | null; // the tab under the pointer
  noop: boolean; // dropping here would leave everything where it is
}

/** The pane a drag is over, and the edge of it the dragged terminal would land on. */
interface PaneTarget {
  id: string;
  side: DropSide;
  rect: DOMRect;
}

// A pane can't be dragged smaller than this share of its split
const MIN_PANE_SHARE = 0.1;

const LIST_MIN_WIDTH = 100;

// A private type, so the editor and other drop targets ignore a dragged terminal
const DRAG_MIME = "application/x-obsidian-terminal";

// Hovering a tab this long during a drag shows its panes, so the terminal can be dropped beside them
const HOVER_ACTIVATE_MS = 600;

export class TerminalView extends ItemView {
  private manager: TerminalManager;
  private tabBarEl: HTMLElement;
  private bodyEl: HTMLElement; // the terminals and, beside them, the list of terminals
  private terminalContainerEl: HTMLElement;
  private layoutEl: HTMLElement; // the active tab's panes
  private parkingEl: HTMLElement; // hidden home for the terminals of other tabs
  private listEl: HTMLElement; // VS Code-style list of every terminal
  private listSashEl: HTMLElement;
  private dropOverlayEl: HTMLElement; // shows where a dragged terminal would land
  private terminalContainers: Map<string, HTMLElement> = new Map();
  private renderedLayout: string | null = null; // shape layoutEl shows, so focus changes don't rebuild it

  // Search overlay (shared, controls the active terminal)
  private searchOverlayEl: HTMLElement | null = null;
  private searchInputEl: HTMLInputElement | null = null;
  private searchVisible = false;

  // Drag and drop
  private drag: DragSource | null = null;
  private hoverActivate: { groupId: string; timer: number } | null = null;

  private renamingId: string | null = null; // terminal being renamed in the list
  private chromeDirty = false; // header and list wait for a drag or rename to end before rebuilding

  settings: PluginSettings;
  private vaultPath: string;

  // Exposed for main.ts to push tab-count updates to the status bar
  onTabCountChanged: ((count: number) => void) | null = null;

  // Set by main.ts so "Close panel" saves the session the same way the toggle command does
  onRequestClosePanel: (() => void) | null = null;

  // Set by main.ts to save settings the view changed itself (the list width)
  onPersistSettings: (() => void) | null = null;

  constructor(
    leaf: WorkspaceLeaf,
    settings: PluginSettings,
    vaultPath: string,
    getInjectedEnv?: () => Record<string, string>
  ) {
    super(leaf);
    this.settings = settings;
    this.vaultPath = vaultPath;
    this.manager = new TerminalManager(settings, vaultPath, getInjectedEnv);
  }

  getViewType(): string {
    return VIEW_TYPE_TERMINAL;
  }

  getDisplayText(): string {
    return "Terminal";
  }

  getIcon(): string {
    return "terminal";
  }

  getManager(): TerminalManager {
    return this.manager;
  }

  async onOpen(): Promise<void> {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("obsidian-terminal-panel");
    this.applyHeaderMode();

    this.tabBarEl = contentEl.createDiv({ cls: "terminal-tab-bar" });

    this.bodyEl = contentEl.createDiv({ cls: "terminal-body" });
    this.terminalContainerEl = this.bodyEl.createDiv({
      cls: "terminal-render-area",
    });
    this.layoutEl = this.terminalContainerEl.createDiv({ cls: "terminal-layout" });
    this.parkingEl = this.terminalContainerEl.createDiv({ cls: "terminal-parking" });
    this.dropOverlayEl = this.terminalContainerEl.createDiv({ cls: "terminal-drop-overlay" });
    this.listSashEl = this.bodyEl.createDiv({ cls: "terminal-sash mod-row terminal-list-sash" });
    this.listEl = this.bodyEl.createDiv({ cls: "terminal-list" });

    this.buildSearchOverlay();
    this.buildContextMenu();
    this.registerPaneDropTarget();
    this.registerTabDropTarget(this.listEl, ".terminal-list-group", false);
    this.registerListSash();

    this.manager.onTabsChanged = () => {
      this.renderChrome();
      this.onTabCountChanged?.(this.manager.count);
    };
    this.manager.onTitleChanged = (id) => this.updateTitle(id);
    this.manager.onActiveChanged = () => this.syncLayout();
    this.manager.onLayoutChanged = () => this.syncLayout();

    // Restore previous session or create a fresh terminal
    const saved = this.settings.__session;
    if (this.settings.restoreTabs && saved && saved.tabs.length > 0) {
      this.manager.restore(saved);
    } else {
      this.manager.createTerminal();
    }

    this.renderChrome();
    this.syncLayout();
    this.onTabCountChanged?.(this.manager.count);
  }

  async onClose(): Promise<void> {
    // Save the session here, not only in the plugin's onunload: when the plugin is reloaded or updated,
    // Obsidian closes this view before onunload runs
    if (this.settings.restoreTabs) {
      this.serializeSession();
      this.onPersistSettings?.();
    }
    this.cancelHoverActivate();
    this.drag = null;
    this.manager.disposeAll();
    this.terminalContainers.clear();
    this.onTabCountChanged?.(0);
  }

  onResize(): void {
    for (const id of this.visiblePaneIds()) {
      this.manager.getInstance(id)?.fit();
    }
  }

  // ------ Header and terminal list ------

  /**
   * Rebuild the header and the side list after terminals were added, closed or moved. Titles and focus are
   * updated in place instead (see updateTitle and updateActiveState): programs like Claude Code retitle their
   * terminal many times a second, and a rebuild would reset scrolling and cut a drag short.
   */
  private renderChrome(): void {
    if (this.drag || this.renamingId) {
      this.chromeDirty = true;
      return;
    }
    this.chromeDirty = false;
    this.buildTabBar();
    this.buildList();
    this.updateActiveState();
  }

  /** The side list shows once there are two terminals or more, like VS Code. */
  private listVisible(): boolean {
    return this.settings.terminalList !== "tabs" && this.manager.count > 1;
  }

  // One VS Code-style header row: panel title, then the terminal tabs (or, with the side list, the name of a
  // lone terminal), then actions on the right.
  private buildTabBar(): void {
    const scrollLeft = this.tabBarEl.querySelector(".terminal-tabs")?.scrollLeft ?? 0;
    this.tabBarEl.empty();

    this.tabBarEl.createDiv({ cls: "terminal-panel-title", text: "Terminal" });

    if (this.settings.terminalList === "tabs") {
      this.buildHeaderTabs(scrollLeft);
    } else if (!this.listVisible()) {
      this.buildHeaderTitle();
    }

    const actionsEl = this.tabBarEl.createDiv({ cls: "terminal-panel-actions" });

    const addBtn = this.addHeaderAction(actionsEl, "plus", "New terminal", () =>
      this.createNewTerminal()
    );
    addBtn.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      this.showProfileMenu(e);
    });
    this.addHeaderAction(actionsEl, "chevron-down", "New terminal with profile…", (e) =>
      this.showProfileMenu(e)
    );
    this.addHeaderAction(actionsEl, "columns-2", "Split right", () => this.splitActive("right"));
    this.addHeaderAction(actionsEl, "rows-2", "Split down", () => this.splitActive("down"));
    this.addHeaderAction(actionsEl, "trash-2", "Kill terminal", () => this.closeActiveTab());
    this.addHeaderAction(actionsEl, "more-horizontal", "More actions", (e) =>
      this.showMoreMenu(e)
    );
  }

  /** With a single terminal the side list is hidden, so the header names it instead. */
  private buildHeaderTitle(): void {
    const instance = this.manager.getActiveInstance();
    if (!instance) return;
    const titleEl = this.tabBarEl.createDiv({ cls: "terminal-header-title" });
    setIcon(titleEl.createSpan({ cls: "terminal-tab-icon" }), this.profileIcon(instance.profileId));
    titleEl.createSpan({ cls: "terminal-header-title-label", text: instance.title });
  }

  // Terminal tabs in the header. A tab can hold several split panes; its label lists their titles, like a
  // VS Code terminal group.
  private buildHeaderTabs(scrollLeft: number): void {
    const tabsWrapper = this.tabBarEl.createDiv({ cls: "terminal-tabs" });

    for (const group of this.manager.groups) {
      const title = this.groupTitle(group);
      const tabEl = tabsWrapper.createDiv({
        cls: "terminal-tab",
        attr: { "aria-label": title, "data-tooltip-position": "top" },
      });
      tabEl.dataset.groupId = group.id;
      tabEl.draggable = true;

      const iconEl = tabEl.createSpan({ cls: "terminal-tab-icon" });
      const focused = this.manager.getInstance(group.activePaneId);
      setIcon(
        iconEl,
        group.root.type === "split"
          ? this.splitIcon(group.root)
          : this.profileIcon(focused?.profileId)
      );

      tabEl.createSpan({ cls: "terminal-tab-label", text: title });

      const closeBtn = tabEl.createSpan({ cls: "terminal-tab-close" });
      setIcon(closeBtn, "x");
      closeBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.requestCloseGroup(group.id);
      });

      tabEl.addEventListener("click", () => {
        this.manager.setActive(group.activePaneId);
      });

      tabEl.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        const menu = new Menu();
        menu.addItem((item) =>
          item
            .setTitle("Rename")
            .setIcon("pencil")
            .onClick(() => this.renameTab(group.activePaneId))
        );
        menu.addItem((item) =>
          item
            .setTitle("Split right")
            .setIcon("columns-2")
            .onClick(() => this.splitActive("right", group.activePaneId))
        );
        menu.addItem((item) =>
          item
            .setTitle("Split down")
            .setIcon("rows-2")
            .onClick(() => this.splitActive("down", group.activePaneId))
        );
        menu.addSeparator();
        menu.addItem((item) =>
          item
            .setTitle("Close")
            .setIcon("x")
            .onClick(() => this.requestCloseGroup(group.id))
        );
        menu.addItem((item) =>
          item
            .setTitle("Close others")
            .setIcon("x-circle")
            .onClick(() => this.closeOtherTabs(group.id))
        );
        menu.showAtMouseEvent(e);
      });

      // Drag to reorder, or onto a pane to split it
      tabEl.addEventListener("dragstart", (e) => this.beginDrag({ kind: "group", id: group.id }, tabEl, e));
      tabEl.addEventListener("dragend", () => this.endDrag());
    }

    // A vertical mouse wheel scrolls the tabs sideways (trackpads already can)
    tabsWrapper.addEventListener(
      "wheel",
      (e: WheelEvent) => {
        if (tabsWrapper.scrollWidth <= tabsWrapper.clientWidth) return;
        if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
        e.preventDefault();
        tabsWrapper.scrollLeft += e.deltaY;
      },
      { passive: false }
    );
    this.registerTabDropTarget(tabsWrapper, ".terminal-tab", true);
    tabsWrapper.scrollLeft = scrollLeft;
  }

  /**
   * The side list, like VS Code's terminal tabs: one row per terminal, tab by tab. The panes of a split tab
   * are joined by a ┌ ├ └ line. Click a row to show it, double-click to rename, drag it to reorder, onto a pane to
   * split that pane, or out of its split to give it a tab of its own.
   */
  private buildList(): void {
    const visible = this.listVisible();
    this.bodyEl.toggleClass("has-list", visible);
    this.bodyEl.toggleClass("mod-list-left", this.settings.terminalList === "left");
    this.listEl.style.width = `${this.settings.terminalListWidth}px`;

    const scrollTop = this.listEl.scrollTop;
    this.listEl.empty();
    if (!visible) return;

    for (const group of this.manager.groups) {
      const groupEl = this.listEl.createDiv({ cls: "terminal-list-group" });
      groupEl.dataset.groupId = group.id;
      const ids = paneIds(group.root);
      ids.forEach((id, i) => {
        const instance = this.manager.getInstance(id);
        if (instance) this.buildListItem(groupEl, instance, i, ids.length);
      });
    }
    this.listEl.scrollTop = scrollTop;
  }

  private buildListItem(
    groupEl: HTMLElement,
    instance: TerminalInstance,
    index: number,
    paneCount: number
  ): void {
    const id = instance.id;
    const itemEl = groupEl.createDiv({
      cls: "terminal-list-item",
      attr: {
        "aria-label": instance.title,
        "data-tooltip-position": this.settings.terminalList === "left" ? "right" : "left",
      },
    });
    itemEl.dataset.termId = id;
    itemEl.draggable = true;

    if (paneCount > 1) {
      // A line joining the panes of the split, drawn ┌ ├ └ (see styles.css)
      const end = index === 0 ? " mod-first" : index === paneCount - 1 ? " mod-last" : "";
      itemEl.createSpan({ cls: `terminal-list-tree${end}` });
    }
    setIcon(itemEl.createSpan({ cls: "terminal-list-icon" }), this.profileIcon(instance.profileId));
    itemEl.createSpan({ cls: "terminal-list-label", text: instance.title });

    const actionsEl = itemEl.createDiv({ cls: "terminal-list-actions" });
    for (const btn of [
      this.addHeaderAction(actionsEl, "columns-2", "Split terminal", () => this.splitActive("right", id), "terminal-list-action"),
      this.addHeaderAction(actionsEl, "trash-2", "Kill terminal", () => this.requestCloseTab(id), "terminal-list-action"),
    ]) {
      btn.addEventListener("dblclick", (e) => e.stopPropagation());
    }

    itemEl.addEventListener("click", () => {
      if (this.manager.activeId === id) instance.terminal.focus();
      else this.manager.setActive(id);
    });
    itemEl.addEventListener("dblclick", () => this.startInlineRename(id));
    itemEl.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      this.showListItemMenu(e, id);
    });
    itemEl.addEventListener("dragstart", (e) => this.beginDrag({ kind: "pane", id }, itemEl, e));
    itemEl.addEventListener("dragend", () => this.endDrag());
  }

  private showListItemMenu(e: MouseEvent, id: string): void {
    const group = this.manager.groupOf(id);
    const menu = new Menu();
    menu.addItem((item) =>
      item
        .setTitle("Rename")
        .setIcon("pencil")
        // After the menu has closed and given focus back, or the rename box would lose it at once
        .onClick(() => window.setTimeout(() => this.startInlineRename(id), 50))
    );
    menu.addItem((item) =>
      item.setTitle("Split right").setIcon("columns-2").onClick(() => this.splitActive("right", id))
    );
    menu.addItem((item) =>
      item.setTitle("Split down").setIcon("rows-2").onClick(() => this.splitActive("down", id))
    );
    if (group && group.root.type === "split") {
      menu.addItem((item) =>
        item.setTitle("Unsplit").setIcon("square").onClick(() => this.manager.unsplit(id))
      );
    }
    menu.addSeparator();
    menu.addItem((item) =>
      item.setTitle("Kill terminal").setIcon("trash-2").onClick(() => this.requestCloseTab(id))
    );
    menu.showAtMouseEvent(e);
  }

  /** Mark the focused terminal and its tab, and scroll them into view. Runs on every focus change. */
  private updateActiveState(): void {
    const activeId = this.manager.activeId;
    const groupId = this.manager.getActiveGroup()?.id;

    this.tabBarEl.querySelectorAll<HTMLElement>(".terminal-tab").forEach((el) => {
      el.toggleClass("is-active", el.dataset.groupId === groupId);
    });
    this.listEl.querySelectorAll<HTMLElement>(".terminal-list-group").forEach((el) => {
      el.toggleClass("is-active", el.dataset.groupId === groupId);
    });
    this.listEl.querySelectorAll<HTMLElement>(".terminal-list-item").forEach((el) => {
      el.toggleClass("is-active", el.dataset.termId === activeId);
    });

    const tabsEl = this.tabBarEl.querySelector<HTMLElement>(".terminal-tabs");
    const activeTab = this.tabBarEl.querySelector<HTMLElement>(".terminal-tab.is-active");
    if (tabsEl && activeTab) revealWithin(tabsEl, activeTab, true);
    const activeItem = this.listEl.querySelector<HTMLElement>(".terminal-list-item.is-active");
    if (activeItem) revealWithin(this.listEl, activeItem, false);
  }

  /** Show a terminal's new title wherever it appears. */
  private updateTitle(id: string): void {
    const instance = this.manager.getInstance(id);
    if (!instance) return;

    const itemEl = findByData(this.listEl, ".terminal-list-item", "termId", id);
    if (itemEl) {
      itemEl.setAttr("aria-label", instance.title);
      itemEl.querySelector(".terminal-list-label")?.setText(instance.title);
    }

    const group = this.manager.groupOf(id);
    const tabEl = group ? findByData(this.tabBarEl, ".terminal-tab", "groupId", group.id) : null;
    if (group && tabEl) {
      const title = this.groupTitle(group);
      tabEl.setAttr("aria-label", title);
      tabEl.querySelector(".terminal-tab-label")?.setText(title);
    }

    if (id === this.manager.activeId) {
      this.tabBarEl.querySelector(".terminal-header-title-label")?.setText(instance.title);
    }
  }

  /** Rename a terminal in place in the side list (Enter keeps, Esc cancels). Without the list, a dialog. */
  private startInlineRename(id: string): void {
    const instance = this.manager.getInstance(id);
    const itemEl = findByData(this.listEl, ".terminal-list-item", "termId", id);
    const labelEl = itemEl?.querySelector(".terminal-list-label");
    if (!instance || !itemEl || !labelEl || this.renamingId || this.drag) {
      if (instance && !this.renamingId) this.renameTab(id);
      return;
    }

    this.renamingId = id;
    itemEl.draggable = false;
    itemEl.addClass("is-renaming");
    const input = createEl("input", {
      cls: "terminal-list-rename",
      type: "text",
      value: instance.title,
    });
    labelEl.replaceWith(input);
    input.focus();
    input.select();

    let finished = false;
    const finish = (save: boolean): void => {
      if (finished) return;
      finished = true;
      const name = input.value.trim();
      this.renamingId = null;
      this.renderChrome();
      if (save && name && name !== instance.title) instance.setTitle(name);
      this.manager.getActiveInstance()?.terminal.focus();
    };
    input.addEventListener("keydown", (e: KeyboardEvent) => {
      e.stopPropagation();
      if (e.key === "Enter") {
        e.preventDefault();
        finish(true);
      } else if (e.key === "Escape") {
        e.preventDefault();
        finish(false);
      }
    });
    input.addEventListener("blur", () => finish(true));
    // Clicks in the box edit the name; they mustn't reach the row (switch, rename again)
    for (const type of ["click", "dblclick", "mousedown"]) {
      input.addEventListener(type, (e) => e.stopPropagation());
    }
  }

  private profileIcon(profileId: string | undefined): string {
    return (
      getAllProfiles(this.settings.customProfiles).find((p) => p.id === profileId)?.icon ?? "terminal"
    );
  }

  private splitIcon(root: SplitNode): string {
    return root.axis === "column" ? "rows-2" : "columns-2";
  }

  private groupTitle(group: TerminalGroup): string {
    return paneIds(group.root)
      .map((id) => this.manager.getInstance(id)?.title || "Terminal")
      .join(", ");
  }

  private addHeaderAction(
    parent: HTMLElement,
    icon: string,
    label: string,
    onClick: (e: MouseEvent) => void,
    cls = "terminal-panel-action"
  ): HTMLElement {
    const btn = parent.createDiv({
      cls: `${cls} clickable-icon`,
      attr: { "aria-label": label },
    });
    setIcon(btn, icon);
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      onClick(e);
    });
    return btn;
  }

  /** Open a menu under the button that was clicked, like a dropdown. */
  private showMenuBelow(menu: Menu, e: MouseEvent): void {
    const target = e.currentTarget instanceof HTMLElement ? e.currentTarget : null;
    if (!target) {
      menu.showAtMouseEvent(e);
      return;
    }
    const rect = target.getBoundingClientRect();
    menu.showAtPosition({ x: rect.left, y: rect.bottom + 4 });
  }

  private showProfileMenu(e: MouseEvent): void {
    const menu = new Menu();
    for (const p of getAllProfiles(this.settings.customProfiles)) {
      menu.addItem((item) =>
        item
          .setTitle(p.name)
          .setIcon(p.icon)
          .onClick(() => this.createNewTerminal(p.id))
      );
    }
    this.showMenuBelow(menu, e);
  }

  private showMoreMenu(e: MouseEvent): void {
    const activeId = this.manager.activeId;
    const activeGroup = this.manager.getActiveGroup();
    const menu = new Menu();
    if (activeId) {
      menu.addItem((item) =>
        item
          .setTitle("Rename terminal")
          .setIcon("pencil")
          .onClick(() => window.setTimeout(() => this.startInlineRename(activeId), 50))
      );
      menu.addItem((item) =>
        item
          .setTitle("Clear terminal")
          .setIcon("eraser")
          .onClick(() => this.manager.getActiveInstance()?.clear())
      );
    }
    menu.addItem((item) =>
      item.setTitle("Find in terminal").setIcon("search").onClick(() => this.showSearch())
    );
    menu.addSeparator();
    if (activeGroup && this.manager.groups.length > 1) {
      menu.addItem((item) =>
        item
          .setTitle("Close other tabs")
          .setIcon("x-circle")
          .onClick(() => this.closeOtherTabs(activeGroup.id))
      );
    }
    menu.addItem((item) =>
      item.setTitle("Close panel").setIcon("x").onClick(() => this.requestClosePanel())
    );
    this.showMenuBelow(menu, e);
  }

  /** Closing the panel ends every shell in it, so ask first when any are running. */
  private requestClosePanel(): void {
    const close = (): void => {
      if (this.onRequestClosePanel) this.onRequestClosePanel();
      else this.leaf.detach();
    };
    const running = this.manager.tabs.filter(
      (t) => this.manager.getInstance(t.id)?.isRunning
    ).length;
    if (!this.settings.confirmOnClose || running === 0) {
      close();
      return;
    }
    const shells = running === 1 ? "the running shell" : `all ${running} running shells`;
    const after = this.settings.restoreTabs
      ? " The tabs come back, with new shells, the next time you open the terminal."
      : "";
    new ConfirmModal(
      this.app,
      "Close the terminal panel?",
      `This ends ${shells}.${after}`,
      "Close panel",
      close
    ).open();
  }

  /** Compact mode hides Obsidian's own tab and navigation header above the panel (see styles.css). */
  private applyHeaderMode(): void {
    this.containerEl.toggleClass("obsidian-terminal-compact", this.settings.compactHeader);
  }

  createNewTerminal(profileId?: string, cwd?: string): void {
    this.manager.createTerminal(profileId, cwd);
  }

  /** Split a pane (the focused one by default) to the right or downwards. */
  splitActive(direction: SplitDirection, paneId?: string): void {
    this.manager.splitTerminal(direction, paneId ?? this.manager.activeId);
  }

  /** Close one pane (a tab with a single pane closes with it). */
  private requestCloseTab(id: string): void {
    const instance = this.manager.getInstance(id);
    const title = instance?.title ?? "Terminal";
    if (this.settings.confirmOnClose && instance?.isRunning) {
      new ConfirmCloseModal(this.app, title, () => this.closeTab(id)).open();
    } else {
      this.closeTab(id);
    }
  }

  private closeTab(id: string): void {
    this.dropContainer(id);
    this.manager.closeTerminal(id);
    if (this.manager.count === 0) {
      this.manager.createTerminal();
    }
  }

  closeActiveTab(): void {
    if (this.manager.activeId) {
      this.requestCloseTab(this.manager.activeId);
    }
  }

  /** Close a whole tab, every pane in it. */
  private requestCloseGroup(groupId: string): void {
    const group = this.manager.groups.find((g) => g.id === groupId);
    if (!group) return;
    const running = paneIds(group.root).some((id) => this.manager.getInstance(id)?.isRunning);
    if (this.settings.confirmOnClose && running) {
      new ConfirmCloseModal(this.app, this.groupTitle(group), () => this.closeGroup(groupId)).open();
    } else {
      this.closeGroup(groupId);
    }
  }

  private closeGroup(groupId: string): void {
    const group = this.manager.groups.find((g) => g.id === groupId);
    if (!group) return;
    for (const id of paneIds(group.root)) {
      this.dropContainer(id);
    }
    this.manager.closeGroup(groupId);
    if (this.manager.count === 0) {
      this.manager.createTerminal();
    }
  }

  private closeOtherTabs(keepGroupId: string): void {
    for (const group of this.manager.groups.filter((g) => g.id !== keepGroupId)) {
      this.closeGroup(group.id);
    }
  }

  private renameTab(id: string): void {
    const instance = this.manager.getInstance(id);
    if (!instance) return;
    new RenameModal(this.app, instance.title, (newName) => {
      instance.setTitle(newName);
    }).open();
  }

  // ------ Drag and drop ------
  //
  // Drag a terminal from the side list (or a tab from the header) onto an edge of a pane to split that pane
  // and put it there; onto the list or the tab bar to move it in the tab order. Dropping a pane of a split
  // on the list gives it a tab of its own.

  private beginDrag(source: DragSource, el: HTMLElement, e: DragEvent): void {
    if (this.renamingId) {
      e.preventDefault();
      return;
    }
    this.drag = source;
    el.addClass("is-dragging");
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData(DRAG_MIME, source.id);
    }
  }

  /** Clear every trace of a drag. Safe to call twice: both drop and dragend call it. */
  private endDrag(): void {
    this.cancelHoverActivate();
    this.hideDropOverlay();
    this.clearDropMarks();
    this.contentEl
      .querySelectorAll(".terminal-tab.is-dragging, .terminal-list-item.is-dragging")
      .forEach((el) => el.removeClass("is-dragging"));
    if (!this.drag) return;
    this.drag = null;
    if (this.chromeDirty) this.renderChrome();
  }

  /** Accept drops on the side list or the header tabs, which move a terminal or tab in the tab order. */
  private registerTabDropTarget(container: HTMLElement, itemSelector: string, horizontal: boolean): void {
    container.addEventListener("dragover", (e: DragEvent) => {
      if (!this.drag) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
      const slot = this.tabSlot(container, itemSelector, horizontal, e);
      this.clearDropMarks();
      if (!slot.noop) slot.markEl?.addClass(slot.markCls);
      this.scheduleHoverActivate(slot.hoverGroupId);
    });
    container.addEventListener("dragleave", (e: DragEvent) => {
      if (isInside(container, e)) return;
      this.clearDropMarks();
      this.cancelHoverActivate();
    });
    container.addEventListener("drop", (e: DragEvent) => {
      const drag = this.drag;
      if (!drag) return;
      e.preventDefault();
      const slot = this.tabSlot(container, itemSelector, horizontal, e);
      this.endDrag();
      if (slot.noop) return;
      if (drag.kind === "pane") this.manager.movePaneToTab(drag.id, slot.beforeGroupId);
      else this.manager.moveGroup(drag.id, slot.beforeGroupId);
    });
  }

  /** Where in the tab order a drop at the pointer goes: before the first item whose middle is past it. */
  private tabSlot(container: HTMLElement, selector: string, horizontal: boolean, e: DragEvent): TabSlot {
    const items = Array.from(container.querySelectorAll<HTMLElement>(selector));
    const pos = horizontal ? e.clientX : e.clientY;
    let index = items.length;
    let hoverGroupId: string | null = null;
    for (let i = 0; i < items.length; i++) {
      const r = items[i].getBoundingClientRect();
      const start = horizontal ? r.left : r.top;
      const size = horizontal ? r.width : r.height;
      if (pos >= start && pos < start + size) hoverGroupId = items[i].dataset.groupId ?? null;
      if (index === items.length && pos < start + size / 2) index = i;
    }
    const beforeGroupId = items[index]?.dataset.groupId ?? null;
    const prevGroupId = items[index - 1]?.dataset.groupId ?? null;

    // A tab dropped right before or after itself stays put
    const moving = this.movingGroupId();
    return {
      beforeGroupId,
      markEl: items[index] ?? items[items.length - 1] ?? null,
      markCls: index < items.length ? "drop-before" : "drop-after",
      hoverGroupId,
      noop: moving !== null && (beforeGroupId === moving || prevGroupId === moving),
    };
  }

  /** The tab a drop on the list or tab bar moves as a whole: a dragged tab, or the tab of a lone terminal. */
  private movingGroupId(): string | null {
    if (!this.drag) return null;
    if (this.drag.kind === "group") return this.drag.id;
    const group = this.manager.groupOf(this.drag.id);
    return group && group.root.type === "pane" ? group.id : null;
  }

  /** Accept drops on the panes: the dragged terminal (or tab) lands on the side of the pane it was dropped on. */
  private registerPaneDropTarget(): void {
    const area = this.terminalContainerEl;
    area.addEventListener("dragover", (e: DragEvent) => {
      if (!this.drag) return;
      const target = this.paneTarget(e);
      if (!target) {
        this.hideDropOverlay();
        return;
      }
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
      this.showDropOverlay(target);
    });
    area.addEventListener("dragleave", (e: DragEvent) => {
      if (!isInside(area, e)) this.hideDropOverlay();
    });
    area.addEventListener("drop", (e: DragEvent) => {
      const drag = this.drag;
      if (!drag) return;
      e.preventDefault();
      const target = this.paneTarget(e);
      this.endDrag();
      if (!target) return;
      if (drag.kind === "pane") this.manager.movePane(drag.id, target.id, target.side);
      else this.manager.moveGroupBeside(drag.id, target.id, target.side);
    });
  }

  /** The pane under the pointer and its nearest edge; null where a drop would change nothing. */
  private paneTarget(e: DragEvent): PaneTarget | null {
    const drag = this.drag;
    if (!drag) return null;
    const panes = Array.from(this.layoutEl.querySelectorAll<HTMLElement>(".terminal-pane"));
    for (const pane of panes) {
      const rect = pane.getBoundingClientRect();
      if (e.clientX < rect.left || e.clientX >= rect.right || e.clientY < rect.top || e.clientY >= rect.bottom) {
        continue;
      }
      const id = pane.dataset.termId;
      if (!id) return null;
      // A terminal can't be dropped on itself, nor a tab on its own panes
      if (drag.kind === "pane" ? drag.id === id : this.manager.groupOf(id)?.id === drag.id) return null;
      const x = (e.clientX - rect.left) / rect.width;
      const y = (e.clientY - rect.top) / rect.height;
      const edges: [DropSide, number][] = [
        ["left", x],
        ["right", 1 - x],
        ["top", y],
        ["bottom", 1 - y],
      ];
      const side = edges.reduce((a, b) => (b[1] < a[1] ? b : a))[0];
      return { id, side, rect };
    }
    return null;
  }

  /** Shade the half of the pane the dragged terminal would take. */
  private showDropOverlay({ side, rect }: PaneTarget): void {
    const area = this.terminalContainerEl.getBoundingClientRect();
    let left = rect.left - area.left;
    let top = rect.top - area.top;
    let width = rect.width;
    let height = rect.height;
    if (side === "left" || side === "right") {
      width /= 2;
      if (side === "right") left += width;
    } else {
      height /= 2;
      if (side === "bottom") top += height;
    }
    const style = this.dropOverlayEl.style;
    style.left = `${left}px`;
    style.top = `${top}px`;
    style.width = `${width}px`;
    style.height = `${height}px`;
    this.dropOverlayEl.addClass("is-visible");
  }

  private hideDropOverlay(): void {
    this.dropOverlayEl?.removeClass("is-visible");
  }

  private clearDropMarks(): void {
    this.contentEl
      .querySelectorAll(".drop-before, .drop-after")
      .forEach((el) => el.removeClass("drop-before", "drop-after"));
  }

  /** Show the panes of the tab the drag rests on, so the terminal can be dropped beside one of them. */
  private scheduleHoverActivate(groupId: string | null): void {
    if (groupId && groupId === this.hoverActivate?.groupId) return;
    this.cancelHoverActivate();
    if (!groupId || groupId === this.manager.getActiveGroup()?.id) return;
    const timer = window.setTimeout(() => {
      this.hoverActivate = null;
      const group = this.manager.groups.find((g) => g.id === groupId);
      if (this.drag && group) this.manager.setActive(group.activePaneId);
    }, HOVER_ACTIVATE_MS);
    this.hoverActivate = { groupId, timer };
  }

  private cancelHoverActivate(): void {
    if (this.hoverActivate) window.clearTimeout(this.hoverActivate.timer);
    this.hoverActivate = null;
  }

  /** Drag the list's inner edge to resize it, double-click to reset. The width is kept in the settings. */
  private registerListSash(): void {
    const sash = this.listSashEl;
    sash.addEventListener("pointerdown", (e: PointerEvent) => {
      e.preventDefault();
      try {
        sash.setPointerCapture(e.pointerId);
      } catch {
        // not a live pointer (e.g. a synthetic event): dragging still works while over the divider
      }
      sash.addClass("is-dragging");

      const startX = e.clientX;
      const startWidth = this.listEl.getBoundingClientRect().width;
      // The list grows toward the terminals: leftwards when it sits on the right
      const sign = this.settings.terminalList === "left" ? 1 : -1;
      const max = Math.max(LIST_MIN_WIDTH, this.bodyEl.clientWidth * 0.6);

      const onMove = (ev: PointerEvent): void => {
        const width = Math.min(max, Math.max(LIST_MIN_WIDTH, startWidth + sign * (ev.clientX - startX)));
        this.settings.terminalListWidth = Math.round(width);
        this.listEl.style.width = `${this.settings.terminalListWidth}px`;
      };
      const onUp = (): void => {
        sash.removeEventListener("pointermove", onMove);
        sash.removeEventListener("pointerup", onUp);
        sash.removeEventListener("pointercancel", onUp);
        sash.removeClass("is-dragging");
        this.onPersistSettings?.();
        this.manager.getActiveInstance()?.terminal.focus();
      };
      sash.addEventListener("pointermove", onMove);
      sash.addEventListener("pointerup", onUp);
      sash.addEventListener("pointercancel", onUp);
    });

    sash.addEventListener("dblclick", () => {
      this.settings.terminalListWidth = DEFAULT_SETTINGS.terminalListWidth;
      this.listEl.style.width = `${this.settings.terminalListWidth}px`;
      this.onPersistSettings?.();
    });
  }

  // ------ Panes ------

  private visiblePaneIds(): string[] {
    const group = this.manager.getActiveGroup();
    return group ? paneIds(group.root) : [];
  }

  /** Show the active tab's panes. The DOM is rebuilt only when the tab or the shape of its layout changes. */
  private syncLayout(): void {
    const group = this.manager.getActiveGroup();
    const shape = group ? `${group.id}:${this.shapeOf(group.root)}` : "";
    if (shape !== this.renderedLayout) {
      this.renderedLayout = shape;
      this.renderLayout(group);
    }

    const activeId = this.manager.activeId;
    this.layoutEl.querySelectorAll<HTMLElement>(".terminal-pane").forEach((pane) => {
      pane.toggleClass("is-focused", pane.dataset.termId === activeId);
    });
    this.updateActiveState();

    const active = this.manager.getActiveInstance();
    requestAnimationFrame(() => {
      for (const id of this.visiblePaneIds()) {
        this.manager.getInstance(id)?.fit();
      }
      // Leave the focus in the list's rename box
      if (!this.renamingId) active?.terminal.focus();
    });
  }

  private shapeOf(node: LayoutNode): string {
    return node.type === "pane"
      ? node.id
      : `${node.axis}(${node.children.map((c) => this.shapeOf(c)).join(",")})`;
  }

  private renderLayout(group: TerminalGroup | null): void {
    // Park every terminal first: the old layout's DOM is thrown away below
    for (const container of this.terminalContainers.values()) {
      this.parkingEl.appendChild(container);
    }
    this.layoutEl.empty();

    const visible = new Set<string>();
    if (group) {
      this.layoutEl.appendChild(this.renderNode(group.root, visible));
    }

    for (const { id } of this.manager.tabs) {
      const instance = this.manager.getInstance(id);
      if (!instance) continue;
      // Hidden terminals stop measuring; visible ones observe their (possibly new) pane
      instance.detach();
      if (!visible.has(id)) continue;

      instance.onSearchToggle = () => this.toggleSearch();
      instance.onSplitRequest = (direction) => this.splitActive(direction, id);
      instance.onFocusPaneRequest = (direction) => this.focusPaneToward(direction);

      const container = this.containerFor(id);
      if (instance.terminal.element) {
        instance.reattach(container);
      } else {
        instance.attach(container);
      }
    }
  }

  private renderNode(node: LayoutNode, visible: Set<string>): HTMLElement {
    if (node.type === "pane") {
      const pane = createDiv({ cls: "terminal-pane" });
      pane.dataset.termId = node.id;
      pane.appendChild(this.containerFor(node.id));
      visible.add(node.id);
      return pane;
    }
    const split = createDiv({ cls: `terminal-split mod-${node.axis}` });
    node.children.forEach((child, i) => {
      if (i > 0) split.appendChild(this.createSash(node, i - 1, split));
      const el = this.renderNode(child, visible);
      el.style.flex = `${node.sizes[i]} 1 0`;
      split.appendChild(el);
    });
    return split;
  }

  /** The element a terminal lives in. It moves between panes and the parking area; it's never re-created. */
  private containerFor(id: string): HTMLElement {
    let container = this.terminalContainers.get(id);
    if (!container) {
      container = this.parkingEl.createDiv({ cls: "terminal-instance-container" });
      container.dataset.termId = id;
      // Clicking into a pane focuses it
      container.addEventListener("focusin", () => {
        if (this.manager.activeId !== id) this.manager.setActive(id);
      });
      this.terminalContainers.set(id, container);
    }
    return container;
  }

  private dropContainer(id: string): void {
    this.terminalContainers.get(id)?.remove();
    this.terminalContainers.delete(id);
  }

  /**
   * The divider between two panes. Dragging it moves space between its neighbours; double-clicking
   * evens out the whole split. Sizes live in the layout, so they're saved with the session.
   */
  private createSash(node: SplitNode, index: number, splitEl: HTMLElement): HTMLElement {
    const row = node.axis === "row";
    const sash = createDiv({ cls: `terminal-sash mod-${node.axis}` });

    sash.addEventListener("pointerdown", (e: PointerEvent) => {
      const prev = sash.previousElementSibling as HTMLElement | null;
      const next = sash.nextElementSibling as HTMLElement | null;
      if (!prev || !next) return;
      e.preventDefault();
      try {
        sash.setPointerCapture(e.pointerId);
      } catch {
        // not a live pointer (e.g. a synthetic event): dragging still works while over the divider
      }
      sash.addClass("is-dragging");

      const rect = splitEl.getBoundingClientRect();
      const total = row ? rect.width : rect.height;
      const start = row ? e.clientX : e.clientY;
      const a = node.sizes[index];
      const b = node.sizes[index + 1];
      const min = Math.min(MIN_PANE_SHARE, (a + b) / 2);

      const onMove = (ev: PointerEvent): void => {
        const delta = ((row ? ev.clientX : ev.clientY) - start) / total;
        const sizeA = Math.min(a + b - min, Math.max(min, a + delta));
        node.sizes[index] = sizeA;
        node.sizes[index + 1] = a + b - sizeA;
        prev.style.flex = `${sizeA} 1 0`;
        next.style.flex = `${a + b - sizeA} 1 0`;
      };
      const onUp = (): void => {
        sash.removeEventListener("pointermove", onMove);
        sash.removeEventListener("pointerup", onUp);
        sash.removeEventListener("pointercancel", onUp);
        sash.removeClass("is-dragging");
        this.manager.getActiveInstance()?.terminal.focus();
      };
      sash.addEventListener("pointermove", onMove);
      sash.addEventListener("pointerup", onUp);
      sash.addEventListener("pointercancel", onUp);
    });

    sash.addEventListener("dblclick", () => {
      node.sizes = node.sizes.map(() => 1 / node.sizes.length);
      let i = 0;
      for (const child of Array.from(splitEl.children) as HTMLElement[]) {
        if (child.hasClass("terminal-sash")) continue;
        child.style.flex = `${node.sizes[i++]} 1 0`;
      }
    });

    return sash;
  }

  /** Move focus to the nearest pane in a direction (⌥⌘ + arrow). */
  private focusPaneToward(direction: PaneDirection): void {
    const activeId = this.manager.activeId;
    const panes = Array.from(this.layoutEl.querySelectorAll<HTMLElement>(".terminal-pane"));
    const from = panes.find((p) => p.dataset.termId === activeId)?.getBoundingClientRect();
    if (!from) return;
    const horizontal = direction === "left" || direction === "right";
    const cx = from.left + from.width / 2;
    const cy = from.top + from.height / 2;

    let best: { id: string; score: number } | null = null;
    for (const pane of panes) {
      const id = pane.dataset.termId;
      if (!id || id === activeId) continue;
      const r = pane.getBoundingClientRect();
      // Distance from our edge to the pane's near edge in that direction; negative = not that way
      const ahead =
        direction === "left" ? from.left - r.right
        : direction === "right" ? r.left - from.right
        : direction === "up" ? from.top - r.bottom
        : r.top - from.bottom;
      if (ahead < -2) continue;
      const across = horizontal
        ? Math.abs(r.top + r.height / 2 - cy)
        : Math.abs(r.left + r.width / 2 - cx);
      const score = ahead + across * 2;
      if (!best || score < best.score) best = { id, score };
    }
    if (best) this.manager.setActive(best.id);
  }

  // ------ Search overlay ------

  private buildSearchOverlay(): void {
    const overlay = this.terminalContainerEl.createDiv({
      cls: "terminal-search-overlay",
    });
    overlay.style.display = "none";
    this.searchOverlayEl = overlay;

    this.searchInputEl = overlay.createEl("input", {
      type: "text",
      placeholder: "Search…",
      cls: "terminal-search-input",
    });

    this.searchInputEl.addEventListener("input", () => {
      this.runSearch(true);
    });

    this.searchInputEl.addEventListener("keydown", (e: KeyboardEvent) => {
      if (e.key === "Enter") {
        e.shiftKey ? this.searchPrev() : this.searchNext();
      } else if (e.key === "Escape") {
        this.hideSearch();
      }
    });

    const prevBtn = overlay.createEl("button", {
      cls: "terminal-search-btn",
      attr: { "aria-label": "Previous match" },
    });
    setIcon(prevBtn, "chevron-up");
    prevBtn.addEventListener("click", () => this.searchPrev());

    const nextBtn = overlay.createEl("button", {
      cls: "terminal-search-btn",
      attr: { "aria-label": "Next match" },
    });
    setIcon(nextBtn, "chevron-down");
    nextBtn.addEventListener("click", () => this.searchNext());

    const closeBtn = overlay.createEl("button", {
      cls: "terminal-search-btn",
      attr: { "aria-label": "Close search" },
    });
    setIcon(closeBtn, "x");
    closeBtn.addEventListener("click", () => this.hideSearch());
  }

  toggleSearch(): void {
    if (this.searchVisible) {
      this.hideSearch();
    } else {
      this.showSearch();
    }
  }

  showSearch(): void {
    if (!this.searchOverlayEl) return;
    this.searchVisible = true;
    this.searchOverlayEl.style.display = "";
    this.searchInputEl?.focus();
    this.searchInputEl?.select();
  }

  hideSearch(): void {
    if (!this.searchOverlayEl) return;
    this.searchVisible = false;
    this.searchOverlayEl.style.display = "none";
    this.manager.getActiveInstance()?.terminal.focus();
  }

  private runSearch(incremental = false): void {
    const term = this.searchInputEl?.value ?? "";
    if (!term) {
      this.manager.getActiveInstance()?.searchAddon.clearDecorations();
      return;
    }
    const inst = this.manager.getActiveInstance();
    if (!inst) return;
    inst.searchAddon.findNext(term, {
      incremental,
      caseSensitive: false,
      decorations: {
        matchBackground: "#ffff0040",
        matchBorder: "#ffff00",
        matchOverviewRuler: "#ffff00",
        activeMatchBackground: "#ff8c0060",
        activeMatchBorder: "#ff8c00",
        activeMatchColorOverviewRuler: "#ff8c00",
      },
    });
  }

  private searchNext(): void {
    const term = this.searchInputEl?.value ?? "";
    if (!term) return;
    const inst = this.manager.getActiveInstance();
    if (!inst) return;
    inst.searchAddon.findNext(term, {
      caseSensitive: false,
      decorations: {
        matchBackground: "#ffff0040",
        matchBorder: "#ffff00",
        matchOverviewRuler: "#ffff00",
        activeMatchBackground: "#ff8c0060",
        activeMatchBorder: "#ff8c00",
        activeMatchColorOverviewRuler: "#ff8c00",
      },
    });
  }

  private searchPrev(): void {
    const term = this.searchInputEl?.value ?? "";
    if (!term) return;
    const inst = this.manager.getActiveInstance();
    if (!inst) return;
    inst.searchAddon.findPrevious(term, {
      caseSensitive: false,
      decorations: {
        matchBackground: "#ffff0040",
        matchBorder: "#ffff00",
        matchOverviewRuler: "#ffff00",
        activeMatchBackground: "#ff8c0060",
        activeMatchBorder: "#ff8c00",
        activeMatchColorOverviewRuler: "#ff8c00",
      },
    });
  }

  // ------ Right-click context menu on terminal body ------

  private buildContextMenu(): void {
    this.terminalContainerEl.addEventListener("contextmenu", (e) => {
      const target = e.target as HTMLElement;
      // Only intercept right-clicks inside a terminal canvas/viewport, not the tab bar
      const isInTerminal = target.closest(".xterm") !== null;
      if (!isInTerminal) return;

      e.preventDefault();
      // Act on the pane that was right-clicked, not whichever had focus
      const paneId = target.closest<HTMLElement>(".terminal-instance-container")?.dataset.termId;
      if (paneId && paneId !== this.manager.activeId) this.manager.setActive(paneId);
      const inst = this.manager.getActiveInstance();
      if (!inst) return;

      const menu = new Menu();
      const hasSel = inst.terminal.getSelection().length > 0;

      if (hasSel) {
        menu.addItem((item) =>
          item.setTitle("Copy").setIcon("copy").onClick(() => {
            navigator.clipboard.writeText(inst.terminal.getSelection()).catch(() => {
              new Notice("Could not access clipboard.");
            });
          })
        );
      }

      menu.addItem((item) =>
        item.setTitle("Paste").setIcon("clipboard").onClick(() => {
          navigator.clipboard.readText().then((text) => {
            if (!text) return;
            if (this.settings.pasteSanitize && text.includes("\n")) {
              new Notice("Paste contains newlines — pasting now.", 3000);
            }
            inst.terminal.paste(text);
          }).catch(() => {
            new Notice("Could not access clipboard.");
          });
        })
      );

      menu.addItem((item) =>
        item.setTitle("Clear").setIcon("eraser").onClick(() => inst.clear())
      );

      menu.addItem((item) =>
        item.setTitle("Search").setIcon("search").onClick(() => this.showSearch())
      );

      menu.addSeparator();
      menu.addItem((item) =>
        item.setTitle("Split right").setIcon("columns-2").onClick(() => this.splitActive("right", inst.id))
      );
      menu.addItem((item) =>
        item.setTitle("Split down").setIcon("rows-2").onClick(() => this.splitActive("down", inst.id))
      );
      if (this.visiblePaneIds().length > 1) {
        menu.addItem((item) =>
          item.setTitle("Unsplit").setIcon("square").onClick(() => this.manager.unsplit(inst.id))
        );
        menu.addItem((item) =>
          item.setTitle("Close pane").setIcon("x").onClick(() => this.requestCloseTab(inst.id))
        );
      }

      menu.showAtMouseEvent(e);
    });
  }

  // ------ Public API ------

  updateSettings(settings: PluginSettings): void {
    this.settings = settings;
    this.manager.updateSettings(settings);
    this.applyHeaderMode();
    this.renderChrome(); // the list may have moved or become header tabs

    const theme = getTheme(
      settings.activeThemeId,
      settings.customThemes
    );
    this.manager.applyTheme(theme);
    this.manager.applyFont(settings.fontFamily, settings.fontSize);
  }

  refreshTheme(): void {
    const theme = getTheme(
      this.settings.activeThemeId,
      this.settings.customThemes
    );
    this.manager.applyTheme(theme);
  }

  /** Serialize current session for persistence. Called by main.ts on tabs-changed. */
  serializeSession(): void {
    // A closed view has no terminals left: keep the session it saved when it closed
    if (this.manager.count === 0) return;
    this.settings.__session = this.manager.serialize();
  }
}

/** Scroll `container` just enough to show `el`, along one axis. Unlike scrollIntoView, moves nothing else. */
function revealWithin(container: HTMLElement, el: HTMLElement, horizontal: boolean): void {
  const c = container.getBoundingClientRect();
  const r = el.getBoundingClientRect();
  if (horizontal) {
    if (r.left < c.left) container.scrollLeft -= c.left - r.left;
    else if (r.right > c.right) container.scrollLeft += r.right - c.right;
  } else {
    if (r.top < c.top) container.scrollTop -= c.top - r.top;
    else if (r.bottom > c.bottom) container.scrollTop += r.bottom - c.bottom;
  }
}

function findByData(
  root: HTMLElement,
  selector: string,
  key: "termId" | "groupId",
  value: string
): HTMLElement | null {
  return (
    Array.from(root.querySelectorAll<HTMLElement>(selector)).find((el) => el.dataset[key] === value) ??
    null
  );
}

/** Whether a drag event's pointer is inside `el` (dragleave also fires when moving onto a child). */
function isInside(el: HTMLElement, e: DragEvent): boolean {
  const r = el.getBoundingClientRect();
  return e.clientX >= r.left && e.clientX < r.right && e.clientY >= r.top && e.clientY < r.bottom;
}

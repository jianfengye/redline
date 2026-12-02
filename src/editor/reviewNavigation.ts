export type ActiveTabKind = 'redline-diff' | 'plain-text' | 'other';

export interface ActiveTabSnapshot {
  kind: ActiveTabKind;
  /** 对应的工作区文件 URI（diff tab 时为右侧 modified 文件 URI，plain-text 时为文档 URI） */
  fileUri?: string;
  tabKey: string;
  viewColumn?: number;
  line: number;
  character: number;
}

export interface PendingDiffRedirect {
  uri: string;
  tabKey: string;
  viewColumn?: number;
  newlyOpenedTab: boolean;
  initialLine: number;
  initialCharacter: number;
  selectionLine: number;
  selectionCharacter: number;
  selectionMovedByJump: boolean;
  createdAt: number;
}

export interface ReadyDiffRedirect {
  uri: string;
  tabKey: string;
  viewColumn?: number;
  line: number;
  character: number;
  closePlainTabIfStillOpen: boolean;
}

export type SelectionOrigin = 'mouse' | 'keyboard' | 'command' | 'other';

const maxLeaveGapMs = 1000;
const recentOpenedWindowMs = 1500;

/**
 * 追踪用户是否刚从 Redline 的 diff review 界面跨文件跳转到另一个有 diff 的普通文件，
 * 用于在本地未提交模式或双栏比对模式下自动把 Go to Definition 等跳转目标升级为 diff review 界面。
 */
export class ReviewJumpTracker {
  private lastActive: ActiveTabSnapshot | undefined;
  private leftActiveAt: number | undefined;
  private readonly knownPlainTabs = new Set<string>();
  private readonly recentlyOpenedPlainTabs = new Map<string, number>();
  private readonly lastKnownSelections = new Map<string, { line: number; character: number }>();
  private readonly recentJumpSelections = new Map<string, { line: number; character: number; at: number }>();
  private pending: PendingDiffRedirect | undefined;
  private redirecting = false;

  seedOpenPlainTabs(tabKeys: Iterable<string>): void {
    this.knownPlainTabs.clear();
    for (const key of tabKeys) {
      this.knownPlainTabs.add(key);
    }
  }

  setRedirecting(active: boolean): void {
    this.redirecting = active;
    if (active) {
      this.pending = undefined;
    }
  }

  isRedirecting(): boolean {
    return this.redirecting;
  }

  cancelPending(): void {
    this.pending = undefined;
  }

  hasPending(): boolean {
    return this.pending !== undefined;
  }

  recordTabsChanged(input: {
    openedPlainTabKeys: readonly string[];
    closedPlainTabKeys: readonly string[];
    now: number;
  }): void {
    for (const key of input.closedPlainTabKeys) {
      this.knownPlainTabs.delete(key);
      this.recentlyOpenedPlainTabs.delete(key);
    }
    for (const key of input.openedPlainTabKeys) {
      this.knownPlainTabs.add(key);
      this.recentlyOpenedPlainTabs.set(key, input.now);
      if (this.pending && this.pending.tabKey === key) {
        this.pending.newlyOpenedTab = true;
      }
    }
    this.pruneRecentOpened(input.now);
  }

  recordActiveEditor(
    snapshot: ActiveTabSnapshot | undefined,
    hasDiffReviewTarget: boolean,
    now: number,
  ): PendingDiffRedirect | undefined {
    this.pruneRecentOpened(now);

    if (!snapshot) {
      if (this.leftActiveAt === undefined) {
        this.leftActiveAt = now;
      }
      return undefined;
    }

    const previous = this.lastActive;
    const leaveGap = this.leftActiveAt !== undefined ? now - this.leftActiveAt : 0;
    this.leftActiveAt = undefined;

    if (snapshot.kind === 'redline-diff') {
      this.pending = undefined;
      this.lastActive = snapshot;
      if (snapshot.fileUri) {
        this.lastKnownSelections.set(snapshot.fileUri, {
          line: snapshot.line,
          character: snapshot.character,
        });
      }
      return undefined;
    }

    if (this.redirecting) {
      this.lastActive = snapshot;
      return undefined;
    }

    const prevSelection = snapshot.fileUri ? this.lastKnownSelections.get(snapshot.fileUri) : undefined;
    const recentJump = snapshot.fileUri ? this.recentJumpSelections.get(snapshot.fileUri) : undefined;
    const hadRecentJumpSelection = recentJump !== undefined && now - recentJump.at <= 300;
    const selectionChangedOnActivate =
      hadRecentJumpSelection ||
      (prevSelection !== undefined &&
        (prevSelection.line !== snapshot.line || prevSelection.character !== snapshot.character));

    if (snapshot.fileUri) {
      this.lastKnownSelections.set(snapshot.fileUri, {
        line: snapshot.line,
        character: snapshot.character,
      });
    }

    this.lastActive = snapshot;
    this.pending = undefined;

    const cameFromRedlineDiff = previous?.kind === 'redline-diff' && leaveGap <= maxLeaveGapMs;
    if (
      !cameFromRedlineDiff ||
      snapshot.kind !== 'plain-text' ||
      !snapshot.fileUri ||
      !hasDiffReviewTarget ||
      snapshot.fileUri === previous.fileUri
    ) {
      return undefined;
    }

    const recentAt = this.recentlyOpenedPlainTabs.get(snapshot.tabKey);
    const newlyOpenedTab =
      !this.knownPlainTabs.has(snapshot.tabKey) ||
      (recentAt !== undefined && now - recentAt <= recentOpenedWindowMs);

    this.knownPlainTabs.add(snapshot.tabKey);

    this.pending = {
      uri: snapshot.fileUri,
      tabKey: snapshot.tabKey,
      viewColumn: snapshot.viewColumn,
      newlyOpenedTab,
      initialLine: snapshot.line,
      initialCharacter: snapshot.character,
      selectionLine: snapshot.line,
      selectionCharacter: snapshot.character,
      selectionMovedByJump: selectionChangedOnActivate,
      createdAt: now,
    };
    return this.pending;
  }

  recordSelectionChange(input: {
    uri: string;
    line: number;
    character: number;
    origin: SelectionOrigin;
    now?: number;
  }): boolean {
    const prev = this.lastKnownSelections.get(input.uri);
    const changedFromPrev = prev === undefined || prev.line !== input.line || prev.character !== input.character;
    this.lastKnownSelections.set(input.uri, {
      line: input.line,
      character: input.character,
    });

    if (input.origin === 'mouse' || input.origin === 'keyboard') {
      // 用户主动点击或键盘移动时，不视为跳转引起的光标变更。
      return false;
    }

    if (changedFromPrev || input.origin === 'command') {
      this.recentJumpSelections.set(input.uri, {
        line: input.line,
        character: input.character,
        at: input.now ?? Date.now(),
      });
    }

    if (!this.pending || this.pending.uri !== input.uri) {
      return false;
    }

    const moved =
      input.line !== this.pending.initialLine || input.character !== this.pending.initialCharacter;
    this.pending.selectionLine = input.line;
    this.pending.selectionCharacter = input.character;
    if (moved || input.origin === 'command') {
      this.pending.selectionMovedByJump = true;
    }
    return this.pending.newlyOpenedTab || this.pending.selectionMovedByJump;
  }

  takeReadyRedirect(): ReadyDiffRedirect | undefined {
    const candidate = this.pending;
    this.pending = undefined;
    if (!candidate) {
      return undefined;
    }
    if (!candidate.newlyOpenedTab && !candidate.selectionMovedByJump) {
      return undefined;
    }
    return {
      uri: candidate.uri,
      tabKey: candidate.tabKey,
      viewColumn: candidate.viewColumn,
      line: candidate.selectionLine,
      character: candidate.selectionCharacter,
      closePlainTabIfStillOpen: candidate.newlyOpenedTab,
    };
  }

  private pruneRecentOpened(now: number): void {
    for (const [key, openedAt] of this.recentlyOpenedPlainTabs) {
      if (now - openedAt > recentOpenedWindowMs) {
        this.recentlyOpenedPlainTabs.delete(key);
      }
    }
  }
}

export function plainTabKey(uri: string, viewColumn?: number): string {
  return `${viewColumn ?? 0}\0${uri}`;
}

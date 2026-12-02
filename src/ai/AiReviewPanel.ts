import * as vscode from 'vscode';
import type { AiFileGuide, AiRepoGuide, CallerTreeNode, ChangedFunctionGuide } from './aiGuideCore';
import { defaultAiReviewModel } from './aiReviewCore';

export type AiReviewNode =
  | { kind: 'running'; title: string; detail: string }
  | { kind: 'guideRepo'; guide: AiRepoGuide }
  | { kind: 'guideFile'; guide: AiFileGuide; multiRepo: boolean }
  | { kind: 'changedFn'; repoId: string; fn: ChangedFunctionGuide }
  | { kind: 'callerNode'; repoId: string; caller: CallerTreeNode };

export class AiReviewPanel implements vscode.TreeDataProvider<AiReviewNode> {
  private readonly emitter = new vscode.EventEmitter<AiReviewNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private readonly repoGuides = new Map<string, AiRepoGuide>();
  private readonly fileGuides = new Map<string, AiFileGuide>();
  private model = defaultAiReviewModel;
  private note = '右键仓库或文件发起 AI 导审';
  private running: { title: string; detail: string } | undefined;
  private view: vscode.TreeView<AiReviewNode> | undefined;

  attach(view: vscode.TreeView<AiReviewNode>): void {
    this.view = view;
    this.publish();
  }

  setModel(model: string): void {
    this.model = model || defaultAiReviewModel;
    this.publish();
  }

  async revealSafely(): Promise<void> {
    try {
      await vscode.commands.executeCommand('redline.aiReview.focus');
      return;
    } catch {
      // 未 Reload Window 时降级使用 TreeView.reveal 或静默忽略。
    }
    const first = this.getChildren()[0];
    if (first && this.view) {
      try {
        await this.view.reveal(first, { focus: false, select: false, expand: true });
      } catch {
        // 忽略视图不可见时的 reveal 错误。
      }
    }
  }

  setRunning(title: string | undefined, detail = ''): void {
    this.running = title ? { title, detail } : undefined;
    if (title) {
      this.note = detail ? `${title} · ${detail}` : title;
    }
    this.publish();
    this.emitter.fire(undefined);
  }

  setNote(note: string): void {
    this.note = note;
    this.publish();
    this.emitter.fire(undefined);
  }

  upsertRepoGuide(guide: AiRepoGuide, customNote?: string): void {
    this.repoGuides.set(guide.repoId, guide);
    this.running = undefined;
    this.note = customNote ?? this.summaryNote();
    this.publish();
    this.emitter.fire(undefined);
  }

  getRepoGuide(repoId: string): AiRepoGuide | undefined {
    return this.repoGuides.get(repoId);
  }

  upsertGuide(guide: AiFileGuide, customNote?: string): void {
    this.fileGuides.set(`${guide.repoId}\0${guide.path}`, guide);
    this.running = undefined;
    this.note = customNote ?? this.summaryNote();
    this.publish();
    this.emitter.fire(undefined);
  }

  getGuide(repoId: string, filePath: string): AiFileGuide | undefined {
    return this.fileGuides.get(`${repoId}\0${filePath}`);
  }

  clearAll(): void {
    this.repoGuides.clear();
    this.fileGuides.clear();
    this.running = undefined;
    this.note = '已清空导审记录';
    this.publish();
    this.emitter.fire(undefined);
  }

  private summaryNote(): string {
    const repoCount = this.repoGuides.size;
    const fileCount = this.fileGuides.size;
    if (repoCount === 0 && fileCount === 0) {
      return '右键仓库或文件发起 AI 导审';
    }
    const parts: string[] = [];
    if (repoCount > 0) {
      parts.push(`仓库导审 ${repoCount}`);
    }
    if (fileCount > 0) {
      parts.push(`单文件导审 ${fileCount}`);
    }
    return parts.join(' · ');
  }

  private totalChangedFnCount(): number {
    let count = 0;
    for (const guide of this.repoGuides.values()) {
      count += guide.changedFunctions.length;
    }
    for (const guide of this.fileGuides.values()) {
      count += guide.changedFunctions.length;
    }
    return count;
  }

  getTreeItem(element: AiReviewNode): vscode.TreeItem {
    if (element.kind === 'running') {
      const item = new vscode.TreeItem(element.title, vscode.TreeItemCollapsibleState.None);
      item.description = element.detail ? `${element.detail}（点击查看日志）` : '点击查看日志';
      item.iconPath = new vscode.ThemeIcon('sync~spin');
      item.contextValue = 'redline.aiRunning';
      item.command = {
        command: 'redline.showAiReviewLog',
        title: '查看 AI 导审日志',
      };
      return item;
    }

    if (element.kind === 'guideRepo') {
      const { guide } = element;
      const hasChildren = guide.changedFunctions.length > 0;
      const item = new vscode.TreeItem(
        guide.repoName,
        hasChildren ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None,
      );
      item.description = `${guide.changedFunctions.length} 个变更/新增函数`;
      item.tooltip = `${guide.repoName} (${guide.modeLabel})\n\n${guide.overview}\n\n点击打开右侧导审面板`;
      item.iconPath = new vscode.ThemeIcon('repo');
      item.contextValue = 'redline.aiGuideRepo';
      item.command = {
        command: 'redline.openCachedRepoGuide',
        title: '打开仓库导审面板',
        arguments: [guide.repoId],
      };
      return item;
    }

    if (element.kind === 'guideFile') {
      const { guide, multiRepo } = element;
      const label = multiRepo ? `${guide.repoName} · ${guide.path}` : guide.path;
      const hasChildren = guide.changedFunctions.length > 0;
      const item = new vscode.TreeItem(
        label,
        hasChildren ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None,
      );
      item.description = `${guide.changedFunctions.length} 个变更/新增函数`;
      item.tooltip = `${guide.path}\n\n${guide.overview}\n\n点击打开右侧导审面板`;
      item.iconPath = new vscode.ThemeIcon('file-code');
      item.contextValue = 'redline.aiGuideFile';
      item.command = {
        command: 'redline.openCachedGuide',
        title: '打开文件导审面板',
        arguments: [guide.repoId, guide.path],
      };
      return item;
    }

    if (element.kind === 'changedFn') {
      const { repoId, fn } = element;
      const prefix = fn.changeKind === 'added' ? '[新增] ' : '[变更] ';
      const collapsible =
        fn.callers.length > 0 ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None;
      const item = new vscode.TreeItem(`${prefix}${fn.name}`, collapsible);
      const shortFile = fn.relPath.split('/').pop() ?? fn.relPath;
      const entryText = fn.isSelfEntrypoint
        ? '本身即入口'
        : fn.entryCount > 0
          ? `影响 ${fn.entryCount} 入口`
          : '';
      const descParts = [`${shortFile}:${fn.line}`];
      if (entryText) {
        descParts.push(entryText);
      }
      if (fn.note) {
        descParts.push(oneLine(fn.note));
      }
      item.description = descParts.join(' · ');
      item.tooltip = `${fn.relPath}:${fn.line}${fn.endLine ? `-${fn.endLine}` : ''}${fn.note ? `\n\n${fn.note}` : ''}`;
      item.iconPath =
        fn.changeKind === 'added'
          ? new vscode.ThemeIcon('diff-added', new vscode.ThemeColor('gitDecoration.addedResourceForeground'))
          : new vscode.ThemeIcon('diff-modified', new vscode.ThemeColor('gitDecoration.modifiedResourceForeground'));
      item.contextValue = 'redline.aiTreeNode';
      item.command = {
        command: 'redline.revealGuideTarget',
        title: '跳转到函数',
        arguments: [repoId, fn.relPath, fn.line, fn.uri],
      };
      return item;
    }

    const { repoId, caller } = element;
    const prefix = caller.isEntrypoint ? '[入口] ' : '';
    const collapsible =
      caller.children.length > 0
        ? caller.children.length <= 4
          ? vscode.TreeItemCollapsibleState.Expanded
          : vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.None;
    const item = new vscode.TreeItem(`${prefix}${caller.name}`, collapsible);
    const shortFile = caller.relPath.split('/').pop() ?? caller.relPath;
    item.description = `${shortFile}:${caller.line}`;
    item.tooltip = `${caller.relPath}:${caller.line}`;
    item.iconPath = caller.isEntrypoint
      ? new vscode.ThemeIcon('symbol-interface', new vscode.ThemeColor('textLink.foreground'))
      : new vscode.ThemeIcon('symbol-method');
    item.contextValue = 'redline.aiCallerNode';
    item.command = {
      command: 'redline.revealGuideTarget',
      title: '跳转到调用方',
      arguments: [repoId, caller.relPath, caller.line, caller.uri],
    };
    return item;
  }

  getChildren(element?: AiReviewNode): AiReviewNode[] {
    if (element?.kind === 'guideRepo') {
      return element.guide.changedFunctions.map((fn) => ({
        kind: 'changedFn',
        repoId: element.guide.repoId,
        fn,
      }));
    }
    if (element?.kind === 'guideFile') {
      return element.guide.changedFunctions.map((fn) => ({
        kind: 'changedFn',
        repoId: element.guide.repoId,
        fn,
      }));
    }
    if (element?.kind === 'changedFn') {
      return element.fn.callers.map((caller) => ({
        kind: 'callerNode',
        repoId: element.repoId,
        caller,
      }));
    }
    if (element?.kind === 'callerNode') {
      return element.caller.children.map((child) => ({
        kind: 'callerNode',
        repoId: element.repoId,
        caller: child,
      }));
    }
    if (element) {
      return [];
    }

    const nodes: AiReviewNode[] = [];
    if (this.running) {
      nodes.push({ kind: 'running', title: this.running.title, detail: this.running.detail });
    }

    const allRepoIds = new Set<string>();
    for (const guide of this.repoGuides.values()) {
      allRepoIds.add(guide.repoId);
    }
    for (const guide of this.fileGuides.values()) {
      allRepoIds.add(guide.repoId);
    }
    const multiRepo = allRepoIds.size > 1;

    for (const repoGuide of [...this.repoGuides.values()].reverse()) {
      nodes.push({ kind: 'guideRepo', guide: repoGuide });
    }
    for (const fileGuide of [...this.fileGuides.values()].reverse()) {
      nodes.push({ kind: 'guideFile', guide: fileGuide, multiRepo });
    }
    return nodes;
  }

  getParent(): AiReviewNode | undefined {
    return undefined;
  }

  private publish(): void {
    if (!this.view) {
      return;
    }
    this.view.description = this.model;
    this.view.message = this.note;
    const total = this.totalChangedFnCount();
    this.view.badge = total > 0 ? { value: total, tooltip: `共梳理 ${total} 个变更/新增函数` } : undefined;
  }
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

import * as vscode from 'vscode';
import { buildFileTree, type DiffFile, type TreeNode } from '../shared/diff';
import { repoHasNothingToShow, repoIsHidden, visibleRepoSelection } from './repoEntries';
import type { ReviewController } from './ReviewController';

export type ReviewNode =
  | { kind: 'repo'; repoId: string; name: string; children: ReviewNode[]; parent?: ReviewNode }
  | { kind: 'dir'; name: string; path: string; repoId: string; children: ReviewNode[]; parent?: ReviewNode }
  | { kind: 'file'; file: DiffFile; repoId: string; parent?: ReviewNode }
  | { kind: 'message'; text: string; parent?: ReviewNode };

export class ChangesTreeProvider implements vscode.TreeDataProvider<ReviewNode> {
  private readonly emitter = new vscode.EventEmitter<ReviewNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private snapshot: ReviewNode[] = [];
  private expandGeneration = 0;
  private readonly nodeGeneration = new Map<string, number>();

  constructor(private readonly controller: ReviewController) {}

  private refreshQueued = false;

  refresh(): void {
    if (this.refreshQueued) {
      return;
    }
    this.refreshQueued = true;
    queueMicrotask(() => {
      this.refreshQueued = false;
      this.emitter.fire(undefined);
    });
  }

  expandAll(): void {
    this.expandGeneration += 1;
    this.refresh();
  }

  expandNode(node: ReviewNode): void {
    const key = expandKey(node);
    if (!key) {
      return;
    }
    this.nodeGeneration.set(key, (this.nodeGeneration.get(key) ?? 0) + 1);
    this.refresh();
  }

  private generation(element: ReviewNode): number {
    let generation = this.expandGeneration;
    let current: ReviewNode | undefined = element;
    while (current) {
      const key = expandKey(current);
      if (key) {
        generation += this.nodeGeneration.get(key) ?? 0;
      }
      current = current.parent;
    }
    return generation;
  }

  getTreeItem(element: ReviewNode): vscode.TreeItem {
    if (element.kind === 'repo') {
      const repo = this.controller.repos.find((item) => item.id === element.repoId);
      const item = new vscode.TreeItem(element.name, vscode.TreeItemCollapsibleState.Expanded);
      item.id = `repo:${element.repoId}:${this.generation(element)}`;
      item.description = repoDescription(repo);
      item.iconPath = new vscode.ThemeIcon('repo');
      item.contextValue = repo?.localDiff ? 'redline.repoLocal' : 'redline.repo';
      const repoRoot = this.controller.repoUri(element.repoId);
      if (repoRoot) {
        item.resourceUri = repoRoot;
      }
      item.tooltip = repo?.localDiff
        ? '点击仓库名展开或收起改动，右侧分支图标可切换本地分支并带上未提交改动，右键可切换为分支差异模式'
        : '点击仓库名展开或收起改动，右键可切换为本地差异模式';
      return item;
    }
    if (element.kind === 'dir') {
      const item = new vscode.TreeItem(element.name, vscode.TreeItemCollapsibleState.Expanded);
      item.id = `dir:${element.repoId}:${element.path}:${this.generation(element)}`;
      item.iconPath = new vscode.ThemeIcon('folder');
      item.contextValue = 'redline.directory';
      const directoryRoot = this.controller.repoUri(element.repoId);
      if (directoryRoot) {
        item.resourceUri = vscode.Uri.joinPath(directoryRoot, element.path);
      }
      return item;
    }
    if (element.kind === 'message') {
      const item = new vscode.TreeItem(element.text, vscode.TreeItemCollapsibleState.None);
      item.iconPath = new vscode.ThemeIcon('info');
      return item;
    }
    const item = new vscode.TreeItem(element.file.path.split('/').pop() ?? element.file.path);
    item.id = `file:${element.repoId}:${element.file.path}`;
    item.description = element.file.status;
    item.tooltip = element.file.oldPath ? `${element.file.oldPath} → ${element.file.path}` : element.file.path;
    item.contextValue = `redline.change-${element.file.status}`;
    const root = this.controller.repoUri(element.repoId);
    if (root) {
      item.resourceUri = vscode.Uri.joinPath(root, element.file.path);
    }
    item.command = {
      command: 'redline.openChange',
      title: '打开变更文件',
      arguments: [element.file, element.repoId],
    };
    return item;
  }

  getParent(element: ReviewNode): ReviewNode | undefined {
    return element.parent;
  }

  directories(): ReviewNode[] {
    return collectDirectories(this.snapshot);
  }

  getChildren(element?: ReviewNode): ReviewNode[] {
    if (element?.kind === 'repo' || element?.kind === 'dir') {
      return element.children;
    }
    if (element) {
      return [];
    }
    const knownIds = this.controller.repos.map((repo) => repo.id);
    const nodes: ReviewNode[] = this.controller.repos.filter((repo) => !repoIsHidden(repo, {
      hideUnchanged: this.controller.hideUnchangedRepos,
      visibleRepoIds: this.controller.visibleRepoIds,
      knownIds,
    })).map((repo) => ({
      kind: 'repo' as const,
      repoId: repo.id,
      name: repo.name,
      children: repoChildren(repo, this.controller.visibleFilesFor(repo)),
    }));
    if (nodes.length === 0) {
      const selected = visibleRepoSelection(this.controller.visibleRepoIds, knownIds);
      const hidden = this.controller.repos.some((repo) => repoHasNothingToShow(repo, this.controller.hideUnchangedRepos) && (!selected || selected.has(repo.id)));
      nodes.push({ kind: 'message', text: this.controller.error || (hidden ? '没有差异的子仓库已隐藏' : selected ? '没有选中的仓库' : '没有找到 Git 仓库') });
    }
    assignParents(nodes);
    this.snapshot = nodes;
    return nodes;
  }
}

function expandKey(node: ReviewNode): string | undefined {
  if (node.kind === 'repo') {
    return `repo:${node.repoId}`;
  }
  if (node.kind === 'dir') {
    return `dir:${node.repoId}:${node.path}`;
  }
  return undefined;
}

export function collectDirectories(nodes: ReviewNode[]): ReviewNode[] {
  const directories: ReviewNode[] = [];
  for (const node of nodes) {
    if (node.kind === 'repo') {
      directories.push(...collectDirectories(node.children));
      continue;
    }
    if (node.kind !== 'dir') {
      continue;
    }
    directories.push(node, ...collectDirectories(node.children));
  }
  return directories;
}

function repoDescription(repo: { base: string; compare: string; files: { path: string }[]; loading: boolean; error?: string; localDiff?: boolean } | undefined): string {
  if (!repo) {
    return '';
  }
  if (repo.loading) {
    return '正在比较…';
  }
  if (repo.error) {
    return repo.error;
  }
  if (repo.localDiff) {
    return `本地未提交 · ${repo.files.length} 个改动`;
  }
  if (!repo.base || !repo.compare) {
    return '点击选择分支';
  }
  return `${repo.compare} → ${repo.base} · ${repo.files.length} 个改动`;
}

function repoChildren(
  repo: { id: string; loading: boolean; error?: string; base: string; compare: string; files: DiffFile[]; localDiff?: boolean },
  visible: DiffFile[],
): ReviewNode[] {
  if (repo.loading) {
    return [{ kind: 'message', text: repo.localDiff ? '正在读取本地差异…' : '正在比较分支…' }];
  }
  if (repo.error) {
    return [{ kind: 'message', text: repo.error }];
  }
  if (repo.localDiff) {
    if (repo.files.length === 0) {
      return [{ kind: 'message', text: '没有未提交的改动' }];
    }
    if (visible.length === 0) {
      return [{ kind: 'message', text: '单元测试文件已隐藏' }];
    }
    return toReviewNodes(buildFileTree(visible), repo.id);
  }
  if (!repo.base || !repo.compare) {
    return [{ kind: 'message', text: '点击选择基准分支和比较分支' }];
  }
  if (repo.files.length === 0) {
    return [{ kind: 'message', text: '两个分支没有差异' }];
  }
  if (visible.length === 0) {
    return [{ kind: 'message', text: '单元测试文件已隐藏' }];
  }
  return toReviewNodes(buildFileTree(visible), repo.id);
}

function assignParents(nodes: ReviewNode[], parent?: ReviewNode): void {
  for (const node of nodes) {
    node.parent = parent;
    if (node.kind === 'dir' || node.kind === 'repo') {
      assignParents(node.children, node);
    }
  }
}

function toReviewNodes(nodes: TreeNode[], repoId: string): ReviewNode[] {
  return nodes.map((node) => {
    if (node.type === 'dir') {
      return {
        kind: 'dir' as const,
        name: node.name,
        path: node.path,
        repoId,
        children: toReviewNodes(node.children ?? [], repoId),
      };
    }
    return {
      kind: 'file' as const,
      repoId,
      file: {
        status: node.status ?? 'M',
        path: node.path,
        ...(node.oldPath ? { oldPath: node.oldPath } : {}),
      },
    };
  });
}

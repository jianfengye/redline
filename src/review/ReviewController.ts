import * as vscode from 'vscode';
import { collectChangedLines, type ChangedLines } from '../editor/changeLines';
import { showsImpactMenu } from '../editor/impactMenu';
import { languageFromPath, reviewFileForPath, shouldOpenWorkspaceFile, workspaceRelativePath } from '../editor/openTarget';
import { GitService, type BranchSyncStatus } from '../git/GitService';
import { pickDefaultBranches, type BranchChoice } from '../shared/branches';
import type { DiffFile } from '../shared/diff';
import type { ChangesTreeProvider } from './ChangesTreeProvider';
import { ReviewContentProvider } from './ReviewContentProvider';
import { nextDisplayMode, normalizeDisplayMode, type DisplayMode } from './displayMode';
import { discoverWorkspaceRepos } from './discoverRepos';
import { matchRepoForMergeRequest, parseReviewRemote, type ReviewRepository } from './mrComment';
import { repoIsHidden, visibleRepoSelection } from './repoEntries';
import { reviewScheme, reviewUri } from './reviewUri';
import { filterReviewFiles } from './testFiles';
import { sep } from 'node:path';

interface ChangeDecorations {
  added: vscode.TextEditorDecorationType;
  modified: vscode.TextEditorDecorationType;
  previous: vscode.TextEditorDecorationType;
}

export interface RepoReview {
  id: string;
  uri: vscode.Uri;
  name: string;
  nested: boolean;
  git: GitService;
  base: string;
  compare: string;
  files: DiffFile[];
  branches: string[];
  current: string | null;
  alignedUpstream?: string;
  error?: string;
  loading: boolean;
  syncPrompted: Set<string>;
  localDiff: boolean;
}

export interface MergeRequestReviewTarget {
  repository: ReviewRepository;
  base: string;
  compare: string;
}

export interface MergeRequestApplyResult {
  matchedRepos: string[];
  unmatched: string[];
  warnings: string[];
}

export class ReviewController {
  repos: RepoReview[] = [];
  displayMode: DisplayMode = 'single';
  hideTestFiles: boolean;
  hideUnchangedRepos: boolean;
  visibleRepoIds: string[] | undefined;
  private active: RepoReview | undefined;
  private workspaceError: string | undefined;
  private selectedRepoId: string | undefined;
  private tree: ChangesTreeProvider | undefined;
  private view: { message?: string } | undefined;
  private selected: DiffFile | undefined;
  private decorated: vscode.TextEditor | undefined;
  private readonly highlights = new Map<string, ChangedLines>();
  private readonly loadingHighlights = new Set<string>();
  private readonly sessions = new Set<string>();
  private readonly virtualSessions = new Set<string>();
  private readonly syncPrompted = new Set<string>();
  private impactListener: ((uri: vscode.Uri, lines: number[]) => void) | undefined;
  private diffOpenedListener:
    | ((baseUri: vscode.Uri, compareUri: vscode.Uri, viewColumn?: vscode.ViewColumn) => void)
    | undefined;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly provider: ReviewContentProvider,
    private readonly decorations: ChangeDecorations,
    private readonly statusBar: vscode.StatusBarItem,
  ) {
    this.displayMode = normalizeDisplayMode(context.workspaceState.get('redline.displayMode'));
    this.hideTestFiles = context.workspaceState.get<boolean>('redline.hideTestFiles') ?? false;
    this.hideUnchangedRepos = context.workspaceState.get<boolean>('redline.hideUnchangedRepos') ?? false;
    const storedRepos = context.workspaceState.get<string[]>('redline.visibleRepoIds');
    this.visibleRepoIds = storedRepos && storedRepos.length > 0 ? storedRepos : undefined;
    void this.publishDisplayMode();
    void this.publishTestFileFilter();
    void this.publishUnchangedRepos();
    void this.publishVisibleRepos();
  }

  watchWorkspaceChanges(listener: (uri: vscode.Uri, lines: number[]) => void): void {
    this.impactListener = listener;
  }

  watchDiffOpened(listener: (baseUri: vscode.Uri, compareUri: vscode.Uri, viewColumn?: vscode.ViewColumn) => void): void {
    this.diffOpenedListener = listener;
  }

  hasDiffReviewTarget(uri: vscode.Uri): boolean {
    if (uri.scheme !== 'file') {
      return false;
    }
    const repo = this.repoContaining(uri);
    if (!repo || !this.usesDiffEditor(repo)) {
      return false;
    }
    if (!repo.localDiff && (!repo.base || !repo.compare)) {
      return false;
    }
    const file = reviewFileForPath(repo.files, workspaceRelativePath(repo.uri.fsPath, uri.fsPath));
    return Boolean(file && file.status !== 'D');
  }

  private usesDiffEditor(repo: RepoReview | undefined): boolean {
    return Boolean(repo?.localDiff || this.displayMode === 'split');
  }

  attach(tree: ChangesTreeProvider, view: { message?: string }): void {
    this.tree = tree;
    this.view = view;
  }

  hasSelection(): boolean {
    return this.selected !== undefined;
  }

  get folder(): { uri: vscode.Uri; name: string } | undefined {
    return this.active ? { uri: this.active.uri, name: this.active.name } : undefined;
  }

  get base(): string {
    return this.active?.base ?? '';
  }

  get compare(): string {
    return this.active?.compare ?? '';
  }

  get files(): DiffFile[] {
    return this.active?.files ?? [];
  }

  get current(): string | null {
    return this.active?.current ?? null;
  }

  get branches(): string[] {
    return this.active?.branches ?? [];
  }

  get loading(): boolean {
    return this.repos.some((repo) => repo.loading);
  }

  get error(): string | undefined {
    return this.workspaceError ?? this.active?.error;
  }

  get alignedUpstream(): string | undefined {
    return this.active?.alignedUpstream;
  }

  private get git(): GitService | undefined {
    return this.active?.git;
  }

  get visibleFiles(): DiffFile[] {
    return this.visibleFilesFor(this.active);
  }

  visibleFilesFor(repo: { files: DiffFile[] } | undefined): DiffFile[] {
    return filterReviewFiles(repo?.files ?? [], this.hideTestFiles);
  }

  commentRoot(uri: vscode.Uri): string | undefined {
    return this.repoContaining(uri)?.uri.fsPath;
  }

  repoIdForUri(uri: vscode.Uri): string | undefined {
    return this.repoContaining(uri)?.id;
  }

  activateRepoById(repoId: string): RepoReview | undefined {
    const repo = this.repos.find((item) => item.id === repoId);
    if (repo) {
      this.active = repo;
    }
    return repo;
  }

  async collectDiffsForAiReview(options: { repoId?: string; filePath?: string; contextLines?: number }): Promise<{
    repoId: string;
    repoName: string;
    workspacePath: string;
    localDiff: boolean;
    modeLabel: string;
    files: { path: string; status: string; patch: string }[];
  }> {
    const repo = options.repoId ? this.repos.find((item) => item.id === options.repoId) : this.active;
    if (!repo) {
      throw new Error('没有找到对应的 Git 仓库');
    }
    if (!repo.localDiff && (!repo.base || !repo.compare)) {
      throw new Error('请先选择基准分支和比较分支');
    }
    const candidates = options.filePath
      ? repo.files.filter((item) => item.path === options.filePath)
      : (() => {
          const visible = this.visibleFilesFor(repo);
          return visible.length > 0 ? visible : repo.files;
        })();
    if (candidates.length === 0) {
      throw new Error(options.filePath ? '当前文件不在本次改动列表中' : '当前两个分支间没有可预审的改动文件');
    }
    const contextLines = options.contextLines ?? 3;
    const diffs = await Promise.all(
      candidates.map(async (file) => {
        const result = repo.localDiff
          ? await repo.git.localDiffFile(file, contextLines)
          : await repo.git.diffFile(repo.base, repo.compare, file, contextLines);
        return { file, result };
      }),
    );
    const files = diffs
      .filter(({ file, result }) => !result.binary && !result.submodule && file.status !== 'D')
      .map(({ file, result }) => ({
        path: file.path,
        status: file.status,
        patch: result.patch,
      }));
    if (files.length === 0) {
      throw new Error('没有可预审的文本代码改动（已跳过二进制、子模块或纯删除文件）');
    }
    return {
      repoId: repo.id,
      repoName: repo.name,
      workspacePath: repo.uri.fsPath,
      localDiff: repo.localDiff,
      modeLabel: repo.localDiff ? '本地未提交改动' : `${repo.compare} → ${repo.base}`,
      files,
    };
  }

  async openFindingLocation(
    repoId: string,
    path: string,
    line: number,
    viewColumn?: vscode.ViewColumn,
  ): Promise<void> {
    const repo = this.repos.find((item) => item.id === repoId);
    const file = repo?.files.find((item) => item.path === path);
    const selection = lineToSelection(line);
    if (file && repo && (repo.localDiff || (repo.base && repo.compare))) {
      const editor = await this.openChange(file, repoId, viewColumn, selection);
      if (editor) {
        revealEditorSelection(editor, selection);
      }
      return;
    }
    if (repo) {
      try {
        const document = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(repo.uri, path));
        const editor = await vscode.window.showTextDocument(document, {
          preview: true,
          ...(viewColumn !== undefined ? { viewColumn } : {}),
        });
        revealEditorLine(editor, line);
      } catch {
        // 文件打不开时忽略。
      }
    }
  }

  repoUri(repoId: string): vscode.Uri | undefined {
    return this.repos.find((repo) => repo.id === repoId)?.uri;
  }

  fileUri(path: string): vscode.Uri | undefined {
    const owning = this.repos.find((repo) => repo.files.some((file) => file.path === path)) ?? this.active;
    return owning ? vscode.Uri.joinPath(owning.uri, path) : undefined;
  }

  activateForUri(uri: vscode.Uri | undefined): boolean {
    const repo = uri ? this.repoContaining(uri) : undefined;
    if (!repo || repo.id === this.active?.id) {
      return false;
    }
    this.active = repo;
    return true;
  }

  async toggleTestFiles(): Promise<void> {
    this.hideTestFiles = !this.hideTestFiles;
    await this.context.workspaceState.update('redline.hideTestFiles', this.hideTestFiles);
    await this.publishTestFileFilter();
    this.refresh();
  }

  async toggleUnchangedRepos(): Promise<void> {
    this.hideUnchangedRepos = !this.hideUnchangedRepos;
    await this.context.workspaceState.update('redline.hideUnchangedRepos', this.hideUnchangedRepos);
    await this.publishUnchangedRepos();
    this.refresh();
  }

  async pickVisibleRepos(): Promise<void> {
    if (this.repos.length === 0) {
      void vscode.window.showInformationMessage('没有找到 Git 仓库');
      return;
    }
    const knownIds = this.repos.map((repo) => repo.id);
    const filtering = visibleRepoSelection(this.visibleRepoIds, knownIds);
    const selected = await vscode.window.showQuickPick(
      this.repos.map((repo) => ({
        label: repo.name,
        description: repoPickerDescription(repo),
        picked: filtering ? filtering.has(repo.id) : false,
        repoId: repo.id,
      })),
      {
        canPickMany: true,
        title: '选择要显示的仓库',
        placeHolder: '可多选，确定后只显示勾选的仓库',
      },
    );
    if (!selected) {
      return;
    }
    if (selected.length === 0) {
      void vscode.window.showInformationMessage('请至少选择一个仓库');
      return;
    }
    await this.applyVisibleRepos(selected.map((item) => item.repoId));
  }

  async showAllRepos(): Promise<void> {
    await this.applyVisibleRepos(undefined);
  }

  async applyMergeRequestTargets(targets: readonly MergeRequestReviewTarget[]): Promise<MergeRequestApplyResult> {
    if (this.repos.length === 0) {
      await this.loadWorkspace();
    }
    const repoInfos = await Promise.all(
      this.repos.map(async (repo) => {
        let remote: ReviewRepository | undefined;
        try {
          remote = parseReviewRemote(await repo.git.originUrl());
        } catch {
          remote = undefined;
        }
        const folderName = repo.uri.fsPath.split(sep).filter(Boolean).pop() ?? repo.name;
        return { repo, folderName, remote };
      }),
    );
    const unmatched: string[] = [];
    const matchedById = new Map<string, { repo: RepoReview; base: string; compare: string }>();
    for (const target of targets) {
      const matched = matchRepoForMergeRequest(target.repository, repoInfos);
      if (!matched) {
        unmatched.push(target.repository.project);
        continue;
      }
      matchedById.set(matched.repo.id, { repo: matched.repo, base: target.base, compare: target.compare });
    }
    const matchedList = [...matchedById.values()];
    if (matchedList.length === 0) {
      return { matchedRepos: [], unmatched, warnings: [] };
    }
    const warnings: string[] = [];
    await Promise.all(
      matchedList.map(async ({ repo, base, compare }) => {
        try {
          const choices = await repo.git.listBranchChoices();
          await ensureBranchMaterialized(repo, base, choices);
          const existedLocally = await ensureBranchMaterialized(repo, compare, choices);
          await this.useBranchDiff(repo);
          repo.base = base;
          repo.compare = compare;
          await this.context.workspaceState.update(repoStateKey(repo.id, 'base'), repo.base);
          await this.context.workspaceState.update(repoStateKey(repo.id, 'compare'), repo.compare);
          repo.syncPrompted.clear();
          this.clearRepoHighlights(repo);
          try {
            await repo.git.checkoutBranch(compare);
            if (existedLocally) {
              const sync = await repo.git.branchSyncStatus(compare);
              if (sync && sync.behind > 0 && sync.ahead === 0) {
                await repo.git.syncBranch(compare);
              }
            }
          } catch (error) {
            warnings.push(`${repo.name} 切换到 ${compare} 失败（${error instanceof Error ? error.message : '未知错误'}），仍继续比对`);
          }
          await this.reloadRepo(repo, false);
        } catch (error) {
          warnings.push(`${repo.name} 准备比对分支失败：${error instanceof Error ? error.message : '未知错误'}`);
        }
      }),
    );
    if (this.hideUnchangedRepos) {
      this.hideUnchangedRepos = false;
      await this.context.workspaceState.update('redline.hideUnchangedRepos', false);
      await this.publishUnchangedRepos();
    }
    this.active = matchedList[0].repo;
    await this.applyVisibleRepos(matchedList.map((item) => item.repo.id));
    this.tree?.expandAll();
    this.restoreHighlights();
    return {
      matchedRepos: matchedList.map((item) => item.repo.name),
      unmatched,
      warnings,
    };
  }

  private async applyVisibleRepos(ids: string[] | undefined): Promise<void> {
    const knownIds = this.repos.map((repo) => repo.id);
    const chosen = new Set(ids ?? []);
    const ordered = knownIds.filter((id) => chosen.has(id));
    this.visibleRepoIds = visibleRepoSelection(ordered, knownIds) ? ordered : undefined;
    await this.context.workspaceState.update('redline.visibleRepoIds', this.visibleRepoIds);
    await this.publishVisibleRepos();
    this.refresh();
  }

  async checkCurrentBranchUpdate(): Promise<BranchSyncStatus | null> {
    if (!this.git) {
      return null;
    }
    const { current } = await this.git.listBranches();
    if (this.active) {
      this.active.current = current;
    }
    return current ? this.git.fetchAndCheckBranch(current) : null;
  }

  async syncCurrentBranchUpdate(): Promise<void> {
    if (!this.git) {
      throw new Error('请先打开一个文件夹');
    }
    const { current } = await this.git.listBranches();
    if (this.active) {
      this.active.current = current;
    }
    if (!current) {
      throw new Error('当前处于分离头指针状态，无法同步');
    }
    await this.git.syncCurrentBranch(current);
    await this.reload();
  }

  async originUrl(): Promise<string> {
    if (!this.git) {
      throw new Error('请先打开一个文件夹');
    }
    return this.git.originUrl();
  }

  isReviewEditor(uri: vscode.Uri | undefined): boolean {
    return uri !== undefined && this.sessions.has(uri.toString());
  }

  reviewEditorActive(uri: vscode.Uri | undefined): boolean {
    if (!uri) {
      return false;
    }
    const repo = this.repoContaining(uri);
    const relativePath =
      uri.scheme === 'file' && repo ? workspaceRelativePath(repo.uri.fsPath, uri.fsPath) : undefined;
    return showsImpactMenu({
      scheme: uri.scheme,
      ...(relativePath ? { relativePath } : {}),
      changedPaths: (repo ?? this.active)?.files.map((file) => file.path) ?? [],
      openedByRedline: this.sessions.has(uri.toString()),
    });
  }

  async publishReviewEditorContext(uri = vscode.window.activeTextEditor?.document.uri): Promise<void> {
    await vscode.commands.executeCommand('setContext', 'redline.reviewEditor', this.reviewEditorActive(uri));
  }

  async loadWorkspace(): Promise<void> {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (folders.length === 0) {
      this.repos = [];
      this.active = undefined;
      this.workspaceError = '请先打开一个文件夹';
      this.refresh();
      return;
    }
    this.workspaceError = undefined;
    const found = await discoverWorkspaceRepos(folders);
    if (found.length === 0) {
      this.repos = [];
      this.active = undefined;
      this.workspaceError = '没有找到 Git 仓库';
      this.refresh();
      return;
    }
    const previous = new Map(this.repos.map((repo) => [repo.id, repo]));
    const legacyBase = this.context.workspaceState.get<string>('reviewer.base') ?? '';
    const legacyCompare = this.context.workspaceState.get<string>('reviewer.compare') ?? '';
    const next: RepoReview[] = [];
    for (const item of found) {
      const id = item.uri.toString();
      const existing = previous.get(id);
      if (existing) {
        existing.name = item.name;
        existing.nested = item.nested;
        next.push(existing);
        continue;
      }
      next.push({
        id,
        uri: item.uri,
        name: item.name,
        nested: item.nested,
        git: new GitService(item.uri.fsPath),
        base: this.context.workspaceState.get<string>(repoStateKey(id, 'base')) ?? legacyBase,
        compare: this.context.workspaceState.get<string>(repoStateKey(id, 'compare')) ?? legacyCompare,
        files: [],
        branches: [],
        current: null,
        loading: false,
        syncPrompted: new Set(),
        localDiff: this.context.workspaceState.get<boolean>(repoStateKey(id, 'local')) ?? false,
      });
    }
    this.repos = next;
    this.active = next.find((repo) => repo.id === this.active?.id) ?? next[0];
    await this.publishVisibleRepos();
    await Promise.all(next.map((repo) => this.reloadRepo(repo, false)));
    this.refresh();
  }

  async reload(): Promise<void> {
    await this.loadWorkspace();
  }

  async pickRepoBranches(repoId: string): Promise<void> {
    const repo = this.repos.find((item) => item.id === repoId);
    if (!repo) {
      return;
    }
    this.active = repo;
    const base = await this.pickOneBranch(repo, 'base');
    if (!base) {
      return;
    }
    const compare = await this.pickOneBranch(repo, 'compare');
    if (!compare) {
      return;
    }
    repo.base = base;
    repo.compare = compare;
    await this.context.workspaceState.update(repoStateKey(repo.id, 'base'), repo.base);
    await this.context.workspaceState.update(repoStateKey(repo.id, 'compare'), repo.compare);
    repo.syncPrompted.clear();
    await this.useBranchDiff(repo);
    await this.checkoutCompare(repo);
    await this.reloadRepo(repo, true);
  }

  async pickBranch(role: 'base' | 'compare'): Promise<void> {
    const repo = this.active ?? this.repos[0];
    if (!repo) {
      void vscode.window.showInformationMessage('没有找到 Git 仓库');
      return;
    }
    const picked = await this.pickOneBranch(repo, role);
    if (!picked) {
      return;
    }
    if (role === 'base') {
      repo.base = picked;
    } else {
      repo.compare = picked;
    }
    this.active = repo;
    await this.context.workspaceState.update(repoStateKey(repo.id, 'base'), repo.base);
    await this.context.workspaceState.update(repoStateKey(repo.id, 'compare'), repo.compare);
    repo.syncPrompted.clear();
    await this.useBranchDiff(repo);
    if (role === 'compare') {
      await this.checkoutCompare(repo);
    }
    await this.reloadRepo(repo, true);
  }

  async refreshRepo(repoId: string): Promise<void> {
    const repo = this.repos.find((item) => item.id === repoId);
    if (!repo) {
      return;
    }
    this.active = repo;
    this.clearRepoHighlights(repo);
    await this.reloadRepo(repo, false);
    this.restoreHighlights();
  }

  async showLocalDiff(repoId: string): Promise<void> {
    const repo = this.repos.find((item) => item.id === repoId);
    if (!repo) {
      return;
    }
    this.active = repo;
    repo.localDiff = true;
    this.clearRepoHighlights(repo);
    await this.context.workspaceState.update(repoStateKey(repo.id, 'local'), true);
    await this.reloadRepo(repo, false);
  }

  async showBranchDiff(repoId: string): Promise<void> {
    const repo = this.repos.find((item) => item.id === repoId);
    if (!repo) {
      return;
    }
    this.active = repo;
    await this.useBranchDiff(repo);
    this.clearRepoHighlights(repo);
    await this.reloadRepo(repo, false);
  }

  private async useBranchDiff(repo: RepoReview): Promise<void> {
    if (!repo.localDiff) {
      return;
    }
    repo.localDiff = false;
    await this.context.workspaceState.update(repoStateKey(repo.id, 'local'), false);
  }

  private clearRepoHighlights(repo: RepoReview): void {
    const prefix = repo.uri.fsPath.endsWith(sep) ? repo.uri.fsPath : `${repo.uri.fsPath}${sep}`;
    for (const key of this.highlights.keys()) {
      const uri = vscode.Uri.parse(key);
      if (uri.scheme === 'file' && (uri.fsPath === repo.uri.fsPath || uri.fsPath.startsWith(prefix))) {
        this.highlights.delete(key);
      }
    }
  }

  async switchLocalBranch(repoId: string): Promise<void> {
    const repo = this.repos.find((item) => item.id === repoId);
    if (!repo) {
      return;
    }
    this.active = repo;
    const branch = await this.pickOneBranch(repo, 'local');
    if (!branch) {
      return;
    }
    await this.promptUpdateBeforeSwitch(repo, branch);
    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `正在将 ${repo.name} 切换到 ${branch}，并带上本地改动` },
        () => repo.git.checkoutBranch(branch),
      );
    } catch (error) {
      void vscode.window.showErrorMessage(
        `切换到 ${branch} 失败：${error instanceof Error ? error.message : '未知错误'}。本地改动仍留在当前分支`,
      );
      return;
    }
    repo.current = branch;
    await this.reloadRepo(repo, false);
  }

  private async pickOneBranch(repo: RepoReview, role: 'base' | 'compare' | 'local'): Promise<string | undefined> {
    let choices: BranchChoice[];
    try {
      choices = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `正在获取 ${repo.name} 的远端分支` },
        () => repo.git.listBranchChoices(),
      );
    } catch (error) {
      void vscode.window.showErrorMessage(error instanceof Error ? error.message : '无法获取远端分支');
      return undefined;
    }
    if (choices.length === 0) {
      void vscode.window.showInformationMessage(`${repo.name} 没有可选分支`);
      return undefined;
    }
    const items = choices.map((choice) => ({
      label: choice.name,
      description: choice.remoteRef ? `云端 ${choice.remoteRef}` : undefined,
      choice,
    }));
    const current = role === 'base' ? repo.base : role === 'compare' ? repo.compare : (repo.current ?? '');
    const picked = await pickBranchItem(items, {
      placeHolder:
        role === 'base' ? `${repo.name}：选择基准分支` : role === 'compare' ? `${repo.name}：选择比较分支` : `${repo.name}：切换本地分支到…`,
      active: items.find((item) => item.choice.name === current),
    });
    if (!picked) {
      return undefined;
    }
    if (picked.choice.remoteRef) {
      try {
        await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: `正在将 ${picked.choice.remoteRef} 拉取到本地` },
          () => repo.git.materializeRemoteBranch(picked.choice.name, picked.choice.remoteRef!),
        );
      } catch (error) {
        void vscode.window.showErrorMessage(
          `拉取远端分支失败：${error instanceof Error ? error.message : '未知错误'}`,
        );
        return undefined;
      }
      void vscode.window.showInformationMessage(`已将 ${picked.choice.remoteRef} 拉取到本地 ${picked.choice.name}`);
    }
    return picked.choice.name;
  }

  private async promptUpdateBeforeSwitch(repo: RepoReview, branch: string): Promise<void> {
    try {
      const status = await repo.git.branchSyncStatus(branch);
      if (!status || status.inSync) {
        return;
      }
      const detail =
        status.behind > 0 && status.ahead === 0
          ? `本地落后远程 ${status.behind} 个提交`
          : status.ahead > 0 && status.behind === 0
            ? `本地领先远程 ${status.ahead} 个提交`
            : `本地与远程分叉（领先 ${status.ahead}，落后 ${status.behind}）`;
      const choice = await vscode.window.showWarningMessage(
        `${repo.name} 的本地分支 ${branch} 与远端 ${status.upstream} 不一致（${detail}）。是否将远端代码更新到本地？`,
        '更新本地',
        '暂不更新',
      );
      if (choice !== '更新本地') {
        return;
      }
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `正在将远端 ${status.upstream} 更新到本地 ${branch}` },
        () => repo.git.syncBranch(branch),
      );
      void vscode.window.showInformationMessage(`已将远端 ${status.upstream} 更新到本地 ${branch}`);
    } catch (error) {
      void vscode.window.showErrorMessage(
        `将远端更新到本地 ${branch} 失败：${error instanceof Error ? error.message : '未知错误'}。将继续切换分支`,
      );
    }
  }

  private async checkoutCompare(repo: RepoReview): Promise<void> {
    if (!repo.compare) {
      return;
    }
    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `正在将 ${repo.name} 切换到 ${repo.compare}` },
        () => repo.git.checkoutBranch(repo.compare),
      );
    } catch (error) {
      void vscode.window.showErrorMessage(
        `切换到比较分支 ${repo.compare} 失败：${error instanceof Error ? error.message : '未知错误'}。本地代码仍停在当前分支，跳转可能不可用`,
      );
    }
  }

  private async reloadRepo(repo: RepoReview, promptSync: boolean): Promise<void> {
    repo.loading = true;
    repo.error = undefined;
    this.refresh();
    try {
      await repo.git.ensureRepo();
      const listed = await repo.git.listBranches();
      repo.branches = listed.branches;
      repo.current = listed.current;
      const defaults = pickDefaultBranches(listed.branches, listed.current);
      if (!repo.branches.includes(repo.base)) {
        repo.base = defaults.base;
      }
      if (!repo.branches.includes(repo.compare)) {
        repo.compare = defaults.compare;
      }
      await this.context.workspaceState.update(repoStateKey(repo.id, 'base'), repo.base);
      await this.context.workspaceState.update(repoStateKey(repo.id, 'compare'), repo.compare);
      if (repo.localDiff) {
        repo.alignedUpstream = undefined;
        repo.files = await repo.git.localDiffNames();
      } else if (repo.base && repo.compare) {
        if (promptSync) {
          const synced = await this.promptSyncIfNeeded(repo, repo.base);
          if (synced) {
            return;
          }
          if (await this.promptSyncIfNeeded(repo, repo.compare)) {
            return;
          }
        }
        const review = await repo.git.reviewBase(repo.base, repo.compare);
        repo.alignedUpstream = review.upstream;
        repo.files = await repo.git.diffNames(repo.base, repo.compare);
      } else {
        repo.alignedUpstream = undefined;
        repo.files = [];
      }
    } catch (error) {
      repo.files = [];
      repo.alignedUpstream = undefined;
      repo.error = error instanceof Error ? error.message : '无法读取分支差异';
    } finally {
      repo.loading = false;
      this.refresh();
    }
  }

  private async promptSyncIfNeeded(repo: RepoReview, branch: string): Promise<boolean> {
    if (repo.syncPrompted.has(branch)) {
      return false;
    }
    try {
      const status = await repo.git.branchSyncStatus(branch);
      if (!status || status.inSync) {
        return false;
      }
      repo.syncPrompted.add(branch);
      const detail =
        status.behind > 0 && status.ahead === 0
          ? `本地落后远程 ${status.behind} 个提交`
          : status.ahead > 0 && status.behind === 0
            ? `本地领先远程 ${status.ahead} 个提交`
            : `本地与远程分叉（领先 ${status.ahead}，落后 ${status.behind}）`;
      const choice = await vscode.window.showWarningMessage(
        `${repo.name} 的本地分支 ${branch} 与远端 ${status.upstream} 不一致（${detail}）。是否将远端代码更新到本地 ${branch}？`,
        '更新本地',
        '暂不更新，继续比对',
      );
      if (choice !== '更新本地') {
        return false;
      }
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `正在将远端 ${status.upstream} 更新到本地 ${branch}` },
        () => repo.git.syncBranch(branch),
      );
      void vscode.window.showInformationMessage(`已将远端 ${status.upstream} 更新到本地 ${branch}`);
      repo.syncPrompted.delete(branch);
      await this.reloadRepo(repo, false);
      return true;
    } catch (error) {
      void vscode.window.showErrorMessage(
        `将远端更新到本地 ${branch} 失败：${error instanceof Error ? error.message : '未知错误'}，将使用远程分叉点比对`,
      );
      return false;
    }
  }

  private repoContaining(uri: vscode.Uri): RepoReview | undefined {
    if (uri.scheme === reviewScheme) {
      const root = new URLSearchParams(uri.query).get('root');
      return this.repos.find((repo) => repo.id === root);
    }
    if (uri.scheme !== 'file') {
      return undefined;
    }
    const file = uri.fsPath;
    let best: RepoReview | undefined;
    for (const repo of this.repos) {
      const root = repo.uri.fsPath;
      const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
      if (file === root || file.startsWith(prefix)) {
        if (!best || root.length > best.uri.fsPath.length) {
          best = repo;
        }
      }
    }
    return best;
  }

  private activate(repoId: string | undefined): void {
    const repo = this.repos.find((item) => item.id === repoId);
    if (repo) {
      this.active = repo;
      this.selectedRepoId = repo.id;
    }
  }

  async openReviewAt(
    uri: vscode.Uri,
    line: number,
    viewColumn?: vscode.ViewColumn,
    character = 0,
  ): Promise<boolean> {
    if (uri.scheme !== 'file') {
      return false;
    }
    const repo = this.repoContaining(uri);
    if (!repo || (!repo.localDiff && (!repo.base || !repo.compare))) {
      return false;
    }
    const file = reviewFileForPath(repo.files, workspaceRelativePath(repo.uri.fsPath, uri.fsPath));
    if (!file) {
      return false;
    }
    const selection = lineToSelection(line, character);
    const editor = await this.openChange(file, repo.id, viewColumn, selection);
    if (editor) {
      revealEditorSelection(editor, selection);
    }
    return true;
  }

  async openChange(
    file: DiffFile,
    repoId?: string,
    viewColumn?: vscode.ViewColumn,
    selection?: vscode.Range,
  ): Promise<vscode.TextEditor | undefined> {
    this.activate(repoId ?? this.selectedRepoId);
    const localDiff = this.active?.localDiff ?? false;
    if (!this.git || !this.folder || (!localDiff && (!this.base || !this.compare))) {
      void vscode.window.showInformationMessage('请先选择基准分支和比较分支');
      return;
    }
    try {
      const diff = localDiff ? await this.git.localDiffFile(file) : await this.git.diffFile(this.base, this.compare, file);
      if (diff.binary) {
        void vscode.window.showInformationMessage('二进制文件，无法预览差异');
        return;
      }
      if (diff.submodule) {
        void vscode.window.showInformationMessage('子模块变更，首版不展开');
        return;
      }
      this.selected = file;
      this.selectedRepoId = this.active?.id;
      await vscode.commands.executeCommand('setContext', 'redline.hasSelection', true);
      const lines = collectChangedLines(diff.patch);
      const diskUri = vscode.Uri.joinPath(this.folder.uri, file.path);
      const existsOnDisk = await pathExists(diskUri);
      const useWorkspace = localDiff
        ? existsOnDisk && file.status !== 'D'
        : shouldOpenWorkspaceFile({
            compareBranch: this.compare,
            currentBranch: this.current,
            existsOnDisk,
            status: file.status,
          });
      if (useWorkspace) {
        this.impactListener?.(diskUri, [...lines.added, ...lines.modified]);
      }
      if (this.usesDiffEditor(this.active)) {
        return this.openSplit(file, viewColumn, selection);
      }
      const editor = useWorkspace
        ? await this.openWorkspaceFile(diskUri, viewColumn)
        : await this.openVirtualFile(file, viewColumn);
      this.sessions.add(editor.document.uri.toString());
      await this.publishReviewEditorContext(editor.document.uri);
      this.decorate(editor, lines);
      return editor;
    } catch (error) {
      void vscode.window.showErrorMessage(error instanceof Error ? error.message : '无法打开变更文件');
      return undefined;
    }
  }

  async toggleSplit(): Promise<void> {
    this.activate(this.selectedRepoId);
    const localDiff = this.active?.localDiff ?? false;
    if (!this.git || !this.folder || (!localDiff && (!this.base || !this.compare))) {
      void vscode.window.showInformationMessage('请先选择基准分支和比较分支');
      return;
    }
    this.displayMode = nextDisplayMode(this.displayMode);
    await this.context.workspaceState.update('redline.displayMode', this.displayMode);
    await this.publishDisplayMode();
    if (this.selected) {
      await this.openChange(this.selected);
    }
  }

  private async openSplit(
    file: DiffFile,
    viewColumn?: vscode.ViewColumn,
    selection?: vscode.Range,
  ): Promise<vscode.TextEditor | undefined> {
    if (!this.git || !this.folder) {
      return;
    }
    this.clearDecorations();
    try {
      const localDiff = this.active?.localDiff ?? false;
      const basePath = file.oldPath ?? file.path;
      const review = localDiff ? undefined : await this.git.reviewBase(this.base, this.compare);
      const baseRevision = review?.revision ?? 'HEAD';
      const baseShown = localDiff ? await this.git.showHeadFile(basePath) : await this.git.showFile(baseRevision, basePath);
      const baseUri = reviewUri(this.folder.uri, 'base', baseRevision, basePath);
      this.provider.set(baseUri, baseShown.content);
      await this.applyLanguage(baseUri, basePath);

      const diskUri = vscode.Uri.joinPath(this.folder.uri, file.path);
      const existsOnDisk = await pathExists(diskUri);
      const useWorkspace = localDiff
        ? existsOnDisk && file.status !== 'D'
        : shouldOpenWorkspaceFile({
            compareBranch: this.compare,
            currentBranch: this.current,
            existsOnDisk,
            status: file.status,
          });
      let compareUri = diskUri;
      if (useWorkspace) {
        this.statusBar.hide();
      }
      if (!useWorkspace) {
        const shown = localDiff ? { content: '' } : await this.git.showFile(this.compare, file.path);
        compareUri = reviewUri(this.folder.uri, 'compare', localDiff ? 'WORKTREE' : this.compare, file.path);
        this.provider.set(compareUri, shown.content);
        await this.applyLanguage(compareUri, file.path);
        this.virtualSessions.add(compareUri.toString());
      }
      this.sessions.add(baseUri.toString());
      this.sessions.add(compareUri.toString());
      const title = localDiff ? `${file.path}（HEAD ↔ 本地）` : `${file.path}（${this.base} ↔ ${this.compare}）`;
      await vscode.commands.executeCommand('vscode.diff', baseUri, compareUri, title, {
        preview: true,
        ...(viewColumn !== undefined ? { viewColumn } : {}),
        ...(selection ? { selection } : {}),
      });
      await this.publishReviewEditorContext();
      this.diffOpenedListener?.(baseUri, compareUri, viewColumn ?? vscode.window.activeTextEditor?.viewColumn);
      const compareKey = compareUri.toString();
      const active = vscode.window.activeTextEditor;
      if (active && active.document.uri.toString() === compareKey) {
        return active;
      }
      const compareEditor =
        vscode.window.visibleTextEditors.find(
          (editor) =>
            editor.document.uri.toString() === compareKey &&
            (viewColumn === undefined || editor.viewColumn === viewColumn),
        ) ?? vscode.window.visibleTextEditors.find((editor) => editor.document.uri.toString() === compareKey);
      if (compareEditor) {
        return compareEditor;
      }
      if (active && active.document.uri.toString() === baseUri.toString()) {
        return active;
      }
      return undefined;
    } catch (error) {
      void vscode.window.showErrorMessage(error instanceof Error ? error.message : '无法打开双栏比对');
      return undefined;
    }
  }

  private async publishDisplayMode(): Promise<void> {
    await vscode.commands.executeCommand('setContext', 'redline.splitMode', this.displayMode === 'split');
  }

  private async publishTestFileFilter(): Promise<void> {
    await vscode.commands.executeCommand('setContext', 'redline.hideTestFiles', this.hideTestFiles);
  }

  private async publishUnchangedRepos(): Promise<void> {
    await vscode.commands.executeCommand('setContext', 'redline.hideUnchangedRepos', this.hideUnchangedRepos);
  }

  private async publishVisibleRepos(): Promise<void> {
    const active = visibleRepoSelection(this.visibleRepoIds, this.repos.map((repo) => repo.id)) !== undefined;
    await vscode.commands.executeCommand('setContext', 'redline.visibleRepoFilter', active);
  }

  private async openWorkspaceFile(uri: vscode.Uri, viewColumn?: vscode.ViewColumn): Promise<vscode.TextEditor> {
    this.statusBar.hide();
    this.virtualSessions.delete(uri.toString());
    return vscode.window.showTextDocument(uri, {
      preview: true,
      ...(viewColumn !== undefined ? { viewColumn } : {}),
    });
  }

  private async openVirtualFile(file: DiffFile, viewColumn?: vscode.ViewColumn): Promise<vscode.TextEditor> {
    if (!this.git || !this.folder) {
      throw new Error('请先打开一个文件夹');
    }
    if (this.active?.localDiff) {
      const uri = reviewUri(this.folder.uri, 'compare', 'WORKTREE', file.path);
      this.provider.set(uri, '');
      await this.applyLanguage(uri, file.path);
      this.virtualSessions.add(uri.toString());
      this.statusBar.show();
      if (file.status === 'D') {
        void vscode.window.showInformationMessage('工作区里已经没有这个文件，可切换双栏查看删除内容');
      }
      return vscode.window.showTextDocument(uri, {
        preview: true,
        ...(viewColumn !== undefined ? { viewColumn } : {}),
      });
    }
    const shown = await this.git.showFile(this.compare, file.path);
    if (shown.binary) {
      throw new Error('二进制文件，无法预览差异');
    }
    if (shown.missing || file.status === 'D') {
      void vscode.window.showInformationMessage('比较分支中没有这个文件，可切换双栏查看删除内容');
    }
    const uri = reviewUri(this.folder.uri, 'compare', this.compare, file.path);
    this.provider.set(uri, shown.content);
    await this.applyLanguage(uri, file.path);
    this.virtualSessions.add(uri.toString());
    this.statusBar.show();
    return vscode.window.showTextDocument(uri, {
      preview: true,
      ...(viewColumn !== undefined ? { viewColumn } : {}),
    });
  }

  private async applyLanguage(uri: vscode.Uri, filePath: string): Promise<void> {
    const language = languageFromPath(filePath);
    if (!language) {
      return;
    }
    const document = await vscode.workspace.openTextDocument(uri);
    try {
      await vscode.languages.setTextDocumentLanguage(document, language);
    } catch {
      // 未安装对应语言时仍然展示完整文件。
    }
  }

  restoreHighlights(): void {
    if (this.displayMode === 'split') {
      return;
    }
    for (const editor of vscode.window.visibleTextEditors) {
      if (editor.viewColumn === undefined) {
        continue;
      }
      const repo = this.repoContaining(editor.document.uri);
      if (this.usesDiffEditor(repo)) {
        editor.setDecorations(this.decorations.added, []);
        editor.setDecorations(this.decorations.modified, []);
        editor.setDecorations(this.decorations.previous, []);
        continue;
      }
      const key = editor.document.uri.toString();
      const lines = this.highlights.get(key);
      if (lines) {
        this.applyHighlight(editor, lines);
        continue;
      }
      if (editor.document.uri.scheme === 'file') {
        void this.ensureHighlight(editor.document.uri);
      }
    }
  }

  private async ensureHighlight(uri: vscode.Uri): Promise<void> {
    const key = uri.toString();
    const repo = this.repoContaining(uri);
    if (this.highlights.has(key) || this.loadingHighlights.has(key) || !repo || this.usesDiffEditor(repo)) {
      return;
    }
    const relativePath = workspaceRelativePath(repo.uri.fsPath, uri.fsPath);
    const file = relativePath ? repo.files.find((item) => item.path === relativePath) : undefined;
    if (!file || (!repo.localDiff && (!repo.base || !repo.compare))) {
      return;
    }
    if (
      !repo.localDiff &&
      !shouldOpenWorkspaceFile({
        compareBranch: repo.compare,
        currentBranch: repo.current,
        existsOnDisk: true,
        status: file.status,
      })
    ) {
      return;
    }
    if (repo.localDiff && file.status === 'D') {
      return;
    }
    this.loadingHighlights.add(key);
    try {
      const diff = repo.localDiff ? await repo.git.localDiffFile(file) : await repo.git.diffFile(repo.base, repo.compare, file);
      const lines = diff.binary || diff.submodule ? { added: [], modified: [], previous: [] } : collectChangedLines(diff.patch);
      this.highlights.set(key, lines);
      this.impactListener?.(uri, [...lines.added, ...lines.modified]);
      this.restoreHighlights();
    } catch {
      // 跳转途中读不到差异时保持原文件，不打断跳转。
    } finally {
      this.loadingHighlights.delete(key);
    }
  }

  private clearDecorations(): void {
    this.decorated?.setDecorations(this.decorations.added, []);
    this.decorated?.setDecorations(this.decorations.modified, []);
    this.decorated?.setDecorations(this.decorations.previous, []);
    this.decorated = undefined;
  }

  private applyHighlight(editor: vscode.TextEditor, lines: ChangedLines): void {
    editor.setDecorations(this.decorations.added, lineRanges(editor.document, lines.added));
    editor.setDecorations(this.decorations.modified, lineRanges(editor.document, lines.modified));
    editor.setDecorations(this.decorations.previous, previousDecorations(editor.document, lines.previous));
  }

  private decorate(editor: vscode.TextEditor, lines: ChangedLines): void {
    this.highlights.set(editor.document.uri.toString(), lines);
    this.applyHighlight(editor, lines);
    this.decorated = editor;
    const first = lines.modified[0] ?? lines.added[0];
    if (!first || first > editor.document.lineCount) {
      return;
    }
    const position = new vscode.Position(first - 1, 0);
    editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenter);
    editor.selection = new vscode.Selection(position, position);
  }

  private refresh(): void {
    void this.publishReviewEditorContext();
    this.tree?.refresh();
    if (!this.view) {
      return;
    }
    if (this.workspaceError) {
      this.view.message = this.workspaceError;
      return;
    }
    const knownIds = this.repos.map((repo) => repo.id);
    const shown = this.repos.filter((repo) => !repoIsHidden(repo, {
      hideUnchanged: this.hideUnchangedRepos,
      visibleRepoIds: this.visibleRepoIds,
      knownIds,
    }));
    if (shown.length !== 1) {
      const selected = visibleRepoSelection(this.visibleRepoIds, knownIds);
      this.view.message = shown.length ? `${shown.length} 个仓库` : this.repos.length ? (selected ? '没有选中的仓库' : '没有差异的子仓库已隐藏') : '';
      return;
    }
    const repo = shown[0];
    if (repo.localDiff) {
      this.view.message = repo.error ?? `本地未提交 · ${repo.files.length} 个改动`;
      return;
    }
    const baseLabel = repo.alignedUpstream ? `${repo.base}（对齐 ${repo.alignedUpstream}）` : repo.base;
    this.view.message = repo.error ?? (repo.base && repo.compare ? `${repo.compare} → ${baseLabel}` : '');
  }
}

function pickBranchItem<T extends vscode.QuickPickItem>(
  items: T[],
  options: { placeHolder: string; active?: T },
): Promise<T | undefined> {
  const pick = vscode.window.createQuickPick<T>();
  pick.items = items;
  pick.placeholder = options.placeHolder;
  pick.matchOnDescription = true;
  if (options.active) {
    pick.activeItems = [options.active];
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: T | undefined) => {
      if (settled) {
        return;
      }
      settled = true;
      pick.hide();
      pick.dispose();
      resolve(value);
    };
    pick.onDidAccept(() => finish(pick.selectedItems[0] ?? pick.activeItems[0]));
    pick.onDidHide(() => finish(undefined));
    pick.show();
  });
}

function repoPickerDescription(repo: RepoReview): string {
  if (repo.loading) {
    return '正在比较…';
  }
  if (repo.error) {
    return repo.error;
  }
  if (!repo.base || !repo.compare) {
    return '尚未选择分支';
  }
  return `${repo.compare} → ${repo.base} · ${repo.files.length} 个改动`;
}

function lineToSelection(line: number, character = 0): vscode.Range {
  const zeroLine = Math.max(0, line - 1);
  const zeroChar = Math.max(0, character);
  const pos = new vscode.Position(zeroLine, zeroChar);
  return new vscode.Range(pos, pos);
}

function revealEditorLine(editor: vscode.TextEditor, line: number): void {
  revealEditorSelection(editor, lineToSelection(line));
}

function revealEditorSelection(editor: vscode.TextEditor, selection: vscode.Range): void {
  if (editor.document.lineCount === 0) {
    return;
  }
  const clampedLine = Math.min(Math.max(0, selection.start.line), editor.document.lineCount - 1);
  const lineLength = editor.document.lineAt(clampedLine).text.length;
  const clampedChar = Math.min(Math.max(0, selection.start.character), lineLength);
  const position = new vscode.Position(clampedLine, clampedChar);
  editor.selection = new vscode.Selection(position, position);
  editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenter);
}

async function ensureBranchMaterialized(repo: RepoReview, branchName: string, choices: readonly BranchChoice[]): Promise<boolean> {
  const found = choices.find((item) => item.name === branchName);
  if (found && !found.remoteRef) {
    return true;
  }
  const remoteRef =
    found?.remoteRef ??
    choices.find((item) => item.remoteRef === `origin/${branchName}` || item.remoteRef?.endsWith(`/${branchName}`))?.remoteRef ??
    `origin/${branchName}`;
  await repo.git.materializeRemoteBranch(branchName, remoteRef);
  return false;
}

function repoStateKey(repoId: string, field: 'base' | 'compare' | 'local'): string {
  return `reviewer.repo.${encodeURIComponent(repoId)}.${field}`;
}

function previousDecorations(document: vscode.TextDocument, previous: ChangedLines['previous']): vscode.DecorationOptions[] {
  const notes = new Map<number, string[]>();
  for (const item of previous) {
    const list = notes.get(item.line) ?? [];
    list.push(item.text);
    notes.set(item.line, list);
  }
  const options: vscode.DecorationOptions[] = [];
  for (const [line, texts] of notes) {
    if (line < 1 || line > document.lineCount) {
      continue;
    }
    const text = texts.join('    ');
    options.push({
      range: document.lineAt(line - 1).range,
      hoverMessage: text,
      renderOptions: { after: { contentText: `    ${text}` } },
    });
  }
  return options;
}

function lineRanges(document: vscode.TextDocument, lines: number[]): vscode.Range[] {
  return lines
    .filter((line) => line >= 1 && line <= document.lineCount)
    .map((line) => document.lineAt(line - 1).range);
}

async function pathExists(uri: vscode.Uri): Promise<boolean> {
  try {
    await vscode.workspace.fs.stat(uri);
    return true;
  } catch {
    return false;
  }
}

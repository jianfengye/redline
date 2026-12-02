import * as vscode from 'vscode';
import { searchIncludePattern } from './editor/openTarget';
import {
  plainTabKey,
  ReviewJumpTracker,
  type ActiveTabSnapshot,
  type SelectionOrigin,
} from './editor/reviewNavigation';
import { ImpactStore } from './impact/ImpactStore';
import { ImpactPanel } from './impact/ImpactView';
import { queryImpact } from './impact/queryImpact';
import { shouldNotifyRemoteUpdate } from './git/remoteUpdate';
import type { DiffFile } from './shared/diff';
import { EditorComments } from './review/EditorComments';
import { CommentPanel, type CommentNode } from './review/CommentPanel';
import { AiGuideWebview } from './ai/AiGuideWebview';
import { AiReviewPanel, type AiReviewNode } from './ai/AiReviewPanel';
import {
  AiReviewBridgeProgressHub,
  GuideCancelController,
  getConfiguredAiReviewModel,
  pickAiReviewModel,
  runAiFileGuide,
  runAiRepoGuide,
} from './ai/aiReviewActions';
import { localBridgeProgressCommand, type LocalBridgeProgressPayload } from './ai/localBridgeProtocol';
import { promptMergeRequestInput } from './review/mrInputPanel';
import { ChangesTreeProvider, type ReviewNode } from './review/ChangesTreeProvider';
import { ReviewContentProvider } from './review/ReviewContentProvider';
import { ReviewController } from './review/ReviewController';
import { reviewScheme } from './review/reviewUri';
import {
  commentBody,
  commentFilePath,
  commentSelection,
  reviewRequest,
  matchMergeRequest,
  mergeRequestWebUrl,
  openMergeRequestsUrl,
  parseReviewRemote,
  parseMergeRequestList,
  parseMergeRequestLinks,
  mergeRequestByIidUrl,
  parseMergeRequestByIid,
  parseReviewComments,
  replyNoteRequest,
  commentThreads,
  lineCommentViews,
  lineNoteRequest,
  mergeRequestNotesUrl,
  reviewHostLabel,
  type ReviewHost,
  type ReviewRepository,
  type MergeRequestCandidate,
} from './review/mrComment';

export function activate(context: vscode.ExtensionContext): void {
  const provider = new ReviewContentProvider();
  const decorations = {
    added: vscode.window.createTextEditorDecorationType({
      backgroundColor: new vscode.ThemeColor('diffEditor.insertedLineBackground'),
      isWholeLine: true,
      overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.addedForeground'),
      overviewRulerLane: vscode.OverviewRulerLane.Left,
    }),
    modified: vscode.window.createTextEditorDecorationType({
      backgroundColor: new vscode.ThemeColor('diffEditor.insertedTextBackground'),
      isWholeLine: true,
      overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.modifiedForeground'),
      overviewRulerLane: vscode.OverviewRulerLane.Right,
    }),
    previous: vscode.window.createTextEditorDecorationType({
      after: {
        margin: '0 0 0 1.5em',
        color: new vscode.ThemeColor('editorCodeLens.foreground'),
        fontStyle: 'italic',
        textDecoration: 'line-through',
      },
    }),
  };
  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 50);
  statusBar.name = 'Redline';
  statusBar.text = '函数跳转仅在当前工作区文件可用';

  const controller = new ReviewController(context, provider, decorations, statusBar);
  const tree = new ChangesTreeProvider(controller);
  const view = vscode.window.createTreeView('redline.changes', {
    treeDataProvider: tree,
    showCollapseAll: true,
  });
  controller.attach(tree, view);
  const impactStore = new ImpactStore();
  const impactPanel = new ImpactPanel();
  const impactView = vscode.window.createTreeView('redline.impact', { treeDataProvider: impactPanel });
  impactPanel.attach(impactView);
  const commentList = new CommentPanel();
  const commentView = vscode.window.createTreeView('redline.comments', { treeDataProvider: commentList });
  commentList.attach(commentView);
  const aiPanel = new AiReviewPanel();
  const aiView = vscode.window.createTreeView('redline.aiReview', {
    treeDataProvider: aiPanel,
    showCollapseAll: true,
  });
  aiPanel.attach(aiView);
  aiPanel.setModel(getConfiguredAiReviewModel());
  const aiLogChannel = vscode.window.createOutputChannel('Redline AI 导审');
  const aiProgressHub = new AiReviewBridgeProgressHub();
  const guideCancelController = new GuideCancelController();
  const guideWebview = new AiGuideWebview(async (action) => {
    switch (action.type) {
      case 'jumpFileLine':
        await controller.openFindingLocation(action.repoId, action.path, action.line, vscode.ViewColumn.One);
        break;
      case 'jumpUriLine':
        await revealImpact(controller, action.uri, action.line, vscode.ViewColumn.One);
        break;
      case 'copyText':
        await vscode.env.clipboard.writeText(action.text);
        break;
      case 'rerunFile':
        await runAiFileGuide(
          controller,
          aiPanel,
          guideWebview,
          guideCancelController,
          impactStore,
          aiLogChannel,
          aiProgressHub,
          { repoId: action.repoId, filePath: action.path },
        );
        break;
      case 'rerunRepo':
        await runAiRepoGuide(
          controller,
          aiPanel,
          guideWebview,
          guideCancelController,
          impactStore,
          aiLogChannel,
          aiProgressHub,
          { repoId: action.repoId },
        );
        break;
      case 'pickModel':
        await pickAiReviewModel(aiPanel, guideWebview);
        break;
      case 'showLog':
        aiLogChannel.show(true);
        break;
      case 'cancel':
        guideCancelController.cancelActive();
        break;
    }
  });
  const editorComments = new EditorComments((document) => {
    const path = commentPath(controller, document.uri);
    return Boolean(path) && controller.reviewEditorActive(document.uri);
  });
  let commentKey = '';
  const reloadComments = (force = false) =>
    ensureComments(context, controller, rememberedMergeRequests, editorComments, commentList, () => commentKey, (value) => {
      commentKey = value;
    }, force);
  const ignoredRemoteBranches = new Set<string>();
  const rememberedMergeRequests = new Map<string, MergeRequestCandidate>();
  let remotePollRunning = false;
  controller.watchWorkspaceChanges((uri, lines) => {
    impactStore.track(uri.toString(), lines);
  });

  const jumpTracker = new ReviewJumpTracker();
  jumpTracker.seedOpenPlainTabs(collectOpenPlainTabKeys());
  let redirectTimer: ReturnType<typeof setTimeout> | undefined;
  const clearRedirectTimer = () => {
    if (redirectTimer !== undefined) {
      clearTimeout(redirectTimer);
      redirectTimer = undefined;
    }
  };
  const syncJumpTrackerToActive = (fallbackDiff?: {
    baseUri: vscode.Uri;
    compareUri: vscode.Uri;
    viewColumn?: vscode.ViewColumn;
  }) => {
    const active = vscode.window.activeTextEditor;
    const snapshot = snapshotActiveEditor(active);
    if (fallbackDiff && snapshot?.kind !== 'redline-diff') {
      jumpTracker.recordActiveEditor(
        {
          kind: 'redline-diff',
          fileUri: fallbackDiff.compareUri.scheme === 'file' ? fallbackDiff.compareUri.toString() : undefined,
          tabKey: `diff:${fallbackDiff.baseUri.toString()}|${fallbackDiff.compareUri.toString()}`,
          viewColumn: fallbackDiff.viewColumn ?? snapshot?.viewColumn,
          line: snapshot?.line ?? 0,
          character: snapshot?.character ?? 0,
        },
        false,
        Date.now(),
      );
      return;
    }
    if (snapshot) {
      const hasTarget = active ? controller.hasDiffReviewTarget(active.document.uri) : false;
      jumpTracker.recordActiveEditor(snapshot, hasTarget, Date.now());
    }
  };
  const schedulePendingRedirect = (delayMs: number) => {
    clearRedirectTimer();
    redirectTimer = setTimeout(() => {
      redirectTimer = undefined;
      void flushPendingRedirect();
    }, delayMs);
  };
  const flushPendingRedirect = async () => {
    const ready = jumpTracker.takeReadyRedirect();
    if (!ready || jumpTracker.isRedirecting()) {
      return;
    }
    const targetUri = vscode.Uri.parse(ready.uri);
    if (!controller.hasDiffReviewTarget(targetUri)) {
      return;
    }
    jumpTracker.setRedirecting(true);
    try {
      const opened = await controller.openReviewAt(targetUri, ready.line + 1, ready.viewColumn, ready.character);
      if (opened && ready.closePlainTabIfStillOpen) {
        await closeStalePlainTab(ready.uri, ready.viewColumn);
      }
    } finally {
      jumpTracker.setRedirecting(false);
      const activeSnapshot = snapshotActiveEditor(vscode.window.activeTextEditor);
      if (activeSnapshot?.kind === 'redline-diff') {
        jumpTracker.recordActiveEditor(activeSnapshot, false, Date.now());
      }
    }
  };

  controller.watchDiffOpened((baseUri, compareUri, viewColumn) => {
    clearRedirectTimer();
    syncJumpTrackerToActive({ baseUri, compareUri, viewColumn });
  });
  syncJumpTrackerToActive();

  const folders = vscode.workspace.workspaceFolders ?? [];
  void vscode.commands.executeCommand('setContext', 'redline.multiRoot', folders.length > 1);
  void controller.loadWorkspace().then(() => {
    commentKey = '';
    void reloadComments();
  });

  context.subscriptions.push(
    providerRegistration(provider),
    decorations.added,
    decorations.modified,
    decorations.previous,
    statusBar,
    view,
    impactView,
    commentView,
    aiView,
    guideWebview,
    aiLogChannel,
    editorComments,
    new vscode.Disposable(clearRedirectTimer),
    intervalDisposable(() => pollRemoteUpdate(controller, ignoredRemoteBranches, () => remotePollRunning, (value) => {
      remotePollRunning = value;
    })),
    vscode.window.tabGroups.onDidChangeTabs((event) => {
      jumpTracker.recordTabsChanged({
        openedPlainTabKeys: plainTabKeysFromTabs(event.opened),
        closedPlainTabKeys: plainTabKeysFromTabs(event.closed),
        now: Date.now(),
      });
    }),
    vscode.window.onDidChangeVisibleTextEditors(() => {
      controller.restoreHighlights();
      const docs = visibleCommentDocuments(controller);
      editorComments.ensure(docs);
      void reloadComments();
    }),
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      const changed = controller.activateForUri(editor?.document.uri);
      controller.restoreHighlights();
      void controller.publishReviewEditorContext(editor?.document.uri);
      if (changed) {
        commentKey = '';
        void reloadComments();
      }
      clearRedirectTimer();
      const snapshot = snapshotActiveEditor(editor);
      const hasTarget = editor ? controller.hasDiffReviewTarget(editor.document.uri) : false;
      const pending = jumpTracker.recordActiveEditor(snapshot, hasTarget, Date.now());
      if (pending) {
        schedulePendingRedirect(60);
      }
    }),
    vscode.window.onDidChangeTextEditorSelection((event) => {
      const uri = event.textEditor.document.uri;
      const activePos = event.selections[0]?.active;
      if (uri.scheme === 'file' && activePos) {
        const shouldFlushSoon = jumpTracker.recordSelectionChange({
          uri: uri.toString(),
          line: activePos.line,
          character: activePos.character,
          origin: selectionOriginOf(event.kind),
          now: Date.now(),
        });
        if (shouldFlushSoon && jumpTracker.hasPending()) {
          schedulePendingRedirect(15);
        }
      }
      if (event.kind !== vscode.TextEditorSelectionChangeKind.Mouse) {
        return;
      }
      if (uri.scheme !== 'file' || impactStore.lines(uri.toString()).length === 0) {
        return;
      }
      const line = activePos?.line;
      if (line === undefined) {
        return;
      }
      void showImpact(impactStore, impactPanel, uri, line + 1);
    }),
    vscode.commands.registerCommand('redline.open', async () => {
      await vscode.commands.executeCommand('redline.changes.focus');
    }),
    vscode.commands.registerCommand('redline.refresh', () => controller.reload()),
    vscode.commands.registerCommand('redline.expandAll', () => tree.expandAll()),
    vscode.commands.registerCommand('redline.expandRepo', (node?: ReviewNode) => {
      if (node) {
        tree.expandNode(node);
      }
    }),
    vscode.commands.registerCommand('redline.toggleTestFiles', () => controller.toggleTestFiles()),
    vscode.commands.registerCommand('redline.showTestFiles', () => controller.toggleTestFiles()),
    vscode.commands.registerCommand('redline.hideUnchangedRepos', () => controller.toggleUnchangedRepos()),
    vscode.commands.registerCommand('redline.showUnchangedRepos', () => controller.toggleUnchangedRepos()),
    vscode.commands.registerCommand('redline.pickVisibleRepos', () => controller.pickVisibleRepos()),
    vscode.commands.registerCommand('redline.showAllRepos', () => controller.showAllRepos()),
    vscode.commands.registerCommand('redline.importMergeRequests', () =>
      importMergeRequests(context, controller, rememberedMergeRequests, async () => {
        commentKey = '';
        await reloadComments(true);
      }),
    ),
    vscode.commands.registerCommand('redline.pickBranch', (role: 'base' | 'compare') => controller.pickBranch(role)),
    vscode.commands.registerCommand('redline.searchInRepo', (node?: ReviewNode) => searchInTree(controller, node)),
    vscode.commands.registerCommand('redline.refreshRepo', (repoIdOrNode: string | ReviewNode | undefined) => {
      const repoId = repoIdOf(repoIdOrNode);
      return repoId ? controller.refreshRepo(repoId) : undefined;
    }),
    vscode.commands.registerCommand('redline.showLocalDiff', (repoIdOrNode: string | ReviewNode | undefined) => {
      const repoId = repoIdOf(repoIdOrNode);
      return repoId ? controller.showLocalDiff(repoId) : undefined;
    }),
    vscode.commands.registerCommand('redline.showBranchDiff', (repoIdOrNode: string | ReviewNode | undefined) => {
      const repoId = repoIdOf(repoIdOrNode);
      return repoId ? controller.showBranchDiff(repoId) : undefined;
    }),
    vscode.commands.registerCommand('redline.switchLocalBranch', (repoIdOrNode: string | ReviewNode | undefined) => {
      const repoId = repoIdOf(repoIdOrNode);
      return repoId ? controller.switchLocalBranch(repoId) : undefined;
    }),
    vscode.commands.registerCommand('redline.pickRepoBranches', (repoIdOrNode: string | ReviewNode | undefined) => {
      const repoId = typeof repoIdOrNode === 'string' ? repoIdOrNode : repoIdOrNode?.kind === 'repo' ? repoIdOrNode.repoId : undefined;
      if (!repoId) {
        return;
      }
      return controller.pickRepoBranches(repoId);
    }),
    vscode.commands.registerCommand('redline.openChange', (file: DiffFile, repoId?: string) => controller.openChange(file, repoId)),
    vscode.commands.registerCommand('redline.toggleSplit', () => controller.toggleSplit()),
    vscode.commands.registerCommand('redline.restoreSingle', () => controller.toggleSplit()),
    vscode.commands.registerCommand('redline.pickFolder', () => pickFolder(controller)),
    vscode.commands.registerCommand('redline.showImpact', (uri: vscode.Uri, line: number) =>
      showImpact(impactStore, impactPanel, uri, line),
    ),
    vscode.commands.registerCommand('redline.showImpactAtCursor', () =>
      showImpactAtCursor(controller, impactStore, impactPanel),
    ),
    vscode.commands.registerCommand('redline.createNote', (reply: vscode.CommentReply) =>
      createNote(context, controller, rememberedMergeRequests, reply, reloadComments),
    ),
    vscode.commands.registerCommand('redline.setReviewToken', async () => {
      const saved = await storeReviewToken(context, controller, true);
      if (saved) {
        commentKey = '';
        void reloadComments(true);
        void vscode.window.showInformationMessage(`已保存 ${saved.label} Token`);
      }
    }),
    vscode.commands.registerCommand('redline.revealImpact', (uriText: string, line: number) => revealImpact(controller, uriText, line)),
    vscode.commands.registerCommand('redline.copyRelativePath', (node: ReviewNode) => copyChangePath(controller, node, false)),
    vscode.commands.registerCommand('redline.copyAbsolutePath', (node: ReviewNode) => copyChangePath(controller, node, true)),
    vscode.commands.registerCommand('redline.refreshComments', () => {
      commentKey = '';
      return reloadComments(true);
    }),
    vscode.commands.registerCommand('redline.revealComment', (path: string, line: number) =>
      revealComment(controller, editorComments, path, line),
    ),
    vscode.commands.registerCommand('redline.replyListedComment', (node: CommentNode) =>
      replyListedComment(context, controller, rememberedMergeRequests, node, reloadComments),
    ),
    vscode.commands.registerCommand('redline.replyNote', (reply: vscode.CommentReply) =>
      replyToNote(context, controller, rememberedMergeRequests, editorComments, reply, reloadComments),
    ),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('redline.aiReviewModel')) {
        const nextModel = getConfiguredAiReviewModel();
        aiPanel.setModel(nextModel);
        guideWebview.refreshModel(nextModel);
      }
    }),
    vscode.commands.registerCommand('redline.pickAiModel', () => pickAiReviewModel(aiPanel, guideWebview)),
    vscode.commands.registerCommand('redline.showAiReviewLog', () => {
      aiLogChannel.show(true);
    }),
    vscode.commands.registerCommand(localBridgeProgressCommand, (payload: LocalBridgeProgressPayload) => {
      aiProgressHub.dispatch(payload);
    }),
    vscode.commands.registerCommand('redline.aiReviewActiveRepo', () =>
      runAiRepoGuide(
        controller,
        aiPanel,
        guideWebview,
        guideCancelController,
        impactStore,
        aiLogChannel,
        aiProgressHub,
        {},
      ),
    ),
    vscode.commands.registerCommand('redline.aiReviewRepo', (repoIdOrNode?: string | ReviewNode) => {
      const repoId = repoIdOf(repoIdOrNode);
      if (!repoId) {
        return;
      }
      return runAiRepoGuide(
        controller,
        aiPanel,
        guideWebview,
        guideCancelController,
        impactStore,
        aiLogChannel,
        aiProgressHub,
        { repoId },
      );
    }),
    vscode.commands.registerCommand('redline.aiReviewTreeFile', (node?: ReviewNode) => {
      if (!node || node.kind !== 'file' || !node.repoId) {
        return;
      }
      return runAiFileGuide(
        controller,
        aiPanel,
        guideWebview,
        guideCancelController,
        impactStore,
        aiLogChannel,
        aiProgressHub,
        {
          repoId: node.repoId,
          filePath: node.file.path,
          ensureEditorOpen: true,
        },
      );
    }),
    vscode.commands.registerCommand('redline.aiReviewCurrentFile', () => {
      const candidateEditor =
        vscode.window.activeTextEditor ??
        vscode.window.visibleTextEditors.find((ed) => ed.viewColumn === vscode.ViewColumn.One) ??
        vscode.window.visibleTextEditors[0];
      const uri = candidateEditor?.document.uri;
      if (!uri) {
        void vscode.window.showInformationMessage('请先打开一个待导审的改动文件');
        return;
      }
      const filePath = commentPath(controller, uri);
      const repoId = controller.repoIdForUri(uri);
      if (!filePath || !repoId) {
        void vscode.window.showInformationMessage('请在比较分支或本地未提交的改动文件上执行 AI 导审');
        return;
      }
      return runAiFileGuide(
        controller,
        aiPanel,
        guideWebview,
        guideCancelController,
        impactStore,
        aiLogChannel,
        aiProgressHub,
        {
          repoId,
          filePath,
        },
      );
    }),
    vscode.commands.registerCommand('redline.openCachedRepoGuide', async (repoId: string) => {
      const guide = aiPanel.getRepoGuide(repoId);
      if (!guide) {
        return;
      }
      const firstFn = guide.changedFunctions[0];
      if (firstFn) {
        await controller.openFindingLocation(repoId, firstFn.relPath, firstFn.line, vscode.ViewColumn.One);
      }
      guideWebview.showGuide(guide);
    }),
    vscode.commands.registerCommand('redline.openCachedGuide', async (repoId: string, filePath: string) => {
      const guide = aiPanel.getGuide(repoId, filePath);
      if (!guide) {
        return;
      }
      await controller.openFindingLocation(repoId, filePath, 1, vscode.ViewColumn.One);
      guideWebview.showGuide(guide);
    }),
    vscode.commands.registerCommand(
      'redline.revealGuideTarget',
      async (repoId: string, relPath: string, line: number, uri?: string) => {
        if (uri) {
          await revealImpact(controller, uri, line, vscode.ViewColumn.One);
          return;
        }
        await controller.openFindingLocation(repoId, relPath, line, vscode.ViewColumn.One);
      },
    ),
    vscode.commands.registerCommand('redline.rerunGuideNode', (node?: AiReviewNode) => {
      if (node?.kind === 'guideRepo') {
        return runAiRepoGuide(
          controller,
          aiPanel,
          guideWebview,
          guideCancelController,
          impactStore,
          aiLogChannel,
          aiProgressHub,
          { repoId: node.guide.repoId },
        );
      }
      if (node?.kind === 'guideFile') {
        return runAiFileGuide(
          controller,
          aiPanel,
          guideWebview,
          guideCancelController,
          impactStore,
          aiLogChannel,
          aiProgressHub,
          {
            repoId: node.guide.repoId,
            filePath: node.guide.path,
            ensureEditorOpen: true,
          },
        );
      }
      return undefined;
    }),
    vscode.commands.registerCommand('redline.clearAiDrafts', () => {
      aiPanel.clearAll();
    }),
    vscode.commands.registerCommand('redline.copyAiFindingNode', async (node?: AiReviewNode) => {
      if (node?.kind === 'changedFn' && node.fn.note) {
        await vscode.env.clipboard.writeText(node.fn.note);
        void vscode.window.showInformationMessage('已复制说明到剪贴板');
      }
    }),
    commentView.onDidChangeVisibility((event) => {
      if (event.visible) {
        void reloadComments();
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      const next = vscode.workspace.workspaceFolders ?? [];
      void vscode.commands.executeCommand('setContext', 'redline.multiRoot', next.length > 1);
      void controller.loadWorkspace().then(() => {
        commentKey = '';
        void reloadComments();
      });
    }),
  );
}

export function deactivate(): void {}

function providerRegistration(provider: ReviewContentProvider): vscode.Disposable {
  return vscode.workspace.registerTextDocumentContentProvider(reviewScheme, provider);
}

let impactRequest = 0;
const remotePollIntervalMs = 60_000;

async function showImpact(store: ImpactStore, panel: ImpactPanel, uri: vscode.Uri, line: number): Promise<void> {
  const request = ++impactRequest;
  const cached = store.summaryForLine(uri.toString(), line);
  if (cached) {
    if (request === impactRequest) {
      panel.show(cached);
    }
    return;
  }
  try {
    const summary = await queryImpact(uri, line);
    if (request !== impactRequest) {
      return;
    }
    store.remember(uri.toString(), store.lines(uri.toString()), summary);
    panel.show(summary);
  } catch (error) {
    if (request !== impactRequest) {
      return;
    }
    panel.showMessage(explainImpactError(error));
  }
}

async function createNote(
  context: vscode.ExtensionContext,
  controller: ReviewController,
  remembered: Map<string, MergeRequestCandidate>,
  reply: vscode.CommentReply,
  reloadComments: (force?: boolean) => Promise<void>,
): Promise<void> {
  const text = reply.text.trim();
  const range = reply.thread.range;
  const uri = reply.thread.uri;
  if (!text || !range) {
    return;
  }
  const path = commentFilePath({
    scheme: uri.scheme,
    authority: uri.authority,
    path: uri.path,
    root: controller.commentRoot(uri),
    fsPath: uri.fsPath,
  });
  if (!path) {
    void vscode.window.showInformationMessage('请在比较分支的文件上评论');
    return;
  }
  const lines = commentSelection({
    startLine: range.start.line,
    startCharacter: range.start.character,
    endLine: range.end.line,
    endCharacter: range.end.character,
  });
  try {
    const review = await resolveReview(context, controller, remembered, true);
    if (!review) {
      return;
    }
    const note = lineNoteRequest({
      repository: review.project,
      mergeRequestId: review.request.id,
      commitId: review.request.commitId,
      path,
      line: lines.end,
      body: commentBody(text, lines.start, lines.end),
    });
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `正在评论 MR !${review.request.iid}` },
      () => reviewRequest(fetch, { kind: review.project.kind, method: 'POST', url: note.url, token: review.token, body: note.body }),
    );
    reply.thread.dispose();
    await reloadComments(true);
    const webUrl = mergeRequestWebUrl(review.project, review.request.iid);
    const open = await vscode.window.showInformationMessage(`已评论到 MR !${review.request.iid} ${review.request.title}`, '打开');
    if (open === '打开') {
      await vscode.env.openExternal(vscode.Uri.parse(webUrl));
    }
  } catch (error) {
    reportCommentError(context, error);
  }
}

let commentLoad = 0;
let commentsPanelKeptInEditor = false;

async function keepCommentsInEditor(): Promise<void> {
  if (commentsPanelKeptInEditor) {
    return;
  }
  commentsPanelKeptInEditor = true;
  const config = vscode.workspace.getConfiguration('comments');
  if (config.get<string>('openView') === 'never') {
    return;
  }
  try {
    await config.update('openView', 'never', vscode.ConfigurationTarget.Workspace);
  } catch {
    commentsPanelKeptInEditor = false;
  }
}

async function ensureComments(
  context: vscode.ExtensionContext,
  controller: ReviewController,
  remembered: Map<string, MergeRequestCandidate>,
  editorComments: EditorComments,
  commentList: CommentPanel,
  currentKey: () => string,
  setKey: (value: string) => void,
  force = false,
): Promise<void> {
  await keepCommentsInEditor();
  const key = `${controller.folder?.uri.toString() ?? ''}\0${controller.compare}\0${controller.base}`;
  if (!force && currentKey() === key) {
    editorComments.ensure(visibleCommentDocuments(controller));
    return;
  }
  if (!controller.base || !controller.compare) {
    commentList.show([], '请先选择基准分支和比较分支');
    editorComments.setGroups([]);
    editorComments.ensure(visibleCommentDocuments(controller));
    setKey(key);
    return;
  }
  const request = ++commentLoad;
  try {
    const review = await resolveReview(context, controller, remembered, false);
    if (!review) {
      return;
    }
    const payload = await reviewRequest(fetch, {
      kind: review.project.kind,
      method: 'GET',
      url: mergeRequestNotesUrl(review.project, review.request.id),
      token: review.token,
    });
    if (request !== commentLoad) {
      return;
    }
    const threads = commentThreads(parseReviewComments(payload, review.project.kind));
    const label = threads.length ? `!${review.request.iid} ${review.request.title}` : `!${review.request.iid} 还没有评论`;
    commentList.show(threads, label);
    editorComments.setGroups(lineCommentViews(threads));
    editorComments.ensure(visibleCommentDocuments(controller));
    setKey(key);
  } catch (error) {
    if (request !== commentLoad) {
      return;
    }
    const message = error instanceof Error ? error.message : '无法读取 MR 评论';
    if (message.includes('GitHub Token 无效')) {
      await context.secrets.delete(tokenKey('github'));
    }
    if (message.includes('工蜂 Token 无效')) {
      await context.secrets.delete(tokenKey('gongfeng'));
    }
    editorComments.setGroups([]);
    editorComments.ensure(visibleCommentDocuments(controller));
    commentList.show([], message);
    if (message.includes('请先设置') || message.includes('没有找到')) {
      setKey(key);
      return;
    }
    if (force) {
      reportCommentError(context, error);
    }
  }
}

async function replyToNote(
  context: vscode.ExtensionContext,
  controller: ReviewController,
  remembered: Map<string, MergeRequestCandidate>,
  editorComments: EditorComments,
  reply: vscode.CommentReply,
  reloadComments: (force?: boolean) => Promise<void>,
): Promise<void> {
  const noteId = editorComments.replyTarget(reply.thread);
  const text = reply.text.trim();
  if (noteId === undefined || !text) {
    return;
  }
  try {
    const review = await resolveReview(context, controller, remembered, true);
    if (!review) {
      return;
    }
    const request = replyNoteRequest({
      repository: review.project,
      mergeRequestId: review.request.id,
      noteId,
      body: text,
    });
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: '正在回复评论' },
      () => reviewRequest(fetch, { kind: review.project.kind, method: 'POST', url: request.url, token: review.token, body: request.body }),
    );
    await reloadComments(true);
  } catch (error) {
    reportCommentError(context, error);
  }
}

async function replyListedComment(
  context: vscode.ExtensionContext,
  controller: ReviewController,
  remembered: Map<string, MergeRequestCandidate>,
  node: CommentNode | undefined,
  reloadComments: (force?: boolean) => Promise<void>,
): Promise<void> {
  if (!node || node.kind !== 'thread' || node.thread.line < 1) {
    return;
  }
  const text = await vscode.window.showInputBox({
    title: `回复 ${node.thread.author}`,
    prompt: node.thread.body,
    ignoreFocusOut: true,
  });
  if (!text?.trim()) {
    return;
  }
  try {
    const review = await resolveReview(context, controller, remembered, true);
    if (!review) {
      return;
    }
    const request = replyNoteRequest({
      repository: review.project,
      mergeRequestId: review.request.id,
      noteId: node.thread.id,
      body: text.trim(),
    });
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: '正在回复评论' },
      () => reviewRequest(fetch, { kind: review.project.kind, method: 'POST', url: request.url, token: review.token, body: request.body }),
    );
    await reloadComments(true);
  } catch (error) {
    reportCommentError(context, error);
  }
}

async function revealComment(
  controller: ReviewController,
  editorComments: EditorComments,
  path: string,
  line: number,
): Promise<void> {
  if (!path || line < 1) {
    return;
  }
  const target = controller.fileUri(path);
  const open = vscode.window.visibleTextEditors.find((editor) => commentPath(controller, editor.document.uri) === path);
  let editor = open;
  if (!editor && target) {
    try {
      const document = await vscode.workspace.openTextDocument(target);
      editor = await vscode.window.showTextDocument(document, { preview: true });
    } catch {
      void vscode.window.showWarningMessage('打不开这条评论对应的文件');
      return;
    }
  }
  if (!editor || line > editor.document.lineCount) {
    return;
  }
  const position = new vscode.Position(line - 1, 0);
  editor.selection = new vscode.Selection(position, position);
  editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenter);
  editorComments.ensure(visibleCommentDocuments(controller));
  editorComments.expand(path, line);
}

function commentPath(controller: ReviewController, uri: vscode.Uri): string | undefined {
  return commentFilePath({
    scheme: uri.scheme,
    authority: uri.authority,
    path: uri.path,
    root: controller.commentRoot(uri),
    fsPath: uri.fsPath,
  });
}

function visibleCommentDocuments(
  controller: ReviewController,
): { uri: vscode.Uri; repoId?: string; path: string; lineCount: number }[] {
  const seen = new Set<string>();
  const documents: { uri: vscode.Uri; repoId?: string; path: string; lineCount: number }[] = [];
  for (const editor of vscode.window.visibleTextEditors) {
    const uri = editor.document.uri;
    const path = commentFilePath({
      scheme: uri.scheme,
      authority: uri.authority,
      path: uri.path,
      root: controller.commentRoot(uri),
      fsPath: uri.fsPath,
    });
    if (!path || seen.has(uri.toString())) {
      continue;
    }
    seen.add(uri.toString());
    documents.push({
      uri,
      repoId: controller.repoIdForUri(uri),
      path,
      lineCount: editor.document.lineCount,
    });
  }
  return documents;
}

async function resolveReview(
  context: vscode.ExtensionContext,
  controller: ReviewController,
  remembered: Map<string, MergeRequestCandidate>,
  askToken: boolean,
): Promise<{ token: string; project: ReviewRepository; request: MergeRequestCandidate } | undefined> {
  if (!controller.base || !controller.compare) {
    throw new Error('请先选择基准分支和比较分支');
  }
  const project = parseReviewRemote(await controller.originUrl());
  if (!project) {
    throw new Error('origin 不是 GitHub 或工蜂仓库地址');
  }
  const stored = askToken ? await storeReviewToken(context, controller, false) : undefined;
  const token = stored?.token ?? (askToken ? undefined : await context.secrets.get(tokenKey(project.kind)));
  if (!token) {
    if (!askToken) {
      throw new Error(`请先设置 ${reviewHostLabel(project.kind)} Token`);
    }
    return undefined;
  }
  const key = `${project.kind}\0${project.project}\0${controller.compare}\0${controller.base}`;
  const listed = parseMergeRequestList(
    await reviewRequest(fetch, {
      kind: project.kind,
      method: 'GET',
      url: openMergeRequestsUrl(project, controller.compare, controller.base),
      token,
    }),
    project.kind,
  );
  const matched = matchMergeRequest(listed, controller.compare, controller.base, remembered.get(key)?.id);
  const request =
    matched.type === 'chosen' ? matched.request : matched.type === 'choose' ? await pickMergeRequest(matched.requests) : undefined;
  if (matched.type === 'none') {
    throw new Error(`没有找到 ${controller.compare} → ${controller.base} 的打开 MR`);
  }
  if (!request) {
    return undefined;
  }
  remembered.set(key, request);
  return { token, project, request };
}

function reportCommentError(context: vscode.ExtensionContext, error: unknown): void {
  const message = error instanceof Error ? error.message : '评论失败';
  if (message.includes('GitHub Token 无效')) {
    void context.secrets.delete(tokenKey('github'));
  }
  if (message.includes('工蜂 Token 无效')) {
    void context.secrets.delete(tokenKey('gongfeng'));
  }
  void vscode.window.showErrorMessage(message);
}

async function storeReviewToken(
  context: vscode.ExtensionContext,
  controller: ReviewController,
  force: boolean,
): Promise<{ token: string; label: string } | undefined> {
  let project: ReviewRepository | undefined;
  try {
    project = parseReviewRemote(await controller.originUrl());
  } catch (error) {
    void vscode.window.showWarningMessage(error instanceof Error ? error.message : '无法读取远端地址');
    return undefined;
  }
  if (!project) {
    void vscode.window.showWarningMessage('origin 不是 GitHub 或工蜂仓库地址');
    return undefined;
  }
  return ensureTokenForKind(context, project.kind, force);
}

async function ensureTokenForKind(
  context: vscode.ExtensionContext,
  kind: ReviewHost,
  force: boolean,
): Promise<{ token: string; label: string } | undefined> {
  const label = reviewHostLabel(kind);
  const key = tokenKey(kind);
  if (!force) {
    const stored = await context.secrets.get(key);
    if (stored) {
      return { token: stored, label };
    }
  }
  const entered = await vscode.window.showInputBox({
    title: `${label} Token`,
    prompt: kind === 'github' ? '用于读取 GitHub Pull Request 及发送行评' : '用于读取工蜂合并请求及发送行评',
    password: true,
    ignoreFocusOut: true,
  });
  const token = entered?.trim();
  if (!token) {
    return undefined;
  }
  await context.secrets.store(key, token);
  return { token, label };
}

async function importMergeRequests(
  context: vscode.ExtensionContext,
  controller: ReviewController,
  remembered: Map<string, MergeRequestCandidate>,
  onImported: () => Promise<void>,
): Promise<void> {
  let prefill: string | undefined;
  try {
    const clip = await vscode.env.clipboard.readText();
    if (parseMergeRequestLinks(clip).length > 0) {
      prefill = clip.trim();
    }
  } catch {
    prefill = undefined;
  }
  const entered = await promptMergeRequestInput(prefill);
  if (!entered?.trim()) {
    return;
  }
  const links = parseMergeRequestLinks(entered);
  if (links.length === 0) {
    void vscode.window.showWarningMessage('没有识别到工蜂 MR 或 GitHub PR 链接');
    return;
  }
  const tokens = new Map<ReviewHost, string>();
  for (const link of links) {
    if (tokens.has(link.repository.kind)) {
      continue;
    }
    const saved = await ensureTokenForKind(context, link.repository.kind, false);
    if (!saved) {
      return;
    }
    tokens.set(link.repository.kind, saved.token);
  }
  try {
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: '正在解析 MR 并切换比对分支…' },
      async () => {
        const targets: { repository: ReviewRepository; base: string; compare: string }[] = [];
        const notFound: string[] = [];
        for (const link of links) {
          const token = tokens.get(link.repository.kind)!;
          const payload = await reviewRequest(fetch, {
            kind: link.repository.kind,
            method: 'GET',
            url: mergeRequestByIidUrl(link.repository, link.iid),
            token,
          });
          const request = parseMergeRequestByIid(payload, link.repository.kind, link.iid);
          if (!request) {
            notFound.push(`${link.repository.project}!${link.iid}`);
            continue;
          }
          remembered.set(`${link.repository.kind}\0${link.repository.project}\0${request.sourceBranch}\0${request.targetBranch}`, request);
          targets.push({ repository: link.repository, base: request.targetBranch, compare: request.sourceBranch });
        }
        if (targets.length === 0) {
          void vscode.window.showWarningMessage(`没有查到对应的 MR：${notFound.join('、')}`);
          return;
        }
        const applied = await controller.applyMergeRequestTargets(targets);
        if (applied.matchedRepos.length === 0) {
          void vscode.window.showWarningMessage(`当前工作区没有找到这些仓库：${applied.unmatched.join('、')}`);
          return;
        }
        await vscode.commands.executeCommand('redline.changes.focus');
        await onImported();
        const notes: string[] = [`已筛选并切换 ${applied.matchedRepos.length} 个仓库：${applied.matchedRepos.join('、')}`];
        if (applied.unmatched.length > 0) {
          notes.push(`工作区未找到：${applied.unmatched.join('、')}`);
        }
        if (notFound.length > 0) {
          notes.push(`未查到 MR：${notFound.join('、')}`);
        }
        if (applied.warnings.length > 0) {
          notes.push(applied.warnings.join('；'));
          void vscode.window.showWarningMessage(notes.join('；'));
          return;
        }
        void vscode.window.showInformationMessage(notes.join('；'));
      },
    );
  } catch (error) {
    reportCommentError(context, error);
  }
}

async function searchInTree(controller: ReviewController, node?: ReviewNode): Promise<void> {
  const target = searchTarget(controller, node);
  if (!target) {
    return;
  }
  const folder = vscode.workspace.getWorkspaceFolder(target);
  const include = folder ? searchIncludePattern(folder.uri.fsPath, target.fsPath) : './';
  await vscode.commands.executeCommand('workbench.view.search');
  await vscode.commands.executeCommand('workbench.action.findInFiles', {
    filesToInclude: include,
    triggerSearch: false,
  });
}

function searchTarget(controller: ReviewController, node?: ReviewNode): vscode.Uri | undefined {
  if (!node || (node.kind !== 'repo' && node.kind !== 'dir')) {
    return undefined;
  }
  const root = controller.repoUri(node.repoId);
  if (!root) {
    return undefined;
  }
  return node.kind === 'repo' ? root : vscode.Uri.joinPath(root, node.path);
}

function repoIdOf(repoIdOrNode: string | ReviewNode | undefined): string | undefined {
  if (typeof repoIdOrNode === 'string') {
    return repoIdOrNode;
  }
  return repoIdOrNode?.kind === 'repo' ? repoIdOrNode.repoId : undefined;
}

function tokenKey(kind: ReviewRepository['kind']): string {
  return kind === 'github' ? 'redline.githubToken' : 'redline.gongfengToken';
}

async function pickMergeRequest(requests: MergeRequestCandidate[]): Promise<MergeRequestCandidate | undefined> {
  const picked = await vscode.window.showQuickPick(
    requests.map((request) => ({
      label: `!${request.iid} ${request.title}`,
      description: `${request.sourceBranch} → ${request.targetBranch}`,
      request,
    })),
    { placeHolder: '有多个打开的 MR，选择要评论的一个' },
  );
  return picked?.request;
}

async function showImpactAtCursor(
  controller: ReviewController,
  store: ImpactStore,
  panel: ImpactPanel,
): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  const uri = editor?.document.uri;
  if (!editor || !uri || !controller.reviewEditorActive(uri)) {
    return;
  }
  await vscode.commands.executeCommand('redline.impact.focus');
  if (uri.scheme !== 'file') {
    panel.showMessage('影响面只能在当前工作区的真实文件上计算');
    return;
  }
  await showImpact(store, panel, uri, editor.selection.active.line + 1);
}

async function revealImpact(
  controller: ReviewController,
  uriText: string,
  line: number,
  viewColumn?: vscode.ViewColumn,
): Promise<void> {
  const uri = vscode.Uri.parse(uriText);
  if (await controller.openReviewAt(uri, line, viewColumn)) {
    return;
  }
  const document = await vscode.workspace.openTextDocument(uri);
  const editor = await vscode.window.showTextDocument(document, {
    preview: true,
    ...(viewColumn !== undefined ? { viewColumn } : {}),
  });
  const position = new vscode.Position(Math.max(0, line - 1), 0);
  editor.selection = new vscode.Selection(position, position);
  editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenter);
}

async function pollRemoteUpdate(
  controller: ReviewController,
  ignored: Set<string>,
  isRunning: () => boolean,
  setRunning: (value: boolean) => void,
): Promise<void> {
  if (isRunning()) {
    return;
  }
  setRunning(true);
  try {
    const status = await controller.checkCurrentBranchUpdate();
    if (!status || ignored.has(status.branch) || !shouldNotifyRemoteUpdate(status, false)) {
      return;
    }
    const choice = await vscode.window.showInformationMessage(
      `远端 ${status.upstream} 比本地 ${status.branch} 新 ${status.behind} 个提交，是否同步？`,
      '确认同步',
      '忽略',
    );
    if (choice === '忽略') {
      ignored.add(status.branch);
      return;
    }
    if (choice === '确认同步') {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `正在同步 ${status.upstream}` },
        () => controller.syncCurrentBranchUpdate(),
      );
      void vscode.window.showInformationMessage(`已将远端 ${status.upstream} 同步到本地 ${status.branch}`);
    }
  } catch (error) {
    void vscode.window.showWarningMessage(
      `检查远端分支更新失败：${error instanceof Error ? error.message : '未知错误'}`,
    );
  } finally {
    setRunning(false);
  }
}

function intervalDisposable(callback: () => void): vscode.Disposable {
  const timer = setInterval(callback, remotePollIntervalMs);
  return { dispose: () => clearInterval(timer) };
}

function explainImpactError(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  if (message.toLowerCase().includes('identifier not found')) {
    return '语言服务没能从这一行定位到函数名。点到函数内部再试。';
  }
  return message || '无法计算影响面';
}

async function copyChangePath(controller: ReviewController, node: ReviewNode | undefined, absolute: boolean): Promise<void> {
  if (!node || node.kind !== 'file') {
    return;
  }
  const root = node.repoId ? controller.repoUri(node.repoId) : controller.folder?.uri;
  if (absolute && !root) {
    void vscode.window.showInformationMessage('请先打开一个文件夹');
    return;
  }
  const text = absolute && root ? vscode.Uri.joinPath(root, node.file.path).fsPath : node.file.path;
  await vscode.env.clipboard.writeText(text);
}

async function pickFolder(controller: ReviewController): Promise<void> {
  await controller.loadWorkspace();
}

function collectOpenPlainTabKeys(): string[] {
  const keys: string[] = [];
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      const key = plainTabKeyOf(tab, group.viewColumn);
      if (key) {
        keys.push(key);
      }
    }
  }
  return keys;
}

function plainTabKeysFromTabs(tabs: readonly vscode.Tab[]): string[] {
  const keys: string[] = [];
  for (const tab of tabs) {
    const key = plainTabKeyOf(tab, tab.group.viewColumn);
    if (key) {
      keys.push(key);
    }
  }
  return keys;
}

function plainTabKeyOf(tab: vscode.Tab, viewColumn?: vscode.ViewColumn): string | undefined {
  if (tab.input instanceof vscode.TabInputText && tab.input.uri.scheme === 'file') {
    return plainTabKey(tab.input.uri.toString(), viewColumn);
  }
  return undefined;
}

function snapshotActiveEditor(editor: vscode.TextEditor | undefined): ActiveTabSnapshot | undefined {
  if (!editor) {
    return undefined;
  }
  const docUri = editor.document.uri.toString();
  const line = editor.selection.active.line;
  const character = editor.selection.active.character;

  const candidateGroups: vscode.TabGroup[] = [];
  if (editor.viewColumn !== undefined) {
    const byColumn = vscode.window.tabGroups.all.find((g) => g.viewColumn === editor.viewColumn);
    if (byColumn) {
      candidateGroups.push(byColumn);
    }
  }
  const activeGroup = vscode.window.tabGroups.activeTabGroup;
  if (!candidateGroups.includes(activeGroup)) {
    candidateGroups.push(activeGroup);
  }
  for (const group of vscode.window.tabGroups.all) {
    if (!candidateGroups.includes(group)) {
      candidateGroups.push(group);
    }
  }

  for (const group of candidateGroups) {
    const tab = group.activeTab;
    if (!tab) {
      continue;
    }
    if (tab.input instanceof vscode.TabInputTextDiff && tab.input.original.scheme === reviewScheme) {
      const orig = tab.input.original.toString();
      const mod = tab.input.modified.toString();
      if (docUri === mod || docUri === orig) {
        return {
          kind: 'redline-diff',
          fileUri: tab.input.modified.scheme === 'file' ? mod : undefined,
          tabKey: `diff:${orig}|${mod}`,
          viewColumn: group.viewColumn,
          line,
          character,
        };
      }
    }
    if (tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === docUri) {
      if (tab.input.uri.scheme === 'file') {
        return {
          kind: 'plain-text',
          fileUri: docUri,
          tabKey: plainTabKey(docUri, group.viewColumn),
          viewColumn: group.viewColumn,
          line,
          character,
        };
      }
    }
  }

  if (editor.document.uri.scheme === reviewScheme) {
    return {
      kind: 'redline-diff',
      fileUri: undefined,
      tabKey: `diff:${docUri}`,
      viewColumn: activeGroup.viewColumn,
      line,
      character,
    };
  }

  return {
    kind: 'other',
    fileUri: editor.document.uri.scheme === 'file' ? docUri : undefined,
    tabKey: `other:${docUri}`,
    viewColumn: editor.viewColumn ?? activeGroup.viewColumn,
    line,
    character,
  };
}

function selectionOriginOf(kind: vscode.TextEditorSelectionChangeKind | undefined): SelectionOrigin {
  if (kind === vscode.TextEditorSelectionChangeKind.Mouse) {
    return 'mouse';
  }
  if (kind === vscode.TextEditorSelectionChangeKind.Keyboard) {
    return 'keyboard';
  }
  if (kind === vscode.TextEditorSelectionChangeKind.Command) {
    return 'command';
  }
  return 'other';
}

async function closeStalePlainTab(uriText: string, viewColumn?: vscode.ViewColumn): Promise<void> {
  const groups =
    viewColumn !== undefined
      ? vscode.window.tabGroups.all.filter((group) => group.viewColumn === viewColumn)
      : vscode.window.tabGroups.all;
  const hasOpenedDiff = groups.some((group) =>
    group.tabs.some(
      (tab) =>
        tab.input instanceof vscode.TabInputTextDiff &&
        tab.input.original.scheme === reviewScheme &&
        tab.input.modified.toString() === uriText,
    ),
  );
  if (!hasOpenedDiff) {
    return;
  }
  for (const group of groups) {
    for (const tab of group.tabs) {
      if (
        tab.input instanceof vscode.TabInputText &&
        tab.input.uri.toString() === uriText &&
        !tab.isDirty
      ) {
        try {
          await vscode.window.tabGroups.close(tab, true);
        } catch {
          // 忽略关闭失败
        }
      }
    }
  }
}

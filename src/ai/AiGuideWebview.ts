import { basename } from 'node:path';
import * as vscode from 'vscode';
import {
  buildChangedFunctionGuidesFromLsp,
  type AiFileGuide,
  type AiRepoGuide,
  type AnyAiGuide,
  type CallerTreeNode,
  type ChangedFunctionGuide,
  type GuideOtherChange,
  type LspFileGuideFacts,
  type LspRepoGuideFacts,
} from './aiGuideCore';
import { severityLabel, type AiSeverity } from './aiReviewCore';

export type GuideWebviewAction =
  | { type: 'jumpFileLine'; repoId: string; path: string; line: number }
  | { type: 'jumpUriLine'; uri: string; line: number }
  | { type: 'copyText'; text: string }
  | { type: 'rerunFile'; repoId: string; path: string }
  | { type: 'rerunRepo'; repoId: string }
  | { type: 'pickModel' }
  | { type: 'showLog' }
  | { type: 'cancel' };

interface GuideLoadingState {
  scope: 'file' | 'repo';
  repoId: string;
  repoName: string;
  path?: string;
  fileCount?: number;
  modeLabel: string;
  model: string;
  statusText: string;
  lspFacts?: LspFileGuideFacts;
  repoFacts?: LspRepoGuideFacts;
  errorText?: string;
}

export class AiGuideWebview implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private lastGuide: AnyAiGuide | undefined;
  private loadingState: GuideLoadingState | undefined;

  constructor(private readonly onAction: (action: GuideWebviewAction) => void | Promise<void>) {}

  showLoading(state: GuideLoadingState): void {
    this.loadingState = state;
    this.lastGuide = undefined;
    const panel = this.ensurePanel(state.scope === 'repo' ? state.repoName : basename(state.path ?? state.repoName));
    panel.webview.html = renderLoadingHtml(state);
  }

  updateLoadingStatus(
    statusText: string,
    extras?: { lspFacts?: LspFileGuideFacts; repoFacts?: LspRepoGuideFacts },
  ): void {
    if (!this.loadingState || !this.panel) {
      return;
    }
    this.loadingState = {
      ...this.loadingState,
      statusText,
      ...(extras?.lspFacts ? { lspFacts: extras.lspFacts } : {}),
      ...(extras?.repoFacts ? { repoFacts: extras.repoFacts } : {}),
    };
    this.panel.webview.html = renderLoadingHtml(this.loadingState);
  }

  showError(errorText: string): void {
    if (!this.loadingState) {
      return;
    }
    this.loadingState = { ...this.loadingState, errorText };
    const panel = this.ensurePanel(
      this.loadingState.scope === 'repo'
        ? this.loadingState.repoName
        : basename(this.loadingState.path ?? this.loadingState.repoName),
    );
    panel.webview.html = renderLoadingHtml(this.loadingState);
  }

  showGuide(guide: AnyAiGuide): void {
    this.loadingState = undefined;
    this.lastGuide = guide;
    const label = guide.kind === 'repo' ? guide.repoName : basename(guide.path);
    const panel = this.ensurePanel(label);
    panel.webview.html = guide.kind === 'repo' ? renderRepoGuideHtml(guide) : renderFileGuideHtml(guide);
  }

  refreshModel(model: string): void {
    if (this.lastGuide && this.panel) {
      this.lastGuide = { ...this.lastGuide, model };
      this.panel.webview.html =
        this.lastGuide.kind === 'repo' ? renderRepoGuideHtml(this.lastGuide) : renderFileGuideHtml(this.lastGuide);
    } else if (this.loadingState && this.panel) {
      this.loadingState = { ...this.loadingState, model };
      this.panel.webview.html = renderLoadingHtml(this.loadingState);
    }
  }

  dispose(): void {
    this.panel?.dispose();
    this.panel = undefined;
  }

  private ensurePanel(shortTarget: string): vscode.WebviewPanel {
    const shortTitle = `AI 导审 · ${shortTarget}`;
    if (this.panel) {
      this.panel.title = shortTitle;
      if (!this.panel.visible) {
        this.panel.reveal(vscode.ViewColumn.Beside, true);
      }
      return this.panel;
    }

    const panel = vscode.window.createWebviewPanel(
      'redline.aiGuideCard',
      shortTitle,
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      { enableScripts: true, retainContextWhenHidden: true },
    );
    panel.onDidDispose(() => {
      if (this.panel === panel) {
        this.panel = undefined;
      }
    });
    panel.webview.onDidReceiveMessage((msg: unknown) => {
      if (!msg || typeof msg !== 'object') {
        return;
      }
      void this.onAction(msg as GuideWebviewAction);
    });
    this.panel = panel;
    return panel;
  }
}

const baseStyles = `
  :root {
    color-scheme: light dark;
  }
  * {
    box-sizing: border-box;
  }
  body {
    margin: 0;
    padding: 14px 16px 26px;
    font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, sans-serif);
    font-size: 13px;
    line-height: 1.5;
    color: var(--vscode-foreground);
    background: var(--vscode-editor-background);
  }
  .header {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding-bottom: 10px;
    border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.22));
    margin-bottom: 12px;
  }
  .title-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
  }
  .file-title {
    font-size: 13.5px;
    font-weight: 600;
    word-break: break-all;
  }
  .meta-row {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
    font-size: 12px;
    color: var(--vscode-descriptionForeground);
  }
  .overview-line {
    font-size: 12.5px;
    color: var(--vscode-foreground);
    padding: 6px 10px;
    border-radius: 5px;
    background: var(--vscode-textBlockQuote-background, rgba(128,128,128,0.1));
    border-left: 3px solid var(--vscode-textLink-foreground);
    margin-bottom: 12px;
  }
  .toolbar {
    display: flex;
    gap: 5px;
    flex-wrap: wrap;
    align-items: center;
  }
  button.btn {
    cursor: pointer;
    border: 1px solid var(--vscode-button-border, rgba(128,128,128,0.28));
    background: var(--vscode-button-secondaryBackground, rgba(128,128,128,0.14));
    color: var(--vscode-button-secondaryForeground, var(--vscode-foreground));
    border-radius: 4px;
    padding: 2px 8px;
    font-size: 11.5px;
    line-height: 1.4;
    white-space: nowrap;
  }
  button.btn:hover {
    background: var(--vscode-button-secondaryHoverBackground, rgba(128,128,128,0.25));
  }
  .section {
    margin-bottom: 14px;
  }
  .section-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 6px;
  }
  .section-title {
    font-size: 12px;
    font-weight: 600;
    color: var(--vscode-descriptionForeground);
  }

  /* Tree Styles */
  .tree-root {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  details.tree-branch {
    margin: 0;
  }
  details.tree-branch > summary {
    list-style: none;
    cursor: pointer;
    user-select: none;
  }
  details.tree-branch > summary::-webkit-details-marker {
    display: none;
  }
  .chevron {
    display: inline-block;
    width: 14px;
    font-size: 11px;
    color: var(--vscode-descriptionForeground);
    transition: transform 0.12s ease;
    flex-shrink: 0;
    text-align: center;
  }
  details.tree-branch[open] > summary .chevron {
    transform: rotate(90deg);
  }
  .leaf-dot {
    display: inline-block;
    width: 14px;
    font-size: 10px;
    color: var(--vscode-descriptionForeground);
    flex-shrink: 0;
    text-align: center;
  }
  .tree-children {
    margin-left: 9px;
    padding-left: 11px;
    border-left: 1px solid var(--vscode-tree-indentGuidesStroke, rgba(128,128,128,0.28));
    display: flex;
    flex-direction: column;
    gap: 2px;
    margin-top: 2px;
    margin-bottom: 4px;
  }
  .node-row {
    padding: 4px 6px;
    border-radius: 4px;
  }
  .node-row:hover {
    background: var(--vscode-list-hoverBackground, rgba(128,128,128,0.1));
  }
  .node-main {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 3px 10px;
  }
  .node-left {
    display: flex;
    align-items: baseline;
    gap: 5px;
    min-width: 0;
    flex-wrap: wrap;
  }
  .fn-jump {
    cursor: pointer;
    font-family: var(--vscode-editor-font-family, monospace);
    font-size: 12.5px;
    font-weight: 600;
    color: var(--vscode-textLink-foreground);
    overflow-wrap: anywhere;
  }
  .fn-jump:hover {
    text-decoration: underline;
  }
  .fn-jump-caller {
    font-weight: 400;
    color: var(--vscode-foreground);
    opacity: 0.88;
  }
  .loc-jump {
    cursor: pointer;
    font-family: var(--vscode-editor-font-family, monospace);
    font-size: 11px;
    color: var(--vscode-descriptionForeground);
    white-space: nowrap;
    flex-shrink: 0;
  }
  .loc-jump:hover {
    color: var(--vscode-textLink-foreground);
    text-decoration: underline;
  }
  .node-note {
    margin-left: 19px;
    margin-top: 1px;
    font-size: 12px;
    color: var(--vscode-foreground);
  }
  .tag {
    display: inline-block;
    padding: 0 5px;
    border-radius: 3px;
    font-size: 10.5px;
    font-weight: 600;
    line-height: 1.5;
    white-space: nowrap;
  }
  .tag-entry {
    background: var(--vscode-badge-background);
    color: var(--vscode-badge-foreground);
  }
  .tag-added {
    background: rgba(39, 174, 96, 0.2);
    color: var(--vscode-gitDecoration-addedResourceForeground, #27ae60);
  }
  .tag-modified {
    background: rgba(242, 153, 74, 0.2);
    color: var(--vscode-gitDecoration-modifiedResourceForeground, #e2933b);
  }
  .tag-count {
    font-weight: 400;
    background: rgba(128, 128, 128, 0.15);
    color: var(--vscode-descriptionForeground);
  }
  .banner {
    padding: 8px 10px;
    border-radius: 5px;
    margin-bottom: 12px;
    background: var(--vscode-textBlockQuote-background, rgba(128,128,128,0.12));
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 12px;
  }
  .banner-error {
    border-left: 3px solid var(--vscode-testing-iconFailed, #eb5757);
  }
  .focus-item {
    padding: 6px 8px;
    border-radius: 4px;
    border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.2));
    margin-bottom: 6px;
    cursor: pointer;
  }
  .focus-item:hover {
    border-color: var(--vscode-focusBorder, var(--vscode-textLink-foreground));
  }
  .sev-high { color: var(--vscode-testing-iconFailed, #eb5757); font-weight: 600; }
  .sev-medium { color: var(--vscode-editorWarning-foreground, #f2994a); font-weight: 600; }
  .sev-low { color: var(--vscode-editorInfo-foreground, #569cd6); font-weight: 600; }
  .empty-hint {
    color: var(--vscode-descriptionForeground);
    font-size: 12px;
    padding: 4px 0;
  }
`;

const clientScript = `
  const vscode = acquireVsCodeApi();
  document.addEventListener('click', (event) => {
    const copyBtn = event.target.closest('[data-copy]');
    if (copyBtn) {
      event.preventDefault();
      event.stopPropagation();
      vscode.postMessage({ type: 'copyText', text: copyBtn.getAttribute('data-copy') });
      const prev = copyBtn.textContent;
      copyBtn.textContent = '已复制';
      setTimeout(() => { copyBtn.textContent = prev; }, 1200);
      return;
    }
    const toggleAllBtn = event.target.closest('[data-toggle-tree]');
    if (toggleAllBtn) {
      event.preventDefault();
      const open = toggleAllBtn.getAttribute('data-toggle-tree') === 'expand';
      document.querySelectorAll('details.fn-tree-item, details.caller-tree-item').forEach((el) => { el.open = open; });
      return;
    }
    const actionBtn = event.target.closest('[data-action]');
    if (actionBtn) {
      event.preventDefault();
      event.stopPropagation();
      const action = actionBtn.getAttribute('data-action');
      if (action === 'rerunFile') {
        vscode.postMessage({
          type: 'rerunFile',
          repoId: actionBtn.getAttribute('data-repo-id'),
          path: actionBtn.getAttribute('data-path')
        });
      } else if (action === 'rerunRepo') {
        vscode.postMessage({
          type: 'rerunRepo',
          repoId: actionBtn.getAttribute('data-repo-id')
        });
      } else {
        vscode.postMessage({ type: action });
      }
      return;
    }
    const jumpUri = event.target.closest('[data-jump-uri]');
    if (jumpUri) {
      event.preventDefault();
      event.stopPropagation();
      vscode.postMessage({
        type: 'jumpUriLine',
        uri: jumpUri.getAttribute('data-jump-uri'),
        line: Number(jumpUri.getAttribute('data-line') || '1')
      });
      return;
    }
    const jumpFile = event.target.closest('[data-jump-line]');
    if (jumpFile) {
      event.preventDefault();
      event.stopPropagation();
      vscode.postMessage({
        type: 'jumpFileLine',
        repoId: jumpFile.getAttribute('data-repo-id'),
        path: jumpFile.getAttribute('data-path'),
        line: Number(jumpFile.getAttribute('data-jump-line') || '1')
      });
    }
  });
`;

function renderLoadingHtml(state: GuideLoadingState): string {
  const titleText =
    state.scope === 'repo'
      ? `${state.repoName}${state.fileCount ? `（${state.fileCount} 个文件）` : ''}`
      : `${state.repoName} / ${state.path ?? ''}`;

  const retryBtn =
    state.scope === 'repo'
      ? `<button class="btn" data-action="rerunRepo" data-repo-id="${esc(state.repoId)}">重试</button>`
      : `<button class="btn" data-action="rerunFile" data-repo-id="${esc(state.repoId)}" data-path="${esc(state.path ?? '')}">重试</button>`;

  const banner = state.errorText
    ? `<div class="banner banner-error">
        <div><strong>导审未完成：</strong>${esc(state.errorText)}</div>
        <div class="toolbar">
          ${retryBtn}
          <button class="btn" data-action="showLog">日志</button>
        </div>
      </div>`
    : `<div class="banner">
        <div>⏳ ${esc(state.statusText)}</div>
        <div class="toolbar">
          <button class="btn" data-action="showLog">日志</button>
          <button class="btn" data-action="cancel">取消</button>
        </div>
      </div>`;

  const prelimFunctions =
    state.scope === 'repo'
      ? (state.repoFacts?.files ?? []).flatMap((f) => f.facts.functions)
      : (state.lspFacts?.functions ?? []);
  const prelimGuides = buildChangedFunctionGuidesFromLsp(prelimFunctions);
  const treeHtml =
    prelimGuides.length > 0 ? renderChangedFunctionsSection(state.repoId, prelimGuides, true) : '';

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="UTF-8"><style>${baseStyles}</style></head>
<body>
  <div class="header">
    <div class="title-row">
      <div class="file-title">${esc(titleText)}</div>
      <div class="toolbar">
        <button class="btn" data-action="pickModel">${esc(state.model)}</button>
      </div>
    </div>
    <div class="meta-row"><span>${esc(state.modeLabel)}</span></div>
  </div>
  ${banner}
  ${treeHtml}
  <script>${clientScript}</script>
</body>
</html>`;
}

function renderRepoGuideHtml(guide: AiRepoGuide): string {
  const fnSection = renderChangedFunctionsSection(guide.repoId, guide.changedFunctions, false);
  const otherSection = renderOtherChangesSection(guide.repoId, guide.otherChanges);

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="UTF-8"><style>${baseStyles}</style></head>
<body>
  <div class="header">
    <div class="title-row">
      <div class="file-title">${esc(guide.repoName)}</div>
      <div class="toolbar">
        <button class="btn" data-action="pickModel">${esc(guide.model)}</button>
        <button class="btn" data-action="rerunRepo" data-repo-id="${esc(guide.repoId)}">刷新</button>
        <button class="btn" data-action="showLog">日志</button>
      </div>
    </div>
    <div class="meta-row"><span>${esc(guide.modeLabel)} · ${guide.fileCount} 个变更文件</span></div>
  </div>

  <div class="overview-line">${esc(guide.overview)}</div>
  ${fnSection}
  ${otherSection}

  <script>${clientScript}</script>
</body>
</html>`;
}

function renderFileGuideHtml(guide: AiFileGuide): string {
  const fnSection = renderChangedFunctionsSection(guide.repoId, guide.changedFunctions, false);
  const otherSection = renderOtherChangesSection(guide.repoId, guide.otherChanges);

  const focusSection =
    guide.focusPoints.length > 0
      ? `<div class="section">
          <div class="section-head">
            <span class="section-title">重点评审建议（${guide.focusPoints.length}）</span>
          </div>
          ${guide.focusPoints
            .map((pt) => {
              const range = pt.endLine ? `:${pt.line}-${pt.endLine}` : `:${pt.line}`;
              const copyBtn = pt.question
                ? `<button class="btn" style="margin-left:6px" data-copy="${esc(pt.question)}">复制提问</button>`
                : '';
              return `<div class="focus-item" data-repo-id="${esc(guide.repoId)}" data-path="${esc(guide.path)}" data-jump-line="${pt.line}">
                <div class="node-main">
                  <span><span class="${sevClass(pt.severity)}">[${severityLabel(pt.severity)}]</span> <strong>${esc(pt.title)}</strong></span>
                  <span><span class="loc-jump">${esc(range)}</span>${copyBtn}</span>
                </div>
                <div style="font-size:12px;margin-top:2px;color:var(--vscode-descriptionForeground)">${esc(pt.advice)}</div>
              </div>`;
            })
            .join('')}
        </div>`
      : '';

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="UTF-8"><style>${baseStyles}</style></head>
<body>
  <div class="header">
    <div class="title-row">
      <div class="file-title">${esc(guide.repoName)} / ${esc(guide.path)}</div>
      <div class="toolbar">
        <button class="btn" data-action="pickModel">${esc(guide.model)}</button>
        <button class="btn" data-action="rerunFile" data-repo-id="${esc(guide.repoId)}" data-path="${esc(guide.path)}">刷新</button>
        <button class="btn" data-action="showLog">日志</button>
      </div>
    </div>
    <div class="meta-row"><span>${esc(guide.modeLabel)}</span></div>
  </div>

  <div class="overview-line">${esc(guide.overview)}</div>
  ${fnSection}
  ${otherSection}
  ${focusSection}

  <script>${clientScript}</script>
</body>
</html>`;
}

function renderChangedFunctionsSection(
  repoId: string,
  functions: readonly ChangedFunctionGuide[],
  preliminary: boolean,
): string {
  if (functions.length === 0) {
    return `<div class="section">
      <div class="section-head"><span class="section-title">变更 / 新增函数</span></div>
      <div class="empty-hint">未检测到函数级改动</div>
    </div>`;
  }

  const hasExpandable = functions.some((fn) => fn.callers.length > 0);
  const expandControls = hasExpandable
    ? `<div class="toolbar">
        <button class="btn" data-toggle-tree="expand">展开入口</button>
        <button class="btn" data-toggle-tree="collapse">全部收起</button>
      </div>`
    : '';

  const titleHint = preliminary
    ? `变更 / 新增函数（${functions.length} · 正在生成改动说明…）`
    : `变更 / 新增函数（${functions.length} · 点击展开查看影响的入口）`;

  return `<div class="section">
    <div class="section-head">
      <span class="section-title">${esc(titleHint)}</span>
      ${expandControls}
    </div>
    <div class="tree-root">
      ${functions.map((fn) => renderChangedFunctionHtml(repoId, fn)).join('')}
    </div>
  </div>`;
}

function renderChangedFunctionHtml(repoId: string, fn: ChangedFunctionGuide): string {
  const jumpAttrs = fn.uri
    ? `data-jump-uri="${esc(fn.uri)}" data-line="${fn.line}"`
    : `data-repo-id="${esc(repoId)}" data-path="${esc(fn.relPath)}" data-jump-line="${fn.line}"`;

  const locRange = fn.endLine ? `${fn.line}-${fn.endLine}` : `${fn.line}`;
  const locText = `${fn.relPath}:${locRange}`;

  const badges: string[] = [];
  if (fn.changeKind === 'added') {
    badges.push('<span class="tag tag-added">新增</span>');
  } else {
    badges.push('<span class="tag tag-modified">变更</span>');
  }

  if (fn.isSelfEntrypoint) {
    badges.push('<span class="tag tag-entry">本身即入口</span>');
  } else if (fn.entryCount > 0) {
    badges.push(`<span class="tag tag-count">影响 ${fn.entryCount} 个入口</span>`);
  }

  const noteHtml = fn.note ? `<div class="node-note">${esc(fn.note)}</div>` : '';

  if (fn.callers.length > 0) {
    return `<details class="tree-branch fn-tree-item">
      <summary class="node-row">
        <div class="node-main">
          <span class="node-left">
            <span class="chevron">▸</span>
            ${badges.join('')}
            <span class="fn-jump" ${jumpAttrs}>${esc(fn.name)}</span>
          </span>
          <span class="loc-jump" ${jumpAttrs}>${esc(locText)}</span>
        </div>
        ${noteHtml}
      </summary>
      <div class="tree-children">
        ${fn.callers.map((caller) => renderCallerTreeHtml(repoId, caller)).join('')}
      </div>
    </details>`;
  }

  return `<div class="node-row">
    <div class="node-main">
      <span class="node-left">
        <span class="leaf-dot">•</span>
        ${badges.join('')}
        <span class="fn-jump" ${jumpAttrs}>${esc(fn.name)}</span>
      </span>
      <span class="loc-jump" ${jumpAttrs}>${esc(locText)}</span>
    </div>
    ${noteHtml}
  </div>`;
}

function renderCallerTreeHtml(repoId: string, node: CallerTreeNode): string {
  const jumpAttrs = node.uri
    ? `data-jump-uri="${esc(node.uri)}" data-line="${node.line}"`
    : `data-repo-id="${esc(repoId)}" data-path="${esc(node.relPath)}" data-jump-line="${node.line}"`;

  const locText = `${node.relPath}:${node.line}`;
  const badges: string[] = [];
  if (node.isEntrypoint) {
    badges.push('<span class="tag tag-entry">入口</span>');
  }
  if (node.changeKind === 'added') {
    badges.push('<span class="tag tag-added">新增</span>');
  } else if (node.changeKind === 'modified') {
    badges.push('<span class="tag tag-modified">变更</span>');
  }

  if (node.children.length > 0) {
    // 中间扇出 <= 4 默认展开直达入口；若遇到像 OpenConvert 扇出 8 个入口的汇聚点则折叠显示计数，再点一下即展开
    const openByDefault = node.children.length <= 4;
    if (!openByDefault && node.entryCount > 0) {
      badges.push(`<span class="tag tag-count">${node.entryCount} 个入口</span>`);
    }
    return `<details class="tree-branch caller-tree-item" ${openByDefault ? 'open' : ''}>
      <summary class="node-row">
        <div class="node-main">
          <span class="node-left">
            <span class="chevron">▸</span>
            ${badges.join('')}
            <span class="fn-jump fn-jump-caller" ${jumpAttrs}>${esc(node.name)}</span>
          </span>
          <span class="loc-jump" ${jumpAttrs}>${esc(locText)}</span>
        </div>
      </summary>
      <div class="tree-children">
        ${node.children.map((child) => renderCallerTreeHtml(repoId, child)).join('')}
      </div>
    </details>`;
  }

  return `<div class="node-row">
    <div class="node-main">
      <span class="node-left">
        <span class="leaf-dot">↑</span>
        ${badges.join('')}
        <span class="fn-jump ${node.isEntrypoint ? '' : 'fn-jump-caller'}" ${jumpAttrs}>${esc(node.name)}</span>
      </span>
      <span class="loc-jump" ${jumpAttrs}>${esc(locText)}</span>
    </div>
  </div>`;
}

function renderOtherChangesSection(repoId: string, others: readonly GuideOtherChange[]): string {
  if (others.length === 0) {
    return '';
  }
  const itemsHtml = others
    .map((item) => {
      const badge =
        item.changeKind === 'added'
          ? '<span class="tag tag-added">新增</span>'
          : '<span class="tag tag-modified">变更</span>';
      const loc = item.line ? `${item.path}:${item.line}` : item.path;
      return `<div class="node-row">
        <div class="node-main">
          <span class="node-left">
            <span class="leaf-dot">•</span>
            ${badge}
            <span class="fn-jump" data-repo-id="${esc(repoId)}" data-path="${esc(item.path)}" data-jump-line="${item.line ?? 1}">${esc(item.path)}</span>
          </span>
          <span class="loc-jump" data-repo-id="${esc(repoId)}" data-path="${esc(item.path)}" data-jump-line="${item.line ?? 1}">${esc(loc)}</span>
        </div>
        <div class="node-note">${esc(item.note)}</div>
      </div>`;
    })
    .join('');

  return `<div class="section">
    <details class="tree-branch">
      <summary class="node-row">
        <div class="node-main">
          <span class="node-left">
            <span class="chevron">▸</span>
            <span class="section-title">常量 / 结构体 / 配置变更（${others.length}）</span>
          </span>
        </div>
      </summary>
      <div class="tree-children">${itemsHtml}</div>
    </details>
  </div>`;
}

function sevClass(severity: AiSeverity): string {
  if (severity === 'high') {
    return 'sev-high';
  }
  if (severity === 'medium') {
    return 'sev-medium';
  }
  return 'sev-low';
}

function esc(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

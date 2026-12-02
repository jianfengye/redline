import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { parseMergeRequestLinks } from './mrComment';

let activeClose: (() => void) | undefined;

export function promptMergeRequestInput(prefill?: string): Promise<string | undefined> {
  activeClose?.();

  const panel = vscode.window.createWebviewPanel(
    'redline.mrInput',
    '输入你要 review 的 mr',
    vscode.ViewColumn.Active,
    {
      enableScripts: true,
      retainContextWhenHidden: false,
    },
  );

  const nonce = randomBytes(16).toString('hex');
  panel.webview.html = buildHtml(nonce);

  return new Promise((resolve) => {
    let settled = false;
    const disposables: vscode.Disposable[] = [];

    const finish = (value: string | undefined) => {
      if (settled) {
        return;
      }
      settled = true;
      if (activeClose === cancel) {
        activeClose = undefined;
      }
      while (disposables.length > 0) {
        disposables.pop()?.dispose();
      }
      panel.dispose();
      resolve(value);
    };

    const cancel = () => finish(undefined);
    activeClose = cancel;

    const sendPreview = (text: string) => {
      const items = parseMergeRequestLinks(text).map((link) => ({
        project: link.repository.project,
        iid: link.iid,
        host: link.repository.host,
      }));
      void panel.webview.postMessage({ type: 'preview', items });
    };

    disposables.push(
      panel.onDidDispose(() => finish(undefined)),
      panel.webview.onDidReceiveMessage((message: unknown) => {
        if (typeof message !== 'object' || message === null) {
          return;
        }
        const payload = message as { type?: unknown; text?: unknown };
        if (payload.type === 'ready') {
          const initial = prefill ?? '';
          void panel.webview.postMessage({ type: 'init', text: initial });
          sendPreview(initial);
          return;
        }
        if (payload.type === 'change' && typeof payload.text === 'string') {
          sendPreview(payload.text);
          return;
        }
        if (payload.type === 'submit' && typeof payload.text === 'string') {
          finish(payload.text);
          return;
        }
        if (payload.type === 'cancel') {
          finish(undefined);
        }
      }),
    );
  });
}

function buildHtml(nonce: string): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 28px 32px;
      color: var(--vscode-foreground);
      background: var(--vscode-editor-background);
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size);
    }
    .container {
      max-width: 780px;
      margin: 0 auto;
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    h2 {
      margin: 0;
      font-size: 16px;
      font-weight: 600;
    }
    .hint {
      margin: 0;
      color: var(--vscode-descriptionForeground);
      line-height: 1.5;
    }
    textarea {
      width: 100%;
      min-height: 220px;
      resize: vertical;
      padding: 12px 14px;
      line-height: 1.6;
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: var(--vscode-editor-font-size, 13px);
      color: var(--vscode-input-foreground);
      background: var(--vscode-input-background);
      border: 1px solid var(--vscode-input-border, var(--vscode-widget-border, transparent));
      border-radius: 6px;
      outline: none;
    }
    textarea:focus {
      border-color: var(--vscode-focusBorder);
    }
    textarea::placeholder {
      color: var(--vscode-input-placeholderForeground);
    }
    .preview {
      padding: 10px 12px;
      border-radius: 6px;
      background: var(--vscode-textBlockQuote-background, rgba(127, 127, 127, 0.08));
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .preview-title {
      font-size: 12px;
      color: var(--vscode-descriptionForeground);
    }
    .tags {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
    }
    .tag {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 3px 9px;
      border-radius: 4px;
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 12px;
      background: var(--vscode-badge-background);
      color: var(--vscode-badge-foreground);
    }
    .actions {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-top: 4px;
    }
    .shortcut {
      font-size: 12px;
      color: var(--vscode-descriptionForeground);
    }
    .buttons {
      display: flex;
      gap: 10px;
    }
    button {
      padding: 6px 16px;
      border-radius: 4px;
      font-size: 13px;
      cursor: pointer;
      border: 1px solid transparent;
    }
    button.secondary {
      background: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
    }
    button.secondary:hover {
      background: var(--vscode-button-secondaryHoverBackground);
    }
    button.primary {
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
    }
    button.primary:hover:not(:disabled) {
      background: var(--vscode-button-hoverBackground);
    }
    button.primary:disabled {
      opacity: 0.5;
      cursor: not-allowed;
    }
  </style>
</head>
<body>
  <div class="container">
    <h2>输入你要 Review 的 MR</h2>
    <p class="hint">直接粘贴整段聊天消息即可，插件会自动提取里面的工蜂 MR / GitHub PR 链接，筛选对应仓库并切换到比对分支。</p>
    <textarea id="input" placeholder="粘贴包含 merge_requests 或 pull 链接的多行消息…"></textarea>
    <div class="preview">
      <div class="preview-title" id="previewTitle">暂未识别到 MR / PR 链接</div>
      <div class="tags" id="tags"></div>
    </div>
    <div class="actions">
      <span class="shortcut">快捷键：⌘/Ctrl + Enter 开始比对，Esc 取消</span>
      <div class="buttons">
        <button type="button" class="secondary" id="cancelBtn">取消</button>
        <button type="button" class="primary" id="submitBtn" disabled>开始比对</button>
      </div>
    </div>
  </div>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const input = document.getElementById('input');
    const previewTitle = document.getElementById('previewTitle');
    const tags = document.getElementById('tags');
    const submitBtn = document.getElementById('submitBtn');
    const cancelBtn = document.getElementById('cancelBtn');
    let recognizedCount = 0;

    function submit() {
      if (recognizedCount < 1) {
        return;
      }
      vscode.postMessage({ type: 'submit', text: input.value });
    }

    input.addEventListener('input', () => {
      vscode.postMessage({ type: 'change', text: input.value });
    });

    input.addEventListener('keydown', (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
        event.preventDefault();
        submit();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        vscode.postMessage({ type: 'cancel' });
      }
    });

    submitBtn.addEventListener('click', submit);
    cancelBtn.addEventListener('click', () => vscode.postMessage({ type: 'cancel' }));

    window.addEventListener('message', (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') {
        return;
      }
      if (msg.type === 'init') {
        input.value = msg.text || '';
        input.focus();
        input.select();
        return;
      }
      if (msg.type === 'preview') {
        const items = Array.isArray(msg.items) ? msg.items : [];
        recognizedCount = items.length;
        tags.textContent = '';
        if (items.length === 0) {
          previewTitle.textContent = '暂未识别到 MR / PR 链接';
          submitBtn.disabled = true;
          submitBtn.textContent = '开始比对';
          return;
        }
        previewTitle.textContent = '已识别 ' + items.length + ' 个待 Review 的合并请求：';
        submitBtn.disabled = false;
        submitBtn.textContent = '开始比对 (' + items.length + ')';
        for (const item of items) {
          const span = document.createElement('span');
          span.className = 'tag';
          span.textContent = item.project + ' !' + item.iid;
          tags.appendChild(span);
        }
      }
    });

    vscode.postMessage({ type: 'ready' });
  </script>
</body>
</html>`;
}

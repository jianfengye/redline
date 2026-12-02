import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import type { ImpactStore } from '../impact/ImpactStore';
import type { ReviewController } from '../review/ReviewController';
import type { AiGuideWebview } from './AiGuideWebview';
import {
  buildAiFileGuidePrompt,
  buildAiRepoGuidePrompt,
  parseAiFileGuide,
  parseAiRepoGuide,
  type LspFileGuideFacts,
  type LspRepoGuideFacts,
} from './aiGuideCore';
import type { AiReviewPanel } from './AiReviewPanel';
import {
  defaultAiReviewModel,
  presetFastAiModels,
  type AgentModelOption,
} from './aiReviewCore';
import { collectFileGuideImpact, collectRepoGuideImpact } from './collectFileGuideImpact';
import {
  AgentCancelledError,
  checkAgentAuthenticated,
  listAgentModels,
  resolveAgentBinary,
  runCursorAgentPrompt,
  type AgentProgressUpdate,
} from './CursorAgentRunner';
import {
  localBridgeCancelCommand,
  localBridgeLoginCommand,
  localBridgeModelsCommand,
  localBridgeRunCommand,
  localBridgeStatusCommand,
  type LocalBridgeModelsResult,
  type LocalBridgeProgressPayload,
  type LocalBridgeRunRequest,
  type LocalBridgeRunResult,
  type LocalBridgeStatus,
} from './localBridgeProtocol';

export function getConfiguredAiReviewModel(): string {
  const configured = vscode.workspace.getConfiguration('redline').get<string>('aiReviewModel')?.trim();
  return configured || defaultAiReviewModel;
}

export async function pickAiReviewModel(aiPanel: AiReviewPanel, guideWebview?: AiGuideWebview): Promise<void> {
  const current = getConfiguredAiReviewModel();
  const isRemote = Boolean(vscode.env.remoteName);

  const dynamicModels = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Window, title: '正在读取可用 Cursor 模型列表…' },
    async (): Promise<AgentModelOption[]> => {
      if (isRemote) {
        try {
          return (await vscode.commands.executeCommand<LocalBridgeModelsResult>(localBridgeModelsCommand)) ?? [];
        } catch {
          return [];
        }
      }
      const binary = await resolveAgentBinary();
      return binary ? listAgentModels(binary) : [];
    },
  );

  type ModelPickItem = vscode.QuickPickItem & { modelId?: string; custom?: boolean };
  const items: ModelPickItem[] = [];
  const seen = new Set<string>();

  items.push({ label: '推荐快速模型', kind: vscode.QuickPickItemKind.Separator });
  for (const preset of presetFastAiModels) {
    seen.add(preset.id);
    items.push({
      label: preset.id === current ? `$(check) ${preset.id}` : preset.id,
      description: preset.label,
      detail: preset.description,
      modelId: preset.id,
    });
  }

  const extras = dynamicModels.filter((item) => !seen.has(item.id));
  if (extras.length > 0) {
    items.push({ label: '当前 Cursor 账号全部可用模型', kind: vscode.QuickPickItemKind.Separator });
    for (const model of extras) {
      seen.add(model.id);
      items.push({
        label: model.id === current ? `$(check) ${model.id}` : model.id,
        description: model.label,
        modelId: model.id,
      });
    }
  }

  items.push({ label: '其他', kind: vscode.QuickPickItemKind.Separator });
  items.push({
    label: '$(edit) 手动输入模型 ID…',
    description: '输入 agent models 中的任意模型 ID',
    custom: true,
  });

  const picked = await vscode.window.showQuickPick(items, {
    title: `选择 AI 导审模型（当前：${current}）`,
    placeHolder: '快速导审推荐使用 composer-2.5-fast / claude-haiku-5-5-low / claude-sonnet-5-5-low',
    matchOnDescription: true,
    matchOnDetail: true,
  });
  if (!picked) {
    return;
  }

  let nextModel = picked.modelId;
  if (picked.custom) {
    const typed = await vscode.window.showInputBox({
      title: '输入 Cursor CLI 模型 ID',
      value: current,
      prompt: '例如 composer-2.5-fast、claude-haiku-5-5-low、claude-sonnet-5-5-low、gemini-3.8-flash-low 或 auto',
    });
    nextModel = typed?.trim();
  }
  if (!nextModel) {
    return;
  }

  await vscode.workspace.getConfiguration('redline').update('aiReviewModel', nextModel, vscode.ConfigurationTarget.Global);
  aiPanel.setModel(nextModel);
  guideWebview?.refreshModel(nextModel);
  void vscode.window.showInformationMessage(`已切换 AI 导审模型为：${nextModel}`);
}

export class AiReviewBridgeProgressHub {
  private readonly listeners = new Map<string, (update: AgentProgressUpdate) => void>();

  subscribe(requestId: string, listener: (update: AgentProgressUpdate) => void): vscode.Disposable {
    this.listeners.set(requestId, listener);
    return {
      dispose: () => {
        this.listeners.delete(requestId);
      },
    };
  }

  dispatch(payload: LocalBridgeProgressPayload | undefined): void {
    if (!payload?.requestId) {
      return;
    }
    this.listeners.get(payload.requestId)?.({
      statusText: payload.statusText,
      logLine: payload.logLine,
    });
  }
}

export class GuideCancelController {
  private activeSource: vscode.CancellationTokenSource | undefined;

  attach(source: vscode.CancellationTokenSource): void {
    this.activeSource?.cancel();
    this.activeSource = source;
  }

  cancelActive(): void {
    this.activeSource?.cancel();
  }

  clear(source: vscode.CancellationTokenSource): void {
    if (this.activeSource === source) {
      this.activeSource = undefined;
    }
  }
}

function formatTimestamp(): string {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const ss = String(now.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

export async function runAiFileGuide(
  controller: ReviewController,
  aiPanel: AiReviewPanel,
  guideWebview: AiGuideWebview,
  cancelController: GuideCancelController,
  impactStore: ImpactStore,
  logChannel: vscode.OutputChannel,
  progressHub: AiReviewBridgeProgressHub,
  options: { repoId: string; filePath: string; ensureEditorOpen?: boolean },
): Promise<void> {
  const appendLog = (text: string) => {
    logChannel.appendLine(`[${formatTimestamp()}] ${text}`);
  };

  const model = getConfiguredAiReviewModel();
  aiPanel.setModel(model);
  const isRemote = Boolean(vscode.env.remoteName);

  let collected: Awaited<ReturnType<ReviewController['collectDiffsForAiReview']>>;
  try {
    collected = await controller.collectDiffsForAiReview({
      repoId: options.repoId,
      filePath: options.filePath,
      contextLines: isRemote ? 25 : 15,
    });
  } catch (error) {
    void vscode.window.showInformationMessage(error instanceof Error ? error.message : '无法读取待导审的文件改动');
    return;
  }

  const targetFile = collected.files[0];
  if (!targetFile) {
    void vscode.window.showInformationMessage('该文件没有可导审的文本差异');
    return;
  }

  if (options.ensureEditorOpen) {
    await controller.openFindingLocation(collected.repoId, targetFile.path, 1, vscode.ViewColumn.One);
  }

  const executePrompt = isRemote
    ? await prepareLocalBridgeExecutor(model, progressHub, appendLog)
    : await prepareDirectLocalExecutor(collected.workspacePath, model, appendLog);
  if (!executePrompt) {
    return;
  }

  const scopeTitle = `${collected.repoName}/${targetFile.path}`;
  logChannel.appendLine('');
  appendLog(
    `========== 开始 AI 文件导审：${scopeTitle} (${collected.modeLabel} · 模型 ${model}${isRemote ? ' · SSH 本机桥接' : ' · 本地直连'}，补丁 ${(targetFile.patch.length / 1024).toFixed(1)} KB) ==========`,
  );

  const startedAt = Date.now();
  let currentStep = '正在通过语言服务定位变更函数与调用链入口…';
  let lspFacts: LspFileGuideFacts | undefined;

  guideWebview.showLoading({
    scope: 'file',
    repoId: collected.repoId,
    repoName: collected.repoName,
    path: targetFile.path,
    modeLabel: collected.modeLabel,
    model,
    statusText: `0s · ${currentStep}`,
  });
  aiPanel.setRunning(`正在导审 ${targetFile.path}`, `0s · ${currentStep}`);

  const linkedCancel = new vscode.CancellationTokenSource();
  cancelController.attach(linkedCancel);

  try {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `AI 导审 ${targetFile.path}`,
        cancellable: true,
      },
      async (progress, uiToken) => {
        const uiCancelSub = uiToken.onCancellationRequested(() => linkedCancel.cancel());
        const updateUiStatus = () => {
          const elapsedSec = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
          const detail = `${elapsedSec}s · ${currentStep}`;
          progress.report({ message: detail });
          aiPanel.setRunning(`正在导审 ${targetFile.path}`, detail);
          guideWebview.updateLoadingStatus(detail, { lspFacts });
        };

        updateUiStatus();
        const ticker = setInterval(updateUiStatus, 1000);

        let rawOutput = '';
        try {
          const repoUri = controller.repoUri(collected.repoId);
          if (repoUri) {
            lspFacts = await collectFileGuideImpact({
              repoUri,
              filePath: targetFile.path,
              fileStatus: targetFile.status,
              patch: targetFile.patch,
              impactStore,
              onLog: appendLog,
            });
            if (lspFacts) {
              appendLog(`LSP 静态分析完成：识别到 ${lspFacts.functions.length} 个变更函数`);
            } else {
              appendLog('LSP 静态分析未返回符号（将由模型直接从代码与补丁推导函数与入口）');
            }
          }

          if (linkedCancel.token.isCancellationRequested) {
            throw new AgentCancelledError();
          }

          currentStep = `正在由 ${model} 归纳入口影响与函数改动…`;
          updateUiStatus();

          const prompt = buildAiFileGuidePrompt({
            repoName: collected.repoName,
            modeLabel: collected.modeLabel,
            filePath: targetFile.path,
            status: targetFile.status,
            patch: targetFile.patch,
            lspFacts,
            workspaceReadable: !isRemote,
          });

          rawOutput = await executePrompt(prompt, linkedCancel.token, (update) => {
            if (update.logLine) {
              appendLog(update.logLine);
            }
            if (update.statusText) {
              currentStep = update.statusText;
              updateUiStatus();
            }
          });
        } finally {
          clearInterval(ticker);
          uiCancelSub.dispose();
        }

        const totalSec = ((Date.now() - startedAt) / 1000).toFixed(1);
        const guide = parseAiFileGuide(
          rawOutput,
          {
            repoId: collected.repoId,
            repoName: collected.repoName,
            path: targetFile.path,
            status: targetFile.status,
            modeLabel: collected.modeLabel,
            model,
          },
          lspFacts,
        );
        appendLog(
          `导审完成，总耗时 ${totalSec}s：${guide.changedFunctions.length} 个变更/新增函数，${guide.focusPoints.length} 条建议`,
        );

        guideWebview.showGuide(guide);
        aiPanel.upsertGuide(guide);
      },
    );
  } catch (error) {
    if (error instanceof AgentCancelledError) {
      appendLog('已取消本次 AI 导审');
      aiPanel.setRunning(undefined);
      aiPanel.setNote('已取消 AI 导审');
      guideWebview.showError('已手动取消');
      return;
    }
    const message = error instanceof Error ? error.message : 'AI 导审执行失败';
    appendLog(`AI 导审失败：${message}`);
    aiPanel.setRunning(undefined);
    aiPanel.setNote(`AI 导审失败：${message}`);
    guideWebview.showError(message);
    const action = await vscode.window.showErrorMessage(`AI 导审失败：${message}`, '查看日志');
    if (action === '查看日志') {
      logChannel.show(true);
    }
  } finally {
    cancelController.clear(linkedCancel);
    linkedCancel.dispose();
  }
}

export async function runAiRepoGuide(
  controller: ReviewController,
  aiPanel: AiReviewPanel,
  guideWebview: AiGuideWebview,
  cancelController: GuideCancelController,
  impactStore: ImpactStore,
  logChannel: vscode.OutputChannel,
  progressHub: AiReviewBridgeProgressHub,
  options: { repoId?: string },
): Promise<void> {
  const appendLog = (text: string) => {
    logChannel.appendLine(`[${formatTimestamp()}] ${text}`);
  };

  const model = getConfiguredAiReviewModel();
  aiPanel.setModel(model);
  const isRemote = Boolean(vscode.env.remoteName);

  let collected: Awaited<ReturnType<ReviewController['collectDiffsForAiReview']>>;
  try {
    collected = await controller.collectDiffsForAiReview({
      repoId: options.repoId,
      contextLines: isRemote ? 16 : 8,
    });
  } catch (error) {
    void vscode.window.showInformationMessage(error instanceof Error ? error.message : '无法读取待导审的仓库改动');
    return;
  }

  const firstFile = collected.files[0];
  if (firstFile && vscode.window.visibleTextEditors.length === 0) {
    await controller.openFindingLocation(collected.repoId, firstFile.path, 1, vscode.ViewColumn.One);
  }

  const executePrompt = isRemote
    ? await prepareLocalBridgeExecutor(model, progressHub, appendLog)
    : await prepareDirectLocalExecutor(collected.workspacePath, model, appendLog);
  if (!executePrompt) {
    return;
  }

  const scopeTitle = `${collected.repoName}（${collected.files.length} 个文件）`;
  const patchTotalBytes = collected.files.reduce((sum, item) => sum + item.patch.length, 0);

  logChannel.appendLine('');
  appendLog(
    `========== 开始仓库级 AI 导审：${scopeTitle} (${collected.modeLabel} · 模型 ${model}${isRemote ? ' · SSH 本机桥接' : ' · 本地直连'}，补丁 ${(patchTotalBytes / 1024).toFixed(1)} KB) ==========`,
  );

  const startedAt = Date.now();
  let currentStep = '正在通过语言服务分析全仓变更函数与入口接口…';
  let repoFacts: LspRepoGuideFacts | undefined;

  guideWebview.showLoading({
    scope: 'repo',
    repoId: collected.repoId,
    repoName: collected.repoName,
    fileCount: collected.files.length,
    modeLabel: collected.modeLabel,
    model,
    statusText: `0s · ${currentStep}`,
  });
  aiPanel.setRunning(`正在导审仓库 ${collected.repoName}`, `0s · ${currentStep}`);

  const linkedCancel = new vscode.CancellationTokenSource();
  cancelController.attach(linkedCancel);

  try {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `AI 导审仓库 ${scopeTitle}`,
        cancellable: true,
      },
      async (progress, uiToken) => {
        const uiCancelSub = uiToken.onCancellationRequested(() => linkedCancel.cancel());
        const updateUiStatus = () => {
          const elapsedSec = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
          const detail = `${elapsedSec}s · ${currentStep}`;
          progress.report({ message: detail });
          aiPanel.setRunning(`正在导审仓库 ${collected.repoName}`, detail);
          guideWebview.updateLoadingStatus(detail, { repoFacts });
        };

        updateUiStatus();
        const ticker = setInterval(updateUiStatus, 1000);

        let rawOutput = '';
        try {
          const repoUri = controller.repoUri(collected.repoId);
          if (repoUri) {
            repoFacts = await collectRepoGuideImpact({
              repoUri,
              files: collected.files,
              impactStore,
              onLog: appendLog,
            });
            if (repoFacts) {
              const fnTotal = repoFacts.files.reduce((sum, f) => sum + f.facts.functions.length, 0);
              appendLog(`全仓 LSP 静态分析完成：覆盖 ${repoFacts.files.length} 个文件，共 ${fnTotal} 个变更函数`);
            } else {
              appendLog('全仓 LSP 静态分析未返回符号（将由模型直接从补丁推导入口调用树）');
            }
          }

          if (linkedCancel.token.isCancellationRequested) {
            throw new AgentCancelledError();
          }

          currentStep = `正在由 ${model} 填写各变更函数的改动说明…`;
          updateUiStatus();

          const prompt = buildAiRepoGuidePrompt({
            repoName: collected.repoName,
            modeLabel: collected.modeLabel,
            files: collected.files,
            repoFacts,
            workspaceReadable: !isRemote,
          });

          rawOutput = await executePrompt(prompt, linkedCancel.token, (update) => {
            if (update.logLine) {
              appendLog(update.logLine);
            }
            if (update.statusText) {
              currentStep = update.statusText;
              updateUiStatus();
            }
          });
        } finally {
          clearInterval(ticker);
          uiCancelSub.dispose();
        }

        const totalSec = ((Date.now() - startedAt) / 1000).toFixed(1);
        const repoGuide = parseAiRepoGuide(
          rawOutput,
          {
            repoId: collected.repoId,
            repoName: collected.repoName,
            modeLabel: collected.modeLabel,
            model,
            changedFiles: collected.files.map((f) => ({ path: f.path, status: f.status })),
          },
          repoFacts,
        );
        appendLog(`仓库导审完成，总耗时 ${totalSec}s：共 ${repoGuide.changedFunctions.length} 个变更/新增函数`);

        guideWebview.showGuide(repoGuide);
        aiPanel.upsertRepoGuide(repoGuide);

        const firstFn = repoGuide.changedFunctions[0];
        if (firstFn) {
          await controller.openFindingLocation(
            collected.repoId,
            firstFn.relPath,
            firstFn.line,
            vscode.ViewColumn.One,
          );
        }
      },
    );
  } catch (error) {
    if (error instanceof AgentCancelledError) {
      appendLog('已取消本次仓库 AI 导审');
      aiPanel.setRunning(undefined);
      aiPanel.setNote('已取消仓库 AI 导审');
      guideWebview.showError('已手动取消');
      return;
    }
    const message = error instanceof Error ? error.message : '仓库 AI 导审执行失败';
    appendLog(`仓库 AI 导审失败：${message}`);
    aiPanel.setRunning(undefined);
    aiPanel.setNote(`仓库 AI 导审失败：${message}`);
    guideWebview.showError(message);
    const action = await vscode.window.showErrorMessage(`仓库 AI 导审失败：${message}`, '查看日志');
    if (action === '查看日志') {
      logChannel.show(true);
    }
  } finally {
    cancelController.clear(linkedCancel);
    linkedCancel.dispose();
  }
}

type PromptExecutor = (
  prompt: string,
  token: vscode.CancellationToken,
  onProgress: (update: AgentProgressUpdate) => void,
) => Promise<string>;

async function prepareDirectLocalExecutor(
  workspacePath: string,
  model: string,
  appendLog: (text: string) => void,
): Promise<PromptExecutor | undefined> {
  const binary = await resolveAgentBinary();
  if (!binary) {
    appendLog('未在本机找到 Cursor CLI (agent)');
    const action = await vscode.window.showWarningMessage(
      '未找到本机 Cursor CLI（agent），请先安装后再使用 AI 导审',
      '复制安装命令',
    );
    if (action === '复制安装命令') {
      await vscode.env.clipboard.writeText('curl https://cursor.com/install -fsS | bash');
      void vscode.window.showInformationMessage('已复制安装命令到剪贴板');
    }
    return undefined;
  }

  const authed = await checkAgentAuthenticated(binary);
  if (!authed) {
    appendLog(`检测到 Cursor CLI (${binary}) 尚未登录`);
    const action = await vscode.window.showWarningMessage(
      '尚未登录本机 Cursor CLI，登录后即可使用当前 Cursor 账号进行 AI 导审',
      '打开终端登录',
    );
    if (action === '打开终端登录') {
      const terminal = vscode.window.createTerminal({ name: 'Cursor CLI 登录' });
      terminal.show();
      terminal.sendText(`"${binary}" login`);
    }
    return undefined;
  }

  return (prompt, token, onProgress) =>
    runCursorAgentPrompt({
      binary,
      workspacePath,
      prompt,
      model,
      token,
      onProgress,
    });
}

async function prepareLocalBridgeExecutor(
  model: string,
  progressHub: AiReviewBridgeProgressHub,
  appendLog: (text: string) => void,
): Promise<PromptExecutor | undefined> {
  let status: LocalBridgeStatus | undefined;
  try {
    status = await vscode.commands.executeCommand<LocalBridgeStatus>(localBridgeStatusCommand);
  } catch (error) {
    appendLog(`调用本机桥接状态检查失败：${error instanceof Error ? error.message : String(error)}`);
    status = undefined;
  }

  if (!status) {
    void vscode.window.showWarningMessage(
      '当前处于 SSH 远端连接：请先在本机安装配套桥接插件「redline-local-ai-0.1.2.vsix」并执行 Reload Window，即可复用本机 Cursor CLI 进行 AI 导审',
    );
    return undefined;
  }

  if (!status.installed) {
    appendLog('本机桥接返回：未在本地电脑找到 Cursor CLI (agent)');
    const action = await vscode.window.showWarningMessage(
      '未在你的本地电脑上找到 Cursor CLI（agent），请先在本机终端安装',
      '复制本机安装命令',
    );
    if (action === '复制本机安装命令') {
      await vscode.env.clipboard.writeText('curl https://cursor.com/install -fsS | bash');
      void vscode.window.showInformationMessage('已复制安装命令到剪贴板');
    }
    return undefined;
  }

  if (!status.authenticated) {
    appendLog(`本机桥接返回：本地 Cursor CLI (${status.binary ?? 'agent'}) 尚未登录`);
    const action = await vscode.window.showWarningMessage(
      '你本地电脑上的 Cursor CLI 尚未登录，登录后即可进行 AI 导审',
      '在本机打开终端登录',
    );
    if (action === '在本机打开终端登录') {
      await vscode.commands.executeCommand(localBridgeLoginCommand);
    }
    return undefined;
  }

  return async (prompt, token, onProgress) => {
    if (token.isCancellationRequested) {
      throw new AgentCancelledError();
    }
    const requestId = randomUUID();
    const progressSub = progressHub.subscribe(requestId, onProgress);
    const cancelSub = token.onCancellationRequested(() => {
      void vscode.commands.executeCommand(localBridgeCancelCommand, requestId);
    });
    try {
      const request: LocalBridgeRunRequest = { requestId, prompt, model };
      const result = await vscode.commands.executeCommand<LocalBridgeRunResult>(localBridgeRunCommand, request);
      if (!result) {
        throw new Error('本机 Cursor CLI 桥接未返回结果');
      }
      if (!result.ok) {
        if (result.cancelled) {
          throw new AgentCancelledError();
        }
        throw new Error(result.error || '本机 Cursor CLI 执行失败');
      }
      return result.output;
    } finally {
      progressSub.dispose();
      cancelSub.dispose();
    }
  };
}

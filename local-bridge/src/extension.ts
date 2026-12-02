import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as vscode from 'vscode';
import {
  AgentCancelledError,
  checkAgentAuthenticated,
  listAgentModels,
  resolveAgentBinary,
  runCursorAgentPrompt,
} from '../../src/ai/CursorAgentRunner';
import {
  localBridgeCancelCommand,
  localBridgeLoginCommand,
  localBridgeModelsCommand,
  localBridgeProgressCommand,
  localBridgeRunCommand,
  localBridgeStatusCommand,
  type LocalBridgeModelsResult,
  type LocalBridgeProgressPayload,
  type LocalBridgeRunRequest,
  type LocalBridgeRunResult,
  type LocalBridgeStatus,
} from '../../src/ai/localBridgeProtocol';

export function activate(context: vscode.ExtensionContext): void {
  const activeRequests = new Map<string, vscode.CancellationTokenSource>();

  context.subscriptions.push(
    vscode.commands.registerCommand(localBridgeStatusCommand, async (): Promise<LocalBridgeStatus> => {
      const binary = await resolveAgentBinary();
      if (!binary) {
        return { installed: false, authenticated: false };
      }
      const authenticated = await checkAgentAuthenticated(binary);
      return { installed: true, authenticated, binary };
    }),
    vscode.commands.registerCommand(localBridgeModelsCommand, async (): Promise<LocalBridgeModelsResult> => {
      const binary = await resolveAgentBinary();
      if (!binary) {
        return [];
      }
      return listAgentModels(binary);
    }),
    vscode.commands.registerCommand(localBridgeLoginCommand, async (): Promise<void> => {
      const binary = await resolveAgentBinary();
      if (!binary) {
        return;
      }
      if (process.platform === 'darwin') {
        const escaped = binary.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
        execFile('osascript', [
          '-e',
          `tell application "Terminal" to do script "\\"${escaped}\\" login"`,
          '-e',
          'tell application "Terminal" to activate',
        ]);
        return;
      }
      await vscode.env.clipboard.writeText(`"${binary}" login`);
      void vscode.window.showInformationMessage('已将本机登录命令复制到剪贴板，请在本机终端执行');
    }),
    vscode.commands.registerCommand(
      localBridgeRunCommand,
      async (request: LocalBridgeRunRequest): Promise<LocalBridgeRunResult> => {
        const binary = await resolveAgentBinary();
        if (!binary) {
          return { ok: false, error: '未在本机找到 Cursor CLI (agent)' };
        }
        const cts = new vscode.CancellationTokenSource();
        activeRequests.set(request.requestId, cts);
        let tempDir: string | undefined;
        try {
          tempDir = await mkdtemp(join(tmpdir(), 'redline-ai-'));
          const output = await runCursorAgentPrompt({
            binary,
            workspacePath: tempDir,
            prompt: request.prompt,
            model: request.model,
            token: cts.token,
            onProgress: (update) => {
              const payload: LocalBridgeProgressPayload = {
                requestId: request.requestId,
                ...update,
              };
              void vscode.commands.executeCommand(localBridgeProgressCommand, payload).then(
                undefined,
                () => undefined,
              );
            },
          });
          return { ok: true, output };
        } catch (error) {
          if (error instanceof AgentCancelledError) {
            return { ok: false, cancelled: true };
          }
          return {
            ok: false,
            error: error instanceof Error ? error.message : '本机 Cursor CLI 调用失败',
          };
        } finally {
          activeRequests.delete(request.requestId);
          cts.dispose();
          if (tempDir) {
            await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
          }
        }
      },
    ),
    vscode.commands.registerCommand(localBridgeCancelCommand, (requestId: string): void => {
      const cts = activeRequests.get(requestId);
      if (cts) {
        cts.cancel();
      }
    }),
    {
      dispose: () => {
        for (const cts of activeRequests.values()) {
          cts.cancel();
          cts.dispose();
        }
        activeRequests.clear();
      },
    },
  );
}

export function deactivate(): void {}

import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import type * as vscode from 'vscode';
import {
  extractThinkingHeadline,
  parseAgentAuthStatus,
  parseAgentCliEnvelope,
  parseAgentModelsOutput,
  parseAgentStreamLine,
  type AgentModelOption,
} from './aiReviewCore';

export interface AgentProgressUpdate {
  statusText?: string;
  logLine?: string;
}

export class AgentCancelledError extends Error {
  constructor() {
    super('已取消 AI 预审');
    this.name = 'AgentCancelledError';
  }
}

const inactivityTimeoutMs = 120_000;

function enhancedEnv(): NodeJS.ProcessEnv {
  const extra = [join(homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'];
  const current = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  const merged = [...new Set([...extra, ...current])].join(delimiter);
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: merged };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

export async function resolveAgentBinary(): Promise<string | undefined> {
  const candidates = [
    process.env.CURSOR_AGENT_PATH?.trim(),
    join(homedir(), '.local', 'bin', 'agent'),
    '/opt/homebrew/bin/agent',
    '/usr/local/bin/agent',
    'agent',
  ].filter((item): item is string => Boolean(item));

  for (const candidate of candidates) {
    if (await canRunVersion(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function canRunVersion(binary: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(binary, ['--version'], { timeout: 5000, env: enhancedEnv() }, (error) => {
      resolve(!error);
    });
  });
}

export function checkAgentAuthenticated(binary: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(
      binary,
      ['status', '--format', 'json'],
      { timeout: 15_000, env: enhancedEnv(), encoding: 'utf8' },
      (error, stdout) => {
        if (error && !stdout) {
          resolve(false);
          return;
        }
        resolve(parseAgentAuthStatus(stdout ?? ''));
      },
    );
  });
}

export function listAgentModels(binary: string): Promise<AgentModelOption[]> {
  return new Promise((resolve) => {
    execFile(
      binary,
      ['models'],
      { timeout: 15_000, env: enhancedEnv(), encoding: 'utf8' },
      (error, stdout) => {
        if (error && !stdout) {
          resolve([]);
          return;
        }
        resolve(parseAgentModelsOutput(stdout ?? ''));
      },
    );
  });
}

function killAgentTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid && process.platform !== 'win32') {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // 进程组不存在时回退单进程 kill。
    }
  }
  try {
    child.kill(signal);
  } catch {
    // 忽略已退出进程。
  }
}

export function runCursorAgentPrompt(options: {
  binary: string;
  workspacePath: string;
  prompt: string;
  model?: string;
  token?: vscode.CancellationToken;
  onProgress?: (update: AgentProgressUpdate) => void;
}): Promise<string> {
  return new Promise((resolve, reject) => {
    if (options.token?.isCancellationRequested) {
      reject(new AgentCancelledError());
      return;
    }

    const selectedModel = options.model?.trim();
    const args = ['-p', '--mode', 'ask', '--trust', '--disable-auto-update'];
    if (selectedModel && selectedModel !== 'auto') {
      args.push('--model', selectedModel);
    }
    args.push('--workspace', options.workspacePath, '--output-format', 'stream-json', '--stream-partial-output');

    options.onProgress?.({
      statusText: `正在启动 Cursor Agent（${selectedModel || 'auto'}）…`,
      logLine: `启动 Cursor CLI: ${options.binary} (模型: ${selectedModel || 'auto'}，工作目录: ${options.workspacePath}，提示词 ${(options.prompt.length / 1024).toFixed(1)} KB)`,
    });

    const child = spawn(options.binary, args, {
      cwd: options.workspacePath,
      env: enhancedEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });

    let settled = false;
    let cancelled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let watchdogTimer: ReturnType<typeof setTimeout> | undefined;
    let lineBuffer = '';
    let thinkingBuffer = '';
    let lastHeadline = '';
    let assistantChars = 0;
    let lastAssistantReportChars = 0;
    let latestAssistantText = '';
    const allStdoutLines: string[] = [];
    const stderrChunks: Buffer[] = [];

    const terminateBackgroundTree = () => {
      killAgentTree(child, 'SIGTERM');
      killTimer = setTimeout(() => {
        killAgentTree(child, 'SIGKILL');
      }, 1200);
      killTimer.unref?.();
    };

    const cleanup = () => {
      cancelSub?.dispose();
      if (killTimer) {
        clearTimeout(killTimer);
      }
      if (watchdogTimer) {
        clearTimeout(watchdogTimer);
      }
    };

    const finishResolve = (value: string) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      terminateBackgroundTree();
      resolve(value);
    };

    const finishReject = (error: unknown) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      terminateBackgroundTree();
      reject(error instanceof Error ? error : new Error(String(error)));
    };

    const resetWatchdog = () => {
      if (watchdogTimer) {
        clearTimeout(watchdogTimer);
      }
      watchdogTimer = setTimeout(() => {
        options.onProgress?.({
          logLine: `超过 ${Math.round(inactivityTimeoutMs / 1000)} 秒未收到任何流式输出，自动中止进程`,
        });
        finishReject(new Error('Cursor Agent 长时间无响应（超过 120 秒未返回数据），请点击「查看日志」检查网络或登录状态'));
      }, inactivityTimeoutMs);
    };

    resetWatchdog();

    const cancelSub = options.token?.onCancellationRequested(() => {
      cancelled = true;
      options.onProgress?.({ logLine: '用户取消了本次 AI 预审，正在终止 Cursor Agent 进程…' });
      finishReject(new AgentCancelledError());
    });

    const handleStreamLine = (rawLine: string) => {
      const trimmed = rawLine.trim();
      if (!trimmed) {
        return;
      }
      allStdoutLines.push(trimmed);
      const event = parseAgentStreamLine(trimmed);
      if (!event) {
        options.onProgress?.({ logLine: `[stdout] ${trimmed.slice(0, 300)}` });
        return;
      }

      switch (event.kind) {
        case 'init':
          options.onProgress?.({
            statusText: `模型 ${event.model} 已就绪，正在审阅代码…`,
            logLine: `会话已建立 (model=${event.model}${event.sessionId ? `, session=${event.sessionId}` : ''})`,
          });
          break;
        case 'thinking': {
          thinkingBuffer = (thinkingBuffer + event.text).slice(-600);
          const headline = extractThinkingHeadline(thinkingBuffer);
          if (headline && headline !== lastHeadline) {
            lastHeadline = headline;
            options.onProgress?.({
              statusText: `思考中：${headline}`,
              logLine: `[思考] ${headline}`,
            });
          }
          break;
        }
        case 'tool':
          options.onProgress?.({
            statusText: `正在查阅关联上下文 (${event.name})…`,
            logLine: `[工具调用] ${event.name}`,
          });
          break;
        case 'status':
          options.onProgress?.({
            statusText: event.message,
            logLine: `[连接状态] ${event.message}`,
          });
          break;
        case 'assistant': {
          assistantChars += event.text.length;
          if (event.text.length >= latestAssistantText.length || event.text.includes('"findings"')) {
            latestAssistantText = event.text;
          }
          const headline = extractThinkingHeadline(event.text);
          if (headline && headline !== lastHeadline) {
            lastHeadline = headline;
            options.onProgress?.({
              statusText: `分析中：${headline}`,
              logLine: `[分析] ${headline}`,
            });
          } else if (assistantChars - lastAssistantReportChars >= 200) {
            lastAssistantReportChars = assistantChars;
            options.onProgress?.({
              statusText: `正在生成审阅结论（已接收 ${assistantChars} 字符）…`,
              logLine: `[输出中] 已接收 ${assistantChars} 字符`,
            });
          }
          break;
        }
        case 'result': {
          const sec = event.durationMs ? `（API 耗时 ${(event.durationMs / 1000).toFixed(1)}s）` : '';
          options.onProgress?.({
            statusText: '已收到审阅结果，正在解析…',
            logLine: `收到最终审阅结果${sec}，结果长度 ${event.result.length} 字符`,
          });
          finishResolve(event.result);
          break;
        }
        case 'error':
          options.onProgress?.({ logLine: `[错误] ${event.message}` });
          finishReject(new Error(event.message));
          break;
      }
    };

    child.stdout.on('data', (chunk: Buffer) => {
      resetWatchdog();
      lineBuffer += chunk.toString('utf8');
      let newlineIndex = lineBuffer.indexOf('\n');
      while (newlineIndex >= 0) {
        const line = lineBuffer.slice(0, newlineIndex);
        lineBuffer = lineBuffer.slice(newlineIndex + 1);
        handleStreamLine(line);
        if (settled) {
          return;
        }
        newlineIndex = lineBuffer.indexOf('\n');
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      resetWatchdog();
      stderrChunks.push(chunk);
      const text = chunk.toString('utf8').trim();
      if (text) {
        options.onProgress?.({ logLine: `[stderr] ${text}` });
      }
    });

    child.stdin.on('error', () => {
      // 子进程提前退出时忽略管道关闭错误。
    });

    child.on('error', (error) => {
      options.onProgress?.({ logLine: `[进程错误] ${error.message}` });
      finishReject(error);
    });

    child.on('close', (code) => {
      if (settled) {
        return;
      }
      if (lineBuffer.trim()) {
        handleStreamLine(lineBuffer);
        lineBuffer = '';
        if (settled) {
          return;
        }
      }
      if (cancelled) {
        finishReject(new AgentCancelledError());
        return;
      }
      const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
      try {
        const joined = allStdoutLines.join('\n');
        const result = joined ? parseAgentCliEnvelope(joined) : latestAssistantText;
        if (code !== 0 && !result) {
          finishReject(new Error(stderr || `Cursor Agent 异常退出（退出码 ${code ?? -1}）`));
          return;
        }
        finishResolve(result || latestAssistantText);
      } catch (error) {
        finishReject(error);
      }
    });

    child.stdin.write(options.prompt, 'utf8');
    child.stdin.end();
  });
}

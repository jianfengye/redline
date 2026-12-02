import { relative } from 'node:path';
import * as vscode from 'vscode';
import { enclosingFunction, type SymbolSpan } from '../impact/enclosingFunction';
import type { ImpactStore } from '../impact/ImpactStore';
import { queryImpact } from '../impact/queryImpact';
import type { ImpactSummary } from '../impact/walkImpact';
import {
  detectSymbolChangeKind,
  extractChangedCompareLines,
  type LspCallStep,
  type LspChangedFunctionFact,
  type LspChangedSymbolFact,
  type LspFileGuideFacts,
  type LspRepoFileFacts,
  type LspRepoGuideFacts,
} from './aiGuideCore';

const maxFunctionsPerFile = 16;
const maxRepoFilesToTrace = 25;
const symbolConcurrency = 6;
const impactConcurrency = 3;
const lspSymbolTimeoutMs = 8000;
const lspColdWarmupTimeoutMs = 25_000;
const lspImpactTimeoutMs = 15_000;
const repoTotalTimeoutMs = 60_000;

interface PendingFunctionQuery {
  filePath: string;
  fileStatus: string;
  patch: string;
  fileUri: vscode.Uri;
  changedLines: number[];
  fn: SymbolSpan;
  bodyText: string;
}

export async function collectRepoGuideImpact(options: {
  repoUri: vscode.Uri;
  files: readonly { path: string; status: string; patch: string }[];
  impactStore?: ImpactStore;
  onLog?: (line: string) => void;
}): Promise<LspRepoGuideFacts | undefined> {
  const candidates = options.files.slice(0, maxRepoFilesToTrace);
  if (candidates.length === 0) {
    return undefined;
  }

  const repoRoot = options.repoUri.fsPath;
  const perFileSymbols = new Map<string, { status: string; otherSymbols: LspChangedSymbolFact[]; fns: LspChangedFunctionFact[] }>();
  const pendingQueries: PendingFunctionQuery[] = [];

  let symCursor = 0;
  const symWorkers = Array.from({ length: Math.min(symbolConcurrency, candidates.length) }, async () => {
    while (symCursor < candidates.length) {
      const item = candidates[symCursor++];
      if (!item) {
        break;
      }
      const parsed = await collectDocumentSymbolsForFile({
        repoUri: options.repoUri,
        filePath: item.path,
        fileStatus: item.status,
        patch: item.patch,
      });
      if (!parsed) {
        continue;
      }
      perFileSymbols.set(item.path, {
        status: item.status,
        otherSymbols: parsed.otherSymbols,
        fns: [],
      });
      for (const entry of parsed.functions) {
        pendingQueries.push({
          filePath: item.path,
          fileStatus: item.status,
          patch: item.patch,
          fileUri: parsed.fileUri,
          changedLines: parsed.changedLines,
          fn: entry.span,
          bodyText: entry.bodyText,
        });
      }
    }
  });
  await Promise.all(symWorkers);

  if (perFileSymbols.size === 0) {
    return undefined;
  }

  const deadline = Date.now() + repoTotalTimeoutMs;

  const runSingleQuery = async (task: PendingFunctionQuery, timeoutMs: number): Promise<void> => {
    const uriStr = task.fileUri.toString();
    const remaining = Math.max(1500, Math.min(timeoutMs, deadline - Date.now()));
    const summary = await withTimeout(queryImpact(task.fileUri, task.fn.selectionLine), remaining);
    if (summary && options.impactStore) {
      options.impactStore.remember(uriStr, task.changedLines, summary);
    }

    const bucket = perFileSymbols.get(task.filePath);
    if (!bucket) {
      return;
    }
    const fact = toChangedFunctionFact({
      fn: task.fn,
      summary,
      repoRoot,
      filePath: task.filePath,
      fileStatus: task.fileStatus,
      patch: task.patch,
      fileUri: task.fileUri,
      bodyText: task.bodyText,
    });
    bucket.fns.push(fact);
    options.onLog?.(
      summary
        ? `  [LSP] ${task.filePath}:${task.fn.startLine} ${fact.name} → ${fact.callChains.length > 0 ? `${fact.callChains.length} 条上游链路` : '顶层入口'}`
        : `  [LSP] ${task.filePath}:${task.fn.startLine} ${fact.name} → 未获取到上游调用（将走跨函数体兜底拼接）`,
    );
  };

  // 第一个函数单独预热语言服务，避免并发冷启动导致成批超时
  if (pendingQueries.length > 0) {
    await runSingleQuery(pendingQueries[0]!, lspColdWarmupTimeoutMs);
  }

  let qCursor = 1;
  const impactWorkers = Array.from(
    { length: Math.min(impactConcurrency, Math.max(0, pendingQueries.length - 1)) },
    async () => {
      while (qCursor < pendingQueries.length && Date.now() < deadline) {
        const task = pendingQueries[qCursor++];
        if (!task) {
          break;
        }
        await runSingleQuery(task, lspImpactTimeoutMs);
      }
    },
  );
  await Promise.all(impactWorkers);

  // 若极端情况下超出总预算，未跑完的函数仍保留基础符号与 bodyText 供静态拼接
  while (qCursor < pendingQueries.length) {
    const task = pendingQueries[qCursor++]!;
    const bucket = perFileSymbols.get(task.filePath);
    if (bucket) {
      bucket.fns.push(
        toChangedFunctionFact({
          fn: task.fn,
          summary: undefined,
          repoRoot,
          filePath: task.filePath,
          fileStatus: task.fileStatus,
          patch: task.patch,
          fileUri: task.fileUri,
          bodyText: task.bodyText,
        }),
      );
    }
  }

  const files: LspRepoFileFacts[] = [];
  for (const candidate of candidates) {
    const bucket = perFileSymbols.get(candidate.path);
    if (!bucket || (bucket.fns.length === 0 && bucket.otherSymbols.length === 0)) {
      continue;
    }
    bucket.fns.sort((a, b) => a.startLine - b.startLine);
    files.push({
      path: candidate.path,
      status: bucket.status,
      facts: {
        functions: bucket.fns,
        otherSymbols: bucket.otherSymbols,
      },
    });
  }

  return files.length > 0 ? { files } : undefined;
}

export async function collectFileGuideImpact(options: {
  repoUri: vscode.Uri;
  filePath: string;
  fileStatus?: string;
  patch: string;
  impactStore?: ImpactStore;
  onLog?: (line: string) => void;
}): Promise<LspFileGuideFacts | undefined> {
  const fileStatus = options.fileStatus ?? 'M';
  const repoResult = await collectRepoGuideImpact({
    repoUri: options.repoUri,
    files: [{ path: options.filePath, status: fileStatus, patch: options.patch }],
    impactStore: options.impactStore,
    onLog: options.onLog,
  });
  return repoResult?.files[0]?.facts;
}

async function collectDocumentSymbolsForFile(options: {
  repoUri: vscode.Uri;
  filePath: string;
  fileStatus: string;
  patch: string;
}): Promise<
  | {
      fileUri: vscode.Uri;
      changedLines: number[];
      functions: { span: SymbolSpan; bodyText: string }[];
      otherSymbols: LspChangedSymbolFact[];
    }
  | undefined
> {
  const changedLines = extractChangedCompareLines(options.patch);
  if (changedLines.length === 0) {
    return undefined;
  }

  const fileUri = vscode.Uri.joinPath(options.repoUri, options.filePath);
  let doc: vscode.TextDocument | undefined;
  try {
    await vscode.workspace.fs.stat(fileUri);
    doc = await vscode.workspace.openTextDocument(fileUri);
  } catch {
    return undefined;
  }

  const rawSymbols = await withTimeout(
    vscode.commands.executeCommand<vscode.DocumentSymbol[]>('vscode.executeDocumentSymbolProvider', fileUri),
    lspSymbolTimeoutMs,
  );
  if (!rawSymbols || rawSymbols.length === 0) {
    return undefined;
  }

  const spans = rawSymbols.map(toSymbolSpan);
  const fnMap = new Map<string, SymbolSpan>();
  const otherMap = new Map<string, LspChangedSymbolFact>();

  for (const line of changedLines) {
    const fn = enclosingFunction(spans, line);
    if (fn) {
      fnMap.set(`${fn.name}:${fn.startLine}`, fn);
      continue;
    }
    const topOther = findTopLevelSymbol(rawSymbols, line, options.filePath, options.fileStatus, options.patch);
    if (topOther) {
      otherMap.set(`${topOther.name}:${topOther.line}`, topOther);
    }
  }

  const uniqueFns = [...fnMap.values()]
    .sort((a, b) => a.startLine - b.startLine)
    .slice(0, maxFunctionsPerFile)
    .map((span) => ({
      span,
      bodyText: sliceDocumentLines(doc, span.startLine, span.endLine),
    }));

  return {
    fileUri,
    changedLines,
    functions: uniqueFns,
    otherSymbols: [...otherMap.values()].sort((a, b) => a.line - b.line),
  };
}

function toChangedFunctionFact(input: {
  fn: SymbolSpan;
  summary: ImpactSummary | undefined;
  repoRoot: string;
  filePath: string;
  fileStatus: string;
  patch: string;
  fileUri: vscode.Uri;
  bodyText: string;
}): LspChangedFunctionFact {
  const changeKind = detectSymbolChangeKind(input.fileStatus, input.patch, input.fn.startLine, input.fn.endLine);
  if (!input.summary) {
    return {
      name: input.fn.name,
      relPath: input.filePath,
      uri: input.fileUri.toString(),
      startLine: input.fn.startLine,
      endLine: input.fn.endLine,
      changeKind,
      lspResolved: false,
      isTopLevelEntry: false,
      bodyText: input.bodyText,
      callChains: [],
    };
  }

  const rawChains = extractCallChains(input.summary, input.repoRoot, input.filePath);
  // 若函数自己就是唯一节点（entries === 1 且无上游调用者），它的上游调用链为空，标记 isTopLevelEntry = true
  const nonSelfChains = rawChains.filter(
    (chain) =>
      chain.length > 1 ||
      (chain.length === 1 &&
        (chain[0]!.relPath !== input.filePath ||
          Math.abs(chain[0]!.line - input.fn.startLine) > Math.max(2, input.fn.endLine - input.fn.startLine))),
  );
  const isTopLevelEntry = nonSelfChains.length === 0;

  return {
    name: input.summary.functionName || input.fn.name,
    relPath: input.filePath,
    uri: input.fileUri.toString(),
    startLine: input.fn.startLine,
    endLine: input.fn.endLine,
    changeKind,
    lspResolved: true,
    isTopLevelEntry,
    bodyText: input.bodyText,
    callChains: nonSelfChains,
  };
}

function sliceDocumentLines(doc: vscode.TextDocument | undefined, startLine: number, endLine: number): string {
  if (!doc || doc.lineCount === 0) {
    return '';
  }
  const from = Math.max(0, startLine - 1);
  const to = Math.min(doc.lineCount - 1, Math.max(from, endLine - 1));
  // 限制单函数体最多读取 800 行，足够扫描所有调用点
  const cappedTo = Math.min(to, from + 800);
  return doc.getText(new vscode.Range(from, 0, cappedTo, doc.lineAt(cappedTo).text.length));
}

function extractCallChains(summary: ImpactSummary, repoRoot: string, fallbackPath: string): LspCallStep[][] {
  const chains: LspCallStep[][] = [];
  for (const impactPath of summary.paths) {
    if (impactPath.chain.length === 0) {
      continue;
    }
    chains.push(
      impactPath.chain.map((node) => {
        let relPath = fallbackPath;
        if (node.path) {
          const computed = relative(repoRoot, node.path).replace(/\\/g, '/');
          relPath = computed && !computed.startsWith('..') ? computed : node.path;
        }
        return {
          key: node.key,
          name: node.name,
          relPath,
          uri: node.uri,
          line: node.line,
        };
      }),
    );
  }
  return chains;
}

function toSymbolSpan(symbol: vscode.DocumentSymbol): SymbolSpan {
  const kind =
    symbol.kind === vscode.SymbolKind.Function
      ? 'function'
      : symbol.kind === vscode.SymbolKind.Method
        ? 'method'
        : symbol.kind === vscode.SymbolKind.Constructor
          ? 'constructor'
          : 'other';
  return {
    name: symbol.name,
    kind,
    startLine: symbol.range.start.line + 1,
    endLine: Math.max(symbol.range.start.line + 1, symbol.range.end.line + (symbol.range.end.character === 0 ? 0 : 1)),
    selectionLine: symbol.selectionRange.start.line + 1,
    selectionCharacter: symbol.selectionRange.start.character,
    children: symbol.children?.map(toSymbolSpan),
  };
}

function findTopLevelSymbol(
  symbols: readonly vscode.DocumentSymbol[],
  line: number,
  relPath: string,
  fileStatus: string,
  patch: string,
): LspChangedSymbolFact | undefined {
  for (const sym of symbols) {
    const start = sym.range.start.line + 1;
    const end = Math.max(start, sym.range.end.line + 1);
    if (line >= start && line <= end) {
      const kindMap: Partial<Record<vscode.SymbolKind, string>> = {
        [vscode.SymbolKind.Struct]: 'struct',
        [vscode.SymbolKind.Class]: 'class',
        [vscode.SymbolKind.Interface]: 'interface',
        [vscode.SymbolKind.Enum]: 'enum',
        [vscode.SymbolKind.Variable]: 'var',
        [vscode.SymbolKind.Constant]: 'const',
      };
      const kind = kindMap[sym.kind];
      if (kind) {
        return {
          name: sym.name,
          kind,
          relPath,
          line: sym.selectionRange.start.line + 1,
          changeKind: detectSymbolChangeKind(fileStatus, patch, start, end),
        };
      }
    }
  }
  return undefined;
}

async function withTimeout<T>(promise: Thenable<T>, ms: number): Promise<T | undefined> {
  return new Promise<T | undefined>((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        resolve(undefined);
      }
    }, ms);
    Promise.resolve(promise).then(
      (value) => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          resolve(value);
        }
      },
      () => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          resolve(undefined);
        }
      },
    );
  });
}

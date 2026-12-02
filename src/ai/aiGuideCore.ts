import { dirname } from 'node:path';
import { parseUnifiedDiff } from '../shared/diff';
import {
  annotatePatchWithLineNumbers,
  extractBalancedJsonSlices,
  type AiSeverity,
} from './aiReviewCore';

export type NodeChangeKind = 'added' | 'modified' | 'unchanged';

export interface LspCallStep {
  key: string;
  name: string;
  relPath: string;
  uri: string;
  line: number;
}

export interface LspChangedFunctionFact {
  name: string;
  relPath: string;
  uri?: string;
  startLine: number;
  endLine: number;
  changeKind: 'added' | 'modified';
  lspResolved?: boolean;
  isTopLevelEntry: boolean;
  bodyText?: string;
  callChains: LspCallStep[][];
}

export interface LspChangedSymbolFact {
  name: string;
  kind: string;
  relPath: string;
  line: number;
  changeKind: 'added' | 'modified';
}

export interface LspFileGuideFacts {
  functions: LspChangedFunctionFact[];
  otherSymbols: LspChangedSymbolFact[];
}

export interface LspRepoFileFacts {
  path: string;
  status: string;
  facts: LspFileGuideFacts;
}

export interface LspRepoGuideFacts {
  files: LspRepoFileFacts[];
}

export interface CallerTreeNode {
  id: string;
  name: string;
  relPath: string;
  uri?: string;
  line: number;
  changeKind: NodeChangeKind;
  isEntrypoint: boolean;
  entryCount: number;
  children: CallerTreeNode[];
}

export interface ChangedFunctionGuide {
  id: string;
  name: string;
  relPath: string;
  uri?: string;
  line: number;
  endLine?: number;
  changeKind: 'added' | 'modified';
  isSelfEntrypoint: boolean;
  entryCount: number;
  note?: string;
  callers: CallerTreeNode[];
}

export interface GuideOtherChange {
  path: string;
  line?: number;
  changeKind: 'added' | 'modified';
  symbols: string[];
  note: string;
}

export interface GuideFocusPoint {
  id: string;
  severity: AiSeverity;
  line: number;
  endLine?: number;
  functionName?: string;
  title: string;
  advice: string;
  question?: string;
}

export interface AiFileGuide {
  kind: 'file';
  repoId: string;
  repoName: string;
  path: string;
  modeLabel: string;
  model: string;
  overview: string;
  changedFunctions: ChangedFunctionGuide[];
  otherChanges: GuideOtherChange[];
  focusPoints: GuideFocusPoint[];
}

export interface AiRepoGuide {
  kind: 'repo';
  repoId: string;
  repoName: string;
  modeLabel: string;
  model: string;
  fileCount: number;
  overview: string;
  changedFunctions: ChangedFunctionGuide[];
  otherChanges: GuideOtherChange[];
}

export type AnyAiGuide = AiFileGuide | AiRepoGuide;

export function extractChangedCompareLines(patch: string): number[] {
  const parsed = parseUnifiedDiff(patch);
  const lines = new Set<number>();
  for (const hunk of parsed.hunks) {
    let addedInHunk = false;
    let fallbackLine: number | undefined;
    for (const line of hunk.lines) {
      if (line.type === 'add' && line.newLineNumber !== undefined) {
        lines.add(line.newLineNumber);
        addedInHunk = true;
      } else if (line.type === 'context' && line.newLineNumber !== undefined && fallbackLine === undefined) {
        fallbackLine = line.newLineNumber;
      }
    }
    if (!addedInHunk && fallbackLine !== undefined) {
      lines.add(fallbackLine);
    }
  }
  return [...lines].sort((a, b) => a - b);
}

export function detectSymbolChangeKind(
  fileStatus: string,
  patch: string,
  startLine: number,
  endLine: number,
): 'added' | 'modified' {
  if (fileStatus === 'A') {
    return 'added';
  }
  const parsed = parseUnifiedDiff(patch);
  const addedLines = new Set<number>();
  for (const hunk of parsed.hunks) {
    for (const line of hunk.lines) {
      if (line.type === 'add' && line.newLineNumber !== undefined) {
        addedLines.add(line.newLineNumber);
      }
    }
  }
  if (!addedLines.has(startLine)) {
    return 'modified';
  }
  const safeEnd = Math.max(startLine, endLine);
  const totalLines = safeEnd - startLine + 1;
  let addedInSpan = 0;
  for (let ln = startLine; ln <= safeEnd; ln += 1) {
    if (addedLines.has(ln)) {
      addedInSpan += 1;
    }
  }
  return addedInSpan / totalLines >= 0.7 ? 'added' : 'modified';
}

export function stitchCallChainsAmongFunctions(
  functions: readonly LspChangedFunctionFact[],
): LspChangedFunctionFact[] {
  if (functions.length <= 1) {
    return [...functions];
  }

  const fnKey = (fn: LspChangedFunctionFact) => `${fn.relPath}::${fn.name}@${fn.startLine}`;
  const byKey = new Map<string, LspChangedFunctionFact>();
  const shortCount = new Map<string, number>();

  for (const fn of functions) {
    byKey.set(fnKey(fn), fn);
    const short = shortSymbolName(fn.name);
    shortCount.set(short, (shortCount.get(short) ?? 0) + 1);
  }

  const directCallers = new Map<string, Set<string>>();
  for (const caller of functions) {
    if (!caller.bodyText) {
      continue;
    }
    const strippedBody = stripHeaderAndLineComments(caller.bodyText);
    if (!strippedBody) {
      continue;
    }
    const callerKey = fnKey(caller);
    const callerDir = dirname(caller.relPath);

    for (const callee of functions) {
      const calleeKey = fnKey(callee);
      if (calleeKey === callerKey) {
        continue;
      }
      const short = shortSymbolName(callee.name);
      if (short.length < 3) {
        continue;
      }
      if ((shortCount.get(short) ?? 0) > 1 && dirname(callee.relPath) !== callerDir) {
        const pkgName = dirname(callee.relPath).split('/').pop() ?? '';
        if (!pkgName || !new RegExp(`\\b${escapeRegExp(pkgName)}\\s*\\.\\s*${escapeRegExp(short)}\\s*\\(`).test(strippedBody)) {
          continue;
        }
      } else if (!new RegExp(`\\b${escapeRegExp(short)}\\s*\\(`).test(strippedBody)) {
        continue;
      }

      let set = directCallers.get(calleeKey);
      if (!set) {
        set = new Set();
        directCallers.set(calleeKey, set);
      }
      set.add(callerKey);
    }
  }

  const toStep = (fn: LspChangedFunctionFact): LspCallStep => ({
    key: fnKey(fn),
    name: fn.name,
    relPath: fn.relPath,
    uri: fn.uri ?? '',
    line: fn.startLine,
  });

  const matchFnByStep = (step: LspCallStep): LspChangedFunctionFact | undefined => {
    const stepShort = shortSymbolName(step.name);
    return functions.find(
      (fn) =>
        fn.relPath === step.relPath &&
        (fn.name === step.name ||
          shortSymbolName(fn.name) === stepShort ||
          (step.line >= fn.startLine && step.line <= Math.max(fn.startLine, fn.endLine))),
    );
  };

  const buildUpwardPathsFromIntraGraph = (startKey: string): LspChangedFunctionFact[][] => {
    const results: LspChangedFunctionFact[][] = [];
    const dfs = (currentKey: string, visited: Set<string>, acc: LspChangedFunctionFact[]) => {
      const callers = directCallers.get(currentKey);
      const validCallers = callers ? [...callers].filter((c) => !visited.has(c) && byKey.has(c)) : [];
      if (validCallers.length === 0 || visited.size >= 10) {
        if (acc.length > 1) {
          results.push([...acc].reverse());
        }
        return;
      }
      for (const ck of validCallers) {
        const callerFn = byKey.get(ck)!;
        const nextVisited = new Set(visited);
        nextVisited.add(ck);
        dfs(ck, nextVisited, [...acc, callerFn]);
      }
    };
    const startFn = byKey.get(startKey);
    if (startFn) {
      dfs(startKey, new Set([startKey]), [startFn]);
    }
    return results;
  };

  const preliminaryChains = new Map<string, LspCallStep[][]>();
  for (const fn of functions) {
    const key = fnKey(fn);
    const merged: LspCallStep[][] = [...fn.callChains];
    const intraPaths = buildUpwardPathsFromIntraGraph(key);
    for (const pathFns of intraPaths) {
      merged.push(pathFns.map(toStep));
    }
    preliminaryChains.set(key, dedupeCallChains(merged));
  }

  const expandChainHead = (chain: LspCallStep[], depth = 0): LspCallStep[][] => {
    if (chain.length === 0 || depth >= 6) {
      return [chain];
    }
    const head = chain[0]!;
    const headFn = matchFnByStep(head);
    if (!headFn) {
      return [chain];
    }
    const headKey = fnKey(headFn);
    const headUpward = preliminaryChains.get(headKey) ?? [];
    if (headUpward.length === 0) {
      return [chain];
    }
    const expanded: LspCallStep[][] = [];
    for (const prefix of headUpward) {
      if (prefix.length === 0) {
        continue;
      }
      const tailIds = new Set(chain.slice(1).map((s) => `${s.relPath}:${shortSymbolName(s.name)}`));
      if (prefix.some((s) => tailIds.has(`${s.relPath}:${shortSymbolName(s.name)}`))) {
        expanded.push(chain);
        continue;
      }
      const joined = [...prefix.slice(0, -1), ...chain];
      for (const further of expandChainHead(joined, depth + 1)) {
        expanded.push(further);
      }
    }
    return expanded.length > 0 ? expanded : [chain];
  };

  return functions.map((fn) => {
    const key = fnKey(fn);
    const raw = preliminaryChains.get(key) ?? [];
    const spliced = dedupeCallChains(raw.flatMap((c) => expandChainHead(c)));
    return {
      ...fn,
      isTopLevelEntry: spliced.length === 0 ? fn.isTopLevelEntry : false,
      callChains: spliced,
    };
  });
}

function dedupeCallChains(chains: readonly LspCallStep[][]): LspCallStep[][] {
  const bySignature = new Map<string, LspCallStep[]>();
  for (const chain of chains) {
    if (chain.length < 2) {
      continue;
    }
    const sig = chain.map((s) => `${s.relPath}::${shortSymbolName(s.name)}`).join('->');
    if (!bySignature.has(sig)) {
      bySignature.set(sig, chain);
    }
  }
  const all = [...bySignature.entries()];
  return all
    .filter(([sig]) => !all.some(([otherSig]) => otherSig !== sig && otherSig.endsWith(`->${sig}`)))
    .map(([, chain]) => chain);
}

function stripHeaderAndLineComments(bodyText: string): string {
  const braceIdx = bodyText.indexOf('{');
  const content = braceIdx >= 0 ? bodyText.slice(braceIdx + 1) : bodyText;
  return content
    .split('\n')
    .map((line) => {
      const commentIdx = line.indexOf('//');
      return commentIdx >= 0 ? line.slice(0, commentIdx) : line;
    })
    .join('\n');
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

interface MutableCallerNode {
  id: string;
  name: string;
  relPath: string;
  uri?: string;
  line: number;
  changeKind: NodeChangeKind;
  children: Map<string, MutableCallerNode>;
}

export function buildChangedFunctionGuidesFromLsp(
  rawFunctions: readonly LspChangedFunctionFact[],
): ChangedFunctionGuide[] {
  if (rawFunctions.length === 0) {
    return [];
  }

  const functions = stitchCallChainsAmongFunctions(rawFunctions);
  const changedByExact = new Map<string, LspChangedFunctionFact>();
  const changedByShort = new Map<string, LspChangedFunctionFact>();

  for (const fn of functions) {
    changedByExact.set(`${fn.relPath}::${fn.name}`, fn);
    changedByShort.set(`${fn.relPath}::${shortSymbolName(fn.name)}`, fn);
  }

  const matchChangedFn = (relPath: string, name: string, line: number): LspChangedFunctionFact | undefined => {
    const exact = changedByExact.get(`${relPath}::${name}`) ?? changedByShort.get(`${relPath}::${shortSymbolName(name)}`);
    if (exact) {
      return exact;
    }
    return functions.find(
      (fn) => fn.relPath === relPath && line >= fn.startLine && line <= Math.max(fn.startLine, fn.endLine),
    );
  };

  return functions.map((fn) => {
    const fnId = `${fn.relPath}::${fn.name}@${fn.startLine}`;
    const rootCallers = new Map<string, MutableCallerNode>();

    for (const chain of fn.callChains) {
      if (chain.length < 2) {
        continue;
      }
      // chain 顺序是 [顶层入口, ..., 直接调用方, fn]，反转为向上追溯：[直接调用方, ..., 顶层入口]
      const upwardSteps = [...chain.slice(0, -1)].reverse();
      const firstStep = upwardSteps[0];
      if (!firstStep) {
        continue;
      }

      const toCallerKey = (step: LspCallStep): string => {
        const matched = matchChangedFn(step.relPath, step.name, step.line);
        return matched
          ? `${matched.relPath}::${matched.name}@${matched.startLine}`
          : `${step.relPath}::${step.name}@${step.line}`;
      };

      const makeMutableCaller = (step: LspCallStep): MutableCallerNode => {
        const matched = matchChangedFn(step.relPath, step.name, step.line);
        const line = matched ? matched.startLine : step.line;
        const name = matched ? matched.name : step.name;
        return {
          id: toCallerKey(step),
          name,
          relPath: step.relPath,
          ...(step.uri ?? matched?.uri ? { uri: step.uri ?? matched?.uri } : {}),
          line,
          changeKind: matched ? matched.changeKind : 'unchanged',
          children: new Map(),
        };
      };

      const firstKey = toCallerKey(firstStep);
      if (firstKey === fnId) {
        continue;
      }
      let current = rootCallers.get(firstKey);
      if (!current) {
        current = makeMutableCaller(firstStep);
        rootCallers.set(firstKey, current);
      }

      for (const step of upwardSteps.slice(1)) {
        const key = toCallerKey(step);
        if (key === current.id) {
          continue;
        }
        let next = current.children.get(key);
        if (!next) {
          next = makeMutableCaller(step);
          current.children.set(key, next);
        }
        current = next;
      }
    }

    const callers = [...rootCallers.values()].map((node) => freezeCallerNode(node));
    const uniqueEntryIds = new Set<string>();
    for (const c of callers) {
      collectLeafEntryIds(c, uniqueEntryIds);
    }

    const isSelfEntrypoint =
      callers.length === 0 &&
      fn.lspResolved !== false &&
      !looksLikePrivateStandaloneHelper(fn.name, fn.relPath);

    return {
      id: fnId,
      name: fn.name,
      relPath: fn.relPath,
      ...(fn.uri ? { uri: fn.uri } : {}),
      line: fn.startLine,
      ...(fn.endLine > fn.startLine ? { endLine: fn.endLine } : {}),
      changeKind: fn.changeKind,
      isSelfEntrypoint,
      entryCount: uniqueEntryIds.size,
      callers,
    };
  });
}

function freezeCallerNode(node: MutableCallerNode): CallerTreeNode {
  const children = [...node.children.values()].map(freezeCallerNode);
  const isEntrypoint = children.length === 0 && !looksLikePrivateStandaloneHelper(node.name, node.relPath);
  const leafSet = new Set<string>();
  const frozen: CallerTreeNode = {
    id: node.id,
    name: node.name,
    relPath: node.relPath,
    ...(node.uri ? { uri: node.uri } : {}),
    line: node.line,
    changeKind: node.changeKind,
    isEntrypoint,
    entryCount: 0,
    children,
  };
  collectLeafEntryIds(frozen, leafSet);
  frozen.entryCount = leafSet.size;
  return frozen;
}

function collectLeafEntryIds(node: CallerTreeNode, out: Set<string>): void {
  if (node.children.length === 0) {
    if (node.isEntrypoint) {
      out.add(node.id);
    }
    return;
  }
  for (const child of node.children) {
    collectLeafEntryIds(child, out);
  }
}

function looksLikePrivateStandaloneHelper(name: string, relPath: string): boolean {
  const short = shortSymbolName(name);
  if (relPath.endsWith('.go')) {
    if (short === 'main' || short === 'init') {
      return false;
    }
    return /^[a-z_]/.test(short);
  }
  return /^_/.test(short);
}

export function buildAiRepoGuidePrompt(input: {
  repoName: string;
  modeLabel: string;
  files: { path: string; status: string; patch: string }[];
  repoFacts?: LspRepoGuideFacts;
  workspaceReadable?: boolean;
  maxDiffChars?: number;
}): string {
  const workspaceReadable = input.workspaceReadable !== false;
  const budget = input.maxDiffChars ?? 130_000;

  const allFunctions = (input.repoFacts?.files ?? []).flatMap((f) => f.facts.functions);
  const fnGuides = buildChangedFunctionGuidesFromLsp(allFunctions);
  const nonFunctionFiles = findNonFunctionChangedFiles(input.files, input.repoFacts?.files ?? []);

  const diffSections = formatClippedDiffs(input.files, budget);
  const toolConstraint = workspaceReadable
    ? '- 保持极速：直接基于下方函数列表与补丁归纳，不要调用工具逐个遍历仓库。'
    : '- 远端桥接约束：当前目录为空，绝对不要调用任何文件读取、搜索或终端工具，直接基于下方补丁输出。';

  if (fnGuides.length > 0) {
    const fnListLines = fnGuides.map((fn) => {
      const kindLabel = fn.changeKind === 'added' ? '新增' : '变更';
      const entryLabel = fn.isSelfEntrypoint
        ? '本身即入口'
        : fn.entryCount > 0
          ? `向上影响 ${fn.entryCount} 个入口`
          : '内部函数';
      return `- [${kindLabel} · ${entryLabel}] 键名 \`${fn.relPath}::${fn.name}\` (${fn.relPath}:${fn.line})`;
    });
    const otherKeys = nonFunctionFiles.map((item) => `- \`${item.path}\` (${item.status})`);

    return [
      `你正在为仓库「${input.repoName}」（${input.modeLabel}）生成极简**变更函数导审**。`,
      '调用链与影响的入口已由语言服务自动算出并挂在每个函数下，你只需要：',
      '1. `overview`：用一句话概括整个提交的核心业务改动（<= 55 字）；',
      '2. `functionNotes`：对下方每个变更/新增函数，用一句话直白说清楚**在这个函数里具体增加了什么或修改了什么**（<= 45 字，拒绝空话套话）。',
      toolConstraint,
      '',
      '## 本次变更 / 新增函数清单（键名请原样匹配）',
      ...fnListLines,
      ...(otherKeys.length > 0 ? ['', '## 非函数变更文件（常量/结构体/配置）', ...otherKeys] : []),
      '',
      '## 输出格式（严格只输出如下 JSON，不要附带任何解释文字）',
      '```json',
      '{',
      '  "overview": "一句话概括本次提交核心业务改动（不超过 55 字）",',
      '  "functionNotes": {',
      '    "文件路径::函数名": "一句话说清在这个函数里具体增加或修改了什么"',
      '  },',
      '  "otherNotes": {',
      '    "非函数变更文件路径": "一句话说清新增或修改了什么定义/配置"',
      '  }',
      '}',
      '```',
      '',
      '## 改动补丁',
      ...diffSections,
    ].join('\n');
  }

  return [
    `你正在为仓库「${input.repoName}」（${input.modeLabel}）生成极简**变更函数导审**。`,
    '要求：列出本次**新增或变更的函数**，一句话说清在每个函数里增加或修改了什么，并在该函数下列出它向上影响的对外入口（如有）。不要输出推荐审阅顺序，不要输出评审建议。',
    toolConstraint,
    '',
    '## 输出格式（严格只输出如下 JSON）',
    '```json',
    '{',
    '  "overview": "一句话概括本次提交核心改动（不超过 55 字）",',
    '  "functions": [',
    '    {',
    '      "name": "变更或新增函数名",',
    '      "path": "logic/flow.go",',
    '      "line": 110,',
    '      "changeKind": "added | modified",',
    '      "note": "一句话说清在这个函数里增加或修改了什么",',
    '      "affectedEntries": [',
    '        { "name": "受影响的对外入口名", "path": "service/handler.go", "line": 42 }',
    '      ]',
    '    }',
    '  ],',
    '  "otherNotes": {',
    '    "非函数变更文件路径": "一句话说明新增或修改了什么常量/结构体/配置"',
    '  }',
    '}',
    '```',
    '',
    '## 改动补丁',
    ...diffSections,
  ].join('\n');
}

export function buildAiFileGuidePrompt(input: {
  repoName: string;
  modeLabel: string;
  filePath: string;
  status: string;
  patch: string;
  lspFacts?: LspFileGuideFacts;
  workspaceReadable?: boolean;
  maxDiffChars?: number;
}): string {
  const workspaceReadable = input.workspaceReadable !== false;
  const budget = input.maxDiffChars ?? 120_000;
  const annotated = input.patch ? annotatePatchWithLineNumbers(input.patch) : '（无补丁内容或新增空文件）';
  const clippedPatch =
    annotated.length > budget ? `${annotated.slice(0, budget)}\n...（补丁因长度上限已截断）` : annotated;

  const fnGuides = buildChangedFunctionGuidesFromLsp(input.lspFacts?.functions ?? []);
  const toolConstraint = workspaceReadable
    ? '- 保持极速：优先直接基于下方函数列表与补丁归纳，非必要不要调用外部工具。'
    : '- 远端桥接约束：当前目录为空，绝对不要调用任何文件读取、搜索或终端工具，直接基于下方补丁输出。';

  const fnListBlock =
    fnGuides.length > 0
      ? [
          '## 本文件变更 / 新增函数清单（调用链与影响入口已由语言服务算出，键名请原样匹配）',
          ...fnGuides.map(
            (fn) =>
              `- [${fn.changeKind === 'added' ? '新增' : '变更'}] 键名 \`${fn.relPath}::${fn.name}\` (:${fn.line})`,
          ),
          '',
        ]
      : [];

  return [
    `你正在为仓库「${input.repoName}」（${input.modeLabel}）文件 \`${input.filePath}\` 生成极简**单文件 AI 导审**。`,
    '要求：一句话说清本文件每个**新增/变更函数**具体改了什么，并给出 1~3 条最关键的重点评审建议。',
    toolConstraint,
    '',
    ...fnListBlock,
    '## 输出格式（严格只输出如下 JSON，不要附带其他解释）',
    '```json',
    '{',
    '  "overview": "一句话概括本文件改动意图（不超过 55 字）",',
    ...(fnGuides.length > 0
      ? ['  "functionNotes": { "文件路径::函数名": "一句话说清在该函数增加或修改了什么" },']
      : [
          '  "functions": [',
          '    {',
          `      "name": "函数名", "path": "${input.filePath}", "line": 42, "changeKind": "modified",`,
          '      "note": "一句话说清在该函数增加或修改了什么",',
          '      "affectedEntries": [{ "name": "影响的入口名", "path": "service/handler.go", "line": 20 }]',
          '    }',
          '  ],',
        ]),
    '  "focusPoints": [',
    '    {',
    '      "severity": "high | medium | low",',
    '      "line": 95,',
    '      "endLine": 98,',
    '      "functionName": "所属函数名",',
    '      "title": "不超过 20 字的重点核对项",',
    '      "advice": "一句话说明人工应重点确认的边界或口径",',
    '      "question": "可选：1 句发给作者确认的精简问题"',
    '    }',
    '  ]',
    '}',
    '```',
    '',
    `## 文件补丁：${input.filePath} (${input.status})`,
    '```diff',
    clippedPatch,
    '```',
  ].join('\n');
}

export function parseAiRepoGuide(
  rawText: string,
  meta: {
    repoId: string;
    repoName: string;
    modeLabel: string;
    model: string;
    changedFiles: { path: string; status: string }[];
  },
  repoFacts?: LspRepoGuideFacts,
): AiRepoGuide {
  const root = extractGuideJsonObject(rawText);
  const allFunctions = (repoFacts?.files ?? []).flatMap((f) => f.facts.functions);
  const baseGuides = buildChangedFunctionGuidesFromLsp(allFunctions);

  const changedFunctions =
    baseGuides.length > 0
      ? applyFunctionNotes(baseGuides, root)
      : parseFallbackFunctions(root?.functions, undefined);

  const nonFnFiles = findNonFunctionChangedFiles(meta.changedFiles, repoFacts?.files ?? []);
  const otherChanges = buildOtherChanges(nonFnFiles, root?.otherNotes);

  const overview =
    (typeof root?.overview === 'string' && root.overview.trim()) ||
    `共 ${changedFunctions.length} 个函数新增或变更。`;

  return {
    kind: 'repo',
    repoId: meta.repoId,
    repoName: meta.repoName,
    modeLabel: meta.modeLabel,
    model: meta.model,
    fileCount: meta.changedFiles.length,
    overview,
    changedFunctions,
    otherChanges,
  };
}

export function parseAiFileGuide(
  rawText: string,
  meta: {
    repoId: string;
    repoName: string;
    path: string;
    status?: string;
    modeLabel: string;
    model: string;
  },
  lspFacts?: LspFileGuideFacts,
): AiFileGuide {
  const root = extractGuideJsonObject(rawText);
  const baseGuides = buildChangedFunctionGuidesFromLsp(lspFacts?.functions ?? []);

  const changedFunctions =
    baseGuides.length > 0
      ? applyFunctionNotes(baseGuides, root)
      : parseFallbackFunctions(root?.functions, meta.path);

  const otherChanges: GuideOtherChange[] = [];
  if ((lspFacts?.functions.length ?? 0) === 0 && (lspFacts?.otherSymbols.length ?? 0) > 0) {
    const syms = lspFacts!.otherSymbols;
    const otherMap = isRecord(root?.otherNotes) ? root.otherNotes : {};
    const rawOtherVal = otherMap[meta.path];
    const noteText =
      (typeof rawOtherVal === 'string' && rawOtherVal.trim()) ||
      `变更了 ${syms.map((s) => s.name).join('、')}`;
    otherChanges.push({
      path: meta.path,
      line: syms[0]?.line,
      changeKind: syms.every((s) => s.changeKind === 'added') ? 'added' : 'modified',
      symbols: syms.map((s) => s.name),
      note: noteText,
    });
  }

  const focusPoints = parseFocusPoints(root, meta.repoId, meta.path);
  const overview =
    (typeof root?.overview === 'string' && root.overview.trim()) ||
    `本文件共 ${changedFunctions.length} 个函数新增或变更。`;

  return {
    kind: 'file',
    repoId: meta.repoId,
    repoName: meta.repoName,
    path: meta.path,
    modeLabel: meta.modeLabel,
    model: meta.model,
    overview,
    changedFunctions,
    otherChanges,
    focusPoints,
  };
}

function applyFunctionNotes(
  guides: readonly ChangedFunctionGuide[],
  root: Record<string, unknown> | undefined,
): ChangedFunctionGuide[] {
  const fnLookup = buildNoteLookup(isRecord(root?.functionNotes) ? root.functionNotes : undefined);
  return guides.map((fn) => {
    const note = lookupNote(fnLookup, fn.relPath, fn.name);
    return {
      ...fn,
      ...(note ? { note } : {}),
    };
  });
}

function parseFallbackFunctions(rawFunctions: unknown, defaultPath: string | undefined): ChangedFunctionGuide[] {
  if (!Array.isArray(rawFunctions)) {
    return [];
  }
  let idx = 0;
  const result: ChangedFunctionGuide[] = [];
  for (const item of rawFunctions) {
    if (!isRecord(item) || typeof item.name !== 'string' || !item.name.trim()) {
      continue;
    }
    const name = item.name.trim();
    const relPath =
      typeof item.path === 'string' && item.path.trim()
        ? item.path.trim().replace(/^\.?\//, '')
        : (defaultPath ?? '');
    if (!relPath) {
      continue;
    }
    const line = positiveInt(item.line) ?? 1;
    const endRaw = positiveInt(item.endLine);
    const endLine = endRaw && endRaw > line ? endRaw : undefined;
    const changeKind: 'added' | 'modified' =
      normalizeChangeKind(item.changeKind, true) === 'added' ? 'added' : 'modified';
    const note = typeof item.note === 'string' && item.note.trim() ? item.note.trim() : undefined;

    const callers: CallerTreeNode[] = [];
    if (Array.isArray(item.affectedEntries)) {
      let cIdx = 0;
      for (const entry of item.affectedEntries) {
        if (!isRecord(entry) || typeof entry.name !== 'string' || !entry.name.trim()) {
          continue;
        }
        const eName = entry.name.trim();
        const ePath =
          typeof entry.path === 'string' && entry.path.trim()
            ? entry.path.trim().replace(/^\.?\//, '')
            : relPath;
        const eLine = positiveInt(entry.line) ?? 1;
        if (ePath === relPath && eName === name) {
          continue;
        }
        cIdx += 1;
        callers.push({
          id: `ai-entry::${ePath}::${eName}@${eLine}#${cIdx}`,
          name: eName,
          relPath: ePath,
          line: eLine,
          changeKind: 'unchanged',
          isEntrypoint: true,
          entryCount: 1,
          children: [],
        });
      }
    }

    idx += 1;
    result.push({
      id: `ai-fn::${relPath}::${name}@${line}#${idx}`,
      name,
      relPath,
      line,
      ...(endLine ? { endLine } : {}),
      changeKind,
      isSelfEntrypoint: callers.length === 0 && !looksLikePrivateStandaloneHelper(name, relPath),
      entryCount: callers.length,
      ...(note ? { note } : {}),
      callers,
    });
  }
  return result;
}

function buildNoteLookup(record: Record<string, unknown> | undefined): Map<string, string> {
  const map = new Map<string, string>();
  if (!record) {
    return map;
  }
  for (const [rawKey, rawVal] of Object.entries(record)) {
    if (typeof rawVal !== 'string' || !rawVal.trim()) {
      continue;
    }
    const text = rawVal.trim();
    const key = rawKey.trim().replace(/^\.?\//, '');
    map.set(key, text);
    const sepIdx = key.indexOf('::');
    if (sepIdx >= 0) {
      const pathPart = key.slice(0, sepIdx);
      const fnPart = key.slice(sepIdx + 2);
      map.set(`${pathPart}::${shortSymbolName(fnPart)}`, text);
      map.set(fnPart, text);
      map.set(shortSymbolName(fnPart), text);
    } else {
      map.set(shortSymbolName(key), text);
    }
  }
  return map;
}

function lookupNote(map: Map<string, string>, relPath: string, name: string): string | undefined {
  return (
    map.get(`${relPath}::${name}`) ??
    map.get(`${relPath}::${shortSymbolName(name)}`) ??
    map.get(name) ??
    map.get(shortSymbolName(name))
  );
}

function findNonFunctionChangedFiles(
  changedFiles: readonly { path: string; status: string }[],
  lspFiles: readonly LspRepoFileFacts[],
): { path: string; status: string; symbols: LspChangedSymbolFact[] }[] {
  const lspMap = new Map(lspFiles.map((f) => [f.path, f.facts]));
  const result: { path: string; status: string; symbols: LspChangedSymbolFact[] }[] = [];
  for (const cf of changedFiles) {
    const facts = lspMap.get(cf.path);
    if (facts && facts.functions.length > 0) {
      continue;
    }
    result.push({
      path: cf.path,
      status: cf.status,
      symbols: facts?.otherSymbols ?? [],
    });
  }
  return result;
}

function buildOtherChanges(
  nonFnFiles: readonly { path: string; status: string; symbols: LspChangedSymbolFact[] }[],
  rawOtherNotes: unknown,
): GuideOtherChange[] {
  const noteRecord = isRecord(rawOtherNotes) ? rawOtherNotes : {};
  return nonFnFiles.map((item) => {
    const rawVal = noteRecord[item.path];
    const aiNote = typeof rawVal === 'string' && rawVal.trim() ? rawVal.trim() : undefined;
    const symNames = item.symbols.map((s) => s.name);
    const fallbackNote =
      symNames.length > 0 ? `涉及定义：${symNames.join('、')}` : item.status === 'A' ? '新增文件' : '修改定义或配置';
    return {
      path: item.path,
      ...(item.symbols[0]?.line ? { line: item.symbols[0].line } : {}),
      changeKind: item.status === 'A' ? 'added' : 'modified',
      symbols: symNames,
      note: aiNote ?? fallbackNote,
    };
  });
}

function formatClippedDiffs(
  files: readonly { path: string; status: string; patch: string }[],
  budget: number,
): string[] {
  let usedChars = 0;
  let omittedCount = 0;
  const sections: string[] = [];
  for (const file of files) {
    const annotated = file.patch ? annotatePatchWithLineNumbers(file.patch) : '（无补丁内容或新增空文件）';
    const header = `### ${file.path} (${file.status})\n\`\`\`diff\n`;
    const footer = '\n```';
    if (usedChars + header.length + annotated.length + footer.length > budget && sections.length > 0) {
      const remain = budget - usedChars - header.length - footer.length - 80;
      if (remain > 800) {
        sections.push(`${header}${annotated.slice(0, remain)}\n...（已截断）${footer}`);
        usedChars = budget;
      } else {
        omittedCount += 1;
      }
      continue;
    }
    const body =
      annotated.length > budget ? `${annotated.slice(0, Math.max(1500, budget - 300))}\n...（已截断）` : annotated;
    sections.push(`${header}${body}${footer}`);
    usedChars += header.length + body.length + footer.length;
  }
  if (omittedCount > 0) {
    sections.push(`> 另有 ${omittedCount} 个文件因长度上限省略补丁。`);
  }
  return sections;
}

function parseFocusPoints(root: Record<string, unknown> | undefined, repoId: string, path: string): GuideFocusPoint[] {
  const focusPoints: GuideFocusPoint[] = [];
  const rawFocus = Array.isArray(root?.focusPoints) ? root.focusPoints : [];
  let idx = 0;
  for (const item of rawFocus) {
    if (!isRecord(item)) {
      continue;
    }
    const line = positiveInt(item.line);
    if (!line) {
      continue;
    }
    const rawEnd = positiveInt(item.endLine);
    const endLine = rawEnd && rawEnd > line ? rawEnd : undefined;
    const title = typeof item.title === 'string' ? item.title.trim() : '';
    const advice = typeof item.advice === 'string' ? item.advice.trim() : '';
    if (!title && !advice) {
      continue;
    }
    const question = typeof item.question === 'string' && item.question.trim() ? item.question.trim() : undefined;
    const functionName =
      typeof item.functionName === 'string' && item.functionName.trim() ? item.functionName.trim() : undefined;
    idx += 1;
    focusPoints.push({
      id: `${repoId}\0${path}\0${line}\0${idx}`,
      severity: normalizeGuideSeverity(item.severity),
      line,
      ...(endLine ? { endLine } : {}),
      ...(functionName ? { functionName } : {}),
      title: title || advice.slice(0, 20),
      advice: advice || title,
      ...(question ? { question } : {}),
    });
  }
  const rank: Record<AiSeverity, number> = { high: 0, medium: 1, low: 2 };
  focusPoints.sort((a, b) => (rank[a.severity] !== rank[b.severity] ? rank[a.severity] - rank[b.severity] : a.line - b.line));
  return focusPoints;
}

function extractGuideJsonObject(rawText: string): Record<string, unknown> | undefined {
  const candidates = [...extractBalancedJsonSlices(rawText), rawText.trim()];
  for (const candidate of candidates) {
    if (!candidate) {
      continue;
    }
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (
        isRecord(parsed) &&
        (typeof parsed.overview === 'string' ||
          isRecord(parsed.functionNotes) ||
          Array.isArray(parsed.functions) ||
          Array.isArray(parsed.focusPoints))
      ) {
        return parsed;
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

function shortSymbolName(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot + 1) : name;
}

function positiveInt(value: unknown): number | undefined {
  const num = typeof value === 'number' ? Math.trunc(value) : Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(num) && num >= 1 ? num : undefined;
}

function normalizeChangeKind(value: unknown, defaultModified: boolean): NodeChangeKind {
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (lower === 'added' || lower === 'add' || lower === 'new' || lower === '新增') {
      return 'added';
    }
    if (lower === 'modified' || lower === 'modify' || lower === 'changed' || lower === '变更') {
      return 'modified';
    }
    if (lower === 'unchanged' || lower === 'caller') {
      return 'unchanged';
    }
  }
  return defaultModified ? 'modified' : 'unchanged';
}

function normalizeGuideSeverity(value: unknown): AiSeverity {
  if (typeof value !== 'string') {
    return 'medium';
  }
  const lower = value.trim().toLowerCase();
  if (lower === 'high' || lower === 'critical' || lower === '高') {
    return 'high';
  }
  if (lower === 'low' || lower === 'info' || lower === '建议' || lower === '低') {
    return 'low';
  }
  return 'medium';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

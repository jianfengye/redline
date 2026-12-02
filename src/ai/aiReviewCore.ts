import { parseUnifiedDiff } from '../shared/diff';

export type AiSeverity = 'high' | 'medium' | 'low';

export const defaultAiReviewModel = 'composer-2.5-fast';

export interface AgentModelOption {
  id: string;
  label: string;
  description?: string;
}

export const presetFastAiModels: readonly AgentModelOption[] = [
  { id: 'composer-2.5-fast', label: 'Composer 2.5 Fast', description: '默认 · Cursor 极速代码模型' },
  { id: 'claude-haiku-5-5-low', label: 'Claude Haiku 5.5 Low', description: '最快 · 无思考过程、快速扫雷' },
  { id: 'claude-sonnet-5-5-low', label: 'Claude Sonnet 5.5 Low', description: '均衡 · 速度快且逻辑判断稳' },
  { id: 'gemini-3.8-flash-low', label: 'Gemini 3.8 Flash Low', description: '长 diff 吞吐快' },
  { id: 'gpt-5.4-mini-low', label: 'GPT-5.4 Mini Low', description: '轻量极速' },
  { id: 'auto', label: 'Auto', description: '由 Cursor 自动路由（可能较慢）' },
];

export function parseAgentModelsOutput(stdout: string): AgentModelOption[] {
  const models: AgentModelOption[] = [];
  const seen = new Set<string>();
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
    if (!line || line.startsWith('Available models') || line.startsWith('Tip:')) {
      continue;
    }
    const match = /^([A-Za-z0-9._:@/+-]+)\s+-\s+(.+)$/.exec(line);
    if (!match) {
      continue;
    }
    const id = match[1].trim();
    const label = match[2].replace(/\s+/g, ' ').trim();
    if (!id || seen.has(id)) {
      continue;
    }
    seen.add(id);
    models.push({ id, label });
  }
  return models;
}

export interface AiReviewFinding {
  id: string;
  repoId: string;
  repoName: string;
  path: string;
  line: number;
  endLine?: number;
  severity: AiSeverity;
  title: string;
  detail: string;
  draftComment: string;
}

export function severityLabel(severity: AiSeverity): string {
  if (severity === 'high') {
    return '高';
  }
  if (severity === 'medium') {
    return '中';
  }
  return '建议';
}

export function annotatePatchWithLineNumbers(patch: string): string {
  const parsed = parseUnifiedDiff(patch);
  if (parsed.hunks.length === 0) {
    return patch.trim();
  }
  const blocks: string[] = [];
  for (const hunk of parsed.hunks) {
    const lines: string[] = [hunk.header];
    for (const line of hunk.lines) {
      if (line.type === 'delete') {
        lines.push(`- [删]  ${line.content}`);
        continue;
      }
      const num = String(line.newLineNumber ?? 0);
      const prefix = line.type === 'add' ? '+' : ' ';
      lines.push(`${prefix} [${num}] ${line.content}`);
    }
    blocks.push(lines.join('\n'));
  }
  return blocks.join('\n');
}

export function buildAiReviewPrompt(input: {
  repoName: string;
  modeLabel: string;
  files: readonly { path: string; status: string; patch: string }[];
  maxDiffChars?: number;
  workspaceReadable?: boolean;
}): string {
  const workspaceReadable = input.workspaceReadable !== false;
  const budget = input.maxDiffChars ?? (workspaceReadable ? 100_000 : 140_000);
  let used = 0;
  const embedded: string[] = [];
  const omitted: string[] = [];

  for (const file of input.files) {
    const annotated = file.patch ? annotatePatchWithLineNumbers(file.patch) : '（无补丁内容或新增空文件）';
    const section = `### ${file.path} (${file.status})\n\`\`\`diff\n${annotated}\n\`\`\``;
    if (embedded.length > 0 && used + section.length > budget) {
      omitted.push(file.path);
      continue;
    }
    const truncateNote = workspaceReadable
      ? '...（补丁已截断，可在工作区只读查看完整文件）'
      : '...（补丁因长度上限已截断）';
    const clipped =
      section.length > budget
        ? `${section.slice(0, budget)}\n${truncateNote}\n\`\`\``
        : section;
    embedded.push(clipped);
    used += clipped.length;
  }

  const contextRule = workspaceReadable
    ? '3. 保持高速：优先直接依据下方补丁判断；仅在极其必要时最多只读查阅 1~2 处直接相关的定义，不要遍历整个仓库，确保快速返回。'
    : '3. 远端桥接模式约束：当前工作目录为空目录，不含仓库源码文件，请绝对不要调用任何文件搜索、读取或命令行工具；直接基于下方附带扩充上下文的补丁快速梳理即可。';

  const parts = [
    `你正在为工程师提供仓库「${input.repoName}」（${input.modeLabel}）的 Code Review 快速辅助导览。`,
    '你不需要替代人工做完整深入审查，只需快速梳理出本次改动中**最值得人工重点 review 的函数与关键代码位置**，不做冗长展开。',
    '',
    '## 导览要求',
    '1. 圈出重点 review 位置：优先标出核心逻辑改动函数、关键分支/开关/权限判断、状态流转与并发临界区、错误处理/降级路径、接口兼容变动，以及肉眼易漏的风险点（空指针、溢出、边界遗漏等）。',
    '2. 严控数量与篇幅：只保留最有价值的 1~5 条重点关注位置（单文件小改动 1~3 条即可），忽略纯格式、import 调整、样板代码和命名偏好；若改动非常简单无需特别提醒，返回空的 findings 数组。',
    contextRule,
    '4. 行号必须精确：下面 diff 中 `+ [行号]` 和 `  [行号]` 方括号里的数字就是比较侧新文件的真实行号，`line`（及可选 `endLine`）必须指向对应的关键函数或核心改动行。',
    '5. 表达精炼克制：`detail` 用 1~2 句点明「改了什么 + 人工重点核对什么」，不做长篇展开；`draftComment` 用 1~2 句写成精简的核对提问或行评草稿（不带「AI 建议」前缀）。',
    '',
    '## 输出格式（严格只输出如下 JSON，不要附带其他解释）',
    '```json',
    '{',
    '  "findings": [',
    '    {',
    '      "path": "相对仓库根的文件路径",',
    '      "line": 120,',
    '      "endLine": 125,',
    '      "severity": "high | medium | low",',
    '      "title": "不超过 22 字，直接点明关键函数或位置",',
    '      "detail": "1~2 句精简说明：核心改动点与建议人工重点核对什么",',
    '      "draftComment": "1~2 句精简核对问题或可直接发送的行评草稿"',
    '    }',
    '  ]',
    '}',
    '```',
    '',
    '## 本次变更补丁',
    ...embedded,
  ];

  if (omitted.length > 0) {
    parts.push(
      '',
      workspaceReadable
        ? `其余改动文件（补丁较长未内联，请按需在工作区只读查看）：${omitted.join('、')}`
        : `其余改动文件（因总长度上限未纳入本次预审，可针对单个文件单独执行 AI 预审）：${omitted.join('、')}`,
    );
  }

  return parts.join('\n');
}

export function parseAgentAuthStatus(stdout: string): boolean {
  const record = parseLastJsonObject(stdout);
  if (!record) {
    return false;
  }
  return record.isAuthenticated === true || record.status === 'authenticated';
}

export type AgentStreamEvent =
  | { kind: 'init'; model: string; sessionId: string }
  | { kind: 'thinking'; text: string }
  | { kind: 'tool'; name: string }
  | { kind: 'assistant'; text: string }
  | { kind: 'status'; message: string }
  | { kind: 'result'; result: string; durationMs?: number }
  | { kind: 'error'; message: string };

export function parseAgentStreamLine(line: string): AgentStreamEvent | undefined {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith('{')) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || typeof parsed.type !== 'string') {
    return undefined;
  }

  if (parsed.type === 'system' && parsed.subtype === 'init') {
    return {
      kind: 'init',
      model: typeof parsed.model === 'string' && parsed.model ? parsed.model : 'default',
      sessionId: typeof parsed.session_id === 'string' ? parsed.session_id : '',
    };
  }

  if (parsed.type === 'thinking') {
    const text = typeof parsed.text === 'string' ? parsed.text : '';
    return text ? { kind: 'thinking', text } : undefined;
  }

  if (parsed.type === 'tool_call') {
    const toolObj = isRecord(parsed.tool_call) ? parsed.tool_call : undefined;
    const toolName = toolObj ? Object.keys(toolObj)[0] ?? 'tool' : 'tool';
    return { kind: 'tool', name: toolName };
  }

  if (parsed.type === 'connection') {
    if (parsed.subtype === 'reconnecting') {
      return { kind: 'status', message: `网络重连中（第 ${String(parsed.attempt ?? 1)} 次）…` };
    }
    if (parsed.subtype === 'reconnected') {
      return { kind: 'status', message: '网络已重连，继续审阅…' };
    }
    return undefined;
  }

  if (parsed.type === 'retry') {
    return { kind: 'status', message: `正在重试请求（第 ${String(parsed.attempt ?? 1)} 次）…` };
  }

  if (parsed.type === 'assistant' && isRecord(parsed.message) && Array.isArray(parsed.message.content)) {
    const texts: string[] = [];
    for (const part of parsed.message.content) {
      if (isRecord(part) && part.type === 'text' && typeof part.text === 'string') {
        texts.push(part.text);
      }
    }
    const joined = texts.join('');
    return joined ? { kind: 'assistant', text: joined } : undefined;
  }

  if (parsed.type === 'result') {
    const resultText = typeof parsed.result === 'string' ? parsed.result : '';
    if (parsed.is_error === true || parsed.subtype === 'error') {
      return { kind: 'error', message: resultText || 'Cursor Agent 执行失败' };
    }
    return {
      kind: 'result',
      result: resultText,
      ...(typeof parsed.duration_ms === 'number' ? { durationMs: parsed.duration_ms } : {}),
    };
  }

  return undefined;
}

export function extractThinkingHeadline(text: string): string | undefined {
  const matches = [...text.matchAll(/\*\*([^*]{2,60})\*\*/g)];
  const last = matches.at(-1)?.[1]?.trim();
  return last || undefined;
}

export function parseAgentCliEnvelope(stdout: string): string {
  const lines = stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const parsed = JSON.parse(lines[index]) as unknown;
      if (isRecord(parsed) && parsed.type === 'result') {
        const resultText = typeof parsed.result === 'string' ? parsed.result : '';
        if (parsed.is_error === true || parsed.subtype === 'error') {
          throw new Error(resultText || 'Cursor Agent 执行失败');
        }
        return resultText;
      }
    } catch (error) {
      if (error instanceof SyntaxError) {
        continue;
      }
      throw error;
    }
  }
  return stdout.trim();
}

export function parseAiReviewFindings(
  rawText: string,
  context: { repoId: string; repoName: string; allowedPaths: ReadonlySet<string> },
): AiReviewFinding[] {
  const extracted = extractFindingsArray(rawText);
  const findings: AiReviewFinding[] = [];
  let counter = 0;

  for (const item of extracted) {
    if (!isRecord(item)) {
      continue;
    }
    const rawPath = typeof item.path === 'string' ? item.path.trim().replace(/^\.\/+/, '').replace(/^\/+/, '') : '';
    if (!rawPath || !context.allowedPaths.has(rawPath)) {
      continue;
    }
    const rawLine = typeof item.line === 'number' ? Math.trunc(item.line) : Number.parseInt(String(item.line ?? ''), 10);
    if (!Number.isFinite(rawLine) || rawLine < 1) {
      continue;
    }
    const rawEnd =
      typeof item.endLine === 'number'
        ? Math.trunc(item.endLine)
        : item.endLine !== undefined
          ? Number.parseInt(String(item.endLine), 10)
          : undefined;
    const endLine = rawEnd !== undefined && Number.isFinite(rawEnd) && rawEnd > rawLine ? rawEnd : undefined;
    const severity = normalizeSeverity(item.severity);
    const title = typeof item.title === 'string' ? item.title.trim() : '';
    const detail = typeof item.detail === 'string' ? item.detail.trim() : '';
    const draft = typeof item.draftComment === 'string' ? item.draftComment.trim() : '';
    const finalDraft = draft || detail || title;
    const finalTitle = title || finalDraft.slice(0, 24);
    if (!finalDraft) {
      continue;
    }
    counter += 1;
    findings.push({
      id: `${context.repoId}\0${rawPath}\0${rawLine}\0${counter}`,
      repoId: context.repoId,
      repoName: context.repoName,
      path: rawPath,
      line: rawLine,
      ...(endLine ? { endLine } : {}),
      severity,
      title: finalTitle,
      detail: detail || finalTitle,
      draftComment: finalDraft,
    });
  }

  const rank: Record<AiSeverity, number> = { high: 0, medium: 1, low: 2 };
  findings.sort((left, right) => {
    if (rank[left.severity] !== rank[right.severity]) {
      return rank[left.severity] - rank[right.severity];
    }
    const byPath = left.path.localeCompare(right.path, 'zh-CN');
    return byPath !== 0 ? byPath : left.line - right.line;
  });

  return findings;
}

function normalizeSeverity(value: unknown): AiSeverity {
  if (typeof value !== 'string') {
    return 'medium';
  }
  const lower = value.trim().toLowerCase();
  if (lower === 'high' || lower === 'critical' || lower === 'error' || lower === '高') {
    return 'high';
  }
  if (lower === 'low' || lower === 'info' || lower === 'nit' || lower === '建议' || lower === '低') {
    return 'low';
  }
  return 'medium';
}

function extractFindingsArray(rawText: string): unknown[] {
  const candidates: string[] = [];
  for (const slice of extractBalancedJsonSlices(rawText)) {
    candidates.push(slice);
  }
  for (const match of rawText.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    if (match[1]?.trim()) {
      candidates.push(match[1].trim());
    }
  }
  const trimmed = rawText.trim();
  if (trimmed) {
    candidates.push(trimmed);
  }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (Array.isArray(parsed)) {
        return parsed;
      }
      if (isRecord(parsed) && Array.isArray(parsed.findings)) {
        return parsed.findings;
      }
    } catch {
      continue;
    }
  }
  return [];
}

export function extractBalancedJsonSlices(text: string): string[] {
  const results: string[] = [];
  for (let start = 0; start < text.length; start += 1) {
    const open = text[start];
    if (open !== '{' && open !== '[') {
      continue;
    }
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let cursor = start; cursor < text.length; cursor += 1) {
      const ch = text[cursor];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
        continue;
      }
      if (ch === '{' || ch === '[') {
        depth += 1;
      } else if (ch === '}' || ch === ']') {
        depth -= 1;
        if (depth === 0) {
          results.push(text.slice(start, cursor + 1));
          start = cursor;
          break;
        }
      }
    }
  }
  return results;
}

function parseLastJsonObject(stdout: string): Record<string, unknown> | undefined {
  const lines = stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  for (const candidate of [stdout.trim(), ...lines.reverse()]) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (isRecord(parsed)) {
        return parsed;
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

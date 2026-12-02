import { describe, expect, it } from 'vitest';
import {
  annotatePatchWithLineNumbers,
  buildAiReviewPrompt,
  defaultAiReviewModel,
  extractThinkingHeadline,
  parseAgentAuthStatus,
  parseAgentCliEnvelope,
  parseAgentModelsOutput,
  parseAgentStreamLine,
  parseAiReviewFindings,
  severityLabel,
} from './aiReviewCore';

describe('AI 预审核心逻辑', () => {
  it('给补丁的每一行标注比较侧行号，方便模型精确定位', () => {
    const patch = [
      'diff --git a/service/space.go b/service/space.go',
      '--- a/service/space.go',
      '+++ b/service/space.go',
      '@@ -800,3 +800,4 @@ func calc() {',
      ' \tutil.Infof("ok")',
      '-\tif freeUsed > freeTotal {',
      '+\tallowCreate := true',
      '+\tif inGray && hit() {',
    ].join('\n');

    expect(annotatePatchWithLineNumbers(patch)).toBe(
      [
        '@@ -800,3 +800,4 @@ func calc() {',
        '  [800] \tutil.Infof("ok")',
        '- [删]  \tif freeUsed > freeTotal {',
        '+ [801] \tallowCreate := true',
        '+ [802] \tif inGray && hit() {',
      ].join('\n'),
    );
  });

  it('解析 agent status 的登录状态', () => {
    expect(parseAgentAuthStatus('{"status":"authenticated","isAuthenticated":true}')).toBe(true);
    expect(parseAgentAuthStatus('{"status":"unauthenticated","isAuthenticated":false}')).toBe(false);
    expect(parseAgentAuthStatus('not json')).toBe(false);
  });

  it('从 agent CLI 的 JSON 输出中提取结果正文并识别错误', () => {
    const ok = JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: '{"findings":[]}',
    });
    expect(parseAgentCliEnvelope(ok)).toBe('{"findings":[]}');

    const withLogs = `warning: something\n${ok}\n`;
    expect(parseAgentCliEnvelope(withLogs)).toBe('{"findings":[]}');

    const failed = JSON.stringify({
      type: 'result',
      subtype: 'error',
      is_error: true,
      result: 'Authentication required',
    });
    expect(() => parseAgentCliEnvelope(failed)).toThrow('Authentication required');
  });

  it('从代码块或纯 JSON 中解析预审问题，过滤越界路径并按严重度排序', () => {
    const modelOutput = [
      '我检查了本次改动及相关调用链，发现以下问题：',
      '```json',
      JSON.stringify({
        findings: [
          {
            path: './service/low.go',
            line: 12,
            severity: 'low',
            title: '日志字段缺失',
            detail: '建议补充请求标识方便排查',
            draftComment: '这里建议把 traceId 一并打出来，方便线上排查。',
          },
          {
            path: 'service/space.go',
            line: 805,
            endLine: 810,
            severity: 'high',
            title: '无符号整数减法可能下溢',
            detail: '当 corpUsedVolume 大于 appVolume 时 uint64 相减会回绕成超大值',
            draftComment: '这里两个 uint64 直接相减，如果 corpUsedVolume > appVolume 会发生下溢，建议先比较大小再减。',
          },
          {
            path: 'outside/other.go',
            line: 10,
            severity: 'high',
            title: '不在本次改动列表中的文件',
            detail: '应当被过滤',
            draftComment: '忽略',
          },
        ],
      }),
      '```',
    ].join('\n');

    const findings = parseAiReviewFindings(modelOutput, {
      repoId: 'repo-1',
      repoName: 'record',
      allowedPaths: new Set(['service/space.go', 'service/low.go']),
    });

    expect(findings).toHaveLength(2);
    expect(findings[0]).toMatchObject({
      repoId: 'repo-1',
      repoName: 'record',
      path: 'service/space.go',
      line: 805,
      endLine: 810,
      severity: 'high',
      title: '无符号整数减法可能下溢',
    });
    expect(findings[1]).toMatchObject({
      path: 'service/low.go',
      line: 12,
      severity: 'low',
    });
    expect(severityLabel('high')).toBe('高');
    expect(severityLabel('medium')).toBe('中');
    expect(severityLabel('low')).toBe('建议');
  });

  it('超出补丁预算时列出剩余改动文件供 agent 按需只读查阅', () => {
    const prompt = buildAiReviewPrompt({
      repoName: 'record',
      modeLabel: 'hotfix/a → master',
      files: [
        { path: 'a.go', status: 'M', patch: '@@ -1,1 +1,1 @@\n-old\n+new\n' },
        { path: 'b.go', status: 'M', patch: `@@ -1,1 +1,1 @@\n+${'x'.repeat(500)}\n` },
      ],
      maxDiffChars: 80,
    });
    expect(prompt).toContain('a.go');
    expect(prompt).toContain('其余改动文件（补丁较长未内联，请按需在工作区只读查看）：b.go');
  });

  it('远端桥接模式下禁止 agent 调用工作区读取工具', () => {
    const prompt = buildAiReviewPrompt({
      repoName: 'record',
      modeLabel: 'hotfix/a → master',
      files: [{ path: 'a.go', status: 'M', patch: '@@ -1,1 +1,1 @@\n-old\n+new\n' }],
      workspaceReadable: false,
    });
    expect(prompt).toContain('远端桥接模式约束');
    expect(prompt).toContain('绝对不要调用任何文件搜索、读取或命令行工具');
  });

  it('当草稿中包含嵌套代码块和尾部文本时仍能准确提取 findings 并解析 stream-json 事件', () => {
    const rawWithNestedFence = [
      '```json',
      JSON.stringify({
        findings: [
          {
            path: 'service/query_record_file_detail.go',
            line: 95,
            endLine: 98,
            severity: 'medium',
            title: '云录制分支黑名单未排除企微请求',
            detail: '企微侧口径不一致',
            draftComment: '建议提取公共判断：\n```go\nisWeWork := IsWeWorkSmartReq(ctx)\n```',
          },
        ],
      }),
      '```',
      '',
      '**Analyzing Code Changes** 补充说明 {not: json}',
    ].join('\n');

    const findings = parseAiReviewFindings(rawWithNestedFence, {
      repoId: 'r1',
      repoName: 'record',
      allowedPaths: new Set(['service/query_record_file_detail.go']),
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]?.draftComment).toContain('```go');

    expect(
      parseAgentStreamLine('{"type":"system","subtype":"init","model":"Auto","session_id":"s1"}'),
    ).toEqual({ kind: 'init', model: 'Auto', sessionId: 's1' });
    expect(
      parseAgentStreamLine('{"type":"result","subtype":"success","is_error":false,"result":"done","duration_ms":1200}'),
    ).toEqual({ kind: 'result', result: 'done', durationMs: 1200 });
    expect(extractThinkingHeadline('step 1 **Validating Blacklist Logic** more')).toBe('Validating Blacklist Logic');
  });

  it('默认使用 composer-2.5-fast 并解析 agent models 列表与辅助速览提示词', () => {
    expect(defaultAiReviewModel).toBe('composer-2.5-fast');

    const models = parseAgentModelsOutput([
      'Available models',
      '',
      'auto - Auto (current, default)',
      'composer-2.5-fast - Composer 2.5 Fast',
      'grok-4.7-low-fast - Grok 4.7  Low Fast\u200b\u200b',
      '',
      'Tip: use --model <id> to switch.',
    ].join('\n'));
    expect(models).toEqual([
      { id: 'auto', label: 'Auto (current, default)' },
      { id: 'composer-2.5-fast', label: 'Composer 2.5 Fast' },
      { id: 'grok-4.7-low-fast', label: 'Grok 4.7 Low Fast' },
    ]);

    const prompt = buildAiReviewPrompt({
      repoName: 'record',
      modeLabel: 'feat/a → main',
      files: [{ path: 'a.go', status: 'M', patch: '@@ -1,1 +1,1 @@\n-old\n+new\n' }],
    });
    expect(prompt).toContain('快速辅助导览');
    expect(prompt).toContain('最值得人工重点 review 的函数与关键代码位置');
    expect(prompt).toContain('不做冗长展开');
  });
});

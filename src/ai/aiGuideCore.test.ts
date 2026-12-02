import { describe, expect, it } from 'vitest';
import {
  buildAiFileGuidePrompt,
  buildAiRepoGuidePrompt,
  buildChangedFunctionGuidesFromLsp,
  detectSymbolChangeKind,
  extractChangedCompareLines,
  parseAiFileGuide,
  parseAiRepoGuide,
  type LspChangedFunctionFact,
  type LspRepoGuideFacts,
} from './aiGuideCore';

describe('aiGuideCore (变更函数 -> 树形向上展开影响的入口)', () => {
  it('提取补丁变更行号并准确区分新增函数与修改函数', () => {
    const patch = [
      '@@ -10,3 +10,8 @@ func existingFn() {',
      '   keep()',
      '+  modifiedLine()',
      ' }',
      '+func brandNewHelper() {',
      '+  step1()',
      '+  step2()',
      '+}',
    ].join('\n');

    expect(extractChangedCompareLines(patch)).toEqual([11, 13, 14, 15, 16]);
    expect(detectSymbolChangeKind('M', patch, 10, 12)).toBe('modified');
    expect(detectSymbolChangeKind('M', patch, 13, 16)).toBe('added');
    expect(detectSymbolChangeKind('A', patch, 1, 20)).toBe('added');
  });

  it('以变更/新增函数为主列表，并在每个函数下树形向上展开受影响的多个入口（避免多入口在顶层重复铺开）', () => {
    const fns: LspChangedFunctionFact[] = [
      {
        name: 'AllowConvertBySpace',
        relPath: 'rpc/rpc_meetlog.go',
        startLine: 82,
        endLine: 122,
        changeKind: 'added',
        lspResolved: true,
        isTopLevelEntry: false,
        bodyText: 'func AllowConvertBySpace() bool { return convertSpaceDecision() }',
        callChains: [],
      },
      {
        name: 'convertSpaceDecision',
        relPath: 'rpc/rpc_meetlog.go',
        startLine: 125,
        endLine: 133,
        changeKind: 'added',
        lspResolved: true,
        isTopLevelEntry: false,
        bodyText: 'func convertSpaceDecision() bool { return false }',
        callChains: [],
      },
      {
        name: 'OpenConvert',
        relPath: 'service/v2_operate_transcription.go',
        startLine: 894,
        endLine: 1417,
        changeKind: 'modified',
        lspResolved: true,
        isTopLevelEntry: false,
        bodyText: 'func (s *Svc) OpenConvert() { rpc.AllowConvertBySpace() }',
        callChains: [
          [
            {
              key: 'e1',
              name: 'MemberApplyConvertV2',
              relPath: 'service/v2_apply_transcription.go',
              uri: 'file:///repo/service/v2_apply_transcription.go',
              line: 33,
            },
            {
              key: 'oc',
              name: 'OpenConvert',
              relPath: 'service/v2_operate_transcription.go',
              uri: 'file:///repo/service/v2_operate_transcription.go',
              line: 894,
            },
          ],
          [
            {
              key: 'e2',
              name: 'SubtitleConvertV2',
              relPath: 'service/innerservice/v2_operate_transcription.go',
              uri: 'file:///repo/service/innerservice/v2_operate_transcription.go',
              line: 29,
            },
            {
              key: 'mid',
              name: 'V2OperateTranscription',
              relPath: 'service/v2_operate_transcription.go',
              uri: 'file:///repo/service/v2_operate_transcription.go',
              line: 120,
            },
            {
              key: 'oc',
              name: 'OpenConvert',
              relPath: 'service/v2_operate_transcription.go',
              uri: 'file:///repo/service/v2_operate_transcription.go',
              line: 894,
            },
          ],
          [
            {
              key: 'e3',
              name: 'SubtitleConvertWecom',
              relPath: 'service/innerservice/subtitle_convert_wecom.go',
              uri: 'file:///repo/service/innerservice/subtitle_convert_wecom.go',
              line: 35,
            },
            {
              key: 'mid',
              name: 'V2OperateTranscription',
              relPath: 'service/v2_operate_transcription.go',
              uri: 'file:///repo/service/v2_operate_transcription.go',
              line: 120,
            },
            {
              key: 'oc',
              name: 'OpenConvert',
              relPath: 'service/v2_operate_transcription.go',
              uri: 'file:///repo/service/v2_operate_transcription.go',
              line: 894,
            },
          ],
        ],
      },
      {
        name: 'AsrSubtitleDetail',
        relPath: 'service/asr_subtitle_detail.go',
        startLine: 35,
        endLine: 95,
        changeKind: 'modified',
        lspResolved: true,
        isTopLevelEntry: true,
        bodyText: 'func (s *Svc) AsrSubtitleDetail() {}',
        callChains: [],
      },
    ];

    const guides = buildChangedFunctionGuidesFromLsp(fns);
    // 顶层严格就是 4 个发生新增/变更的函数，绝不把 3+ 个上游入口平铺在顶层重复渲染
    expect(guides.map((g) => `${g.changeKind}:${g.name}`)).toEqual([
      'added:AllowConvertBySpace',
      'added:convertSpaceDecision',
      'modified:OpenConvert',
      'modified:AsrSubtitleDetail',
    ]);

    // AsrSubtitleDetail 自身即顶层入口
    const detailFn = guides[3]!;
    expect(detailFn.isSelfEntrypoint).toBe(true);
    expect(detailFn.entryCount).toBe(0);
    expect(detailFn.callers).toHaveLength(0);

    // OpenConvert 下方树形收拢了 3 个上游入口（其中 V2OperateTranscription 汇聚了 SubtitleConvertV2 与 SubtitleConvertWecom）
    const openConvertFn = guides[2]!;
    expect(openConvertFn.entryCount).toBe(3);
    expect(openConvertFn.callers.map((c) => c.name)).toEqual(['MemberApplyConvertV2', 'V2OperateTranscription']);
    expect(openConvertFn.callers[0]?.isEntrypoint).toBe(true);
    expect(openConvertFn.callers[1]?.isEntrypoint).toBe(false);
    expect(openConvertFn.callers[1]?.children.map((c) => c.name)).toEqual([
      'SubtitleConvertV2',
      'SubtitleConvertWecom',
    ]);
    expect(openConvertFn.callers[1]?.children.every((c) => c.isEntrypoint)).toBe(true);

    // 底层辅助函数 convertSpaceDecision 自动拼接到 AllowConvertBySpace -> OpenConvert -> 3 个入口
    const decisionFn = guides[1]!;
    expect(decisionFn.entryCount).toBe(3);
    expect(decisionFn.callers[0]?.name).toBe('AllowConvertBySpace');
    expect(decisionFn.callers[0]?.children[0]?.name).toBe('OpenConvert');
    expect(decisionFn.callers[0]?.children[0]?.entryCount).toBe(3);
  });

  it('构建并解析仓库级变更函数导审：为每个函数填充一句话改动说明', () => {
    const repoFacts: LspRepoGuideFacts = {
      files: [
        {
          path: 'logic/transcript/flow.go',
          status: 'M',
          facts: {
            functions: [
              {
                name: 'RunTranscriptFlow',
                relPath: 'logic/transcript/flow.go',
                uri: 'file:///repo/logic/transcript/flow.go',
                startLine: 110,
                endLine: 165,
                changeKind: 'modified',
                lspResolved: true,
                isTopLevelEntry: false,
                callChains: [
                  [
                    {
                      key: 'e1',
                      name: '(*SpeechService).CopyTranscript',
                      relPath: 'rpc/transcript_copy.go',
                      uri: 'file:///repo/rpc/transcript_copy.go',
                      line: 42,
                    },
                    {
                      key: 'f1',
                      name: 'RunTranscriptFlow',
                      relPath: 'logic/transcript/flow.go',
                      uri: 'file:///repo/logic/transcript/flow.go',
                      line: 110,
                    },
                  ],
                ],
              },
            ],
            otherSymbols: [],
          },
        },
      ],
    };

    const prompt = buildAiRepoGuidePrompt({
      repoName: 'asr_speech_convert',
      modeLabel: 'dev/feature → master',
      files: [
        { path: 'logic/transcript/flow.go', status: 'M', patch: '@@ -110,1 +110,2 @@\n+check()\n' },
        { path: 'entity/i18n.go', status: 'M', patch: '@@ -1,1 +1,2 @@\n+const ErrCopy = 1001\n' },
      ],
      repoFacts,
      workspaceReadable: false,
    });

    expect(prompt).toContain('变更函数导审');

    const aiJson = JSON.stringify({
      overview: '开启逐字稿前校验企业云空间并补充多语言错误码。',
      functionNotes: {
        'logic/transcript/flow.go::RunTranscriptFlow': '增加拷贝状态防重校验与失败回滚',
      },
      otherNotes: {
        'entity/i18n.go': '新增空间不足多语言提示文案常量',
      },
    });

    const repoGuide = parseAiRepoGuide(
      aiJson,
      {
        repoId: 'r1',
        repoName: 'asr_speech_convert',
        modeLabel: 'dev/feature → master',
        model: 'composer-2.5-fast',
        changedFiles: [
          { path: 'logic/transcript/flow.go', status: 'M' },
          { path: 'entity/i18n.go', status: 'M' },
        ],
      },
      repoFacts,
    );

    expect(repoGuide.changedFunctions).toHaveLength(1);
    expect(repoGuide.changedFunctions[0]?.note).toBe('增加拷贝状态防重校验与失败回滚');
    expect(repoGuide.changedFunctions[0]?.entryCount).toBe(1);
    expect(repoGuide.changedFunctions[0]?.callers[0]?.name).toBe('(*SpeechService).CopyTranscript');
    expect(repoGuide.otherChanges[0]?.note).toBe('新增空间不足多语言提示文案常量');
  });

  it('单文件导审支持无 LSP 时的 AI 兜底与评审建议解析', () => {
    const prompt = buildAiFileGuidePrompt({
      repoName: 'record',
      modeLabel: 'feat → main',
      filePath: 'service/detail.go',
      status: 'M',
      patch: '@@ -20,1 +20,3 @@\n+if flag { return }\n',
      workspaceReadable: false,
    });
    expect(prompt).toContain('"functions"');

    const raw = JSON.stringify({
      overview: '在详情查询中增加黑名单分流拦截。',
      functions: [
        {
          name: 'resolveContext',
          path: 'service/detail.go',
          line: 20,
          changeKind: 'added',
          note: '新增融合稿与黑名单分流判定函数',
          affectedEntries: [{ name: 'QueryDetail', path: 'service/detail.go', line: 10 }],
        },
      ],
      focusPoints: [
        {
          severity: 'high',
          line: 20,
          title: '确认企微请求是否豁免拦截',
          advice: '需核对企微调用方在黑名单开启时的返回口径。',
        },
      ],
    });

    const fileGuide = parseAiFileGuide(raw, {
      repoId: 'r1',
      repoName: 'record',
      path: 'service/detail.go',
      modeLabel: 'feat → main',
      model: 'composer-2.5-fast',
    });

    expect(fileGuide.changedFunctions).toHaveLength(1);
    expect(fileGuide.changedFunctions[0]?.entryCount).toBe(1);
    expect(fileGuide.changedFunctions[0]?.callers[0]?.name).toBe('QueryDetail');
    expect(fileGuide.focusPoints).toHaveLength(1);
  });
});

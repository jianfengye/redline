import { describe, expect, it } from 'vitest';
import {
  commentBody,
  commentFilePath,
  commentSelection,
  matchMergeRequest,
  openMergeRequestsUrl,
  parseReviewRemote,
  parseMergeRequestList,
  parseMergeRequestLinks,
  mergeRequestByIidUrl,
  parseMergeRequestByIid,
  matchRepoForMergeRequest,
  lineNoteRequest,
  commentCardSections,
} from './mrComment';

const github = { host: 'github.com', project: 'group/repo', kind: 'github' as const };
const gongfeng = { host: 'github.com', project: 'group/sub/repo', kind: 'gongfeng' as const };

describe('按仓库地址识别评论平台', () => {
  it('GitHub 和工蜂地址分别识别', () => {
    expect(parseReviewRemote('https://github.com/jianfengye/redline.git')).toEqual({
      host: 'github.com',
      project: 'jianfengye/redline',
      kind: 'github',
    });
    expect(parseReviewRemote('git@github.com:group/repo.git')).toEqual(github);
    expect(parseReviewRemote('https://github.com/group/sub/repo.git')).toBeUndefined();
    expect(parseReviewRemote('git@git.woa.com:group/repo.git')).toEqual({
      host: 'git.woa.com',
      project: 'group/repo',
      kind: 'gongfeng',
    });
    expect(parseReviewRemote('not a remote')).toBeUndefined();
  });

  it('选区最后一行作为评论行，多行正文带上行号范围', () => {
    expect(commentSelection({ startLine: 119, startCharacter: 0, endLine: 127, endCharacter: 4 })).toEqual({
      start: 120,
      end: 128,
    });
    expect(commentSelection({ startLine: 9, startCharacter: 0, endLine: 10, endCharacter: 0 })).toEqual({
      start: 10,
      end: 10,
    });
    expect(commentBody('这里需要确认空值', 120, 128)).toBe('第 120–128 行\n这里需要确认空值');
    expect(commentBody('  只看这一行  ', 12, 12)).toBe('只看这一行');
  });

  it('只在比较分支文件上取相对路径', () => {
    expect(
      commentFilePath({
        scheme: 'file',
        authority: '',
        path: '/repo/service/a.go',
        root: '/repo',
        fsPath: '/repo/service/a.go',
      }),
    ).toBe('service/a.go');
    expect(
      commentFilePath({
        scheme: 'reviewer',
        authority: 'compare',
        path: '/service/a.go',
      }),
    ).toBe('service/a.go');
    expect(
      commentFilePath({
        scheme: 'reviewer',
        authority: 'base',
        path: '/service/a.go',
      }),
    ).toBeUndefined();
  });

  it('按源分支和目标分支匹配打开的 MR', () => {
    const requests = parseMergeRequestList(
      [
        { number: 2, title: '旧的', state: 'closed', head: { ref: 'feature', sha: 'aaa' }, base: { ref: 'master' } },
        { number: 616, title: '父节点', state: 'open', head: { ref: 'hotfix/a', sha: 'abc' }, base: { ref: 'master' } },
        { number: 617, title: '另一个', state: 'open', head: { ref: 'hotfix/a', sha: 'def' }, base: { ref: 'master' } },
      ],
      'github',
    );
    expect(matchMergeRequest(requests, 'hotfix/a', 'master')).toEqual({
      type: 'choose',
      requests: [requests[0], requests[1]],
    });
    expect(matchMergeRequest([requests[0]], 'hotfix/a', 'master', 616)).toEqual({
      type: 'chosen',
      request: requests[0],
    });
    expect(matchMergeRequest([], 'hotfix/a', 'master')).toEqual({ type: 'none' });
  });

  it('行评请求打到 MR 全局编号', () => {
    expect(openMergeRequestsUrl(github, 'hotfix/a', 'master')).toBe(
      'https://api.github.com/repos/group/repo/pulls?state=open&base=master&head=group%3Ahotfix%2Fa&per_page=100',
    );
    expect(
      lineNoteRequest({
        repository: github,
        mergeRequestId: 616,
        commitId: 'abc',
        path: 'service/a.go',
        line: 128,
        body: '第 120–128 行\n这里需要确认空值',
      }),
    ).toEqual({
      url: 'https://api.github.com/repos/group/repo/pulls/616/comments',
      body: {
        body: '第 120–128 行\n这里需要确认空值',
        commit_id: 'abc',
        path: 'service/a.go',
        line: 128,
        side: 'RIGHT',
      },
    });
    expect(openMergeRequestsUrl(gongfeng, 'hotfix/a', 'master')).toBe(
      'https://github.com/api/v3/projects/group%2Fsub%2Frepo/merge_requests?source_branch=hotfix%2Fa&target_branch=master&state=opened&per_page=100',
    );
    expect(
      lineNoteRequest({
        repository: gongfeng,
        mergeRequestId: 10,
        commitId: '',
        path: 'service/a.go',
        line: 128,
        body: '这里需要确认空值',
      }),
    ).toEqual({
      url: 'https://github.com/api/v3/projects/group%2Fsub%2Frepo/merge_requests/10/notes',
      body: {
        body: '这里需要确认空值',
        path: 'service/a.go',
        line: 128,
        line_type: 'new',
      },
    });
  });

  it('把行号范围从评论正文里拆出来', () => {
    expect(commentCardSections([{ author: 'jianfengye', body: '第 55–58 行\n这里感觉有点不对' }])).toEqual([
      { author: 'jianfengye', range: '第 55–58 行', text: '这里感觉有点不对' },
    ]);
    expect(commentCardSections([{ author: 'jianfengye', body: '这里也要加啊' }])).toEqual([
      { author: 'jianfengye', text: '这里也要加啊' },
    ]);
  });

  it('从聊天消息和单行粘贴文本里提取多个 MR 链接', () => {
    const message = `
https://github.com/team_open_api/record/-/merge_requests/266
https://github.com/team-appmedia/recording-svr/-/merge_requests/1161
https://github.com/team_open_api/record/-/merge_requests/266

峰哥，辛苦帮忙CR下，今晚要发布
`;
    expect(parseMergeRequestLinks(message)).toEqual([
      {
        repository: { host: 'github.com', project: 'team_open_api/record', kind: 'github' },
        iid: 266,
      },
      {
        repository: { host: 'github.com', project: 'team-appmedia/recording-svr', kind: 'github' },
        iid: 1161,
      },
    ]);

    const strippedNewlines =
      'https://github.com/team_open_api/record/-/merge_requests/266/diffshttps://github.com/jianfengye/redline/pull/9峰哥帮忙看下';
    expect(parseMergeRequestLinks(strippedNewlines)).toEqual([
      {
        repository: { host: 'github.com', project: 'team_open_api/record', kind: 'github' },
        iid: 266,
      },
      {
        repository: { host: 'github.com', project: 'jianfengye/redline', kind: 'github' },
        iid: 9,
      },
    ]);
  });

  it('按 MR 编号请求并解析源分支与目标分支', () => {
    expect(mergeRequestByIidUrl(gongfeng, 266)).toBe(
      'https://github.com/api/v3/projects/group%2Fsub%2Frepo/merge_requests?iid=266',
    );
    expect(mergeRequestByIidUrl(github, 12)).toBe('https://api.github.com/repos/group/repo/pulls/12');

    expect(
      parseMergeRequestByIid(
        [{ id: 9901, iid: 266, title: '修复空间计算', state: 'merged', source_branch: 'hotfix/space', target_branch: 'master' }],
        'gongfeng',
        266,
      ),
    ).toEqual({
      id: 9901,
      iid: 266,
      title: '修复空间计算',
      sourceBranch: 'hotfix/space',
      targetBranch: 'master',
      commitId: '',
    });

    expect(
      parseMergeRequestByIid(
        { number: 12, title: 'Add filter', state: 'open', head: { ref: 'feat/filter', sha: '1234' }, base: { ref: 'main' } },
        'github',
        12,
      ),
    ).toEqual({
      id: 12,
      iid: 12,
      title: 'Add filter',
      sourceBranch: 'feat/filter',
      targetBranch: 'main',
      commitId: '1234',
    });
  });

  it('将 MR 项目匹配到本地子仓库，不误匹配不同远端的同名目录', () => {
    const repos = [
      { id: '1', folderName: 'record', remote: { host: 'github.com', project: 'other_group/record', kind: 'gongfeng' as const } },
      { id: '2', folderName: 'record_open', remote: { host: 'github.com', project: 'team_open/record', kind: 'gongfeng' as const } },
      { id: '3', folderName: 'local_only', remote: undefined },
    ];
    expect(
      matchRepoForMergeRequest({ host: 'github.com', project: 'team_open/record', kind: 'gongfeng' }, repos)?.id,
    ).toBe('2');
    expect(
      matchRepoForMergeRequest({ host: 'github.com', project: 'missing_group/record', kind: 'gongfeng' }, repos),
    ).toBeUndefined();
    expect(
      matchRepoForMergeRequest({ host: 'github.com', project: 'any_group/local_only', kind: 'gongfeng' }, repos)?.id,
    ).toBe('3');
  });
});

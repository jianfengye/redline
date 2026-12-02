import { describe, expect, it } from 'vitest';
import { commentThreads, lineCommentViews, mergeRequestNotesUrl, parseReviewComments, replyNoteRequest } from './mrComment';

const github = { host: 'github.com', project: 'group/repo', kind: 'github' as const };
const gongfeng = { host: 'github.com', project: 'group/repo', kind: 'gongfeng' as const };

describe('已有 MR 评论', () => {
  it('把行评和回复组成讨论，并跳过系统消息', () => {
    const threads = commentThreads(
      parseReviewComments(
        [
          {
            id: 1,
            body: '这里有问题',
            path: 'service/a.go',
            line: 17,
            user: { login: '甲' },
          },
          {
            id: 2,
            body: '我改一下',
            path: 'service/a.go',
            user: { login: '乙' },
            in_reply_to_id: 1,
          },
        ],
        'github',
      ),
    );

    expect(threads).toEqual([
      {
        id: 1,
        path: 'service/a.go',
        line: 17,
        author: '甲',
        body: '这里有问题',
        replies: [{ id: 2, author: '乙', body: '我改一下' }],
      },
    ]);
  });

  it('工蜂行评按文件和行号组成讨论', () => {
    const threads = commentThreads(
      parseReviewComments(
        [
          {
            id: 1,
            parent_id: null,
            body: '这里有问题',
            system: false,
            author: { name: '甲' },
            file_path: 'service/a.go',
            note_position: { latest_position: { right_line_num: 17, new_path: 'service/a.go' } },
          },
          {
            id: 2,
            parent_id: 1,
            body: '我改一下',
            system: false,
            author: { username: '乙' },
          },
          {
            id: 3,
            body: 'milestone removed',
            system: true,
            file_path: 'service/a.go',
          },
        ],
        'gongfeng',
      ),
    );
    expect(threads).toEqual([
      {
        id: 1,
        path: 'service/a.go',
        line: 17,
        author: '甲',
        body: '这里有问题',
        replies: [{ id: 2, author: '乙', body: '我改一下' }],
      },
    ]);
  });

  it('同一行的评论合成一个图标，回复发给首条评论', () => {
    const threads = commentThreads(
      parseReviewComments(
        [
          { id: 1, body: '这里有问题', path: 'service/a.go', line: 17, user: { login: '甲' } },
          { id: 2, body: '我改一下', path: 'service/a.go', user: { login: '乙' }, in_reply_to_id: 1 },
          { id: 3, body: '整单说明', user: { login: '丙' } },
        ],
        'github',
      ),
    );
    expect(lineCommentViews(threads)).toEqual([
      {
        path: 'service/a.go',
        line: 17,
        replyTo: 1,
        comments: [
          { author: '甲', body: '这里有问题' },
          { author: '乙', body: '我改一下' },
        ],
      },
    ]);
  });

  it('评论列表和回复都使用 MR 全局编号', () => {
    expect(mergeRequestNotesUrl(github, 10)).toBe('https://api.github.com/repos/group/repo/pulls/10/comments?per_page=100');
    expect(replyNoteRequest({ repository: github, mergeRequestId: 10, noteId: 1, body: '同意' })).toEqual({
      url: 'https://api.github.com/repos/group/repo/pulls/10/comments/1/replies',
      body: { body: '同意' },
    });
    expect(mergeRequestNotesUrl(gongfeng, 10)).toBe(
      'https://github.com/api/v3/projects/group%2Frepo/merge_requests/10/notes?per_page=100&system=false&sort=created_asc',
    );
    expect(replyNoteRequest({ repository: gongfeng, mergeRequestId: 10, noteId: 1, body: '同意' })).toEqual({
      url: 'https://github.com/api/v3/projects/group%2Frepo/merge_requests/10/notes/1/replies',
      body: { body: '同意' },
    });
  });
});

import * as vscode from 'vscode';
import type { LineCommentView } from './mrComment';

export class EditorComments {
  private readonly controller: vscode.CommentController;
  private readonly threads: vscode.CommentThread[] = [];
  private readonly replyTargets = new Map<vscode.CommentThread, number>();
  private readonly placed = new Set<string>();
  private readonly locations = new Map<vscode.CommentThread, { path: string; line: number }>();
  private groups: LineCommentView[] = [];
  private groupSignature = '';

  constructor(allows: (document: vscode.TextDocument) => boolean) {
    this.controller = vscode.comments.createCommentController('redline', 'Redline');
    this.controller.options = { prompt: '回复', placeHolder: '写下评论' };
    this.controller.commentingRangeProvider = {
      provideCommentingRanges: (document) => {
        if (!allows(document) || document.lineCount < 1) {
          return [];
        }
        return [new vscode.Range(0, 0, document.lineCount - 1, 0)];
      },
    };
  }

  setGroups(groups: LineCommentView[]): void {
    const signature = groups
      .map(
        (group) =>
          `${group.path}\0${group.line}\0${group.replyTo}\0${group.comments.map((comment) => `${comment.author}\0${comment.body}`).join('\0')}`,
      )
      .join('\n');
    if (signature === this.groupSignature) {
      return;
    }
    this.groupSignature = signature;
    this.groups = groups;
    this.clearThreads();
  }

  ensure(documents: readonly { uri: vscode.Uri; path: string; lineCount: number }[]): void {
    for (const document of documents) {
      for (const group of this.groups) {
        if (document.path !== group.path || group.line < 1 || group.line > document.lineCount) {
          continue;
        }
        const key = `${document.uri.toString()}\0${group.line}`;
        if (this.placed.has(key)) {
          continue;
        }
        this.placed.add(key);
        const line = group.line - 1;
        const thread = this.controller.createCommentThread(
          document.uri,
          new vscode.Range(line, 0, line, 0),
          group.comments.map((comment) => ({
            body: comment.body,
            mode: vscode.CommentMode.Preview,
            author: { name: comment.author },
          })),
        );
        thread.collapsibleState = vscode.CommentThreadCollapsibleState.Collapsed;
        thread.canReply = true;
        this.replyTargets.set(thread, group.replyTo);
        this.locations.set(thread, { path: group.path, line: group.line });
        this.threads.push(thread);
      }
    }
  }

  expand(path: string, line: number): void {
    for (const thread of this.threads) {
      const location = this.locations.get(thread);
      if (location?.path === path && location.line === line) {
        thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
      }
    }
  }

  replyTarget(thread: vscode.CommentThread): number | undefined {
    return this.replyTargets.get(thread);
  }

  dispose(): void {
    this.clearThreads();
    this.controller.dispose();
  }

  private clearThreads(): void {
    for (const thread of this.threads) {
      thread.dispose();
    }
    this.threads.length = 0;
    this.replyTargets.clear();
    this.locations.clear();
    this.placed.clear();
  }
}

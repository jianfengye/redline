import * as vscode from 'vscode';
import type { CommentReply, CommentThread } from './mrComment';

export type CommentNode =
  | { kind: 'file'; path: string }
  | { kind: 'thread'; thread: CommentThread }
  | { kind: 'reply'; reply: CommentReply };

export class CommentPanel implements vscode.TreeDataProvider<CommentNode> {
  private readonly emitter = new vscode.EventEmitter<CommentNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private threads: CommentThread[] = [];
  private note = '设置评论 Token 后显示 MR 评论';
  private view: { message?: string } | undefined;

  attach(view: { message?: string }): void {
    this.view = view;
    this.publish();
  }

  show(threads: CommentThread[], message: string): void {
    this.threads = threads;
    this.note = message;
    this.publish();
    this.emitter.fire(undefined);
  }

  getTreeItem(element: CommentNode): vscode.TreeItem {
    if (element.kind === 'file') {
      const count = this.threads.filter((thread) => thread.path === element.path).length;
      const item = new vscode.TreeItem(element.path || '整单评论', vscode.TreeItemCollapsibleState.Expanded);
      item.description = `${count} 条`;
      item.iconPath = new vscode.ThemeIcon(element.path ? 'file' : 'comment-discussion');
      item.contextValue = 'mr-file';
      return item;
    }
    if (element.kind === 'reply') {
      const item = new vscode.TreeItem(element.reply.author, vscode.TreeItemCollapsibleState.None);
      item.description = oneLine(element.reply.body);
      item.tooltip = element.reply.body;
      item.iconPath = new vscode.ThemeIcon('comment');
      return item;
    }
    const item = new vscode.TreeItem(
      element.thread.author,
      element.thread.replies.length > 0 ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None,
    );
    item.description = element.thread.line > 0 ? `:${element.thread.line} ${oneLine(element.thread.body)}` : oneLine(element.thread.body);
    item.tooltip = threadText(element.thread);
    item.iconPath = new vscode.ThemeIcon('comment');
    if (element.thread.line > 0 && element.thread.path) {
      item.contextValue = 'mr-thread';
      item.command = {
        command: 'redline.revealComment',
        title: '打开评论',
        arguments: [element.thread.path, element.thread.line],
      };
    }
    return item;
  }

  getChildren(element?: CommentNode): CommentNode[] {
    if (element?.kind === 'file') {
      return this.threads.filter((thread) => thread.path === element.path).map((thread) => ({ kind: 'thread', thread }));
    }
    if (element?.kind === 'thread') {
      return element.thread.replies.map((reply) => ({ kind: 'reply', reply }));
    }
    if (element) {
      return [];
    }
    return filePaths(this.threads).map((path) => ({ kind: 'file', path }));
  }

  private publish(): void {
    if (this.view) {
      this.view.message = this.note;
    }
  }
}

function filePaths(threads: readonly CommentThread[]): string[] {
  return [...new Set(threads.map((thread) => thread.path))].sort((left, right) => {
    if (!left) {
      return 1;
    }
    if (!right) {
      return -1;
    }
    return left.localeCompare(right, 'zh-CN');
  });
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function threadText(thread: CommentThread): string {
  const replies = thread.replies.map((reply) => `${reply.author}：${reply.body}`);
  return [`${thread.author}：${thread.body}`, ...replies].join('\n');
}

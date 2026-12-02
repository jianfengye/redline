import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('vscode', () => ({
  EventEmitter: class {
    event = () => ({ dispose() {} });
    fire() {}
  },
  TreeItem: class {
    description?: string;
    iconPath?: unknown;
    command?: unknown;
    id?: string;
    contextValue?: string;
    resourceUri?: unknown;
    tooltip?: string;
    constructor(
      public label: string,
      public collapsibleState?: number,
    ) {}
  },
  TreeItemCollapsibleState: { None: 0, Expanded: 1 },
  ThemeIcon: class {
    constructor(public id: string) {}
  },
  Uri: { joinPath: (root: { fsPath: string }, path: string) => ({ fsPath: `${root.fsPath}/${path}` }) },
}));

import { ChangesTreeProvider, collectDirectories, type ReviewNode } from './ChangesTreeProvider';
import type { ReviewController } from './ReviewController';

function controller(files: ReviewController['files']): ReviewController {
  const repo = {
    id: 'repo',
    uri: { fsPath: '/repo', toString: () => 'repo' },
    name: 'repo',
    base: 'master',
    compare: 'hotfix',
    loading: false,
    error: undefined,
    files,
  };
  return {
    repos: [repo],
    error: undefined,
    visibleFilesFor: () => files,
    repoUri: () => repo.uri,
  } as unknown as ReviewController;
}

describe('变更树展开', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('按从外到内的顺序收集全部目录', () => {
    const provider = new ChangesTreeProvider(
      controller([
        { status: 'M', path: 'rpc/a.go' },
        { status: 'A', path: 'message/en-us/message.go' },
      ]),
    );
    provider.getChildren();
    expect(provider.directories().map((node) => (node.kind === 'dir' ? node.path : ''))).toEqual([
      'message',
      'message/en-us',
      'rpc',
    ]);
  });

  it('目录能回到父节点，根目录没有父节点', () => {
    const provider = new ChangesTreeProvider(controller([{ status: 'M', path: 'message/en-us/message.go' }]));
    provider.getChildren();
    const [outer, inner] = provider.directories();
    const repo = provider.getParent(outer);
    expect(repo?.kind).toBe('repo');
    expect(provider.getParent(repo!)).toBeUndefined();
    expect(provider.getParent(inner)).toBe(outer);
    const file = inner.kind === 'dir' ? inner.children[0] : undefined;
    expect(file && provider.getParent(file)).toBe(inner);
  });

  it('全部展开会更换目录标识，让已经折叠的目录重新打开', () => {
    const provider = new ChangesTreeProvider(controller([{ status: 'M', path: 'rpc/a.go' }]));
    provider.getChildren();
    const dir = provider.directories()[0];
    const before = provider.getTreeItem(dir).id;
    provider.expandAll();
    const after = provider.getTreeItem(dir);
    expect(after.id).not.toBe(before);
    expect(after.collapsibleState).toBe(1);
  });

  it('右键全部展开只重新打开当前仓库，其他仓库保持折叠', () => {
    const files = [{ status: 'M' as const, path: 'rpc/a.go' }];
    const repos = ['service-a', 'service-b'].map((name) => ({
      id: name,
      name,
      nested: true,
      base: 'main',
      compare: 'dev',
      loading: false,
      files,
    }));
    const provider = new ChangesTreeProvider({
      repos,
      error: undefined,
      hideUnchangedRepos: false,
      visibleFilesFor: (repo: { files: typeof files }) => repo.files,
      repoUri: () => undefined,
    } as unknown as ReviewController);
    const [first, second] = provider.getChildren();
    const firstDir = first.kind === 'repo' ? first.children[0] : undefined;
    const secondDir = second.kind === 'repo' ? second.children[0] : undefined;
    const beforeRepo = provider.getTreeItem(first).id;
    const beforeDir = provider.getTreeItem(firstDir!).id;
    const beforeOtherRepo = provider.getTreeItem(second).id;
    const beforeOther = provider.getTreeItem(secondDir!).id;
    provider.expandNode(first);
    expect(provider.getTreeItem(first).id).not.toBe(beforeRepo);
    expect(provider.getTreeItem(first).collapsibleState).toBe(1);
    expect(provider.getTreeItem(firstDir!).id).not.toBe(beforeDir);
    expect(provider.getTreeItem(firstDir!).collapsibleState).toBe(1);
    expect(provider.getTreeItem(second).id).toBe(beforeOtherRepo);
    expect(provider.getTreeItem(secondDir!).id).toBe(beforeOther);
  });

  it('默认展示没有差异的子仓库，打开过滤后才隐藏', () => {
    const source = {
      repos: [
        { id: 'a', name: 'service-a', nested: true, base: 'main', compare: 'dev', loading: false, files: [{ status: 'M', path: 'a.go' }] },
        { id: 'b', name: 'service-b', nested: true, base: 'main', compare: 'dev', loading: false, files: [] },
        { id: 'c', name: 'app', nested: false, base: 'main', compare: 'dev', loading: false, files: [] },
      ],
      error: undefined,
      hideUnchangedRepos: false,
      visibleFilesFor: (repo: { files: ReviewController['files'] } | undefined) => repo?.files ?? [],
      repoUri: () => undefined,
    };
    const names = (hide: boolean) =>
      new ChangesTreeProvider({ ...source, hideUnchangedRepos: hide } as unknown as ReviewController)
        .getChildren()
        .map((node) => (node.kind === 'repo' ? node.name : node.kind));
    expect(names(false)).toEqual(['service-a', 'service-b', 'app']);
    expect(names(true)).toEqual(['service-a', 'app']);
  });

  it('只显示勾选的仓库', () => {
    const source = {
      repos: [
        { id: 'a', name: 'service-a', nested: true, base: 'main', compare: 'dev', loading: false, files: [{ status: 'M', path: 'a.go' }] },
        { id: 'b', name: 'service-b', nested: true, base: 'main', compare: 'dev', loading: false, files: [{ status: 'M', path: 'b.go' }] },
        { id: 'c', name: 'app', nested: false, base: 'main', compare: 'dev', loading: false, files: [] },
      ],
      error: undefined,
      hideUnchangedRepos: false,
      visibleRepoIds: ['b', 'c'],
      visibleFilesFor: (repo: { files: ReviewController['files'] } | undefined) => repo?.files ?? [],
      repoUri: () => undefined,
    };
    const names = new ChangesTreeProvider(source as unknown as ReviewController)
      .getChildren()
      .map((node) => (node.kind === 'repo' ? node.name : node.kind));
    expect(names).toEqual(['service-b', 'app']);
  });

  it('没有目录时展开列表为空', () => {
    const nodes: ReviewNode[] = [{ kind: 'message', text: '两个分支没有差异' }];
    expect(collectDirectories(nodes)).toEqual([]);
  });
});

import { describe, expect, it } from 'vitest';
import { repoEntries, repoIsHidden, visibleRepoSelection } from './repoEntries';

describe('repoEntries', () => {
  it('根仓库和一层子仓库都列入，忽略名单里的目录不算', () => {
    expect(
      repoEntries({
        rootName: 'app',
        rootIsRepo: true,
        qualify: false,
        children: [
          { name: 'service-a', isRepo: true },
          { name: 'notes', isRepo: false },
          { name: 'node_modules', isRepo: true },
        ],
      }),
    ).toEqual([
      { name: 'app', relativePath: '' },
      { name: 'service-a', relativePath: 'service-a' },
    ]);
  });

  it('多个工作区根时用根名称区分同名子仓库', () => {
    expect(
      repoEntries({
        rootName: 'app',
        rootIsRepo: false,
        qualify: true,
        children: [{ name: 'service', isRepo: true }],
      }),
    ).toEqual([{ name: 'app/service', relativePath: 'service' }]);
  });

  it('子目录和根同名时加上根名称', () => {
    expect(
      repoEntries({
        rootName: 'app',
        rootIsRepo: true,
        qualify: false,
        children: [{ name: 'app', isRepo: true }],
      }),
    ).toEqual([
      { name: 'app', relativePath: '' },
      { name: 'app/app', relativePath: 'app' },
    ]);
  });
});

describe('仓库显示范围', () => {
  const repo = {
    id: 'a',
    nested: true,
    loading: false,
    base: 'main',
    compare: 'dev',
    files: [{ path: 'a.go' }],
  };

  it('没有选择时全部仓库都显示', () => {
    expect(visibleRepoSelection(undefined, ['a', 'b'])).toBeUndefined();
    expect(visibleRepoSelection(['a', 'b'], ['a', 'b'])).toBeUndefined();
    expect(repoIsHidden(repo, { hideUnchanged: false, knownIds: ['a', 'b'] })).toBe(false);
  });

  it('只显示勾选的仓库，未勾选的隐藏', () => {
    expect(repoIsHidden(repo, { hideUnchanged: false, visibleRepoIds: ['b'], knownIds: ['a', 'b'] })).toBe(true);
    expect(repoIsHidden({ ...repo, id: 'b' }, { hideUnchanged: false, visibleRepoIds: ['b'], knownIds: ['a', 'b'] })).toBe(false);
  });

  it('勾选范围仍然遵守隐藏无差异仓库', () => {
    const empty = { ...repo, files: [] };
    expect(repoIsHidden(empty, { hideUnchanged: true, visibleRepoIds: ['a'], knownIds: ['a', 'b'] })).toBe(true);
  });

  it('本地差异为空的子仓库也可以被隐藏', () => {
    const empty = { ...repo, files: [], localDiff: true, base: '', compare: '' };
    expect(repoIsHidden(empty, { hideUnchanged: true, knownIds: ['a'] })).toBe(true);
    expect(repoIsHidden({ ...empty, files: [{ path: 'a.go' }] }, { hideUnchanged: true, knownIds: ['a'] })).toBe(false);
  });
});

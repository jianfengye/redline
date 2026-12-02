export const skippedRepoDirs = new Set([
  '.git',
  '.cache',
  '.idea',
  '.vscode',
  'build',
  'dist',
  'node_modules',
  'vendor',
  'venv',
  '.venv',
]);

export interface RepoChild {
  name: string;
  isRepo: boolean;
}

export interface RepoEntry {
  name: string;
  relativePath: string;
}

export function visibleRepoSelection(
  selected: readonly string[] | undefined,
  knownIds: readonly string[],
): ReadonlySet<string> | undefined {
  if (!selected || selected.length === 0) {
    return undefined;
  }
  const known = new Set(knownIds);
  const kept = selected.filter((id) => known.has(id));
  if (kept.length === 0 || kept.length === known.size) {
    return undefined;
  }
  return new Set(kept);
}

export function repoIsHidden(
  repo: {
    id: string;
    nested?: boolean;
    loading: boolean;
    error?: string;
    base: string;
    compare: string;
    files: { path: string }[];
  },
  options: { hideUnchanged: boolean; visibleRepoIds?: readonly string[]; knownIds: readonly string[] },
): boolean {
  const selected = visibleRepoSelection(options.visibleRepoIds, options.knownIds);
  if (selected && !selected.has(repo.id)) {
    return true;
  }
  return repoHasNothingToShow(repo, options.hideUnchanged);
}

export function repoHasNothingToShow(
  repo: {
    nested?: boolean;
    loading: boolean;
    error?: string;
    base: string;
    compare: string;
    localDiff?: boolean;
    files: { path: string }[];
  },
  hideUnchanged: boolean,
): boolean {
  const comparable = repo.localDiff || (Boolean(repo.base) && Boolean(repo.compare));
  return hideUnchanged && Boolean(repo.nested) && !repo.loading && !repo.error && comparable && repo.files.length === 0;
}

export function repoEntries(input: {
  rootName: string;
  rootIsRepo: boolean;
  children: readonly RepoChild[];
  qualify: boolean;
}): RepoEntry[] {
  const entries: RepoEntry[] = [];
  if (input.rootIsRepo) {
    entries.push({ name: input.rootName, relativePath: '' });
  }
  for (const child of input.children) {
    if (!child.isRepo || skippedRepoDirs.has(child.name)) {
      continue;
    }
    const collided = input.rootIsRepo && child.name === input.rootName;
    entries.push({
      name: input.qualify || collided ? `${input.rootName}/${child.name}` : child.name,
      relativePath: child.name,
    });
  }
  return entries;
}

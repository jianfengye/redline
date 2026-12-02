const forbiddenBranchCharacters = /[\u0000-\u001f\u007f ~^:?*[\\]/;

export function isSafeBranchName(name: string): boolean {
  if (!name || name.length > 250) {
    return false;
  }
  if (
    name.startsWith('-') ||
    name.startsWith('/') ||
    name.startsWith('.') ||
    name.endsWith('/') ||
    name.endsWith('.') ||
    name.endsWith('.lock')
  ) {
    return false;
  }
  if (name.includes('..') || name.includes('@{') || name.includes('//')) {
    return false;
  }
  return !forbiddenBranchCharacters.test(name);
}

export interface BranchChoice {
  name: string;
  remoteRef?: string;
}

export function splitRemoteBranch(remoteRef: string): { remote: string; branch: string } | undefined {
  const slashIndex = remoteRef.indexOf('/');
  if (slashIndex <= 0 || slashIndex === remoteRef.length - 1) {
    return undefined;
  }
  const remote = remoteRef.slice(0, slashIndex);
  const branch = remoteRef.slice(slashIndex + 1);
  if (branch === 'HEAD' || !isSafeBranchName(remote) || !isSafeBranchName(branch) || !isSafeBranchName(remoteRef)) {
    return undefined;
  }
  return { remote, branch };
}

export function branchChoices(
  local: readonly string[],
  remoteRefs: readonly { name: string; symbolic: boolean }[],
): BranchChoice[] {
  const choices: BranchChoice[] = local.filter((name) => isSafeBranchName(name)).map((name) => ({ name }));
  const used = new Set(choices.map((choice) => choice.name));
  const remotes = remoteRefs
    .filter((ref) => !ref.symbolic)
    .map((ref) => ({ remoteRef: ref.name, parts: splitRemoteBranch(ref.name) }))
    .filter((ref): ref is { remoteRef: string; parts: { remote: string; branch: string } } => ref.parts !== undefined)
    .sort((left, right) => left.remoteRef.localeCompare(right.remoteRef, 'en'));
  for (const remote of remotes) {
    let name = remote.parts.branch;
    if (used.has(name)) {
      if (local.includes(name)) {
        continue;
      }
      name = remote.remoteRef;
    }
    if (used.has(name) || !isSafeBranchName(name)) {
      continue;
    }
    used.add(name);
    choices.push({ name, remoteRef: remote.remoteRef });
  }
  return choices;
}

export function pickDefaultBranches(
  branches: string[],
  current: string | null,
): { base: string; compare: string } {
  if (branches.length === 0) {
    return { base: '', compare: '' };
  }
  const compare = current && branches.includes(current) ? current : branches[0];
  const base = ['main', 'master'].find((name) => branches.includes(name)) ?? branches[0];
  return { base, compare };
}

import * as vscode from 'vscode';
import { repoEntries, skippedRepoDirs, type RepoEntry } from './repoEntries';

export interface DiscoveredRepo {
  uri: vscode.Uri;
  name: string;
  nested: boolean;
}

export async function discoverWorkspaceRepos(
  folders: readonly { uri: vscode.Uri; name: string }[],
): Promise<DiscoveredRepo[]> {
  const qualify = folders.length > 1;
  const found: DiscoveredRepo[] = [];
  for (const folder of folders) {
    const rootIsRepo = await hasGit(folder.uri);
    const children = [];
    for (const [name, type] of await readChildren(folder.uri)) {
      if ((type & vscode.FileType.Directory) === 0 || skippedRepoDirs.has(name)) {
        continue;
      }
      const uri = vscode.Uri.joinPath(folder.uri, name);
      if (await hasGit(uri)) {
        children.push({ name, isRepo: true });
      }
    }
    for (const entry of repoEntries({ rootName: folder.name, rootIsRepo, children, qualify })) {
      found.push({ uri: entryUri(folder.uri, entry), name: entry.name, nested: entry.relativePath !== '' });
    }
  }
  return found;
}

function entryUri(root: vscode.Uri, entry: RepoEntry): vscode.Uri {
  return entry.relativePath ? vscode.Uri.joinPath(root, entry.relativePath) : root;
}

async function readChildren(uri: vscode.Uri): Promise<[string, vscode.FileType][]> {
  try {
    return await vscode.workspace.fs.readDirectory(uri);
  } catch {
    return [];
  }
}

async function hasGit(uri: vscode.Uri): Promise<boolean> {
  try {
    await vscode.workspace.fs.stat(vscode.Uri.joinPath(uri, '.git'));
    return true;
  } catch {
    return false;
  }
}

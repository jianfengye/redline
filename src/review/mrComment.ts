import { workspaceRelativePath } from '../editor/openTarget';

export type ReviewHost = 'github' | 'gongfeng';

export interface ReviewRepository {
  host: string;
  project: string;
  kind: ReviewHost;
}

export function reviewHostLabel(kind: ReviewHost): string {
  return kind === 'github' ? 'GitHub' : '工蜂';
}

export interface CommentReply {
  id: number;
  author: string;
  body: string;
}

export interface CommentThread {
  id: number;
  path: string;
  line: number;
  author: string;
  body: string;
  replies: CommentReply[];
}

export interface ReviewComment {
  id: number;
  parentId?: number;
  body: string;
  author: string;
  path?: string;
  line?: number;
  system: boolean;
}
export interface MergeRequestCandidate {
  id: number;
  iid: number;
  title: string;
  sourceBranch: string;
  targetBranch: string;
  commitId: string;
}

export interface MergeRequestLink {
  repository: ReviewRepository;
  iid: number;
}

export type MergeRequestMatch =
  | { type: 'none' }
  | { type: 'chosen'; request: MergeRequestCandidate }
  | { type: 'choose'; requests: MergeRequestCandidate[] };

const mergeRequestLinkPattern =
  /https?:\/\/(?:(git\.woa\.com|github\.com)\/([A-Za-z0-9_.-]+(?:\/(?!-\/)[A-Za-z0-9_.-]+)+)(?:\/-)?\/merge_requests\/|(?:www\.)?(github\.com)\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/)(\d+)/gi;

export function parseMergeRequestLinks(text: string): MergeRequestLink[] {
  const links: MergeRequestLink[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(mergeRequestLinkPattern)) {
    const host = match[1] ?? match[3] ?? '';
    const rawProject = match[2] ?? match[4] ?? '';
    const iid = Number(match[5]);
    const repository = normalizeProject(host, rawProject);
    if (!repository || !Number.isInteger(iid) || iid < 1) {
      continue;
    }
    const key = `${repository.kind}\0${repository.project.toLowerCase()}\0${iid}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    links.push({ repository, iid });
  }
  return links;
}

export function mergeRequestByIidUrl(repository: ReviewRepository, iid: number): string {
  if (repository.kind === 'gongfeng') {
    const url = new URL(`https://${repository.host}/api/v3/projects/${encodeURIComponent(repository.project)}/merge_requests`);
    url.searchParams.set('iid', String(iid));
    return url.toString();
  }
  return `https://api.github.com/repos/${repository.project}/pulls/${iid}`;
}

export function parseMergeRequestByIid(payload: unknown, kind: ReviewHost, expectedIid: number): MergeRequestCandidate | undefined {
  if (kind === 'github') {
    if (!isRecord(payload)) {
      return undefined;
    }
    const number = numberField(payload.number);
    const title = typeof payload.title === 'string' ? payload.title : '';
    const head = isRecord(payload.head) ? payload.head : undefined;
    const base = isRecord(payload.base) ? payload.base : undefined;
    const sourceBranch = head && typeof head.ref === 'string' ? head.ref : '';
    const targetBranch = base && typeof base.ref === 'string' ? base.ref : '';
    const commitId = head && typeof head.sha === 'string' ? head.sha : '';
    if (number !== expectedIid || !sourceBranch || !targetBranch) {
      return undefined;
    }
    return { id: number, iid: number, title, sourceBranch, targetBranch, commitId };
  }
  const items = Array.isArray(payload) ? arrayOf(payload) : isRecord(payload) ? [payload] : [];
  for (const item of items) {
    const id = numberField(item.id);
    const iid = numberField(item.iid);
    const title = typeof item.title === 'string' ? item.title : '';
    const sourceBranch = typeof item.source_branch === 'string' ? item.source_branch : '';
    const targetBranch = typeof item.target_branch === 'string' ? item.target_branch : '';
    if (id === undefined || iid !== expectedIid || !sourceBranch || !targetBranch) {
      continue;
    }
    return { id, iid, title, sourceBranch, targetBranch, commitId: '' };
  }
  return undefined;
}

export function matchRepoForMergeRequest<T extends { folderName: string; remote?: ReviewRepository }>(
  target: ReviewRepository,
  candidates: readonly T[],
): T | undefined {
  const targetProject = target.project.toLowerCase();
  const byRemote = candidates.find(
    (item) => item.remote?.kind === target.kind && item.remote.project.toLowerCase() === targetProject,
  );
  if (byRemote) {
    return byRemote;
  }
  const repoLeaf = targetProject.split('/').pop() ?? '';
  const withoutRemote = candidates.filter((item) => !item.remote && item.folderName.toLowerCase() === repoLeaf);
  return withoutRemote.length === 1 ? withoutRemote[0] : undefined;
}

export function parseReviewRemote(remoteUrl: string): ReviewRepository | undefined {
  const trimmed = remoteUrl.trim();
  const ssh = /^git@([^:]+):(.+)$/.exec(trimmed);
  if (ssh) {
    return normalizeProject(ssh[1], ssh[2]);
  }
  const sshUrl = /^ssh:\/\/(?:[^@]+@)?([^/]+)\/(.+)$/.exec(trimmed);
  if (sshUrl) {
    return normalizeProject(sshUrl[1], sshUrl[2]);
  }
  try {
    const parsed = new URL(trimmed);
    return normalizeProject(parsed.host, parsed.pathname.replace(/^\/+/, ''));
  } catch {
    return undefined;
  }
}

export function commentSelection(selection: {
  startLine: number;
  startCharacter: number;
  endLine: number;
  endCharacter: number;
}): { start: number; end: number } {
  const start = selection.startLine + 1;
  let end = selection.endLine + 1;
  if (selection.endCharacter === 0 && end > start) {
    end -= 1;
  }
  return { start, end: Math.max(start, end) };
}

export function commentBody(text: string, start: number, end: number): string {
  const body = text.trim();
  return start === end ? body : `第 ${start}–${end} 行\n${body}`;
}

export function commentFilePath(input: {
  scheme: string;
  authority: string;
  path: string;
  root?: string;
  fsPath?: string;
}): string | undefined {
  if (input.scheme === 'reviewer') {
    if (input.authority !== 'compare') {
      return undefined;
    }
    return input.path.replace(/^\/+/, '');
  }
  if (input.scheme !== 'file' || !input.root || !input.fsPath) {
    return undefined;
  }
  return workspaceRelativePath(input.root, input.fsPath);
}

export function parseMergeRequestList(payload: unknown, kind: ReviewHost): MergeRequestCandidate[] {
  return kind === 'github' ? parseGitHubMergeRequests(payload) : parseGongfengMergeRequests(payload);
}

export function matchMergeRequest(
  requests: readonly MergeRequestCandidate[],
  source: string,
  target: string,
  rememberedId?: number,
): MergeRequestMatch {
  const matches = requests.filter((request) => request.sourceBranch === source && request.targetBranch === target);
  const remembered = matches.find((request) => request.id === rememberedId);
  if (remembered) {
    return { type: 'chosen', request: remembered };
  }
  if (matches.length === 1) {
    return { type: 'chosen', request: matches[0] };
  }
  if (matches.length === 0) {
    return { type: 'none' };
  }
  return { type: 'choose', requests: matches };
}

export function openMergeRequestsUrl(repository: ReviewRepository, source: string, target: string): string {
  if (repository.kind === 'gongfeng') {
    const url = new URL(`https://${repository.host}/api/v3/projects/${encodeURIComponent(repository.project)}/merge_requests`);
    url.searchParams.set('source_branch', source);
    url.searchParams.set('target_branch', target);
    url.searchParams.set('state', 'opened');
    url.searchParams.set('per_page', '100');
    return url.toString();
  }
  const owner = repository.project.split('/')[0] ?? '';
  const url = new URL(`https://api.github.com/repos/${repository.project}/pulls`);
  url.searchParams.set('state', 'open');
  url.searchParams.set('base', target);
  url.searchParams.set('head', `${owner}:${source}`);
  url.searchParams.set('per_page', '100');
  return url.toString();
}

export function lineNoteRequest(input: {
  repository: ReviewRepository;
  mergeRequestId: number;
  commitId: string;
  path: string;
  line: number;
  body: string;
}): { url: string; body: Record<string, unknown> } {
  if (input.repository.kind === 'gongfeng') {
    return {
      url: `https://${input.repository.host}/api/v3/projects/${encodeURIComponent(input.repository.project)}/merge_requests/${input.mergeRequestId}/notes`,
      body: {
        body: input.body,
        path: input.path,
        line: input.line,
        line_type: 'new',
      },
    };
  }
  return {
    url: `https://api.github.com/repos/${input.repository.project}/pulls/${input.mergeRequestId}/comments`,
    body: {
      body: input.body,
      commit_id: input.commitId,
      path: input.path,
      line: input.line,
      side: 'RIGHT',
    },
  };
}

export function mergeRequestWebUrl(repository: ReviewRepository, iid: number): string {
  if (repository.kind === 'gongfeng') {
    return `https://${repository.host}/${repository.project}/-/merge_requests/${iid}`;
  }
  return `https://${repository.host}/${repository.project}/pull/${iid}`;
}

export function mergeRequestNotesUrl(repository: ReviewRepository, mergeRequestId: number): string {
  if (repository.kind === 'gongfeng') {
    const url = new URL(
      `https://${repository.host}/api/v3/projects/${encodeURIComponent(repository.project)}/merge_requests/${mergeRequestId}/notes`,
    );
    url.searchParams.set('per_page', '100');
    url.searchParams.set('system', 'false');
    url.searchParams.set('sort', 'created_asc');
    return url.toString();
  }
  const url = new URL(`https://api.github.com/repos/${repository.project}/pulls/${mergeRequestId}/comments`);
  url.searchParams.set('per_page', '100');
  return url.toString();
}

export function replyNoteRequest(input: {
  repository: ReviewRepository;
  mergeRequestId: number;
  noteId: number;
  body: string;
}): { url: string; body: { body: string } } {
  if (input.repository.kind === 'gongfeng') {
    return {
      url: `https://${input.repository.host}/api/v3/projects/${encodeURIComponent(input.repository.project)}/merge_requests/${input.mergeRequestId}/notes/${input.noteId}/replies`,
      body: { body: input.body },
    };
  }
  return {
    url: `https://api.github.com/repos/${input.repository.project}/pulls/${input.mergeRequestId}/comments/${input.noteId}/replies`,
    body: { body: input.body },
  };
}

export function parseReviewComments(payload: unknown, kind: ReviewHost): ReviewComment[] {
  return kind === 'github' ? parseGitHubComments(payload) : parseGongfengComments(payload);
}

export interface LineCommentView {
  path: string;
  line: number;
  replyTo: number;
  comments: { author: string; body: string }[];
}

export interface CommentCardSection {
  author: string;
  range?: string;
  text: string;
}

export function commentCardSections(comments: readonly { author: string; body: string }[]): CommentCardSection[] {
  return comments.map((comment) => {
    const match = /^第\s*(\d+)\s*[–-]\s*(\d+)\s*行(?:\n|\s+)/.exec(comment.body);
    if (!match) {
      return { author: comment.author, text: comment.body.trim() };
    }
    return {
      author: comment.author,
      range: `第 ${match[1]}–${match[2]} 行`,
      text: comment.body.slice(match[0].length).trim(),
    };
  });
}

export function lineCommentViews(threads: readonly CommentThread[]): LineCommentView[] {
  const groups = new Map<string, LineCommentView>();
  for (const thread of threads) {
    if (!thread.path || thread.line < 1) {
      continue;
    }
    const key = `${thread.path}\0${thread.line}`;
    let group = groups.get(key);
    if (!group) {
      group = { path: thread.path, line: thread.line, replyTo: thread.id, comments: [] };
      groups.set(key, group);
    }
    group.comments.push({ author: thread.author, body: thread.body }, ...thread.replies.map((reply) => ({ author: reply.author, body: reply.body })));
  }
  return [...groups.values()];
}

export function commentThreads(comments: readonly ReviewComment[]): CommentThread[] {
  const roots = new Map<number, CommentThread>();
  const replies: ReviewComment[] = [];
  for (const comment of comments) {
    if (comment.system) {
      continue;
    }
    if (comment.parentId !== undefined) {
      replies.push(comment);
      continue;
    }
    roots.set(comment.id, {
      id: comment.id,
      path: comment.path ?? '',
      line: comment.line ?? 0,
      author: comment.author,
      body: comment.body,
      replies: [],
    });
  }
  for (const reply of replies) {
    const parent = reply.parentId === undefined ? undefined : roots.get(reply.parentId);
    if (!parent) {
      continue;
    }
    parent.replies.push({ id: reply.id, author: reply.author, body: reply.body });
  }
  return [...roots.values()];
}

export async function reviewRequest(
  fetchImpl: typeof fetch,
  input: { kind: ReviewHost; method: 'GET' | 'POST'; url: string; token: string; body?: unknown },
): Promise<unknown> {
  const response = await fetchImpl(input.url, {
    method: input.method,
    headers: requestHeaders(input.kind, input.token, input.body !== undefined),
    body: input.body === undefined ? undefined : JSON.stringify(input.body),
  });
  const text = await response.text();
  const payload = parseJson(text);
  if (!response.ok) {
    throw new Error(reviewErrorMessage(input.kind, response.status, payload));
  }
  return payload;
}

export function reviewErrorMessage(kind: ReviewHost, status: number, payload: unknown): string {
  const label = reviewHostLabel(kind);
  if (status === 401 || status === 403) {
    return `${label} Token 无效或没有评论权限，请重新设置`;
  }
  const message = isRecord(payload) && typeof payload.message === 'string' ? payload.message : '';
  return message ? `${label} 请求失败：${message}` : `${label} 请求失败（${status}）`;
}

function parseJson(text: string): unknown {
  if (!text) {
    return undefined;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function normalizeProject(host: string, path: string): ReviewRepository | undefined {
  const project = path.replace(/\.git$/, '').replace(/\/+$/, '');
  const normalizedHost = host.toLowerCase() === 'www.github.com' ? 'github.com' : host.toLowerCase();
  const segments = project.split('/');
  if (!project || segments.includes('..') || segments.some((segment) => segment.length === 0)) {
    return undefined;
  }
  if (normalizedHost === 'github.com') {
    return segments.length === 2 ? { host: 'github.com', project, kind: 'github' } : undefined;
  }
  if (normalizedHost === 'git.woa.com') {
    return { host: normalizedHost, project, kind: 'gongfeng' };
  }
  return undefined;
}

function parseGitHubMergeRequests(payload: unknown): MergeRequestCandidate[] {
  const requests: MergeRequestCandidate[] = [];
  for (const item of arrayOf(payload)) {
    const state = typeof item.state === 'string' ? item.state : 'open';
    if (state !== 'open') {
      continue;
    }
    const number = numberField(item.number);
    const title = typeof item.title === 'string' ? item.title : '';
    const head = isRecord(item.head) ? item.head : undefined;
    const base = isRecord(item.base) ? item.base : undefined;
    const sourceBranch = head && typeof head.ref === 'string' ? head.ref : '';
    const targetBranch = base && typeof base.ref === 'string' ? base.ref : '';
    const commitId = head && typeof head.sha === 'string' ? head.sha : '';
    if (number === undefined || !sourceBranch || !targetBranch || !commitId) {
      continue;
    }
    requests.push({ id: number, iid: number, title, sourceBranch, targetBranch, commitId });
  }
  return requests;
}

function parseGongfengMergeRequests(payload: unknown): MergeRequestCandidate[] {
  const requests: MergeRequestCandidate[] = [];
  for (const item of arrayOf(payload)) {
    const state = typeof item.state === 'string' ? item.state : 'opened';
    if (state !== 'opened' && state !== 'reopened') {
      continue;
    }
    const id = numberField(item.id);
    const iid = numberField(item.iid);
    const title = typeof item.title === 'string' ? item.title : '';
    const sourceBranch = typeof item.source_branch === 'string' ? item.source_branch : '';
    const targetBranch = typeof item.target_branch === 'string' ? item.target_branch : '';
    if (id === undefined || iid === undefined || !sourceBranch || !targetBranch) {
      continue;
    }
    requests.push({ id, iid, title, sourceBranch, targetBranch, commitId: '' });
  }
  return requests;
}

function parseGitHubComments(payload: unknown): ReviewComment[] {
  const comments: ReviewComment[] = [];
  for (const item of arrayOf(payload)) {
    const id = numberField(item.id);
    if (id === undefined) {
      continue;
    }
    const line = numberField(item.line) ?? numberField(item.original_line);
    const path = stringField(item.path);
    comments.push({
      id,
      ...(numberField(item.in_reply_to_id) !== undefined ? { parentId: numberField(item.in_reply_to_id) } : {}),
      body: typeof item.body === 'string' ? item.body : '',
      author: authorName(item.user),
      ...(path ? { path } : {}),
      ...(line !== undefined ? { line } : {}),
      system: false,
    });
  }
  return comments;
}

function parseGongfengComments(payload: unknown): ReviewComment[] {
  const comments: ReviewComment[] = [];
  for (const item of arrayOf(payload)) {
    const id = numberField(item.id);
    if (id === undefined) {
      continue;
    }
    const position = notePosition(item.note_position);
    const path = position.path || stringField(item.file_path);
    comments.push({
      id,
      ...(numberField(item.parent_id) !== undefined ? { parentId: numberField(item.parent_id) } : {}),
      body: typeof item.body === 'string' ? item.body : '',
      author: authorName(item.author),
      ...(path ? { path } : {}),
      ...(position.line !== undefined ? { line: position.line } : {}),
      system: item.system === true,
    });
  }
  return comments;
}

function arrayOf(payload: unknown): Record<string, unknown>[] {
  if (!Array.isArray(payload)) {
    return [];
  }
  return payload.filter(isRecord);
}

function requestHeaders(kind: ReviewHost, token: string, hasBody: boolean): Record<string, string> {
  const headers: Record<string, string> =
    kind === 'github'
      ? {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'redline',
          'X-GitHub-Api-Version': '2022-11-28',
        }
      : {
          'PRIVATE-TOKEN': token,
          Accept: 'application/json',
        };
  if (hasBody) {
    headers['Content-Type'] = 'application/json';
  }
  return headers;
}

function notePosition(value: unknown): { path?: string; line?: number } {
  if (!isRecord(value)) {
    return {};
  }
  const latest = isRecord(value.latest_position) ? value.latest_position : undefined;
  const origin = isRecord(value.origin_position) ? value.origin_position : undefined;
  const position = latest ?? origin;
  if (!position) {
    return {};
  }
  const line = numberField(position.right_line_num);
  const path = stringField(position.new_path);
  return {
    ...(path ? { path } : {}),
    ...(line !== undefined ? { line } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function numberField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) ? value : undefined;
}

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

function authorName(value: unknown): string {
  if (!isRecord(value)) {
    return '未知';
  }
  return stringField(value.login) ?? stringField(value.name) ?? stringField(value.username) ?? '未知';
}

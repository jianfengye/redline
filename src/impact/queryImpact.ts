import * as vscode from 'vscode';
import { enclosingFunction, type SymbolSpan } from './enclosingFunction';
import { isGeneratedOrMockCaller, isTestSymbol } from './testSymbol';
import { walkImpact, type CallNode, type ImpactSummary } from './walkImpact';

const functionKinds = new Set<vscode.SymbolKind>([
  vscode.SymbolKind.Function,
  vscode.SymbolKind.Method,
  vscode.SymbolKind.Constructor,
]);

const maxFallbackReferenceLocations = 30;

interface RememberedItem {
  item?: vscode.CallHierarchyItem;
  uri: vscode.Uri;
  selectionPosition: vscode.Position;
}

export async function queryImpact(uri: vscode.Uri, line: number): Promise<ImpactSummary> {
  await ensureDocumentOpened(uri);
  const symbolCache = new Map<string, SymbolSpan[]>();
  const pos = await functionNamePosition(uri, line, symbolCache);

  const prepared = await vscode.commands.executeCommand<vscode.CallHierarchyItem | vscode.CallHierarchyItem[]>(
    'vscode.prepareCallHierarchy',
    uri,
    pos,
  );
  const items = Array.isArray(prepared) ? prepared : prepared ? [prepared] : [];
  const item = pickFunction(items, line);

  const itemsByKey = new Map<string, RememberedItem>();
  let target: CallNode;

  if (item) {
    target = rememberHierarchyItem(item, itemsByKey);
  } else {
    const fallbackSpan = await findEnclosingSpan(uri, line, symbolCache);
    if (!fallbackSpan) {
      throw new Error('这一行没有对应的函数，或语言服务还没准备好');
    }
    target = rememberSpanNode(uri, fallbackSpan, itemsByKey);
  }

  return walkImpact(target, async (node) => {
    const source = itemsByKey.get(node.key);
    if (!source) {
      return [];
    }

    if (source.item) {
      const calls = await vscode.commands.executeCommand<vscode.CallHierarchyIncomingCall[]>(
        'vscode.provideIncomingCalls',
        source.item,
      );
      const direct = (calls ?? [])
        .filter((call) => !isGeneratedOrMockCaller(call.from.name, uriPath(call.from.uri)))
        .map((call) => rememberHierarchyItem(call.from, itemsByKey));

      const nonTestDirect = direct.filter((caller) => !isTestSymbol(caller.name, caller.path));
      if (nonTestDirect.length > 0) {
        return direct;
      }

      const fallback = await findFallbackCallers(node, source, itemsByKey, symbolCache);
      return fallback.length > 0 ? fallback : direct;
    }

    return findFallbackCallers(node, source, itemsByKey, symbolCache);
  });
}

async function findFallbackCallers(
  node: CallNode,
  source: RememberedItem,
  itemsByKey: Map<string, RememberedItem>,
  symbolCache: Map<string, SymbolSpan[]>,
): Promise<CallNode[]> {
  const candidateTargets: { uri: vscode.Uri; pos: vscode.Position }[] = [
    { uri: source.uri, pos: source.selectionPosition },
  ];

  try {
    const impls = await vscode.commands.executeCommand<(vscode.Location | vscode.LocationLink)[]>(
      'vscode.executeImplementationProvider',
      source.uri,
      source.selectionPosition,
    );
    for (const raw of impls ?? []) {
      const loc = normalizeLocation(raw);
      if (!loc) {
        continue;
      }
      const p = uriPath(loc.uri);
      if (isGeneratedOrMockCaller('', p) || isTestSymbol('', p)) {
        continue;
      }
      if (loc.uri.toString() === source.uri.toString() && loc.range.start.line === source.selectionPosition.line) {
        continue;
      }
      candidateTargets.push({ uri: loc.uri, pos: loc.range.start });
    }
  } catch {
    // 语言服务不支持 implementation provider 时忽略。
  }

  const refLocations: vscode.Location[] = [];
  const seenLocKeys = new Set<string>();

  for (const target of candidateTargets) {
    // 对接口方法先尝试标准 CallHierarchy incomingCalls
    if (target.uri.toString() !== source.uri.toString() || target.pos.line !== source.selectionPosition.line) {
      try {
        await ensureDocumentOpened(target.uri);
        const ifaceItemsRaw = await vscode.commands.executeCommand<
          vscode.CallHierarchyItem | vscode.CallHierarchyItem[]
        >('vscode.prepareCallHierarchy', target.uri, target.pos);
        const ifaceItems = Array.isArray(ifaceItemsRaw) ? ifaceItemsRaw : ifaceItemsRaw ? [ifaceItemsRaw] : [];
        for (const ifaceItem of ifaceItems) {
          const incoming = await vscode.commands.executeCommand<vscode.CallHierarchyIncomingCall[]>(
            'vscode.provideIncomingCalls',
            ifaceItem,
          );
          for (const call of incoming ?? []) {
            const p = uriPath(call.from.uri);
            if (!isGeneratedOrMockCaller(call.from.name, p) && !isTestSymbol(call.from.name, p)) {
              const callerNode = rememberHierarchyItem(call.from, itemsByKey);
              if (callerNode.key !== node.key) {
                seenLocKeys.add(callerNode.key);
              }
            }
          }
        }
      } catch {
        // 忽略接口 CallHierarchy 异常，继续走 Reference 兜底。
      }
    }

    try {
      const refs = await vscode.commands.executeCommand<vscode.Location[]>(
        'vscode.executeReferenceProvider',
        target.uri,
        target.pos,
      );
      for (const ref of refs ?? []) {
        const p = uriPath(ref.uri);
        if (isGeneratedOrMockCaller('', p) || isTestSymbol('', p)) {
          continue;
        }
        const refLine1 = ref.range.start.line + 1;
        // 排除函数自身声明行
        if (ref.uri.toString() === source.uri.toString() && refLine1 === node.line) {
          continue;
        }
        if (ref.uri.toString() === target.uri.toString() && ref.range.start.line === target.pos.line) {
          continue;
        }
        const locKey = `${ref.uri.toString()}#${ref.range.start.line}`;
        if (!seenLocKeys.has(locKey)) {
          seenLocKeys.add(locKey);
          refLocations.push(ref);
        }
      }
    } catch {
      // 语言服务不支持 reference provider 时忽略。
    }
  }

  const callersByKey = new Map<string, CallNode>();
  // 先收集通过接口 incomingCalls 直接拿到的节点
  for (const [k, remembered] of itemsByKey) {
    if (seenLocKeys.has(k) && remembered.item && k !== node.key) {
      callersByKey.set(k, toNode(remembered.item));
    }
  }

  for (const ref of refLocations.slice(0, maxFallbackReferenceLocations)) {
    const refLine1 = ref.range.start.line + 1;
    const enclosing = await findEnclosingSpan(ref.uri, refLine1, symbolCache);
    if (!enclosing) {
      continue;
    }
    if (isTestSymbol(enclosing.name, uriPath(ref.uri)) || isGeneratedOrMockCaller(enclosing.name, uriPath(ref.uri))) {
      continue;
    }
    // 排除递归自调用
    if (ref.uri.toString() === source.uri.toString() && enclosing.selectionLine === node.line) {
      continue;
    }

    const selPos = new vscode.Position(enclosing.selectionLine - 1, enclosing.selectionCharacter);
    let callerNode: CallNode | undefined;
    try {
      const preparedCaller = await vscode.commands.executeCommand<
        vscode.CallHierarchyItem | vscode.CallHierarchyItem[]
      >('vscode.prepareCallHierarchy', ref.uri, selPos);
      const list = Array.isArray(preparedCaller) ? preparedCaller : preparedCaller ? [preparedCaller] : [];
      const picked = pickFunction(list, enclosing.selectionLine);
      if (picked) {
        callerNode = rememberHierarchyItem(picked, itemsByKey);
      }
    } catch {
      callerNode = undefined;
    }
    callerNode ??= rememberSpanNode(ref.uri, enclosing, itemsByKey);
    if (callerNode.key !== node.key) {
      callersByKey.set(callerNode.key, callerNode);
    }
  }

  return [...callersByKey.values()];
}

function normalizeLocation(raw: vscode.Location | vscode.LocationLink): vscode.Location | undefined {
  if ('uri' in raw && 'range' in raw) {
    return raw;
  }
  if ('targetUri' in raw) {
    return new vscode.Location(raw.targetUri, raw.targetSelectionRange ?? raw.targetRange);
  }
  return undefined;
}

async function ensureDocumentOpened(uri: vscode.Uri): Promise<void> {
  try {
    await vscode.workspace.openTextDocument(uri);
  } catch {
    // 忽略虚拟或不可读 URI。
  }
}

async function getDocumentSpans(uri: vscode.Uri, cache: Map<string, SymbolSpan[]>): Promise<SymbolSpan[]> {
  const key = uri.toString();
  const hit = cache.get(key);
  if (hit) {
    return hit;
  }
  await ensureDocumentOpened(uri);
  const symbols = await vscode.commands.executeCommand<vscode.DocumentSymbol[]>(
    'vscode.executeDocumentSymbolProvider',
    uri,
  );
  const spans = (symbols ?? []).map(toSpan);
  cache.set(key, spans);
  return spans;
}

async function findEnclosingSpan(
  uri: vscode.Uri,
  line: number,
  cache: Map<string, SymbolSpan[]>,
): Promise<SymbolSpan | undefined> {
  const spans = await getDocumentSpans(uri, cache);
  return enclosingFunction(spans, line);
}

async function functionNamePosition(
  uri: vscode.Uri,
  line: number,
  cache: Map<string, SymbolSpan[]>,
): Promise<vscode.Position> {
  const found = await findEnclosingSpan(uri, line, cache);
  if (!found) {
    throw new Error('这一行不在函数里');
  }
  return new vscode.Position(found.selectionLine - 1, found.selectionCharacter);
}

function toSpan(symbol: vscode.DocumentSymbol): SymbolSpan {
  return {
    name: symbol.name,
    kind: kindName(symbol.kind),
    startLine: symbol.range.start.line + 1,
    endLine: Math.max(symbol.range.start.line + 1, symbol.range.end.line + (symbol.range.end.character === 0 ? 0 : 1)),
    selectionLine: symbol.selectionRange.start.line + 1,
    selectionCharacter: symbol.selectionRange.start.character,
    children: symbol.children?.map(toSpan),
  };
}

function kindName(kind: vscode.SymbolKind): string {
  if (kind === vscode.SymbolKind.Function) {
    return 'function';
  }
  if (kind === vscode.SymbolKind.Method) {
    return 'method';
  }
  if (kind === vscode.SymbolKind.Constructor) {
    return 'constructor';
  }
  return 'other';
}

function rememberHierarchyItem(item: vscode.CallHierarchyItem, itemsByKey: Map<string, RememberedItem>): CallNode {
  const node = toNode(item);
  itemsByKey.set(node.key, {
    item,
    uri: item.uri,
    selectionPosition: item.selectionRange.start,
  });
  return node;
}

function rememberSpanNode(
  uri: vscode.Uri,
  span: SymbolSpan,
  itemsByKey: Map<string, RememberedItem>,
): CallNode {
  const key = `${uri.toString()}#${span.selectionLine - 1}:${span.name}`;
  itemsByKey.set(key, {
    uri,
    selectionPosition: new vscode.Position(span.selectionLine - 1, span.selectionCharacter),
  });
  return {
    key,
    name: span.name,
    path: uriPath(uri),
    uri: uri.toString(),
    line: span.selectionLine,
    startLine: span.startLine,
    endLine: span.endLine,
  };
}

function uriPath(uri: vscode.Uri): string {
  return uri.scheme === 'file' ? uri.uriFsPathFallback?.() ?? uri.fsPath : uri.path;
}

declare module 'vscode' {
  interface Uri {
    uriFsPathFallback?: () => string;
  }
}

function toNode(item: vscode.CallHierarchyItem): CallNode {
  const path = item.uri.scheme === 'file' ? item.uri.fsPath : item.uri.path;
  return {
    key: `${item.uri.toString()}#${item.selectionRange.start.line}:${item.name}`,
    name: item.name,
    path,
    uri: item.uri.toString(),
    line: item.selectionRange.start.line + 1,
    startLine: item.range.start.line + 1,
    endLine: Math.max(item.range.start.line + 1, item.range.end.line + (item.range.end.character === 0 ? 0 : 1)),
  };
}

function pickFunction(items: vscode.CallHierarchyItem[], line: number): vscode.CallHierarchyItem | undefined {
  const containing = items.filter((item) => containsLine(item, line));
  const pool = containing.length > 0 ? containing : items;
  const functions = pool.filter((item) => functionKinds.has(item.kind));
  const ranked = functions.length > 0 ? functions : pool;
  return [...ranked].sort((left, right) => span(left) - span(right))[0];
}

function containsLine(item: vscode.CallHierarchyItem, line: number): boolean {
  return item.range.start.line + 1 <= line && line <= item.range.end.line + 1;
}

function span(item: vscode.CallHierarchyItem): number {
  return item.range.end.line - item.range.start.line;
}

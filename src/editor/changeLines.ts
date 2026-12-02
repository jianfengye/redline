import { parseUnifiedDiff } from '../shared/diff';

export interface PreviousLine {
  line: number;
  text: string;
}

export interface ChangedLines {
  added: number[];
  modified: number[];
  previous: PreviousLine[];
}

export function collectChangedLines(patch: string): ChangedLines {
  const added: number[] = [];
  const modified: number[] = [];
  const previous: PreviousLine[] = [];
  for (const hunk of parseUnifiedDiff(patch).hunks) {
    let pendingDeletes: string[] = [];
    let lastNewLine = 0;
    const flushDeletes = (anchor: number) => {
      if (anchor < 1) {
        return;
      }
      for (const text of pendingDeletes) {
        previous.push({ line: anchor, text: `删: ${text}` });
      }
      pendingDeletes = [];
    };
    for (const line of hunk.lines) {
      if (line.type === 'delete') {
        pendingDeletes.push(line.content);
        continue;
      }
      if (line.type === 'context') {
        flushDeletes(line.newLineNumber ?? lastNewLine);
        lastNewLine = line.newLineNumber ?? lastNewLine;
        continue;
      }
      if (!line.newLineNumber) {
        continue;
      }
      lastNewLine = line.newLineNumber;
      if (pendingDeletes.length > 0) {
        modified.push(line.newLineNumber);
        previous.push({ line: line.newLineNumber, text: `原: ${pendingDeletes.shift() ?? ''}` });
      } else {
        added.push(line.newLineNumber);
      }
    }
    flushDeletes(lastNewLine);
  }
  return { added, modified, previous };
}

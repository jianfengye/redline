import type { DiffFile } from '../shared/diff';

const testFilePattern = /(?:_test\.go|[./](?:test|spec)\.[cm]?[jt]sx?)$/i;
const testDirectoryPattern = /(?:^|\/)(?:test|tests|__tests__|spec)(?:\/|$)/i;

export function isUnitTestFile(path: string): boolean {
  return testFilePattern.test(path) || testDirectoryPattern.test(path);
}

export function filterReviewFiles(files: readonly DiffFile[], hideTests: boolean): DiffFile[] {
  return hideTests ? files.filter((file) => !isUnitTestFile(file.path)) : [...files];
}

import { describe, expect, it } from 'vitest';
import { filterReviewFiles, isUnitTestFile } from './testFiles';

describe('单元测试文件筛选', () => {
  it('识别常见语言的单元测试文件', () => {
    expect(isUnitTestFile('service/user_test.go')).toBe(true);
    expect(isUnitTestFile('src/user.spec.ts')).toBe(true);
    expect(isUnitTestFile('src/user.test.tsx')).toBe(true);
    expect(isUnitTestFile('tests/user.py')).toBe(true);
    expect(isUnitTestFile('src/user.ts')).toBe(false);
  });

  it('隐藏开关开启时移除单元测试文件', () => {
    const files = [
      { status: 'M' as const, path: 'service/user.go' },
      { status: 'M' as const, path: 'service/user_test.go' },
    ];
    expect(filterReviewFiles(files, true).map((file) => file.path)).toEqual(['service/user.go']);
    expect(filterReviewFiles(files, false)).toEqual(files);
  });
});

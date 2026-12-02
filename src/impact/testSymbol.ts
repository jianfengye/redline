export function isTestSymbol(name: string, path: string): boolean {
  const file = path.split(/[/\\]/).pop() ?? path;
  if (/(?:_test\.go|_test\.ts|\.test\.ts|\.spec\.ts|\.test\.tsx|\.spec\.tsx)$/.test(file)) {
    return true;
  }
  return /^(?:Test|Benchmark|Fuzz)(?:$|[A-Z_])/.test(name);
}

export function isGeneratedOrMockCaller(name: string, path: string): boolean {
  const normalized = path.replace(/\\/g, '/');
  const file = normalized.split('/').pop() ?? normalized;
  if (/\.(?:pb|trpc|pb\.gw)\.go$|_grpc\.pb\.go$/.test(file)) {
    return true;
  }
  if (/(?:^mock_|_mock\.go$|_mock\.ts$)/.test(file) || /\/mocks?\//.test(normalized)) {
    return true;
  }
  if (/^_[A-Za-z0-9_]+_Handler$/.test(name)) {
    return true;
  }
  return false;
}

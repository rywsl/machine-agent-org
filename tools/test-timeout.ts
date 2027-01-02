const DEFAULT_TEST_TIMEOUT_MS = 90_000;

export function testTimeoutMs(environment: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number.parseInt(environment.MAO_TEST_TIMEOUT_MS ?? "", 10);
  return Number.isFinite(parsed) && parsed >= 1_000 ? parsed : DEFAULT_TEST_TIMEOUT_MS;
}

export function testTimeoutArg(environment: NodeJS.ProcessEnv = process.env): string {
  return `--timeout=${testTimeoutMs(environment)}`;
}

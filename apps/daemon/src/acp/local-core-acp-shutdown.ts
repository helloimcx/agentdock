import type { LocalCoreAcpStore } from './local-core-acp-store.js';

type LocalCoreAcpShutdownInput = {
  readonly submissionDispatcher: { close(): Promise<void> };
  readonly sessionCoordinator: { closeAll(): void };
  readonly screenSessions: { close(): Promise<void> };
  readonly managedSweeps: ReadonlySet<Promise<unknown>>;
  readonly managedOperations: { flush(): Promise<void> };
  readonly store: Pick<LocalCoreAcpStore, 'managedRuns'>;
  readonly turnCoordinator: { close(): void };
  readonly durable: { close(): Promise<void> };
  readonly log?: (message: string) => void;
  readonly dispatcherWarnMs?: number;
};

async function waitForDispatcher(
  dispatcherClosed: Promise<void>,
  log?: (message: string) => void,
  warnMs = 5_000,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  timer = setTimeout(() => {
    log?.('Still waiting for in-flight submissions to settle during shutdown.');
  }, warnMs);
  timer.unref?.();
  try {
    await dispatcherClosed;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function closeLocalCoreAcpRuntime(
  input: LocalCoreAcpShutdownInput,
): Promise<void> {
  const dispatcherClosed = input.submissionDispatcher.close();
  input.sessionCoordinator.closeAll();
  const screenClosed = input.screenSessions.close();
  await Promise.allSettled([screenClosed, ...input.managedSweeps]);
  await waitForDispatcher(
    dispatcherClosed,
    input.log,
    input.dispatcherWarnMs ?? 5_000,
  );
  while (input.managedSweeps.size > 0) {
    await Promise.allSettled([...input.managedSweeps]);
  }
  await input.managedOperations.flush();
  let failure: unknown;
  try {
    await input.store.managedRuns.shutdown('core_shutdown');
  } catch (error) {
    failure = error;
    input.log?.(`Managed Run shutdown parking failed: ${String(error)}`);
  }
  try {
    input.turnCoordinator.close();
  } catch (error) {
    failure ??= error;
  }
  try {
    await input.durable.close();
  } catch (error) {
    failure ??= error;
  }
  if (failure) throw failure;
}

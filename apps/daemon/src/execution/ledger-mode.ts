export type ExecutionLedgerMode = 'compatibility' | 'managed';

class ExecutionLedgerModeError extends Error {
  readonly code = 'EXECUTION_LEDGER_MODE_INVALID';

  constructor(value: string) {
    super(
      `Unsupported AGENTDOCK_EXECUTION_LEDGER_MODE "${value}". `
      + 'Expected compatibility or managed.',
    );
    this.name = 'ExecutionLedgerModeError';
  }
}

export function resolveExecutionLedgerMode(
  env: NodeJS.ProcessEnv = process.env,
): ExecutionLedgerMode {
  const raw = String(env.AGENTDOCK_EXECUTION_LEDGER_MODE || '').trim().toLowerCase();
  if (!raw || raw === 'compatibility') return 'compatibility';
  if (raw === 'managed') return 'managed';
  throw new ExecutionLedgerModeError(raw);
}

export function managedRuntimeAllowlist(
  env: NodeJS.ProcessEnv = process.env,
): ReadonlySet<string> {
  const configured = String(env.AGENTDOCK_MANAGED_RUNTIME_ALLOWLIST || '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  const values = configured.length > 0 ? configured : ['localcore-acp', 'pi', 'pi-durable'];
  return new Set(values);
}

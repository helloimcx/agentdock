import type { AgentAcpBehavior } from '../shared/acp-behavior.js';
import { hasPriorProgressMessage } from '../shared/progress-replay.js';
import { stripAssistantReplayPrefix } from '../shared/replay-prefix.js';

function allowsPermanentPermission(params: unknown): boolean {
  if (!params || typeof params !== 'object') {
    return true;
  }
  const record = params as Record<string, unknown>;
  return record.allow_permanent !== false && record.allowPermanent !== false;
}

function classifyHermesDiagnostic(input: string) {
  const match = input.match(/non-retryable client error:\s*(?:error code:\s*)?(400|402)\b/i);
  if (!match) return undefined;

  const status = Number(match[1]);
  return {
    code: 'runtime_protocol_error' as const,
    message: `Hermes provider request was rejected with HTTP ${status}.`,
    userMessage: `Hermes could not complete this request because the model provider rejected it (HTTP ${status}).`,
    suggestedAction: status === 402
      ? 'Check the provider account balance or billing settings, then retry.'
      : 'Check the provider request or session configuration, then retry.',
    retryable: false,
    details: { httpStatus: status },
  };
}

export const hermesAcpBehavior: AgentAcpBehavior = {
  normalizeAssistantText(input) {
    return stripAssistantReplayPrefix(input.rawText, input.priorAssistantMessages);
  },
  normalizeFinalAssistantText(input) {
    return stripAssistantReplayPrefix(input.rawText, input.priorAssistantMessages);
  },
  shouldSuppressProgress(input) {
    return hasPriorProgressMessage(input);
  },
  normalizePermissionOptions(input) {
    if (allowsPermanentPermission(input.params)) {
      return input.options;
    }
    return input.options.filter((option) => option.normalizedAction !== 'allow all');
  },
  classifyDiagnosticOutput: classifyHermesDiagnostic,
};

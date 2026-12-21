import type { AutomationDefinition, AutomationMonitor } from '@cc/superai-contracts';
import { publicWebhookSourceConfig } from '../security/webhook-token.js';

export function publicAutomationDefinition(automation: AutomationDefinition): AutomationDefinition {
  if (automation.activation.kind !== 'provider-event' || automation.activation.sourceType !== 'webhook') {
    return automation;
  }
  return {
    ...automation,
    activation: {
      ...automation.activation,
      sourceConfig: publicWebhookSourceConfig(automation.activation.sourceConfig),
    },
  };
}

export function publicMonitorSourceConfig(sourceType: string, sourceConfig: Record<string, unknown>) {
  return sourceType === 'webhook' ? publicWebhookSourceConfig(sourceConfig) : sourceConfig;
}

export function withIssuedWebhookToken(
  monitor: AutomationMonitor,
  issuedToken: string | undefined,
): AutomationMonitor {
  if (!issuedToken || monitor.sourceType !== 'webhook') return monitor;
  return {
    ...monitor,
    sourceConfig: {
      ...monitor.sourceConfig,
      token: issuedToken,
    },
  };
}

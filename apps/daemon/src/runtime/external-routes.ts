export type ExternalRoute =
  | { name: 'external.project.ensure' }
  | { name: 'external.run.create' }
  | { name: 'external.run.events'; runId: string }
  | { name: 'external.run.snapshot'; runId: string }
  | { name: 'external.run.operations.list'; runId: string }
  | { name: 'external.run.reconciliation.list'; runId: string }
  | { name: 'external.run.reconciliation.resolve'; runId: string; caseId: string }
  | { name: 'external.run.approval.resolve'; runId: string; approvalId: string };

export function parseExternalRoute(method: string, segments: string[]): ExternalRoute | null {
  if (method === 'POST' && segments.length === 2) {
    if (segments[1] === 'projects') return { name: 'external.project.ensure' };
    if (segments[1] === 'runs') return { name: 'external.run.create' };
  }
  return parseExternalRunRoute(method, segments);
}

function parseExternalRunRoute(
  method: string,
  segments: string[],
): ExternalRoute | null {
  if (segments.length < 4 || segments[1] !== 'runs') {
    return null;
  }
  const runId = decodeURIComponent(segments[2] || '').trim();
  if (!runId) {
    return null;
  }
  const resource = segments[3] || '';
  if (method === 'GET' && segments.length === 4) {
    return externalRunGetRoute(resource, runId);
  }
  if (method !== 'POST' || segments.length !== 6 || segments[5] !== 'resolve') {
    return null;
  }
  const targetId = decodeURIComponent(segments[4] || '').trim();
  return targetId ? externalRunResolveRoute(resource, runId, targetId) : null;
}

function externalRunGetRoute(resource: string, runId: string): ExternalRoute | null {
  if (resource === 'events') return { name: 'external.run.events', runId };
  if (resource === 'snapshot') return { name: 'external.run.snapshot', runId };
  if (resource === 'operations') return { name: 'external.run.operations.list', runId };
  if (resource === 'reconciliation-cases') {
    return { name: 'external.run.reconciliation.list', runId };
  }
  return null;
}

function externalRunResolveRoute(
  resource: string,
  runId: string,
  targetId: string,
): ExternalRoute | null {
  if (resource === 'reconciliation-cases') {
    return { name: 'external.run.reconciliation.resolve', runId, caseId: targetId };
  }
  if (resource === 'approvals') {
    return { name: 'external.run.approval.resolve', runId, approvalId: targetId };
  }
  return null;
}

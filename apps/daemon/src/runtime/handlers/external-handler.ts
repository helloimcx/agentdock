import type { ServerResponse } from 'node:http';
import type { RouteHandler, RouteHandlerContext } from '../server-helpers.js';
import { json, readJsonBody } from '../server-helpers.js';
import { ExternalPrincipalError, type ExternalRequestContext, type ExternalService } from '../external-service.js';
import type {
  ExternalProjectEnsureInput,
  ExternalRunCreateInput,
  OperationApprovalResolveInput,
  ReconciliationResolveInput,
} from '@cc/superai-contracts';
import { RequestValidationError, validateBody } from '../request-validation.js';

const externalProjectSchema = {
  user_id: 'string', external_project_id: { kind: 'string', required: true },
  display_name: 'string', agent_type: 'string', provider_id: 'string', model: 'string', metadata: 'object',
} as const;

const reconciliationResolveSchema = {
  action: {
    kind: 'string',
    required: true,
    allowedValues: ['lookup', 'record_observed_effect', 'confirm_not_executed', 'abandon_run'],
  },
  expectedVersion: { kind: 'number', required: true },
  evidence: 'object',
  outcome: {
    kind: 'object',
    fields: {
      ok: { kind: 'boolean', required: true },
      exitCode: 'number',
      resultRef: 'string',
    },
  },
  reason: 'string',
} as const;

const operationApprovalResolveSchema = {
  decision: {
    kind: 'string',
    required: true,
    allowedValues: ['approved', 'rejected'],
  },
  resolution: 'string',
} as const;

function externalContext(context: RouteHandlerContext | undefined): ExternalRequestContext {
  const principalId = String(context?.principal?.principalId || '').trim();
  if (!principalId) {
    throw new ExternalPrincipalError(
      'Authenticated external principal is required.',
      401,
      'external_principal_required',
    );
  }
  return { principalId };
}

export function registerExternalHandlers(
  map: Map<string, RouteHandler>,
  externalService: ExternalService,
  attachExternalRunSseClient: (
    runId: string,
    res: ServerResponse,
    context: ExternalRequestContext,
    lastEventId?: string,
  ) => Promise<void>,
) {
  map.set('external.project.ensure', async (_route, req, res, _url, context) => {
    const body = validateBody<ExternalProjectEnsureInput>(await readJsonBody(req), externalProjectSchema);
    json(res, 200, await externalService.ensureProject(body, externalContext(context)));
  });
  map.set('external.run.create', async (_route, req, res, _url, context) => {
    const body = validateBody<ExternalRunCreateInput>(await readJsonBody(req), {
      ...externalProjectSchema, external_thread_id: 'string', title: 'string', prompt: { kind: 'string', required: true },
      request_id: 'string', permission_mode: 'string', runtime_env: 'object', acceptance: 'object',
    });
    if (body.runtime_env && Object.keys(body.runtime_env).length > 0) {
      throw new RequestValidationError(
        'External runtime_env is not accepted on the public API; transient environment injection is reserved for trusted internal callers.',
      );
    }
    json(res, 200, await externalService.createRun(body, externalContext(context)));
  });
  map.set('external.run.events', async (route, _req, res, _url, context) => {
    const rawLastEventId = Array.isArray(_req.headers['last-event-id'])
      ? _req.headers['last-event-id'][0]
      : _req.headers['last-event-id'];
    await attachExternalRunSseClient(
      (route as { runId: string }).runId,
      res,
      externalContext(context),
      rawLastEventId,
    );
  });
  map.set('external.run.snapshot', async (route, _req, res, _url, context) => {
    const runId = (route as { runId: string }).runId;
    json(res, 200, await externalService.getRunSnapshot(runId, externalContext(context)));
  });
  map.set('external.run.operations.list', async (route, _req, res, _url, context) => {
    const runId = (route as { runId: string }).runId;
    json(res, 200, await externalService.listRunOperations(runId, externalContext(context)));
  });
  map.set('external.run.reconciliation.list', async (route, _req, res, _url, context) => {
    const runId = (route as { runId: string }).runId;
    const ledger = await externalService.listRunOperations(runId, externalContext(context));
    json(res, 200, {
      runId,
      reconciliationCases: ledger.reconciliationCases,
    });
  });
  map.set('external.run.reconciliation.resolve', async (route, req, res, _url, context) => {
    const { runId, caseId } = route as { runId: string; caseId: string };
    const body = validateBody<ReconciliationResolveInput>(
      await readJsonBody(req, 256 * 1024),
      reconciliationResolveSchema,
    );
    if (!Number.isSafeInteger(body.expectedVersion) || body.expectedVersion <= 0) {
      throw new RequestValidationError('expectedVersion must be a positive integer.');
    }
    json(
      res,
      200,
      await externalService.resolveRunReconciliationCase(
        runId,
        caseId,
        body,
        externalContext(context),
      ),
    );
  });
  map.set('external.run.approval.resolve', async (route, req, res, _url, context) => {
    const { runId, approvalId } = route as { runId: string; approvalId: string };
    const body = validateBody<OperationApprovalResolveInput>(
      await readJsonBody(req),
      operationApprovalResolveSchema,
    );
    json(
      res,
      200,
      await externalService.resolveRunOperationApproval(
        runId,
        approvalId,
        body,
        externalContext(context),
      ),
    );
  });
}

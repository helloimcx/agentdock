import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import type { MeshExecution, MeshExecutionInput, MeshNode, MeshNodeFeature, MeshServerMessage } from '@cc/superai-contracts';
import { json, readJsonBody } from '../runtime/server-helpers.js';
import { MeshStore } from './mesh-store.js';
import { MeshError, capability, executionInput, record, recoveryObservation, text } from './mesh-validation.js';
import { verifyMeshShellToken } from './mesh-shell-token.js';
import { TailscaleService } from './tailscale-service.js';
import { createMeshEnrollmentBridge } from './mesh-enrollment-bridge.js';
import { TailscaleOnboardingManager } from './tailscale-onboarding.js';
import { handleOnboardingRequest } from './tailscale-onboarding-api.js';
import { OnboardingError, type MeshBootstrapTransport } from './tailscale-transport.js';
import { projectObservedMeshOperation } from '../execution/route-execution.js';

const PREFIX = '/api/local/v1/mesh';
type Session = { socket: WebSocket; node: MeshNode; lastSeen: number; features: Set<MeshNodeFeature> };
type Pending = { nodeId: string; timer: NodeJS.Timeout; resolve?: (result: MeshExecution) => void; reject?: (err: Error) => void };

/** Outbound node connections; administrative endpoints require a separate token. */
export class MeshGateway {
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024, perMessageDeflate: false });
  private readonly sessions = new Map<string, Session>();
  private readonly pending = new Map<string, Pending>();
  private readonly heartbeat: NodeJS.Timeout;
  private readonly upgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => void;
  private readonly tailscale: TailscaleService;
  readonly onboarding?: TailscaleOnboardingManager;

  constructor(
    private readonly store: MeshStore,
    private readonly server: Server,
    private readonly adminToken?: string,
    tailscale?: TailscaleService,
    transport?: MeshBootstrapTransport,
  ) {
    this.tailscale = tailscale || new TailscaleService(store);
    if (adminToken) {
      const lazyTransport: MeshBootstrapTransport = { prepare: async target => {
        const { SshBootstrapTransport } = await import('./ssh-bootstrap.js');
        return new SshBootstrapTransport().prepare(target);
      } };
      this.onboarding = new TailscaleOnboardingManager(store, this, this.tailscale, transport || lazyTransport);
    }
    store.recover();
    this.upgrade = (req, socket, head) => {
      let pathname = '';
      try {
        pathname = req.url ? new URL(req.url, 'http://localhost').pathname : '';
      } catch {
        socket.destroy();
        return;
      }
      if (pathname !== `${PREFIX}/connect`) return;
      if (!adminToken || this.wss.clients.size >= 128) {
        socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
        return;
      }
      this.wss.handleUpgrade(req, socket, head, ws => this.accept(ws));
    };
    server.on('upgrade', this.upgrade);
    this.heartbeat = setInterval(() => this.sweep(), 10_000);
    this.heartbeat.unref();
  }

  async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    if (url.pathname !== PREFIX && !url.pathname.startsWith(`${PREFIX}/`)) return false;
    try {
      if (!this.adminToken) throw new MeshError('Mesh is disabled. Configure AGENTDOCK_MESH_ADMIN_TOKEN.', 503);
      return await this.handleAuthorizedRequest(req, res, url.pathname.slice(PREFIX.length));
    } catch (error) {
      const status = error instanceof MeshError ? error.status : error instanceof OnboardingError && error.code === 'NOT_FOUND' ? 404 : error instanceof OnboardingError && ['IN_PROGRESS', 'REVOKED', 'NEEDS_REPAIR', 'REAUTH_REQUIRED', 'ALREADY_READY'].includes(error.code) ? 409 : 400;
      json(res, status, undefined, false, error instanceof Error ? error.message : 'Mesh request failed.');
    }
    return true;
  }

  private async handleAuthorizedRequest(req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
    if (path === '/shell/execute' && req.method === 'POST') {
      json(res, 200, await this.executeShellRequest(req));
      return true;
    }
    if (path === '/nodes' && req.method === 'GET') {
      json(res, 200, { nodes: this.store.listNodes() });
      return true;
    }
    if (path === '/enroll' && req.method === 'POST') {
      const body = record(await readJsonBody(req, 4096));
      try { json(res, 200, this.store.enroll(text(body.pairingToken, 128))); }
      catch { throw new MeshError('Pairing token is invalid or expired.', 401); }
      return true;
    }
    this.authorize(req);
    if (await this.handleTailscaleRequest(req, res, path)) return true;
    json(res, 200, await this.manage(req, path));
    return true;
  }

  private async handleTailscaleRequest(req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
    if (!path.startsWith('/tailscale/')) return false;
    const result = await this.handleTailscaleRoute(req, path);
    if (result === undefined) return false;
    const accepted = req.method === 'POST' && (path === '/tailscale/connections' || path.endsWith('/reauthorize'));
    json(res, accepted ? 202 : 200, result);
    return true;
  }

  private async handleTailscaleRoute(req: IncomingMessage, path: string): Promise<unknown | undefined> {
    if (path === '/tailscale/status' && req.method === 'GET') return await this.tailscale.getStatus();
    if (path === '/tailscale/bind' && req.method === 'POST') {
      throw new MeshError('Inventory-only binding is retired. Use secure SSH device onboarding.', 410);
    }
    if (this.onboarding) return handleOnboardingRequest(req, path, this.store, this.onboarding);
    return undefined;
  }

  private async executeShellRequest(req: IncomingMessage) {
    const supplied = req.headers.authorization?.replace(/^Bearer /, '') || '';
    const claims = verifyMeshShellToken(supplied, this.adminToken || '');
    if (!claims) throw new MeshError('Mesh shell authorization is invalid or expired.', 401);
    const input = executionInput(await readJsonBody(req, 2 * 1024 * 1024));
    if (input.nodeId !== claims.nodeId || input.capability !== 'shell.exec') {
      throw new MeshError('Mesh shell authorization is not valid for this request.', 403);
    }
    return await this.executeAndWait(input);
  }

  private authorize(req: IncomingMessage) {
    if (!this.adminToken) return;
    const supplied = req.headers.authorization?.replace(/^Bearer /, '') || '';
    const hash = (value: string) => createHash('sha256').update(value).digest();
    if (!timingSafeEqual(hash(supplied), hash(this.adminToken))) throw new MeshError('Mesh administrator authentication required.', 401);
  }

  private async manageStaticRoute(req: IncomingMessage, path: string): Promise<unknown> {
    if (path === '/nodes' && req.method === 'GET') return { nodes: this.store.listNodes() };
    if (path === '/requests' && req.method === 'GET') return { requests: this.store.listExecutions() };
    if (path === '/pairings' && req.method === 'POST') return this.pair(req);
    if (path === '/requests' && req.method === 'POST') return this.dispatch(executionInput(await readJsonBody(req, 2 * 1024 * 1024)));
    if (path === '/execute' && req.method === 'POST') return this.executeAndWait(executionInput(await readJsonBody(req, 2 * 1024 * 1024)));
    return undefined;
  }

  private handleNodeAction(req: IncomingMessage, id: string, action?: string) {
    if (action === 'revoke' && req.method === 'POST') {
      this.onboarding?.revoke(id);
      this.store.revoke(id);
      this.sessions.get(id)?.socket.close(4003, 'Device revoked');
      this.disconnect(id);
      return { revoked: true };
    }
    throw new MeshError('Unknown mesh endpoint.', 404);
  }

  createEnrollmentBridge(expectedNodeId: string) {
    return createMeshEnrollmentBridge({
      enroll: token => this.store.enroll(token, Date.now(), expectedNodeId),
      upgrade: (req, socket, head) => {
        const node = this.store.getNode(expectedNodeId);
        if (!this.adminToken || !node || node.status === 'revoked' || this.wss.clients.size >= 128) {
          socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
          return;
        }
        this.wss.handleUpgrade(req, socket, head, ws => this.accept(ws, expectedNodeId));
      },
    });
  }

  isNodeConnected(id: string) { return this.sessions.get(id)?.socket.readyState === WebSocket.OPEN; }

  stopNodeSession(id: string) {
    this.sessions.get(id)?.socket.terminate();
    this.disconnect(id);
  }

  private async manage(req: IncomingMessage, path: string): Promise<unknown> {
    const staticRes = await this.manageStaticRoute(req, path);
    if (staticRes !== undefined) return staticRes;
    const match = /^\/(nodes|requests)\/([^/]+)(?:\/(revoke|cancel))?$/.exec(path);
    const operationMatch = /^\/nodes\/([^/]+)\/operations\/([^/]+)$/.exec(path);
    if (operationMatch) {
      if (req.method !== 'GET') throw new MeshError('Unknown mesh endpoint.', 404);
      const nodeId = decodeURIComponent(operationMatch[1]);
      const operationId = decodeURIComponent(operationMatch[2]);
      const operation = this.store.getOperation(operationId, nodeId);
      if (!operation) throw new MeshError('Unknown mesh operation.', 404);
      return {
        ...operation,
        observedOperation: projectObservedMeshOperation({ execution: operation }),
      };
    }
    if (!match) throw new MeshError('Unknown mesh endpoint.', 404);
    const id = decodeURIComponent(match[2]);
    if (match[1] === 'nodes') return this.handleNodeAction(req, id, match[3]);
    return this.requestAction(req.method, id, match[1], match[3]);
  }

  private async pair(req: IncomingMessage) {
    const body = record(await readJsonBody(req, 4096));
    if (body.allowShell !== undefined && typeof body.allowShell !== 'boolean') throw new MeshError('allowShell must be a boolean.');
    return this.store.createPairing({ label: text(body.label, 100), allowShell: body.allowShell as boolean | undefined });
  }

  private requestAction(method: string | undefined, id: string, kind: string, action?: string) {
    if (kind !== 'requests') throw new MeshError('Unknown mesh endpoint.', 404);
    const request = this.store.getExecution(id);
    if (!request) throw new MeshError('Unknown mesh request.', 404);
    if (method === 'GET' && !action) return request;
    if (method !== 'POST' || action !== 'cancel') throw new MeshError('Unknown mesh endpoint.', 404);
    if (request.status === 'running') {
      this.sendCancel(id, request.nodeId);
      this.finish(id, 'cancelled', undefined, 'Cancellation requested; remote side effects may already have occurred.');
    }
    return this.store.getExecution(id);
  }

  dispatch(input: MeshExecutionInput) {
    if (input.operationId) {
      const existing = this.store.getOperation(input.operationId);
      if (existing) return this.store.createExecutionOnce(input).execution;
    }
    const session = this.sessions.get(input.nodeId);
    if (!session || session.socket.readyState !== WebSocket.OPEN) throw new MeshError('Device is offline.', 409);
    if (!session.node.capabilities.includes(input.capability)) throw new MeshError('Device capability is not authorized or available.', 403);
    if (this.pending.size >= 256) throw new MeshError('Mesh request capacity reached.', 429);
    const { execution: request, created } = this.store.createExecutionOnce(input, session.features.has('execution-receipts-v1'));
    if (!created) return request;
    const timer = setTimeout(() => {
      this.sendCancel(request.id, input.nodeId);
      this.finish(request.id, 'timed_out', undefined, 'Remote execution timed out; outcome may be unknown.');
    }, input.timeoutMs ?? 30_000);
    timer.unref();
    this.pending.set(request.id, { nodeId: input.nodeId, timer });
    this.send(session.socket, { version: 1, type: 'execute', request });
    return request;
  }

  executeAndWait(input: MeshExecutionInput, signal?: AbortSignal): Promise<MeshExecution> {
    if (signal?.aborted) return Promise.reject(new MeshError('Execution aborted.', 400));
    if (input.operationId) {
      const existing = this.store.getOperation(input.operationId);
      if (existing) return Promise.resolve(this.store.createExecutionOnce(input).execution);
    }
    const request = this.dispatch(input);
    const pending = this.pending.get(request.id);
    if (!pending) return Promise.reject(new MeshError('Failed to track pending execution.', 500));
    return new Promise<MeshExecution>((resolve, reject) => {
      let onAbort: (() => void) | undefined;
      const cleanup = () => {
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      };
      pending.resolve = (val) => {
        cleanup();
        resolve(val);
      };
      pending.reject = (err) => {
        cleanup();
        reject(err);
      };
      if (signal) {
        onAbort = () => {
          this.sendCancel(request.id, input.nodeId);
          this.finish(request.id, 'cancelled', undefined, 'Execution cancelled by caller.');
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  private accept(socket: WebSocket, expectedNodeId?: string) {
    let session: Session | undefined;
    let fallbackTimer: NodeJS.Timeout | undefined;
    const deadline = setTimeout(() => {
      socket.close(4001, 'Authentication timeout');
      fallbackTimer = setTimeout(() => socket.terminate(), 1000);
      fallbackTimer.unref();
    }, 5000);
    socket.on('error', () => socket.terminate());
    socket.on('message', (raw, binary) => {
      try {
        if (binary) throw new MeshError('Text protocol required.');
        const message = this.parse(raw);
        if (!session) {
          session = this.hello(socket, message, expectedNodeId);
          clearTimeout(deadline);
          if (fallbackTimer) clearTimeout(fallbackTimer);
        } else if (this.sessions.get(session.node.id) === session) {
          this.receive(session, message);
        }
      } catch { socket.close(4002, 'Invalid mesh message or credentials'); }
    });
    socket.on('close', () => {
      clearTimeout(deadline);
      if (fallbackTimer) clearTimeout(fallbackTimer);
      if (session && this.sessions.get(session.node.id) === session) this.disconnect(session.node.id);
    });
  }

  private parse(raw: RawData) {
    const message = record(JSON.parse(raw.toString()));
    if (message.version !== 1) throw new MeshError('Unsupported mesh protocol version.');
    return message;
  }

  private parseHello(message: Record<string, unknown>, expectedNodeId?: string) {
    if (message.type !== 'hello') throw new MeshError('Expected hello.');
    const node = this.store.authenticate(text(message.token, 128));
    if (!node || node.status === 'revoked' || (expectedNodeId && node.id !== expectedNodeId)) throw new MeshError('Invalid device credential for this enrollment bridge.');
    if (!Array.isArray(message.capabilities) || message.capabilities.length > 4) throw new MeshError('Invalid capabilities.');
    const requested = message.capabilities.map(capability);
    if (message.features !== undefined && (!Array.isArray(message.features) || message.features.length > 8
      || message.features.some(feature => feature !== 'execution-receipts-v1'))) throw new MeshError('Invalid node features.');
    const features = new Set((message.features as MeshNodeFeature[] | undefined) || []);
    return { node, requested, features };
  }

  private hello(socket: WebSocket, message: Record<string, unknown>, expectedNodeId?: string): Session {
    const { node, requested, features } = this.parseHello(message, expectedNodeId);
    const previous = this.sessions.get(node.id);
    if (previous) {
      this.disconnect(node.id);
      previous.socket.close(4000, 'Connection replaced');
    }
    const connected: MeshNode = {
      ...node, platform: text(message.platform, 100), status: 'online',
      capabilities: [...new Set(requested.filter(item => node.allowedCapabilities.includes(item)))],
      lastSeenAt: new Date().toISOString(),
    };
    const session = { socket, node: connected, lastSeen: Date.now(), features };
    this.store.updateNode(connected);
    this.sessions.set(node.id, session);
    this.send(socket, { version: 1, type: 'welcome', nodeId: node.id });
    if (features.has('execution-receipts-v1')) {
      for (const execution of this.store.recoveryCandidates(node.id)) {
        const operationId = execution.operationId!;
        const digest = this.store.getOperationDigest(operationId, node.id);
        if (digest) this.send(socket, { version: 1, type: 'receipt-query', requestId: execution.id, operationId, digest });
      }
    }
    return session;
  }

  private receive(session: Session, message: Record<string, unknown>) {
    session.lastSeen = Date.now();
    switch (message.type) {
      case 'heartbeat': return this.receiveHeartbeat(session);
      case 'receipt-result': return this.receiveReceiptResult(session, message);
      case 'result': return this.receiveExecutionResult(session, message);
      default: throw new MeshError('Expected heartbeat, result, or receipt result.');
    }
  }

  private receiveHeartbeat(session: Session) {
    session.node.lastSeenAt = new Date().toISOString();
    this.store.updateNode(session.node);
    this.send(session.socket, { version: 1, type: 'heartbeat' });
  }

  private receiveReceiptResult(session: Session, message: Record<string, unknown>) {
    if (!session.features.has('execution-receipts-v1')) throw new MeshError('Node did not advertise receipt support.');
    const id = text(message.requestId, 100);
    const operationId = text(message.operationId, 200);
    const request = this.store.getExecution(id);
    if (!request || request.nodeId !== session.node.id || request.operationId !== operationId
      || request.receiptSupportedAtDispatch !== true || !['interrupted', 'timed_out', 'cancelled'].includes(request.status)) return;
    const digest = this.store.getOperationDigest(operationId, session.node.id);
    if (!digest || message.digest !== digest) return;
    this.store.recordRecovery(id, session.node.id, recoveryObservation(message.recovery));
  }

  private receiveExecutionResult(session: Session, message: Record<string, unknown>) {
    if (typeof message.ok !== 'boolean') throw new MeshError('Expected heartbeat, result, or receipt result.');
    const id = text(message.requestId, 100);
    const pending = this.pending.get(id);
    if (!pending || pending.nodeId !== session.node.id) return;
    this.finish(id, message.ok ? 'completed' : 'failed', message.ok ? message.result : undefined,
      message.ok ? undefined : text(message.error, 2048));
  }

  private finish(id: string, status: 'completed' | 'failed' | 'cancelled' | 'timed_out' | 'interrupted', result?: unknown, error?: string) {
    const pending = this.pending.get(id);
    if (pending) clearTimeout(pending.timer);
    this.pending.delete(id);
    this.store.finish(id, status, result, error);
    if (pending?.resolve) {
      const execution = this.store.getExecution(id);
      if (status === 'completed' && execution) {
        pending.resolve(execution);
      } else {
        pending.reject?.(new MeshError(error || `Mesh execution ended with status: ${status}`, status === 'timed_out' ? 504 : 500));
      }
    }
  }

  private disconnect(nodeId: string) {
    this.sessions.delete(nodeId);
    const node = this.store.getNode(nodeId);
    if (node && node.status !== 'revoked') this.store.updateNode({ ...node, status: 'offline' });
    for (const [id, pending] of this.pending) {
      if (pending.nodeId === nodeId) this.finish(id, 'interrupted', undefined, 'Device disconnected; outcome unknown. Request was not replayed.');
    }
  }

  private send(socket: WebSocket, message: MeshServerMessage) {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message), error => { if (error) socket.terminate(); });
  }

  private sendCancel(id: string, nodeId: string) {
    const session = this.sessions.get(nodeId);
    if (session) this.send(session.socket, { version: 1, type: 'cancel', requestId: id });
  }

  private sweep() {
    for (const [id, session] of this.sessions) {
      if (Date.now() - session.lastSeen > 45_000) {
        session.socket.terminate();
        this.disconnect(id);
      }
    }
    for (const socket of this.wss.clients) {
      if (socket.readyState !== WebSocket.OPEN && socket.readyState !== WebSocket.CONNECTING) {
        socket.terminate();
      }
    }
  }

  close() {
    const onboardingShutdown = this.onboarding?.close();
    clearInterval(this.heartbeat);
    this.server.removeListener('upgrade', this.upgrade);
    for (const [id, session] of this.sessions) {
      session.socket.terminate();
      this.disconnect(id);
    }
    for (const socket of this.wss.clients) socket.terminate();
    this.wss.close();
    return onboardingShutdown || Promise.resolve();
  }
}

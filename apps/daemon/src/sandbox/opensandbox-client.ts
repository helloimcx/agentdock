import { LocalCoreError, formatSafeError } from '../kernel/local-core-errors.js';
import { parseJsonSafe } from '../kernel/parse-json-safe.js';

export type OpenSandboxVolume = {
  host: string;
  container: string;
  mode?: 'ro' | 'rw' | string;
};

export type OpenSandboxCreateInput = {
  image: string;
  entrypoint: string[];
  env: Record<string, string>;
  metadata: Record<string, string>;
  volumes: OpenSandboxVolume[];
  ports: number[];
  timeoutSeconds: number;
  cpu: string;
  memory: string;
};

export type OpenSandboxRecord = {
  id: string;
  status?: string;
  state?: string;
  sandboxId?: string;
  [key: string]: unknown;
};

export type OpenSandboxEndpoint = {
  endpoint: string;
  [key: string]: unknown;
};

type OpenSandboxPagination = {
  page?: number;
  pageSize?: number;
  totalItems?: number;
  totalPages?: number;
  hasNextPage?: boolean;
  [key: string]: unknown;
};

export type OpenSandboxListResponse = {
  items: OpenSandboxRecord[];
  pagination?: OpenSandboxPagination;
  [key: string]: unknown;
};

export type OpenSandboxDeleteObservation = {
  status: 204 | 404;
};

export class OpenSandboxClient {
  constructor(private readonly options: {
    serverUrl: string;
    apiKey?: string;
    fetchImpl?: typeof fetch;
  }) {}

  async health() {
    return this.request<Record<string, unknown>>('GET', '/health');
  }

  async createSandbox(input: OpenSandboxCreateInput): Promise<OpenSandboxRecord> {
    const response = await this.request<any>('POST', '/v1/sandboxes', {
      image: {
        uri: input.image,
      },
      entrypoint: input.entrypoint,
      env: input.env,
      metadata: input.metadata,
      volumes: input.volumes.map((volume, index) => ({
        name: `agentdock-${index + 1}`,
        host: {
          path: volume.host,
        },
        mountPath: volume.container,
        readOnly: volume.mode === 'ro',
      })),
      ports: input.ports,
      timeout: input.timeoutSeconds,
      timeoutSeconds: input.timeoutSeconds,
      resourceLimits: {
        cpu: input.cpu,
        memory: input.memory,
      },
    });
    const sandbox = response?.sandbox || response?.data || response;
    const id = String(sandbox?.id || sandbox?.sandboxId || '').trim();
    if (!id) {
      throw new LocalCoreError('sandbox_start_failed', 'OpenSandbox create response did not include a sandbox id.', {
        details: { response },
      });
    }
    return { ...sandbox, id };
  }

  async getSandbox(sandboxId: string): Promise<OpenSandboxRecord> {
    const response = await this.request<any>('GET', `/v1/sandboxes/${encodeURIComponent(sandboxId)}`);
    const sandbox = response?.sandbox || response?.data || response;
    return { ...sandbox, id: String(sandbox?.id || sandbox?.sandboxId || sandboxId) };
  }

  async getEndpoint(sandboxId: string, port: number): Promise<OpenSandboxEndpoint> {
    const response = await this.request<any>('GET', `/v1/sandboxes/${encodeURIComponent(sandboxId)}/endpoints/${port}`);
    const endpoint = String(response?.endpoint || response?.data?.endpoint || response?.url || response?.data?.url || '').trim();
    if (!endpoint) {
      throw new LocalCoreError('sandbox_endpoint_missing', `OpenSandbox did not return an endpoint for port ${port}.`, {
        details: { sandboxId, port, response },
      });
    }
    return { ...response, endpoint };
  }

  async listSandboxes(options: {
    metadata?: Record<string, string>;
    page?: number;
    pageSize?: number;
  } = {}): Promise<OpenSandboxListResponse> {
    const params = new URLSearchParams();
    const metadataEntries = Object.entries(options.metadata ?? {})
      .sort(([left], [right]) => left.localeCompare(right));
    if (metadataEntries.length > 0) {
      params.set(
        'metadata',
        metadataEntries.map(([key, value]) => `${key}=${value}`).join('&'),
      );
    }
    if (options.page !== undefined) params.set('page', String(options.page));
    if (options.pageSize !== undefined) params.set('pageSize', String(options.pageSize));
    const query = params.toString();
    const response = await this.request<any>('GET', `/v1/sandboxes${query ? `?${query}` : ''}`);
    const items = response?.items ?? response?.data?.items;
    return {
      ...response,
      items: Array.isArray(items) ? items : [],
      ...(response?.pagination ? { pagination: response.pagination } : {}),
    };
  }

  async deleteSandbox(sandboxId: string): Promise<void> {
    await this.request('DELETE', `/v1/sandboxes/${encodeURIComponent(sandboxId)}`);
  }

  async deleteSandboxObservation(sandboxId: string): Promise<OpenSandboxDeleteObservation> {
    try {
      await this.request('DELETE', `/v1/sandboxes/${encodeURIComponent(sandboxId)}`);
      return { status: 204 };
    } catch (error) {
      if (error instanceof LocalCoreError && Number(error.info.details?.status) === 404) {
        return { status: 404 };
      }
      throw error;
    }
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const fetchImpl = this.options.fetchImpl || fetch;
    const headers: Record<string, string> = {
      accept: 'application/json',
    };
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
    }
    if (this.options.apiKey) {
      headers['OPEN-SANDBOX-API-KEY'] = this.options.apiKey;
      headers.authorization = `Bearer ${this.options.apiKey}`;
    }
    let response: Response;
    try {
      response = await fetchImpl(`${this.options.serverUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (error) {
      const message = formatSafeError(error);
      throw new LocalCoreError('sandbox_unavailable', `OpenSandbox request failed: ${message}`, {
        cause: message,
        details: { method, path, serverUrl: this.options.serverUrl },
      });
    }
    const text = await response.text();
    const json = text ? parseJsonSafe<Record<string, unknown> | null>(text, null) : {};
    if (!response.ok) {
      throw new LocalCoreError(response.status === 401 || response.status === 403 ? 'sandbox_unauthorized' : 'sandbox_request_failed', `OpenSandbox ${method} ${path} failed with ${response.status}.`, {
        details: {
          method,
          path,
          status: response.status,
          response: json || text,
        },
      });
    }
    return (json || {}) as T;
  }
}

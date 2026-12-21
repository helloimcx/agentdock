import { existsSync, readdirSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';
import { getArtifactMimeType, inferArtifactKind } from '@cc/superai-contracts';
import type { LocalCoreAcpStore } from './local-core-acp-store.js';

export function registerDiscoveredArtifacts(input: {
  store: LocalCoreAcpStore;
  taskId: string;
  workspaceDir?: string;
  runId?: string;
  log?: (message: string) => void;
}): void {
  const { store, taskId, workspaceDir, runId } = input;
  if (!taskId || !workspaceDir || !runId) return;
  const artifactsDir = join(workspaceDir, '.agentdock', 'artifacts', runId);
  if (!existsSync(artifactsDir)) return;
  try {
    const entries = readdirSync(artifactsDir, { withFileTypes: true });
    const task = store.getAgentTask(taskId);
    const existingPaths = new Set(task?.artifacts?.map((artifact) => artifact.path).filter(Boolean));
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const relPath = join('.agentdock', 'artifacts', runId, entry.name);
      if (existingPaths.has(relPath)) continue;
      const fullPath = join(artifactsDir, entry.name);
      const stats = statSync(fullPath);
      store.updateAgentTask(taskId, {
        artifact: {
          title: entry.name,
          kind: inferArtifactKind(entry.name),
          path: relPath,
          summary: `Artifact: ${entry.name}`,
          metadata: {
            mimeType: getArtifactMimeType(entry.name),
            sizeBytes: stats.size,
            extension: extname(entry.name).replace(/^\./, ''),
          },
        },
      });
    }
  } catch (error) {
    input.log?.(`Failed to scan run artifacts for ${runId}: ${String(error)}`);
  }
}

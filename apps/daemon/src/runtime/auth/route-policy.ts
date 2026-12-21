import type { LocalAiCoreRoute } from '../server-routes.js';

export type RouteAuthCategory = 'public' | 'control' | 'external' | 'hook' | 'capability';

const PUBLIC_ROUTES = new Set<string>([
  'health',
  'auth.session.get',
  'auth.session.create',
  'auth.session.delete',
]);

const EXTERNAL_ROUTES = new Set<string>([
  'external.project.ensure',
  'external.run.create',
  'external.run.events',
  'external.run.snapshot',
  'external.run.operations.list',
  'external.run.reconciliation.list',
  'external.run.reconciliation.resolve',
  'external.run.approval.resolve',
  'openai.chat.completions',
]);

const HARNESS_AUTHENTICATED_ROUTES = new Set<string>([
  'automation.hooks.trigger',
  'butler.agent.command',
]);

export function classifyRouteAuth(route: LocalAiCoreRoute): RouteAuthCategory {
  if (PUBLIC_ROUTES.has(route.name)) {
    return 'public';
  }
  if (EXTERNAL_ROUTES.has(route.name)) {
    return 'external';
  }
  if (route.name === 'automation.hooks.trigger') {
    return 'hook';
  }
  if (HARNESS_AUTHENTICATED_ROUTES.has(route.name)) {
    return 'capability';
  }
  return 'control';
}

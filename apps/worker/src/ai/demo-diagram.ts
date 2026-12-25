import type { DiagramNodeKind, DiagramOutput } from '@mirro/shared';

/**
 * The demo provider's diagrams (no key set). Deterministic and simple on purpose: section 6's test request ("draw
 * the architecture of a URL shortener") gets a recognisable architecture; "a -> b -> c" or "a, b and c" becomes a
 * chain; anything else a three-step flow around the request. Labelled "Demo AI, no key set" in the interface.
 */
export function demoDiagram(request: string): DiagramOutput {
  if (/url\s*-?\s*shorten/i.test(request)) return URL_SHORTENER;
  const arrows = request
    .split(/\s*(?:->|→|=>)\s*/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (arrows.length >= 2) return chain(arrows);
  const list = request
    .split(/\s*(?:,|\band\b|\n)\s*/i)
    .map((part) => part.trim())
    .filter(Boolean);
  if (list.length >= 2) return chain(list);
  return chain(['Client', request.trim(), 'Database']);
}

function chain(labels: string[]): DiagramOutput {
  const nodes = labels.slice(0, 12).map((label, index) => ({
    id: `n${index + 1}`,
    label: label.slice(0, 60),
    kind: kindOf(label),
  }));
  const edges = nodes.slice(1).map((node, index) => ({ from: `n${index + 1}`, to: node.id, label: '' }));
  return { nodes, edges, groups: [] };
}

function kindOf(label: string): DiagramNodeKind {
  if (/\b(db|database|sql|postgres|mysql|mongo|storage|store|warehouse)\b/i.test(label)) return 'database';
  if (/\b(queue|kafka|stream|pub\/?sub|topic|bus)\b/i.test(label)) return 'queue';
  if (/\b(user|client|browser|mobile|app|customer)\b/i.test(label)) return 'client';
  if (/\b(third[- ]party|external|vendor|stripe|email provider)\b/i.test(label)) return 'external';
  return 'service';
}

const URL_SHORTENER: DiagramOutput = {
  nodes: [
    { id: 'client', label: 'Browser or app', kind: 'client' },
    { id: 'lb', label: 'Load balancer', kind: 'service' },
    { id: 'api', label: 'Shorten API', kind: 'service' },
    { id: 'redirect', label: 'Redirect service', kind: 'service' },
    { id: 'ids', label: 'ID generator', kind: 'service' },
    { id: 'cache', label: 'Cache (hot links)', kind: 'database' },
    { id: 'db', label: 'URL database', kind: 'database' },
    { id: 'events', label: 'Click events queue', kind: 'queue' },
    { id: 'analytics', label: 'Analytics worker', kind: 'service' },
    { id: 'stats', label: 'Analytics store', kind: 'database' },
  ],
  edges: [
    { from: 'client', to: 'lb', label: 'HTTPS' },
    { from: 'lb', to: 'api', label: 'POST /shorten' },
    { from: 'lb', to: 'redirect', label: 'GET /{code}' },
    { from: 'api', to: 'ids', label: 'new code' },
    { from: 'api', to: 'db', label: 'save mapping' },
    { from: 'redirect', to: 'cache', label: 'look up' },
    { from: 'redirect', to: 'db', label: 'on cache miss' },
    { from: 'redirect', to: 'events', label: 'click' },
    { from: 'events', to: 'analytics', label: '' },
    { from: 'analytics', to: 'stats', label: '' },
  ],
  groups: [
    { label: 'Serving', nodes: ['lb', 'api', 'redirect', 'ids'] },
    { label: 'Storage', nodes: ['cache', 'db'] },
    { label: 'Analytics', nodes: ['events', 'analytics', 'stats'] },
  ],
};

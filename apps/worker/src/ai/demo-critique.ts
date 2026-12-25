import type { CritiqueOutput } from '@mirro/shared';
import type { GraphEdgeForModel, GraphNodeForModel } from './prompts';

type Finding = CritiqueOutput['findings'][number];

const is = (pattern: RegExp) => (node: GraphNodeForModel) => pattern.test(node.label);
const DATABASE = is(/\b(db|database|store|storage|sql|postgres|mysql|mongo|dynamo|warehouse)\b/i);
const CACHE = is(/cache|redis|memcache|\bcdn\b/i);
const CLIENT = is(/client|browser|user|mobile|\bapp\b|frontend|web\b/i);
const AUTH = is(/auth|gateway|identity|login|sso|oauth/i);
const MONITORING = is(/monitor|metric|logging|\blogs?\b|trac(e|ing)|alert|observab|grafana|prometheus/i);
const ASYNC = is(/queue|kafka|stream|worker|\bbus\b|pub\/?sub|topic/i);
const REPLICA = is(/replica|standby|failover/i);

/**
 * The demo provider's design review (no key set): plain rules over the graph, deterministic, each finding about real
 * shapes. A single database everything depends on, reads with no cache, clients reaching data directly or no
 * authentication step, no monitoring, all work in the request path, data in several stores, many services.
 */
export function demoCritique(nodes: readonly GraphNodeForModel[], edges: readonly GraphEdgeForModel[]): CritiqueOutput {
  const shapes = nodes.filter((node) => node.shape !== 'note');
  const into = (node: GraphNodeForModel) => edges.filter((edge) => edge.to === node.alias);
  const outOf = (node: GraphNodeForModel) => edges.filter((edge) => edge.from === node.alias);
  const byAlias = new Map(nodes.map((node) => [node.alias, node]));
  const databases = shapes.filter((node) => DATABASE(node) && !CACHE(node));
  const services = shapes.filter((node) => !DATABASE(node) && !CACHE(node) && !CLIENT(node) && !ASYNC(node));
  const findings: Finding[] = [];

  const sharedDb = databases.find((db) => into(db).length >= 2) ?? databases[0];
  if (sharedDb && !shapes.some(REPLICA)) {
    findings.push({
      category: 'single-point-of-failure',
      severity: 'high',
      title: `One ${sharedDb.label} for everything`,
      reasoning: `${dependants(into(sharedDb).length)} on a single ${sharedDb.label}. If it goes down, so does everything that reads or writes it.`,
      fix: 'Add a replica with automatic failover, and send reads to it.',
      targets: [sharedDb.alias],
      addComponent: { label: 'Read replica', kind: 'database', connectTo: [sharedDb.alias], edgeLabel: 'replicates' },
    });
  }

  const reader = sharedDb
    ? into(sharedDb)
        .map((edge) => byAlias.get(edge.from ?? ''))
        .find(Boolean)
    : undefined;
  if (sharedDb && !shapes.some(CACHE)) {
    findings.push({
      category: 'caching',
      severity: 'medium',
      title: 'Every read goes to the database',
      reasoning: `Nothing caches reads of ${sharedDb.label}, so load and latency grow with traffic.`,
      fix: 'Put a cache in front of the hottest reads, with a sensible expiry.',
      targets: [sharedDb.alias],
      addComponent: {
        label: 'Cache',
        kind: 'database',
        connectTo: [reader?.alias ?? sharedDb.alias],
        edgeLabel: 'cache lookup',
      },
    });
  }

  const directToData = edges.find((edge) => {
    const from = byAlias.get(edge.from ?? '');
    const to = byAlias.get(edge.to ?? '');
    return from && to && CLIENT(from) && (DATABASE(to) || CACHE(to));
  });
  const firstHop = shapes.filter(CLIENT).flatMap(outOf)[0];
  if (directToData) {
    findings.push({
      category: 'security',
      severity: 'high',
      title: 'Clients reach the data store directly',
      reasoning: 'A client talking to a database bypasses validation and access control, and exposes credentials.',
      fix: 'Put an API in front of the data and keep the database on a private network.',
      targets: [directToData.to as string, directToData.from as string],
      addComponent: { label: 'API gateway', kind: 'service', connectTo: [directToData.to as string], edgeLabel: '' },
    });
  } else if (firstHop?.to && !shapes.some(AUTH)) {
    findings.push({
      category: 'security',
      severity: 'medium',
      title: 'No authentication step',
      reasoning: `Requests reach ${byAlias.get(firstHop.to)?.label ?? 'the services'} without a visible identity check.`,
      fix: 'Add a gateway that authenticates and rate-limits requests before they reach services.',
      targets: [firstHop.to],
      addComponent: { label: 'Auth gateway', kind: 'service', connectTo: [firstHop.to], edgeLabel: 'authenticated' },
    });
  }

  const busiest = [...services].sort((a, b) => outOf(b).length - outOf(a).length)[0];
  if (busiest && !shapes.some(ASYNC) && shapes.length >= 3) {
    findings.push({
      category: 'scaling',
      severity: 'medium',
      title: 'All work happens in the request path',
      reasoning: `${busiest.label} does everything synchronously, so slow steps hold up requests and spikes have nowhere to go.`,
      fix: 'Move slow or bursty work to a queue processed by background workers.',
      targets: [busiest.alias],
      addComponent: { label: 'Job queue', kind: 'queue', connectTo: [busiest.alias], edgeLabel: 'enqueue' },
    });
  }

  if (databases.length >= 2) {
    findings.push({
      category: 'consistency',
      severity: 'medium',
      title: 'Data kept in several stores can drift',
      reasoning: `${databases.map((db) => db.label).join(' and ')} hold related data with no stated source of truth.`,
      fix: 'Name one source of truth and update the others from it through events or change data capture.',
      targets: databases.slice(0, 3).map((db) => db.alias),
      addComponent: null,
    });
  }

  const watched = services[0] ?? shapes[0];
  if (watched && !shapes.some(MONITORING)) {
    findings.push({
      category: 'observability',
      severity: 'low',
      title: 'Nothing watches the system',
      reasoning: 'There is no monitoring, so failures and slowdowns are found by users first.',
      fix: 'Collect metrics, logs and traces from every service and alert on error rates and latency.',
      targets: [watched.alias],
      addComponent: { label: 'Monitoring', kind: 'service', connectTo: [watched.alias], edgeLabel: 'metrics' },
    });
  }

  if (services.length >= 6) {
    findings.push({
      category: 'cost',
      severity: 'low',
      title: 'Many always-on services',
      reasoning: `${services.length} separate services each need capacity, deployments and on-call attention.`,
      fix: 'Merge small services that change together, or let rarely used ones scale to zero.',
      targets: services.slice(0, 3).map((node) => node.alias),
      addComponent: null,
    });
  }
  return { findings: findings.slice(0, 8) };
}

/** "2 parts of the system depend", "1 part of the system depends", "Everything depends". */
function dependants(count: number): string {
  if (count === 0) return 'Everything depends';
  return count === 1 ? '1 part of the system depends' : `${count} parts of the system depend`;
}

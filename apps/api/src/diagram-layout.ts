import { type DiagramLayout, type DiagramOutput, NODE_STYLE } from '@mirro/shared';
import ELK, { type ElkNode } from 'elkjs/lib/elk.bundled.js';

const elk = new ELK();

/** Room at the top of a group's frame for its title. */
const GROUP_PADDING = '[top=56,left=32,bottom=32,right=32]';

/**
 * Section 6 (b): the server lays the model's diagram out, with ELK's layered algorithm (left to right, groups as
 * nested boxes, edges across groups). Only positions and sizes come back; ids are made when it is applied. ELK runs
 * in this process without a worker (elkjs's bundled build, as its README describes for Node).
 */
export async function layoutDiagram(diagram: DiagramOutput): Promise<DiagramLayout> {
  const groupOf = new Map<string, number>();
  diagram.groups.forEach((group, index) => {
    for (const id of group.nodes) if (!groupOf.has(id)) groupOf.set(id, index);
  });
  const elkNode = (node: DiagramOutput['nodes'][number]) => {
    const style = NODE_STYLE[node.kind];
    return { id: `n:${node.id}`, width: style.w, height: style.h };
  };
  const graph: ElkNode = {
    id: 'root',
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': 'RIGHT',
      'elk.hierarchyHandling': 'INCLUDE_CHILDREN',
      'elk.spacing.nodeNode': '50',
      'elk.layered.spacing.nodeNodeBetweenLayers': '110',
      'elk.spacing.edgeLabel': '8',
      'elk.padding': '[top=0,left=0,bottom=0,right=0]',
    },
    children: [
      ...diagram.groups.map((_, index) => ({
        id: `g:${index}`,
        layoutOptions: { 'elk.padding': GROUP_PADDING },
        children: diagram.nodes.filter((node) => groupOf.get(node.id) === index).map(elkNode),
      })),
      ...diagram.nodes.filter((node) => !groupOf.has(node.id)).map(elkNode),
    ],
    edges: diagram.edges.map((edge, index) => ({
      id: `e:${index}`,
      sources: [`n:${edge.from}`],
      targets: [`n:${edge.to}`],
      labels: edge.label ? [{ text: edge.label, width: Math.max(24, edge.label.length * 7), height: 16 }] : [],
    })),
  };

  const laid = await elk.layout(graph);
  const byKey = new Map(diagram.nodes.map((node) => [node.id, node]));
  const layout: DiagramLayout = {
    width: laid.width ?? 0,
    height: laid.height ?? 0,
    groups: [],
    nodes: [],
    edges: diagram.edges.map((edge) => ({ from: edge.from, to: edge.to, label: edge.label })),
  };
  const place = (
    child: { id: string; x?: number; y?: number; width?: number; height?: number },
    dx: number,
    dy: number,
    group: string | null,
  ) => {
    const node = byKey.get(child.id.slice(2));
    if (!node) return;
    layout.nodes.push({
      key: node.id,
      label: node.label,
      kind: node.kind,
      group,
      x: dx + (child.x ?? 0),
      y: dy + (child.y ?? 0),
      w: child.width ?? NODE_STYLE[node.kind].w,
      h: child.height ?? NODE_STYLE[node.kind].h,
    });
  };
  for (const child of laid.children ?? []) {
    if (child.id.startsWith('g:')) {
      const group = diagram.groups[Number(child.id.slice(2))];
      if (!group) continue;
      const x = child.x ?? 0;
      const y = child.y ?? 0;
      layout.groups.push({ key: group.label, label: group.label, x, y, w: child.width ?? 0, h: child.height ?? 0 });
      for (const inner of child.children ?? []) place(inner, x, y, group.label);
    } else {
      place(child, 0, 0, null);
    }
  }
  return layout;
}

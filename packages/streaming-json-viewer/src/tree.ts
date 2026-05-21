import type { ContainerNode, LineCursor, PrimitiveNode, StickyEntry, TreeNode } from './types';
import type { ParserHandlers } from './parser';

export function nodeSubtreeLines(node: TreeNode): number {
  if (node.type !== 'object' && node.type !== 'array') return 1;
  if (node.transparent) return node.childrenSum;
  if (node.collapsed) return 1;
  if (node.childIds.length === 0) return 1;
  // 1 header row + children. There is no trailing close row.
  return 1 + node.childrenSum;
}

export function propagateSubtreeChange(nodes: TreeNode[], fromId: number) {
  let cur = fromId;
  while (cur !== -1) {
    const node = nodes[cur]!;
    const oldVal = node.subtreeLines;
    const newVal = nodeSubtreeLines(node);
    if (oldVal === newVal) break;
    const delta = newVal - oldVal;
    node.subtreeLines = newVal;
    if (node.parentId !== -1) {
      (nodes[node.parentId] as ContainerNode).childrenSum += delta;
    }
    cur = node.parentId;
  }
}

export interface TreeBuilder {
  nodes: TreeNode[];
  handlers: ParserHandlers;
}

export function createTreeBuilder(): TreeBuilder {
  const nodes: TreeNode[] = [];
  const containerStack: number[] = [];

  function attach(node: TreeNode): number {
    const id = nodes.length;
    node.id = id;
    if (containerStack.length > 0) {
      const parentId = containerStack[containerStack.length - 1]!;
      const parent = nodes[parentId] as ContainerNode;
      node.parentId = parentId;
      node.siblingIdx = parent.childIds.length;
      if (parent.type === 'array') node.key = parent.childIds.length;
      parent.childIds.push(id);
      parent.childrenSum += node.subtreeLines;
      nodes.push(node);
      propagateSubtreeChange(nodes, parentId);
    } else {
      node.parentId = -1;
      node.siblingIdx = 0;
      nodes.push(node);
    }
    return id;
  }

  const handlers: ParserHandlers = {
    openObject(key) {
      const node: ContainerNode = {
        id: 0,
        parentId: -1,
        siblingIdx: 0,
        type: 'object',
        key: key ?? null,
        childIds: [],
        childrenSum: 0,
        collapsed: false,
        subtreeLines: 1,
      };
      containerStack.push(attach(node));
    },
    openArray(key) {
      const node: ContainerNode = {
        id: 0,
        parentId: -1,
        siblingIdx: 0,
        type: 'array',
        key: key ?? null,
        childIds: [],
        childrenSum: 0,
        collapsed: false,
        subtreeLines: 1,
      };
      containerStack.push(attach(node));
    },
    closeObject() {
      containerStack.pop();
    },
    closeArray() {
      containerStack.pop();
    },
    value(key, v) {
      const type: PrimitiveNode['type'] =
        v === null
          ? 'null'
          : typeof v === 'string'
          ? 'string'
          : typeof v === 'number'
          ? 'number'
          : 'boolean';
      const node: PrimitiveNode = {
        id: 0,
        parentId: -1,
        siblingIdx: 0,
        type,
        key: key ?? null,
        value: v,
        subtreeLines: 1,
      };
      attach(node);
    },
  };

  return { nodes, handlers };
}

export interface LineLookupResult {
  line: LineCursor;
  path: StickyEntry[];
}

export function getLineAt(targetIdx: number, nodes: TreeNode[]): LineLookupResult | null {
  if (nodes.length === 0) return null;
  const root = nodes[0]!;
  if (targetIdx < 0 || targetIdx >= root.subtreeLines) return null;

  let curId = 0;
  let depth = 0;
  let lineIdx = 0;
  let remaining = targetIdx;
  const path: StickyEntry[] = [];

  while (true) {
    const node = nodes[curId]!;
    const isContainer = node.type === 'object' || node.type === 'array';
    const transparent = isContainer && (node as ContainerNode).transparent === true;
    if (!transparent && remaining === 0) {
      return { line: { id: curId, depth }, path };
    }

    if (!isContainer || node.collapsed || node.childIds.length === 0) return null;

    if (!transparent) {
      path.push({ id: curId, depth, lineIdx });
      remaining -= 1;
      lineIdx += 1;
    }

    let descended = false;
    for (const cid of node.childIds) {
      const cc = nodes[cid]!.subtreeLines;
      if (remaining < cc) {
        curId = cid;
        if (!transparent) depth += 1;
        descended = true;
        break;
      }
      remaining -= cc;
      lineIdx += cc;
    }
    // With no close row, a valid index always lands on the header row or
    // descends into a child; exhausting the children means the index was
    // past the subtree.
    if (!descended) return null;
  }
}

export function nextLine(nodes: TreeNode[], line: LineCursor): LineCursor | null {
  const node = nodes[line.id]!;
  const isContainer = node.type === 'object' || node.type === 'array';
  if (isContainer && !node.collapsed && (node as ContainerNode).childIds.length > 0) {
    return { id: (node as ContainerNode).childIds[0]!, depth: line.depth + 1 };
  }
  let curId = line.id;
  let depth = line.depth;
  while (true) {
    const cur = nodes[curId]!;
    const parentId = cur.parentId;
    if (parentId === -1) return null;
    const parent = nodes[parentId] as ContainerNode;
    if (cur.siblingIdx < parent.childIds.length - 1) {
      return { id: parent.childIds[cur.siblingIdx + 1]!, depth };
    }
    // Last sibling: there is no close row to emit, so climb to an ancestor
    // that has a next sibling. A non-transparent parent is one render level
    // shallower than its children.
    if (!parent.transparent) depth -= 1;
    curId = parentId;
  }
}

// Deepest last visible line of the subtree rooted at `id`. For a primitive
// or collapsed/empty container this is the node's own header row. For an
// expanded container it is the deepest last line of its last child.
function deepestLastLine(nodes: TreeNode[], id: number, depth: number): LineCursor {
  let curId = id;
  let curDepth = depth;
  while (true) {
    const node = nodes[curId]!;
    const isContainer = node.type === 'object' || node.type === 'array';
    if (!isContainer) return { id: curId, depth: curDepth };
    const c = node as ContainerNode;
    if (c.transparent) {
      if (c.childIds.length === 0) return { id: curId, depth: curDepth };
      curId = c.childIds[c.childIds.length - 1]!;
      continue;
    }
    if (c.collapsed || c.childIds.length === 0) {
      return { id: curId, depth: curDepth };
    }
    curId = c.childIds[c.childIds.length - 1]!;
    curDepth += 1;
  }
}

export function prevLine(nodes: TreeNode[], line: LineCursor): LineCursor | null {
  let curId = line.id;
  const depth = line.depth;
  while (true) {
    const cur = nodes[curId]!;
    const parentId = cur.parentId;
    if (parentId === -1) return null;
    const parent = nodes[parentId] as ContainerNode;
    if (cur.siblingIdx > 0) {
      const prevSiblingId = parent.childIds[cur.siblingIdx - 1]!;
      return deepestLastLine(nodes, prevSiblingId, depth);
    }
    // First child: the previous line is the parent's own header row.
    if (parent.transparent) {
      curId = parentId;
      continue;
    }
    return { id: parentId, depth: depth - 1 };
  }
}

// With no close rows every line is a header line — these stay as thin
// wrappers so call sites keep reading as "skip to the next focusable line".
export function nextOpenLine(nodes: TreeNode[], line: LineCursor): LineCursor | null {
  return nextLine(nodes, line);
}

export function prevOpenLine(nodes: TreeNode[], line: LineCursor): LineCursor | null {
  return prevLine(nodes, line);
}

export function firstOpenLine(nodes: TreeNode[]): LineCursor | null {
  if (nodes.length === 0) return null;
  let curId = 0;
  const depth = 0;
  while (true) {
    const node = nodes[curId]!;
    const isContainer = node.type === 'object' || node.type === 'array';
    if (!isContainer) return { id: curId, depth };
    const c = node as ContainerNode;
    if (c.transparent) {
      if (c.childIds.length === 0) return null;
      curId = c.childIds[0]!;
      continue;
    }
    return { id: curId, depth };
  }
}

export function lastOpenLine(nodes: TreeNode[]): LineCursor | null {
  if (nodes.length === 0) return null;
  let curId = 0;
  let depth = 0;
  while (true) {
    const node = nodes[curId]!;
    const isContainer = node.type === 'object' || node.type === 'array';
    if (!isContainer) return { id: curId, depth };
    const c = node as ContainerNode;
    if (c.transparent) {
      if (c.childIds.length === 0) return null;
      curId = c.childIds[c.childIds.length - 1]!;
      continue;
    }
    if (c.collapsed || c.childIds.length === 0) {
      return { id: curId, depth };
    }
    curId = c.childIds[c.childIds.length - 1]!;
    depth += 1;
  }
}

export function getNodeLineIdx(nodes: TreeNode[], id: number): number | null {
  if (id < 0 || id >= nodes.length) return null;
  const path: number[] = [];
  let cur = id;
  while (cur !== -1) {
    path.push(cur);
    cur = nodes[cur]!.parentId;
  }
  path.reverse();
  let lineIdx = 0;
  for (let i = 0; i < path.length - 1; i++) {
    const parent = nodes[path[i]!]!;
    if (parent.type !== 'object' && parent.type !== 'array') return null;
    const c = parent as ContainerNode;
    if (!c.transparent) lineIdx += 1;
    const targetChild = path[i + 1]!;
    for (const cid of c.childIds) {
      if (cid === targetChild) break;
      lineIdx += nodes[cid]!.subtreeLines;
    }
  }
  return lineIdx;
}

// Visual indent depth for a node — number of non-transparent ancestors.
export function getRenderDepth(nodes: TreeNode[], id: number): number {
  if (id < 0 || id >= nodes.length) return 0;
  let depth = 0;
  let cur = nodes[id]!.parentId;
  while (cur !== -1) {
    const node = nodes[cur]!;
    if (
      (node.type === 'object' || node.type === 'array') &&
      !(node as ContainerNode).transparent
    ) {
      depth += 1;
    }
    cur = node.parentId;
  }
  return depth;
}

export function isNodeVisible(nodes: TreeNode[], id: number): boolean {
  if (id < 0 || id >= nodes.length) return false;
  let cur = nodes[id]!.parentId;
  while (cur !== -1) {
    const node = nodes[cur]!;
    if ((node.type === 'object' || node.type === 'array') && node.collapsed) return false;
    cur = node.parentId;
  }
  return true;
}

// Deepest visible ancestor of `id` (skipping the transparent root). Returns
// `id` itself if visible. Used to repair focus after an ancestor collapses.
export function deepestVisibleAncestor(nodes: TreeNode[], id: number): number | null {
  if (id < 0 || id >= nodes.length) return null;
  const path: number[] = [];
  let cur = id;
  while (cur !== -1) {
    path.push(cur);
    cur = nodes[cur]!.parentId;
  }
  // Walk from root downward; stop before entering a collapsed container.
  let last: number | null = null;
  for (let i = path.length - 1; i >= 0; i--) {
    const node = nodes[path[i]!]!;
    const isContainer = node.type === 'object' || node.type === 'array';
    if (isContainer && (node as ContainerNode).transparent) continue;
    last = node.id;
    if (isContainer && (node as ContainerNode).collapsed) break;
  }
  return last;
}

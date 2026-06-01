import type { ContainerNode, LineCursor, PrimitiveNode, StickyEntry, TreeNode } from './types';
import type { ParserHandlers } from './parser';

export function nodeSubtreeLines(node: TreeNode): number {
  if (node.type !== 'object' && node.type !== 'array') return 1;
  if (node.transparent) return node.childrenSum;
  if (node.collapsed) return 1;
  if (node.childIds.length === 0) return 1;
  return 2 + node.childrenSum;
}

// --- Fenwick tree (binary indexed tree) over a container's children ---------
//
// A wide container (flat array / big object) is the one place the tree walks
// degrade to O(width): `getLineAt` and `getNodeLineIdx` scan `childIds`
// linearly, summing each child's `subtreeLines`. For a 100k-item array
// scrolled to the bottom that's ~100k iterations per render. A Fenwick tree
// over those `subtreeLines` makes the prefix-sum and prefix-search O(log
// width). It's attached lazily — only once a container crosses
// `FENWICK_THRESHOLD` children — so deep/narrow JSON keeps the cache-friendly
// linear scan and pays nothing. The tree is append-only during ingest, so the
// BIT only ever grows or has entries adjusted (never removed).
//
// All indices below are 1-indexed (Fenwick convention); child at 0-based
// `siblingIdx` lives at BIT slot `siblingIdx + 1`.

const FENWICK_THRESHOLD = 32;

// Sum of `subtreeLines` over the first `k` children (childIds[0..k-1]).
function bitPrefixSum(tree: Int32Array, k: number): number {
  let s = 0;
  for (let i = k; i > 0; i -= i & -i) s += tree[i]!;
  return s;
}

// Largest count `pos` of leading children whose cumulative `subtreeLines` is
// `<= target`. The child *containing* line offset `target` is then
// `childIds[pos]`, with `bitPrefixSum(tree, pos)` lines before it. When
// `target >= childrenSum`, `pos === n` (offset lies past the last child, i.e.
// on the close row).
function bitLowerBound(tree: Int32Array, n: number, target: number): number {
  let pos = 0;
  let rem = target;
  let pw = 1;
  while (pw << 1 <= n) pw <<= 1;
  for (; pw > 0; pw >>= 1) {
    const next = pos + pw;
    if (next <= n && tree[next]! <= rem) {
      pos = next;
      rem -= tree[next]!;
    }
  }
  return pos;
}

// Add `delta` to the child at 1-indexed slot `i`.
function bitAdd(tree: Int32Array, n: number, i: number, delta: number) {
  for (; i <= n; i += i & -i) tree[i]! += delta;
}

// Build a container's BIT from scratch over its current children. O(width).
function fenwickBuild(nodes: TreeNode[], c: ContainerNode) {
  const n = c.childIds.length;
  let cap = 2;
  while (cap < n + 1) cap <<= 1;
  const tree = new Int32Array(cap);
  for (let i = 1; i <= n; i++) tree[i] = nodes[c.childIds[i - 1]!]!.subtreeLines;
  for (let i = 1; i <= n; i++) {
    const j = i + (i & -i);
    if (j <= n) tree[j]! += tree[i]!;
  }
  c.bit = tree;
}

// Maintain a parent's BIT after a child has been pushed to `childIds`. Builds
// the BIT on the threshold-crossing push, then appends in O(log width).
function fenwickOnAppend(nodes: TreeNode[], parent: ContainerNode) {
  const n = parent.childIds.length; // 1-indexed slot of the just-pushed child
  let tree = parent.bit;
  if (!tree) {
    if (n >= FENWICK_THRESHOLD) fenwickBuild(nodes, parent);
    return;
  }
  if (n + 1 > tree.length) {
    const grown = new Int32Array(tree.length * 2);
    grown.set(tree);
    parent.bit = grown;
    tree = grown;
  }
  // Incremental Fenwick append: the new slot sums itself plus the already-built
  // lower entries it covers.
  tree[n] = nodes[parent.childIds[n - 1]!]!.subtreeLines;
  const lsb = n & -n;
  for (let k = 1; k < lsb; k <<= 1) tree[n]! += tree[n - k]!;
}

// Locate the child of `c` whose line span contains the container-relative line
// offset `rel`: returns its index and `before` = the sum of `subtreeLines` over
// the preceding siblings (so the child's first line is `childBase + before`).
// O(log width) via the BIT when present, else an O(width) scan. For `rel <= 0`
// returns the first child; for `rel >= childrenSum` returns
// `{ idx: childIds.length, before: childrenSum }` (offset past the last child).
// Lets the renderer jump straight to the first child overlapping the window
// instead of scanning every sibling each render.
export function childAtOffset(
  nodes: TreeNode[],
  c: ContainerNode,
  rel: number,
): { idx: number; before: number } {
  if (rel <= 0) return { idx: 0, before: 0 };
  if (c.bit) {
    const idx = bitLowerBound(c.bit, c.childIds.length, rel);
    return { idx, before: bitPrefixSum(c.bit, idx) };
  }
  const ids = c.childIds;
  let idx = 0;
  let before = 0;
  for (; idx < ids.length; idx++) {
    const sub = nodes[ids[idx]!]!.subtreeLines;
    if (before + sub > rel) break;
    before += sub;
  }
  return { idx, before };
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
      const parent = nodes[node.parentId] as ContainerNode;
      parent.childrenSum += delta;
      if (parent.bit) bitAdd(parent.bit, parent.childIds.length, node.siblingIdx + 1, delta);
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
      fenwickOnAppend(nodes, parent);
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
      return { line: { id: curId, depth, kind: 'open' }, path };
    }

    if (!isContainer || node.collapsed || node.childIds.length === 0) return null;

    if (!transparent) {
      path.push({ id: curId, depth, lineIdx });
      remaining -= 1;
      lineIdx += 1;
    }

    let descended = false;
    const container = node as ContainerNode;
    if (container.bit) {
      // O(log width): find the child holding line offset `remaining`, skipping
      // the leading siblings' lines in one prefix-sum read.
      const n = container.childIds.length;
      const pos = bitLowerBound(container.bit, n, remaining);
      const before = bitPrefixSum(container.bit, pos);
      remaining -= before;
      lineIdx += before;
      if (pos < n) {
        curId = container.childIds[pos]!;
        if (!transparent) depth += 1;
        descended = true;
      }
    } else {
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
    }
    if (!descended) {
      if (!transparent && remaining === 0) {
        return { line: { id: curId, depth, kind: 'close' }, path };
      }
      return null;
    }
  }
}

export function nextLine(nodes: TreeNode[], line: LineCursor): LineCursor | null {
  const node = nodes[line.id]!;
  const isContainer = node.type === 'object' || node.type === 'array';
  if (
    line.kind === 'open' &&
    isContainer &&
    !node.collapsed &&
    node.childIds.length > 0
  ) {
    return { id: node.childIds[0]!, depth: line.depth + 1, kind: 'open' };
  }
  let curId = line.id;
  const depth = line.depth;
  while (true) {
    const cur = nodes[curId]!;
    const parentId = cur.parentId;
    if (parentId === -1) return null;
    const parent = nodes[parentId] as ContainerNode;
    if (cur.siblingIdx < parent.childIds.length - 1) {
      return { id: parent.childIds[cur.siblingIdx + 1]!, depth, kind: 'open' };
    }
    if (parent.transparent) {
      // No close line to emit; recurse up to find the next sibling at a
      // shallower level (or end the iteration).
      curId = parentId;
      continue;
    }
    return { id: parentId, depth: depth - 1, kind: 'close' };
  }
}

// Deepest last visible line of the subtree rooted at `id`. For a primitive
// or collapsed/empty container this is the node's own open row. For an
// expanded container this is the node's close row (children come before it
// but the close row is what visually terminates the subtree).
function deepestLastLine(nodes: TreeNode[], id: number, depth: number): LineCursor {
  let curId = id;
  const curDepth = depth;
  while (true) {
    const node = nodes[curId]!;
    const isContainer = node.type === 'object' || node.type === 'array';
    if (!isContainer) return { id: curId, depth: curDepth, kind: 'open' };
    const c = node as ContainerNode;
    if (c.transparent) {
      if (c.childIds.length === 0) return { id: curId, depth: curDepth, kind: 'open' };
      curId = c.childIds[c.childIds.length - 1]!;
      continue;
    }
    if (c.collapsed || c.childIds.length === 0) {
      return { id: curId, depth: curDepth, kind: 'open' };
    }
    return { id: curId, depth: curDepth, kind: 'close' };
  }
}

export function prevLine(nodes: TreeNode[], line: LineCursor): LineCursor | null {
  if (line.kind === 'close') {
    const c = nodes[line.id] as ContainerNode;
    const lastChild = c.childIds[c.childIds.length - 1]!;
    return deepestLastLine(nodes, lastChild, line.depth + 1);
  }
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
    if (parent.transparent) {
      curId = parentId;
      continue;
    }
    return { id: parentId, depth: depth - 1, kind: 'open' };
  }
}

export function nextOpenLine(nodes: TreeNode[], line: LineCursor): LineCursor | null {
  let cur: LineCursor | null = nextLine(nodes, line);
  while (cur && cur.kind !== 'open') cur = nextLine(nodes, cur);
  return cur;
}

export function prevOpenLine(nodes: TreeNode[], line: LineCursor): LineCursor | null {
  let cur: LineCursor | null = prevLine(nodes, line);
  while (cur && cur.kind !== 'open') cur = prevLine(nodes, cur);
  return cur;
}

export function firstOpenLine(nodes: TreeNode[]): LineCursor | null {
  if (nodes.length === 0) return null;
  let curId = 0;
  const depth = 0;
  while (true) {
    const node = nodes[curId]!;
    const isContainer = node.type === 'object' || node.type === 'array';
    if (!isContainer) return { id: curId, depth, kind: 'open' };
    const c = node as ContainerNode;
    if (c.transparent) {
      if (c.childIds.length === 0) return null;
      curId = c.childIds[0]!;
      continue;
    }
    return { id: curId, depth, kind: 'open' };
  }
}

export function lastOpenLine(nodes: TreeNode[]): LineCursor | null {
  if (nodes.length === 0) return null;
  let curId = 0;
  let depth = 0;
  while (true) {
    const node = nodes[curId]!;
    const isContainer = node.type === 'object' || node.type === 'array';
    if (!isContainer) return { id: curId, depth, kind: 'open' };
    const c = node as ContainerNode;
    if (c.transparent) {
      if (c.childIds.length === 0) return null;
      curId = c.childIds[c.childIds.length - 1]!;
      continue;
    }
    if (c.collapsed || c.childIds.length === 0) {
      return { id: curId, depth, kind: 'open' };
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
    if (c.bit) {
      // Lines before the target child = prefix sum over its leading siblings.
      lineIdx += bitPrefixSum(c.bit, nodes[targetChild]!.siblingIdx);
    } else {
      for (const cid of c.childIds) {
        if (cid === targetChild) break;
        lineIdx += nodes[cid]!.subtreeLines;
      }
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

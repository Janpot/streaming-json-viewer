import { describe, expect, test } from 'vitest';
import {
  childAtOffset,
  createTreeBuilder,
  firstOpenLine,
  getLineAt,
  getNodeLineIdx,
  nextLine,
  propagateSubtreeChange,
} from '../src/tree';
import type { ContainerNode, LineCursor, TreeNode } from '../src/types';

// `getLineAt` / `getNodeLineIdx` attach a lazily-built Fenwick tree to any
// container that grows past the internal threshold (32 children), turning
// their O(width) sibling scans into O(log width). These tests pin the
// optimization: a wide container must take the BIT path and stay bit-for-bit
// consistent with a brute-force line walk — including after collapse toggles
// mutate `subtreeLines` (the BIT-update path).

// Ground truth: the ordered list of every rendered line (open/close rows),
// produced by walking the cursor primitives the optimization is meant to match.
function bruteLines(nodes: TreeNode[]): LineCursor[] {
  const out: LineCursor[] = [];
  let cur = firstOpenLine(nodes);
  while (cur) {
    out.push({ id: cur.id, depth: cur.depth, kind: cur.kind });
    cur = nextLine(nodes, cur);
  }
  return out;
}

function expectConsistent(nodes: TreeNode[], label: string) {
  const total = nodes[0]!.subtreeLines;
  const seq = bruteLines(nodes);
  expect(seq.length, `${label}: line count`).toBe(total);

  for (let i = 0; i < total; i++) {
    const got = getLineAt(i, nodes);
    expect(got, `${label}: getLineAt(${i}) not null`).not.toBeNull();
    expect({ ...got!.line }, `${label}: getLineAt(${i})`).toEqual(seq[i]);
  }

  // First open-row index of each node, from the brute walk.
  const openIdx = new Map<number, number>();
  seq.forEach((l, i) => {
    if (l.kind === 'open' && !openIdx.has(l.id)) openIdx.set(l.id, i);
  });
  for (const [id, idx] of openIdx) {
    expect(getNodeLineIdx(nodes, id), `${label}: getNodeLineIdx(${id})`).toBe(idx);
  }
}

function flatArray(n: number): TreeNode[] {
  const b = createTreeBuilder();
  b.handlers.openArray(null);
  for (let i = 0; i < n; i++) b.handlers.value(null, i);
  b.handlers.closeArray();
  return b.nodes;
}

describe('Fenwick-accelerated line index', () => {
  test('a narrow container stays on the linear path (no BIT)', () => {
    const nodes = flatArray(8);
    expect((nodes[0] as ContainerNode).bit).toBeUndefined();
    expectConsistent(nodes, 'narrow');
  });

  test('a wide flat array crosses the threshold and uses the BIT', () => {
    const nodes = flatArray(500);
    expect((nodes[0] as ContainerNode).bit, 'wide root has a BIT').toBeDefined();
    expectConsistent(nodes, 'wide-500');
  });

  test('BIT stays consistent after collapse/expand toggles', () => {
    // Wide array of wide objects: both levels get a BIT, and collapsing an
    // object changes its `subtreeLines`, exercising the BIT-update path on the
    // root as well.
    const b = createTreeBuilder();
    b.handlers.openArray(null);
    for (let i = 0; i < 60; i++) {
      b.handlers.openObject(null);
      for (let k = 0; k < 40; k++) b.handlers.value(`k${k}`, k);
      b.handlers.closeObject();
    }
    b.handlers.closeArray();
    const nodes = b.nodes;
    expect((nodes[0] as ContainerNode).bit).toBeDefined();

    expectConsistent(nodes, 'nested fresh');

    // Collapse a few objects (mid, first, last) and re-verify each time.
    for (const childIdx of [30, 0, 59]) {
      const id = (nodes[0] as ContainerNode).childIds[childIdx]!;
      (nodes[id] as ContainerNode).collapsed = true;
      propagateSubtreeChange(nodes, id);
      expectConsistent(nodes, `collapsed child ${childIdx}`);
    }
    // Re-expand the middle one.
    const mid = (nodes[0] as ContainerNode).childIds[30]!;
    (nodes[mid] as ContainerNode).collapsed = false;
    propagateSubtreeChange(nodes, mid);
    expectConsistent(nodes, 're-expanded child 30');
  });

  test('childAtOffset matches a brute-force prefix scan (BIT and linear paths)', () => {
    // Brute force: the child whose [before, before+sub) span contains `rel`,
    // and the lines before it. This is what the renderer uses to skip straight
    // to the first child overlapping the window.
    const brute = (childIds: number[], nodes: TreeNode[], rel: number) => {
      let before = 0;
      for (let idx = 0; idx < childIds.length; idx++) {
        const sub = nodes[childIds[idx]!]!.subtreeLines;
        if (rel <= 0) return { idx: 0, before: 0 };
        if (before + sub > rel) return { idx, before };
        before += sub;
      }
      return { idx: childIds.length, before };
    };

    for (const width of [8, 500]) {
      // Array of small objects so children have subtreeLines > 1 (non-trivial
      // prefix sums); width 8 stays linear, 500 builds a BIT.
      const b = createTreeBuilder();
      b.handlers.openArray(null);
      for (let i = 0; i < width; i++) {
        b.handlers.openObject(null);
        b.handlers.value('a', i);
        b.handlers.value('b', i);
        b.handlers.closeObject();
      }
      b.handlers.closeArray();
      const nodes = b.nodes;
      const root = nodes[0] as ContainerNode;
      expect(Boolean(root.bit)).toBe(width >= 32);

      const childrenSum = root.childrenSum;
      // Probe boundaries, child interiors, and offsets past the end.
      const probes = [-5, 0, 1, 3, 4, 7, childrenSum - 1, childrenSum, childrenSum + 9];
      for (let rel = 0; rel <= Math.min(childrenSum, 80); rel++) probes.push(rel);
      for (const rel of probes) {
        expect(childAtOffset(nodes, root, rel), `width ${width}, rel ${rel}`).toEqual(
          brute(root.childIds, nodes, rel),
        );
      }
    }
  });

  test('streaming appends keep the BIT correct as the array grows past the threshold', () => {
    // Build incrementally and check the line index right around the
    // threshold-crossing append (where the BIT is first constructed).
    const b = createTreeBuilder();
    b.handlers.openArray(null);
    for (let i = 0; i < 40; i++) {
      b.handlers.value(null, i);
      if (i === 30 || i === 31 || i === 39) {
        expectConsistent(b.nodes, `after appending item ${i}`);
      }
    }
    b.handlers.closeArray();
    expect((b.nodes[0] as ContainerNode).bit).toBeDefined();
    expectConsistent(b.nodes, 'final');
  });
});

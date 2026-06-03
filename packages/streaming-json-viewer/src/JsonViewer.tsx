import {
  Children,
  forwardRef,
  isValidElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FocusEventHandler,
  type HTMLAttributes,
  type KeyboardEventHandler,
  type ReactNode,
} from 'react';
import { flushSync } from 'react-dom';
import { useRender } from '@base-ui/react/use-render';
import { SAFE_MAX_SPACER_HEIGHT } from './constants';
import { RootContext, useRoot, type RootContextValue } from './context';
import {
  childAtOffset,
  deepestVisibleAncestor,
  firstOpenLine,
  getLineAt,
  getNodeLineIdx,
  getRenderDepth,
  isNodeVisible,
  lastOpenLine,
  nextOpenLine,
  prevOpenLine,
  propagateSubtreeChange,
} from './tree';
import { LineContext, RenderTreeProvider, ROW_HEIGHT, type LineContextValue } from './Line';
import { ParsedJson } from './sync';
import type { ContainerNode, LineCursor, TreeNode } from './types';

const OVERSCAN = 12;

// A close row has no children of its own; a stable empty value avoids
// reallocating one per close row on every render.
const EMPTY_RENDER_TREE = { interior: null, closeRow: null };

// Walk root → deepest non-transparent ancestor whose body covers the viewport at
// `docScrollTop`. `chainIds` is the pinned ancestor chain; `stuckIds` are the
// subset that have actually scrolled to their sticky-top (= `(open - depth)*RH <
// docScrollTop`, the `data-sticky` condition); `deepestStuckId` is the deepest of
// those (`data-sticky-last`). Used both at render time (with the lagged
// `docScrollTop` state) and by the real-time highlight override (with the live
// `el.scrollTop`). O(depth) via `childAtOffset` (the per-container BIT).
function computeStuckChain(
  nodes: TreeNode[],
  docScrollTop: number,
): { chainIds: number[]; stuckIds: number[]; deepestStuckId: number } {
  const chainIds: number[] = [];
  const stuckIds: number[] = [];
  let deepestStuckId = -1;
  if (nodes.length === 0) return { chainIds, stuckIds, deepestStuckId };
  let curId = 0;
  let curOpen = 0;
  let depth = 0;
  for (let guard = 0; guard < 256; guard++) {
    const cur = nodes[curId];
    if (!cur || (cur.type !== 'object' && cur.type !== 'array')) break;
    const cc = cur as ContainerNode;
    if (cc.collapsed || cc.childIds.length === 0) break;
    const transparent = cc.transparent === true;
    if (!transparent) {
      chainIds.push(curId);
      if ((curOpen - depth) * ROW_HEIGHT < docScrollTop) {
        stuckIds.push(curId);
        deepestStuckId = curId;
      }
    }
    const nextDepth = transparent ? depth : depth + 1;
    const targetY = docScrollTop + nextDepth * ROW_HEIGHT;
    const firstChildOpen = transparent ? curOpen : curOpen + 1;
    let nextId = -1;
    let nextOpen = 0;
    const rel = targetY / ROW_HEIGHT - firstChildOpen;
    if (rel >= 0) {
      const { idx, before } = childAtOffset(nodes, cc, rel);
      if (idx < cc.childIds.length) {
        const childId = cc.childIds[idx]!;
        const childOpen = firstChildOpen + before;
        const childEnd = (childOpen + nodes[childId]!.subtreeLines) * ROW_HEIGHT;
        if (childOpen * ROW_HEIGHT <= targetY && targetY < childEnd) {
          nextId = childId;
          nextOpen = childOpen;
        }
      }
    }
    if (nextId < 0) break;
    curId = nextId;
    curOpen = nextOpen;
    depth = nextDepth;
  }
  return { chainIds, stuckIds, deepestStuckId };
}

export interface RootProps {
  /** A pre-built `ParsedJson` (from `ParsedJson.from` or the
   * `useStreamingNodes` hook's `tree`), or any raw JS value — raw values
   * are auto-wrapped via `ParsedJson.from`, memoized by reference so
   * passing the same object across renders preserves focus/collapse. */
  value: unknown;
  children: ReactNode;
  /** When `true`, only the rows in (or near) the viewport are mounted —
   * required for very large documents. When `false` (default) every row
   * is rendered to the DOM, which simplifies small payloads, find-in-page,
   * accessibility, and snapshot tests. */
  virtualized?: boolean;
  /** When `true`, container open rows pin to the top of the viewport as you
   * scroll (the sticky-header chain). Defaults to `false` — every row in
   * normal flow with no pinning. */
  sticky?: boolean;
}

function Root({
  value,
  children,
  virtualized = false,
  sticky = false,
}: RootProps) {
  // Mirrors the fetch/URL/Request pattern: an instance is the unambiguous
  // pre-built handoff; anything else is auto-converted. Memoized so the
  // tree (and its ids) survives renders where `value` ref is stable.
  const tree = useMemo<ParsedJson>(
    () => (value instanceof ParsedJson ? value : ParsedJson.from(value)),
    [value],
  );
  const nodes = tree.nodes;

  const [focusedId, setFocusedIdState] = useState<number | null>(null);
  // Bumped on collapse toggle to force re-render — the toggle mutates
  // `node.collapsed` in place so no other React state changes.
  const [, setVersion] = useState(0);
  const instanceId = useId();

  useEffect(() => {
    setFocusedIdState((prev) => {
      if (prev === null) return prev;
      // If the previously focused id no longer points to a valid (non-transparent)
      // node, drop focus.
      const n = nodes[prev];
      if (!n) return null;
      if ((n.type === 'object' || n.type === 'array') && (n as ContainerNode).transparent) {
        return null;
      }
      return prev;
    });
  }, [nodes]);

  const setFocused = useCallback(
    (id: number | null) => {
      if (id === null) {
        setFocusedIdState((prev) => (prev === null ? prev : null));
        return;
      }
      const node = nodes[id];
      if (!node) return;
      // Don't focus the transparent root — it has no rendered row.
      if (
        (node.type === 'object' || node.type === 'array') &&
        (node as ContainerNode).transparent
      ) {
        return;
      }
      const target = isNodeVisible(nodes, id) ? id : deepestVisibleAncestor(nodes, id);
      if (target === null) return;
      setFocusedIdState((prev) => (prev === target ? prev : target));
    },
    [nodes],
  );

  const toggleCollapse = useCallback(
    (id: number) => {
      const node = nodes[id];
      if (!node || (node.type !== 'object' && node.type !== 'array')) return;
      const c = node as ContainerNode;
      if (c.childIds.length === 0) return;
      c.collapsed = !c.collapsed;
      propagateSubtreeChange(nodes, id);
      if (c.collapsed) {
        setFocusedIdState((prev) => {
          if (prev !== null && prev !== id && !isNodeVisible(nodes, prev)) return id;
          return prev;
        });
      }
      setVersion((v) => v + 1);
    },
    [nodes],
  );

  // A fresh ctx each render so RootContext.Provider notifies consumers on
  // every Root re-render — including the version bump from `toggleCollapse`,
  // which mutates `node.collapsed` in place and would otherwise not produce
  // any reference change for the Provider to detect.
  const ctx: RootContextValue = {
    nodes,
    focusedId,
    setFocused,
    toggleCollapse,
    instanceId,
    virtualized,
    sticky,
  };

  return <RootContext.Provider value={ctx}>{children}</RootContext.Provider>;
}

export interface ContentProps {
  children: () => ReactNode;
}

/**
 * Slot/marker. Its render-prop is the per-node template: it must return a
 * `<JsonViewer.Property>` composing a `<Line>` and a `<Children>`. The library
 * calls it once per rendered row, inside a `LineContext` provider.
 */
function Content(_props: ContentProps): null {
  return null;
}
Content.displayName = 'JsonViewer.Content';

function findContentRenderer(children: ReactNode): (() => ReactNode) | null {
  let found: (() => ReactNode) | null = null;
  let hasContent = false;
  Children.forEach(children, (child) => {
    if (isValidElement(child) && child.type === Content) {
      hasContent = true;
      const renderer = (child.props as ContentProps).children;
      if (renderer) found = renderer;
    }
  });
  if (!hasContent) return null;
  if (!found) {
    throw new Error('JsonViewer.Content requires a render-prop child');
  }
  return found;
}

export interface ViewportProps extends HTMLAttributes<HTMLDivElement> {
  children?: ReactNode;
  render?: useRender.RenderProp;
}

const Viewport = forwardRef<HTMLDivElement, ViewportProps>(function Viewport(
  {
    className,
    style,
    children,
    onScroll: userOnScroll,
    onKeyDown: userOnKeyDown,
    onFocus: userOnFocus,
    onBlur: userOnBlur,
    role,
    render,
    ...rest
  },
  forwardedRef,
) {
  const renderRow = findContentRenderer(children);
  if (!renderRow) {
    throw new Error('JsonViewer.Viewport requires a JsonViewer.Content child');
  }
  const {
    nodes,
    focusedId,
    setFocused,
    toggleCollapse,
    instanceId,
    virtualized,
    sticky,
  } = useRoot();
  const totalLines = nodes.length === 0 ? 0 : nodes[0]!.subtreeLines;
  const shouldFocusDomRef = useRef(false);
  // The focused row's DOM element from the previous commit, plus whether it
  // owned DOM focus then. If a later commit observes that element disconnected
  // from the document, the row was unmounted by React (virtualization eviction
  // or a re-key into a different parent) — restore focus to whatever element
  // currently represents the focused row.
  const prevFocusedElRef = useRef<Element | null>(null);
  const prevFocusedElHadFocusRef = useRef(false);
  const [hasFocusWithin, setHasFocusWithin] = useState(false);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  // Doc-space scroll position is the source of truth. The DOM `scrollTop` is
  // derived as `round(docScrollTop / factor)` each render. Keeping doc-space
  // as state means `factor` drift (e.g. while streaming grows `totalLines`)
  // does not silently move the position — the visual content stays put while
  // only the scrollbar thumb re-rounds.
  const [docScrollTop, setDocScrollTop] = useState(0);
  const [containerHeight, setContainerHeight] = useState(560);
  // The DOM `scrollTop` value of our last programmatic write that has not yet
  // been observed back as a `scroll` event. `onScroll` compares against it to
  // tell its own echo apart from a real user scroll — a boolean flag could not,
  // because the browser coalesces a programmatic write and a user scroll in the
  // same frame into a single event (which then carries the user's value).
  const expectedScrollTopRef = useRef<number | null>(null);
  // Mirror of the DOM `scrollTop`, kept in sync without reading it: updated on
  // every `scroll` event and after each programmatic write. The scrollbar-sync
  // effect compares against this instead of touching `el.scrollTop`, which in a
  // layout effect would force a synchronous reflow of the just-committed sticky
  // DOM every frame (a measured scroll hot spot).
  const domScrollTopRef = useRef(0);
  // Current render values, mirrored into refs so the real-time sticky-highlight
  // override (`syncStickyHighlight`) reads live data from event handlers /
  // effects without being recreated each render.
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;
  const factorRef = useRef(1);
  const stickyRef = useRef(sticky);
  stickyRef.current = sticky;

  const setRefs = useCallback(
    (el: HTMLDivElement | null) => {
      viewportRef.current = el;
      if (typeof forwardedRef === 'function') forwardedRef(el);
      else if (forwardedRef) forwardedRef.current = el;
    },
    [forwardedRef],
  );

  useLayoutEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    setContainerHeight(Math.round(el.clientHeight));
    const ro = new ResizeObserver((entries) => {
      for (const e of entries) setContainerHeight(Math.round(e.contentRect.height));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Geometry. When fullHeight exceeds SAFE_MAX_SPACER_HEIGHT, the spacer is
  // capped and `factor` > 1 turns the scrollbar into a coarse navigator. The
  // row/wrapper render path is identical regardless of factor (see `absY`
  // below); factor only feeds the scrollbar mapping and the single
  // `translateY` offset that shifts the rendered window into the capped
  // spacer.
  const fullHeight = totalLines * ROW_HEIGHT;
  // Non-virtualized mode renders every row to the DOM, so the spacer can grow
  // to the natural document height — the SAFE_MAX_SPACER_HEIGHT cap (and the
  // matching `factor` mapping) only exists to keep virtualized mode within
  // browser element-coord limits. In non-virtualized mode the DOM size will
  // bound the document long before the spacer cap would.
  const spacerHeight = virtualized
    ? Math.max(Math.min(fullHeight, SAFE_MAX_SPACER_HEIGHT), ROW_HEIGHT)
    : Math.max(fullHeight, ROW_HEIGHT);
  const scrollRange = Math.max(1, spacerHeight - containerHeight);
  const docRange = Math.max(0, fullHeight - containerHeight);
  const factor =
    !virtualized || docRange === 0 || fullHeight <= SAFE_MAX_SPACER_HEIGHT
      ? 1
      : docRange / scrollRange;
  // DOM scrollTop is derived from docScrollTop (the state).
  //  - factor 1: used exactly as-is. A real DOM `scrollTop` is fractional on
  //    fractional-DPI / zoomed displays; an exact derivation means that after
  //    a user drag `scrollTop` already equals the DOM value the drag produced,
  //    so the sync effect below is a no-op — no echo write, hence nothing for
  //    a coalesced user scroll to collide with.
  //  - factor > 1: rounded to an integer. The browser stores an integer
  //    scrollTop exactly, so `el.scrollTop === scrollTop` holds and the
  //    rendered window stays bit-stable as `factor` drifts while streaming
  //    grows `totalLines` (see jitter.browser.test.tsx). The rounding wobble
  //    passes through `translateY` and cancels in the row/wrapper composition.
  const scrollTop = factor === 1 ? docScrollTop : Math.round(docScrollTop / factor);
  factorRef.current = factor;

  // Reconcile the `data-sticky` / `data-sticky-last` highlight to the *live*
  // scroll position (`el.scrollTop`), independent of React's lagged
  // `docScrollTop`. The CSS `position: sticky` pinning is real-time, but the
  // React-rendered highlight lags during fast scroll (no `flushSync`), so the
  // accent bar can flash on rows that aren't pinned yet. Running this in the same
  // domain as the pin (the `scroll` event, plus a post-commit pass for rows React
  // just mounted) keeps the two in lockstep. At rest it matches the React
  // baseline exactly, so it's a no-op.
  const syncStickyHighlight = useCallback(() => {
    const el = viewportRef.current;
    if (!el || !stickyRef.current) return;
    // `domScrollTopRef` mirrors the live `el.scrollTop` (set in `onScroll` and by
    // the scrollbar-sync effect) — use it instead of reading `el.scrollTop`, which
    // in a layout effect would force a synchronous reflow every commit.
    const f = factorRef.current;
    const realDoc = f === 1 ? domScrollTopRef.current : domScrollTopRef.current * f;
    const { stuckIds, deepestStuckId } = computeStuckChain(nodesRef.current, realDoc);
    // Clear current marks, then set from the live scroll. Both passes touch only
    // a few elements (the pinned chain is O(depth)).
    el.querySelectorAll('[data-sticky], [data-sticky-last]').forEach((m) => {
      m.removeAttribute('data-sticky');
      m.removeAttribute('data-sticky-last');
    });
    for (const id of stuckIds) {
      // Property (treeitem) carries the id; its first child is the header Line
      // (the template is `Property > Line + Children`).
      const line = document.getElementById(`${instanceId}-line-${id}`)?.firstElementChild;
      if (!line) continue;
      line.setAttribute('data-sticky', '');
      if (id === deepestStuckId) line.setAttribute('data-sticky-last', '');
    }
  }, [instanceId]);

  // The inverse-sticky window applies to every virtualized viewer; the nested
  // sticky-header chain renders inside it (the headers are still `position:
  // sticky` against the viewport, and compose identically at rest). Computed
  // here so `onScroll` / the wheel handler below can decide whether to skip
  // `flushSync`.
  const useInverseSticky = virtualized && totalLines > 0;

  // Keep the DOM scrollbar in sync with the derived `scrollTop`. Fires when
  // `docScrollTop` changes for a non-scroll reason (keyboard nav, sticky
  // toggle) and when `factor` shifts under streaming. The position we write is
  // recorded in `expectedScrollTopRef` so `onScroll` can drop the resulting
  // echo without round-tripping the value back through event conversion.
  useLayoutEffect(() => {
    const el = viewportRef.current;
    // Compare against the tracked DOM position rather than reading `el.scrollTop`
    // (a forced reflow). On a user scroll the DOM already matches the derived
    // `scrollTop`, so this returns without touching layout; only a non-scroll
    // change (keyboard nav, sticky toggle, `factor` shift, wheel) writes.
    if (!el || domScrollTopRef.current === scrollTop) return;
    el.scrollTop = scrollTop;
    // Read back: the browser may clamp/quantise the written value, and the
    // echo `scroll` event will carry that stored value, not what we assigned.
    const applied = el.scrollTop;
    expectedScrollTopRef.current = applied;
    domScrollTopRef.current = applied;
  }, [scrollTop]);

  // After every commit (a scroll/wheel/stream/collapse change React just
  // produced), reconcile the highlight to the live scroll — before paint, and
  // after the scrollbar-sync effect above has written `el.scrollTop`. Catches
  // rows React just mounted and overrides any lagged React-rendered highlight.
  useLayoutEffect(() => {
    syncStickyHighlight();
  });

  // Click-to-collapse on a sticky header should keep the row pinned at the
  // viewport y where the user clicked. setDocScrollTop runs synchronously
  // alongside the collapse so the next render uses both the new tree and
  // new doc position in the same React batch.
  const handleStickyToggle = useCallback(
    (id: number, lineIdx: number, slot: number) => {
      const targetDoc = Math.max(0, (lineIdx - slot) * ROW_HEIGHT);
      setDocScrollTop(targetDoc);
      // toggleCollapse may repair focus up to `id` when the focused row
      // was a hidden descendant — make sure DOM focus follows.
      shouldFocusDomRef.current = true;
      toggleCollapse(id);
    },
    [toggleCollapse],
  );

  // Scroll a line into the visible band if it's outside it. The top
  // `depth * ROW_HEIGHT` of the viewport is reserved for sticky-pinned
  // ancestors, so a row at that depth must clear that gutter to be visible —
  // otherwise it slides under the sticky headers and looks lost.
  const ensureLineVisible = useCallback(
    (lineIdx: number, depth: number) => {
      const lineTop = lineIdx * ROW_HEIGHT;
      const lineBottom = lineTop + ROW_HEIGHT;
      const stickyGutter = depth * ROW_HEIGHT;
      const visibleTop = docScrollTop + stickyGutter;
      const visibleBottom = docScrollTop + containerHeight;
      let targetDoc = -1;
      if (lineTop < visibleTop) targetDoc = Math.max(0, lineTop - stickyGutter);
      else if (lineBottom > visibleBottom) targetDoc = Math.max(0, lineBottom - containerHeight);
      if (targetDoc < 0) return;
      setDocScrollTop(targetDoc);
    },
    [docScrollTop, containerHeight],
  );

  const moveFocus = useCallback(
    (id: number) => {
      const lineIdx = getNodeLineIdx(nodes, id);
      if (lineIdx !== null) ensureLineVisible(lineIdx, getRenderDepth(nodes, id));
      shouldFocusDomRef.current = true;
      setFocused(id);
    },
    [nodes, ensureLineVisible, setFocused],
  );

  const onKeyDown: KeyboardEventHandler<HTMLDivElement> = (e) => {
    userOnKeyDown?.(e);
    if (e.defaultPrevented) return;
    if (nodes.length === 0) return;

    const startCursor: LineCursor | null =
      focusedId !== null && nodes[focusedId]
        ? { id: focusedId, depth: getRenderDepth(nodes, focusedId), kind: 'open' }
        : firstOpenLine(nodes);
    if (!startCursor) return;
    const node = nodes[startCursor.id]!;
    const c = node.type === 'object' || node.type === 'array' ? (node as ContainerNode) : null;

    switch (e.key) {
      case 'ArrowDown': {
        e.preventDefault();
        if (e.metaKey) {
          const last = lastOpenLine(nodes);
          if (last) moveFocus(last.id);
          return;
        }
        const next = focusedId === null ? startCursor : nextOpenLine(nodes, startCursor);
        if (next) moveFocus(next.id);
        return;
      }
      case 'ArrowUp': {
        e.preventDefault();
        const prev = focusedId === null ? startCursor : prevOpenLine(nodes, startCursor);
        if (prev) moveFocus(prev.id);
        return;
      }
      case 'ArrowRight': {
        e.preventDefault();
        if (focusedId === null) {
          moveFocus(startCursor.id);
          return;
        }
        if (!c || c.childIds.length === 0) return;
        if (c.collapsed) {
          shouldFocusDomRef.current = true;
          toggleCollapse(startCursor.id);
        } else moveFocus(c.childIds[0]!);
        return;
      }
      case 'ArrowLeft': {
        e.preventDefault();
        if (focusedId === null) {
          moveFocus(startCursor.id);
          return;
        }
        if (c && !c.collapsed && c.childIds.length > 0) {
          shouldFocusDomRef.current = true;
          toggleCollapse(startCursor.id);
          return;
        }
        let pId = node.parentId;
        while (pId !== -1) {
          const p = nodes[pId]!;
          const isContainer = p.type === 'object' || p.type === 'array';
          if (!isContainer || !(p as ContainerNode).transparent) break;
          pId = p.parentId;
        }
        if (pId !== -1) moveFocus(pId);
        return;
      }
      case 'Home': {
        e.preventDefault();
        const first = firstOpenLine(nodes);
        if (first) moveFocus(first.id);
        return;
      }
      case 'End': {
        e.preventDefault();
        const last = lastOpenLine(nodes);
        if (last) moveFocus(last.id);
        return;
      }
      case 'Enter':
      case ' ': {
        e.preventDefault();
        if (focusedId === null) {
          moveFocus(startCursor.id);
          return;
        }
        if (c && c.childIds.length > 0) {
          shouldFocusDomRef.current = true;
          toggleCollapse(startCursor.id);
        }
        return;
      }
    }
  };

  const onScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const next = e.currentTarget.scrollTop;
    // The DOM is now at `next` — record it so the scrollbar-sync effect can
    // detect "already in sync" without reading `scrollTop` back.
    domScrollTopRef.current = next;
    // A position matching our last programmatic write is that write's echo;
    // anything else is a real user scroll (see `expectedScrollTopRef`). Either
    // way the expectation is now spent, so clear it.
    if (next === expectedScrollTopRef.current) {
      expectedScrollTopRef.current = null;
    } else {
      expectedScrollTopRef.current = null;
      const nextDoc = factor === 1 ? next : next * factor;
      if (useInverseSticky) {
        // Inverse-sticky path: the window is `position: sticky`, so a frame of
        // render lag pins the overscan buffer to the viewport edge rather than
        // flashing blank — no synchronous commit needed, let the update batch.
        // Applied at factor>1 too (drag): the sticky window covers it instead
        // of `flushSync`.
        setDocScrollTop(nextDoc);
      } else {
        // `scroll` is a continuous-priority event — a plain `setState` here is
        // scheduled, not flushed before paint, so the rendered window lags the
        // native scroll by a frame and a fast drag flashes blank. `flushSync`
        // commits within the scroll event, in lockstep with the native scroll.
        // Still required for the compressed (`factor>1`) drag: its per-frame
        // doc travel (1 thumb-px = `factor` doc-px) outruns the buffer.
        flushSync(() => setDocScrollTop(nextDoc));
      }
    }
    // Reconcile the highlight to this real scroll position synchronously, in the
    // same frame the browser pins — so the accent bar can't lag the pin.
    syncStickyHighlight();
    userOnScroll?.(e);
  };

  // Pixel-precise wheel: when clipping is active, prevent native scaled scroll
  // and advance the document offset by exactly deltaY. The layout effect above
  // re-syncs the DOM scrollbar to the derived `scrollTop`.
  useEffect(() => {
    const el = viewportRef.current;
    if (!el || factor === 1) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const advance = () =>
        setDocScrollTop((cur) => Math.max(0, Math.min(docRange, cur + e.deltaY)));
      if (useInverseSticky) {
        // Wheel advances `docScrollTop` by real-px `deltaY` (small per event),
        // which fits inside the inverse-sticky buffer — skip the synchronous
        // commit. Trades ~1 frame of input latency for cheaper renders; the
        // sticky window covers any transient docScrollTop/scrollTop mismatch.
        advance();
      } else {
        // Same reasoning as `onScroll`: commit synchronously so the window does
        // not lag the wheel delta by a frame.
        flushSync(advance);
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [factor, docRange, useInverseSticky]);

  const startIdx = virtualized
    ? Math.max(0, Math.floor(docScrollTop / ROW_HEIGHT) - OVERSCAN)
    : 0;
  const endIdx = virtualized
    ? Math.min(totalLines, Math.ceil((docScrollTop + containerHeight) / ROW_HEIGHT) + OVERSCAN)
    : totalLines;

  // Offsets the rendered window into the capped spacer: with the browser at
  // `scrollTop`, a child at spacer-y `K*RH + translateY` (see `absY`) paints
  // at viewport-y `K*RH - docScrollTop`. Zero when factor==1 (no cap).
  const translateY = scrollTop - docScrollTop;

  // Pinned ancestor chain (drives the `pinned` flag below) and the deepest row
  // that has visually stuck to its sticky-top (`data-sticky-last`), from the
  // committed `docScrollTop`. The `data-sticky` highlight is also derived here as
  // a baseline, but reconciled to the live scroll by `syncStickyHighlight` (see
  // below) so it doesn't lag during fast scroll.
  const { chainIds: pinnedChainIds, deepestStuckId: deepestVisuallyStickyId } = computeStuckChain(
    nodes,
    docScrollTop,
  );
  const pinnedSet = new Set(pinnedChainIds);

  // Determine which row should carry tabIndex=0. Roving tabindex pattern: only
  // one tab stop in the tree. If `focusedId` points to a row that's rendered
  // (in the visible window OR sticky-pinned as an ancestor), that row owns the
  // tab stop. Otherwise fall back to the first pinned ancestor, then to the
  // first open line in the tree.
  let effectiveFocusedId: number | null = null;
  if (focusedId !== null) {
    const focusedLineIdx = getNodeLineIdx(nodes, focusedId);
    const focusedRendered =
      pinnedSet.has(focusedId) ||
      (focusedLineIdx !== null && focusedLineIdx >= startIdx && focusedLineIdx < endIdx);
    if (focusedRendered) effectiveFocusedId = focusedId;
  }
  if (effectiveFocusedId === null) {
    if (pinnedChainIds.length > 0) {
      effectiveFocusedId = pinnedChainIds[0]!;
    } else {
      const first = firstOpenLine(nodes);
      if (first) effectiveFocusedId = first.id;
    }
  }

  // Flow layout. Only the visible window is rendered, in normal document flow,
  // inside one absolutely-positioned container whose top is the sole
  // factor-affected coordinate (see `mainContent`). Non-window siblings are
  // skipped with NO spacer; the bulk skip is compensated by that container's
  // top. Container header rows are `position:sticky` — CSS pins the ancestor
  // chain and does the push-up hand-off natively (the `Property` wrapper is a
  // plain in-flow block whose height is the sum of its rows; it extends past
  // the viewport while the window is inside it, so the header stays pinned
  // until the subtree's last descendant scrolls past). Every other row is a
  // static fixed-height block. A node is rendered iff its line span overlaps
  // the window; an ancestor container whose subtree spans the window still
  // emits its (sticky) header row even though that row's line is above the
  // window.
  const overlapsWindow = (line: number, sub: number) =>
    line + sub > startIdx && line < endIdx;

  const renderNode = (id: number, lineIdx: number, depth: number): ReactNode => {
    const node = nodes[id];
    if (!node) return null;
    const subtree = node.subtreeLines;
    if (!overlapsWindow(lineIdx, subtree)) return null;

    const isContainer = node.type === 'object' || node.type === 'array';
    const c = isContainer ? (node as ContainerNode) : null;
    const isExpanded = c !== null && !c.collapsed && c.childIds.length > 0;
    const isTransparent = c?.transparent === true;
    const parent = node.parentId >= 0 ? nodes[node.parentId]! : null;

    // Transparent container: no own row; pass children through at same depth.
    if (isExpanded && isTransparent) {
      const out: ReactNode[] = [];
      const childBase = lineIdx; // no own open row
      const { idx, before } = childAtOffset(nodes, c!, startIdx - childBase);
      let cursor = childBase + before;
      for (let j = idx; j < c!.childIds.length; j++) {
        if (cursor >= endIdx) break; // past the window; later siblings can't overlap
        const cid = c!.childIds[j]!;
        const r = renderNode(cid, cursor, depth);
        if (r != null) out.push(r);
        cursor += nodes[cid]!.subtreeLines;
      }
      return out.length > 0 ? <>{out}</> : null;
    }

    // Non-transparent node: its own header row, plus — for an expanded
    // container — a `Children` group of recursively-rendered descendants.

    // `pinned` (ancestor chain currently covering the viewport) drives the
    // `data-sticky` highlight, the deepest-pinned marker, and the
    // collapse-anchor toggle. Only container rows that have children are
    // `position:sticky`; primitives and empty containers are static.
    const pinned = pinnedSet.has(id);
    const stickyRow = sticky && c !== null && c.childIds.length > 0;

    // Recurse into children, and — for an expanded container — build its
    // trailing close row. Both are slotted into `<Children>`'s role="group".
    let interior: ReactNode = null;
    let closeRow: ReactNode = null;
    if (isExpanded) {
      const childNodes: ReactNode[] = [];
      const childBase = lineIdx + 1; // first child sits below this open row
      const { idx, before } = childAtOffset(nodes, c!, startIdx - childBase);
      let cursor = childBase + before;
      for (let j = idx; j < c!.childIds.length; j++) {
        if (cursor >= endIdx) break; // past the window; later siblings can't overlap
        const cid = c!.childIds[j]!;
        const r = renderNode(cid, cursor, depth + 1);
        if (r != null) childNodes.push(r);
        cursor += nodes[cid]!.subtreeLines;
      }
      interior = childNodes;

      // The close row terminates the subtree (line `lineIdx + subtree - 1`).
      // Rendered via the same render-prop — `Property` makes it `role="none"`
      // — only when its own line falls inside the window.
      const closeLineIdx = lineIdx + subtree - 1;
      if (closeLineIdx >= startIdx && closeLineIdx < endIdx) {
        const closeCtx: LineContextValue = {
          node,
          parent,
          kind: 'close',
          depth,
          lineIdx: closeLineIdx,
          isSticky: false,
          isStickyLast: false,
          position: 'static',
          toggle: () => toggleCollapse(id),
          isFocused: false,
          hasFocus: false,
          focus: () => moveFocus(id),
          syncFocus: () => setFocused(id),
          lineId: `${instanceId}-line-${id}`,
        };
        closeRow = (
          <LineContext.Provider key={`c-${id}`} value={closeCtx}>
            <RenderTreeProvider value={EMPTY_RENDER_TREE}>
              {renderRow()}
            </RenderTreeProvider>
          </LineContext.Provider>
        );
      }
    }

    const openCtx: LineContextValue = {
      node,
      parent,
      kind: 'open',
      depth,
      lineIdx,
      isSticky: sticky && pinned && (lineIdx - depth) * ROW_HEIGHT < docScrollTop,
      isStickyLast: sticky && id === deepestVisuallyStickyId,
      position: stickyRow ? 'sticky' : 'static',
      top: stickyRow
        ? 'calc(var(--json-viewer-depth) * var(--json-viewer-line-height))'
        : undefined,
      // Negative bottom margin on the `Children` group — shrinks the
      // container's flow footprint by one row so the pinned header hands off
      // early; the `paddingBottom` below compensates. Only when a close row is
      // actually rendered in flow here.
      marginBottom:
        sticky && closeRow != null ? 'calc(-1 * var(--json-viewer-line-height))' : undefined,
      // Compensates the group's negative margin so flow height is unchanged.
      paddingBottom:
        sticky && closeRow != null ? 'var(--json-viewer-line-height)' : undefined,
      zIndex: stickyRow ? 100 - depth : undefined,
      toggle: pinned
        ? () => handleStickyToggle(id, lineIdx, depth)
        : () => toggleCollapse(id),
      isFocused: id === effectiveFocusedId,
      hasFocus: id === effectiveFocusedId && hasFocusWithin,
      focus: () => moveFocus(id),
      syncFocus: () => setFocused(id),
      lineId: `${instanceId}-line-${id}`,
    };

    return (
      <LineContext.Provider key={`p-${id}`} value={openCtx}>
        <RenderTreeProvider value={{ interior, closeRow }}>{renderRow()}</RenderTreeProvider>
      </LineContext.Provider>
    );
  };

  const spacerChildren: ReactNode = nodes.length > 0 ? renderNode(0, 0, 0) : null;

  // The window container is the ONE factor-affected coordinate. Before the
  // first visible line the recursion emits exactly one (sticky) open row per
  // non-transparent ancestor of that line — `getLineAt(startIdx).path` is
  // precisely that ancestor list. Positioning the container at
  // `startIdx*RH + translateY − path.length*RH` makes that compensated
  // pre-flow cancel, so the first visible line lands at `startIdx*RH −
  // docScrollTop`; every later line follows from exact ROW_HEIGHT flow
  // stacking. `translateY` is 0 at factor==1 and the single capped-spacer
  // offset at factor>1.
  let windowTop = 0;
  let stickyWindowH = 0;
  if (nodes.length > 0 && totalLines > 0) {
    const firstLine = Math.min(Math.max(0, startIdx), totalLines - 1);
    const at = getLineAt(firstLine, nodes);
    const preFlow = (at ? at.path.length : 0) * ROW_HEIGHT;
    windowTop = startIdx * ROW_HEIGHT + translateY - preFlow;
    // Real-px height of the rendered window: the pre-flow ancestor rows plus
    // the windowed lines. Feeds the inverse-sticky insets below.
    stickyWindowH = preFlow + (endIdx - startIdx) * ROW_HEIGHT;
  }
  // Inverse-sticky geometry (used only when `useInverseSticky`). The window
  // sticks to whichever viewport edge it scrolls toward via equal negative
  // top/bottom insets; the positive part of its offset is a spacer div and the
  // negative part (possible at `factor>1`) rides on the window's `marginTop`.
  const stickyInset = Math.min(0, containerHeight - stickyWindowH);
  const stickyTopSpacer = Math.max(0, windowTop);
  const stickyNegPull = Math.min(0, windowTop);

  // Restore DOM focus to the focused row after commits where:
  //  - user interaction (click, keyboard, collapse toggle) set
  //    `shouldFocusDomRef` so the new row gets focus,
  //  - or React unmounted the focused row from under us (virtualization
  //    eviction, or a re-key from a parent change) — detected by checking
  //    whether the previous commit's focused element is still in the DOM.
  // Runs on every commit; the `shouldFocusDomRef` guard keeps background
  // notifies (streaming) from stealing focus.
  useLayoutEffect(() => {
    if (focusedId === null) {
      prevFocusedElRef.current = null;
      prevFocusedElHadFocusRef.current = false;
      return;
    }
    const el = document.getElementById(`${instanceId}-line-${focusedId}`);
    const prevEl = prevFocusedElRef.current;

    // React removed the previously focused element. Browser dropped focus to
    // body; we want to restore focus when a new element is available.
    if (prevEl && prevEl !== el && !prevEl.isConnected && prevFocusedElHadFocusRef.current) {
      shouldFocusDomRef.current = true;
    }

    if (shouldFocusDomRef.current && el) {
      const active = document.activeElement;
      // Don't steal focus if the user moved it to an element outside the
      // viewer (e.g. clicked a button) while the row was offscreen.
      const focusOutside =
        active && active !== document.body && !viewportRef.current?.contains(active);
      shouldFocusDomRef.current = false;
      if (!focusOutside && el !== active) el.focus({ preventScroll: true });
    }

    prevFocusedElRef.current = el;
    prevFocusedElHadFocusRef.current = el !== null && el === document.activeElement;
  });

  const mainContent: ReactNode = useInverseSticky ? (
    // Inverse-sticky window: one `position: sticky` block pinned to whichever
    // viewport edge it scrolls toward (equal negative `top`/`bottom` insets),
    // so render lag shows stale overscan rows instead of blank. The positive
    // part of the window offset is a spacer div; the negative part — possible
    // at `factor>1`, where the compressed `translateY` can pull `windowTop`
    // above the spacer top — rides on the window's `marginTop`. `overflow:
    // clip` (which, unlike `hidden`/`auto`, is NOT a scroll container and so
    // does not capture the sticky) absorbs the window's bottom overflow near
    // the document end without extending the scroll range.
    <div style={{ height: spacerHeight, position: 'relative', overflow: 'clip' }}>
      <div style={{ height: stickyTopSpacer }} />
      <div
        style={{
          position: 'sticky',
          top: stickyInset,
          bottom: stickyInset,
          marginTop: stickyNegPull,
          // Lock the sticky box to the line-count height it's positioned for.
          // `position: sticky` resolves against its own content height, so a
          // collapse animation (which keeps rendering the closing subtree's
          // full snapshot while `totalLines` has already snapped to collapsed)
          // would otherwise inflate the box and mis-resolve the window for a
          // frame. With a fixed height the snapshot overflows instead of growing
          // the box, so the window stays put. Steady state: content == this, so
          // it's a no-op.
          height: stickyWindowH,
        }}
      >
        {spacerChildren}
      </div>
    </div>
  ) : (
    <div style={{ height: spacerHeight, position: 'relative' }}>
      <div style={{ position: 'absolute', top: windowTop, left: 0, right: 0 }}>
        {spacerChildren}
      </div>
    </div>
  );

  // `--json-viewer-line-height` exposes the JS ROW_HEIGHT once at the top level so the
  // sticky open `top` can be composed in CSS as
  // `calc(var(--json-viewer-depth) * var(--json-viewer-line-height))`. It must mirror the JS
  // constant (geometry/virtualization read ROW_HEIGHT directly), so it is an
  // internal compositional detail, not a theming knob.
  const mergedStyle = {
    position: 'relative',
    overflow: 'auto',
    overscrollBehavior: 'none',
    scrollbarGutter: 'stable',
    contain: 'strict',
    boxSizing: 'border-box',
    '--json-viewer-line-height': `${ROW_HEIGHT}px`,
    ...style,
  } as CSSProperties;

  const onFocus: FocusEventHandler<HTMLDivElement> = (e) => {
    setHasFocusWithin(true);
    userOnFocus?.(e);
  };

  const onBlur: FocusEventHandler<HTMLDivElement> = (e) => {
    // Only flip off when focus moves outside the viewer. Focus moves between
    // rows inside fire blur with relatedTarget pointing at the new row, which
    // is still inside `viewportRef`, so we keep `hasFocusWithin` true.
    const next = e.relatedTarget as Node | null;
    if (!next || !viewportRef.current?.contains(next)) {
      setHasFocusWithin(false);
    }
    userOnBlur?.(e);
  };

  return useRender({
    render,
    ref: setRefs,
    defaultTagName: 'div',
    props: {
      className,
      style: mergedStyle,
      role: role ?? 'tree',
      onScroll,
      onKeyDown,
      onFocus,
      onBlur,
      ...rest,
      children: mainContent,
    },
  });
});

export { Root, Viewport, Content };
export { Line, Trigger, LineContent, Property, Children } from './Line';

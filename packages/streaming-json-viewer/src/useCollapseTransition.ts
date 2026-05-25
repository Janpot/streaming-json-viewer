import { useCallback, useLayoutEffect, useRef, useState } from 'react';

/**
 * Lifecycle phase of a collapsible `<JsonViewer.Children>` group.
 *
 * - `'starting'` — the one-frame pre-open state (carries `data-starting-style`)
 * - `'open'` — expanded
 * - `'ending'` — closing (carries `data-ending-style`); the group is still
 *   mounted while its CSS transition runs.
 */
export type CollapseStatus = 'open' | 'starting' | 'ending';

export interface UseCollapseTransitionResult {
  /** Whether the group should be rendered at all. */
  mounted: boolean;
  status: CollapseStatus;
  /** True for the whole span of an open or close transition (until the
   * group's CSS transitions/animations settle) — drives `data-transitioning`,
   * which a height-based collapse keys `overflow: hidden` off of. */
  transitioning: boolean;
  /** Callback ref to attach to the group element. */
  setGroupRef: (el: HTMLElement | null) => void;
}

/**
 * Drives the mount lifecycle of a collapsible group so it can transition
 * open and closed. On collapse the group stays mounted (replaying its last
 * expanded content) until its own CSS transitions/animations settle, then
 * unmounts. With no transition CSS it collapses immediately.
 */
export function useCollapseTransition(open: boolean): UseCollapseTransitionResult {
  const [mounted, setMounted] = useState(open);
  const [status, setStatus] = useState<CollapseStatus>(open ? 'open' : 'ending');
  const [transitioning, setTransitioning] = useState(false);

  const elRef = useRef<HTMLElement | null>(null);
  // Bumped on every open/close flip, so async resolutions (rAF callbacks,
  // `Animation.finished` promises) scheduled by a superseded phase no-op
  // instead of acting on stale intent.
  const tokenRef = useRef(0);
  const rafRef = useRef<number | null>(null);
  // The `open` value the layout effect last acted on — guards the first run
  // (no entry animation on mount) and re-runs caused by the `mounted` dep.
  const prevOpenRef = useRef(open);

  const setGroupRef = useCallback((el: HTMLElement | null) => {
    elRef.current = el;
  }, []);

  useLayoutEffect(() => {
    if (prevOpenRef.current === open) return;
    prevOpenRef.current = open;

    tokenRef.current += 1;
    const token = tokenRef.current;
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    rafRef.current = null;

    // Run `done` once the group's own transitions/animations settle. The rAF
    // gives a just-applied style change a frame to register as a transition
    // before `getAnimations()` is read; an empty list (no transition CSS)
    // resolves immediately, so the phase ends without delay.
    const whenSettled = (done: () => void) => {
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        if (tokenRef.current !== token) return;
        const el = elRef.current;
        const anims = el ? el.getAnimations({ subtree: false }) : [];
        Promise.allSettled(anims.map((a) => a.finished)).then(() => {
          if (tokenRef.current === token) done();
        });
      });
    };

    if (open) {
      setTransitioning(true);
      if (mounted) {
        // Re-opened mid-close: still painted — transition straight back
        // without replaying the starting-style frame.
        setStatus('open');
        whenSettled(() => setTransitioning(false));
      } else {
        // Fresh mount: paint one frame carrying `data-starting-style`, then
        // drop it so the CSS transition runs from that starting style.
        setMounted(true);
        setStatus('starting');
        rafRef.current = requestAnimationFrame(() => {
          rafRef.current = null;
          if (tokenRef.current !== token) return;
          setStatus('open');
          whenSettled(() => setTransitioning(false));
        });
      }
      return;
    }

    // Closing. The group is already painted open, so applying
    // `data-ending-style` transitions from there; unmount once it settles.
    setStatus('ending');
    setTransitioning(true);
    whenSettled(() => setMounted(false));
  }, [open, mounted]);

  // Cancel any pending rAF and invalidate pending resolutions on unmount.
  useLayoutEffect(() => {
    return () => {
      tokenRef.current += 1;
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    };
  }, []);

  return { mounted, status, transitioning, setGroupRef };
}

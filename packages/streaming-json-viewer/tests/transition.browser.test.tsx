import { afterEach, describe, expect, test } from 'vitest';
import { render } from 'vitest-browser-react';
import { userEvent } from 'vitest/browser';
import { JsonViewer } from 'streaming-json-viewer';
import { settle } from './helpers/raf';

/** A minimal non-virtualized viewer with a styleable `role="group"`. */
interface ViewerProps {
  value: unknown;
  sticky?: boolean;
}

function Viewer({ value, sticky = false }: ViewerProps) {
  return (
    <JsonViewer.Root value={value} virtualized={false} sticky={sticky}>
      <JsonViewer.Viewport
        className="tv-viewport"
        aria-label="JSON tree"
        style={{ height: 240 }}
      >
        <JsonViewer.Content>
          {() => (
            <JsonViewer.Property className="tv-property">
              <JsonViewer.Line className="tv-line">
                <JsonViewer.Trigger className="tv-trigger">
                  <i />
                </JsonViewer.Trigger>
                <JsonViewer.LineContent />
              </JsonViewer.Line>
              <JsonViewer.Children className="tjv-group" />
            </JsonViewer.Property>
          )}
        </JsonViewer.Content>
      </JsonViewer.Viewport>
    </JsonViewer.Root>
  );
}

const groups = () => document.querySelectorAll('[role="group"]');
const rootGroup = () => document.querySelector('[role="group"]') as HTMLElement | null;
const rootLine = () =>
  document.querySelector('[role="treeitem"][aria-level="1"] > .tv-line') as HTMLElement;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** test-styles.css disables all transitions globally; re-enable one on the
 * group (class selector + `!important` outranks the `* { transition: none }`
 * reset) so the close path actually waits on a CSS transition. */
function injectGroupTransition(durationMs = 120) {
  const style = document.createElement('style');
  style.dataset.testStyle = '';
  style.textContent = `
    .tjv-group { transition: opacity ${durationMs}ms linear !important; }
    .tjv-group[data-ending-style] { opacity: 0; }
  `;
  document.head.appendChild(style);
}

afterEach(() => {
  document.querySelectorAll('style[data-test-style]').forEach((s) => s.remove());
});

describe('collapse/expand transitions', () => {
  test('an expanded group carries data-open and is not inert', async () => {
    await render(<Viewer value={{ a: 1, b: 2 }} />);
    const g = rootGroup();
    expect(g).not.toBeNull();
    expect(g).toHaveAttribute('data-open');
    expect(g).not.toHaveAttribute('data-closed');
    expect(g!.hasAttribute('inert')).toBe(false);
  });

  test('collapse with no transition CSS unmounts the group', async () => {
    await render(<Viewer value={{ a: 1, b: 2 }} />);
    expect(groups()).toHaveLength(1);
    await userEvent.click(rootLine());
    await settle(3);
    expect(groups()).toHaveLength(0);
  });

  test('collapse keeps the group mounted and inert while a transition runs, then unmounts', async () => {
    injectGroupTransition();
    await render(<Viewer value={{ a: 1, b: 2 }} />);
    await userEvent.click(rootLine());
    await settle(2);
    // Mid-transition: still mounted, marked closing.
    const g = rootGroup();
    expect(g).not.toBeNull();
    expect(g).toHaveAttribute('data-closed');
    expect(g).toHaveAttribute('data-ending-style');
    expect(g).toHaveAttribute('data-transitioning');
    expect(g!.hasAttribute('inert')).toBe(true);
    // `inert` → the stale child rows cannot take focus.
    const childRow = g!.querySelector('[role="treeitem"]') as HTMLElement;
    expect(childRow).not.toBeNull();
    childRow.focus();
    expect(document.activeElement).not.toBe(childRow);
    // After the 120ms transition finishes the group unmounts on its own.
    await sleep(220);
    await settle(2);
    expect(groups()).toHaveLength(0);
  });

  test('a collapsed container re-expands to a fresh open group', async () => {
    await render(<Viewer value={{ a: 1, b: 2 }} />);
    await userEvent.click(rootLine()); // collapse → unmounts (no transition CSS)
    await settle(3);
    expect(groups()).toHaveLength(0);
    await userEvent.click(rootLine()); // re-expand
    await settle(3);
    const g = rootGroup();
    expect(g).not.toBeNull();
    expect(g).toHaveAttribute('data-open');
    expect(g!.hasAttribute('inert')).toBe(false);
  });

  test('re-expanding mid-close keeps the group mounted', async () => {
    // A long (400ms) transition so the interrupt click reliably lands while
    // the close is still running — the group stays mounted, so its row is not
    // textually identical to the whole (collapsed) tree and `userEvent.click`
    // can still resolve it.
    injectGroupTransition(400);
    await render(<Viewer value={{ a: 1, b: 2 }} />);
    await userEvent.click(rootLine());
    await settle(2);
    expect(rootGroup()).toHaveAttribute('data-ending-style');
    // Interrupt the close before the 400ms transition completes.
    await userEvent.click(rootLine());
    await settle(3);
    const g = rootGroup();
    expect(g).not.toBeNull();
    expect(g).toHaveAttribute('data-open');
    expect(g).not.toHaveAttribute('data-ending-style');
    // Wait past where the (cancelled) close transition would have ended: the
    // pending close must not unmount it after the fact, and the open
    // transition settles back to a plain expanded group.
    await sleep(450);
    await settle(2);
    const settled = rootGroup();
    expect(settled).toHaveAttribute('data-open');
    expect(settled).not.toHaveAttribute('data-transitioning');
  });

  // The sticky hand-off shrinks an expanded container's flow footprint by one
  // row. That offset must live on the `<Children>` group as its own margin —
  // not on the close row, where it only collapses through while the group's
  // `height` is `auto`, so a `height` animation would snap the footprint by a
  // row when it ends.
  test('the sticky tail margin is on the group; footprint stays linear in height', async () => {
    const ROW_HEIGHT = 22;
    await render(<Viewer value={{ outer: { a: 1, b: 2 }, after: 0 }} sticky />);

    const ownProp = (t: Element) =>
      t.querySelector(':scope > .tv-line [data-token="property"]')?.textContent ?? '';
    const treeitems = [...document.querySelectorAll('[role="treeitem"]')];
    const outer = treeitems.find((t) => ownProp(t).includes('outer'))!;
    const after = treeitems.find((t) => ownProp(t).includes('after'))!;
    const group = outer.querySelector(':scope > [role="group"]') as HTMLElement;
    const closeRow = group.querySelector(':scope > [role="none"]') as HTMLElement;

    // The negative tail margin sits on the group; the close row carries none.
    expect(getComputedStyle(group).marginBottom).toBe(`-${ROW_HEIGHT}px`);
    expect(getComputedStyle(closeRow).marginBottom).toBe('0px');

    // Shrinking the group's height by N moves the following row up by exactly
    // N. With the margin on the close row it would only collapse through at
    // `height: auto`, so an explicit height would move `after` by less.
    const shrink = 30;
    const before = after.getBoundingClientRect().top;
    group.style.height = `${group.offsetHeight - shrink}px`;
    const moved = before - after.getBoundingClientRect().top;
    expect(moved).toBeCloseTo(shrink, 0);
  });

  test('collapsing a sticky container does not jump the following row (close-row offset snaps)', async () => {
    const ROW_HEIGHT = 22;
    // Mirror the reference collapse CSS: `height`/`opacity` animate, but the
    // close-row offset (the group's negative `margin-bottom`) SNAPS to 0 on
    // collapse — in lockstep with the open Property's `padding-bottom`, which
    // React drops synchronously. If `margin-bottom` were animated instead, the
    // footprint would be a row short for the whole close and the rows below
    // would jump up a row the instant you click.
    const style = document.createElement('style');
    style.dataset.testStyle = '';
    style.textContent = `
      .tjv-group {
        interpolate-size: allow-keywords;
        overflow: clip;
        transition: height 600ms linear, opacity 600ms linear !important;
      }
      .tjv-group[data-ending-style] { height: 0; opacity: 0; margin-bottom: 0 !important; }
    `;
    document.head.appendChild(style);

    await render(<Viewer value={{ outer: { a: 1, b: 2 }, after: 0 }} sticky />);
    const ownProp = (t: Element) =>
      t.querySelector(':scope > .tv-line [data-token="property"]')?.textContent ?? '';
    const treeitems = [...document.querySelectorAll('[role="treeitem"]')];
    const outer = treeitems.find((t) => ownProp(t).includes('outer'))!;
    const after = treeitems.find((t) => ownProp(t).includes('after'))!;
    const outerLine = outer.querySelector(':scope > .tv-line') as HTMLElement;

    const before = after.getBoundingClientRect().top;
    await userEvent.click(outerLine);
    await settle(1); // one frame — the 600ms height animation has barely started

    // `after` eases up as height animates; it must NOT lurch a whole row at the
    // first frame (pre-fix it jumped ~ROW_HEIGHT the instant the padding dropped).
    const moved = before - after.getBoundingClientRect().top;
    expect(Math.abs(moved)).toBeLessThan(ROW_HEIGHT / 2);
  });
});

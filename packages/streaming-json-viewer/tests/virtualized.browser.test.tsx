import { afterEach, describe, expect, test } from 'vitest';
import { render } from 'vitest-browser-react';
import { userEvent } from 'vitest/browser';
import { JsonViewer } from 'streaming-json-viewer';
import { TestViewer } from './helpers/TestViewer';
import { makeHugeJsonlFixture } from './helpers/fixtures';
import { settle } from './helpers/raf';
import { waitForStatus } from './helpers/wait';

interface ViewerProps {
  value: unknown;
  virtualized?: boolean;
}

function Viewer({ value, virtualized }: ViewerProps) {
  return (
    <JsonViewer.Root value={value} virtualized={virtualized}>
      <JsonViewer.Viewport
        style={{ width: 400, height: 200 }}
        data-testid="viewport"
      >
        <JsonViewer.Content>
          {() => (
            <JsonViewer.Property>
              <JsonViewer.Line>
                <JsonViewer.LineContent />
              </JsonViewer.Line>
              <JsonViewer.Children />
            </JsonViewer.Property>
          )}
        </JsonViewer.Content>
      </JsonViewer.Viewport>
    </JsonViewer.Root>
  );
}

// Top-level array of 200 small numbers — one header row (treeitem) plus 200
// item rows plus the close `]` row, for 201 treeitems (the close row is
// `role="none"`) and a 202-line document (~4444 px at ROW_HEIGHT=22).
function makeBigArray(count = 200): number[] {
  return Array.from({ length: count }, (_, i) => i);
}
const TOTAL_TREEITEMS = 201;
const SPACER_HEIGHT = 202 * 22;

afterEach(() => {
  document.querySelectorAll('style[data-test-style]').forEach((s) => s.remove());
});

describe('virtualized prop', () => {
  test('virtualized={true}: only a windowed slice mounts', async () => {
    const screen = await render(<Viewer value={makeBigArray(200)} virtualized />);
    await settle();
    const viewport = screen.getByTestId('viewport').element() as HTMLDivElement;
    const rows = viewport.querySelectorAll('[role="treeitem"]');
    // Viewport fits ~9 rows; with overscan=12 on each side we expect well under
    // the total of 200.
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(60);
  });

  test('virtualized={false}: every row is in the DOM', async () => {
    const screen = await render(<Viewer value={makeBigArray(200)} virtualized={false} />);
    await settle();
    const viewport = screen.getByTestId('viewport').element() as HTMLDivElement;
    const rows = viewport.querySelectorAll('[role="treeitem"]');
    expect(rows.length).toBe(TOTAL_TREEITEMS);
  });

  test('default is non-virtualized', async () => {
    const screen = await render(<Viewer value={makeBigArray(200)} />);
    await settle();
    const viewport = screen.getByTestId('viewport').element() as HTMLDivElement;
    const rows = viewport.querySelectorAll('[role="treeitem"]');
    expect(rows.length).toBe(TOTAL_TREEITEMS);
  });

  test('virtualized={false}: spacer is the natural document height', async () => {
    const screen = await render(<Viewer value={makeBigArray(200)} virtualized={false} />);
    await settle();
    const viewport = screen.getByTestId('viewport').element() as HTMLDivElement;
    const spacer = viewport.firstElementChild as HTMLDivElement;
    expect(parseFloat(spacer.style.height)).toBe(SPACER_HEIGHT);
  });

  test('virtualized={false}: collapsing a container removes its descendants from the DOM', async () => {
    const screen = await render(
      <Viewer
        value={{ outer: { a: 1, b: 2, c: 3 }, sibling: 'kept' }}
        virtualized={false}
      />,
    );
    await settle();
    const viewport = screen.getByTestId('viewport').element() as HTMLDivElement;
    const before = viewport.querySelectorAll('[role="treeitem"]').length;
    // Click the `outer` header row to collapse it. Match the treeitem whose
    // own row (its first child) is the `outer` key — the root treeitem's
    // textContent also contains "outer" via its descendants.
    const outer = Array.from(
      viewport.querySelectorAll<HTMLElement>('[role="treeitem"]'),
    ).find((el) => el.firstElementChild?.textContent?.includes('outer'));
    expect(outer).toBeTruthy();
    await userEvent.click(outer!.firstElementChild as HTMLElement);
    await settle();
    const after = viewport.querySelectorAll('[role="treeitem"]').length;
    expect(after).toBeLessThan(before);
  });
});

describe('scroll sync (inverse-sticky, factor === 1)', () => {
  // mainContent = <wrapper><topSpacer/><stickyWindow/></wrapper>. The window is
  // `position: sticky` with negative top/bottom insets, so a frame of render
  // lag pins the overscan buffer to the viewport edge instead of flashing
  // blank — no `flushSync` needed.
  const wrapperOf = (vp: HTMLDivElement) => vp.firstElementChild as HTMLDivElement;
  const topSpacerOf = (vp: HTMLDivElement) => wrapperOf(vp).firstElementChild as HTMLDivElement;
  const stickyWindowOf = (vp: HTMLDivElement) => wrapperOf(vp).lastElementChild as HTMLDivElement;
  const covers = (win: DOMRect, vp: DOMRect) => win.top <= vp.top + 1 && win.bottom >= vp.bottom - 1;

  test('the window stays pinned over the viewport without a synchronous commit', async () => {
    const screen = await render(<Viewer value={makeBigArray(200)} virtualized />);
    await settle();
    const viewport = screen.getByTestId('viewport').element() as HTMLDivElement;

    // A user scrollbar drag: move the DOM scroll position, then fire `scroll`.
    // Read layout synchronously — no await — so React has NOT re-rendered yet.
    // Because the window is CSS-sticky it is already pinned over the viewport
    // (showing stale-but-present overscan rows), so there is no blank gap.
    viewport.scrollTop = 2000;
    viewport.dispatchEvent(new Event('scroll'));
    const vp = viewport.getBoundingClientRect();
    expect(covers(stickyWindowOf(viewport).getBoundingClientRect(), vp)).toBe(true);

    // After the commit the window holds the correct rows for this offset
    // (~line 90) and still covers the viewport.
    await settle();
    expect(covers(stickyWindowOf(viewport).getBoundingClientRect(), vp)).toBe(true);
    // The array item whose value is 90 (siblingIdx 90 → aria-posinset 91).
    const item90 = viewport.querySelector<HTMLElement>(
      '[role="treeitem"][aria-level="2"][aria-posinset="91"]',
    );
    expect(item90, 'item 90 should be mounted at scrollTop≈2000').not.toBeNull();
    const r = item90!.getBoundingClientRect();
    expect(r.bottom > vp.top && r.top < vp.bottom).toBe(true);
  });

  // Repro of the custom-scrollbar blank: a programmatic `scrollTop` write and a
  // user scroll that land in the same frame coalesce into ONE `scroll` event.
  // Echo suppression must tell that coalesced event from a pure echo, or it
  // discards the user's scroll and the window freezes. Echo suppression runs on
  // the programmatic `End` write (the layout-effect path) regardless of whether
  // the user-scroll branch uses `flushSync`.
  test('a user scroll coalesced with a programmatic scroll is not lost', async () => {
    const screen = await render(<Viewer value={makeBigArray(200)} virtualized />);
    await settle();
    const viewport = screen.getByTestId('viewport').element() as HTMLDivElement;

    // Programmatic scroll: `End` jumps focus to the last row and scrolls the
    // viewport to the bottom. React commits this discrete event in a microtask,
    // so draining microtasks lands right after the sync layout effect wrote
    // `scrollTop` and armed echo suppression — but before the echo `scroll`.
    viewport.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    for (let i = 0; i < 50 && viewport.scrollTop < 3000; i++) {
      await Promise.resolve();
    }
    expect(viewport.scrollTop).toBeGreaterThan(3000); // jumped to the bottom

    // Still before any `scroll` event: the user drags back to the top, which
    // coalesces with the programmatic write into a single `scroll`.
    viewport.scrollTop = 0;
    await settle();

    // The window must follow back to the top — scrollTop 0 and the top spacer
    // collapses to ~0 — not stay frozen at the programmatic bottom target.
    expect(viewport.scrollTop).toBe(0);
    expect(parseFloat(topSpacerOf(viewport).style.height)).toBeLessThan(100);
  });

  test('the window is position:sticky with negative insets; wrapper spans the document', async () => {
    const screen = await render(<Viewer value={makeBigArray(200)} virtualized />);
    await settle();
    const viewport = screen.getByTestId('viewport').element() as HTMLDivElement;

    // The wrapper carries the full document height (the scroll range).
    expect(parseFloat(wrapperOf(viewport).style.height)).toBe(SPACER_HEIGHT);
    expect(getComputedStyle(stickyWindowOf(viewport)).position).toBe('sticky');

    // Mid-document the window is taller than the viewport, so both inverse
    // insets are negative (it can pin to either edge).
    viewport.scrollTop = 2000;
    viewport.dispatchEvent(new Event('scroll'));
    await settle();
    const win = stickyWindowOf(viewport);
    expect(parseFloat(win.style.top)).toBeLessThan(0);
    expect(parseFloat(win.style.bottom)).toBeLessThan(0);

    // The window's box is locked to an explicit pixel height (the line-count
    // height it's positioned for), not `auto`. `position: sticky` resolves
    // against its own content height, so an `auto` box would let a collapse
    // animation's still-mounted snapshot inflate the box and mis-resolve the
    // window for a frame (the rows jump on collapse). With a fixed height the
    // snapshot overflows instead — the box stays put.
    expect(win.style.height).not.toBe('');
    expect(win.offsetHeight).toBe(parseFloat(win.style.height));
  });

  test('a collapsing subtree overflows the window box instead of inflating it', async () => {
    // Repro of the collapse-jump fix: when a container collapses, its closing
    // subtree's snapshot stays mounted (here kept alive by an injected opacity
    // transition) while `totalLines` snaps to collapsed. The window is
    // `position: sticky`, which resolves against its own content height, so if
    // the box grew with that snapshot the window would mis-resolve and the rows
    // would jump. The box is height-locked, so the snapshot overflows it.
    const style = document.createElement('style');
    style.dataset.testStyle = '';
    style.textContent = `
      [role="group"] { transition: opacity 400ms linear !important; }
      [role="group"][data-ending-style] { opacity: 0; }
    `;
    document.head.appendChild(style);

    const big = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`k${i}`, i]));
    const screen = await render(<Viewer value={{ big, after: 1 }} virtualized />);
    await settle();
    const viewport = screen.getByTestId('viewport').element() as HTMLDivElement;
    const win = stickyWindowOf(viewport);

    // Collapse `big` (the depth-1 container with the large subtree).
    const items = [...viewport.querySelectorAll<HTMLElement>('[role="treeitem"]')];
    const bigItem = items.find((t) =>
      t.querySelector('[data-token="property"]')?.textContent?.includes('big'),
    )!;
    await userEvent.click(bigItem.firstElementChild as HTMLElement);
    await settle(); // group is now `ending` — the snapshot is still mounted

    // Box stays locked to the (now smaller) line-count height; the still-mounted
    // snapshot overflows it rather than growing it. Pre-fix (`height: auto`) the
    // box would equal its content, so `scrollHeight === offsetHeight`.
    expect(win.style.height).not.toBe('');
    expect(win.offsetHeight).toBe(parseFloat(win.style.height));
    expect(win.scrollHeight).toBeGreaterThan(win.offsetHeight);
  });

  // A transparent (streaming/JSONL) root emits no row of its own, so at rest the
  // first record sits at the very top with no pre-flow ancestor rows above it —
  // the top spacer is zero — and the inverse-sticky path is active for !sticky.
  test('a transparent (streaming) root has no top spacer at rest', async () => {
    const screen = await render(
      <TestViewer value={makeHugeJsonlFixture(120)} sticky={false} height={200} />,
    );
    await waitForStatus('done');
    const viewport = screen.getByTestId('tv-viewport').element() as HTMLDivElement;
    expect(viewport.scrollTop).toBe(0);
    expect(parseFloat(topSpacerOf(viewport).style.height)).toBe(0);
    expect(getComputedStyle(stickyWindowOf(viewport)).position).toBe('sticky');
  });
});

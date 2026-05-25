import { describe, expect, test } from 'vitest';
import { render } from 'vitest-browser-react';
import { userEvent } from 'vitest/browser';
import { JsonViewer } from 'streaming-json-viewer';
import { settle } from './helpers/raf';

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

describe('scroll sync', () => {
  // The render window is positioned from `docScrollTop`. The library keeps the
  // DOM `scrollTop` in step via a layout effect, and suppresses the resulting
  // `scroll` echo so it does not round-trip back into `docScrollTop`.
  //
  // Repro of the custom-scrollbar blank: a programmatic `scrollTop` write and a
  // user scroll that land in the same frame coalesce into ONE `scroll` event.
  // If echo suppression cannot tell that coalesced event from a pure echo, it
  // discards the user's scroll — `docScrollTop` freezes while the DOM keeps
  // scrolling, so the rendered window detaches from the viewport and blanks.
  test('a user scroll coalesced with a programmatic scroll is not lost', async () => {
    const screen = await render(<Viewer value={makeBigArray(200)} virtualized />);
    await settle();
    const viewport = screen.getByTestId('viewport').element() as HTMLDivElement;
    // mainContent = <spacer><windowDiv style="top: …"> — the window div's `top`
    // is where the rendered rows sit in the spacer; it must track `scrollTop`.
    const windowTop = () =>
      parseFloat(
        (viewport.firstElementChild!.firstElementChild as HTMLDivElement).style.top,
      );

    // Programmatic scroll: `End` jumps focus to the last row and scrolls the
    // viewport to the bottom. React commits this discrete event in a microtask,
    // so draining microtasks (which never advance to the `scroll`-event task)
    // lands us right after the sync layout effect has written `scrollTop` and
    // armed echo suppression — but before the browser's echo `scroll` event.
    viewport.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    for (let i = 0; i < 50 && viewport.scrollTop < 3000; i++) {
      await Promise.resolve();
    }
    expect(viewport.scrollTop).toBeGreaterThan(3000); // jumped to the bottom

    // Still before any `scroll` event: the user drags back to the top. The
    // browser now coalesces the programmatic write and this one into a single
    // `scroll` event.
    viewport.scrollTop = 0;
    await settle();

    // The rendered window must follow the DOM scroll position back to the top,
    // not stay frozen at the programmatic bottom target.
    expect(viewport.scrollTop).toBe(0);
    expect(windowTop()).toBeLessThan(100);
  });

  // `scroll` is a continuous-priority event: a plain `setState` in the handler
  // is scheduled, not flushed before paint, so the absolutely-positioned window
  // div lags the native scroll by a frame and a fast drag flashes blank. The
  // handler uses `flushSync`, so the repositioned window must be in the DOM
  // synchronously — before the scroll event returns, with no tick awaited.
  test('the rendered window commits synchronously within the scroll event', async () => {
    const screen = await render(<Viewer value={makeBigArray(200)} virtualized />);
    await settle();
    const viewport = screen.getByTestId('viewport').element() as HTMLDivElement;
    const windowTop = () =>
      parseFloat(
        (viewport.firstElementChild!.firstElementChild as HTMLDivElement).style.top,
      );

    expect(windowTop()).toBeLessThan(100); // at rest, near the top

    // A user scrollbar drag: the DOM scroll position moves, then the browser
    // fires `scroll`. Assert synchronously — no `await` — that the window has
    // already followed; without `flushSync` it would still read its stale top.
    viewport.scrollTop = 2000;
    viewport.dispatchEvent(new Event('scroll'));
    expect(windowTop()).toBeGreaterThan(1000);
  });
});

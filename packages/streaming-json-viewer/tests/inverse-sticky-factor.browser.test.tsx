import { describe, expect, test, vi } from 'vitest';
import { render } from 'vitest-browser-react';
import { userEvent } from 'vitest/browser';
import { JsonViewer } from 'streaming-json-viewer';
import { settle } from './helpers/raf';

// Lower the spacer cap so a tiny fixture enters factor>1 (compressed-scrollbar)
// mode, and keep the inverse-sticky flag on. `vi.mock` replaces the whole
// module, so BOTH constants must be provided. Cap 2000px / containerHeight 200
// over a 4444px document gives factor ≈ 2.4.
vi.mock('../src/constants', () => ({
  SAFE_MAX_SPACER_HEIGHT: 2_000,
}));

const CAP = 2_000;

// Local sync viewer — `sticky` defaults to false (the Root default), so the
// inverse-sticky path is active. A raw array is a non-transparent root.
function Viewer({ value }: { value: unknown }) {
  return (
    <JsonViewer.Root value={value} virtualized>
      <JsonViewer.Viewport style={{ width: 400, height: 200 }} data-testid="viewport">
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

const makeBigArray = (count = 200) => Array.from({ length: count }, (_, i) => i);

describe('inverse-sticky in factor > 1 (compressed) mode', () => {
  const wrapperOf = (vp: HTMLDivElement) => vp.firstElementChild as HTMLDivElement;
  const stickyWindowOf = (vp: HTMLDivElement) => wrapperOf(vp).lastElementChild as HTMLDivElement;
  // The array container is the root treeitem (depth 0); its items sit at
  // aria-level 2. Item value V → siblingIdx V → aria-posinset V+1.
  const item = (vp: HTMLDivElement, value: number) =>
    vp.querySelector<HTMLElement>(
      `[role="treeitem"][aria-level="2"][aria-posinset="${value + 1}"]`,
    );
  const overlaps = (el: Element, vp: HTMLDivElement) => {
    const r = el.getBoundingClientRect();
    const v = vp.getBoundingClientRect();
    return r.bottom > v.top && r.top < v.bottom;
  };

  test('the spacer is capped (factor > 1 is active)', async () => {
    const screen = await render(<Viewer value={makeBigArray(200)} />);
    await settle();
    const viewport = screen.getByTestId('viewport').element() as HTMLDivElement;
    expect(parseFloat(wrapperOf(viewport).style.height)).toBe(CAP);
    expect(getComputedStyle(stickyWindowOf(viewport)).position).toBe('sticky');
  });

  test('renders correct rows at the top, bottom, and middle', async () => {
    const screen = await render(<Viewer value={makeBigArray(200)} />);
    await settle();
    const viewport = screen.getByTestId('viewport').element() as HTMLDivElement;

    // Top: the first item is visible at rest.
    expect(item(viewport, 0)).not.toBeNull();
    expect(overlaps(item(viewport, 0)!, viewport)).toBe(true);

    // Bottom: scroll to the very bottom. This exercises the window's bottom
    // overflow past the capped spacer (absorbed by the wrapper's `overflow:
    // clip`) and the compressed positioning. The last item must be rendered
    // and visible.
    viewport.scrollTop = viewport.scrollHeight; // clamps to scrollRange
    viewport.dispatchEvent(new Event('scroll'));
    await settle();
    expect(item(viewport, 199), 'last item should render at the bottom').not.toBeNull();
    expect(overlaps(item(viewport, 199)!, viewport)).toBe(true);

    // Middle: a mid-document scroll shows a mid-range item, and the sticky
    // window still spans the viewport (no blank). This is the region where the
    // compressed `translateY` makes `windowTop` negative (carried on the
    // window's `marginTop`).
    viewport.scrollTop = Math.floor((CAP - 200) / 2);
    viewport.dispatchEvent(new Event('scroll'));
    await settle();
    const midRows = Array.from(
      viewport.querySelectorAll<HTMLElement>('[role="treeitem"][aria-level="2"]'),
    ).filter((el) => overlaps(el, viewport));
    expect(midRows.length).toBeGreaterThan(0);
    const win = stickyWindowOf(viewport).getBoundingClientRect();
    const vp = viewport.getBoundingClientRect();
    expect(win.top).toBeLessThanOrEqual(vp.top + 1);
    expect(win.bottom).toBeGreaterThanOrEqual(vp.bottom - 1);
  });

  test('wheel scrolling advances the window (flushSync dropped)', async () => {
    const screen = await render(<Viewer value={makeBigArray(200)} />);
    await settle();
    const viewport = screen.getByTestId('viewport').element() as HTMLDivElement;

    const firstVisiblePos = () => {
      const positions = Array.from(
        viewport.querySelectorAll<HTMLElement>('[role="treeitem"][aria-level="2"]'),
      )
        .filter((el) => overlaps(el, viewport))
        .map((el) => Number(el.getAttribute('aria-posinset')));
      return Math.min(...positions);
    };

    const before = firstVisiblePos();
    // Wheel advances docScrollTop by real-px deltaY; in the inverse path this is
    // committed without flushSync, so the window catches up after a tick.
    await userEvent.wheel(viewport, { delta: { y: 600 }, times: 3 });
    await settle();
    expect(firstVisiblePos()).toBeGreaterThan(before);
  });
});

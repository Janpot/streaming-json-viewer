import { describe, expect, test, vi } from 'vitest';
import { render } from 'vitest-browser-react';
import { TestViewer } from './helpers/TestViewer';
import { controlledStream } from './helpers/streams';
import { settle } from './helpers/raf';
import { waitForStatus } from './helpers/wait';

// Lower the spacer cap so a small stream enters factor>1 (compressed-scrollbar)
// mode: cap = 1000px ≈ 45 rows, so a couple of ~60-row chunks push `fullHeight`
// past it and keep `factor` drifting between chunks.
vi.mock('../src/constants', () => ({ SAFE_MAX_SPACER_HEIGHT: 1_000 }));

const CAP = 1_000;

describe('streaming at factor>1 (inverse-sticky window)', () => {
  // The inverse-sticky window is compositor-pinned, so it keeps covering the
  // viewport (no blank gap) as `totalLines` grows during streaming — even while
  // scrolled mid-document, where `factor` is actively drifting. (The older
  // absolute-window path kept positions bit-exact here but blanked on hard
  // scrollbar drags; the sticky window trades exact position stability for
  // guaranteed coverage.)
  test('the rendered window keeps covering the viewport as totalLines grows', async () => {
    const ctrl = controlledStream();
    const screen = await render(<TestViewer value={ctrl.stream} height={400} />);
    await waitForStatus('streaming');

    // Feed enough rows to enter factor>1 mode (JSONL primitives, one line each
    // at depth 0 — the outermost-row positioning path).
    ctrl.push(Array.from({ length: 60 }, (_, i) => JSON.stringify({ i })).join('\n') + '\n');
    await settle(4);

    const viewport = screen.getByTestId('tv-viewport').element() as HTMLDivElement;
    // mainContent = <wrapper><topSpacer/><stickyWindow/></wrapper>.
    const wrapper = () => viewport.firstElementChild as HTMLDivElement;
    const stickyWindow = () => wrapper().lastElementChild as HTMLDivElement;
    const coversViewport = () => {
      const vp = viewport.getBoundingClientRect();
      const w = stickyWindow().getBoundingClientRect();
      return w.top <= vp.top + 1 && w.bottom >= vp.bottom - 1;
    };
    const aRowIsVisible = () => {
      const vp = viewport.getBoundingClientRect();
      return Array.from(viewport.querySelectorAll<HTMLElement>('[role="treeitem"]')).some((r) => {
        const rr = r.getBoundingClientRect();
        return rr.bottom > vp.top && rr.top < vp.bottom;
      });
    };

    // Confirm we're actually in factor>1 mode: the spacer is capped.
    expect(parseFloat(wrapper().style.height)).toBe(CAP);

    // Scroll mid-document, then grow the document further so `factor` drifts.
    // The sticky window must keep covering the viewport with rendered rows.
    viewport.scrollTop = 200;
    viewport.dispatchEvent(new Event('scroll', { bubbles: true }));
    await settle(2);
    expect(coversViewport(), 'window covers viewport after mid-scroll').toBe(true);
    expect(aRowIsVisible(), 'a row is rendered in the viewport after mid-scroll').toBe(true);

    ctrl.push(Array.from({ length: 60 }, (_, i) => JSON.stringify({ i: i + 60 })).join('\n') + '\n');
    ctrl.push(Array.from({ length: 60 }, (_, i) => JSON.stringify({ i: i + 120 })).join('\n') + '\n');
    ctrl.end();
    await waitForStatus('done');
    await settle(4);

    expect(coversViewport(), 'window still covers viewport after streaming grows totalLines').toBe(
      true,
    );
    expect(aRowIsVisible(), 'a row is still rendered in the viewport after growth').toBe(true);
  });
});

import { afterEach, describe, expect, test } from 'vitest';
import { render } from 'vitest-browser-react';
import { userEvent } from 'vitest/browser';
import { JsonViewer } from 'streaming-json-viewer';
import { settle } from './helpers/raf';

/** A minimal non-virtualized viewer with a styleable `role="group"`. */
function Viewer({ value }: { value: unknown }) {
  return (
    <JsonViewer.Root value={value} virtualized={false} sticky={false}>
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
function injectGroupTransition() {
  const style = document.createElement('style');
  style.dataset.testStyle = '';
  style.textContent = `
    .tjv-group { transition: opacity 120ms linear !important; }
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
    injectGroupTransition();
    await render(<Viewer value={{ a: 1, b: 2 }} />);
    await userEvent.click(rootLine());
    await settle(2);
    expect(rootGroup()).toHaveAttribute('data-ending-style');
    // Interrupt the close before the 120ms transition completes.
    await userEvent.click(rootLine());
    await settle(3);
    const g = rootGroup();
    expect(g).not.toBeNull();
    expect(g).toHaveAttribute('data-open');
    expect(g).not.toHaveAttribute('data-ending-style');
    // The pending close must not unmount it after the fact, and the open
    // transition settles back to a plain expanded group.
    await sleep(220);
    await settle(2);
    const settled = rootGroup();
    expect(settled).toHaveAttribute('data-open');
    expect(settled).not.toHaveAttribute('data-transitioning');
  });
});

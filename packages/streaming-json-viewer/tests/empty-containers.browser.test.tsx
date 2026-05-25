import { describe, expect, test } from 'vitest';
import { render } from 'vitest-browser-react';
import { userEvent } from 'vitest/browser';
import { TestViewer } from './helpers/TestViewer';
import { axNameOf } from './helpers/axNames';
import { lineOf } from './helpers/focus';
import { waitForStatus } from './helpers/wait';

/**
 * An empty object / array is a container with no children: it renders a single
 * treeitem, has no `role="group"`, is not expandable, and announces a zero
 * count (`0 keys` / `0 items`).
 */
describe('empty containers', () => {
  test('a top-level empty object is one treeitem with no group', async () => {
    const screen = await render(<TestViewer value="{}" />);
    await waitForStatus('done');
    const rows = screen.getByRole('treeitem').elements();
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row).toHaveAttribute('data-type', 'object');
    expect(row).toHaveAttribute('data-empty', '');
    expect(row.querySelector(':scope > [role="group"]')).toBeNull();
  });

  test('a top-level empty array is one treeitem with no group', async () => {
    const screen = await render(<TestViewer value="[]" />);
    await waitForStatus('done');
    const rows = screen.getByRole('treeitem').elements();
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row).toHaveAttribute('data-type', 'array');
    expect(row).toHaveAttribute('data-empty', '');
    expect(row.querySelector(':scope > [role="group"]')).toBeNull();
  });

  test('an empty container renders its brackets and a zero count', async () => {
    const screen = await render(
      <TestViewer value={JSON.stringify({ tags: [], meta: {} })} />,
    );
    await waitForStatus('done');
    const tags = screen.getByRole('treeitem', { name: /tags/ }).element();
    const meta = screen.getByRole('treeitem', { name: /meta/ }).element();
    expect(tags).toHaveTextContent('[]');
    expect(tags).toHaveTextContent('0 items');
    expect(meta).toHaveTextContent('{}');
    expect(meta).toHaveTextContent('0 keys');
  });

  test('an empty container is not expandable', async () => {
    const screen = await render(
      <TestViewer value={JSON.stringify({ tags: [], filled: [1] })} />,
    );
    await waitForStatus('done');
    const tags = screen.getByRole('treeitem', { name: /tags/ }).element();
    // No `aria-expanded` — there is nothing to expand or collapse.
    expect(tags).not.toHaveAttribute('aria-expanded');
    // The row is not marked clickable and its trigger is in the inert state.
    expect(tags.querySelector('.tv-line')).not.toHaveAttribute('data-clickable');
    expect(tags.querySelector('[data-state]')).toHaveAttribute('data-state', 'none');
  });

  test('clicking an empty container does nothing', async () => {
    const screen = await render(<TestViewer value="{}" />);
    await waitForStatus('done');
    const row = screen.getByRole('treeitem').element();
    await userEvent.click(lineOf(row));
    expect(row).not.toHaveAttribute('aria-expanded');
    expect(row.querySelector(':scope > [role="group"]')).toBeNull();
  });

  // Read straight from Chrome's accessibility tree: an empty container's name
  // appends the zero count so a screen reader announces `key: 0 items` rather
  // than just the key.
  test('empty containers announce a zero count in their accessible name', async () => {
    const screen = await render(
      <TestViewer value={JSON.stringify({ tags: [], meta: {} })} />,
    );
    await waitForStatus('done');
    const tags = screen.getByRole('treeitem', { name: /tags/ }).element();
    const meta = screen.getByRole('treeitem', { name: /meta/ }).element();
    expect(await axNameOf(tags)).toBe('tags: 0 items');
    expect(await axNameOf(meta)).toBe('meta: 0 keys');
  });

  test('a top-level empty container has the count as its whole name', async () => {
    const screen = await render(<TestViewer value="[]" />);
    await waitForStatus('done');
    const row = screen.getByRole('treeitem').element();
    expect(await axNameOf(row)).toBe('0 items');
  });
});

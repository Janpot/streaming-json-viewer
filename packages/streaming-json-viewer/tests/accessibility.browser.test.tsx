import { describe, expect, test } from 'vitest';
import { render } from 'vitest-browser-react';
import { userEvent } from 'vitest/browser';
import { TestViewer } from './helpers/TestViewer';
import { makeMediumFixture, makeTinyFixture } from './helpers/fixtures';
import { focusedRow, lineOf, tabIntoTree } from './helpers/focus';
import { controlledStream } from './helpers/streams';
import { waitForStatus } from './helpers/wait';

describe('accessibility', () => {
  test('viewport has role=tree and accessible name', async () => {
    const screen = await render(<TestViewer value={makeMediumFixture()} />);
    await waitForStatus('done');
    await expect.element(screen.getByRole('tree', { name: 'JSON tree' })).toBeVisible();
  });

  test('aria-busy is true while streaming and absent when done', async () => {
    const text = makeMediumFixture();
    const half = Math.floor(text.length / 2);
    const ctrl = controlledStream();
    const screen = await render(<TestViewer value={ctrl.stream} />);
    const tree = screen.getByRole('tree');
    ctrl.push(text.slice(0, half));
    await expect.element(tree).toHaveAttribute('aria-busy', 'true');
    ctrl.push(text.slice(half));
    ctrl.end();
    await waitForStatus('done');
    await expect.element(tree).not.toHaveAttribute('aria-busy');
  });

  test('every visible open row appears as a treeitem', async () => {
    const screen = await render(<TestViewer value={makeMediumFixture()} />);
    await waitForStatus('done');
    const treeitems = screen.getByRole('treeitem').elements();
    expect(treeitems.length).toBeGreaterThan(0);
  });

  test('clicking a container toggles aria-expanded and hides/shows its descendants', async () => {
    const screen = await render(<TestViewer value={makeMediumFixture()} />);
    await waitForStatus('done');
    const usersRow = screen.getByRole('treeitem', { name: /users/ });
    // `id` keys only exist on descendants of users — a load-bearing proxy for
    // "the subtree is rendered".
    const idRows = screen.getByRole('treeitem', { name: /id/ });
    await expect.element(usersRow).toHaveAttribute('aria-expanded', 'true');
    expect(idRows.elements().length).toBeGreaterThan(0);

    await userEvent.click(lineOf(usersRow.element()));
    await expect.element(usersRow).toHaveAttribute('aria-expanded', 'false');
    expect(idRows.elements()).toHaveLength(0);

    await userEvent.click(lineOf(usersRow.element()));
    await expect.element(usersRow).toHaveAttribute('aria-expanded', 'true');
    expect(idRows.elements().length).toBeGreaterThan(0);
  });

  test('primitive rows do not have aria-expanded', async () => {
    const screen = await render(<TestViewer value={makeMediumFixture()} />);
    await waitForStatus('done');
    const titleRow = screen.getByRole('treeitem', { name: /title/ });
    await expect.element(titleRow).not.toHaveAttribute('aria-expanded');
  });

  test('aria-level reflects nesting depth', async () => {
    const screen = await render(<TestViewer value={makeMediumFixture()} />);
    await waitForStatus('done');
    // Top-level keys (`title`, `users`) live one level inside the root object.
    const titleRow = screen.getByRole('treeitem', { name: /title/ });
    await expect.element(titleRow).toHaveAttribute('aria-level', '2');
    const usersRow = screen.getByRole('treeitem', { name: /users/ });
    await expect.element(usersRow).toHaveAttribute('aria-level', '2');
    // Each user object is inside the users array, one level deeper. A user
    // object has 4 keys → its accessible name is "4 keys".
    const firstUserObject = screen.getByRole('treeitem', { name: '4 keys' }).first();
    await expect.element(firstUserObject).toHaveAttribute('aria-level', '3');
  });

  test('aria-setsize and aria-posinset reflect siblings', async () => {
    // Tall viewer so all 5 user objects render without virtualization clipping.
    const screen = await render(<TestViewer value={makeMediumFixture()} height={1400} />);
    await waitForStatus('done');
    // The users array's siblings are { title, users } → setsize=2, posinset=2.
    const usersRow = screen.getByRole('treeitem', { name: /users/ });
    await expect.element(usersRow).toHaveAttribute('aria-setsize', '2');
    await expect.element(usersRow).toHaveAttribute('aria-posinset', '2');
    // Each user object is one of 5 in the users array (accessible name "4 keys").
    const userObjects = screen.getByRole('treeitem', { name: '4 keys' });
    expect(userObjects.elements()).toHaveLength(5);
    const third = userObjects.nth(2);
    await expect.element(third).toHaveAttribute('aria-setsize', '5');
    await expect.element(third).toHaveAttribute('aria-posinset', '3');
  });

  test('the children of a container are wrapped in a role=group', async () => {
    // Tall viewer so all 5 user objects render without virtualization clipping.
    const screen = await render(<TestViewer value={makeMediumFixture()} height={1400} />);
    await waitForStatus('done');
    const usersRow = screen.getByRole('treeitem', { name: /users/ }).element() as HTMLElement;
    // The `users` treeitem owns a single `role=group` holding its child rows.
    const group = usersRow.querySelector(':scope > [role="group"]');
    expect(group).not.toBeNull();
    expect(group!.querySelectorAll(':scope > [role="treeitem"]').length).toBe(5);
    // The trailing `]` close row lives inside the same group, last — as a
    // presentational `role="none"` element, not a sixth treeitem.
    const closeRow = group!.lastElementChild as HTMLElement;
    expect(closeRow.getAttribute('role')).toBe('none');
    expect(closeRow.textContent).toContain(']');
  });

  test('exactly one row holds tabindex=0 (roving tabindex)', async () => {
    const screen = await render(<TestViewer value={makeMediumFixture()} />);
    await waitForStatus('done');
    const viewport = screen.getByTestId('tv-viewport').element() as HTMLElement;
    const tabbable = viewport.querySelectorAll('[tabindex="0"]');
    expect(tabbable.length).toBe(1);
  });

  test('Tab restores the previously focused row when re-entering the tree', async () => {
    const screen = await render(<TestViewer value={makeMediumFixture()} withTrailingButton />);
    await waitForStatus('done');

    // Tab into the tree — lands on the roving tab stop (the root row).
    await tabIntoTree();

    // Move focus to a different row so the roving tab stop migrates with it.
    await userEvent.keyboard('{ArrowDown}');
    const remembered = focusedRow();

    // Tab out of the tree onto the trailing button.
    await userEvent.tab();
    await expect.element(screen.getByTestId('trailing-button')).toHaveFocus();

    // Shift+Tab back into the tree — focus must land on the same row, not
    // reset to the root.
    await userEvent.tab({ shift: true });
    expect(focusedRow()).toBe(remembered);
  });

  test('Status reflects state across idle / streaming / done / error', async () => {
    const screen = await render(<TestViewer value={null} />);
    const status = screen.getByTestId('tv-status');
    await expect.element(status).toHaveTextContent('idle');

    const text = makeMediumFixture();
    const ctrl = controlledStream();
    await screen.rerender(<TestViewer value={ctrl.stream} />);
    ctrl.push(text.slice(0, Math.floor(text.length / 2)));
    await expect.element(status).toHaveTextContent('streaming');
    ctrl.push(text.slice(Math.floor(text.length / 2)));
    ctrl.end();
    await waitForStatus('done');
    await expect.element(status).toHaveTextContent('done');

    await screen.rerender(<TestViewer value={'{ not json'} />);
    await waitForStatus('error');
    await expect.element(status).toHaveAttribute('data-status', 'error');
  });

  // These assert the treeitem's accessible name through the accessibility tree
  // (getByRole + accessible-name matching), not the rendered markup — so they
  // hold whether the name is content-derived or later set via `aria-label`.
  test('treeitem accessible name reads "key: value" without quote glyphs', async () => {
    const screen = await render(<TestViewer value={makeTinyFixture()} />);
    await waitForStatus('done');
    const named = (name: string) =>
      expect
        .element(screen.getByRole('treeitem', { name, exact: true }))
        .toBeInTheDocument();
    await named('name: Ada'); // string
    await named('score: 42'); // number
    await named('active: true'); // boolean
    await named('nick: null'); // null
    await named('nested: 2 keys'); // object container
  });

  test('array treeitem names: count for the array, value alone for elements', async () => {
    const screen = await render(
      <TestViewer value={JSON.stringify({ list: ['alpha', 7] })} />,
    );
    await waitForStatus('done');
    await expect
      .element(screen.getByRole('treeitem', { name: 'list: 2 items', exact: true }))
      .toBeInTheDocument();
    // Array elements have no key — the name is the value alone; the index is
    // carried by aria-posinset, not the name.
    await expect
      .element(screen.getByRole('treeitem', { name: 'alpha', exact: true }))
      .toBeInTheDocument();
    await expect
      .element(screen.getByRole('treeitem', { name: '7', exact: true }))
      .toBeInTheDocument();
  });

  test('empty container announces a zero count', async () => {
    const screen = await render(
      <TestViewer value={JSON.stringify({ items: [], info: {} })} />,
    );
    await waitForStatus('done');
    await expect
      .element(screen.getByRole('treeitem', { name: 'items: 0 items', exact: true }))
      .toBeInTheDocument();
    await expect
      .element(screen.getByRole('treeitem', { name: 'info: 0 keys', exact: true }))
      .toBeInTheDocument();
  });
});

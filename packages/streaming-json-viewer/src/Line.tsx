import {
  createContext,
  useContext,
  type CSSProperties,
  type FocusEventHandler,
  type HTMLAttributes,
  type ReactNode,
} from 'react';
import type { ContainerNode, PrimitiveNode, TreeNode } from './types';

export const ROW_HEIGHT = 22;
export const INDENT = 16;
const TRIGGER_WIDTH = 14;

export interface LineContextValue {
  node: TreeNode;
  parent: TreeNode | null;
  depth: number;
  lineIdx: number;
  isSticky: boolean;
  isStickyLast: boolean;
  /** Rows are in normal flow. Container header rows are `sticky` (pinned at
   * `top`); every other row is `static`. */
  position: 'sticky' | 'static';
  /** Sticky inset for header rows only:
   * `calc(var(--json-viewer-depth) * var(--json-viewer-line-height))`. */
  top?: string;
  zIndex?: number;
  toggle: () => void;
  /** True for the row that owns the tab stop (`tabIndex=0`). Stays set even
   * when DOM focus is outside the viewer so Tab can re-enter. */
  isFocused: boolean;
  /** True only when `isFocused` AND the viewer currently contains DOM focus.
   * Drives `data-focused` so the visible highlight clears on Tab-out. */
  hasFocus: boolean;
  focus: () => void;
  /** Update the store's focused row without scheduling a DOM-focus restore.
   * Use from focus event handlers — DOM focus is already on the row, so the
   * restore would be redundant and can leak across renders. */
  syncFocus: () => void;
  lineId: string;
}

export const LineContext = createContext<LineContextValue | null>(null);

export function useLine(): LineContextValue {
  const ctx = useContext(LineContext);
  if (!ctx) {
    throw new Error('useLine must be used inside a JsonViewer.Content render');
  }
  return ctx;
}

/** Carries the recursively-rendered child rows of the current node so
 * `<JsonViewer.Children>` can slot them into its `role="group"`. Internal. */
interface RenderTreeValue {
  interior: ReactNode;
}
const RenderTreeContext = createContext<RenderTreeValue>({ interior: null });
export const RenderTreeProvider = RenderTreeContext.Provider;

interface LineShape {
  isContainer: boolean;
  empty: boolean;
  collapsed: boolean;
  isToggleable: boolean;
}

function getLineShape({ node }: LineContextValue): LineShape {
  const isContainer = node.type === 'object' || node.type === 'array';
  const c = isContainer ? (node as ContainerNode) : null;
  const empty = c ? c.childIds.length === 0 : false;
  const collapsed = c ? c.collapsed : false;
  const isToggleable = isContainer && !empty;
  return { isContainer, empty, collapsed, isToggleable };
}

export type TriggerProps = HTMLAttributes<HTMLSpanElement> & { children: ReactNode };

/**
 * Toggle indicator for a row. Carries `data-state="open" | "closed" | "none"`
 * for CSS targeting (style rotation, color, etc. via the data attribute).
 * Children (the icon) are required — typically an SVG chevron. Not itself
 * interactive: click is handled by the surrounding `<Line>` so the whole row
 * remains clickable. The library only sets the structural styles needed to
 * preserve the gutter (fixed width + hide-when-`none`) — appearance is fully
 * userland.
 */
export function Trigger({ children, style, ...rest }: TriggerProps) {
  const ctx = useLine();
  const { isToggleable, collapsed } = getLineShape(ctx);
  const state = !isToggleable ? 'none' : collapsed ? 'closed' : 'open';
  const mergedStyle: CSSProperties = {
    width: TRIGGER_WIDTH,
    flex: 'none',
    display: 'inline-flex',
    visibility: state === 'none' ? 'hidden' : 'visible',
    ...style,
  };
  return (
    <span data-state={state} style={mergedStyle} {...rest}>
      {children}
    </span>
  );
}

function formatPrimitive(node: PrimitiveNode): { token: string; text: string } {
  if (node.type === 'string') {
    const s = node.value as string;
    const truncated = s.length > 200 ? s.slice(0, 200) + '…' : s;
    return { token: 'string', text: `"${truncated}"` };
  }
  if (node.type === 'number') return { token: 'number', text: String(node.value) };
  if (node.type === 'boolean') return { token: 'boolean', text: String(node.value) };
  return { token: 'null', text: 'null' };
}

function countLabel(node: ContainerNode, count: number): string {
  if (node.type === 'array') return count === 1 ? 'item' : 'items';
  return count === 1 ? 'key' : 'keys';
}

export type LineContentProps = Omit<HTMLAttributes<HTMLSpanElement>, 'children'>;

/**
 * Renders the tokenized content of a row inside a `<span data-token="content">`.
 * Emits per-token spans (`data-token="property" | "punctuation" | "bracket" |
 * "string" | "number" | "boolean" | "null" | "ellipsis" | "count"`).
 *
 * The viewer renders a chrome-free tree: no trailing commas, and brackets only
 * appear for collapsed (`{…}`) or empty (`{}`) containers — an expanded
 * container's header is just its key and child count.
 */
export function LineContent(props: LineContentProps) {
  const ctx = useLine();
  const { node, parent } = ctx;
  const { isContainer, empty, collapsed } = getLineShape(ctx);
  const showKey = parent != null && parent.type === 'object' && node.key !== null;

  const keyPrefix = showKey && (
    <>
      <span data-token="property">&quot;{node.key}&quot;</span>
      <span data-token="punctuation" aria-hidden="true">
        :{' '}
      </span>
    </>
  );

  let content: ReactNode;
  if (isContainer) {
    const c = node as ContainerNode;
    const open = node.type === 'object' ? '{' : '[';
    const close = node.type === 'object' ? '}' : ']';
    const count = c.childIds.length;
    const label = countLabel(c, count);
    if (empty) {
      content = (
        <>
          {keyPrefix}
          <span data-token="bracket" aria-hidden="true">
            {open}
          </span>
          <span data-token="bracket" aria-hidden="true">
            {close}
          </span>
        </>
      );
    } else if (collapsed) {
      content = (
        <>
          {keyPrefix}
          <span data-token="bracket" aria-hidden="true">
            {open}
          </span>
          <span data-token="ellipsis" aria-hidden="true">
            …
          </span>
          <span data-token="bracket" aria-hidden="true">
            {close}
          </span>
          <span data-token="count">
            {count} {label}
          </span>
        </>
      );
    } else {
      content = (
        <>
          {keyPrefix}
          <span data-token="count">
            {count} {label}
          </span>
        </>
      );
    }
  } else {
    const { token, text } = formatPrimitive(node as PrimitiveNode);
    content = (
      <>
        {keyPrefix}
        <span data-token={token}>{text}</span>
      </>
    );
  }
  return (
    <span data-token="content" {...props}>
      {content}
    </span>
  );
}

export type LineProps = HTMLAttributes<HTMLDivElement> & { children: ReactNode };

/**
 * The visual row. A plain `<div>` carrying the indent padding, fixed height,
 * sticky positioning (container header rows are `position:sticky`), and the
 * row-state data attributes (`data-type`, `data-collapsed`, `data-empty`,
 * `data-clickable`, `data-focused`, `data-sticky`, `data-sticky-last`).
 * Clicking anywhere on the row focuses it and toggles the container (when
 * toggleable). Children are required — compose `<Trigger>` and `<LineContent>`
 * (or your own equivalents) inside. The ARIA treeitem semantics live on the
 * surrounding `<Property>`, not here.
 */
export function Line({ className, style, onClick, children, ...rest }: LineProps) {
  const ctx = useLine();
  const { depth, toggle, position, top, zIndex, isSticky, isStickyLast, hasFocus, focus } =
    ctx;
  const { isToggleable } = getLineShape(ctx);
  // Rows are in normal document flow as exact fixed-height blocks: the height
  // comes from the single `--json-viewer-line-height` variable (the JS
  // ROW_HEIGHT), inline so content/consumer line-height can't change the box
  // and the flow stack can't drift vs the scrollbar. Container header rows are
  // `position:sticky` (pinned at `top`); all other rows are `static`.
  const isStickyPos = position === 'sticky';
  const mergedStyle: CSSProperties = {
    paddingLeft: depth * INDENT + 8,
    ...style,
    position,
    top: isStickyPos ? top : undefined,
    height: 'var(--json-viewer-line-height)',
    boxSizing: 'border-box',
    zIndex: isStickyPos ? zIndex : undefined,
  };

  return (
    <div
      className={className}
      style={mergedStyle}
      data-clickable={isToggleable ? '' : undefined}
      data-focused={hasFocus ? '' : undefined}
      data-sticky={isSticky ? '' : undefined}
      data-sticky-last={isStickyLast ? '' : undefined}
      onClick={(e) => {
        onClick?.(e);
        if (!e.defaultPrevented) {
          focus();
          if (isToggleable) toggle();
        }
      }}
      {...rest}
    >
      {children}
    </div>
  );
}

export type PropertyProps = HTMLAttributes<HTMLDivElement> & { children: ReactNode };

/**
 * The per-node template, returned by `<JsonViewer.Content>`'s render-prop.
 * Renders the `role="treeitem"` element and owns the tree semantics:
 * `aria-level`/`aria-setsize`/`aria-posinset`/`aria-expanded`, the roving
 * `tabIndex`, the focusable `id`, and `data-depth`. Compose a `<Line>` and a
 * `<Children>` inside it.
 */
export function Property({ children, style, onFocus, ...rest }: PropertyProps) {
  const ctx = useLine();
  const { node, parent, depth, lineId, isFocused, syncFocus } = ctx;
  const { isContainer, empty, collapsed } = getLineShape(ctx);

  const handleFocus: FocusEventHandler<HTMLDivElement> = (e) => {
    onFocus?.(e);
    // Focus bubbles; only act when this treeitem itself was focused, not a
    // descendant treeitem nested in our `Children` group.
    if (e.target === e.currentTarget) syncFocus();
  };

  const ariaExpanded = isContainer && !empty ? { 'aria-expanded': !collapsed } : null;

  return (
    <div
      id={lineId}
      role="treeitem"
      aria-level={depth + 1}
      aria-setsize={
        parent && (parent.type === 'object' || parent.type === 'array')
          ? (parent as ContainerNode).childIds.length
          : 1
      }
      aria-posinset={node.parentId === -1 ? 1 : node.siblingIdx + 1}
      {...ariaExpanded}
      tabIndex={isFocused ? 0 : -1}
      data-type={node.type}
      data-collapsed={collapsed ? '' : undefined}
      data-empty={empty ? '' : undefined}
      data-depth={depth}
      style={{ '--json-viewer-depth': depth, ...style } as CSSProperties}
      onFocus={handleFocus}
      {...rest}
    >
      {children}
    </div>
  );
}

export type ChildrenProps = HTMLAttributes<HTMLDivElement>;

/**
 * Slot for a node's children. Renders a `role="group"` element wrapping the
 * child rows the library produced for the current node — nothing for
 * primitives, empty containers, or collapsed containers.
 */
export function Children(props: ChildrenProps) {
  const { interior } = useContext(RenderTreeContext);
  if (interior == null) return null;
  return (
    <div role="group" {...props}>
      {interior}
    </div>
  );
}

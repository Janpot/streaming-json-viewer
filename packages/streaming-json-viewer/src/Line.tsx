import {
  createContext,
  useContext,
  useRef,
  type CSSProperties,
  type FocusEventHandler,
  type HTMLAttributes,
  type ReactNode,
} from 'react';
import type { ContainerNode, LineCursor, PrimitiveNode, TreeNode } from './types';
import { useCollapseTransition } from './useCollapseTransition';

export const ROW_HEIGHT = 22;
export const INDENT = 16;
const TRIGGER_WIDTH = 14;

export interface LineContextValue {
  node: TreeNode;
  parent: TreeNode | null;
  /** `'open'` for a node's header row, `'close'` for its trailing
   * closing-bracket row. The close row is presentational (`role="none"`). */
  kind: LineCursor['kind'];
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
  /** Negative bottom margin (CSS length), applied to the `<Children>` group
   * when sticky is on. Paired with the open `Property`'s compensating
   * `paddingBottom`, it shrinks the container's content box by one row so the
   * pinned header hands off early without changing flow height. */
  marginBottom?: string;
  /** Bottom padding (CSS length), set on an expanded container's open
   * `Property` when sticky is on and a close row is rendered: restores the
   * border box that the group's negative `marginBottom` shortened. */
  paddingBottom?: string;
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

/** Carries the recursively-rendered child rows of the current node (and, for
 * an expanded container, its trailing close row) so `<JsonViewer.Children>`
 * can slot them into its `role="group"`. Internal. */
interface RenderTreeValue {
  interior: ReactNode;
  closeRow: ReactNode;
}
const RenderTreeContext = createContext<RenderTreeValue>({ interior: null, closeRow: null });
export const RenderTreeProvider = RenderTreeContext.Provider;

interface LineShape {
  isContainer: boolean;
  empty: boolean;
  collapsed: boolean;
  isToggleable: boolean;
}

function getLineShape({ node, kind }: LineContextValue): LineShape {
  const isContainer = node.type === 'object' || node.type === 'array';
  const c = isContainer ? (node as ContainerNode) : null;
  const empty = c ? c.childIds.length === 0 : false;
  const collapsed = c ? c.collapsed : false;
  const isToggleable = isContainer && !empty && kind !== 'close';
  return { isContainer, empty, collapsed, isToggleable };
}

export interface TriggerProps extends HTMLAttributes<HTMLSpanElement> {
  children: ReactNode;
}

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

/** The token name and display text for a primitive. For strings `text` is the
 * unquoted (truncated) value — `LineContent` adds the decorative quote glyphs
 * as `aria-hidden` spans so they stay out of the accessible name. */
function formatPrimitive(node: PrimitiveNode): {
  token: 'string' | 'number' | 'boolean' | 'null';
  text: string;
} {
  if (node.type === 'string') {
    const s = node.value as string;
    const truncated = s.length > 200 ? s.slice(0, 200) + '…' : s;
    return { token: 'string', text: truncated };
  }
  if (node.type === 'number') return { token: 'number', text: String(node.value) };
  if (node.type === 'boolean') return { token: 'boolean', text: String(node.value) };
  return { token: 'null', text: 'null' };
}

function countLabel(node: ContainerNode, count: number): string {
  if (node.type === 'array') return count === 1 ? 'item' : 'items';
  return count === 1 ? 'key' : 'keys';
}

/**
 * True when this row visually terminates a value that has a following sibling
 * in its parent container — i.e., the rendered JSON needs a trailing comma
 * after this row's value. For an expanded container the comma lands on its
 * close row; for primitives / collapsed / empty containers it lands on the
 * row itself. Skipped under a transparent parent (e.g. JSONL records, which
 * are not comma-separated).
 */
function needsTrailingComma(ctx: LineContextValue): boolean {
  const { node, parent, kind } = ctx;
  if (!parent || (parent.type !== 'object' && parent.type !== 'array')) return false;
  const p = parent as ContainerNode;
  if (p.transparent) return false;
  if (node.siblingIdx >= p.childIds.length - 1) return false;
  if (kind === 'close') return true;
  const isContainer = node.type === 'object' || node.type === 'array';
  if (!isContainer) return true;
  const c = node as ContainerNode;
  return c.collapsed || c.childIds.length === 0;
}

function Comma() {
  return (
    <span data-token="punctuation" aria-hidden="true">
      ,
    </span>
  );
}

interface BracketProps {
  children: ReactNode;
}

/** A decorative bracket glyph (`{` `}` `[` `]`) — `aria-hidden`, so it stays
 * out of the row's accessible name. */
function Bracket({ children }: BracketProps) {
  return (
    <span data-token="bracket" aria-hidden="true">
      {children}
    </span>
  );
}

interface QuotedProps {
  children: ReactNode;
}

/** A value framed by decorative `"` glyphs. The quotes are `aria-hidden`, so
 * the accessible name carries the bare value, not the JSON punctuation. */
function Quoted({ children }: QuotedProps) {
  return (
    <>
      <span aria-hidden="true">&quot;</span>
      {children}
      <span aria-hidden="true">&quot;</span>
    </>
  );
}

export type LineContentProps = Omit<HTMLAttributes<HTMLSpanElement>, 'children'>;

/**
 * Renders the tokenized content of a row inside a `<span data-token="content">`.
 * Emits per-token spans (`data-token="property" | "punctuation" | "bracket" |
 * "string" | "number" | "boolean" | "null" | "ellipsis" | "count"`).
 *
 * An expanded container's header row renders its opening bracket and child
 * count; its closing bracket is a separate close row. Collapsed containers
 * render `{…}` / `[…]`, empty ones `{}` / `[]` followed by a `0 keys` /
 * `0 items` count. Trailing commas separate siblings (on the close row for an
 * expanded container).
 *
 * The decorative JSON syntax — quote glyphs, brackets, `…`, commas — is
 * `aria-hidden`, but the `:` separator and the count are not, so a row's
 * accessible name reads `key: value` / `key: N items`.
 */
export function LineContent(props: LineContentProps) {
  const ctx = useLine();
  const { node, parent, kind } = ctx;
  const { isContainer, empty, collapsed } = getLineShape(ctx);
  const showKey =
    kind !== 'close' && parent != null && parent.type === 'object' && node.key !== null;

  const trailingComma = needsTrailingComma(ctx);

  // Unlike the other punctuation, the `:` is not `aria-hidden` — it carries the
  // key→value relationship into the accessible name (`key: value`).
  const keyPrefix = showKey && (
    <>
      <span data-token="property">
        <Quoted>{node.key}</Quoted>
      </span>
      <span data-token="punctuation">:</span>{' '}
    </>
  );

  let content: ReactNode;
  if (kind === 'close') {
    const close = node.type === 'object' ? '}' : ']';
    content = (
      <>
        <Bracket>{close}</Bracket>
        {trailingComma && <Comma />}
      </>
    );
  } else if (isContainer) {
    const c = node as ContainerNode;
    const open = node.type === 'object' ? '{' : '[';
    const close = node.type === 'object' ? '}' : ']';
    const count = c.childIds.length;
    const countText = `${count} ${countLabel(c, count)}`;
    // Only empty / collapsed containers close on the header row; an expanded
    // container's closing bracket is rendered by its separate close row.
    content = (
      <>
        {keyPrefix}
        <Bracket>{open}</Bracket>
        {collapsed && (
          <span data-token="ellipsis" aria-hidden="true">
            …
          </span>
        )}
        {(empty || collapsed) && (
          <>
            <Bracket>{close}</Bracket>
            {trailingComma && <Comma />}
          </>
        )}
        <span data-token="count">{countText}</span>
      </>
    );
  } else {
    const { token, text } = formatPrimitive(node as PrimitiveNode);
    content = (
      <>
        {keyPrefix}
        {token === 'string' ? (
          <span data-token="string">
            <Quoted>{text}</Quoted>
          </span>
        ) : (
          <span data-token={token}>{text}</span>
        )}
        {trailingComma && <Comma />}
      </>
    );
  }
  return (
    <span data-token="content" {...props}>
      {content}
    </span>
  );
}

export interface LineProps extends HTMLAttributes<HTMLDivElement> {
  children: ReactNode;
}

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
  const { kind, depth, toggle, position, top, zIndex, isSticky, isStickyLast, hasFocus, focus } =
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
    // Clicking a toggleable row collapses/expands it; the content below
    // reflows between mousedown and mouseup, so the browser would drag-select
    // whatever text the pointer sweeps past. A text selection can only start
    // at the mousedown target, so disabling it on the clickable row stops the
    // drag before it begins. Non-toggleable rows keep selection (copyable).
    userSelect: isToggleable ? 'none' : undefined,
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
          // The close row is presentational — don't move focus onto it.
          if (kind !== 'close') focus();
          if (isToggleable) toggle();
        }
      }}
      {...rest}
    >
      {children}
    </div>
  );
}

export interface PropertyProps extends HTMLAttributes<HTMLDivElement> {
  children: ReactNode;
}

/**
 * The per-node template, returned by `<JsonViewer.Content>`'s render-prop.
 * For a node's header row it renders the `role="treeitem"` element and owns
 * the tree semantics: `aria-level`/`aria-setsize`/`aria-posinset`/
 * `aria-expanded`, the roving `tabIndex`, the focusable `id`, and `data-depth`.
 * For a container's trailing close row it renders a presentational
 * `role="none"` element instead (no treeitem semantics). Compose a `<Line>`
 * and a `<Children>` inside it.
 */
export function Property({ children, style, onFocus, ...rest }: PropertyProps) {
  const ctx = useLine();
  const { node, parent, kind, depth, lineId, isFocused, syncFocus, paddingBottom } = ctx;
  const { isContainer, empty, collapsed } = getLineShape(ctx);

  if (kind === 'close') {
    // The close row carries no treeitem semantics — it is decorative chrome.
    return (
      <div
        role="none"
        data-type={node.type}
        data-depth={depth}
        style={{ '--json-viewer-depth': depth, ...style } as CSSProperties}
        {...rest}
      >
        {children}
      </div>
    );
  }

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
      style={
        {
          '--json-viewer-depth': depth,
          ...style,
          ...(paddingBottom ? { boxSizing: 'border-box', paddingBottom } : null),
        } as CSSProperties
      }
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
 * child rows the library produced for the current node, followed by the
 * container's trailing close row — nothing for primitives, empty containers,
 * or collapsed containers.
 *
 * On collapse the group stays mounted (replaying its last expanded content)
 * until its own CSS transitions/animations settle, so it can animate open and
 * closed; with no transition CSS it collapses immediately. It carries
 * `data-open` / `data-closed`, the transitional `data-starting-style` (one
 * frame on open) / `data-ending-style` (while closing), and
 * `data-transitioning` for the full span of either transition; a closed group
 * is also `inert`.
 *
 * In a sticky viewer the library applies an inline negative `margin-bottom`
 * (one row) — the close-row offset that hands the pinned header off early. A
 * height-based collapse animation must transition that margin in step with
 * `height` (and zero it while collapsed), or the footprint snaps one row when
 * the transition ends.
 */
export function Children(props: ChildrenProps) {
  const { marginBottom } = useLine();
  const { interior, closeRow } = useContext(RenderTreeContext);
  const open = interior != null;

  // Snapshot the last expanded interior/close row so the group can keep
  // rendering its (now stale) content while it transitions closed. Captured
  // in render: the refs already hold the open values when the first closing
  // render (`interior == null`) reads them.
  const interiorRef = useRef<ReactNode>(null);
  const closeRowRef = useRef<ReactNode>(null);
  if (open) {
    interiorRef.current = interior;
    closeRowRef.current = closeRow;
  }

  const { mounted, status, transitioning, setGroupRef } = useCollapseTransition(open);
  if (!mounted) return null;

  const visiblyOpen = status === 'open' || status === 'starting';
  const { style, ...rest } = props;
  return (
    <div
      role="group"
      ref={setGroupRef}
      data-open={visiblyOpen ? '' : undefined}
      data-closed={visiblyOpen ? undefined : ''}
      data-starting-style={status === 'starting' ? '' : undefined}
      data-ending-style={status === 'ending' ? '' : undefined}
      data-transitioning={transitioning ? '' : undefined}
      inert={!visiblyOpen}
      style={{ marginBottom, ...style }}
      {...rest}
    >
      {open ? interior : interiorRef.current}
      {open ? closeRow : closeRowRef.current}
    </div>
  );
}

# streaming-json-viewer

A streaming JSON viewer for React. Incremental parse, virtualized rendering, sticky ancestor headers.

Render any value:

```tsx
import { JsonViewer } from 'streaming-json-viewer';

<JsonViewer.Root value={{ hello: 'world', items: [1, 2, 3] }}>
  <JsonViewer.Viewport style={{ flex: 1 }}>
    <JsonViewer.Content>
      {() => (
        <JsonViewer.Property className="my-property">
          <JsonViewer.Line className="my-line">
            <JsonViewer.Trigger>
              <MyChevron />
            </JsonViewer.Trigger>
            <JsonViewer.LineContent />
          </JsonViewer.Line>
          <JsonViewer.Children />
        </JsonViewer.Property>
      )}
    </JsonViewer.Content>
  </JsonViewer.Viewport>
</JsonViewer.Root>;
```

Stream into it:

```tsx
import { JsonViewer } from 'streaming-json-viewer';
import { useStreamingNodes } from 'streaming-json-viewer/streaming';

function StreamedViewer({ source }: { source: string | ReadableStream<Uint8Array> }) {
  const { tree, bytes, status, error } = useStreamingNodes(source);
  return (
    <>
      <JsonViewer.Root value={tree}>{/* …same composition as above… */}</JsonViewer.Root>
      <div>
        {bytes.toLocaleString()} bytes · {status}
        {error && <span>: {error.message}</span>}
      </div>
    </>
  );
}
```

## Entry points

| Import                            | Pulls in                           | Use for                                            |
| --------------------------------- | ---------------------------------- | -------------------------------------------------- |
| `streaming-json-viewer`           | components + `ParsedJson`          | rendering; sync conversion from any JS value       |
| `streaming-json-viewer/streaming` | tokenizer + parser + ingest + hook | streaming a `string` or `ReadableStream` over time |

The core entry does not depend on the tokenizer / streaming code, so consumers who only render in-memory data don't pay for it.

## API

### `<JsonViewer.Root>`

| Prop       | Type        | Description                                                                                                                                                                 |
| ---------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `value`    | `unknown`   | A `ParsedJson` instance (from `ParsedJson.from` or `useStreamingNodes`'s `tree`) or any raw JS value (auto-wrapped). Memoized by reference so a stable ref preserves state. |
| `children` | `ReactNode` | The parts (`Viewport`, etc.).                                                                                                                                               |

Renders no DOM element — sets up shared state (focus, collapse) for the parts.

### `ParsedJson`

```ts
class ParsedJson {
  readonly nodes: TreeNode[];
  constructor(nodes: TreeNode[]);
  static from(value: unknown): ParsedJson;
}
```

The "pre-built tree" handoff. Pass an instance to `<Root value={...}>` and the library uses it directly; pass anything else and the library calls `ParsedJson.from` for you (memoized on the `value` reference). Mirrors the `fetch(input)` / `new URL(input)` idiom — instances are unambiguous, raw values are auto-converted.

Use `ParsedJson.from(value)` explicitly when you want to manipulate the resulting nodes before rendering, or to lift the conversion out of render so the same instance survives reference changes.

### `useStreamingNodes` (subpath)

```ts
import { useStreamingNodes, type StreamValue } from 'streaming-json-viewer/streaming';

useStreamingNodes(
  value: StreamValue | null,
  opts?: { chunkSize?: number },
): {
  tree: ParsedJson;
  bytes: number;
  status: 'idle' | 'streaming' | 'done' | 'error';
  error: Error | null;
};
```

`StreamValue` is `string | ReadableStream<Uint8Array> | ReadableStream<string>`. The hook owns the tokenizer / parser / ingest pipeline, batches updates via `requestAnimationFrame`, and supports multiple top-level values (JSON Lines). `bytes`/`status`/`error` are yours to render however you like — `<Root>` doesn't know about them.

### `<JsonViewer.Viewport>`

Renders the virtualized scroll surface and sticky ancestor headers. Forwards HTML props and `ref`. Requires a `<JsonViewer.Content />` child. Accepts a `render` prop (base-ui convention) so the viewport element can be composed with other components — for example, `<ScrollArea.Viewport render={<JsonViewer.Viewport />}>` swaps in a base-ui custom scrollbar while preserving sticky-header behavior.

### `<JsonViewer.Content>`

Slot for the per-node template. Required as a child of `<Viewport>`. Its render-prop must return a `<JsonViewer.Property>` composing a `<Line>` and a `<Children>`. The library calls it once per rendered row, inside a `LineContext` provider.

```tsx
<JsonViewer.Content>
  {() => (
    <JsonViewer.Property>
      <JsonViewer.Line>
        <JsonViewer.Trigger>
          <MyChevron />
        </JsonViewer.Trigger>
        <JsonViewer.LineContent />
      </JsonViewer.Line>
      <JsonViewer.Children />
    </JsonViewer.Property>
  )}
</JsonViewer.Content>
```

Inside the render-prop, call `useLine()` to read the current row's node, depth, and toggle.

### `<JsonViewer.Property>`

The per-node element — `role="treeitem"`. Forwards HTML props (`className`, `style`, `data-*`, ...) onto its `<div>`, alongside the tree semantics the library controls: `aria-level` / `aria-setsize` / `aria-posinset` / `aria-expanded`, the roving `tabIndex`, the focusable `id`, and `data-depth`. Compose a `<Line>` and a `<Children>` inside it. It is the focusable element and spans the whole subtree, so style focus on its header row (`:focus-visible > .line`) rather than on `Property` itself. A container's trailing closing-bracket row is rendered by the same render-prop; for it `Property` is a presentational `role="none"` element instead of a treeitem.

### `<JsonViewer.Children>`

Slot for a node's children. Renders a `role="group"` `<div>` (forwarding HTML props) wrapping the child rows the library produced for the current node, followed by the container's closing-bracket close row. Renders nothing for primitives, empty containers, and collapsed containers.

**Collapse/expand transitions.** On collapse the group stays mounted — replaying its last expanded content — until its own CSS transition/animation finishes, then unmounts. With no transition CSS it collapses immediately. Style off these attributes on the group:

| Attribute             | Value                                                          |
| --------------------- | -------------------------------------------------------------- |
| `data-open`           | present while the group is expanded                            |
| `data-closed`         | present while the group is collapsed/closing                   |
| `data-starting-style` | present for one frame on open, before the transition runs      |
| `data-ending-style`   | present while closing, until the transition finishes           |
| `data-transitioning`  | present for the full span of an open or close transition       |

A closed group is also `inert` (its stale rows leave the a11y tree and stop being focusable). The library detects the end of the transition via the group's CSS animations and unmounts it then. Scope the `transition` itself — plus the `overflow: clip` a height-based collapse needs to clip the sliding content — to `data-transitioning`, so both apply only mid-animation:

```css
.group {
  interpolate-size: allow-keywords; /* lets `height` interpolate to/from `auto` */
}
.group[data-starting-style],
.group[data-ending-style] {
  height: 0;
  margin-bottom: 0 !important;
}
.group[data-transitioning] {
  transition:
    height 160ms ease,
    margin-bottom 160ms ease;
  overflow: clip;
}
```

Two things to note for a **sticky** viewer:

- The library applies an inline negative `margin-bottom` (one row) to each group — the close-row offset that hands the pinned header off early. When you animate `height` you must transition that `margin-bottom` in step with it and override it to `0` while collapsed (the `!important` beats the library's inline value); otherwise the group's flow footprint snaps one row when the transition ends. Keep that `transition` scoped to `[data-transitioning]`: the library re-applies the inline `margin-bottom` whenever the `sticky` prop changes, and an unscoped `transition: margin-bottom` would animate every `sticky` toggle.
- Use `overflow: clip`, **not** `overflow: hidden`: `hidden` makes the group a block formatting context, which contains that negative margin and shifts the group's measured height by one row — another end-of-transition jump. `clip` clips without establishing a formatting context.

### `<JsonViewer.Line>`

The visual row — a `<div>` carrying indent padding, fixed height, sticky positioning (the library applies `position`/`top`/`height`/`zIndex` inline), and click-to-toggle. The treeitem ARIA semantics live on the surrounding `<Property>`. Exposes row state via data attributes for CSS:

| Attribute          | Value                                                                |
| ------------------ | -------------------------------------------------------------------- |
| `data-type`        | `"object" \| "array" \| "string" \| "number" \| "boolean" \| "null"` |
| `data-collapsed`   | present when a container is collapsed                                |
| `data-empty`       | present when a container has no children                             |
| `data-clickable`   | present when clicking the row toggles a container                    |
| `data-sticky`      | present when the row is the pinned open of a sticky chain            |
| `data-sticky-last` | present when the row is the deepest pinned sticky open               |

Click anywhere on the row toggles the container (when toggleable). Children are required — compose `<Trigger>` and `<LineContent>` (or your own equivalents) inside.

### `<JsonViewer.Trigger>`

Toggle indicator. Renders `<span data-state="open|closed|none">{children}</span>`:

- `data-state="open"` — container, expanded
- `data-state="closed"` — container, collapsed
- `data-state="none"` — close row, primitive, or empty container (rendered invisible to preserve the gutter)

Children are required — typically an SVG icon. Appearance (color, rotation, transition) is userland: attach a `className` and style off `[data-state='...']`:

```css
.my-trigger {
  transition: transform 80ms;
}
.my-trigger[data-state='open'] {
  transform: rotate(90deg);
}
```

The library only sets the structural styles needed to preserve the indent gutter (fixed width + hide when `data-state='none'`). Not interactive on its own — clicks bubble to `<Line>` so the whole row remains clickable.

### `<JsonViewer.LineContent>`

Renders the tokenized content of a row inside `<span data-token="content">`. Emits per-token spans (`data-token="property" | "punctuation" | "bracket" | "string" | "number" | "boolean" | "null" | "ellipsis" | "count"`). An expanded container's header row shows its opening bracket and child count; the closing bracket is a separate close row inside `<Children>`. Collapsed containers render `{…}` / `[…]`, empty ones `{}` / `[]` followed by a `0 keys` / `0 items` count; trailing commas separate siblings. Style each token via the corresponding selector.

The decorative JSON syntax — quote glyphs, brackets, `…`, commas — is `aria-hidden`, while the `:` separator and the count are not, so each row's accessible name reads as `key: value` / `key: N items` rather than carrying quote or bracket characters.

## Theming

The library ships no CSS — pass your own `className` / `style` to `<JsonViewer.Viewport>` and `<JsonViewer.Line>`, or target the documented data attributes (`[data-token]`, `[data-state]`, `[data-sticky]`) from your stylesheet.

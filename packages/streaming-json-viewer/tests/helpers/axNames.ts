import { cdp } from 'vitest/browser';

let probeSeq = 0;

/**
 * The accessible name Chrome computes for one specific `element`, read from its
 * real accessibility tree (CDP `Accessibility.getPartialAXTree`).
 *
 * `getByRole({ name })` matches against Playwright's own — lenient —
 * accessible-name computation, which keeps whitespace-only text nodes that
 * Chrome's accname algorithm collapses away. So a row whose name regresses to
 * `name:Ada` / `6items` still satisfies a `getByRole` query for `name: Ada`.
 * Locate a row however you like (`getByRole`, a DOM query), then assert its
 * exact name with this to pin what a screen reader actually announces. It
 * reports Chrome's *computed* name, so it holds whether the name comes from row
 * content or from a future `aria-label`.
 */
export async function axNameOf(element: Element): Promise<string> {
  const client = cdp();

  // CDP has no method to resolve a bare `Element` reference — it addresses
  // nodes by id / remote object. Tag the element, then let `Runtime.evaluate`
  // hand back a remote object for it. The `cdp()` session's default context is
  // the top page, but Vitest renders the test inside an iframe, so the
  // expression descends same-origin frames to find the tag.
  const probeAttr = `data-ax-probe-${(probeSeq += 1)}`;
  element.setAttribute(probeAttr, '');
  try {
    const { result } = (await client.send('Runtime.evaluate', {
      expression: `(() => {
        const find = (doc) => {
          const hit = doc.querySelector('[${probeAttr}]');
          if (hit) return hit;
          for (const frame of doc.querySelectorAll('iframe')) {
            try {
              const r = find(frame.contentDocument);
              if (r) return r;
            } catch {}
          }
          return null;
        };
        return find(document);
      })()`,
    } as never)) as { result?: { objectId?: string } };

    const objectId = result?.objectId;
    if (!objectId) {
      throw new Error('axNameOf: element not found from the CDP session');
    }
    try {
      const { nodes } = (await client.send('Accessibility.getPartialAXTree', {
        objectId,
        fetchRelatives: false,
      } as never)) as { nodes: Array<{ name?: { value?: string } }> };
      return nodes[0]?.name?.value ?? '';
    } finally {
      await client.send('Runtime.releaseObject', { objectId } as never);
    }
  } finally {
    element.removeAttribute(probeAttr);
  }
}

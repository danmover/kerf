/**
 * An element's size in CSS pixels, kept up to date by a ResizeObserver instead of asked of the page each time.
 *
 * Asking the page (clientWidth, offsetWidth) after something on it has changed lays the whole page out again there
 * and then: the handles placed their labels, the pick glow sized itself and the drag's value kept itself inside the
 * view that way every frame of a drag, while the value and the labels had just changed (about 0.1 s over a drag on
 * the robot dog, on top of the frames themselves). The size given is the one the page was last laid out at.
 */
const inner = new WeakMap<Element, { w: number; h: number }>();
const outer = new WeakMap<Element, { w: number; h: number }>();

function kept(el: HTMLElement, border: boolean): { w: number; h: number } {
  const sizes = border ? outer : inner;
  const known = sizes.get(el);
  if (known) return known;
  const size = border ? { w: el.offsetWidth, h: el.offsetHeight } : { w: el.clientWidth, h: el.clientHeight };
  sizes.set(el, size);
  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver((entries) => {
      const e = entries[entries.length - 1];
      const box = border ? e.borderBoxSize?.[0] : undefined;
      size.w = box ? box.inlineSize : e.contentRect.width;
      size.h = box ? box.blockSize : e.contentRect.height;
    }).observe(el, border ? { box: "border-box" } : undefined);
  }
  return size;
}

/** The size inside the element (clientWidth, clientHeight, for an element with no padding). */
export function cssSize(el: HTMLElement): { w: number; h: number } {
  return kept(el, false);
}

/** The size of the element with its border and padding (offsetWidth, offsetHeight). */
export function borderSize(el: HTMLElement): { w: number; h: number } {
  return kept(el, true);
}

import type { VueWrapper } from '@vue/test-utils';

/**
 * Focus a title heading and change its text, without a blur. The wrapper goes
 * into the document by hand: with `attachTo`, unmount() detaches the DOM before
 * the component hooks run, which a router does not do.
 */
export async function focusAndType(
  wrapper: VueWrapper,
  selector: string,
  text: string
): Promise<void> {
  document.body.appendChild(wrapper.element.parentElement!);
  // Vue ignores an event of the same millisecond as its listener was attached
  const attached = Date.now();
  while (Date.now() <= attached + 1);
  const heading = wrapper.find(selector).element as HTMLElement;
  heading.focus();
  heading.textContent = text;
  if (document.activeElement !== heading) throw new Error(`${selector} did not take the focus`);
}

import { vi } from 'vitest';

/**
 * happy-dom does not do what Chromium does: fire blur on the focused element
 * while its subtree is removed. Undo with vi.restoreAllMocks().
 */
export function emulateBlurOnRemoval(): void {
  const remove = Node.prototype.removeChild;
  vi.spyOn(Node.prototype, 'removeChild').mockImplementation(function <T extends Node>(
    this: Node,
    child: T
  ): T {
    const active = document.activeElement;
    if (active instanceof HTMLElement && child.contains(active)) active.blur();
    return remove.call(this, child) as T;
  });
}

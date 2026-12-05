/**
 * Inline style for a workspace initial. A chosen colour keeps white text.
 * With no colour, the stylesheet's solid accent fill and its text colour apply.
 */
export function avatarStyle(accentColor: string | null | undefined) {
  return accentColor ? { backgroundColor: accentColor, color: '#fff' } : undefined;
}

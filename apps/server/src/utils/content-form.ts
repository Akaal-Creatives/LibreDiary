/**
 * The stored form of htmlContent in an encrypted workspace: one base64 envelope.
 * Editor HTML never has this form (it holds "<").
 */
const SEALED = /^[A-Za-z0-9+/]{32,}={0,2}$/;

export function isSealedContent(content: string): boolean {
  return SEALED.test(content);
}

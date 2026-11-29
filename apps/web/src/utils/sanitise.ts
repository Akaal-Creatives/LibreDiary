import DOMPurify from 'dompurify';

/** Search highlights from the server: keep only <mark>, no attributes. */
export function sanitiseSearchHighlight(html: string): string {
  return DOMPurify.sanitize(html, { ALLOWED_TAGS: ['mark'], ALLOWED_ATTR: [] });
}

/** KaTeX output: default HTML profile (KaTeX emits spans with class and style). */
export function sanitiseKatexHtml(html: string): string {
  return DOMPurify.sanitize(html);
}

/** Mermaid output: SVG profile only. */
export function sanitiseMermaidSvg(svg: string): string {
  return DOMPurify.sanitize(svg, { USE_PROFILES: { svg: true } });
}

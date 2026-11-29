// @vitest-environment jsdom
// DOMPurify does not sanitise correctly under happy-dom (it keeps onerror and
// <script>). Every test that asserts sanitisation must run under jsdom.
import { describe, it, expect } from 'vitest';
import DOMPurify from 'dompurify';
import { sanitiseSearchHighlight, sanitiseKatexHtml, sanitiseMermaidSvg } from '../sanitise';

const IMG_XSS = '<img src=x onerror="alert(1)">';
const SCRIPT_XSS = '<script>alert(1)</script>';

describe('DOM environment guard', () => {
  it('DOMPurify removes onerror and <script> in this environment', () => {
    const out = DOMPurify.sanitize(`<p>ok</p>${IMG_XSS}${SCRIPT_XSS}`);
    expect(out).not.toMatch(/onerror/i);
    expect(out).not.toMatch(/<script/i);
    expect(out).toContain('<p>ok</p>');
  });
});

describe('sanitiseSearchHighlight', () => {
  it('keeps <mark> highlights', () => {
    expect(sanitiseSearchHighlight('Some <mark>test</mark> content')).toBe(
      'Some <mark>test</mark> content'
    );
  });

  it('removes other tags and event handlers', () => {
    const out = sanitiseSearchHighlight(
      `<mark onclick="alert(1)">a</mark>${IMG_XSS}${SCRIPT_XSS}<b>b</b>`
    );
    expect(out).toBe('<mark>a</mark>b');
  });
});

describe('sanitiseKatexHtml', () => {
  it('keeps KaTeX span markup with class and style', () => {
    const html =
      '<span class="katex"><span class="mord" style="margin-right:0.1em">x</span></span>';
    expect(sanitiseKatexHtml(html)).toBe(html);
  });

  it('removes script, event handlers and javascript: links', () => {
    const out = sanitiseKatexHtml(
      `<span class="katex">x</span>${IMG_XSS}${SCRIPT_XSS}<a href="javascript:alert(1)">l</a>`
    );
    expect(out).not.toMatch(/onerror|<script|javascript:/i);
    expect(out).toContain('<span class="katex">x</span>');
  });
});

describe('sanitiseMermaidSvg', () => {
  it('keeps SVG shapes and text', () => {
    const out = sanitiseMermaidSvg(
      '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"></rect><text>A</text></svg>'
    );
    expect(out).toContain('<rect');
    expect(out).toContain('<text>A</text>');
  });

  it('removes script, onload and foreign HTML inside the SVG', () => {
    const out = sanitiseMermaidSvg(
      `<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(1)</script><foreignObject>${IMG_XSS}</foreignObject><rect></rect></svg>`
    );
    expect(out).not.toMatch(/onload|onerror|<script/i);
    expect(out).toContain('<rect');
  });
});

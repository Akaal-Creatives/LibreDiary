import { describe, it, expect } from 'vitest';
import { matchProvider, toEmbedUrl, getProviderLabel } from '../embed/embedProviders';

describe('embedProviders', () => {
  describe('matchProvider', () => {
    it('matches YouTube watch URL', () => {
      expect(matchProvider('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toBe('youtube');
    });
    it('matches YouTube short URL (youtu.be)', () => {
      expect(matchProvider('https://youtu.be/dQw4w9WgXcQ')).toBe('youtube');
    });
    it('matches Vimeo URL', () => {
      expect(matchProvider('https://vimeo.com/123456789')).toBe('vimeo');
    });
    it('matches Figma file URL', () => {
      expect(matchProvider('https://www.figma.com/file/ABC123/My-Design')).toBe('figma');
    });
    it('matches Figma proto URL', () => {
      expect(matchProvider('https://www.figma.com/proto/ABC123/Prototype')).toBe('figma');
    });
    it('matches Google Maps URL', () => {
      expect(matchProvider('https://www.google.com/maps/place/Eiffel+Tower')).toBe('maps');
    });
    it('returns null for an unknown URL', () => {
      expect(matchProvider('https://example.com/page')).toBeNull();
    });
    it('returns null for an invalid string', () => {
      expect(matchProvider('not a url')).toBeNull();
    });
  });

  describe('toEmbedUrl', () => {
    it('converts YouTube watch URL to youtube-nocookie embed', () => {
      expect(toEmbedUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toBe(
        'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ'
      );
    });
    it('converts youtu.be short URL to youtube-nocookie embed', () => {
      expect(toEmbedUrl('https://youtu.be/dQw4w9WgXcQ')).toBe(
        'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ'
      );
    });
    it('converts YouTube Shorts URL to youtube-nocookie embed', () => {
      expect(toEmbedUrl('https://www.youtube.com/shorts/dQw4w9WgXcQ')).toBe(
        'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ'
      );
    });
    it('converts Vimeo URL to player URL', () => {
      expect(toEmbedUrl('https://vimeo.com/123456789')).toBe(
        'https://player.vimeo.com/video/123456789'
      );
    });
    it('converts Figma file URL to embed URL', () => {
      expect(toEmbedUrl('https://www.figma.com/file/ABC123/My-Design')).toBe(
        'https://www.figma.com/embed?embed_host=librediary&url=https%3A%2F%2Fwww.figma.com%2Ffile%2FABC123%2FMy-Design'
      );
    });
    it('converts Google Maps URL to embed URL', () => {
      expect(toEmbedUrl('https://www.google.com/maps/place/Eiffel+Tower')).toContain(
        'output=embed'
      );
    });
    it('returns null for an unknown URL', () => {
      expect(toEmbedUrl('https://example.com/page')).toBeNull();
    });
    it('returns null for an invalid string', () => {
      expect(toEmbedUrl('not a url')).toBeNull();
    });
  });

  describe('host and protocol check', () => {
    it.each([
      'https://youtube.com.evil.example/watch?v=abc',
      'https://notyoutube.com/watch?v=abc',
      'https://evil.example/youtube.com/watch?v=abc',
      'https://vimeo.com.evil.example/123',
      'https://evilvimeo.com/123',
      'https://figma.com.evil.example/file/a/b',
      'https://evil-figma.com/file/a/b',
      'https://google.com.evil.example/maps/place/x',
      'https://maps.google.com.evil.example/maps/embed?pb=1',
      'https://notgoogle.com/maps/embed',
      'javascript:alert(1)',
      'ftp://www.youtube.com/watch?v=abc',
      'ftp://maps.google.com/maps/embed?pb=1',
    ])('rejects %s', (url) => {
      expect(matchProvider(url)).toBeNull();
      expect(toEmbedUrl(url)).toBeNull();
    });

    it.each([
      ['https://m.youtube.com/watch?v=abc', 'youtube'],
      ['https://player.vimeo.com/video/1', 'vimeo'],
      ['https://www.figma.com/file/a/b', 'figma'],
      ['https://maps.google.com/maps?q=x', 'maps'],
      ['http://www.youtube.com/watch?v=abc', 'youtube'],
    ])('accepts %s as %s', (url, provider) => {
      expect(matchProvider(url)).toBe(provider);
    });
  });

  describe('YouTube video id check', () => {
    it.each([
      'https://www.youtube.com/watch?v=../../redirect',
      'https://www.youtube.com/watch?v=..%2F..%2Fredirect',
      'https://www.youtube.com/watch?v=abc%3Fautoplay%3D1',
      'https://www.youtube.com/watch?v=abc%26origin%3Dx',
      'https://www.youtube.com/watch?v=abc%23t',
      'https://youtu.be/abc/def',
      'https://youtu.be/abc%2F..%2Fdef',
      'https://youtu.be/abc%3Fautoplay%3D1',
    ])('gives no embed URL for %s', (url) => {
      expect(toEmbedUrl(url)).toBeNull();
    });

    it('keeps an id with a hyphen and an underscore', () => {
      expect(toEmbedUrl('https://youtu.be/a-b_C9?si=xyz')).toBe(
        'https://www.youtube-nocookie.com/embed/a-b_C9'
      );
    });
  });

  describe('getProviderLabel', () => {
    it('returns YouTube for youtube', () => {
      expect(getProviderLabel('youtube')).toBe('YouTube');
    });
    it('returns Vimeo for vimeo', () => {
      expect(getProviderLabel('vimeo')).toBe('Vimeo');
    });
    it('returns Figma for figma', () => {
      expect(getProviderLabel('figma')).toBe('Figma');
    });
    it('returns Google Maps for maps', () => {
      expect(getProviderLabel('maps')).toBe('Google Maps');
    });
  });
});

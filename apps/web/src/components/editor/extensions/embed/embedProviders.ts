export type EmbedProvider = 'youtube' | 'vimeo' | 'figma' | 'maps';

/** True for the domain itself or one of its subdomains, never for a look-alike. */
function isHost(hostname: string, domain: string): boolean {
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

export function matchProvider(url: string): EmbedProvider | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const { protocol, hostname, pathname } = parsed;
  if (protocol !== 'https:' && protocol !== 'http:') return null;
  if (isHost(hostname, 'youtube.com') || hostname === 'youtu.be') return 'youtube';
  if (isHost(hostname, 'vimeo.com')) return 'vimeo';
  if (
    isHost(hostname, 'figma.com') &&
    (pathname.startsWith('/file') || pathname.startsWith('/proto'))
  )
    return 'figma';
  if (
    (isHost(hostname, 'google.com') && pathname.startsWith('/maps')) ||
    isHost(hostname, 'maps.google.com')
  )
    return 'maps';
  return null;
}

function toYouTubeEmbedUrl({ hostname, pathname, searchParams }: URL): string | null {
  const id =
    hostname === 'youtu.be'
      ? pathname.slice(1)
      : searchParams.get('v') || pathname.match(/^\/(?:embed|shorts)\/([\w-]+)/)?.[1];
  // The id goes into the path of the embed URL, so it must not carry "/", "?", "#" or "&".
  return id && /^[\w-]+$/.test(id) ? `https://www.youtube-nocookie.com/embed/${id}` : null;
}

export function toEmbedUrl(url: string): string | null {
  const provider = matchProvider(url);
  if (provider === null) return null;
  const parsed = new URL(url);

  switch (provider) {
    case 'youtube':
      return toYouTubeEmbedUrl(parsed);
    case 'vimeo': {
      const id = parsed.pathname.match(/^\/(\d+)/)?.[1];
      return id ? `https://player.vimeo.com/video/${id}` : null;
    }
    case 'figma':
      return `https://www.figma.com/embed?embed_host=librediary&url=${encodeURIComponent(url)}`;
    case 'maps':
      if (parsed.pathname.includes('/embed')) return url;
      return `https://maps.google.com/maps?q=${encodeURIComponent(url)}&output=embed`;
  }
}

/**
 * The only source for an iframe src. A stored embedUrl can be set by anyone who can write
 * the document, so it is always derived again from the page URL.
 */
export function deriveEmbedUrl(url: unknown): string | null {
  return typeof url === 'string' ? toEmbedUrl(url) : null;
}

export function getProviderLabel(provider: EmbedProvider): string {
  const labels: Record<EmbedProvider, string> = {
    youtube: 'YouTube',
    vimeo: 'Vimeo',
    figma: 'Figma',
    maps: 'Google Maps',
  };
  return labels[provider];
}

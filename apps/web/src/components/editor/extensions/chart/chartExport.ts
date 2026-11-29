/**
 * Chart block export: SVG as drawn, PNG by rasterising that SVG on a canvas.
 */

function triggerDownload(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

/** Safe file name stem: letters, digits, dash and underscore only. */
export function chartFileStem(name: string): string {
  const stem = name
    .slice(0, 80)
    .split(/[^\p{L}\p{N}_]+/u)
    .filter(Boolean)
    .join('-');
  return stem || 'chart';
}

export function downloadSvg(svg: string, stem: string): void {
  triggerDownload(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }), `${stem}.svg`);
}

/**
 * Draw the SVG on a canvas at `scale` and download a PNG. The background is
 * filled first, because a transparent PNG is hard to read on dark viewers.
 */
export async function downloadPng(
  svg: string,
  stem: string,
  size: { width: number; height: number },
  background: string,
  scale = 2
): Promise<void> {
  if (size.width <= 0 || size.height <= 0) {
    throw new RangeError(`Chart size must be positive, got ${size.width}x${size.height}`);
  }
  const svgUrl = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }));
  try {
    const img = new Image();
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('Could not draw the chart for PNG export'));
      img.src = svgUrl;
    });
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(size.width * scale);
    canvas.height = Math.round(size.height * scale);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D context is not available');
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('Could not create the PNG file');
    triggerDownload(blob, `${stem}.png`);
  } finally {
    URL.revokeObjectURL(svgUrl);
  }
}

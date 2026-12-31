/**
 * Which files nobody may upload. The server applies the rules to every upload. In an
 * encrypted workspace it cannot see the content, so the browser applies them too, to
 * the type that it reads from the bytes.
 */

/**
 * MIME types that are blocked because they can execute scripts when served
 * inline (XSS risk) or are dangerous executables.
 */
const BLOCKED_MIME_TYPES = new Set([
  // Script-capable types
  'text/html',
  'application/xhtml+xml',
  'image/svg+xml',
  'application/xml',
  'text/xml',
  // Executables
  'application/x-msdownload',
  'application/x-executable',
  'application/x-elf',
  'application/x-mach-binary',
  'application/x-dosexec',
  'application/vnd.microsoft.portable-executable',
  // Script files
  'application/javascript',
  'text/javascript',
  'application/x-httpd-php',
  'application/x-sh',
  'application/x-csh',
]);

/**
 * File extensions that are always blocked regardless of detected MIME type.
 */
const BLOCKED_EXTENSIONS = new Set([
  '.exe',
  '.bat',
  '.cmd',
  '.com',
  '.msi',
  '.scr',
  '.pif',
  '.sh',
  '.bash',
  '.csh',
  '.ksh',
  '.php',
  '.jsp',
  '.asp',
  '.aspx',
  '.htm',
  '.html',
  '.xhtml',
  '.svg',
  '.js',
  '.mjs',
  '.cjs',
  '.vbs',
  '.wsf',
  '.ps1',
]);

/** `mimeType` is the type read from the content where that is possible, else the claimed one. */
export function isBlockedUpload(mimeType: string, fileName: string): boolean {
  const dot = fileName.lastIndexOf('.');
  // A name that starts with its only dot has no extension
  const extension = dot > 0 ? fileName.slice(dot).toLowerCase() : '';
  return BLOCKED_MIME_TYPES.has(mimeType) || BLOCKED_EXTENSIONS.has(extension);
}

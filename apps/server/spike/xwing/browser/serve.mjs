import http from 'node:http'; import fs from 'node:fs'; import path from 'node:path';
const dir = process.argv[2]; const types = { '.html': 'text/html', '.mjs': 'text/javascript', '.json': 'application/json' };
const srv = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/result') {
    let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { fs.writeFileSync(path.join(dir, 'browser.json'), b); res.end('ok'); process.stdout.write('RESULT RECEIVED\n'); setTimeout(() => process.exit(0), 100); });
    return;
  }
  const f = path.join(dir, path.normalize(new URL(req.url, 'http://x').pathname));
  if (!f.startsWith(dir) || !fs.existsSync(f)) { res.statusCode = 404; return res.end(); }
  res.setHeader('content-type', types[path.extname(f)] ?? 'application/octet-stream'); res.end(fs.readFileSync(f));
});
srv.listen(8766, '127.0.0.1', () => process.stdout.write('listening\n'));

// Minimal static file server for the web tool. Serves the workspace root so
// the browser can fetch /web and /data over http(s)-compatible URLs.

import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs';
import { join, normalize, extname } from 'node:path';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT || 8080);
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.dpr': 'application/octet-stream',
};

createServer((request, response) => {
  const url = new URL(request.url, `http://${request.headers.host}`);
  if (url.pathname === '/') {
    response.writeHead(302, { location: '/web/' });
    response.end();
    return;
  }
  const path = url.pathname === '/web/' ? '/web/index.html' : url.pathname;
  const filePath = normalize(join(ROOT, path));
  if (!filePath.startsWith(ROOT)) {
    response.writeHead(403).end('forbidden');
    return;
  }
  stat(filePath, (statError, info) => {
    if (statError || !info.isFile()) {
      response.writeHead(404).end('not found');
      return;
    }
    readFile(filePath, (readError, body) => {
      if (readError) {
        response.writeHead(500).end('read error');
        return;
      }
      response.writeHead(200, {
        'content-type': MIME[extname(filePath)] || 'application/octet-stream',
        'cache-control': 'no-store',
      });
      response.end(body);
    });
  });
}).listen(PORT, () => {
  console.log(`双笔对照工具: http://localhost:${PORT}/`);
});

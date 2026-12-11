'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { sendNotFound } = require("./not-found");

function createStaticFileServer({ root, mimeTypes, canAccessAdmin = () => false }) {
  const publicRoot = path.resolve(root);
  const adminFiles = new Set([path.join(publicRoot, "admin.html"), path.join(publicRoot, "js/admin.js")]);

  return function serveFile(req, res, pathname) {
    const cleanPath = pathname === '/' ? '/index.html' : (["/admin", "/admin/"].includes(pathname) ? "/admin.html" : pathname);
    const filePath = path.resolve(publicRoot, cleanPath.replace(/^\/+/, ''));
    if (filePath !== publicRoot && !filePath.startsWith(`${publicRoot}${path.sep}`)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }
    if (adminFiles.has(filePath) && !canAccessAdmin(req)) return sendNotFound(req, res, pathname);
    fs.readFile(filePath, (error, data) => {
      if (error) return sendNotFound(req, res, pathname);
      const etag = `"${data.length}-${crypto.createHash('md5').update(data).digest('hex').slice(0, 8)}"`;
      const headers = {
        'Content-Type': mimeTypes[path.extname(filePath)] || 'application/octet-stream',
        'Cache-Control': 'no-cache',
        'ETag': etag,
      };
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, headers);
        res.end();
        return;
      }
      res.writeHead(200, { ...headers, 'Content-Length': data.length });
      res.end(req.method === "HEAD" ? undefined : data);
    });
  };
}

module.exports = { createStaticFileServer };

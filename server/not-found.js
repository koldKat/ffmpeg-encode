const path = require("node:path");

function sendNotFound(req, res, pathname) {
  const destination = req.headers["sec-fetch-dest"];
  const extension = path.extname(pathname);
  const document = destination
    ? ["document", "frame", "iframe"].includes(destination)
    : /\btext\/html\b/i.test(req.headers.accept || "") || !extension || extension === ".html";
  const page = document && !pathname.startsWith("/api/");
  res.writeHead(404, {
    "Content-Type": page ? "text/html; charset=utf-8" : "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Robots-Tag": "noindex",
    "X-Content-Type-Options": "nosniff",
  });
  const body = page ? `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Page not found | VideoKat</title><link rel="icon" href="/favicon.svg">
<link rel="stylesheet" href="/css/not-found.css"></head>
<body><main>
<img class="error-art" src="/icons/cutting-room-cat.webp" width="960" height="540" alt="A cat pulls a strip of film from beneath a video editing desk">
<p class="error-code">404 · Page not found</p><h1>This scene got cut</h1>
<p>We checked both passes. The cat left the page on the cutting-room floor.</p>
<a href="/">← Back to VideoKat</a></main></body></html>` : "Not found";
  res.end(req.method === "HEAD" ? undefined : body);
}

module.exports = { sendNotFound };

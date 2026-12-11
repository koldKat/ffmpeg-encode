'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createStaticFileServer } = require('../server/static');

const root = path.join(__dirname, '..');
const read = relative => fs.readFileSync(path.join(root, relative), 'utf8');

test('maintained assets use clean URLs and server revalidation', () => {
  const html = read('public/index.html');
  const manifest = read('public/manifest.webmanifest');

  assert.doesNotMatch(`${html}\n${manifest}`, /[?&](?:v|ver|version)=\d+/);
});

function requestStatic(serveFile, pathname, headers = {}) {
  return new Promise(resolve => {
    const response = {
      status: 0,
      headers: {},
      body: Buffer.alloc(0),
      writeHead(status, responseHeaders = {}) {
        this.status = status;
        this.headers = responseHeaders;
      },
      end(data = Buffer.alloc(0)) {
        this.body = Buffer.isBuffer(data) ? data : Buffer.from(String(data));
        resolve(this);
      },
    };
    serveFile({ method: 'GET', headers }, response, pathname);
  });
}

test('static assets revalidate with content ETags', async t => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ffmpeg-static-'));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  fs.writeFileSync(path.join(tempRoot, 'app.js'), 'export const ready = true;');
  const serveFile = createStaticFileServer({ root: tempRoot, mimeTypes: { '.js': 'application/javascript' } });

  const first = await requestStatic(serveFile, '/app.js');
  assert.equal(first.status, 200);
  assert.equal(first.headers['Cache-Control'], 'no-cache');
  assert.ok(first.headers.ETag);
  assert.equal(first.body.toString(), 'export const ready = true;');

  const second = await requestStatic(serveFile, '/app.js', { 'if-none-match': first.headers.ETag });
  assert.equal(second.status, 304);
  assert.equal(second.headers.ETag, first.headers.ETag);
  assert.equal(second.body.length, 0);
});

test('public admin and missing pages share the VideoKat 404', async () => {
  const serveFile = createStaticFileServer({
    root: path.join(root, 'public'),
    mimeTypes: { '.html': 'text/html; charset=utf-8', '.webp': 'image/webp' },
    canAccessAdmin: request => request.headers.host === 'localhost',
  });
  const targets = ['/admin', '/admin/', '/admin.html', '/missing-page'];
  const pages = await Promise.all(targets.map(target => requestStatic(serveFile, target, { host: 'videokat.net' })));
  for (const page of pages) {
    assert.equal(page.status, 404);
    assert.match(page.headers['Content-Type'], /text\/html/);
    assert.match(page.body.toString(), /This scene got cut/);
    assert.match(page.body.toString(), /class="error-art" src="\/icons\/cutting-room-cat\.webp"/);
    assert.match(page.body.toString(), /href="\/">← Back to VideoKat/);
  }
  assert.ok(pages.every(page => page.body.equals(pages[0].body)));
  const art = await requestStatic(serveFile, '/icons/cutting-room-cat.webp');
  assert.equal(art.status, 200);
  assert.equal(art.headers['Content-Type'], 'image/webp');
  assert.equal(art.body.toString('ascii', 0, 4), 'RIFF');
  const admin = await requestStatic(serveFile, '/admin', { host: 'localhost' });
  assert.equal(admin.status, 200);
  assert.doesNotMatch(admin.body.toString(), /This scene got cut/);
  const asset = await requestStatic(serveFile, '/js/admin.js', { host: 'videokat.net', 'sec-fetch-dest': 'script' });
  assert.equal(asset.status, 404);
  assert.match(asset.headers['Content-Type'], /text\/plain/);
});

test('saved sessions hide login until authentication resolves', async () => {
  const html = read('public/index.html');
  const css = read('public/css/style.css');
  const app = read('public/js/app.js');

  assert.match(html, /src="\/js\/app-config\.js"/);
  assert.match(html, /localStorage\.getItem\(globalThis\.FFMPEG_WEBAPP_CLIENT_CONFIG\.sessionStorageKey\)/);
  assert.match(html, /id="session-screen"[^>]*role="status"/);
  assert.match(css, /\.restoring-session #login-screen\s*\{\s*display: none/);
  assert.match(app, /document\.documentElement\.classList\.remove\('restoring-session'\)/);
  const start = app.indexOf('async function hydrateApp() {');
  const hydrate = app.slice(start, app.indexOf('\n}\n', start)+2);
  let resolveState;
  const state = new Promise(resolve => { resolveState=resolve; });
  const screens=[];
  let opened=0;
  const pending = require('node:vm').runInNewContext(hydrate+';hydrateApp();', {
    viewer:null,
    apiFetch:async url=>url==='/api/me'?{username:'Saved',canUseApp:true}:state,
    setAuthorizedUsername(){},showScreen:name=>screens.push(name),render(){},
    fetchFullQueue:async()=>{},setFullQueue(){},resetActiveQueue(){},clearQueueSelection(){},openEvents(){opened++;},
  });
  await Promise.resolve();await Promise.resolve();
  assert.deepEqual(screens,[], 'Dashboard stays covered while its initial data is pending');
  resolveState({active:true});await pending;
  assert.deepEqual(screens,['app']);assert.equal(opened,1);
});

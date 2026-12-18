// Netlify Functions entry: adapts the same ShowUp HTTP server to the
// Lambda-style event Netlify passes in. Demo state is ephemeral per warm
// instance; no real money moves in demo mode.
import { Readable, Writable } from 'node:stream';
import { createShowUpServer, configFromEnv } from '../../src/server.js';

let server = null;
let initError = null;
try {
  server = createShowUpServer(configFromEnv(process.env)).server;
} catch (error) {
  initError = error;
}

export async function handler(event) {
  if (initError) {
    return {
      statusCode: 500,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ error: `server config error: ${initError.message}` }),
    };
  }
  const url = event.rawUrl
    ?? `https://${event.headers.host ?? 'localhost'}${event.path}`;
  const req = Readable.from(event.body ? [Buffer.from(event.body, event.isBase64Encoded ? 'base64' : 'utf8')] : []);
  req.method = event.httpMethod;
  req.url = new URL(url).pathname + new URL(url).search;
  req.headers = Object.fromEntries(
    Object.entries(event.headers).map(([k, v]) => [k.toLowerCase(), v]),
  );
  return await new Promise((resolve) => {
    const chunks = [];
    const res = new Writable({
      write(chunk, _enc, cb) { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); cb(); },
    });
    res.statusCode = 200;
    res.headers = {};
    res.writeHead = function (status, headers) {
      this.statusCode = status; Object.assign(this.headers, headers ?? {}); return this;
    };
    res.setHeader = function (k, v) { this.headers[k] = v; };
    res.on('finish', () => resolve({
      statusCode: res.statusCode,
      headers: res.headers,
      body: Buffer.concat(chunks).toString('utf8'),
    }));
    server.emit('request', req, res);
  });
}

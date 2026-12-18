// Vercel serverless entry: wraps the same ShowUp HTTP server used locally.
// Demo state is ephemeral per warm instance; no real money moves in demo mode.
import { createShowUpServer, configFromEnv } from '../src/server.js';

let server = null;
let initError = null;
try {
  server = createShowUpServer(configFromEnv(process.env)).server;
} catch (error) {
  initError = error;
}

export default function handler(req, res) {
  if (initError) {
    res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ error: `server config error: ${initError.message}` }));
  }
  return server.emit('request', req, res);
}

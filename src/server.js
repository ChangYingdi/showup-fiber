// ShowUp server: static demo page plus the authenticated booking API.
//
// Trust boundary, plainly: the preimage is generated and held only here,
// server-side. It is never sent to the browser and never shown to the shop.
// Role tokens (shop / customer / operator) gate every money-moving action;
// the core state machine only accepts principals this layer issues after a
// token check. Demo mode on loopback mints ephemeral role tokens so the flow
// can be tried locally; live mode and any non-loopback bind require real
// tokens, a shop code and a state file, and refuse to start without them.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import * as core from './core.js';
import { DemoFiberAdapter, LiveFiberAdapter, sha256Hex } from './fiber-adapter.js';

const root = path.dirname(fileURLToPath(import.meta.url));
const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};
const ROLES = ['shop', 'customer', 'operator'];

function isLoopback(host) {
  return ['127.0.0.1', 'localhost', '::1'].includes(host);
}

export function configFromEnv(env = process.env) {
  const mode = env.SHOWUP_MODE ?? 'demo';
  if (!['demo', 'live'].includes(mode)) throw new Error('SHOWUP_MODE must be demo or live');
  const host = env.HOST ?? '127.0.0.1';
  const port = Number(env.PORT ?? 4173);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`invalid PORT: ${env.PORT}`);
  }
  const tokens = {
    shop: env.SHOWUP_SHOP_TOKEN ?? null,
    customer: env.SHOWUP_CUSTOMER_TOKEN ?? null,
    operator: env.SHOWUP_OPERATOR_TOKEN ?? null,
  };
  const shopCode = env.SHOWUP_SHOP_CODE ?? null;
  const stateFile = env.SHOWUP_STATE_FILE ?? null;
  if (!isLoopback(host) && env.SHOWUP_TLS_TERMINATED !== '1') {
    throw new Error('non-loopback bind requires TLS termination (set SHOWUP_TLS_TERMINATED=1 behind a TLS proxy)');
  }
  const demoLocal = mode === 'demo' && isLoopback(host);
  if (!demoLocal) {
    for (const role of ROLES) {
      if (!tokens[role] || tokens[role].length < 16) {
        throw new Error(`SHOWUP_${role.toUpperCase()}_TOKEN (16+ chars) required outside loopback demo`);
      }
    }
    if (new Set(Object.values(tokens)).size !== ROLES.length) {
      throw new Error('role tokens must be distinct');
    }
    if (!shopCode || shopCode.length < 6) throw new Error('SHOWUP_SHOP_CODE (6+ chars) required');
    if (!stateFile) throw new Error('SHOWUP_STATE_FILE required so the preimage survives restarts');
  }
  if (mode === 'live' && !env.SHOWUP_SHOP_RPC) {
    throw new Error('SHOWUP_SHOP_RPC required in live mode (customers pay from their own wallets)');
  }
  return {
    mode, host, port, tokens, shopCode, stateFile, demoLocal,
    shopRpc: env.SHOWUP_SHOP_RPC, customerRpc: env.SHOWUP_SHOP_RPC,
    shopRpcToken: env.SHOWUP_SHOP_RPC_TOKEN ?? null,
    customerRpcToken: env.SHOWUP_CUSTOMER_RPC_TOKEN ?? null,
    currency: env.SHOWUP_CURRENCY ?? 'Fibt',
  };
}

function tokenMatches(given, expected) {
  if (!given || !expected) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function createShowUpServer(config) {
  const adapter = config.mode === 'live'
    ? new LiveFiberAdapter({
      shopRpc: config.shopRpc, customerRpc: config.customerRpc,
      shopAuthToken: config.shopRpcToken, customerAuthToken: config.customerRpcToken,
      currency: config.currency,
    })
    : new DemoFiberAdapter();
  const tokens = { ...config.tokens };
  if (config.demoLocal) {
    for (const role of ROLES) tokens[role] ??= crypto.randomBytes(18).toString('hex');
  }
  const shopCode = config.shopCode ?? crypto.randomBytes(4).toString('hex').toUpperCase();

  if (config.stateFile) {
    const resolved = path.resolve(config.stateFile);
    if (resolved === root || resolved.startsWith(root + path.sep)) {
      throw new Error('SHOWUP_STATE_FILE must not live inside the static root');
    }
  }
  let record = null;
  if (config.stateFile && fs.existsSync(config.stateFile)) {
    if ((fs.statSync(config.stateFile).mode & 0o077) !== 0) {
      throw new Error('state file permissions too open (must be 0600)');
    }
    record = JSON.parse(fs.readFileSync(config.stateFile, 'utf8'));
    if (!record?.booking?.state || !record?.preimageHex || !record?.paymentHash) {
      throw new Error('state file corrupt: booking/preimage/hash missing');
    }
    const digest = crypto.createHash('sha256')
      .update(Buffer.from(record.preimageHex, 'hex')).digest('hex');
    if (digest !== record.paymentHash.replace(/^0x/, '')) {
      throw new Error('state file corrupt: preimage does not hash to paymentHash');
    }
  }
  function persist() {
    if (!config.stateFile) return;
    const tmp = `${config.stateFile}.tmp-${crypto.randomBytes(6).toString('hex')}`;
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(record));
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, config.stateFile);
    const dirFd = fs.openSync(path.dirname(path.resolve(config.stateFile)), 'r');
    try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
  }

  let queue = Promise.resolve();
  const serialize = (fn) => {
    const run = queue.then(fn, fn);
    queue = run.catch(() => {});
    return run;
  };
  let arrivalFailures = [];

  function publicView(role) {
    if (!record) return { mode: config.mode, currency: config.currency, role, booking: null, invoice: null };
    const { shopCode: _hidden, ...booking } = record.booking;
    return {
      mode: config.mode, currency: config.currency, role, booking,
      invoice: record.invoice
        ? { status: record.invoice.status, invoice: record.invoice.invoiceAddress ?? record.invoice.invoice }
        : null,
    };
  }

  async function reset(now) {
    const slot = new Date(now + 24 * 3600_000);
    slot.setHours(10, 0, 0, 0);
    if (slot.getTime() <= now) slot.setDate(slot.getDate() + 1);
    const preimage = crypto.randomBytes(32);
    record = {
      booking: core.createBooking({
        id: `booking-${crypto.randomBytes(6).toString('hex')}`,
        shop: 'Fade Room', service: 'Haircut',
        slot: slot.toISOString(), depositCkb: 20, shopCode, now,
      }),
      preimageHex: preimage.toString('hex'),
      paymentHash: await sha256Hex(preimage),
      invoice: null,
    };
    arrivalFailures = [];
    persist();
  }

  function trial(fn) {
    const clone = structuredClone(record.booking);
    fn(clone);
  }

  const actions = {
    async lock(now) {
      // Creates the hold invoice and returns its address. The customer pays
      // from their own wallet; the server never sends payment.
      if (record.booking.state === 'Received') return;
      trial((b) => core.lockDeposit(b, {
        paymentHash: record.paymentHash, amountCkb: b.depositCkb, status: 'Received',
      }, now));
      if (!record.invoice) {
        const expirySeconds = Math.ceil((Date.parse(record.booking.expiry) - now) / 1000);
        record.invoice = await adapter.createHoldInvoice({
          amountCkb: record.booking.depositCkb,
          paymentHash: record.paymentHash, expirySeconds,
        });
        persist();
      }
    },
    async 'demo-pay'(now) {
      if (config.mode !== 'demo') throw new Error('demo-pay exists only in demo mode');
      if (!record.invoice) throw new Error('create the invoice first (lock)');
      if (record.invoice.status === 'Open') {
        record.invoice = await adapter.payHoldInvoice(record.invoice);
        persist();
      }
    },
    async 'confirm-lock'(now) {
      if (record.booking.state === 'Received') {
        if (config.mode === 'live') {
          const invoice = await adapter.getInvoice(record.paymentHash);
          adapter.assertInvoice(invoice, {
            paymentHash: record.paymentHash,
            amountCkb: record.booking.depositCkb, statuses: ['Received', 'Paid', 'Cancelled'],
          });
        }
        return;
      }
      if (!record.invoice) throw new Error('create the invoice first (lock)');
      if (config.mode === 'live') {
        const invoice = await adapter.getInvoice(record.paymentHash);
        adapter.assertInvoice(invoice, {
          paymentHash: record.paymentHash,
          amountCkb: record.booking.depositCkb, statuses: ['Received'],
        });
        record.invoice = { ...invoice, invoiceAddress: record.invoice.invoiceAddress, status: 'Received' };
      }
      if (record.invoice.status !== 'Received') {
        throw new Error(`invoice is ${record.invoice.status}, not Received — pay the invoice address first`);
      }
      core.lockDeposit(record.booking, {
        paymentHash: record.paymentHash,
        amountCkb: record.booking.depositCkb, status: 'Received',
      }, now);
    },
    async arrive(now, body, actor) {
      arrivalFailures = arrivalFailures.filter((at) => now - at < 10 * 60_000);
      if (arrivalFailures.length >= 5) throw new Error('too many failed shop-code attempts, retry in 10 minutes');
      try {
        core.markArrival(record.booking, now, actor, body.shopCode);
        arrivalFailures = [];
      } catch (error) {
        if (/shop code/.test(error.message)) arrivalFailures.push(now);
        throw error;
      }
    },
    async checkin(now, _body, actor) {
      trial((b) => core.checkIn(b, now, actor));
      record.invoice = config.mode === 'live'
        ? await adapter.cancelInvoice(record.paymentHash, { amountCkb: record.booking.depositCkb })
        : await adapter.cancelInvoice(record.invoice);
      core.checkIn(record.booking, now, actor);
    },
    async cancel(now, _body, actor) {
      trial((b) => core.earlyCancel(b, now, actor));
      record.invoice = config.mode === 'live'
        ? await adapter.cancelInvoice(record.paymentHash, { amountCkb: record.booking.depositCkb })
        : await adapter.cancelInvoice(record.invoice);
      core.earlyCancel(record.booking, now, actor);
    },
    async dispute(now, _body, actor) {
      core.dispute(record.booking, now, actor);
    },
    async resolve(now, body, actor) {
      if (!['shop', 'customer'].includes(body.winner)) throw new Error('winner must be customer or shop');
      const winner = body.winner;
      trial((b) => core.resolveDispute(b, winner, now, actor));
      record.invoice = winner === 'shop'
        ? (config.mode === 'live'
          ? await adapter.settleInvoice(record.paymentHash, record.preimageHex, { amountCkb: record.booking.depositCkb })
          : await adapter.settleInvoice(record.invoice, record.preimageHex))
        : (config.mode === 'live'
          ? await adapter.cancelInvoice(record.paymentHash, { amountCkb: record.booking.depositCkb })
          : await adapter.cancelInvoice(record.invoice));
      core.resolveDispute(record.booking, winner, now, actor);
    },
    async 'confirm-noshow'(now, _body, actor) {
      core.confirmNoShow(record.booking, now, actor);
    },
    async expire(now, _body, actor) {
      trial((b) => core.expire(b, now, actor));
      if (record.invoice && ['Open', 'Received'].includes(record.invoice.status)) {
        record.invoice = config.mode === 'live'
          ? await adapter.cancelInvoice(record.paymentHash, { amountCkb: record.booking.depositCkb })
          : await adapter.cancelInvoice(await adapter.expireInvoice(record.invoice));
      }
      core.expire(record.booking, now, actor);
    },
    async 'release-arrival'(now, _body, actor) {
      trial((b) => core.releaseArrivalProof(b, now, actor));
      record.invoice = config.mode === 'live'
        ? await adapter.cancelInvoice(record.paymentHash, { amountCkb: record.booking.depositCkb })
        : await adapter.cancelInvoice(record.invoice);
      core.releaseArrivalProof(record.booking, now, actor);
    },
    async settle(now, _body, actor) {
      trial((b) => core.settleNoShow(b, now, actor));
      record.invoice = config.mode === 'live'
        ? await adapter.settleInvoice(record.paymentHash, record.preimageHex, { amountCkb: record.booking.depositCkb })
        : await adapter.settleInvoice(record.invoice, record.preimageHex);
      core.settleNoShow(record.booking, now, actor);
    },
  };
  const actionRoles = {
    lock: 'customer', 'demo-pay': 'customer', 'confirm-lock': 'customer',
    arrive: 'customer', cancel: 'customer', dispute: 'customer',
    checkin: 'shop', 'confirm-noshow': 'shop',
    resolve: 'operator', settle: 'operator', reset: 'operator',
    expire: 'operator', 'release-arrival': 'operator',
  };

  function roleFor(req) {
    const header = req.headers.authorization ?? '';
    const given = header.startsWith('Bearer ') ? header.slice(7) : null;
    return ROLES.find((role) => tokenMatches(given, tokens[role])) ?? null;
  }

  function sendJson(res, status, body) {
    const text = JSON.stringify(body);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(text),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    res.end(text);
  }

  async function readBody(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 16_384) throw new Error('request body too large');
      chunks.push(chunk);
    }
    if (size === 0) return {};
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || typeof parsed !== 'object') throw new Error('JSON object body required');
    return parsed;
  }

  const server = http.createServer(async (req, res) => {
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    } catch {
      res.writeHead(400);
      return res.end('bad request');
    }

    if (pathname.startsWith('/api/')) {
      try {
        const hostHeader = (req.headers.host ?? '').split(':')[0];
        if (!isLoopback(hostHeader) && config.demoLocal) {
          return sendJson(res, 403, { error: 'demo API is loopback-only' });
        }
        if (req.headers.origin) {
          const originHost = new URL(req.headers.origin).hostname;
          if (originHost !== hostHeader) return sendJson(res, 403, { error: 'cross-origin API call refused' });
        }
        if (pathname === '/api/demo-tokens' && req.method === 'GET') {
          if (!config.demoLocal) return sendJson(res, 404, { error: 'not found' });
          return sendJson(res, 200, { tokens, shopCode, mode: config.mode });
        }
        const role = roleFor(req);
        if (!role) return sendJson(res, 401, { error: 'role token required' });
        if (pathname === '/api/state' && req.method === 'GET') {
          return sendJson(res, 200, publicView(role));
        }
        const action = pathname.slice('/api/'.length);
        if (req.method !== 'POST' || !(action in actionRoles)) {
          return sendJson(res, 404, { error: 'not found' });
        }
        if (role !== actionRoles[action]) {
          return sendJson(res, 403, { error: `${actionRoles[action]} token required` });
        }
        const body = await readBody(req);
        const now = config.mode === 'demo' && Number.isFinite(body.demoNow)
          ? body.demoNow : Date.now();
        await serialize(async () => {
          if (action === 'reset' && record
            && ['Received', 'Disputed'].includes(record.booking.state)) {
            throw new Error('cannot reset a locked/disputed booking: close it out first');
          }
          if (action === 'reset' || !record) await reset(now);
          if (action !== 'reset') {
            await actions[action](now, body, core.principal(role, `${role}-api`));
          }
          persist();
        });
        return sendJson(res, 200, publicView(role));
      } catch (error) {
        return sendJson(res, 400, { error: error.message });
      }
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET, HEAD' });
      return res.end('method not allowed');
    }
    if (pathname === '/') pathname = '/index.html';
    if (!['/index.html', '/core.js'].includes(pathname)) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('not found');
    }
    const file = path.resolve(root, `.${pathname}`);
    let real = null;
    try { real = fs.realpathSync(file); } catch { /* missing file */ }
    const insideRoot = real !== null
      && (real === root || real.startsWith(fs.realpathSync(root) + path.sep));
    if (!insideRoot || !fs.statSync(real).isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('not found');
    }
    res.writeHead(200, {
      'content-type': types[path.extname(real)] ?? 'application/octet-stream',
      'content-length': fs.statSync(real).size,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'referrer-policy': 'no-referrer',
      'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'",
    });
    if (req.method === 'HEAD') return res.end();
    return fs.createReadStream(real).pipe(res);
  });

  return { server, tokens, shopCode };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const config = configFromEnv();
  const { server, tokens, shopCode } = createShowUpServer(config);
  server.listen(config.port, config.host, () => {
    console.log(`ShowUp ${config.mode} http://${config.host}:${config.port}`);
    if (config.demoLocal) {
      console.log('Loopback demo role tokens (ephemeral, local only):', tokens);
      console.log(`Loopback demo shop code: ${shopCode}`);
    }
  });
}

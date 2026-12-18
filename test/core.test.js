import test from 'node:test';
import assert from 'node:assert/strict';
import * as core from '../src/core.js';
import {
  DemoFiberAdapter,
  LiveFiberAdapter,
  ckbToShannons,
  normalizeHash256,
} from '../src/fiber-adapter.js';

const HASH = 'a'.repeat(64);
const SHOP = core.principal('shop', 'shop-1');
const CUSTOMER = core.principal('customer', 'customer-1');
const OPERATOR = core.principal('operator', 'operator-1');
const PROOF = { paymentHash: HASH, amountCkb: 20, status: 'Received' };
const SLOT = '2026-12-14T10:00:00+08:00';
const SLOT_MS = Date.parse(SLOT);
const HOUR = 3600_000;

function fresh(overrides = {}) {
  return core.createBooking({
    id: 'b1',
    shop: 'Fade Room',
    service: 'Haircut',
    slot: SLOT,
    depositCkb: 20,
    shopCode: 'CHAIR-7',
    now: SLOT_MS - 24 * HOUR,
    ...overrides,
  });
}
function locked(overrides) {
  const booking = fresh(overrides);
  core.lockDeposit(booking, PROOF, SLOT_MS - 24 * HOUR);
  return booking;
}

test('check-in releases the deposit', () => {
  const booking = locked();
  core.checkIn(booking, SLOT_MS, SHOP);
  assert.equal(booking.state, 'Released');
});

test('no-show settles only after the grace period', () => {
  const booking = locked();
  assert.throws(() => core.confirmNoShow(booking, SLOT_MS, SHOP), /grace/);
  core.confirmNoShow(booking, SLOT_MS + 16 * 60_000, SHOP);
  core.settleNoShow(booking, SLOT_MS + 16 * 60_000, OPERATOR);
  assert.equal(booking.state, 'Settled');
});

test('arrival proof blocks settlement; dispute pauses, then resolves', () => {
  const booking = locked();
  core.markArrival(booking, SLOT_MS, CUSTOMER, 'CHAIR-7');
  assert.throws(() => core.settleNoShow(booking, SLOT_MS + HOUR, OPERATOR), /arrival/);
  core.dispute(booking, SLOT_MS + HOUR, CUSTOMER);
  assert.equal(booking.state, 'Disputed');
  assert.throws(() => core.settleNoShow(booking, SLOT_MS + HOUR, OPERATOR), /disputed/);
  core.resolveDispute(booking, 'customer', SLOT_MS + 2 * HOUR, OPERATOR);
  assert.equal(booking.state, 'Released');
});

test('dispute can also resolve for the shop', () => {
  const booking = locked();
  core.markArrival(booking, SLOT_MS, CUSTOMER, 'CHAIR-7');
  core.dispute(booking, SLOT_MS + HOUR, CUSTOMER);
  core.resolveDispute(booking, 'shop', SLOT_MS + 2 * HOUR, OPERATOR);
  assert.equal(booking.state, 'Settled');
});

test('early cancel is free only strictly before the 2h window', () => {
  const booking = locked();
  core.earlyCancel(booking, SLOT_MS - 3 * HOUR, CUSTOMER);
  assert.equal(booking.state, 'Released');
  assert.throws(() => core.earlyCancel(locked(), SLOT_MS - 2 * HOUR, CUSTOMER), /2h window/);
  assert.throws(() => core.earlyCancel(locked(), SLOT_MS - HOUR, CUSTOMER), /2h window/);
});

test('expiry auto-releases a locked or disputed deposit', () => {
  const booking = locked();
  assert.throws(() => core.expire(booking, SLOT_MS, OPERATOR), /not expired/);
  core.expire(booking, Date.parse(booking.expiry) + 1, OPERATOR);
  assert.equal(booking.state, 'Expired');
});

test('settlement and dispute resolution lose to expiry', () => {
  const booking = locked();
  core.confirmNoShow(booking, SLOT_MS + HOUR, SHOP);
  assert.throws(
    () => core.settleNoShow(booking, Date.parse(booking.expiry) + 1, OPERATOR),
    /auto-release/,
  );
  const disputed = locked();
  core.markArrival(disputed, SLOT_MS, CUSTOMER, 'CHAIR-7');
  core.dispute(disputed, SLOT_MS + HOUR, CUSTOMER);
  assert.throws(
    () => core.resolveDispute(disputed, 'shop', Date.parse(disputed.expiry) + 1, OPERATOR),
    /auto-release/,
  );
});

test('arrival window and shop code are enforced', () => {
  const booking = locked({ shopCode: 'CHAIR-7' });
  assert.throws(() => core.markArrival(booking, SLOT_MS - 24 * HOUR, CUSTOMER, 'CHAIR-7'), /window/);
  assert.throws(() => core.markArrival(booking, SLOT_MS, CUSTOMER, 'wrong'), /shop code/);
  core.markArrival(booking, SLOT_MS, CUSTOMER, 'CHAIR-7');
  assert.throws(() => core.markArrival(booking, SLOT_MS, CUSTOMER, 'CHAIR-7'), /already/);
});

test('actor checks: only the right party may act', () => {
  const booking = locked();
  assert.throws(() => core.checkIn(booking, SLOT_MS, CUSTOMER), /shop only/);
  assert.throws(() => core.settleNoShow(booking, SLOT_MS + HOUR, SHOP), /operator only/);
  assert.throws(() => core.earlyCancel(booking, SLOT_MS - 3 * HOUR, SHOP), /customer only/);
  assert.throws(() => core.markArrival(booking, SLOT_MS, SHOP), /customer only/);
  // A bare role string is not authentication.
  assert.throws(() => core.checkIn(booking, SLOT_MS, 'shop'), /authenticated principal/);
  assert.throws(() => core.settleNoShow(booking, SLOT_MS + HOUR, OPERATOR), /confirmation required/);
});

test('createBooking rejects past slots and nonsense policy values', () => {
  assert.throws(() => fresh({ now: SLOT_MS + 1 }), /future/);
  assert.throws(() => fresh({ shop: '   ' }), /shop/);
  assert.throws(() => fresh({ depositCkb: Infinity }), /positive/);
  assert.throws(() => fresh({ depositCkb: '20' }), /positive/);
  assert.throws(() => fresh({ graceMinutes: -1 }), /graceMinutes/);
  assert.throws(() => fresh({ disputeHours: 0 }), /disputeHours/);
  assert.throws(() => fresh({ shopCode: null }), /shopCode/);
  assert.throws(() => fresh({ shopCode: 'abc' }), /shopCode/);
});

test('lockDeposit rejects zero hash, double lock and late lock', () => {
  const now = SLOT_MS - 24 * HOUR;
  assert.throws(() => core.lockDeposit(fresh(), { ...PROOF, paymentHash: '0'.repeat(64) }, now), /non-zero/);
  assert.throws(() => core.lockDeposit(fresh(), { ...PROOF, paymentHash: 'nope' }, now), /sha256/);
  assert.throws(() => core.lockDeposit(fresh(), HASH, now), /sha256/);
  assert.throws(() => core.lockDeposit(fresh(), { ...PROOF, amountCkb: 1 }, now), /amount/);
  assert.throws(() => core.lockDeposit(fresh(), { ...PROOF, status: 'Open' }, now), /Received/);
  const booking = locked();
  assert.throws(() => core.lockDeposit(booking, PROOF, now), /only open/);
  assert.throws(() => core.lockDeposit(fresh(), PROOF, SLOT_MS + 27 * HOUR), /auto-release/);
});

test('dispute after the dispute window is closed', () => {
  const booking = locked();
  core.markArrival(booking, SLOT_MS, CUSTOMER, 'CHAIR-7');
  assert.throws(
    () => core.dispute(booking, Date.parse(booking.disputeUntil) + 1, CUSTOMER),
    /closed/,
  );
});

test('calculator math and input validation', () => {
  assert.equal(core.monthlyLoss({ bookings: 400, ticketUsd: 15, noShowRate: 0.1 }), 600);
  assert.equal(core.recovered({ bookings: 400, ticketUsd: 15, before: 0.1, after: 0.04 }), 360);
  assert.throws(() => core.monthlyLoss({ bookings: -1, ticketUsd: 15, noShowRate: 0.1 }));
  assert.throws(() => core.monthlyLoss({ bookings: 400, ticketUsd: 15, noShowRate: 2 }));
  assert.throws(() => core.monthlyLoss({ bookings: NaN, ticketUsd: 15, noShowRate: 0.1 }));
});

test('ckbToShannons is exact, including small decimals', () => {
  assert.equal(ckbToShannons(20), 2_000_000_000n);
  assert.equal(ckbToShannons('0.29'), 29_000_000n);
  assert.equal(ckbToShannons('1.00000001'), 100_000_001n);
  assert.throws(() => ckbToShannons('1.000000001'), /8 decimals/);
  assert.throws(() => ckbToShannons(0), /positive/);
  assert.throws(() => ckbToShannons(-5), /8 decimals/);
});

test('normalizeHash256 adds the 0x prefix and rejects zero', () => {
  assert.equal(normalizeHash256(HASH), `0x${HASH}`);
  assert.equal(normalizeHash256(`0x${HASH.toUpperCase()}`), `0x${HASH}`);
  assert.throws(() => normalizeHash256('0'.repeat(64)), /non-zero/);
});

test('demo adapter enforces invoice state transitions', async () => {
  const adapter = new DemoFiberAdapter();
  const invoice = await adapter.createHoldInvoice({
    amountCkb: 20, paymentHash: HASH, expirySeconds: 3600,
  });
  assert.equal(invoice.status, 'Open');
  await assert.rejects(() => adapter.settleInvoice(invoice), /Received/);
  const received = await adapter.payHoldInvoice(invoice);
  assert.equal(received.status, 'Received');
  assert.equal((await adapter.payHoldInvoice(received)).status, 'Received'); // idempotent retry
  await assert.rejects(() => adapter.settleInvoice(received), /preimage/);
  await assert.rejects(() => adapter.settleInvoice(received, 'b'.repeat(64)), /does not hash/);
  assert.equal((await adapter.cancelInvoice(received)).status, 'Cancelled');
});

test('live adapter sends FNN-shaped params and verifies node replies', async () => {
  const adapter = new LiveFiberAdapter({ shopRpc: 'http://localhost:8227' });
  const sent = [];
  const invoice = {
    invoice_address: 'fibt1demo', payment_hash: `0x${HASH}`,
    amount: '0x77359400', status: 'Open',
  };
  adapter.rpc = async (url, method, params) => {
    sent.push({ url, method, params });
    if (method === 'new_invoice') return invoice;
    if (method === 'get_invoice') return { ...invoice, status: adapter._status ?? 'Received' };
    return {};
  };
  const created = await adapter.createHoldInvoice({ amountCkb: 20, paymentHash: HASH, expirySeconds: 3600 });
  assert.equal(created.invoiceAddress, 'fibt1demo');
  assert.deepEqual(sent[0], {
    url: 'http://localhost:8227',
    method: 'new_invoice',
    params: {
      amount: '0x77359400',
      currency: 'Fibt',
      payment_hash: `0x${HASH}`,
      hash_algorithm: 'sha256',
      expiry: '0xe10',
    },
  });
  // The adapter never pays on the customer's behalf.
  assert.equal(adapter.payHoldInvoice, undefined);
  assert.throws(
    () => adapter.assertInvoice({ ...invoice, amount: '0x1', status: 'Received' },
      { paymentHash: HASH, amountCkb: 20, statuses: ['Received'] }),
    /amount mismatch/,
  );
  await assert.rejects(
    () => adapter.createHoldInvoice({ amountCkb: 20, paymentHash: HASH, expirySeconds: '2026-12-15' }),
    /seconds/,
  );
});

test('live adapter refuses unauthenticated remote RPC and token crossover', () => {
  assert.throws(
    () => new LiveFiberAdapter({ shopRpc: 'https://shop.example' }),
    /auth token/,
  );
  assert.throws(
    () => new LiveFiberAdapter({
      shopRpc: 'http://shop.example', shopAuthToken: 'x'.repeat(20),
    }),
    /https/,
  );
  assert.throws(
    () => new LiveFiberAdapter({ shopRpc: 'http://user:pass@shop' }),
    /credentials/,
  );
});

test('booking horizon and deposit precision are capped', () => {
  assert.throws(() => fresh({ slot: new Date(SLOT_MS + 8 * 24 * HOUR).toISOString() }), /within 7 days/);
  assert.throws(() => fresh({ depositCkb: 0.123456789 }), /8 decimals/);
  assert.throws(() => fresh({ graceMinutes: 15.5 }), /graceMinutes/);
});

test('expiry instant itself belongs to auto-release', () => {
  const booking = locked();
  const expiry = Date.parse(booking.expiry);
  core.confirmNoShow(booking, SLOT_MS + HOUR, SHOP);
  assert.throws(() => core.settleNoShow(booking, expiry, OPERATOR), /auto-release/);
  core.expire(booking, expiry, OPERATOR);
  assert.equal(booking.state, 'Expired');
});

test('calculator rejects fractional bookings and backwards recovery', () => {
  assert.throws(() => core.monthlyLoss({ bookings: 400.5, ticketUsd: 15, noShowRate: 0.1 }));
  assert.throws(() => core.recovered({ bookings: 400, ticketUsd: 15, before: 0.04, after: 0.1 }), /exceed/);
});

test('ckbToShannons handles exponent-form numbers', () => {
  assert.equal(ckbToShannons(0.00000001), 1n);
  assert.equal(ckbToShannons(1e-8), 1n);
});

test('demo adapter expires and cancels expired like the live node', async () => {
  const adapter = new DemoFiberAdapter();
  const invoice = await adapter.createHoldInvoice({ amountCkb: 20, paymentHash: HASH, expirySeconds: 60 });
  const received = await adapter.payHoldInvoice(invoice);
  const expired = await adapter.expireInvoice(received);
  assert.equal(expired.status, 'Expired');
  assert.equal((await adapter.cancelInvoice(expired)).status, 'Cancelled');
});

test('live adapter wraps RPC params in an array and validates endpoints', async () => {
  assert.throws(() => new LiveFiberAdapter({ shopRpc: 'ftp://x' }), /http/);
  const adapter = new LiveFiberAdapter({ shopRpc: 'http://localhost:8227' });
  let body;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    body = JSON.parse(options.body);
    return { ok: true, text: async () => JSON.stringify({ id: 1, result: { status: 'Open' } }) };
  };
  try {
    await adapter.getInvoice(HASH);
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.deepEqual(body.params, [{ payment_hash: `0x${HASH}` }]);
  await assert.rejects(
    () => adapter.createHoldInvoice({ amountCkb: 20, paymentHash: HASH, expirySeconds: 60, description: 'x'.repeat(640) }),
    /639 bytes/,
  );
});

test('dispute cannot settle before the slot; proof defaults to customer', () => {
  const booking = locked();
  core.markArrival(booking, SLOT_MS - 30 * 60_000, CUSTOMER, 'CHAIR-7');
  assert.throws(() => core.dispute(booking, SLOT_MS - 29 * 60_000, CUSTOMER), /grace/);
  core.dispute(booking, SLOT_MS + HOUR, CUSTOMER);
  assert.throws(() => core.resolveDispute(booking, 'shop', SLOT_MS, OPERATOR), /predate/);
  const stuck = locked();
  core.markArrival(stuck, SLOT_MS, CUSTOMER, 'CHAIR-7');
  assert.throws(() => core.releaseArrivalProof(stuck, SLOT_MS + HOUR, OPERATOR), /still open/);
  core.releaseArrivalProof(stuck, Date.parse(stuck.disputeUntil) + 1, OPERATOR);
  assert.equal(stuck.state, 'Released');
});

test('unpaid open slot can be released by the shop', () => {
  const booking = fresh();
  core.cancelOpen(booking, SLOT_MS - HOUR, SHOP);
  assert.equal(booking.state, 'Expired');
});

test('amount rounding is never silent', () => {
  assert.throws(() => ckbToShannons(1.000000001), /8 decimals/);
  assert.throws(() => ckbToShannons(0.123456789), /8 decimals/);
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configFromEnv, createShowUpServer } from '../src/server.js';

test('server API enforces role tokens and never leaks preimage or shop code', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'showup-'));
  const stateFile = path.join(dir, 'state.json');
  const config = configFromEnv({ SHOWUP_STATE_FILE: stateFile });
  const { server, tokens, shopCode } = createShowUpServer(config);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (action, token, body = {}) => {
    const response = await fetch(`${base}/api/${action}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  };
  try {
    assert.equal((await call('lock', null)).status, 401);
    assert.equal((await call('lock', tokens.shop)).status, 403);
    let view = (await call('reset', tokens.operator)).data;
    assert.equal(view.booking.state, 'Open');
    assert.equal(view.booking.shopCode, undefined);
    assert.ok(view.bookingShopCode.startsWith(shopCode)); // per-booking code, shop/operator only
    const bookingCode = view.bookingShopCode;
    view = (await call('lock', tokens.customer)).data;
    assert.equal(view.booking.state, 'Open');
    assert.equal(view.invoice.status, 'Open');
    assert.equal((await call('confirm-lock', tokens.customer)).status, 400);
    view = (await call('demo-pay', tokens.customer)).data;
    view = (await call('confirm-lock', tokens.customer)).data;
    assert.equal(view.booking.state, 'Received');
    assert.equal((await call('reset', tokens.operator)).status, 400);
    assert.equal(view.invoice.status, 'Received');
    const slot = Date.parse(view.booking.slot);
    assert.equal((await call('arrive', tokens.customer, { demoNow: slot, shopCode: 'wrong-code' })).status, 400);
    view = (await call('arrive', tokens.customer, { demoNow: slot, shopCode: bookingCode })).data;
    assert.ok(view.booking.arrivalProof);
    view = (await call('checkin', tokens.shop, { demoNow: slot })).data;
    assert.equal(view.booking.state, 'Released');
    assert.equal(view.invoice.status, 'Cancelled');
    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.match(saved.preimageHex, /^[0-9a-f]{64}$/);
    assert.equal(JSON.stringify(view).includes(saved.preimageHex), false);
    assert.equal(fs.statSync(stateFile).mode & 0o777, 0o600);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('server refuses live or non-loopback without credentials and state', () => {
  assert.throws(() => configFromEnv({ SHOWUP_MODE: 'live' }), /TOKEN/);
  assert.throws(() => configFromEnv({ HOST: '0.0.0.0' }), /TLS/);
  assert.throws(() => configFromEnv({
    HOST: '0.0.0.0',
    SHOWUP_SHOP_TOKEN: 's'.repeat(20),
    SHOWUP_CUSTOMER_TOKEN: 'c'.repeat(20),
    SHOWUP_OPERATOR_TOKEN: 'o'.repeat(20),
  }), /TLS/);
  assert.throws(() => configFromEnv({
    HOST: '0.0.0.0', SHOWUP_TLS_TERMINATED: '1',
    SHOWUP_SHOP_TOKEN: 's'.repeat(20),
    SHOWUP_CUSTOMER_TOKEN: 'c'.repeat(20),
    SHOWUP_OPERATOR_TOKEN: 'o'.repeat(20),
  }), /SHOP_CODE/);
});

test('demo adapter terminal transitions are idempotent for crash retry', async () => {
  const adapter = new DemoFiberAdapter();
  const { createHash } = await import('node:crypto');
  const preimage = 'b'.repeat(64);
  const hash = createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex');
  const invoice = await adapter.createHoldInvoice({ amountCkb: 20, paymentHash: hash, expirySeconds: 60 });
  const received = await adapter.payHoldInvoice(invoice);
  const paid = await adapter.settleInvoice(received, preimage);
  assert.equal((await adapter.settleInvoice(paid, preimage)).status, 'Paid');
  const cancelled = await adapter.cancelInvoice(received);
  assert.equal((await adapter.cancelInvoice(cancelled)).status, 'Cancelled');
  await assert.rejects(() => adapter.payHoldInvoice(invoice, Date.now() + 61_000), /expired/);
});

test('reconcileTerminal aligns a wedged booking with terminal invoice', () => {
  const booking = locked();
  core.reconcileTerminal(booking, 'Paid', SLOT_MS + HOUR, OPERATOR);
  assert.equal(booking.state, 'Settled');
  assert.throws(() => core.reconcileTerminal(booking, 'Cancelled', SLOT_MS + HOUR, OPERATOR), /terminal/);
  assert.throws(() => core.reconcileTerminal(locked(), 'Received', SLOT_MS, OPERATOR), /not terminal/);
  assert.throws(() => core.reconcileTerminal(locked(), 'Paid', SLOT_MS, SHOP), /operator only/);
});

test('live adapter rejects currency/hash-algorithm/address network mismatch', async () => {
  const adapter = new LiveFiberAdapter({ shopRpc: 'http://localhost:8227' });
  const base = { payment_hash: `0x${HASH}`, amount: '0x77359400', status: 'Open' };
  assert.throws(() => adapter.assertInvoice({ ...base, currency: 'Fibb' },
    { paymentHash: HASH, amountCkb: 20, statuses: ['Open'] }), /currency/);
  assert.throws(() => adapter.assertInvoice({ ...base, hash_algorithm: 'ckb_hash' },
    { paymentHash: HASH, amountCkb: 20, statuses: ['Open'] }), /hash_algorithm/);
  adapter.rpc = async () => ({ ...base, invoice_address: 'fibb1mainnet' });
  await assert.rejects(
    () => adapter.createHoldInvoice({ amountCkb: 20, paymentHash: HASH, expirySeconds: 60 }),
    /fibt1/,
  );
});

test('config gates mainnet, dead customer RPC, weak tokens and shop code', () => {
  assert.throws(() => configFromEnv({ SHOWUP_CURRENCY: 'Fibb' }), /MAINNET/);
  assert.equal(configFromEnv({ SHOWUP_CURRENCY: 'Fibb', SHOWUP_ALLOW_MAINNET: '1' }).currency, 'Fibb');
  assert.throws(() => configFromEnv({ SHOWUP_CUSTOMER_RPC: 'http://x' }), /never pays/);
  assert.throws(() => configFromEnv({
    SHOWUP_MODE: 'live', SHOWUP_SHOP_RPC: 'http://localhost:8227',
    SHOWUP_SHOP_TOKEN: 's'.repeat(19), SHOWUP_CUSTOMER_TOKEN: 'c'.repeat(20),
    SHOWUP_OPERATOR_TOKEN: 'o'.repeat(20), SHOWUP_SHOP_CODE: 'CHAIR-77',
    SHOWUP_STATE_FILE: '/tmp/showup-state.json',
  }), /20\+ chars/);
  assert.throws(() => configFromEnv({
    SHOWUP_MODE: 'live', SHOWUP_SHOP_RPC: 'http://localhost:8227',
    SHOWUP_SHOP_TOKEN: 's'.repeat(20), SHOWUP_CUSTOMER_TOKEN: 'c'.repeat(20),
    SHOWUP_OPERATOR_TOKEN: 'o'.repeat(20), SHOWUP_SHOP_CODE: 'short',
    SHOWUP_STATE_FILE: '/tmp/showup-state.json',
  }), /8\+ chars/);
});

test('server reset cannot destroy a live invoice; cancel-open closes it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'showup-'));
  const config = configFromEnv({ SHOWUP_STATE_FILE: path.join(dir, 'state.json') });
  const { server, tokens } = createShowUpServer(config);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (action, token) => {
    const response = await fetch(`${base}/api/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: '{}',
    });
    return { status: response.status, data: await response.json() };
  };
  try {
    await call('reset', tokens.operator);
    let view = (await call('lock', tokens.customer)).data;
    assert.equal(view.invoice.status, 'Open');
    // Unpaid but live invoice: reset would lose the preimage.
    assert.equal((await call('reset', tokens.operator)).status, 400);
    view = (await call('cancel-open', tokens.shop)).data;
    assert.equal(view.booking.state, 'Expired');
    assert.equal(view.invoice.status, 'Cancelled');
    assert.equal((await call('reset', tokens.operator)).status, 200);
    // Reconcile aligns booking with a terminal invoice.
    await call('lock', tokens.customer);
    await call('demo-pay', tokens.customer);
    view = (await call('confirm-lock', tokens.customer)).data;
    assert.equal(view.booking.state, 'Received');
    assert.equal((await call('reconcile', tokens.operator)).status, 400); // not terminal
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('paid-but-unconfirmed deposit still locks and settles (no evasion)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'showup-'));
  const config = configFromEnv({ SHOWUP_STATE_FILE: path.join(dir, 'state.json') });
  const { server, tokens } = createShowUpServer(config);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (action, token, body = {}) => {
    const response = await fetch(`${base}/api/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  };
  try {
    let view = (await call('reset', tokens.operator)).data;
    const slot = Date.parse(view.booking.slot);
    await call('lock', tokens.customer);
    await call('demo-pay', tokens.customer);
    // Customer never confirms; shop confirms no-show after grace anyway.
    view = (await call('confirm-noshow', tokens.shop, { demoNow: slot + 16 * 60_000 })).data;
    assert.equal(view.booking.state, 'Received');
    assert.ok(view.booking.noShowConfirmedAt);
    view = (await call('settle', tokens.operator, { demoNow: slot + 17 * 60_000 })).data;
    assert.equal(view.booking.state, 'Settled');
    assert.equal(view.invoice.status, 'Paid');
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('correct shop code is never locked out by failed guesses', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'showup-'));
  const config = configFromEnv({ SHOWUP_STATE_FILE: path.join(dir, 'state.json') });
  const { server, tokens } = createShowUpServer(config);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (action, token, body = {}) => {
    const response = await fetch(`${base}/api/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  };
  try {
    let view = (await call('reset', tokens.operator)).data;
    const code = view.bookingShopCode;
    const slot = Date.parse(view.booking.slot);
    await call('lock', tokens.customer);
    await call('demo-pay', tokens.customer);
    await call('confirm-lock', tokens.shop); // any role may confirm with evidence
    for (let i = 0; i < 5; i += 1) {
      assert.equal((await call('arrive', tokens.customer,
        { demoNow: slot, shopCode: 'wrong-code' })).status, 400);
    }
    view = (await call('arrive', tokens.customer, { demoNow: slot, shopCode: code })).data;
    assert.ok(view.booking.arrivalProof);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('persist failure rolls memory back to last persisted state', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'showup-'));
  const config = configFromEnv({ SHOWUP_STATE_FILE: path.join(dir, 'state.json') });
  const { server, tokens } = createShowUpServer(config);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (action, token, body = {}) => {
    const response = await fetch(`${base}/api/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  };
  try {
    let view = (await call('reset', tokens.operator)).data;
    const code = view.bookingShopCode;
    const slot = Date.parse(view.booking.slot);
    await call('lock', tokens.customer);
    await call('demo-pay', tokens.customer);
    await call('confirm-lock', tokens.customer);
    fs.rmSync(dir, { recursive: true, force: true });
    assert.equal((await call('arrive', tokens.customer,
      { demoNow: slot, shopCode: code })).status, 400);
    const state = await fetch(`${base}/api/state`, {
      headers: { authorization: `Bearer ${tokens.customer}` },
    }).then((r) => r.json());
    assert.equal(state.booking.arrivalProof, null);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

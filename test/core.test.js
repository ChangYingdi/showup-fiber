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
    now: SLOT_MS - 24 * HOUR,
    ...overrides,
  });
}
function locked(overrides) {
  const booking = fresh(overrides);
  core.lockDeposit(booking, HASH, SLOT_MS - 24 * HOUR);
  return booking;
}

test('check-in releases the deposit', () => {
  const booking = locked();
  core.checkIn(booking, SLOT_MS);
  assert.equal(booking.state, 'Released');
});

test('no-show settles only after the grace period', () => {
  const booking = locked();
  assert.throws(() => core.settleNoShow(booking, SLOT_MS), /grace/);
  core.settleNoShow(booking, SLOT_MS + 16 * 60_000);
  assert.equal(booking.state, 'Settled');
});

test('arrival proof blocks settlement; dispute pauses, then resolves', () => {
  const booking = locked();
  core.markArrival(booking, SLOT_MS);
  assert.throws(() => core.settleNoShow(booking, SLOT_MS + HOUR), /arrival/);
  core.dispute(booking, SLOT_MS + HOUR);
  assert.equal(booking.state, 'Disputed');
  assert.throws(() => core.settleNoShow(booking, SLOT_MS + HOUR), /disputed/);
  core.resolveDispute(booking, 'customer', SLOT_MS + 2 * HOUR);
  assert.equal(booking.state, 'Released');
});

test('dispute can also resolve for the shop', () => {
  const booking = locked();
  core.markArrival(booking, SLOT_MS);
  core.dispute(booking, SLOT_MS + HOUR);
  core.resolveDispute(booking, 'shop', SLOT_MS + 2 * HOUR);
  assert.equal(booking.state, 'Settled');
});

test('early cancel is free only strictly before the 2h window', () => {
  const booking = locked();
  core.earlyCancel(booking, SLOT_MS - 3 * HOUR);
  assert.equal(booking.state, 'Released');
  assert.throws(() => core.earlyCancel(locked(), SLOT_MS - 2 * HOUR), /2h window/);
  assert.throws(() => core.earlyCancel(locked(), SLOT_MS - HOUR), /2h window/);
});

test('expiry auto-releases a locked or disputed deposit', () => {
  const booking = locked();
  assert.throws(() => core.expire(booking, SLOT_MS), /not expired/);
  core.expire(booking, Date.parse(booking.expiry) + 1);
  assert.equal(booking.state, 'Expired');
});

test('settlement and dispute resolution lose to expiry', () => {
  const booking = locked();
  assert.throws(
    () => core.settleNoShow(booking, Date.parse(booking.expiry) + 1),
    /auto-release/,
  );
  const disputed = locked();
  core.markArrival(disputed, SLOT_MS);
  core.dispute(disputed, SLOT_MS + HOUR);
  assert.throws(
    () => core.resolveDispute(disputed, 'shop', Date.parse(disputed.expiry) + 1),
    /auto-release/,
  );
});

test('arrival window and shop code are enforced', () => {
  const booking = locked({ shopCode: 'CHAIR-7' });
  assert.throws(() => core.markArrival(booking, SLOT_MS - 24 * HOUR, 'customer', 'CHAIR-7'), /window/);
  assert.throws(() => core.markArrival(booking, SLOT_MS, 'customer', 'wrong'), /shop code/);
  core.markArrival(booking, SLOT_MS, 'customer', 'CHAIR-7');
  assert.throws(() => core.markArrival(booking, SLOT_MS, 'customer', 'CHAIR-7'), /already/);
});

test('actor checks: only the right party may act', () => {
  const booking = locked();
  assert.throws(() => core.checkIn(booking, SLOT_MS, 'customer'), /shop only/);
  assert.throws(() => core.settleNoShow(booking, SLOT_MS + HOUR, 'customer'), /shop only/);
  assert.throws(() => core.earlyCancel(booking, SLOT_MS - 3 * HOUR, 'shop'), /customer only/);
  assert.throws(() => core.markArrival(booking, SLOT_MS, 'shop'), /customer only/);
});

test('createBooking rejects past slots and nonsense policy values', () => {
  assert.throws(() => fresh({ now: SLOT_MS + 1 }), /future/);
  assert.throws(() => fresh({ shop: '   ' }), /shop/);
  assert.throws(() => fresh({ depositCkb: Infinity }), /positive/);
  assert.throws(() => fresh({ depositCkb: '20' }), /positive/);
  assert.throws(() => fresh({ graceMinutes: -1 }), /graceMinutes/);
  assert.throws(() => fresh({ disputeHours: 0 }), /disputeHours/);
});

test('lockDeposit rejects zero hash, double lock and late lock', () => {
  assert.throws(() => core.lockDeposit(fresh(), '0'.repeat(64)), /non-zero/);
  assert.throws(() => core.lockDeposit(fresh(), 'nope'), /sha256/);
  const booking = locked();
  assert.throws(() => core.lockDeposit(booking, HASH), /only open/);
  assert.throws(() => core.lockDeposit(fresh(), HASH, SLOT_MS + 1), /passed/);
});

test('dispute after the dispute window is closed', () => {
  const booking = locked();
  core.markArrival(booking, SLOT_MS);
  assert.throws(
    () => core.dispute(booking, Date.parse(booking.disputeUntil) + 1),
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
  await assert.rejects(() => adapter.payHoldInvoice(received), /Open/);
  assert.equal((await adapter.settleInvoice(received)).status, 'Paid');
  assert.equal((await adapter.cancelInvoice(received)).status, 'Cancelled');
});

test('live adapter sends FNN-shaped params (hex, 0x hash, sha256, seconds)', async () => {
  const adapter = new LiveFiberAdapter({ shopRpc: 'http://shop', customerRpc: 'http://cust' });
  const sent = [];
  adapter.rpc = async (url, method, params) => { sent.push({ url, method, params }); return {}; };
  await adapter.createHoldInvoice({ amountCkb: 20, paymentHash: HASH, expirySeconds: 3600 });
  assert.deepEqual(sent[0], {
    url: 'http://shop',
    method: 'new_invoice',
    params: {
      amount: '0x77359400', // 20 CKB = 2,000,000,000 shannons
      currency: 'Fibt',
      payment_hash: `0x${HASH}`,
      hash_algorithm: 'sha256',
      expiry: '0xe10', // 3600 seconds
    },
  });
  await adapter.settleInvoice(HASH, 'b'.repeat(64));
  assert.equal(sent[1].params.payment_preimage, `0x${'b'.repeat(64)}`);
  await assert.rejects(
    () => adapter.createHoldInvoice({ amountCkb: 20, paymentHash: HASH, expirySeconds: '2026-12-15' }),
    /seconds/,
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
  assert.throws(() => core.settleNoShow(booking, expiry), /auto-release/);
  core.expire(booking, expiry);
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
  assert.throws(() => new LiveFiberAdapter({ shopRpc: 'ftp://x', customerRpc: 'http://y' }), /http/);
  const adapter = new LiveFiberAdapter({ shopRpc: 'http://shop', customerRpc: 'http://cust' });
  let body;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    body = JSON.parse(options.body);
    return { ok: true, json: async () => ({ result: { status: 'Open' } }) };
  };
  try {
    await adapter.getInvoice(HASH);
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.deepEqual(body.params, [{ payment_hash: `0x${HASH}` }]);
  await assert.rejects(() => adapter.payHoldInvoice('lnbc1xyz'), /Fiber invoice/);
  await assert.rejects(
    () => adapter.createHoldInvoice({ amountCkb: 20, paymentHash: HASH, expirySeconds: 60, description: 'x'.repeat(640) }),
    /639 bytes/,
  );
});

test('dispute cannot settle before the slot; proof defaults to customer', () => {
  const booking = locked();
  core.markArrival(booking, SLOT_MS - 30 * 60_000);
  assert.throws(() => core.dispute(booking, SLOT_MS - 29 * 60_000), /grace/);
  core.dispute(booking, SLOT_MS + HOUR);
  assert.throws(() => core.resolveDispute(booking, 'shop', SLOT_MS), /predate/);
  const stuck = locked();
  core.markArrival(stuck, SLOT_MS);
  assert.throws(() => core.releaseArrivalProof(stuck, SLOT_MS + HOUR), /still open/);
  core.releaseArrivalProof(stuck, Date.parse(stuck.disputeUntil) + 1);
  assert.equal(stuck.state, 'Released');
});

test('unpaid open slot can be released by the shop', () => {
  const booking = fresh();
  core.cancelOpen(booking, SLOT_MS - HOUR);
  assert.equal(booking.state, 'Expired');
});

test('amount rounding is never silent', () => {
  assert.throws(() => ckbToShannons(1.000000001), /8 decimals/);
  assert.throws(() => ckbToShannons(0.123456789), /8 decimals/);
});

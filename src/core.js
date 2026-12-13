// ShowUp booking-deposit state machine.
// Money movement itself lives behind the Fiber adapter; this module owns the
// rules for when a locked deposit may be released, settled, or expire.

export const STATES = {
  OPEN: 'Open',
  RECEIVED: 'Received',
  RELEASED: 'Released',
  SETTLED: 'Settled',
  EXPIRED: 'Expired',
  DISPUTED: 'Disputed',
};

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
// Customers may prove arrival from 30 minutes before the slot until the
// grace period ends; earlier proof would let anyone block settlement.
export const ARRIVAL_EARLY_MINUTES = 30;
// Free cancellation closes 2 hours before the slot; inside that window the
// shop policy (settle as a late cancel) applies.
export const FREE_CANCEL_HOURS = 2;
// Until the two-node spike measures real hold duration, bookings are capped
// at 7 days out: TLC expiry is bounded (docs: final delta max 14 days), so
// promising a month-long hold would be a claim we cannot keep.
export const MAX_BOOKING_HORIZON_DAYS = 7;

function requireText(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`missing booking field: ${field}`);
  }
  return value.trim();
}

function requireTime(now) {
  if (!Number.isFinite(now)) throw new Error('invalid timestamp');
  return now;
}

function move(booking, state, type, label, now) {
  booking.state = state;
  booking.events.push({ at: new Date(now).toISOString(), type, label });
  return booking;
}

export function createBooking({
  id,
  shop,
  service,
  slot,
  depositCkb,
  shopCode = null,
  now = Date.now(),
  graceMinutes = 15,
  disputeHours = 24,
}) {
  requireTime(now);
  const slotMs = new Date(slot).getTime();
  if (!Number.isFinite(slotMs)) throw new Error('invalid slot');
  if (slotMs <= now) throw new Error('slot must be in the future');
  if (!Number.isFinite(depositCkb) || depositCkb <= 0 || depositCkb > 1_000_000) {
    throw new Error('deposit must be positive');
  }
  if (Math.round(depositCkb * 1e8) / 1e8 !== depositCkb) {
    throw new Error('deposit must have at most 8 decimals (1 shannon)');
  }
  if (slotMs - now > MAX_BOOKING_HORIZON_DAYS * 24 * HOUR) {
    throw new Error(`slot must be within ${MAX_BOOKING_HORIZON_DAYS} days until hold duration is measured`);
  }
  if (!Number.isInteger(graceMinutes) || graceMinutes < 0 || graceMinutes > 120) {
    throw new Error('graceMinutes must be between 0 and 120');
  }
  if (!Number.isInteger(disputeHours) || disputeHours <= 0 || disputeHours > 72) {
    throw new Error('disputeHours must be between 0 and 72');
  }
  if (disputeHours * HOUR <= graceMinutes * MINUTE) {
    throw new Error('dispute window must outlast the grace period');
  }
  return {
    id: requireText(id, 'id'),
    shop: requireText(shop, 'shop'),
    service: requireText(service, 'service'),
    slot: new Date(slotMs).toISOString(),
    depositCkb,
    // Optional in-shop code the customer must enter to prove arrival, so
    // proof cannot be faked from home. Null disables the check (demo).
    shopCode: shopCode === null ? null : requireText(shopCode, 'shopCode'),
    state: STATES.OPEN,
    paymentHash: null,
    arrivalProof: null,
    createdAt: new Date(now).toISOString(),
    graceUntil: new Date(slotMs + graceMinutes * MINUTE).toISOString(),
    disputeUntil: new Date(slotMs + disputeHours * HOUR).toISOString(),
    // Invoice expiry sits 2 hours past the dispute window: long enough to
    // settle a confirmed no-show, short enough that a silent operator can
    // never trap the customer's deposit.
    expiry: new Date(slotMs + (disputeHours + 2) * HOUR).toISOString(),
    events: [{ at: new Date(now).toISOString(), type: 'created', label: 'Slot created' }],
  };
}

export function lockDeposit(booking, paymentHash, now = Date.now()) {
  requireTime(now);
  if (booking.state !== STATES.OPEN) throw new Error('only open booking can lock');
  if (now >= new Date(booking.slot).getTime()) throw new Error('slot already passed');
  if (!/^[0-9a-f]{64}$/i.test(paymentHash ?? '') || /^0+$/.test(paymentHash)) {
    throw new Error('payment hash must be a non-zero sha256 hex');
  }
  booking.paymentHash = paymentHash.toLowerCase();
  return move(booking, STATES.RECEIVED, 'locked', 'Deposit locked in Fiber hold invoice', now);
}

export function checkIn(booking, now = Date.now(), actor = 'shop') {
  requireTime(now);
  if (actor !== 'shop') throw new Error('shop only');
  if (![STATES.RECEIVED, STATES.DISPUTED].includes(booking.state)) {
    throw new Error('only locked booking can check in');
  }
  if (now < new Date(booking.slot).getTime() - ARRIVAL_EARLY_MINUTES * MINUTE) {
    throw new Error('too early to check in');
  }
  if (now >= new Date(booking.expiry).getTime()) throw new Error('expired');
  return move(booking, STATES.RELEASED, 'released', 'Checked in — deposit released to customer', now);
}

export function earlyCancel(booking, now = Date.now(), actor = 'customer') {
  requireTime(now);
  if (actor !== 'customer') throw new Error('customer only');
  if (booking.state !== STATES.RECEIVED) throw new Error('only locked booking can cancel');
  if (now >= new Date(booking.slot).getTime() - FREE_CANCEL_HOURS * HOUR) {
    throw new Error('inside 2h window: shop policy applies');
  }
  return move(booking, STATES.RELEASED, 'released', 'Cancelled early — deposit released', now);
}

export function markArrival(booking, now = Date.now(), actor = 'customer', shopCode = null) {
  requireTime(now);
  if (actor !== 'customer') throw new Error('customer only');
  if (booking.state !== STATES.RECEIVED) throw new Error('arrival proof needs locked deposit');
  if (booking.arrivalProof) throw new Error('arrival already recorded');
  const slotMs = new Date(booking.slot).getTime();
  if (now < slotMs - ARRIVAL_EARLY_MINUTES * MINUTE || now > new Date(booking.graceUntil).getTime()) {
    throw new Error('outside arrival window');
  }
  if (booking.shopCode && shopCode !== booking.shopCode) throw new Error('invalid shop code');
  booking.arrivalProof = new Date(now).toISOString();
  booking.events.push({ at: booking.arrivalProof, type: 'arrival', label: 'Customer arrival proof recorded' });
  return booking;
}

export function dispute(booking, now = Date.now(), actor = 'customer') {
  requireTime(now);
  if (actor !== 'customer') throw new Error('customer only');
  if (booking.state !== STATES.RECEIVED || !booking.arrivalProof) {
    throw new Error('dispute needs arrival proof');
  }
  if (now <= new Date(booking.graceUntil).getTime()) {
    throw new Error('dispute opens after the grace period');
  }
  if (now > new Date(booking.disputeUntil).getTime()) throw new Error('dispute window closed');
  return move(booking, STATES.DISPUTED, 'disputed', 'Dispute window open — settlement paused', now);
}

export function resolveDispute(booking, winner, now = Date.now(), actor = 'operator') {
  requireTime(now);
  if (actor !== 'operator') throw new Error('operator only');
  if (booking.state !== STATES.DISPUTED) throw new Error('not disputed');
  const disputedAt = booking.events.filter((e) => e.type === 'disputed').at(-1)?.at;
  if (disputedAt && now < Date.parse(disputedAt)) throw new Error('resolution cannot predate the dispute');
  if (now >= new Date(booking.expiry).getTime()) throw new Error('expired: auto-release wins');
  if (winner === 'customer') {
    return move(booking, STATES.RELEASED, 'released', 'Dispute resolved for customer — deposit released', now);
  }
  if (winner === 'shop') {
    return move(booking, STATES.SETTLED, 'settled', 'Dispute resolved for shop — deposit settled', now);
  }
  throw new Error('winner must be customer or shop');
}

export function settleNoShow(booking, now = Date.now(), actor = 'shop') {
  requireTime(now);
  if (actor !== 'shop') throw new Error('shop only');
  if (booking.state === STATES.DISPUTED) throw new Error('disputed booking cannot settle');
  if (booking.state !== STATES.RECEIVED) throw new Error('only locked booking can settle');
  if (now <= new Date(booking.graceUntil).getTime()) throw new Error('grace period still running');
  if (now >= new Date(booking.expiry).getTime()) throw new Error('expired: auto-release wins');
  if (booking.arrivalProof) throw new Error('arrival proof exists');
  return move(booking, STATES.SETTLED, 'settled', 'No-show confirmed — deposit settled to shop', now);
}

// Policy: timestamped arrival proof defaults to the customer. If the
// dispute window closes with proof on file and no dispute filed, the
// operator releases rather than leaving the deposit stuck until expiry.
export function releaseArrivalProof(booking, now = Date.now(), actor = 'operator') {
  requireTime(now);
  if (actor !== 'operator') throw new Error('operator only');
  if (booking.state !== STATES.RECEIVED || !booking.arrivalProof) {
    throw new Error('release needs arrival proof on a locked booking');
  }
  if (now <= new Date(booking.disputeUntil).getTime()) {
    throw new Error('dispute window still open');
  }
  if (now >= new Date(booking.expiry).getTime()) throw new Error('expired: auto-release wins');
  return move(booking, STATES.RELEASED, 'released', 'Arrival proof stood — deposit released', now);
}

export function cancelOpen(booking, now = Date.now(), actor = 'shop') {
  requireTime(now);
  if (actor !== 'shop') throw new Error('shop only');
  if (booking.state !== STATES.OPEN) throw new Error('only open booking can be cancelled');
  return move(booking, STATES.EXPIRED, 'expired', 'Unpaid slot released', now);
}

export function expire(booking, now = Date.now()) {
  requireTime(now);
  if (booking.state !== STATES.RECEIVED && booking.state !== STATES.DISPUTED) {
    throw new Error('only locked booking can expire');
  }
  if (now < new Date(booking.expiry).getTime()) throw new Error('not expired yet');
  return move(booking, STATES.EXPIRED, 'expired', 'Invoice expired — deposit auto-released', now);
}

export function monthlyLoss({ bookings, ticketUsd, noShowRate }) {
  const inputs = [bookings, ticketUsd, noShowRate];
  if (!inputs.every(Number.isFinite) || !Number.isInteger(bookings) || bookings < 0 || bookings > 1_000_000 || ticketUsd < 0 || ticketUsd > 1_000_000 || noShowRate < 0 || noShowRate > 1) {
    throw new Error('invalid calculator input');
  }
  return bookings * ticketUsd * noShowRate;
}

export function recovered({ bookings, ticketUsd, before, after }) {
  if (Number.isFinite(before) && Number.isFinite(after) && after > before) {
    throw new Error('after rate cannot exceed before rate');
  }
  return monthlyLoss({ bookings, ticketUsd, noShowRate: before })
    - monthlyLoss({ bookings, ticketUsd, noShowRate: after });
}

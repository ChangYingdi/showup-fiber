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
  const text = value.trim();
  if (text.length > 200) throw new Error(`booking field too long: ${field}`);
  return text;
}

function requireTime(now) {
  if (!Number.isFinite(now)) throw new Error('invalid timestamp');
  return now;
}

// Principals are issued by the authenticated server layer after it verifies
// a role token. A bare role string is never accepted: any caller could type
// 'operator'. The core checks the principal's role; it does not mint trust.
const PRINCIPAL_BRAND = Symbol('showup-principal');
export function principal(role, id) {
  if (!['shop', 'customer', 'operator'].includes(role)) throw new Error('unknown role');
  return Object.freeze({ role, id: requireText(id, 'principal id'), [PRINCIPAL_BRAND]: true });
}
function requireActor(actor, role) {
  if (!actor || typeof actor !== 'object' || actor[PRINCIPAL_BRAND] !== true || actor.role !== role
    || typeof actor.id !== 'string' || actor.id.trim() === '') {
    throw new Error(`${role} only (authenticated principal required)`);
  }
}
function requireMonotonic(booking, now) {
  const last = booking.events.at(-1)?.at;
  if (last && now < Date.parse(last)) throw new Error('event time cannot go backwards');
}
function move(booking, state, type, label, now) {
  requireMonotonic(booking, now);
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
  shopCode,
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
    // In-shop code the customer must enter to prove arrival, so proof
    // cannot be faked from home. Required: a booking without one would let
    // anyone block settlement from anywhere.
    shopCode: (() => {
      const code = requireText(shopCode, 'shopCode');
      if (code.length < 6) throw new Error('shopCode must be at least 6 characters');
      return code;
    })(),
    state: STATES.OPEN,
    paymentHash: null,
    arrivalProof: null,
    noShowConfirmedAt: null,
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

export function lockDeposit(booking, proof, now = Date.now()) {
  requireTime(now);
  requireMonotonic(booking, now);
  if (booking.state !== STATES.OPEN) throw new Error('only open booking can lock');
  // Locking is evidence-driven (invoice Received): confirmation may land
  // after the slot if the payer never called confirm, so the bound is
  // expiry, not the slot. Past expiry auto-release wins.
  if (now >= new Date(booking.expiry).getTime()) throw new Error('expired: auto-release wins');
  // Locking requires evidence from the adapter that this exact invoice, for
  // this exact amount, is Received. A bare hash proves nothing about money.
  const paymentHash = proof?.paymentHash;
  if (!/^[0-9a-f]{64}$/i.test(paymentHash ?? '') || /^0+$/.test(paymentHash)) {
    throw new Error('payment hash must be a non-zero sha256 hex');
  }
  if (proof.status !== 'Received') throw new Error('invoice must be Received to lock');
  if (proof.amountCkb !== booking.depositCkb) throw new Error('invoice amount must equal the deposit');
  booking.paymentHash = paymentHash.toLowerCase();
  return move(booking, STATES.RECEIVED, 'locked', 'Deposit locked in Fiber hold invoice', now);
}

export function checkIn(booking, now = Date.now(), actor) {
  requireTime(now);
  requireActor(actor, 'shop');
  if (![STATES.RECEIVED, STATES.DISPUTED].includes(booking.state)) {
    throw new Error('only locked booking can check in');
  }
  if (now < new Date(booking.slot).getTime() - ARRIVAL_EARLY_MINUTES * MINUTE) {
    throw new Error('too early to check in');
  }
  if (now >= new Date(booking.expiry).getTime()) throw new Error('expired');
  return move(booking, STATES.RELEASED, 'released', 'Checked in — deposit released to customer', now);
}

export function earlyCancel(booking, now = Date.now(), actor) {
  requireTime(now);
  requireActor(actor, 'customer');
  if (booking.state !== STATES.RECEIVED) throw new Error('only locked booking can cancel');
  if (now >= new Date(booking.slot).getTime() - FREE_CANCEL_HOURS * HOUR) {
    throw new Error('inside 2h window: shop policy applies');
  }
  return move(booking, STATES.RELEASED, 'released', 'Cancelled early — deposit released', now);
}

export function markArrival(booking, now = Date.now(), actor, shopCode = null) {
  requireTime(now);
  requireActor(actor, 'customer');
  requireMonotonic(booking, now);
  if (booking.state !== STATES.RECEIVED) throw new Error('arrival proof needs locked deposit');
  if (booking.arrivalProof) throw new Error('arrival already recorded');
  const slotMs = new Date(booking.slot).getTime();
  if (now < slotMs - ARRIVAL_EARLY_MINUTES * MINUTE || now > new Date(booking.graceUntil).getTime()) {
    throw new Error('outside arrival window');
  }
  const given = typeof shopCode === 'string' ? shopCode : '';
  let diff = given.length ^ booking.shopCode.length;
  for (let i = 0; i < Math.max(given.length, booking.shopCode.length); i += 1) {
    diff |= (given.charCodeAt(i) || 0) ^ (booking.shopCode.charCodeAt(i) || 0);
  }
  if (diff !== 0) throw new Error('invalid shop code');
  booking.arrivalProof = new Date(now).toISOString();
  booking.events.push({ at: booking.arrivalProof, type: 'arrival', label: 'Customer arrival proof recorded' });
  return booking;
}

export function dispute(booking, now = Date.now(), actor) {
  requireTime(now);
  requireActor(actor, 'customer');
  if (booking.state !== STATES.RECEIVED || !booking.arrivalProof) {
    throw new Error('dispute needs arrival proof');
  }
  if (now <= new Date(booking.graceUntil).getTime()) {
    throw new Error('dispute opens after the grace period');
  }
  if (now > new Date(booking.disputeUntil).getTime()) throw new Error('dispute window closed');
  return move(booking, STATES.DISPUTED, 'disputed', 'Dispute window open — settlement paused', now);
}

export function resolveDispute(booking, winner, now = Date.now(), actor) {
  requireTime(now);
  requireActor(actor, 'operator');
  if (booking.state !== STATES.DISPUTED) throw new Error('not disputed');
  const disputedAt = booking.events.filter((e) => e.type === 'disputed').at(-1)?.at;
  if (disputedAt && now < Date.parse(disputedAt)) throw new Error('resolution cannot predate the dispute');
  if (now >= new Date(booking.expiry).getTime()) throw new Error('expired: auto-release wins');
  if (winner === 'shop' && now > new Date(booking.disputeUntil).getTime()) {
    throw new Error('dispute window closed: arrival proof defaults to customer');
  }
  if (winner === 'customer') {
    return move(booking, STATES.RELEASED, 'released', 'Dispute resolved for customer — deposit released', now);
  }
  if (winner === 'shop') {
    return move(booking, STATES.SETTLED, 'settled', 'Dispute resolved for shop — deposit settled', now);
  }
  throw new Error('winner must be customer or shop');
}

export function confirmNoShow(booking, now = Date.now(), actor) {
  requireTime(now);
  requireActor(actor, 'shop');
  requireMonotonic(booking, now);
  if (booking.state !== STATES.RECEIVED) throw new Error('only locked booking can confirm no-show');
  if (now <= new Date(booking.graceUntil).getTime()) throw new Error('grace period still running');
  if (booking.arrivalProof) throw new Error('arrival proof exists');
  if (booking.noShowConfirmedAt) throw new Error('no-show already confirmed');
  if (now >= new Date(booking.expiry).getTime()) throw new Error('expired: auto-release wins');
  booking.noShowConfirmedAt = new Date(now).toISOString();
  booking.events.push({ at: booking.noShowConfirmedAt, type: 'no-show-confirmed', label: 'Shop confirmed no-show' });
  return booking;
}

// Only the operator settles: it holds the preimage, the shop never does.
// Settlement additionally requires the shop's no-show confirmation on file.
export function settleNoShow(booking, now = Date.now(), actor) {
  requireTime(now);
  requireActor(actor, 'operator');
  if (booking.state === STATES.DISPUTED) throw new Error('disputed booking cannot settle');
  if (booking.state !== STATES.RECEIVED) throw new Error('only locked booking can settle');
  if (booking.arrivalProof) throw new Error('arrival proof exists');
  if (!booking.noShowConfirmedAt) throw new Error('shop no-show confirmation required');
  if (now <= new Date(booking.graceUntil).getTime()) throw new Error('grace period still running');
  if (now >= new Date(booking.expiry).getTime()) throw new Error('expired: auto-release wins');
  return move(booking, STATES.SETTLED, 'settled', 'No-show confirmed — deposit settled to shop', now);
}

// Policy: timestamped arrival proof defaults to the customer. If the
// dispute window closes with proof on file and no dispute filed, the
// operator releases rather than leaving the deposit stuck until expiry.
export function releaseArrivalProof(booking, now = Date.now(), actor) {
  requireTime(now);
  requireActor(actor, 'operator');
  if (booking.state !== STATES.RECEIVED || !booking.arrivalProof) {
    throw new Error('release needs arrival proof on a locked booking');
  }
  if (now <= new Date(booking.disputeUntil).getTime()) {
    throw new Error('dispute window still open');
  }
  if (now >= new Date(booking.expiry).getTime()) throw new Error('expired: auto-release wins');
  return move(booking, STATES.RELEASED, 'released', 'Arrival proof stood — deposit released', now);
}

export function cancelOpen(booking, now = Date.now(), actor) {
  requireTime(now);
  requireActor(actor, 'shop');
  if (booking.state !== STATES.OPEN) throw new Error('only open booking can be cancelled');
  return move(booking, STATES.EXPIRED, 'expired', 'Unpaid slot released', now);
}

export function expire(booking, now = Date.now(), actor) {
  requireTime(now);
  requireActor(actor, 'operator');
  if (booking.state !== STATES.RECEIVED && booking.state !== STATES.DISPUTED) {
    throw new Error('only locked booking can expire');
  }
  if (now < new Date(booking.expiry).getTime()) throw new Error('not expired yet');
  return move(booking, STATES.EXPIRED, 'expired', 'Invoice expired — deposit auto-released', now);
}

// Terminal reconciliation: if the invoice reached a terminal state outside
// the normal action path (crash between adapter success and persist, node
// expiry, external settle), the operator aligns the booking with the money
// instead of leaving it wedged in Received/Disputed forever.
export function reconcileTerminal(booking, invoiceStatus, now = Date.now(), actor) {
  requireTime(now);
  requireActor(actor, 'operator');
  if (![STATES.OPEN, STATES.RECEIVED, STATES.DISPUTED].includes(booking.state)) {
    throw new Error('booking already terminal');
  }
  const target = {
    Paid: [STATES.SETTLED, 'settled', 'Reconciled: invoice Paid — deposit settled to shop'],
    Cancelled: [STATES.RELEASED, 'released', 'Reconciled: invoice Cancelled — deposit released'],
    Expired: [STATES.EXPIRED, 'expired', 'Reconciled: invoice Expired — deposit auto-released'],
  }[invoiceStatus];
  if (!target) throw new Error(`invoice status ${invoiceStatus} is not terminal`);
  return move(booking, target[0], target[1], target[2], now);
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

// Fiber adapter boundary.
// Demo mode is deterministic and clearly labelled; it never touches a node.
// Live mode talks JSON-RPC to FNN nodes. Per the Fiber docs, RPC numeric
// fields are 0x-prefixed hex, amounts are shannons (1 CKB = 10^8), expiry is
// a validity period in seconds, and Hash256 values carry a 0x prefix.
// The preimage never leaves the server: the shop node only sees the hash.

const SHANNONS_PER_CKB = 100_000_000n;

export function normalizeHash256(value, field = 'payment_hash') {
  const hex = typeof value === 'string' ? value.replace(/^0x/i, '') : '';
  if (!/^[0-9a-f]{64}$/i.test(hex) || /^0+$/.test(hex)) {
    throw new Error(`${field} must be a non-zero 32-byte hex value`);
  }
  return `0x${hex.toLowerCase()}`;
}

// Parse a CKB amount exactly (decimal string or number, max 8 decimals)
// into shannons, avoiding float rounding on money.
export function ckbToShannons(amountCkb) {
  if (typeof amountCkb === 'number' && Number.isFinite(amountCkb)
    && Math.round(amountCkb * 1e8) / 1e8 !== amountCkb) {
    throw new Error('amountCkb must have at most 8 decimals');
  }
  const text = typeof amountCkb === 'number' && Number.isFinite(amountCkb)
    ? amountCkb.toFixed(8).replace(/\.?0+$/, '')
    : String(amountCkb).trim();
  const match = /^(\d+)(?:\.(\d{1,8}))?$/.exec(text);
  if (!match) throw new Error('amountCkb must be a positive amount with at most 8 decimals');
  const shannons = BigInt(match[1]) * SHANNONS_PER_CKB
    + BigInt((match[2] ?? '').padEnd(8, '0') || '0');
  if (shannons <= 0n) throw new Error('amountCkb must be positive');
  return shannons;
}

function toHex(value) {
  return `0x${value.toString(16)}`;
}

function requireExpirySeconds(expirySeconds) {
  if (!Number.isSafeInteger(expirySeconds) || expirySeconds <= 0) {
    throw new Error('expirySeconds must be a positive integer (seconds, not a timestamp)');
  }
  return expirySeconds;
}

export class DemoFiberAdapter {
  async createHoldInvoice({ amountCkb, paymentHash, expirySeconds }) {
    ckbToShannons(amountCkb);
    requireExpirySeconds(expirySeconds);
    const hash = normalizeHash256(paymentHash);
    return {
      mode: 'demo',
      invoice: `fibt-demo-${hash.slice(2, 18)}`,
      amountCkb,
      paymentHash: hash,
      expirySeconds,
      status: 'Open',
    };
  }

  async payHoldInvoice(invoice) {
    if (invoice?.status !== 'Open') throw new Error('only an Open invoice can be paid');
    return { ...invoice, status: 'Received' };
  }

  async cancelInvoice(invoice) {
    if (!['Open', 'Received', 'Expired'].includes(invoice?.status)) {
      throw new Error('only an Open, Received or Expired invoice can be cancelled');
    }
    return { ...invoice, status: 'Cancelled' };
  }

  async settleInvoice(invoice) {
    if (invoice?.status !== 'Received') throw new Error('only a Received invoice can settle');
    return { ...invoice, status: 'Paid' };
  }

  async expireInvoice(invoice) {
    if (!['Open', 'Received'].includes(invoice?.status)) {
      throw new Error('only an Open or Received invoice can expire');
    }
    return { ...invoice, status: 'Expired' };
  }
}

export class LiveFiberAdapter {
  constructor({ shopRpc, customerRpc, timeoutMs = 10_000, authToken = null, currency = 'Fibt' }) {
    for (const [name, url] of [['shopRpc', shopRpc], ['customerRpc', customerRpc]]) {
      let parsed;
      try { parsed = new URL(url); } catch { throw new Error(`${name} must be a valid URL`); }
      if (!['http:', 'https:'].includes(parsed.protocol)) {
        throw new Error(`${name} must be http(s)`);
      }
    }
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 120_000) {
      throw new Error('timeoutMs must be an integer between 100 and 120000');
    }
    this.shopRpc = shopRpc;
    this.customerRpc = customerRpc;
    this.timeoutMs = timeoutMs;
    this.authToken = authToken;
    if (!['Fibt', 'Fibb', 'Fibd'].includes(currency)) throw new Error('currency must be Fibt, Fibb or Fibd');
    this.currency = currency;
    if (authToken && [shopRpc, customerRpc].some((u) => {
      const parsed = new URL(u);
      return parsed.protocol === 'http:'
        && !['localhost', '127.0.0.1', '::1'].includes(parsed.hostname);
    })) throw new Error('authToken requires https for non-local RPC endpoints');
    this.nextId = 1;
  }

  async rpc(url, method, params) {
    let response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(this.authToken ? { authorization: `Bearer ${this.authToken}` } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: this.nextId++, method, params: [params] }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw new Error(`FNN RPC ${method} unreachable: ${error.message}`);
    }
    if (!response.ok) throw new Error(`FNN RPC ${method} failed: HTTP ${response.status}`);
    const body = await response.json().catch(() => null);
    if (!body || typeof body !== 'object') throw new Error(`FNN RPC ${method} returned invalid JSON`);
    if (body.error) throw new Error(body.error.message || `FNN RPC ${method} error`);
    if (!('result' in body)) throw new Error(`FNN RPC ${method} returned no result`);
    return body.result;
  }

  // Hold invoice: payment_hash only, no preimage. hash_algorithm must be
  // pinned to sha256 because the node default is ckb_hash.
  async createHoldInvoice({ amountCkb, paymentHash, expirySeconds, description }) {
    const params = {
      amount: toHex(ckbToShannons(amountCkb)),
      currency: this.currency,
      payment_hash: normalizeHash256(paymentHash),
      hash_algorithm: 'sha256',
      expiry: toHex(BigInt(requireExpirySeconds(expirySeconds))),
    };
    if (description) {
      const text = String(description);
      if (new TextEncoder().encode(text).length > 639) {
        throw new Error('description must be at most 639 bytes');
      }
      params.description = text;
    }
    return this.rpc(this.shopRpc, 'new_invoice', params);
  }

  async payHoldInvoice(invoiceAddress) {
    if (typeof invoiceAddress !== 'string' || !/^fib[btd]1/.test(invoiceAddress)) {
      throw new Error('invoice address must be a Fiber invoice (fibb/fibt/fibd)');
    }
    return this.rpc(this.customerRpc, 'send_payment', { invoice: invoiceAddress });
  }

  async getInvoice(paymentHash) {
    return this.rpc(this.shopRpc, 'get_invoice', {
      payment_hash: normalizeHash256(paymentHash),
    });
  }

  async cancelInvoice(paymentHash) {
    return this.rpc(this.shopRpc, 'cancel_invoice', {
      payment_hash: normalizeHash256(paymentHash),
    });
  }

  async settleInvoice(paymentHash, preimage) {
    return this.rpc(this.shopRpc, 'settle_invoice', {
      payment_hash: normalizeHash256(paymentHash),
      payment_preimage: normalizeHash256(preimage, 'payment_preimage'),
    });
  }
}

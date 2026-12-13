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

export async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
export function preimageBytes(preimage) {
  const hex = typeof preimage === 'string' ? preimage.replace(/^0x/i, '') : '';
  if (!/^[0-9a-f]{64}$/i.test(hex) || /^0+$/.test(hex)) {
    throw new Error('payment_preimage must be a non-zero 32-byte hex value');
  }
  return Uint8Array.from(hex.match(/../g), (pair) => parseInt(pair, 16));
}
// Settlement reveals the preimage, so verify locally that it hashes to the
// invoice payment_hash before anything is sent to a node.
export async function assertPreimageMatches(preimage, paymentHash) {
  const expected = normalizeHash256(paymentHash).slice(2);
  if (await sha256Hex(preimageBytes(preimage)) !== expected) {
    throw new Error('payment_preimage does not hash to payment_hash');
  }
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
      expiresAtMs: Date.now() + expirySeconds * 1000,
      status: 'Open',
    };
  }

  async payHoldInvoice(invoice, now = Date.now()) {
    // Idempotent on retry: a crash after payment must not wedge the flow.
    if (invoice?.status === 'Received') return invoice;
    if (invoice?.status !== 'Open') throw new Error('only an Open invoice can be paid');
    if (invoice.expiresAtMs && now >= invoice.expiresAtMs) throw new Error('invoice expired');
    return { ...invoice, status: 'Received' };
  }

  async cancelInvoice(invoice) {
    if (invoice?.status === 'Cancelled') return invoice;
    if (!['Open', 'Received', 'Expired'].includes(invoice?.status)) {
      throw new Error('only an Open, Received or Expired invoice can be cancelled');
    }
    return { ...invoice, status: 'Cancelled' };
  }

  async settleInvoice(invoice, preimage) {
    if (invoice?.status === 'Paid') {
      await assertPreimageMatches(preimage, invoice.paymentHash);
      return invoice;
    }
    if (invoice?.status !== 'Received') throw new Error('only a Received invoice can settle');
    await assertPreimageMatches(preimage, invoice.paymentHash);
    return { ...invoice, status: 'Paid' };
  }

  async expireInvoice(invoice) {
    if (invoice?.status === 'Expired') return invoice;
    if (!['Open', 'Received'].includes(invoice?.status)) {
      throw new Error('only an Open or Received invoice can expire');
    }
    return { ...invoice, status: 'Expired' };
  }
}

export class LiveFiberAdapter {
  constructor({
    shopRpc, timeoutMs = 10_000, shopAuthToken = null, currency = 'Fibt',
  }) {
    const endpoints = [['shopRpc', shopRpc, shopAuthToken]];
    for (const [name, url, token] of endpoints) {
      let parsed;
      try { parsed = new URL(url); } catch { throw new Error(`${name} must be a valid URL`); }
      if (!['http:', 'https:'].includes(parsed.protocol)) {
        throw new Error(`${name} must be http(s)`);
      }
      if (parsed.username || parsed.password) {
        throw new Error(`${name} must not embed credentials in the URL`);
      }
      const loopback = ['localhost', '127.0.0.1', '::1'].includes(parsed.hostname);
      // An unauthenticated remote RPC endpoint can move money. Remote nodes
      // require TLS plus an auth token.
      if (!loopback && (parsed.protocol !== 'https:' || !token)) {
        throw new Error(`${name} requires https and an auth token for non-local endpoints`);
      }
    }
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 120_000) {
      throw new Error('timeoutMs must be an integer between 100 and 120000');
    }
    this.shopRpc = shopRpc;
    this.timeoutMs = timeoutMs;
    this.shopAuthToken = shopAuthToken;
    if (!['Fibt', 'Fibb', 'Fibd'].includes(currency)) throw new Error('currency must be Fibt, Fibb or Fibd');
    this.currency = currency;
    this.nextId = 1;
  }

  async rpc(url, method, params, token = null) {
    const id = this.nextId++;
    let response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params: [params] }),
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: 'error',
      });
    } catch (error) {
      throw new Error(`FNN RPC ${method} unreachable: ${error.message}`);
    }
    if (!response.ok) throw new Error(`FNN RPC ${method} failed: HTTP ${response.status}`);
    let text = '';
    if (response.body?.getReader) {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
        if (text.length > 1_000_000) {
          await reader.cancel().catch(() => {});
          throw new Error(`FNN RPC ${method} response too large`);
        }
      }
      text += decoder.decode();
    } else {
      text = await response.text();
      if (text.length > 1_000_000) throw new Error(`FNN RPC ${method} response too large`);
    }
    let body = null;
    try { body = JSON.parse(text); } catch { /* handled below */ }
    if (body && body.id !== undefined && body.id !== id) {
      throw new Error(`FNN RPC ${method} response id mismatch`);
    }
    if (!body || typeof body !== 'object') throw new Error(`FNN RPC ${method} returned invalid JSON`);
    if (body.error) throw new Error(`FNN RPC ${method} error (code ${body.error.code ?? 'unknown'})`);
    if (!('result' in body)) throw new Error(`FNN RPC ${method} returned no result`);
    return body.result;
  }

  // A node reply is not proof of money. Every transition verifies the
  // invoice the node reports: same hash, same amount, expected status.
  // Missing fields fail closed instead of being read as success.
  assertInvoice(result, { paymentHash, amountCkb, statuses, minExpirySeconds }) {
    if (!result || typeof result !== 'object') throw new Error('FNN invoice reply missing');
    const hash = result.payment_hash ?? result.paymentHash;
    if (normalizeHash256(hash) !== normalizeHash256(paymentHash)) {
      throw new Error('FNN invoice payment_hash mismatch');
    }
    if (result.amount === undefined) throw new Error('FNN invoice amount missing');
    let amount;
    try { amount = BigInt(result.amount); } catch { throw new Error('FNN invoice amount invalid'); }
    if (amount !== ckbToShannons(amountCkb)) throw new Error('FNN invoice amount mismatch');
    if (!statuses.includes(result.status)) {
      throw new Error(`FNN invoice status ${result.status} not in ${statuses.join('/')}`);
    }
    // If the node reports these, they must match what we asked for: a
    // mainnet invoice or a ckb_hash invoice would trap or endanger funds.
    if (result.currency !== undefined && result.currency !== this.currency) {
      throw new Error(`FNN invoice currency ${result.currency} != ${this.currency}`);
    }
    const algo = result.hash_algorithm ?? result.hashAlgorithm;
    if (algo !== undefined && algo !== 'sha256') {
      throw new Error(`FNN invoice hash_algorithm ${algo} != sha256`);
    }
    if (minExpirySeconds !== undefined && result.expiry !== undefined) {
      let expiry;
      try { expiry = BigInt(result.expiry); } catch { throw new Error('FNN invoice expiry invalid'); }
      if (expiry < BigInt(minExpirySeconds)) {
        throw new Error('FNN invoice expiry shorter than requested hold');
      }
    }
    return result;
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
    const result = await this.rpc(this.shopRpc, 'new_invoice', params, this.shopAuthToken);
    this.assertInvoice(result, { paymentHash, amountCkb, statuses: ['Open'], minExpirySeconds: expirySeconds });
    const invoiceAddress = result.invoice_address ?? result.invoice;
    const prefix = { Fibt: 'fibt1', Fibb: 'fibb1', Fibd: 'fibd1' }[this.currency];
    if (typeof invoiceAddress !== 'string' || !invoiceAddress.startsWith(prefix)) {
      throw new Error(`FNN new_invoice reply has no ${prefix} invoice address for ${this.currency}`);
    }
    return { ...result, invoiceAddress, paymentHash: normalizeHash256(paymentHash), amountCkb, status: 'Open' };
  }

  // The server never pays on the customer's behalf: the customer pays the
  // invoice address from their own wallet, and lock only proceeds after
  // get_invoice proves Received for the exact hash and amount (see server).
  async getInvoice(paymentHash) {
    return this.rpc(this.shopRpc, 'get_invoice', {
      payment_hash: normalizeHash256(paymentHash),
    }, this.shopAuthToken);
  }

  async cancelInvoice(paymentHash, { amountCkb } = {}) {
    const before = await this.getInvoice(paymentHash);
    this.assertInvoice(before, { paymentHash, amountCkb, statuses: ['Open', 'Received', 'Expired', 'Cancelled'] });
    if (before.status === 'Cancelled') return { ...before, paymentHash: normalizeHash256(paymentHash), amountCkb, status: 'Cancelled' };
    await this.rpc(this.shopRpc, 'cancel_invoice', {
      payment_hash: normalizeHash256(paymentHash),
    }, this.shopAuthToken);
    const after = await this.getInvoice(paymentHash);
    this.assertInvoice(after, { paymentHash, amountCkb, statuses: ['Cancelled'] });
    return { ...after, paymentHash: normalizeHash256(paymentHash), amountCkb, status: 'Cancelled' };
  }

  async settleInvoice(paymentHash, preimage, { amountCkb } = {}) {
    await assertPreimageMatches(preimage, paymentHash);
    const before = await this.getInvoice(paymentHash);
    this.assertInvoice(before, { paymentHash, amountCkb, statuses: ['Received', 'Paid'] });
    if (before.status === 'Paid') return { ...before, paymentHash: normalizeHash256(paymentHash), amountCkb, status: 'Paid' };
    await this.rpc(this.shopRpc, 'settle_invoice', {
      payment_hash: normalizeHash256(paymentHash),
      payment_preimage: normalizeHash256(preimage, 'payment_preimage'),
    }, this.shopAuthToken);
    const after = await this.getInvoice(paymentHash);
    this.assertInvoice(after, { paymentHash, amountCkb, statuses: ['Paid'] });
    return { ...after, paymentHash: normalizeHash256(paymentHash), amountCkb, status: 'Paid' };
  }
}

/**
 * Pre-launch payment + socket hardening (audit 2026-12):
 *   1. A booking is confirmed only from a captured payment (see also
 *      paymentVerify.test.js for the verify route).
 *   2. A verified webhook event is stored before it is acknowledged, and a
 *      failed apply is retried from the stored copy — never lost.
 *   3. The webhook and the verify route make ONE slot-deadline decision: a
 *      capture after the reservation lapsed (or was released) is refunded,
 *      never confirmed.
 *   4. Retried checkouts: an open order is reused, every order maps back to its
 *      booking, a duplicate capture is refunded, and a later write can't reset
 *      a paid record.
 *   5. An open partner/customer socket can't outlive its authorization.
 *
 * Real finalize / slot-lock / capture services on an in-memory MongoDB;
 * Razorpay, the assignment engine and coupons are mocked.
 */
const crypto = require("crypto");
const mongoose = require("mongoose");

jest.mock("../services/assignmentEngine", () => ({
  assignBooking: jest.fn().mockResolvedValue(null),
  reassignBooking: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../services/coupon.service", () => ({
  recordCouponRedemption: jest.fn().mockResolvedValue(undefined),
}));

const mockOrdersCreate = jest.fn();
const mockOrdersFetch = jest.fn();
const mockOrdersFetchPayments = jest.fn();
const mockPaymentsFetch = jest.fn();
const mockRefund = jest.fn();
const mockFetchRefunds = jest.fn();
jest.mock("razorpay", () =>
  jest.fn().mockImplementation(() => ({
    orders: {
      create: (...a) => mockOrdersCreate(...a),
      fetch: (...a) => mockOrdersFetch(...a),
      fetchPayments: (...a) => mockOrdersFetchPayments(...a),
    },
    payments: {
      fetch: (...a) => mockPaymentsFetch(...a),
      refund: (...a) => mockRefund(...a),
      fetchMultipleRefund: (...a) => mockFetchRefunds(...a),
    },
  }))
);

process.env.RAZORPAY_KEY_ID = "rzp_test_key";
process.env.RAZORPAY_KEY_SECRET = "test_secret_key";
process.env.RAZORPAY_WEBHOOK_SECRET = "whsec_test";
process.env.PAYMENT_CAPTURE_POLL_MS = "0";

const Booking = require("../models/Booking");
const SlotLock = require("../models/SlotLock");
const PaymentOrder = require("../models/PaymentOrder");
const WebhookEvent = require("../models/WebhookEvent");
const Partner = require("../models/Partner");
const User = require("../models/User");
const RevokedToken = require("../models/RevokedToken");
const { assignBooking } = require("../services/assignmentEngine");
const { applyCapturedPayment, sweepUnmatchedPaymentRefunds } = require("../services/paymentCapture.service");
const { retryWebhookEvents } = require("../services/webhookEvent.service");
const { handleRazorpayWebhook } = require("../controllers/razorpayWebhook.controller");
const { createOrder } = require("../controllers/payment.controller");
const { verifyEstimatePayment } = require("../controllers/booking.controller");
const { recheckPartnerSocket, revalidateConnectedSockets } = require("../socket/handshakeAuth");
const { disconnectPartnerSockets, hashToken } = require("../utils/tokenRevocation");

const MIN = 60 * 1000;

function mockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

async function makeBooking(overrides = {}) {
  return Booking.create({
    user: new mongoose.Types.ObjectId(),
    baseAmount: 500,
    totalAmount: 500,
    scheduledDate: new Date(Date.now() + 5 * 60 * MIN),
    scheduledStartAt: new Date(Date.now() + 5 * 60 * MIN),
    scheduledTime: "10:00 AM",
    location: { type: "Point", coordinates: [77.59, 12.97] },
    pincode: "560001",
    status: "PENDING_PAYMENT",
    lockedUntil: new Date(Date.now() + 10 * MIN),
    payment: { razorpay_order_id: "order_1", status: "PENDING" },
    ...overrides,
  });
}

async function makeLock(booking, overrides = {}) {
  return SlotLock.create({
    bookingId: booking._id,
    pincode: "560001",
    dateKey: "2026-12-05",
    units: 1,
    status: "PENDING_PAYMENT",
    expiresAt: new Date(Date.now() + 10 * MIN),
    ...overrides,
  });
}

function capture(overrides = {}) {
  return { id: "pay_1", order_id: "order_1", status: "captured", amount: 50000, currency: "INR", ...overrides };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockFetchRefunds.mockResolvedValue({ items: [] });
  mockRefund.mockResolvedValue({ id: "rfnd_1" });
  mockPaymentsFetch.mockResolvedValue(capture());
  global.io = undefined;
});

/* =====================================================
   3. One slot-deadline decision for every route
===================================================== */
describe("captured payment vs the slot reservation (webhook and verify share it)", () => {
  test("live reservation → booking confirmed, lock converted to a paid hold", async () => {
    const booking = await makeBooking();
    await makeLock(booking);

    const out = await applyCapturedPayment(capture());

    expect(out.outcome).toBe("searching");
    expect(assignBooking).toHaveBeenCalledTimes(1);
    const fresh = await Booking.findById(booking._id).lean();
    expect(fresh.payment.status).toBe("PAID");
    expect(fresh.payment.razorpay_payment_id).toBe("pay_1");
    expect((await SlotLock.findOne({ bookingId: booking._id }).lean()).status).toBe("PAID");
  });

  test("webhook capture AFTER the lock deadline (cron not run yet) is refunded, not confirmed", async () => {
    const booking = await makeBooking({ lockedUntil: new Date(Date.now() - MIN) });
    await makeLock(booking, { expiresAt: new Date(Date.now() - MIN) });

    const out = await applyCapturedPayment(capture());

    expect(out).toEqual(expect.objectContaining({ outcome: "refund", reason: "slot_expired" }));
    expect(assignBooking).not.toHaveBeenCalled();
    const fresh = await Booking.findById(booking._id).lean();
    expect(fresh.status).toBe("CANCELLED");
    expect(fresh.payment.status).not.toBe("PAID");
    expect(fresh.refundStatus).toBe("PENDING");
    expect(fresh.refundAmount).toBe(500);
    expect(fresh.payment.razorpay_payment_id).toBe("pay_1");
    expect((await SlotLock.findOne({ bookingId: booking._id }).lean()).status).toBe("RELEASED");
  });

  test("capture on a booking whose reservation was already RELEASED is refunded (no confirm without capacity)", async () => {
    // e.g. a garbled verify call released the slot but left the booking PENDING_PAYMENT
    const booking = await makeBooking({ payment: { razorpay_order_id: "order_1", status: "FAILED" } });
    await makeLock(booking, { status: "RELEASED", expiresAt: null });

    const out = await applyCapturedPayment(capture());

    expect(out.outcome).toBe("refund");
    const fresh = await Booking.findById(booking._id).lean();
    expect(fresh.status).toBe("CANCELLED");
    expect(fresh.refundStatus).toBe("PENDING");
    expect(assignBooking).not.toHaveBeenCalled();
  });

  test("a lock already PAID by an interrupted earlier run of this payment still confirms", async () => {
    const booking = await makeBooking();
    await makeLock(booking, { status: "PAID", expiresAt: null });

    const out = await applyCapturedPayment(capture());

    expect(out.outcome).toBe("searching");
    expect((await Booking.findById(booking._id).lean()).payment.status).toBe("PAID");
  });

  test("the same capture applied twice (verify + webhook) confirms once", async () => {
    const booking = await makeBooking();
    await makeLock(booking);

    await applyCapturedPayment(capture());
    const again = await applyCapturedPayment(capture());

    expect(again.outcome).toBe("already_paid");
    expect(assignBooking).toHaveBeenCalledTimes(1);
  });
});

/* =====================================================
   4. Retried checkouts and duplicate payments
===================================================== */
describe("payment attempts", () => {
  test("a capture on an EARLIER order of the booking is no longer an 'unknown order'", async () => {
    const booking = await makeBooking({ payment: { razorpay_order_id: "order_2", status: "PENDING" } });
    await makeLock(booking);
    await PaymentOrder.create({ orderId: "order_1", bookingId: booking._id, purpose: "booking", amountPaise: 50000 });
    await PaymentOrder.create({ orderId: "order_2", bookingId: booking._id, purpose: "booking", amountPaise: 50000 });

    const out = await applyCapturedPayment(capture({ order_id: "order_1" }));

    expect(out.outcome).toBe("searching");
    const fresh = await Booking.findById(booking._id).lean();
    expect(fresh.payment.status).toBe("PAID");
    expect(fresh.payment.razorpay_order_id).toBe("order_1");
  });

  test("a second payment for an already-paid booking is recorded and refunded in full", async () => {
    const booking = await makeBooking({
      status: "SEARCHING",
      payment: { razorpay_order_id: "order_2", razorpay_payment_id: "pay_A", status: "PAID" },
    });
    await PaymentOrder.create({ orderId: "order_1", bookingId: booking._id, purpose: "booking", amountPaise: 50000 });

    const out = await applyCapturedPayment(capture({ id: "pay_B", order_id: "order_1" }));

    expect(out).toEqual(expect.objectContaining({ outcome: "unmatched", reason: "duplicate_payment" }));
    const fresh = await Booking.findById(booking._id).lean();
    expect(fresh.payment.razorpay_payment_id).toBe("pay_A"); // untouched
    const po = await PaymentOrder.findOne({ orderId: "order_1" }).lean();
    expect(po).toEqual(expect.objectContaining({ status: "UNMATCHED", refundStatus: "PENDING", paymentId: "pay_B" }));

    mockPaymentsFetch.mockResolvedValue(capture({ id: "pay_B", order_id: "order_1" }));
    await sweepUnmatchedPaymentRefunds();
    await sweepUnmatchedPaymentRefunds(); // a second sweep must not pay again

    expect(mockRefund).toHaveBeenCalledTimes(1);
    expect(mockRefund).toHaveBeenCalledWith("pay_B", expect.objectContaining({ amount: 50000 }));
    expect((await PaymentOrder.findOne({ orderId: "order_1" }).lean()).refundStatus).toBe("PROCESSED");
  });

  test("createOrder reuses the booking's open order instead of creating a second one", async () => {
    const booking = await makeBooking({ payment: { status: "PENDING" } });
    mockOrdersCreate.mockResolvedValue({ id: "order_A", amount: 50000, currency: "INR", status: "created" });
    mockOrdersFetch.mockResolvedValue({ id: "order_A", amount: 50000, currency: "INR", status: "attempted" });
    const req = { user: { _id: booking.user }, body: { bookingId: String(booking._id) } };

    const first = mockRes();
    await createOrder(req, first);
    const second = mockRes();
    await createOrder(req, second);

    expect(first.body.success).toBe(true);
    expect(second.body.success).toBe(true);
    expect(mockOrdersCreate).toHaveBeenCalledTimes(1);
    expect(second.body.order.id).toBe("order_A");
    expect(await PaymentOrder.countDocuments({ bookingId: booking._id })).toBe(1);
  });

  test("createOrder on an order that was already PAID settles that payment instead of charging again", async () => {
    const booking = await makeBooking();
    await makeLock(booking);
    mockOrdersFetch.mockResolvedValue({ id: "order_1", amount: 50000, currency: "INR", status: "paid" });
    mockOrdersFetchPayments.mockResolvedValue({ items: [capture()] });
    const res = mockRes();

    await createOrder({ user: { _id: booking.user }, body: { bookingId: String(booking._id) } }, res);

    expect(res.statusCode).toBe(409);
    expect(res.body.alreadyPaid).toBe(true);
    expect(mockOrdersCreate).not.toHaveBeenCalled();
    expect((await Booking.findById(booking._id).lean()).payment.status).toBe("PAID");
  });

  test("createOrder can't reset a payment the webhook finalized meanwhile", async () => {
    const booking = await makeBooking({ payment: { status: "PENDING" } });
    // The webhook marks the booking PAID while the order is being created.
    mockOrdersCreate.mockImplementation(async () => {
      await Booking.updateOne(
        { _id: booking._id },
        { $set: { status: "SEARCHING", "payment.status": "PAID", "payment.razorpay_payment_id": "pay_W" } }
      );
      return { id: "order_late", amount: 50000, currency: "INR", status: "created" };
    });
    const res = mockRes();

    await createOrder({ user: { _id: booking.user }, body: { bookingId: String(booking._id) } }, res);

    expect(res.statusCode).toBe(409);
    const fresh = await Booking.findById(booking._id).lean();
    expect(fresh.payment.status).toBe("PAID");
    expect(fresh.status).toBe("SEARCHING");
  });

  test("a late capture after extras were withdrawn is queued for refund", async () => {
    const booking = await makeBooking({
      status: "IN_PROGRESS", estimateStatus: "withdrawn",
      estimatePayment: { razorpay_order_id: "order_late", status: "PENDING", totalAmount: 1050 },
    });
    const out = await applyCapturedPayment(capture({ id: "pay_late", order_id: "order_late", amount: 105000 }));
    expect(out).toMatchObject({ outcome: "unmatched", reason: "stale_order" });
    expect((await PaymentOrder.findOne({ orderId: "order_late" })).refundStatus).toBe("PENDING");
    expect((await Booking.findById(booking._id)).estimatePayment.status).not.toBe("PAID");
  });

  test("estimate: only a CAPTURED payment marks it paid and tells the partner", async () => {
    const partner = new mongoose.Types.ObjectId();
    const booking = await makeBooking({
      status: "IN_PROGRESS",
      partner,
      payment: { status: "PAID", razorpay_payment_id: "pay_main", razorpay_order_id: "order_main" },
      estimateStatus: "approved",
      estimatePayment: { razorpay_order_id: "order_est", status: "PENDING", totalAmount: 1050 },
    });
    const emitted = [];
    global.io = { to: (room) => ({ emit: (ev, data) => emitted.push({ room, ev, data }) }) };
    const sig = crypto.createHmac("sha256", "test_secret_key").update("order_est|pay_est").digest("hex");
    const req = {
      user: { _id: booking.user },
      params: { bookingId: String(booking._id) },
      body: { razorpay_order_id: "order_est", razorpay_payment_id: "pay_est", razorpay_signature: sig },
    };

    mockPaymentsFetch.mockResolvedValue(capture({ id: "pay_est", order_id: "order_est", amount: 105000, status: "authorized" }));
    process.env.PAYMENT_CAPTURE_POLLS = "1";
    const pending = mockRes();
    await verifyEstimatePayment(req, pending);
    expect(pending.statusCode).toBe(202);
    expect((await Booking.findById(booking._id).lean()).estimatePayment.status).toBe("PENDING");
    expect(emitted).toHaveLength(0);

    mockPaymentsFetch.mockResolvedValue(capture({ id: "pay_est", order_id: "order_est", amount: 105000 }));
    const done = mockRes();
    await verifyEstimatePayment(req, done);
    delete process.env.PAYMENT_CAPTURE_POLLS;

    expect(done.statusCode).toBe(200);
    expect((await Booking.findById(booking._id).lean()).estimatePayment.status).toBe("PAID");
    expect(emitted).toEqual([expect.objectContaining({ room: `partner_${partner}`, ev: "estimate_paid" })]);
  });
});

/* =====================================================
   2. Webhook: stored before acknowledged, retried until applied
===================================================== */
function webhookReq(event, { eventId = "evt_1" } = {}) {
  const raw = Buffer.from(JSON.stringify(event));
  return {
    headers: {
      "x-razorpay-signature": crypto.createHmac("sha256", "whsec_test").update(raw).digest("hex"),
      "x-razorpay-event-id": eventId,
    },
    body: raw,
  };
}
const capturedEvent = (p = capture()) => ({ event: "payment.captured", payload: { payment: { entity: p } } });

describe("Razorpay webhook durability", () => {
  test("the event is stored before Razorpay gets its 200, then applied", async () => {
    const booking = await makeBooking();
    await makeLock(booking);
    const order = [];
    const realCreate = WebhookEvent.create.bind(WebhookEvent);
    const spy = jest.spyOn(WebhookEvent, "create").mockImplementation(async (...a) => {
      const doc = await realCreate(...a);
      order.push("stored");
      return doc;
    });
    const res = mockRes();
    const origJson = res.json.bind(res);
    res.json = (payload) => {
      order.push("acked");
      return origJson(payload);
    };

    await handleRazorpayWebhook(webhookReq(capturedEvent()), res);
    spy.mockRestore();

    expect(res.statusCode).toBe(200);
    expect(order).toEqual(["stored", "acked"]);
    expect((await WebhookEvent.findOne({ eventId: "evt_1" }).lean()).status).toBe("PROCESSED");
    expect((await Booking.findById(booking._id).lean()).payment.status).toBe("PAID");
  });

  test("if the event can't be stored, Razorpay gets a 500 (so it redelivers) — never a 200", async () => {
    const spy = jest.spyOn(WebhookEvent, "create").mockRejectedValueOnce(new Error("db down"));
    const res = mockRes();

    await handleRazorpayWebhook(webhookReq(capturedEvent()), res);

    expect(res.statusCode).toBe(500);
    expect(res.body.success).toBe(false);
    spy.mockRestore();
  });

  test("a failed apply is retried from the stored copy until it succeeds", async () => {
    const booking = await makeBooking();
    await makeLock(booking);
    const spy = jest.spyOn(Booking, "findById").mockRejectedValueOnce(new Error("mongo blip"));

    await handleRazorpayWebhook(webhookReq(capturedEvent()), mockRes());
    spy.mockRestore();

    let ev = await WebhookEvent.findOne({ eventId: "evt_1" }).lean();
    expect(ev.status).toBe("FAILED");
    expect((await Booking.findById(booking._id).lean()).payment.status).not.toBe("PAID");

    // Backoff passes → the cron applies it.
    await WebhookEvent.updateOne({ eventId: "evt_1" }, { $set: { nextAttemptAt: new Date(Date.now() - 1000) } });
    await retryWebhookEvents();

    ev = await WebhookEvent.findOne({ eventId: "evt_1" }).lean();
    expect(ev.status).toBe("PROCESSED");
    expect(ev.attempts).toBe(2);
    expect((await Booking.findById(booking._id).lean()).payment.status).toBe("PAID");
  });

  test("an event stored but never applied (process died after the 200) is picked up by the cron", async () => {
    const booking = await makeBooking();
    await makeLock(booking);
    await WebhookEvent.create({
      eventId: "evt_orphan",
      eventType: "payment.captured",
      body: JSON.stringify(capturedEvent()),
    });
    // createdAt is immutable through mongoose — age it on the raw collection.
    await WebhookEvent.collection.updateOne(
      { eventId: "evt_orphan" },
      { $set: { createdAt: new Date(Date.now() - 2 * MIN) } }
    );

    await retryWebhookEvents();

    expect((await WebhookEvent.findOne({ eventId: "evt_orphan" }).lean()).status).toBe("PROCESSED");
    expect((await Booking.findById(booking._id).lean()).payment.status).toBe("PAID");
  });

  test("a redelivery of the same event is acknowledged and not applied twice", async () => {
    const booking = await makeBooking();
    await makeLock(booking);

    await handleRazorpayWebhook(webhookReq(capturedEvent()), mockRes());
    const res = mockRes();
    await handleRazorpayWebhook(webhookReq(capturedEvent()), res);

    expect(res.statusCode).toBe(200);
    expect(await WebhookEvent.countDocuments({})).toBe(1);
    expect(assignBooking).toHaveBeenCalledTimes(1);
  });

  test("a bad signature is rejected and nothing is stored", async () => {
    const req = webhookReq(capturedEvent());
    req.headers["x-razorpay-signature"] = "0".repeat(64);
    const res = mockRes();

    await handleRazorpayWebhook(req, res);

    expect(res.statusCode).toBe(400);
    expect(await WebhookEvent.countDocuments({})).toBe(0);
  });
});

/* =====================================================
   5. Sockets can't outlive their authorization
===================================================== */
function fakeSocket(fields) {
  return { id: Math.random().toString(36).slice(2), emit: jest.fn(), disconnect: jest.fn(), ...fields };
}
function fakeIo(sockets) {
  const map = new Map(sockets.map((s) => [s.id, s]));
  return { of: () => ({ sockets: map }) };
}
const nowSec = () => Math.floor(Date.now() / 1000);

describe("partner / customer socket authorization", () => {
  test("a job action from a partner blocked after joining is refused and the socket closed", async () => {
    const partner = await Partner.create({ name: "P", phone: "9000000001", password: "secret123" });
    const socket = fakeSocket({
      verifiedPartnerId: String(partner._id),
      partnerId: String(partner._id),
      partnerTokenIssuedAt: nowSec() - 60,
      authTokenExp: nowSec() + 3600,
      authToken: "tok-p",
    });

    expect(await recheckPartnerSocket(socket)).toBe(true);
    expect(socket.disconnect).not.toHaveBeenCalled();

    await Partner.updateOne({ _id: partner._id }, { $set: { isBlocked: true } });
    expect(await recheckPartnerSocket(socket)).toBe(false);
    expect(socket.disconnect).toHaveBeenCalledWith(true);
    expect(socket.emit).toHaveBeenCalledWith("session_ended", expect.anything());
  });

  test("a job action on an expired token is refused even though the account is fine", async () => {
    const partner = await Partner.create({ name: "P", phone: "9000000002", password: "secret123" });
    const socket = fakeSocket({
      verifiedPartnerId: String(partner._id),
      partnerId: String(partner._id),
      partnerTokenIssuedAt: nowSec() - 7200,
      authTokenExp: nowSec() - 1,
      authToken: "tok-exp",
    });

    expect(await recheckPartnerSocket(socket)).toBe(false);
    expect(socket.disconnect).toHaveBeenCalledWith(true);
  });

  test("the periodic sweep closes blocked, signed-out, password-changed and expired sockets only", async () => {
    const ok = await Partner.create({ name: "OK", phone: "9000000010", password: "secret123" });
    const blocked = await Partner.create({ name: "B", phone: "9000000011", password: "secret123", isBlocked: true });
    const pwChanged = await Partner.create({ name: "C", phone: "9000000012", password: "secret123" });
    await Partner.updateOne({ _id: pwChanged._id }, { $set: { passwordChangedAt: new Date() } });
    const user = await User.create({ phone: "9000000020" });
    const blockedUser = await User.create({ phone: "9000000021", status: "BLOCKED" });
    await RevokedToken.create({ tokenHash: hashToken("tok-revoked"), expiresAt: new Date(Date.now() + 3600 * 1000) });

    const iat = nowSec() - 600;
    const exp = nowSec() + 3600;
    const s = {
      ok: fakeSocket({ verifiedPartnerId: String(ok._id), partnerTokenIssuedAt: iat, authTokenExp: exp, authToken: "t1" }),
      blocked: fakeSocket({ verifiedPartnerId: String(blocked._id), partnerTokenIssuedAt: iat, authTokenExp: exp, authToken: "t2" }),
      pw: fakeSocket({ verifiedPartnerId: String(pwChanged._id), partnerTokenIssuedAt: iat, authTokenExp: exp, authToken: "t3" }),
      revoked: fakeSocket({ verifiedPartnerId: String(ok._id), partnerTokenIssuedAt: iat, authTokenExp: exp, authToken: "tok-revoked" }),
      expired: fakeSocket({ verifiedPartnerId: String(ok._id), partnerTokenIssuedAt: iat, authTokenExp: nowSec() - 5, authToken: "t5" }),
      user: fakeSocket({ verifiedUserId: String(user._id), authTokenExp: exp, authToken: "t6" }),
      blockedUser: fakeSocket({ verifiedUserId: String(blockedUser._id), authTokenExp: exp, authToken: "t7" }),
      anon: fakeSocket({}),
    };

    const result = await revalidateConnectedSockets(fakeIo(Object.values(s)));

    expect(result).toEqual({ checked: 7, closed: 5 });
    for (const key of ["blocked", "pw", "revoked", "expired", "blockedUser"]) {
      expect(s[key].disconnect).toHaveBeenCalledWith(true);
    }
    for (const key of ["ok", "user", "anon"]) {
      expect(s[key].disconnect).not.toHaveBeenCalled();
    }
  });

  test("a password change closes the partner's older sockets at once but keeps one signed in afterwards", async () => {
    const partner = await Partner.create({ name: "P", phone: "9000000030", password: "secret123" });
    const before = fakeSocket({ verifiedPartnerId: String(partner._id), partnerTokenIssuedAt: nowSec() - 3600 });
    const after = fakeSocket({ verifiedPartnerId: String(partner._id), partnerTokenIssuedAt: nowSec() + 60 });
    global.io = fakeIo([before, after]);

    const doc = await Partner.findById(partner._id);
    doc.password = "newSecret456";
    await doc.save();

    expect(before.disconnect).toHaveBeenCalledWith(true);
    expect(after.disconnect).not.toHaveBeenCalled();
  });

  test("disconnectPartnerSockets (admin block / delete) closes every socket of that partner only", () => {
    const a = fakeSocket({ verifiedPartnerId: "p1" });
    const b = fakeSocket({ verifiedPartnerId: "p1" });
    const other = fakeSocket({ verifiedPartnerId: "p2" });
    global.io = fakeIo([a, b, other]);

    expect(disconnectPartnerSockets("p1")).toBe(2);
    expect(other.disconnect).not.toHaveBeenCalled();
  });
});

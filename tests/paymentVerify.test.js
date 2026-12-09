/**
 * CRITICAL PATH: payment verification must
 *   - reject a forged/invalid Razorpay signature (no free bookings),
 *   - reject verifying someone else's booking (IDOR),
 *   - be idempotent (double-submit can't double-process),
 *   - confirm a booking only for a payment Razorpay reports CAPTURED — a valid
 *     signature alone (authorized, capture pending) is not money in hand,
 *   - accept a payment on any of the booking's own orders (retried checkout).
 *
 * These all run the REAL controller and capture service. Razorpay and the
 * downstream finalize/slot services are mocked so the test stays focused on
 * the guards.
 */
const crypto = require("crypto");
const mongoose = require("mongoose");

// Isolate the controller from heavy downstream services.
jest.mock("../services/paymentFinalize.service", () => ({
  finalizePaidBooking: jest.fn().mockResolvedValue({ outcome: "searching" }),
}));
jest.mock("../services/slotCapacity.service", () => ({
  releaseSlotCapacityByBookingId: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../services/scheduling_service", () => ({
  buildDateTime: jest.fn(() => new Date()),
}));
const mockPaymentsFetch = jest.fn();
jest.mock("razorpay", () =>
  jest.fn().mockImplementation(() => ({ payments: { fetch: (...a) => mockPaymentsFetch(...a) } }))
);

const Booking = require("../models/Booking");
const PaymentOrder = require("../models/PaymentOrder");
const { finalizePaidBooking } = require("../services/paymentFinalize.service");
const { verifyRazorpayPayment } = require("../controllers/paymentVerify.controller");

const SECRET = "test_secret_key";
process.env.RAZORPAY_KEY_SECRET = SECRET;
process.env.RAZORPAY_KEY_ID = "rzp_test_key";
process.env.PAYMENT_CAPTURE_POLL_MS = "0";

// Minimal mock Express res that records status + body.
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

function sign(orderId, paymentId) {
  return crypto
    .createHmac("sha256", SECRET)
    .update(`${orderId}|${paymentId}`)
    .digest("hex");
}

async function makeBooking(overrides = {}) {
  return Booking.create({
    user: new mongoose.Types.ObjectId(),
    baseAmount: 500,
    totalAmount: 500,
    scheduledDate: new Date("2026-07-01T00:00:00.000Z"),
    scheduledTime: "10:00 AM",
    location: { type: "Point", coordinates: [77.59, 12.97] },
    pincode: "560001",
    status: "PENDING_PAYMENT",
    lockedUntil: new Date(Date.now() + 10 * 60 * 1000), // 10 min in the future
    payment: { razorpay_order_id: "order_test_123" },
    ...overrides,
  });
}

function captured(overrides = {}) {
  return {
    id: "pay_test_123",
    order_id: "order_test_123",
    status: "captured",
    amount: 50000,
    currency: "INR",
    ...overrides,
  };
}

function verifyReq(booking, { orderId = "order_test_123", paymentId = "pay_test_123", signature } = {}) {
  return {
    user: { _id: booking.user },
    body: {
      bookingId: booking._id.toString(),
      razorpay_order_id: orderId,
      razorpay_payment_id: paymentId,
      razorpay_signature: signature || sign(orderId, paymentId),
    },
  };
}

beforeEach(() => {
  finalizePaidBooking.mockClear();
  finalizePaidBooking.mockResolvedValue({ outcome: "searching" });
  mockPaymentsFetch.mockReset();
  mockPaymentsFetch.mockResolvedValue(captured());
});

describe("verifyRazorpayPayment", () => {
  test("rejects an invalid signature with 400 and never finalizes", async () => {
    const booking = await makeBooking();
    const res = mockRes();

    await verifyRazorpayPayment(verifyReq(booking, { signature: "totally-forged-signature" }), res);

    expect(res.statusCode).toBe(400);
    expect(res.body.success).toBe(false);
    expect(finalizePaidBooking).not.toHaveBeenCalled();
    expect(mockPaymentsFetch).not.toHaveBeenCalled();

    const fresh = await Booking.findById(booking._id);
    expect(fresh.payment.status).toBe("FAILED");
  });

  test("rejects verifying another user's booking with 403 (IDOR guard)", async () => {
    const booking = await makeBooking();
    const req = verifyReq(booking);
    req.user = { _id: new mongoose.Types.ObjectId() }; // a different user
    const res = mockRes();

    await verifyRazorpayPayment(req, res);

    expect(res.statusCode).toBe(403);
    expect(finalizePaidBooking).not.toHaveBeenCalled();
  });

  test("is idempotent: an already-PAID booking returns success without reprocessing", async () => {
    const booking = await makeBooking({ payment: { status: "PAID", razorpay_order_id: "order_test_123" } });
    const res = mockRes();

    await verifyRazorpayPayment(verifyReq(booking), res);

    expect(res.body.success).toBe(true);
    expect(finalizePaidBooking).not.toHaveBeenCalled();
  });

  test("rejects a valid signature for an order that isn't this booking's (order-binding guard)", async () => {
    // The booking was created with order_test_123. The attacker submits a
    // DIFFERENT order they legitimately paid (e.g. a cheap booking's order),
    // with a genuine signature for that order. Signature is valid, but the order
    // doesn't belong to this booking — must be rejected, never finalized.
    const booking = await makeBooking();
    const res = mockRes();

    await verifyRazorpayPayment(
      verifyReq(booking, { orderId: "order_attacker_cheap_999", paymentId: "pay_attacker_999" }),
      res
    );

    expect(res.statusCode).toBe(400);
    expect(res.body.success).toBe(false);
    expect(finalizePaidBooking).not.toHaveBeenCalled();
  });

  test("an order recorded for ANOTHER booking can't pay this one", async () => {
    const booking = await makeBooking();
    await PaymentOrder.create({
      orderId: "order_other_booking",
      bookingId: new mongoose.Types.ObjectId(),
      purpose: "booking",
      amountPaise: 4900,
    });
    const res = mockRes();

    await verifyRazorpayPayment(verifyReq(booking, { orderId: "order_other_booking" }), res);

    expect(res.statusCode).toBe(400);
    expect(finalizePaidBooking).not.toHaveBeenCalled();
  });

  test("accepts a correctly signed, CAPTURED payment and finalizes it", async () => {
    const booking = await makeBooking();
    const res = mockRes();

    await verifyRazorpayPayment(verifyReq(booking), res);

    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    expect(mockPaymentsFetch).toHaveBeenCalledWith("pay_test_123");
    expect(finalizePaidBooking).toHaveBeenCalledTimes(1);
    expect(finalizePaidBooking.mock.calls[0][1]).toEqual(
      expect.objectContaining({ razorpay_payment_id: "pay_test_123", razorpay_order_id: "order_test_123" })
    );
  });

  test("a valid signature for a payment that is only AUTHORIZED is not confirmed (202 pending)", async () => {
    const booking = await makeBooking();
    mockPaymentsFetch.mockResolvedValue(captured({ status: "authorized" }));
    process.env.PAYMENT_CAPTURE_POLLS = "2";
    const res = mockRes();

    await verifyRazorpayPayment(verifyReq(booking), res);
    delete process.env.PAYMENT_CAPTURE_POLLS;

    expect(res.statusCode).toBe(202);
    expect(res.body).toEqual(expect.objectContaining({ success: true, pending: true }));
    expect(mockPaymentsFetch).toHaveBeenCalledTimes(2); // re-checked once
    expect(finalizePaidBooking).not.toHaveBeenCalled();
    const fresh = await Booking.findById(booking._id).lean();
    expect(fresh.payment.status).not.toBe("PAID");
    expect(fresh.status).toBe("PENDING_PAYMENT");
  });

  test("Razorpay unreachable → 202 pending, nothing marked paid (webhook settles it)", async () => {
    const booking = await makeBooking();
    mockPaymentsFetch.mockRejectedValue(new Error("ETIMEDOUT"));
    const res = mockRes();

    await verifyRazorpayPayment(verifyReq(booking), res);

    expect(res.statusCode).toBe(202);
    expect(finalizePaidBooking).not.toHaveBeenCalled();
  });

  test("a FAILED payment is rejected", async () => {
    const booking = await makeBooking();
    mockPaymentsFetch.mockResolvedValue(captured({ status: "failed" }));
    const res = mockRes();

    await verifyRazorpayPayment(verifyReq(booking), res);

    expect(res.statusCode).toBe(400);
    expect(finalizePaidBooking).not.toHaveBeenCalled();
  });

  test("a captured payment of the wrong amount is not applied and is queued for a full refund", async () => {
    const booking = await makeBooking();
    mockPaymentsFetch.mockResolvedValue(captured({ amount: 100 }));
    const res = mockRes();

    await verifyRazorpayPayment(verifyReq(booking), res);

    expect(res.statusCode).toBe(409);
    expect(finalizePaidBooking).not.toHaveBeenCalled();
    const po = await PaymentOrder.findOne({ orderId: "order_test_123" }).lean();
    expect(po).toEqual(
      expect.objectContaining({ status: "UNMATCHED", refundStatus: "PENDING", paymentId: "pay_test_123" })
    );
  });

  test("a payment on an EARLIER order of the same booking (retried checkout) is accepted", async () => {
    // The booking now carries a newer order id; the customer paid the old one.
    const booking = await makeBooking({ payment: { razorpay_order_id: "order_new" } });
    await PaymentOrder.create({ orderId: "order_old", bookingId: booking._id, purpose: "booking", amountPaise: 50000 });
    await PaymentOrder.create({ orderId: "order_new", bookingId: booking._id, purpose: "booking", amountPaise: 50000 });
    mockPaymentsFetch.mockResolvedValue(captured({ order_id: "order_old" }));
    const res = mockRes();

    await verifyRazorpayPayment(verifyReq(booking, { orderId: "order_old" }), res);

    expect(res.statusCode).toBe(200);
    expect(finalizePaidBooking).toHaveBeenCalledTimes(1);
    expect(finalizePaidBooking.mock.calls[0][1].razorpay_order_id).toBe("order_old");
    const po = await PaymentOrder.findOne({ orderId: "order_old" }).lean();
    expect(po.status).toBe("PAID");
  });

  test("slot expired before the capture → 409 with a refund promise (finalize decides)", async () => {
    const booking = await makeBooking();
    finalizePaidBooking.mockResolvedValue({ outcome: "not_payable", reason: "slot_expired" });
    const res = mockRes();

    await verifyRazorpayPayment(verifyReq(booking), res);

    expect(res.statusCode).toBe(409);
    expect(res.body.message).toMatch(/no longer available/i);
    const fresh = await Booking.findById(booking._id).lean();
    expect(fresh.refundStatus).toBe("PENDING");
    expect(fresh.refundAmount).toBe(500);
    expect(fresh.payment.razorpay_payment_id).toBe("pay_test_123");
  });
});

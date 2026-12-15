const Coupon = require("../models/coupon");
const CouponRedemption = require("../admin/models/CouponRedemption");
const Booking = require("../models/Booking");

const roundAmount = (value) =>
  Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;

const normalizeCode = (code) => String(code || "").trim().toUpperCase();

const buildCouponDiscount = (coupon, amount) => {
  const baseAmount = Math.max(roundAmount(amount), 0);
  let discount = 0;

  if (coupon.discountType === "flat") {
    discount = Number(coupon.discountValue || 0);
  } else {
    discount = Math.round((baseAmount * Number(coupon.discountValue || 0)) / 100);
  }

  if (coupon.maxDiscount && discount > coupon.maxDiscount) {
    discount = Number(coupon.maxDiscount || 0);
  }

  discount = Math.min(roundAmount(discount), baseAmount);

  return {
    discount,
    finalAmount: roundAmount(baseAmount - discount),
  };
};

// A coupon is public unless it names customers (one via assignedTo, e.g. a
// referral reward, or several via assignedUsers, chosen by an admin).
const isPersonalCoupon = (coupon) =>
  Boolean(coupon.assignedTo) || (Array.isArray(coupon.assignedUsers) && coupon.assignedUsers.length > 0);

const canCustomerSeeCoupon = (coupon, customerId) => {
  if (!isPersonalCoupon(coupon)) return true;
  if (!customerId) return false;
  const id = String(customerId);
  if (coupon.assignedTo && String(coupon.assignedTo) === id) return true;
  return (coupon.assignedUsers || []).some((u) => String(u) === id);
};

/** Cart lines as [{ serviceId, amount }], dropping anything that isn't a usable line. */
const normalizeLines = (lines) =>
  (Array.isArray(lines) ? lines : [])
    .map((line) => ({ serviceId: String(line?.serviceId || ""), amount: Number(line?.amount) }))
    .filter((line) => line.serviceId && Number.isFinite(line.amount) && line.amount > 0);

/** Lines from a query string: "serviceId:amount,serviceId:amount". */
const parseLines = (raw) =>
  normalizeLines(
    String(raw || "")
      .split(",")
      .filter(Boolean)
      .map((part) => {
        const [serviceId, amount] = part.split(":");
        return { serviceId, amount };
      })
  );

const restrictedTo = (coupon) =>
  Array.isArray(coupon.applicableServices) && coupon.applicableServices.length > 0
    ? new Set(coupon.applicableServices.map(String))
    : null;

/**
 * The part of the cart a coupon discounts. A coupon limited to certain services
 * takes its discount off those services only; one for every service, or a caller
 * that sent no line amounts (an older app), discounts the whole cart.
 */
const eligibleAmountFor = (coupon, amount, lines = []) => {
  const allowed = restrictedTo(coupon);
  const cart = normalizeLines(lines);
  if (!allowed || cart.length === 0) return Math.max(roundAmount(amount), 0);
  const eligible = cart.filter((line) => allowed.has(line.serviceId)).reduce((sum, line) => sum + line.amount, 0);
  return Math.min(Math.max(roundAmount(eligible), 0), Math.max(roundAmount(amount), 0));
};

const serializeCoupon = (coupon, amount, lines = []) => {
  const baseAmount = Math.max(roundAmount(amount), 0);
  const eligibleAmount = eligibleAmountFor(coupon, baseAmount, lines);
  const { discount } = buildCouponDiscount(coupon, eligibleAmount);
  const finalAmount = roundAmount(baseAmount - discount);

  return {
    _id: coupon._id,
    code: coupon.code,
    type: coupon.discountType,
    value: Number(coupon.discountValue || 0),
    minOrder: Number(coupon.minAmount || 0),
    maxDiscount: coupon.maxDiscount ?? null,
    expiry: coupon.expiresAt,
    usageLimit: coupon.usageLimit ?? null,
    usedCount: Number(coupon.usedCount || 0),
    perUserLimit: Number(coupon.perUserLimit || 1),
    // Only this customer (or a chosen few) can see it, e.g. a reward or a gift.
    personal: isPersonalCoupon(coupon),
    estimatedDiscount: discount,
    // The part of the cart the discount is worked out on (all of it unless the
    // coupon is limited to certain services).
    eligibleAmount,
    // false = shown but not usable yet; shortBy is how much more to add.
    eligible: baseAmount >= Number(coupon.minAmount || 0),
    shortBy: Math.max(roundAmount(Number(coupon.minAmount || 0) - baseAmount), 0),
    finalAmount,
    displayText:
      coupon.discountType === "flat"
        ? `Rs ${discount} OFF`
        : `${Number(coupon.discountValue || 0)}% OFF${
            coupon.maxDiscount ? ` up to Rs ${coupon.maxDiscount}` : ""
          }`,
  };
};

const validateCouponForAmount = async ({ code, amount, customerId = null, serviceIds = [], lines = [] }) => {
  const cartLines = normalizeLines(lines);
  // The cart's services: as sent, or read off the lines when only those came.
  if (!serviceIds?.length && cartLines.length) serviceIds = cartLines.map((line) => line.serviceId);
  const normalizedCode = normalizeCode(code);
  const baseAmount = Number(amount || 0);

  if (!normalizedCode) {
    const err = new Error("Coupon code is required");
    err.statusCode = 400;
    throw err;
  }

  if (!Number.isFinite(baseAmount) || baseAmount <= 0) {
    const err = new Error("Valid amount is required");
    err.statusCode = 400;
    throw err;
  }

  const coupon = await Coupon.findOne({
    code: normalizedCode,
    isActive: true,
  });

  // A personal coupon (a referral reward, or one an admin made for chosen
  // customers) is redeemable only by those customers — anyone else, or a caller
  // with no customer, gets the same answer as an unknown code, so the check
  // can't confirm a guess.
  const isOtherCustomersCoupon = coupon && !canCustomerSeeCoupon(coupon, customerId);

  if (!coupon || isOtherCustomersCoupon) {
    const err = new Error("Invalid coupon");
    err.statusCode = 400;
    throw err;
  }

  if (coupon.expiresAt && coupon.expiresAt < new Date()) {
    const err = new Error("Coupon expired");
    err.statusCode = 400;
    throw err;
  }

  if (baseAmount < Number(coupon.minAmount || 0)) {
    const err = new Error(`Minimum order Rs ${Number(coupon.minAmount || 0)} required`);
    err.statusCode = 400;
    throw err;
  }

  if (coupon.usageLimit) {
    // usedCount is the committed redemption count, bumped atomically only after
    // payment. As with the per-user check below, unpaid bookings holding a live
    // payment lock must ALSO count toward the global limit — otherwise N
    // customers can each open a PENDING_PAYMENT booking with the same limited
    // coupon before any redemption lands, then all pay and all receive the
    // discount, overshooting usageLimit. (recordCouponRedemption's atomic guard
    // then rejects the losers, but the discount was already baked into their
    // booking total at creation, so the promo budget still leaks.) Counting
    // in-flight locks here shrinks that window to the booking-commit instant,
    // matching the guarantee the per-user path already provides.
    const globalInFlight = await Booking.countDocuments({
      couponId: coupon._id,
      status: "PENDING_PAYMENT",
      lockedUntil: { $gt: new Date() },
    });

    if (
      Number(coupon.usedCount || 0) + globalInFlight >=
      Number(coupon.usageLimit || 0)
    ) {
      const err = new Error("Coupon usage limit reached");
      err.statusCode = 400;
      throw err;
    }
  }

  // Service restriction check — only runs if coupon targets specific services
  if (
    Array.isArray(coupon.applicableServices) &&
    coupon.applicableServices.length > 0 &&
    Array.isArray(serviceIds) &&
    serviceIds.length > 0
  ) {
    const allowed = coupon.applicableServices.map((id) => String(id));
    const booked = serviceIds.map((id) => String(id));
    const hasMatch = booked.some((id) => allowed.includes(id));
    if (!hasMatch) {
      const err = new Error("This coupon is not valid for the selected services");
      err.statusCode = 400;
      throw err;
    }
  }

  if (customerId && coupon.perUserLimit) {
    // Redemptions are only recorded after payment succeeds, so counting them
    // alone lets a customer open several PENDING_PAYMENT bookings with the
    // same coupon in parallel and pay for all of them. Unpaid bookings holding
    // a live payment lock must consume a use too. Abandoned checkouts free the
    // coupon when their lock expires (or instantly on cancel), and a paid
    // booking moves from the in-flight count to the redemption count.
    const [usedByCustomer, inFlightByCustomer] = await Promise.all([
      CouponRedemption.countDocuments({
        couponId: coupon._id,
        customerId,
      }),
      Booking.countDocuments({
        user: customerId,
        couponId: coupon._id,
        status: "PENDING_PAYMENT",
        lockedUntil: { $gt: new Date() },
      }),
    ]);

    if (usedByCustomer + inFlightByCustomer >= Number(coupon.perUserLimit || 1)) {
      const err = new Error("Coupon usage limit reached for this user");
      err.statusCode = 400;
      throw err;
    }
  }

  const eligibleAmount = eligibleAmountFor(coupon, baseAmount, cartLines);
  const { discount } = buildCouponDiscount(coupon, eligibleAmount);
  const finalAmount = roundAmount(Math.max(baseAmount - discount, 0));

  return {
    coupon,
    discount,
    finalAmount,
    response: serializeCoupon(coupon, baseAmount, cartLines),
  };
};

const listApplicableCoupons = async ({ amount, serviceIds = [], customerId = null, lines = [], includeLocked = false }) => {
  const baseAmount = Number(amount || 0);
  const cartLines = normalizeLines(lines);
  if (!serviceIds?.length && cartLines.length) serviceIds = cartLines.map((line) => line.serviceId);

  if (!Number.isFinite(baseAmount) || baseAmount <= 0) {
    return [];
  }

  // General promo codes for everyone, plus the signed-in caller's own personal
  // coupons. Other customers' personal coupons are never listed — this feed is
  // public, and it used to hand out every referral reward code to anyone.
  // (`assignedTo: null` also matches coupons created before the field existed.)
  const noOneChosen = { $or: [{ assignedUsers: { $exists: false } }, { assignedUsers: { $size: 0 } }] };
  const coupons = await Coupon.find({
    isActive: true,
    $or: [
      { assignedTo: null, ...noOneChosen },
      ...(customerId ? [{ assignedTo: customerId }, { assignedUsers: customerId }] : []),
    ],
  })
    .sort({ createdAt: -1 })
    .lean();

  return coupons
    .filter((coupon) => !coupon.expiresAt || new Date(coupon.expiresAt) >= new Date())
    // Below the minimum: hidden for older apps, shown greyed out ("add ₹X more")
    // to apps that ask for them with includeLocked.
    .filter((coupon) => includeLocked || baseAmount >= Number(coupon.minAmount || 0))
    .filter(
      (coupon) =>
        !coupon.usageLimit ||
        Number(coupon.usedCount || 0) < Number(coupon.usageLimit || 0)
    )
    .filter((coupon) => {
      // No service restriction → show for all
      if (!Array.isArray(coupon.applicableServices) || coupon.applicableServices.length === 0) return true;
      // No serviceIds provided → show all (e.g. browse mode before cart finalised)
      if (!serviceIds || serviceIds.length === 0) return true;
      const allowed = coupon.applicableServices.map((id) => String(id));
      return serviceIds.some((id) => allowed.includes(String(id)));
    })
    .map((coupon) => serializeCoupon(coupon, baseAmount, cartLines))
    .sort((a, b) => {
      // Usable coupons first, then the ones a little more spend would unlock.
      if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
      if (!a.eligible) return Number(a.shortBy || 0) - Number(b.shortBy || 0);
      const discountDiff = Number(b.estimatedDiscount || 0) - Number(a.estimatedDiscount || 0);
      if (discountDiff !== 0) return discountDiff;
      return new Date(a.expiry).getTime() - new Date(b.expiry).getTime();
    });
};

const recordCouponRedemption = async ({
  couponId,
  bookingId,
  customerId,
  discountAmountInr,
}) => {
  if (!couponId || !bookingId || !customerId) return null;

  const existing = await CouponRedemption.findOne({ bookingId }).lean();
  if (existing) return existing;

  // Atomically increment usedCount only if still within the usage limit — prevents concurrent over-redemption
  const updated = await Coupon.findOneAndUpdate(
    {
      _id: couponId,
      $or: [
        { usageLimit: { $exists: false } },
        { usageLimit: null },
        { $expr: { $lt: ["$usedCount", "$usageLimit"] } },
      ],
    },
    { $inc: { usedCount: 1 } },
    { new: true }
  );

  if (!updated) {
    const err = new Error("Coupon usage limit reached");
    err.statusCode = 400;
    throw err;
  }

  return await CouponRedemption.create({
    couponId,
    bookingId,
    customerId,
    discountAmountInr: Number(discountAmountInr || 0),
  });
};

module.exports = {
  normalizeCode,
  canCustomerSeeCoupon,
  parseLines,
  eligibleAmountFor,
  buildCouponDiscount,
  serializeCoupon,
  validateCouponForAmount,
  listApplicableCoupons,
  recordCouponRedemption,
};

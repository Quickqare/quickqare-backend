const { decimalInput } = require("../../utils/decimalInput");
const express = require("express");
const mongoose = require("mongoose");
const Booking = require("../../../models/Booking");
const Partner = require("../../../models/Partner");
const authenticateAdmin = require("../../middleware/authenticateAdmin");
const authorize = require("../../middleware/authorize");
const audit = require("../../middleware/audit");
const BookingAssignment = require("../../models/BookingAssignment");
const BookingTimeline = require("../../models/BookingTimeline");
const Refund = require("../../models/Refund");
const { PERMISSIONS } = require("../../constants/permissions");
const { asSingleString, getPagination, escapeRegex } = require("../../utils/common");
const { success, fail } = require("../../utils/response");
const { dutyStateReset } = require("../../../services/partnerDuty.service");
const { getSensitiveFileUrl } = require("../../../utils/sensitiveFileUrl");
const { REFUND_ALL_PAID, recordRefundOwed, settleRefund } = require("../../services/refund.service");

const router = express.Router();

router.use(authenticateAdmin);

// Refunds are a finance action, gated by payments.refund alone. They are
// registered ahead of the bookings.assign gate below: behind it, FinanceAdmin
// (payments.refund but not bookings.assign) was refused before the refund
// permission was ever checked. Handlers are further down this file.
router.post("/:id/refund", authorize(PERMISSIONS.PAYMENTS_REFUND), audit("admin.bookings.refund"), requestRefund);
router.post(
  "/:id/refund/:refundId/complete",
  authorize(PERMISSIONS.PAYMENTS_REFUND),
  audit("admin.bookings.refund_complete"),
  completeRefund
);

router.use(authorize(PERMISSIONS.BOOKINGS_ASSIGN));

// Update for an admin cancel. An admin cancel is never the customer's doing,
// so by default everything they paid is recorded as a refund owed (on top of
// anything refunded earlier) — it then shows up in Payments → Customer Refunds
// instead of depending on someone remembering it. A pipeline update, so the
// amount comes from the booking's own payment fields in the same atomic write.
// `reason` is admin-typed text: $literal stops a leading "$" being read as a
// field path.
const adminCancelUpdate = (reason, withRefund) => [
  {
    $set: {
      status: "CANCELLED",
      cancelledBy: "admin",
      cancelledAt: new Date(),
      cancelReason: { $literal: reason },
      ...(withRefund ? REFUND_ALL_PAID : {}),
    },
  },
];

// Booking statuses from which an admin may (re)assign a partner. Excludes
// terminal states (COMPLETED / CANCELLED) and PENDING_PAYMENT so a manual
// assign can never resurrect a finished or unpaid booking.
const ASSIGNABLE_STATES = [
  "PENDING_ASSIGNMENT", "QUEUED", "SEARCHING", "ASSIGNED", "CONFIRMED",
  "PARTNER_ACCEPTED", "ON_THE_WAY", "ARRIVED", "NO_PARTNER_AVAILABLE",
];

// The category partner-gender rule (Category.partnerGender) binds manual
// assignment too: a customer who booked a women-only service must not get a
// male partner because an admin picked one. Returns why this partner can't
// take the booking, or null.
async function partnerGenderBlockReason(booking, partner) {
  const { getPartnerGenderRule } = require("../../../services/scheduling_service");
  const { required, conflict } = await getPartnerGenderRule(booking);
  if (conflict) {
    return "This booking mixes women-only and men-only services, so no single partner can take it";
  }
  if (required && partner.gender !== required) {
    const who = required === "FEMALE" ? "women" : "men";
    return `Only ${who} professionals can take this booking; ${partner.name || "this partner"}'s registered gender is ${partner.gender || "not set"}`;
  }
  return null;
}

// A day the partner blocked off in their app. Not a hard refusal — the admin may
// have spoken to them — so the request can send assignAnyway: true.
function partnerDayOffReason(booking, partner) {
  const { normalizeDateKey } = require("../../../services/scheduling_service");
  const day = normalizeDateKey(booking.scheduledDate);
  const isOff = (partner.unavailableDates || []).some((d) => normalizeDateKey(d) === day);
  return isOff ? `${partner.name || "This partner"} has marked ${day} as a day off` : null;
}

// Notify a partner that a job has been (re)assigned to them. Emits the exact
// socket events the partner app listens for (jobAssigned / job_assigned — see
// mobile/src/services/socket.ts), with a full job payload, plus a push for
// backgrounded apps. Best-effort: never throws into the request flow.
// Tell a partner their job was taken away (admin cancel / reassign). Without
// this, a force-reassigned partner's app kept showing the job — they could
// still show up at the customer's door. Socket for the open app, push for a
// backgrounded one. Best-effort: never throws into the request flow.
async function notifyPartnerOfRemoval(partnerId, bookingId, reason) {
  try {
    if (!partnerId) return;
    if (global.io) {
      // "job_cancelled" is the event the partner app actually handles.
      global.io.to(`partner_${partnerId}`).emit("job_cancelled", {
        bookingId: String(bookingId),
        cancelledBy: "admin",
        reason: reason || "Reassigned by support",
      });
    }
    const removed = await Partner.findById(partnerId).select("fcmToken").lean();
    if (removed?.fcmToken) {
      const { sendJobCancelledPush } = require("../../../services/pushNotification.service");
      sendJobCancelledPush(removed.fcmToken, String(bookingId));
    }
  } catch (err) {
    console.error("notifyPartnerOfRemoval error:", err.message);
  }
}

async function notifyPartnerOfAssignment(booking, partner) {
  try {
    await booking.populate([
      { path: "user", select: "name phone" },
      { path: "primaryService", select: "name" },
    ]);
    // The partner app shows amount/price as "Earnings": send what this job
    // pays the partner after commission, not the customer's total.
    let earning = Number(booking.totalAmount || 0);
    try {
      const { calculatePartnerSettlement } = require("../../../services/partnerSettlement.service");
      earning = (await calculatePartnerSettlement(booking, partner)).partnerEarningAmount;
    } catch (settlementErr) {
      console.error("notifyPartnerOfAssignment earning estimate failed:", settlementErr.message);
    }
    const payload = {
      bookingId: booking._id.toString(),
      _id: booking._id.toString(),
      serviceName: booking.primaryService?.name || booking.serviceCategory || "Service",
      serviceCategory: booking.serviceCategory || undefined,
      customerName: "Customer",
      customerPhone: "",
      address: "",
      pincode: booking.pincode || undefined,
      scheduledDate: booking.scheduledDate || undefined,
      scheduledTime: booking.scheduledTime || undefined,
      scheduledStartAt: booking.scheduledStartAt || undefined,
      amount: earning,
      price: earning,
      status: "ASSIGNED",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    if (global.io) {
      global.io.to(`partner_${partner._id}`).emit("jobAssigned", payload);
      global.io.to(`partner_${partner._id}`).emit("job_assigned", payload);
    }
    if (partner.fcmToken) {
      const { sendJobAssignedPush } = require("../../../services/pushNotification.service");
      sendJobAssignedPush(partner.fcmToken, String(booking._id));
    }
  } catch (err) {
    console.error("notifyPartnerOfAssignment error:", err.message);
  }
}

// Bookings waiting on a person: paid for, but either the system found no partner,
// or a partner on the job has been blocked (blocking doesn't move their jobs, and
// they can no longer open the app). They stay until someone reassigns or cancels.
// Feeds the bell in the admin panel's top bar. Declared before "/:id".
const HELD_BY_PARTNER_STATES = ["ASSIGNED", "CONFIRMED", "PARTNER_ACCEPTED", "ON_THE_WAY", "ARRIVED"];
router.get("/alerts", async (req, res) => {
  try {
    const blockedIds = await Partner.distinct("_id", { isBlocked: true });
    const where = {
      $or: [
        { status: "NO_PARTNER_AVAILABLE" },
        {
          status: { $in: HELD_BY_PARTNER_STATES },
          $or: [{ partner: { $in: blockedIds } }, { additionalPartners: { $in: blockedIds } }],
        },
      ],
    };
    const [rows, count] = await Promise.all([
      Booking.find(where)
        .select("status user primaryService services scheduledDate scheduledTime scheduledStartAt totalAmount")
        .populate("user", "name phone")
        .populate("primaryService", "name")
        .sort({ scheduledStartAt: 1 })
        .limit(20)
        .lean(),
      Booking.countDocuments(where),
    ]);

    const bookings = rows.map((b) => ({
      id: String(b._id),
      customer: b.user?.name || b.user?.phone || "Customer",
      service:
        (b.status === "NO_PARTNER_AVAILABLE" ? "" : "Partner blocked, reassign: ") +
        (b.primaryService?.name || b.services?.[0]?.name || "Service"),
      scheduledDate: b.scheduledDate,
      scheduledTime: b.scheduledTime,
      scheduledStartAt: b.scheduledStartAt || null,
      totalAmount: b.totalAmount,
    }));

    return success(res, { count, bookings }, { requestId: req.requestId });
  } catch (error) {
    return fail(res, 500, "BOOKING_ALERTS_FAILED", "Unable to fetch alerts", error.message, {
      requestId: req.requestId,
    });
  }
});

router.get("/", async (req, res) => {
  try {
    const status = String(asSingleString(req.query.status) || "").toUpperCase();
    const { page, pageSize, skip, limit } = getPagination(req);
    const where = {};
    if (status) where.status = status;
    const payment = asSingleString(req.query.payment);
    if (payment) {
      if (!["PENDING", "PAID", "FAILED"].includes(payment)) {
        return fail(res, 400, "VALIDATION_ERROR", "Invalid payment status");
      }
      where["payment.status"] = payment;
    }
    const direction = req.query.sort === "oldest" ? 1 : -1;

    const { start, end } = req.query;
    if (start !== undefined || end !== undefined) {
      const { boundary } = require("../../utils/reportRange");
      const from = boundary(start);
      const to = boundary(end, true);
      if ((start !== undefined && !from) || (end !== undefined && !to) || (from && to && from > to)) {
        return fail(res, 400, "VALIDATION_ERROR", "Invalid booking dates", null, { requestId: req.requestId });
      }
      where.createdAt = { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) };
    }

    const q = String(asSingleString(req.query.q) || "").trim();
    if (q) {
      // Search by booking ID (exact), customer phone, or customer name
      const isObjectId = mongoose.Types.ObjectId.isValid(q);
      const qSafe = escapeRegex(q);
      const userMatches = await require("../../../models/User")
        .find({ $or: [{ phone: { $regex: qSafe, $options: "i" } }, { name: { $regex: qSafe, $options: "i" } }] })
        .select("_id").lean();
      const userIds = userMatches.map((u) => u._id);
      const orClauses = [{ user: { $in: userIds } }];
      orClauses.push({ bookingNumber: q.toUpperCase() });
      if (isObjectId) orClauses.push({ _id: new mongoose.Types.ObjectId(q) });
      where.$or = orClauses;
    }

    const [rows, total] = await Promise.all([
      Booking.find(where)
        // Field-projected populates — the list view only needs identity/summary
        // fields, not the full user/partner documents (which include large or
        // sensitive nested data). Lighter payloads + less data exposure.
        .populate("user", "name phone email")
        .populate("partner", "name phone approvalStatus rating selfieUrl")
        .populate("primaryService", "name imageUrl duration price")
          .sort({ createdAt: direction, _id: direction })
        .skip(skip)
        .limit(limit)
        .lean(),
      Booking.countDocuments(where),
    ]);

    // Partner photos are private uploads — short-lived signed links only.
    await Promise.all(
      rows.map(async (row) => {
        if (row.partner?.selfieUrl) row.partner.selfieUrl = await getSensitiveFileUrl(row.partner.selfieUrl);
      })
    );

    return success(res, rows, { requestId: req.requestId, pagination: { page, pageSize, total } });
  } catch (error) {
    return fail(res, 500, "BOOKINGS_LIST_FAILED", "Unable to fetch bookings", error.message, {
      requestId: req.requestId,
    });
  }
});

// The partners the automatic search would reach for this booking itself.
async function partnersInArea(booking) {
  const { findEligiblePartnersForBooking } = require("../../../services/scheduling_service");
  const { resolveZoneForPincode, getZoneCoveragePincodes } = require("../../../services/zone.service");
  const { getUseH3Flag } = require("../../../services/useH3Flag.service");

  if ((await getUseH3Flag()) && booking.h3Cell) {
    return findEligiblePartnersForBooking(booking, [], { requireOnline: false, useH3: true });
  }
  const zone = await resolveZoneForPincode(booking.pincode);
  const pincodes = [booking.pincode, ...(zone ? getZoneCoveragePincodes(zone) : [])];
  return findEligiblePartnersForBooking(booking, pincodes, { requireOnline: false });
}

// Who an admin can hand this booking to: partners who do every service in it and
// are free at that time. Same rules as automatic assignment (days off, clashing
// jobs, skill level, gender rule, suspensions) but from any area — reaching
// further than the system does is what assigning by hand is for.
router.get("/:id/free-partners", async (req, res) => {
  try {
    const bookingId = asSingleString(req.params.id);
    if (!bookingId || !mongoose.Types.ObjectId.isValid(bookingId)) {
      return fail(res, 400, "INVALID_ID", "Invalid booking id", null, { requestId: req.requestId });
    }
    const booking = await Booking.findById(bookingId).lean();
    if (!booking) {
      return fail(res, 404, "NOT_FOUND", "Booking not found", null, { requestId: req.requestId });
    }
    if (!ASSIGNABLE_STATES.includes(booking.status)) {
      return success(res, { assignable: false, teamSize: 1, partners: [] }, { requestId: req.requestId });
    }

    const {
      findEligiblePartnersForBooking,
      computeTeamPackForBooking,
      teamCoversCart,
      partnerFitsBin,
    } = require("../../../services/scheduling_service");
    const [anywhere, inArea, teamPack] = await Promise.all([
      findEligiblePartnersForBooking(booking, [], { requireOnline: false, anyArea: true }),
      partnersInArea(booking),
      computeTeamPackForBooking(booking),
    ]);
    const nearby = new Set(inArea.map((entry) => String(entry.partner._id)));
    const alreadyOnIt = new Set(
      [booking.partner, ...(booking.additionalPartners || [])].filter(Boolean).map(String)
    );

    const partners = anywhere
      .filter(
        (entry) =>
          !alreadyOnIt.has(String(entry.partner._id)) &&
          // A manual assignment sends ONE partner, so they must cover it all.
          teamCoversCart([entry], teamPack.requiredServiceIds) &&
          (teamPack.bins || []).every((bin) => partnerFitsBin(entry, bin)) &&
          // /assign refuses a partner at their job limit.
          !(entry.partner.activeJobs >= entry.partner.maxJobsLimit)
      )
      .map((entry) => ({
        id: String(entry.partner._id),
        name: entry.partner.name || "",
        phone: entry.partner.phone || "",
        rating: entry.partner.rating ?? null,
        inArea: nearby.has(String(entry.partner._id)),
        distanceKm: Number.isFinite(entry.distanceMeters)
          ? Math.round(entry.distanceMeters / 100) / 10
          : null,
      }))
      // Own area first, then nearest; unknown distance last.
      .sort(
        (a, b) =>
          Number(b.inArea) - Number(a.inArea) ||
          (a.distanceKm ?? Number.MAX_SAFE_INTEGER) - (b.distanceKm ?? Number.MAX_SAFE_INTEGER)
      );

    return success(
      res,
      { assignable: true, teamSize: teamPack.requiredCount || 1, partners },
      { requestId: req.requestId }
    );
  } catch (error) {
    return fail(res, 500, "FREE_PARTNERS_FAILED", "Unable to find free partners", error.message, {
      requestId: req.requestId,
    });
  }
});

router.get("/:id", async (req, res) => {
  try {
    const bookingId = asSingleString(req.params.id);
    if (!bookingId || !mongoose.Types.ObjectId.isValid(bookingId)) {
      return fail(res, 400, "INVALID_ID", "Invalid booking id", null, { requestId: req.requestId });
    }

    const [booking, timeline, assignments, refunds] = await Promise.all([
      Booking.findById(bookingId)
        .populate("user")
        .populate("partner")
        .populate("primaryService")
        .populate("assignmentAudit.selectedPartnerId", "name phone")
        .populate("assignmentAudit.candidates.partnerId", "name phone")
        .populate("partnerReports.partner", "name phone")
        .lean(),
      BookingTimeline.find({ bookingId }).sort({ createdAt: 1 }).lean(),
      BookingAssignment.find({ bookingId }).sort({ createdAt: -1 }).lean(),
      Refund.find({ bookingId }).sort({ createdAt: -1 }).lean(),
    ]);

    if (!booking) {
      return fail(res, 404, "NOT_FOUND", "Booking not found", null, { requestId: req.requestId });
    }

    // Partner selfie + at-door job selfie are private uploads — signed links.
    if (booking.partner?.selfieUrl) {
      booking.partner.selfieUrl = await getSensitiveFileUrl(booking.partner.selfieUrl);
    }
    if (booking.startSelfieUrl) {
      booking.startSelfieUrl = await getSensitiveFileUrl(booking.startSelfieUrl);
    }

    return success(
      res,
      {
        ...booking,
        timeline,
        assignments,
        refunds,
      },
      { requestId: req.requestId }
    );
  } catch (error) {
    return fail(res, 500, "BOOKING_FETCH_FAILED", "Unable to fetch booking", error.message, {
      requestId: req.requestId,
    });
  }
});

router.post("/:id/assign", audit("admin.bookings.assign"), async (req, res) => {
  try {
    const bookingId = asSingleString(req.params.id);
    const partnerId = String(req.body.partnerId || "");
    const reason = String(req.body.reason || "");

    if (!bookingId || !mongoose.Types.ObjectId.isValid(bookingId)) {
      return fail(res, 400, "INVALID_ID", "Invalid booking id", null, { requestId: req.requestId });
    }
    if (!partnerId || !mongoose.Types.ObjectId.isValid(partnerId)) {
      return fail(res, 400, "VALIDATION_ERROR", "Valid partnerId is required", null, {
        requestId: req.requestId,
      });
    }

    const [booking, partner] = await Promise.all([Booking.findById(bookingId), Partner.findById(partnerId)]);
    if (!booking) {
      return fail(res, 404, "NOT_FOUND", "Booking not found", null, { requestId: req.requestId });
    }
    if (!partner) {
      return fail(res, 404, "NOT_FOUND", "Partner not found", null, { requestId: req.requestId });
    }

    // Safeguard: partner must be active and approved
    const photoPolicy = await require("../../models/AdminSetting").findOne().select("partnerSelfieRequired").lean();
    if (photoPolicy?.partnerSelfieRequired && (!partner.selfieUrl?.trim() || partner.selfieVerificationStatus !== "APPROVED")) {
      return fail(res, 409, "SELFIE_REVIEW_REQUIRED", "This partner needs an approved selfie.", null, { requestId: req.requestId });
    }
    if (partner.approvalStatus !== "APPROVED" || partner.isBlocked) {
      return fail(res, 400, "PARTNER_NOT_ELIGIBLE", "Partner is not approved or is blocked", null, { requestId: req.requestId });
    }

    // Safeguard: no overloading — partner must be below job limit
    if (partner.activeJobs >= partner.maxJobsLimit) {
      return fail(res, 400, "PARTNER_OVERLOADED",
        `Partner already has ${partner.activeJobs}/${partner.maxJobsLimit} active jobs. Cannot assign more.`,
        null, { requestId: req.requestId });
    }

    // Safeguard: booking must be in an assignable state — never resurrect a
    // COMPLETED / CANCELLED / unpaid booking by assigning a partner to it.
    if (!ASSIGNABLE_STATES.includes(booking.status)) {
      return fail(res, 400, "NOT_ASSIGNABLE",
        `Booking in status "${booking.status}" cannot be assigned`, null, { requestId: req.requestId });
    }

    // Safeguard: can't assign to the partner who already holds the booking
    if (booking.partner && String(booking.partner) === String(partner._id)) {
      return fail(res, 400, "SAME_PARTNER", "Booking is already assigned to this partner", null, { requestId: req.requestId });
    }

    // Safeguard: the category's partner-gender rule (e.g. women only)
    const genderBlock = await partnerGenderBlockReason(booking, partner);
    if (genderBlock) {
      return fail(res, 400, "PARTNER_GENDER_MISMATCH", genderBlock, null, { requestId: req.requestId });
    }

    const dayOff = req.body.assignAnyway === true ? null : partnerDayOffReason(booking, partner);
    if (dayOff) {
      return fail(res, 409, "PARTNER_DAY_OFF", dayOff, null, { requestId: req.requestId });
    }

    const previousPartnerId = booking.partner;
    const previousAdditional = (booking.additionalPartners || []).map(String);

    // GUARDED atomic assignment (not a full-doc save): a concurrent transition
    // (cancel, partner accept, engine assign) must not be overwritten.
    //
    // assignedAt anchors the advance-ACK deadline cron for the NEW partner;
    // ackReceivedAt is reset so a previous partner's acknowledgement can't
    // satisfy the new one's ACK gate — previously a manually assigned partner
    // who ignored the job was never auto-reassigned. Manual assignment is
    // single-partner, so stale team state is cleared too.
    const assigned = await Booking.findOneAndUpdate(
      { _id: booking._id, status: { $in: ASSIGNABLE_STATES } },
      {
        $set: {
          partner: partner._id,
          status: "ASSIGNED",
          assignedAt: new Date(),
          ackReceivedAt: null,
          additionalPartners: [],
          teamAllocations: [],
          // New partner: seen signal + day-of checks start over.
          ...dutyStateReset(),
        },
        $push: {
          assignmentAudit: {
            stage: booking.assignmentStage || 1,
            event: "admin_manual_assign",
            selectedPartnerId: partner._id,
            notes: `Manually assigned by admin (${req.adminUser?.email || req.adminUser?.id})${reason ? `. Reason: ${reason}` : ""}`,
          },
        },
      },
      { new: true }
    );
    if (!assigned) {
      return fail(res, 409, "STATUS_CONFLICT", "Booking status changed concurrently — refresh and try again", null, { requestId: req.requestId });
    }

    // activeJobs / busySlots are derived from committed bookings — recompute them
    // for every affected partner instead of hand-incrementing (which drifts).
    try {
      const { syncPartnerOperationalState } = require("../../../services/scheduling_service");
      for (const pid of new Set([String(previousPartnerId || ""), ...previousAdditional].filter(Boolean))) {
        if (pid !== String(partner._id)) await syncPartnerOperationalState(pid);
      }
      await syncPartnerOperationalState(partner._id);
    } catch (syncErr) {
      console.error("assign syncPartnerOperationalState error:", syncErr.message);
    }

    await Promise.all([
      BookingAssignment.create({
        bookingId,
        partnerId,
        assignedByAdminId: req.adminUser.id,
        reason,
      }),
      BookingTimeline.create({
        bookingId,
        eventType: "ASSIGNED",
        payload: JSON.stringify({ partnerId, adminId: req.adminUser.id, reason }),
        createdByAdminId: req.adminUser.id,
      }),
    ]);

    // Displaced partner must learn the job is no longer theirs.
    if (previousPartnerId && String(previousPartnerId) !== String(partner._id)) {
      await notifyPartnerOfRemoval(previousPartnerId, bookingId, reason);
    }
    for (const pid of previousAdditional) {
      await notifyPartnerOfRemoval(pid, bookingId, reason);
    }

    // Customer sees the assignment immediately instead of a stale SEARCHING /
    // NO_PARTNER_AVAILABLE screen.
    if (global.io) {
      global.io.to(`user_${assigned.user}`).emit("booking_update", {
        bookingId: String(assigned._id),
        status: "ASSIGNED",
      });
    }

    // Notify the assigned partner in real time + push. The old handler emitted
    // nothing, so manually-assigned partners only saw the job on a manual refresh.
    await notifyPartnerOfAssignment(assigned, partner);

    return success(res, assigned, { requestId: req.requestId });
  } catch (error) {
    return fail(res, 500, "BOOKING_ASSIGN_FAILED", "Unable to assign booking", error.message, {
      requestId: req.requestId,
    });
  }
});

// POST /:id/reassign — force-reassign a booking to a different partner, with full safeguards
router.post("/:id/reassign", audit("admin.bookings.reassign"), async (req, res) => {
  try {
    const bookingId = asSingleString(req.params.id);
    const partnerId = String(req.body.partnerId || "");
    const reason = String(req.body.reason || "").trim();

    if (!bookingId || !mongoose.Types.ObjectId.isValid(bookingId)) {
      return fail(res, 400, "INVALID_ID", "Invalid booking id", null, { requestId: req.requestId });
    }
    if (!partnerId || !mongoose.Types.ObjectId.isValid(partnerId)) {
      return fail(res, 400, "VALIDATION_ERROR", "Valid partnerId is required", null, { requestId: req.requestId });
    }
    if (!reason || reason.length < 3) {
      return fail(res, 400, "VALIDATION_ERROR", "reason must be at least 3 characters", null, { requestId: req.requestId });
    }

    const [booking, newPartner] = await Promise.all([
      Booking.findById(bookingId),
      Partner.findById(partnerId),
    ]);

    if (!booking) return fail(res, 404, "NOT_FOUND", "Booking not found", null, { requestId: req.requestId });
    if (!newPartner) return fail(res, 404, "NOT_FOUND", "Partner not found", null, { requestId: req.requestId });

    // Safeguard: partner must be active and approved
    const photoPolicy = await require("../../models/AdminSetting").findOne().select("partnerSelfieRequired").lean();
    if (photoPolicy?.partnerSelfieRequired && (!newPartner.selfieUrl?.trim() || newPartner.selfieVerificationStatus !== "APPROVED")) {
      return fail(res, 409, "SELFIE_REVIEW_REQUIRED", "This partner needs an approved selfie.", null, { requestId: req.requestId });
    }
    if (newPartner.approvalStatus !== "APPROVED" || newPartner.isBlocked) {
      return fail(res, 400, "PARTNER_NOT_ELIGIBLE", "Partner is not approved or is blocked", null, { requestId: req.requestId });
    }

    // Safeguard: no overloading — partner must be below job limit
    if (newPartner.activeJobs >= newPartner.maxJobsLimit) {
      return fail(res, 400, "PARTNER_OVERLOADED",
        `Partner already has ${newPartner.activeJobs}/${newPartner.maxJobsLimit} active jobs. Cannot assign more.`,
        null, { requestId: req.requestId });
    }

    // Safeguard: booking must be in a reassignable state
    if (!ASSIGNABLE_STATES.includes(booking.status)) {
      return fail(res, 400, "NOT_REASSIGNABLE",
        `Booking in status "${booking.status}" cannot be reassigned`, null, { requestId: req.requestId });
    }

    // Safeguard: can't reassign to the same partner
    if (booking.partner && String(booking.partner) === String(newPartner._id)) {
      return fail(res, 400, "SAME_PARTNER", "Booking is already assigned to this partner", null, { requestId: req.requestId });
    }

    // Safeguard: the category's partner-gender rule (e.g. women only)
    const genderBlock = await partnerGenderBlockReason(booking, newPartner);
    if (genderBlock) {
      return fail(res, 400, "PARTNER_GENDER_MISMATCH", genderBlock, null, { requestId: req.requestId });
    }

    const dayOff = req.body.assignAnyway === true ? null : partnerDayOffReason(booking, newPartner);
    if (dayOff) {
      return fail(res, 409, "PARTNER_DAY_OFF", dayOff, null, { requestId: req.requestId });
    }

    const oldPartnerId = booking.partner;
    const oldAdditional = (booking.additionalPartners || []).map(String);

    // GUARDED atomic reassignment — same shape as /assign. The old partner
    // goes onto rejectedPartners so the auto-engine can never hand this
    // booking back to them; assignedAt/ackReceivedAt give the NEW partner a
    // fresh ACK window; stale team state is cleared.
    const reassigned = await Booking.findOneAndUpdate(
      { _id: booking._id, status: { $in: ASSIGNABLE_STATES } },
      {
        $set: {
          partner: newPartner._id,
          status: "ASSIGNED",
          assignedAt: new Date(),
          ackReceivedAt: null,
          additionalPartners: [],
          teamAllocations: [],
          // New partner: seen signal + day-of checks start over.
          ...dutyStateReset(),
        },
        ...(oldPartnerId ? { $addToSet: { rejectedPartners: oldPartnerId } } : {}),
        $push: {
          assignmentAudit: {
            stage: booking.assignmentStage || 1,
            event: "admin_force_reassign",
            selectedPartnerId: newPartner._id,
            notes: `Force-reassigned by admin (${req.adminUser?.email || req.adminUser?.id}). Reason: ${reason}`,
          },
        },
      },
      { new: true }
    );
    if (!reassigned) {
      return fail(res, 409, "STATUS_CONFLICT", "Booking status changed concurrently — refresh and try again", null, { requestId: req.requestId });
    }

    // Recompute activeJobs/busySlots from committed bookings for everyone
    // touched — the old raw $inc could drive activeJobs negative for a partner
    // who had never accepted, permanently skewing their load score.
    try {
      const { syncPartnerOperationalState } = require("../../../services/scheduling_service");
      for (const pid of new Set([String(oldPartnerId || ""), ...oldAdditional].filter(Boolean))) {
        await syncPartnerOperationalState(pid);
      }
      await syncPartnerOperationalState(newPartner._id);
    } catch (syncErr) {
      console.error("reassign syncPartnerOperationalState error:", syncErr.message);
    }
    await Partner.updateOne({ _id: newPartner._id }, { $set: { lastAssignedAt: new Date() } });

    // Persist in BookingAssignment + Timeline
    await Promise.all([
      BookingAssignment.create({
        bookingId,
        partnerId,
        assignedByAdminId: req.adminUser.id,
        reason: `REASSIGN: ${reason}`,
      }),
      BookingTimeline.create({
        bookingId,
        eventType: "REASSIGNED",
        payload: JSON.stringify({
          oldPartnerId: oldPartnerId || null,
          newPartnerId: partnerId,
          adminId: req.adminUser.id,
          reason,
        }),
        createdByAdminId: req.adminUser.id,
      }),
    ]);

    // The DISPLACED partner must learn the job is gone — previously only the
    // new partner was notified, so the old one's app kept showing the job and
    // they could still show up at the customer's door.
    if (oldPartnerId) await notifyPartnerOfRemoval(oldPartnerId, bookingId, reason);
    for (const pid of oldAdditional) {
      await notifyPartnerOfRemoval(pid, bookingId, reason);
    }

    if (global.io) {
      global.io.to(`user_${reassigned.user}`).emit("booking_update", {
        bookingId: String(reassigned._id),
        status: "ASSIGNED",
      });
    }

    // Notify the new partner — uses the events the partner app actually listens
    // for (jobAssigned / job_assigned), with a full job payload + push. The old
    // "booking_assigned" event was never handled by the app, so reassigned
    // partners were never alerted in real time.
    await notifyPartnerOfAssignment(reassigned, newPartner);

    return success(res, {
      bookingId: reassigned._id,
      status: reassigned.status,
      newPartnerId: newPartner._id,
      newPartnerName: newPartner.name,
    }, { requestId: req.requestId });
  } catch (error) {
    return fail(res, 500, "BOOKING_REASSIGN_FAILED", "Unable to reassign booking", error.message, { requestId: req.requestId });
  }
});

router.post("/:id/cancel", audit("admin.bookings.cancel"), async (req, res) => {
  try {
    const bookingId = asSingleString(req.params.id);
    const reason = String(req.body.reason || "");
    if (!bookingId || !mongoose.Types.ObjectId.isValid(bookingId)) {
      return fail(res, 400, "INVALID_ID", "Invalid booking id", null, { requestId: req.requestId });
    }
    if (!reason || reason.length < 3) {
      return fail(res, 400, "VALIDATION_ERROR", "reason must be at least 3 characters", null, {
        requestId: req.requestId,
      });
    }

    // Guard against re-transitioning a terminal booking — a COMPLETED job must not be
    // flipped to CANCELLED (it corrupts reporting and implies a refund on delivered work).
    // cancelledBy/cancelledAt/cancelReason are recorded so the cancel is attributable —
    // previously this route set the status only. Body `refund: false` skips
    // recording the refund owed (e.g. the customer was at fault).
    const booking = await Booking.findOneAndUpdate(
      { _id: bookingId, status: { $nin: ["CANCELLED", "COMPLETED"] } },
      adminCancelUpdate(reason, req.body.refund !== false),
      { new: true }
    ).lean();
    if (!booking) {
      const exists = await Booking.exists({ _id: bookingId });
      if (!exists) {
        return fail(res, 404, "NOT_FOUND", "Booking not found", null, { requestId: req.requestId });
      }
      return fail(res, 409, "ALREADY_TERMINAL", "Booking is already completed or cancelled", null, { requestId: req.requestId });
    }

    // Full cleanup — previously this "soft" cancel released nothing: the slot's
    // reserved capacity stayed consumed FOREVER (no other path releases a
    // cancelled booking's lock), the ACK timer could still fire, the partner's
    // calendar stayed blocked, and neither side was told.
    try {
      const { releaseSlotCapacityByBookingId } = require("../../../services/slotCapacity.service");
      await releaseSlotCapacityByBookingId(booking._id, { releaseReason: "admin_cancel" });
    } catch (_) { /* non-fatal */ }
    try {
      const { cancelAckTimeout } = require("../../../services/ackTimeout.service");
      await cancelAckTimeout(bookingId);
    } catch (_) { /* non-fatal */ }
    try {
      const { syncPartnerOperationalState } = require("../../../services/scheduling_service");
      for (const pid of [booking.partner, ...(booking.additionalPartners || [])].filter(Boolean)) {
        await syncPartnerOperationalState(pid);
      }
    } catch (syncErr) {
      console.error("cancel syncPartnerOperationalState error:", syncErr.message);
    }

    if (global.io) {
      global.io.to(`user_${booking.user}`).emit("booking_update", {
        bookingId: String(booking._id),
        status: "CANCELLED",
        cancelledBy: "admin",
        cancelReason: reason,
        refundAmount: booking.refundAmount || 0,
      });
    }
    // The socket only reaches an open app; push the rest. Only for a booking the
    // customer paid for — an unpaid one is hidden from their list.
    if (booking.payment?.status === "PAID") {
      try {
        const { notifyCustomerOfBookingStatus } = require("../../../services/pushNotification.service");
        notifyCustomerOfBookingStatus(booking.user, "CANCELLED", booking._id, {
          refundAmount: booking.refundAmount,
        });
      } catch { /* non-fatal */ }
    }
    for (const pid of [booking.partner, ...(booking.additionalPartners || [])].filter(Boolean)) {
      await notifyPartnerOfRemoval(pid, bookingId, reason);
    }

    await BookingTimeline.create({
      bookingId,
      eventType: "CANCELLED",
      payload: JSON.stringify({
        reason,
        adminId: req.adminUser.id,
        refundAmount: booking.refundAmount || 0,
        refundStatus: booking.refundStatus,
      }),
      createdByAdminId: req.adminUser.id,
    });

    return success(res, booking, { requestId: req.requestId });
  } catch (error) {
    return fail(res, 500, "BOOKING_CANCEL_FAILED", "Unable to cancel booking", error.message, {
      requestId: req.requestId,
    });
  }
});

// POST /:id/force-cancel — admin hard-cancel from any non-terminal status
// Distinct from /:id/cancel (which is a soft cancel that doesn't free the
// partner or emit sockets). Force-cancel handles partner release, socket
// notifications, and ack-timeout cleanup in one shot.
router.post("/:id/force-cancel", audit("admin.bookings.force_cancel"), async (req, res) => {
  try {
    const bookingId = asSingleString(req.params.id);
    const reason = String(req.body.reason || "").trim();

    if (!bookingId || !mongoose.Types.ObjectId.isValid(bookingId)) {
      return fail(res, 400, "INVALID_ID", "Invalid booking id", null, { requestId: req.requestId });
    }
    if (!reason || reason.length < 3) {
      return fail(res, 400, "VALIDATION_ERROR", "reason must be at least 3 characters", null, { requestId: req.requestId });
    }

    const booking = await Booking.findById(bookingId);
    if (!booking) {
      return fail(res, 404, "NOT_FOUND", "Booking not found", null, { requestId: req.requestId });
    }

    if (booking.status === "CANCELLED") {
      return fail(res, 409, "ALREADY_CANCELLED", "Booking is already cancelled", null, { requestId: req.requestId });
    }
    if (booking.status === "COMPLETED") {
      return fail(res, 409, "ALREADY_COMPLETED", "Completed bookings cannot be force-cancelled", null, { requestId: req.requestId });
    }

    const assignedPartnerId = booking.partner;

    // Atomically flip to CANCELLED so concurrent requests are safe. Body
    // `refund: false` skips recording the refund owed.
    const updated = await Booking.findOneAndUpdate(
      { _id: bookingId, status: { $nin: ["CANCELLED", "COMPLETED"] } },
      adminCancelUpdate(reason, req.body.refund !== false),
      { new: true }
    );

    if (!updated) {
      // Race: another request already cancelled or completed it
      return fail(res, 409, "STATUS_CONFLICT", "Booking status changed concurrently — refresh and try again", null, { requestId: req.requestId });
    }

    // Release every attached partner's calendar — recomputed from committed
    // bookings (the old raw $inc could drive activeJobs negative for a partner
    // who had never accepted).
    const teamPartnerIds = [assignedPartnerId, ...(booking.additionalPartners || [])].filter(Boolean);
    try {
      const { syncPartnerOperationalState } = require("../../../services/scheduling_service");
      for (const pid of teamPartnerIds) {
        await syncPartnerOperationalState(pid);
      }
    } catch (syncErr) {
      console.error("force-cancel syncPartnerOperationalState error:", syncErr.message);
    }

    // Cancel any pending ACK timeout so it doesn't fire after cancellation
    try {
      const { cancelAckTimeout } = require("../../../services/ackTimeout.service");
      await cancelAckTimeout(bookingId);
    } catch (_) { /* non-fatal */ }

    // Release slot capacity if still held
    try {
      const { releaseSlotCapacityByBookingId } = require("../../../services/slotCapacity.service");
      await releaseSlotCapacityByBookingId(booking._id, { releaseReason: "admin_force_cancel" });
    } catch (_) { /* non-fatal */ }

    // Notify customer and the whole partner team (socket + push).
    if (global.io) {
      global.io.to(`user_${updated.user}`).emit("booking_update", {
        bookingId: updated._id.toString(),
        status: "CANCELLED",
        cancelReason: reason,
        refundAmount: updated.refundAmount || 0,
      });
    }
    if (updated.payment?.status === "PAID") {
      try {
        const { notifyCustomerOfBookingStatus } = require("../../../services/pushNotification.service");
        notifyCustomerOfBookingStatus(updated.user, "CANCELLED", updated._id, {
          refundAmount: updated.refundAmount,
        });
      } catch { /* non-fatal */ }
    }
    for (const pid of teamPartnerIds) {
      await notifyPartnerOfRemoval(pid, bookingId, reason);
    }

    await BookingTimeline.create({
      bookingId,
      eventType: "FORCE_CANCELLED",
      payload: JSON.stringify({
        reason,
        adminId: req.adminUser.id,
        adminEmail: req.adminUser.email,
        refundAmount: updated.refundAmount || 0,
        refundStatus: updated.refundStatus,
      }),
      createdByAdminId: req.adminUser.id,
    });

    return success(
      res,
      {
        bookingId: updated._id,
        status: "CANCELLED",
        refundAmount: updated.refundAmount || 0,
        refundedAmount: updated.refundedAmount || 0,
        refundStatus: updated.refundStatus,
      },
      { requestId: req.requestId }
    );
  } catch (error) {
    return fail(res, 500, "BOOKING_FORCE_CANCEL_FAILED", "Unable to force-cancel booking", error.message, { requestId: req.requestId });
  }
});

// POST /:id/refund — route registered at the top of this file (payments.refund).
// The amount is added to what the booking owes its customer, never past what
// they actually paid (admin/services/refund.service.js).
async function requestRefund(req, res) {
  try {
    const bookingId = asSingleString(req.params.id);
    const amountInr = decimalInput(req.body.amountInr);
    const reason = String(req.body.reason || "").trim();

    if (!bookingId || !mongoose.Types.ObjectId.isValid(bookingId)) {
      return fail(res, 400, "INVALID_ID", "Invalid booking id", null, { requestId: req.requestId });
    }
    if (!Number.isFinite(amountInr) || amountInr < 1 || reason.length < 3) {
      return fail(res, 400, "VALIDATION_ERROR", "amountInr and reason are required", null, {
        requestId: req.requestId,
      });
    }

    const result = await recordRefundOwed({
      bookingId, amountInr, reason, adminId: req.adminUser.id,
      expectedRefundTotalInr: req.body.expectedRefundTotalInr,
    });
    if (result.error) {
      return fail(res, result.error.status, result.error.code, result.error.message, null, {
        requestId: req.requestId,
      });
    }

    return success(res, result.refund, { requestId: req.requestId });
  } catch (error) {
    return fail(res, 500, "BOOKING_REFUND_FAILED", "Unable to request refund", error.message, {
      requestId: req.requestId,
    });
  }
}

// POST /:id/refund/:refundId/complete — mark a requested refund as actually paid out.
// This is the previously-missing reconciliation step: it transitions the Refund doc
// REQUESTED → COMPLETED AND syncs the booking's refundStatus → PROCESSED, so the two
// systems agree on whether the customer's money was returned.
// Route registered at the top of this file (payments.refund). The admin panel
// settles refunds per booking (Payments → Customer Refunds); this settles the
// same way, starting from one refund record.
async function completeRefund(req, res) {
  try {
    const bookingId = asSingleString(req.params.id);
    const refundId = asSingleString(req.params.refundId);
    if (!bookingId || !mongoose.Types.ObjectId.isValid(bookingId) ||
        !refundId || !mongoose.Types.ObjectId.isValid(refundId)) {
      return fail(res, 400, "INVALID_ID", "Invalid id", null, { requestId: req.requestId });
    }

    // Idempotent: only a still-REQUESTED refund can be completed.
    const refund = await Refund.findOneAndUpdate(
      { _id: refundId, bookingId, status: "REQUESTED" },
      { $set: { status: "COMPLETED", processedAt: new Date() } },
      { new: true }
    );
    if (!refund) {
      const exists = await Refund.exists({ _id: refundId, bookingId });
      if (!exists) return fail(res, 404, "NOT_FOUND", "Refund not found", null, { requestId: req.requestId });
      return fail(res, 409, "ALREADY_PROCESSED", "Refund already processed", null, { requestId: req.requestId });
    }

    // Settles whatever the booking still owes and writes the timeline entry.
    // Null = the booking has nothing pending (a refund record from before
    // refunds were tracked on the booking) — only this record is closed.
    const settled = await settleRefund({ bookingId, adminId: req.adminUser.id });
    if (!settled) {
      await BookingTimeline.create({
        bookingId,
        eventType: "REFUND_COMPLETED",
        payload: JSON.stringify({ refundId: refund._id, amountInr: refund.amountInr }),
        createdByAdminId: req.adminUser.id,
      });
    }

    return success(res, refund, { requestId: req.requestId });
  } catch (error) {
    return fail(res, 500, "REFUND_COMPLETE_FAILED", "Unable to complete refund", error.message, {
      requestId: req.requestId,
    });
  }
}

// POST /:id/request-reschedule — admin manually flags a booking for rescheduling
// POST /:id/reset-start-code — support unlocks a booking after 5 wrong start
// codes (it would also unlock by itself 30 minutes after the lock).
router.post("/:id/reset-start-code", audit("admin.bookings.reset_start_code"), async (req, res) => {
  try {
    const bookingId = asSingleString(req.params.id);
    if (!bookingId || !mongoose.Types.ObjectId.isValid(bookingId)) {
      return fail(res, 400, "INVALID_ID", "Invalid booking id", null, { requestId: req.requestId });
    }

    const updated = await Booking.findOneAndUpdate(
      { _id: bookingId },
      { $set: { startCodeAttempts: 0, startCodeLockedAt: null } },
      { new: true }
    )
      .select("_id status startCodeAttempts startCodeLockedAt")
      .lean();
    if (!updated) {
      return fail(res, 404, "NOT_FOUND", "Booking not found", null, { requestId: req.requestId });
    }

    await BookingTimeline.create({
      bookingId,
      eventType: "START_CODE_RESET",
      payload: JSON.stringify({ adminId: req.adminUser?.id }),
      createdByAdminId: req.adminUser?.id,
    });

    return success(res, updated, { requestId: req.requestId });
  } catch (error) {
    return fail(res, 500, "START_CODE_RESET_FAILED", "Unable to reset the start code", error.message, {
      requestId: req.requestId,
    });
  }
});

router.post("/:id/request-reschedule", audit("admin.bookings.request_reschedule"), async (req, res) => {
  try {
    const bookingId = asSingleString(req.params.id);
    if (!bookingId || !mongoose.Types.ObjectId.isValid(bookingId)) {
      return fail(res, 400, "INVALID_ID", "Invalid booking id", null, { requestId: req.requestId });
    }

    const VALID_REASONS = [
      "Due to an unforeseen emergency with your assigned professional",
      "Due to a scheduling conflict on our end",
      "Due to adverse weather conditions in your area",
      "Due to a technical issue with our operations",
      "Due to high service demand in your area",
    ];

    const reason = String(req.body.reason || "").trim();
    if (!VALID_REASONS.includes(reason)) {
      return fail(res, 400, "INVALID_REASON", "Please select a valid reason", null, { requestId: req.requestId });
    }

    const booking = await Booking.findById(bookingId);
    if (!booking) {
      return fail(res, 404, "NOT_FOUND", "Booking not found", null, { requestId: req.requestId });
    }

    const ELIGIBLE = ["PARTNER_ACCEPTED", "ON_THE_WAY", "ARRIVED", "ASSIGNED", "CONFIRMED", "SEARCHING"];
    if (!ELIGIBLE.includes(booking.status)) {
      return fail(res, 400, "NOT_ELIGIBLE",
        `Cannot request reschedule for a booking in "${booking.status}" status`, null, { requestId: req.requestId });
    }

    booking.status = "NEEDS_RESCHEDULING";
    booking.rescheduleReason = reason;
    booking.rescheduleRequestedAt = new Date();
    await booking.save();

    // Notify customer
    if (global.io) {
      global.io.to(`user_${booking.user}`).emit("booking_update", {
        bookingId: booking._id.toString(),
        status: "NEEDS_RESCHEDULING",
        rescheduleReason: reason,
      });
    }

    const { notifyCustomerOfBookingStatus } = require("../../../services/pushNotification.service");
    notifyCustomerOfBookingStatus(booking.user, "NEEDS_RESCHEDULING", booking._id);

    await BookingTimeline.create({
      bookingId,
      eventType: "RESCHEDULE_REQUESTED",
      payload: JSON.stringify({ reason, adminId: req.adminUser.id }),
      createdByAdminId: req.adminUser.id,
    });

    return success(res, { bookingId: booking._id, status: "NEEDS_RESCHEDULING" }, { requestId: req.requestId });
  } catch (error) {
    return fail(res, 500, "RESCHEDULE_REQUEST_FAILED", "Unable to request reschedule", error.message, { requestId: req.requestId });
  }
});

module.exports = router;

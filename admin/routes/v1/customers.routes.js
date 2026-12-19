const express = require("express");
const mongoose = require("mongoose");
const User = require("../../../models/User");
const Booking = require("../../../models/Booking");
const authenticateAdmin = require("../../middleware/authenticateAdmin");
const authorize = require("../../middleware/authorize");
const audit = require("../../middleware/audit");
const { PERMISSIONS } = require("../../constants/permissions");
const { asSingleString, getPagination, escapeRegex } = require("../../utils/common");
const { success, fail } = require("../../utils/response");
const { signStartSelfies } = require("../../../utils/sensitiveFileUrl");
const UserWalletTransaction = require("../../../models/UserWalletTransaction");
const { getWalletSummary, adjustCredits, grantCreditsToAllCustomers } = require("../../../services/userWallet.service");

const MAX_CREDIT_PER_ENTRY = 500;

const router = express.Router();

router.use(authenticateAdmin, authorize(PERMISSIONS.CUSTOMERS_MANAGE));

router.get("/", async (req, res) => {
  try {
    const q = String(asSingleString(req.query.q) || "").trim();
    const { page, pageSize, skip, limit } = getPagination(req);

    const qSafe = escapeRegex(q);
    const where = q
      ? {
          $or: [
            { name: { $regex: qSafe, $options: "i" } },
            { phone: { $regex: qSafe, $options: "i" } },
            { email: { $regex: qSafe, $options: "i" } },
          ],
        }
      : {};

    const status = asSingleString(req.query.status);
    if (status === "ACTIVE") where.status = { $in: ["ACTIVE", null] };
    else if (status === "BLOCKED") where.status = status;
    else if (status) return fail(res, 400, "VALIDATION_ERROR", "Invalid customer status");
    if (status) where.isDeleted = { $ne: true };
    const direction = req.query.sort === "oldest" ? 1 : -1;
    const [customers, total] = await Promise.all([
      User.find(where).sort({ createdAt: direction, _id: direction }).skip(skip).limit(limit).lean(),
      User.countDocuments(where),
    ]);

    const userIds = customers.map((c) => c._id);
    const spendRows = await Booking.aggregate([
      { $match: { user: { $in: userIds }, "payment.status": "PAID" } },
      { $group: { _id: "$user", totalBookings: { $sum: 1 }, totalSpent: { $sum: "$totalAmount" } } },
    ]);
    const spendMap = new Map(spendRows.map((s) => [String(s._id), s]));

    const data = customers.map((customer) => {
      const spend = spendMap.get(String(customer._id));
      return {
        id: String(customer._id),
        name: customer.name,
        phone: customer.phone,
        email: customer.email,
        status: customer.status || "ACTIVE",
        isDeleted: Boolean(customer.isDeleted),
        totalBookings: spend?.totalBookings || 0,
        totalSpent: spend?.totalSpent || 0,
        createdAt: customer.createdAt,
      };
    });

    return success(res, data, { requestId: req.requestId, pagination: { page, pageSize, total } });
  } catch (error) {
    return fail(res, 500, "CUSTOMERS_LIST_FAILED", "Unable to fetch customers", error.message, {
      requestId: req.requestId,
    });
  }
});

router.get("/:id", async (req, res) => {
  try {
    const customerId = asSingleString(req.params.id);
    if (!customerId || !mongoose.Types.ObjectId.isValid(customerId)) {
      return fail(res, 400, "INVALID_ID", "Invalid customer id", null, { requestId: req.requestId });
    }

    const profile = User.findById(customerId);
    const visits = Booking.find({ user: customerId }).sort({ createdAt: -1, _id: -1 }).limit(50);
    const summary = req.query.view === "summary";
    if (summary) {
      profile.select("name phone email status isDeleted createdAt");
      visits.select("bookingNumber scheduledDate services.name status totalAmount");
    }
    const [customer, bookings] = await Promise.all([profile.lean(), visits.lean()]);

    if (!customer) {
      return fail(res, 404, "NOT_FOUND", "Customer not found", null, { requestId: req.requestId });
    }

    // Job-spot selfies are private uploads — signed links only.
    if (!summary) await signStartSelfies(bookings);

    return success(
      res,
      {
        ...customer,
        id: String(customer._id),
        bookings,
      },
      { requestId: req.requestId }
    );
  } catch (error) {
    return fail(res, 500, "CUSTOMER_FETCH_FAILED", "Unable to fetch customer", error.message, {
      requestId: req.requestId,
    });
  }
});

// A customer's credits, with the admin notes.
async function walletView(userId) {
  const { balance } = await getWalletSummary(userId);
  const transactions = await UserWalletTransaction.find({ userId })
    .sort({ createdAt: -1, _id: -1 })
    .limit(50)
    .select("amount type reason description createdAt")
    .lean();
  return { balance, maxPerEntry: MAX_CREDIT_PER_ENTRY, transactions };
}

// Credits for every active customer at once. `campaignId` (made by the admin
// screen when the form opens) makes a double click or retry harmless.
router.post(
  "/wallet/grant-all",
  audit("admin.customers.wallet.grantAll"),
  authorize(PERMISSIONS.WALLET_ADJUST),
  async (req, res) => {
    const invalid = (message) =>
      fail(res, 400, "VALIDATION_ERROR", message, null, { requestId: req.requestId });
    try {
      const amount = Number(req.body?.amount);
      const note = String(req.body?.note || "").trim().slice(0, 200);
      const campaignId = String(req.body?.campaignId || "").trim().slice(0, 64);
      if (!Number.isInteger(amount) || amount < 1 || amount > MAX_CREDIT_PER_ENTRY) {
        return invalid(`Enter a whole amount from ₹1 to ₹${MAX_CREDIT_PER_ENTRY}`);
      }
      if (note.length < 3) return invalid("Enter a reason");
      if (campaignId.length < 8) return invalid("campaignId is required");

      const result = await grantCreditsToAllCustomers({ amount, note, campaignId });
      return success(res, result, { requestId: req.requestId });
    } catch (error) {
      return fail(res, 500, "CUSTOMER_WALLET_FAILED", "Unable to give credits", error.message, {
        requestId: req.requestId,
      });
    }
  }
);

router.get("/:id/wallet", authorize(PERMISSIONS.WALLET_ADJUST), async (req, res) => {
  try {
    const customerId = asSingleString(req.params.id);
    if (!customerId || !mongoose.Types.ObjectId.isValid(customerId)) {
      return fail(res, 400, "INVALID_ID", "Invalid customer id", null, { requestId: req.requestId });
    }
    if (!(await User.exists({ _id: customerId }))) {
      return fail(res, 404, "NOT_FOUND", "Customer not found", null, { requestId: req.requestId });
    }
    return success(res, await walletView(customerId), { requestId: req.requestId });
  } catch (error) {
    return fail(res, 500, "CUSTOMER_WALLET_FAILED", "Unable to fetch credits", error.message, {
      requestId: req.requestId,
    });
  }
});

router.post(
  "/:id/wallet",
  audit("admin.customers.wallet"),
  authorize(PERMISSIONS.WALLET_ADJUST),
  async (req, res) => {
    const invalid = (message) =>
      fail(res, 400, "VALIDATION_ERROR", message, null, { requestId: req.requestId });
    try {
      const customerId = asSingleString(req.params.id);
      if (!customerId || !mongoose.Types.ObjectId.isValid(customerId)) {
        return fail(res, 400, "INVALID_ID", "Invalid customer id", null, { requestId: req.requestId });
      }
      const direction = req.body?.direction;
      const amount = Number(req.body?.amount);
      const note = String(req.body?.note || "").trim().slice(0, 200);
      if (!["add", "remove"].includes(direction)) return invalid("direction must be add or remove");
      if (!Number.isInteger(amount) || amount < 1 || amount > MAX_CREDIT_PER_ENTRY) {
        return invalid(`Enter a whole amount from ₹1 to ₹${MAX_CREDIT_PER_ENTRY}`);
      }
      if (note.length < 3) return invalid("Enter a reason");
      if (!(await User.exists({ _id: customerId }))) {
        return fail(res, 404, "NOT_FOUND", "Customer not found", null, { requestId: req.requestId });
      }

      await adjustCredits({ userId: customerId, direction, amount, note });
      return success(res, await walletView(customerId), { requestId: req.requestId });
    } catch (error) {
      if (error.statusCode === 400) return invalid(error.message);
      if (error.code === "DUPLICATE_ADJUSTMENT") {
        return fail(res, 409, error.code, error.message, null, { requestId: req.requestId });
      }
      return fail(res, 500, "CUSTOMER_WALLET_FAILED", "Unable to update credits", error.message, {
        requestId: req.requestId,
      });
    }
  }
);

router.patch("/:id/status", audit("admin.customers.status"), async (req, res) => {
  try {
    const customerId = asSingleString(req.params.id);
    const status = String(req.body.status || "").toUpperCase();
    if (!customerId || !mongoose.Types.ObjectId.isValid(customerId)) {
      return fail(res, 400, "INVALID_ID", "Invalid customer id", null, { requestId: req.requestId });
    }
    if (!["ACTIVE", "BLOCKED"].includes(status)) {
      return fail(res, 400, "VALIDATION_ERROR", "status must be ACTIVE or BLOCKED", null, {
        requestId: req.requestId,
      });
    }

    const updated = await User.findByIdAndUpdate(customerId, { $set: { status } }, { new: true }).lean();
    if (!updated) {
      return fail(res, 404, "NOT_FOUND", "Customer not found", null, { requestId: req.requestId });
    }

    // A blocked customer's open connection stops receiving live booking
    // updates (partner location, contact details) now.
    if (status === "BLOCKED") {
      const { disconnectUserSockets } = require("../../../utils/tokenRevocation");
      disconnectUserSockets(customerId);
    }

    return success(res, updated, { requestId: req.requestId });
  } catch (error) {
    return fail(res, 500, "CUSTOMER_STATUS_FAILED", "Unable to update customer status", error.message, {
      requestId: req.requestId,
    });
  }
});

module.exports = router;

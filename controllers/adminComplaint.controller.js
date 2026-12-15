const { asSingleString, escapeRegex } = require("../admin/utils/common");
const { decimalInput } = require("../admin/utils/decimalInput");
const Complaint = require("../models/Complaint");
const ComplaintTimeline = require("../models/ComplaintTimeline");
const Booking = require("../models/Booking");
const User = require("../models/User");
const { emitComplaintStatusUpdate } = require("../socket/emitters");
const { sendPushNotification } = require("../services/pushNotification.service");
const { recordRefundOwed } = require("../admin/services/refund.service");

const orderSummary = {
  path: "orderId",
  select: "bookingNumber scheduledDate status totalAmount primaryService services.name serviceCategory serviceSubCategory",
  populate: { path: "primaryService", select: "name" },
};

function serviceLabel(order) {
  return order?.primaryService?.name || order?.services?.[0]?.name ||
    order?.serviceSubCategory || order?.serviceCategory || "-";
}

/**
 * Get all complaints for admin
 */
const getAllComplaints = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 10));
    const direction = req.query.sort === "oldest" ? 1 : -1;
    const status = asSingleString(req.query.status);
    const issueType = asSingleString(req.query.issueType);
    const query = {};
    if (status) query.status = status;
    if (issueType) query.issueType = issueType;

    // Search the full queue before counting and paging, including references
    // stored on related records. Only select IDs for the matching records.
    const term = (asSingleString(req.query.q) || "").trim();
    if (term) {
      const text = new RegExp(escapeRegex(term), "i");
      const [people, services] = await Promise.all([
        User.distinct("_id", { $or: [{ name: text }, { phone: text }] }),
        require("../models/service.model").distinct("_id", { name: text }),
      ]);
      const orders = await Booking.distinct("_id", {
        $or: [{ bookingNumber: term.toUpperCase() }, { primaryService: { $in: services } },
          { "services.name": text }, { serviceCategory: text }],
      });
      query.$or = [
        { userId: { $in: people } }, { orderId: { $in: orders } },
        { description: text }, { issueType: new RegExp(escapeRegex(term.replace(/\s+/g, "_")), "i") },
      ];
      if (/^[a-f\d]{24}$/i.test(term)) query.$or.push({ _id: term }, { orderId: term });
    }

    const complaints = await Complaint.find(query)
      .populate(orderSummary)
      .populate("userId", "name phone")
      .sort({ createdAt: direction, _id: direction })
      .limit(limit)
      .skip((page - 1) * limit);

    const total = await Complaint.countDocuments(query);

    res.json({
      success: true,
      data: {
        complaints: complaints.map(c => ({
          id: c._id,
          orderId: c.orderId?._id,
          issueType: c.issueType,
          description: c.description,
          status: c.status,
          resolution: c.resolution,
          refundAmount: c.refundAmount,
          reServiceScheduled: c.reServiceScheduled,
          createdAt: c.createdAt,
          order: {
            bookingNumber: c.orderId?.bookingNumber,
            serviceName: serviceLabel(c.orderId),
            scheduledDate: c.orderId?.scheduledDate,
            status: c.orderId?.status,
            totalAmount: c.orderId?.totalAmount,
          },
          user: {
            name: c.userId?.name || "—",
            phone: c.userId?.phone || "—",
            email: c.userId?.email || "—",
          },
        })),
        pagination: {
          page,
          limit,
          total,
          pages: Math.ceil(total / limit),
        }
      }
    });
  } catch (error) {
    console.error("Get all complaints error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to get complaints"
    });
  }
};

/**
 * Get complaint details for admin
 */
const getComplaintDetailsAdmin = async (req, res) => {
  try {
    const { id } = req.params;

    const complaint = await Complaint.findById(id)
      .populate(orderSummary)
      .populate("userId", "name phone email");

    if (!complaint) {
      return res.status(404).json({
        success: false,
        message: "Complaint not found"
      });
    }

    const timeline = await ComplaintTimeline.find({ complaintId: id })
      .sort({ createdAt: 1 })
      .populate("updatedBy", "name");

    // Flatten response so frontend can use res.data directly
    res.json({
      success: true,
      data: {
        id: complaint._id,
        orderId: complaint.orderId?._id,
        issueType: complaint.issueType,
        description: complaint.description,
        images: complaint.images,
        status: complaint.status,
        resolution: complaint.resolution,
        refundAmount: complaint.refundAmount,
        reServiceScheduled: complaint.reServiceScheduled,
        adminNotes: complaint.adminNotes,
        createdAt: complaint.createdAt,
        updatedAt: complaint.updatedAt,
        order: {
          bookingNumber: complaint.orderId?.bookingNumber,
          serviceName: serviceLabel(complaint.orderId),
          scheduledDate: complaint.orderId?.scheduledDate,
          status: complaint.orderId?.status,
          totalAmount: complaint.orderId?.totalAmount,
        },
        user: {
          name: complaint.userId?.name || "—",
          phone: complaint.userId?.phone || "—",
          email: complaint.userId?.email || "—",
        },
        timeline: timeline.map(t => ({
          id: t._id,
          status: t.status,
          previousStatus: t.previousStatus,
          notes: t.notes,
          adminName: t.updatedBy?.name || "Admin",
          createdAt: t.createdAt,
        })),
      }
    });
  } catch (error) {
    console.error("Get complaint details admin error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to get complaint details"
    });
  }
};

/**
 * Update complaint status
 */
const updateComplaintStatus = async (req, res) => {
  try {
    const { id } = req.params;
    const { status, notes } = req.body;

    // Validate status
    const validStatuses = ["SUBMITTED", "UNDER_REVIEW", "IN_PROGRESS", "RESOLVED", "CLOSED"];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({
        success: false,
        message: "Invalid status"
      });
    }

    const complaint = await Complaint.findById(id).populate("userId", "fcmToken");
    if (!complaint) {
      return res.status(404).json({
        success: false,
        message: "Complaint not found"
      });
    }

    const previousStatus = complaint.status;
    complaint.status = status;
    await complaint.save();

    // Create timeline entry
    const adminId = req.adminUser.id;
    const timeline = new ComplaintTimeline({
      complaintId: complaint._id,
      status,
      previousStatus,
      updatedBy: adminId,
      notes: notes || `Status updated to ${status}`,
    });

    await timeline.save();

    // Send push notification to user
    if (complaint.userId.fcmToken) {
      console.log(`Sending notification to user ${complaint.userId._id}: Complaint status updated to ${status}`);
      await sendPushNotification(
        complaint.userId.fcmToken,
        "Complaint Update",
        `Your complaint status has been updated to ${status}`,
        { type: "COMPLAINT_UPDATE", complaintId: String(complaint._id) }
      );
    }

    // Emit socket event
    emitComplaintStatusUpdate(complaint.userId._id, {
      complaintId: complaint._id,
      status,
      message: `Your complaint status has been updated to ${status}`,
    });

    res.json({
      success: true,
      message: "Complaint status updated successfully",
      data: { complaint }
    });
  } catch (error) {
    console.error("Update complaint status error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to update complaint status"
    });
  }
};

/**
 * Add resolution to complaint
 */
const addComplaintResolution = async (req, res) => {
  try {
    const { id } = req.params;
    const { resolution, refundAmount, reServiceScheduled, adminNotes } = req.body;
    const adminId = req.adminUser.id;

    const refund = refundAmount === undefined || refundAmount === null || refundAmount === ""
      ? 0 : decimalInput(refundAmount);
    if (!Number.isFinite(refund) || (refund > 0 && refund < 1)) {
      return res.status(400).json({ success: false, message: "Omit the refund or enter at least ₹1 with up to two decimals" });
    }

    // Re-read on transaction retry. Notifications run only after commit.
    const complaint = await Complaint.db.transaction(async (session) => {
      const row = await Complaint.findById(id).session(session).populate("userId", "fcmToken");
      if (!row) throw Object.assign(new Error("Complaint not found"), { refusalStatus: 404 });
      const previousStatus = row.status;
      const alreadyPromised = Number(row.refundAmount || 0);
      if (refund > 0 && alreadyPromised > 0 && refund !== alreadyPromised) {
        throw Object.assign(new Error(`A refund of ₹${alreadyPromised} is already recorded for this complaint`), { refusalStatus: 400 });
      }
      if (refund > 0 && !alreadyPromised) {
        const recorded = await recordRefundOwed({
          bookingId: row.orderId, amountInr: refund, adminId, session,
          reason: `Complaint: ${String(resolution || row.resolution || "resolved").trim().slice(0, 200)}`,
        });
        if (recorded.error) {
          throw Object.assign(new Error(recorded.error.message), { refusalStatus: recorded.error.status });
        }
        row.refundAmount = refund;
      }
      if (resolution) row.resolution = resolution;
      if (reServiceScheduled !== undefined) row.reServiceScheduled = reServiceScheduled;
      if (adminNotes) row.adminNotes = adminNotes;
      row.status = "RESOLVED";
      await row.save({ session });
      await ComplaintTimeline.create([{
        complaintId: row._id, status: "RESOLVED", previousStatus, updatedBy: adminId, notes: "Resolution added/updated",
      }], { session });
      return row;
    });

    // Send push notification
    if (complaint.userId?.fcmToken) {
      console.log(`Sending resolution notification to user ${complaint.userId._id}`);
      await sendPushNotification(
        complaint.userId.fcmToken,
        "Complaint Resolved",
        "A resolution has been added to your complaint. Tap to view details.",
        { type: "COMPLAINT_RESOLUTION", complaintId: String(complaint._id) }
      );
    }

    res.json({
      success: true,
      message: "Complaint resolution updated successfully",
      data: { complaint }
    });
  } catch (error) {
    if (error.refusalStatus) return res.status(error.refusalStatus).json({ success: false, message: error.message });
    console.error("Add complaint resolution error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to update complaint resolution"
    });
  }
};

module.exports = {
  getAllComplaints,
  getComplaintDetailsAdmin,
  updateComplaintStatus,
  addComplaintResolution,
};
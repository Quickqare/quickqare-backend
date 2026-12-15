const mongoose = require("mongoose");
const Booking = require("../models/Booking");

// Independent of internal matching GPS. TTL deletes expired points asynchronously.
const FRESH_MS = 120000;
const TripPoint = mongoose.models.TripPoint || mongoose.model("TripPoint", new mongoose.Schema({
  _id: mongoose.Schema.Types.ObjectId,
  bookingId: mongoose.Schema.Types.ObjectId,
  departedAt: Date,
  latitude: Number,
  longitude: Number,
  updatedAt: { type: Date, expires: FRESH_MS / 1000 },
}));

async function publishTripPoint(bookingId, partnerId, latitude, longitude, capturedAt) {
  const ms = new Date(capturedAt).getTime();
  const age = Date.now() - ms;
  if (!Number.isFinite(age) || age < -10000 || age > FRESH_MS || (!latitude && !longitude)) return;
  const filter = {
    _id: bookingId, status: "ON_THE_WAY", onTheWayAt: { $lte: new Date(ms) },
    onTheWayPartner: partnerId,
    $or: [{ partner: partnerId }, { additionalPartners: partnerId }],
  };
  const trip = await Booking.findOne(filter).select("user onTheWayAt").lean();
  if (!trip) return;
  const updatedAt = new Date(Math.min(ms, Date.now()));
  const point = { latitude, longitude, updatedAt };
  try {
    await TripPoint.updateOne(
      { _id: partnerId, updatedAt: { $lte: updatedAt } },
      { $set: { ...point, bookingId, departedAt: trip.onTheWayAt } },
      { upsert: true }
    );
  } catch (err) {
    if (err.code === 11000) return; // newer point already stored
    throw err;
  }
  if (global.io && await Booking.exists({ ...filter, user: trip.user, onTheWayAt: trip.onTheWayAt })) {
    global.io.to("user_" + trip.user).emit("partner_location_update", {
      bookingId: String(bookingId), partnerId: String(partnerId), ...point,
    });
  }
}

async function currentTripPoint(booking) {
  if (booking.status !== "ON_THE_WAY" || !booking.onTheWayAt) return null;
  return TripPoint.findOne({
    bookingId: booking._id,
    _id: { $in: [booking.partner, ...(booking.additionalPartners || [])].filter(Boolean) },
    departedAt: booking.onTheWayAt,
    updatedAt: { $gte: new Date(Date.now() - FRESH_MS) },
  }).sort({ updatedAt: -1 }).select("latitude longitude updatedAt -_id").lean();
}
module.exports = { publishTripPoint, currentTripPoint };

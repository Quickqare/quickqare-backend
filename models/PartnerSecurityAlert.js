const mongoose = require("mongoose");
const schema = new mongoose.Schema({
  partnerId: { type: mongoose.Schema.Types.ObjectId, required: true },
  title: String, body: String,
  createdAt: { type: Date, default: Date.now, expires: 90 * 86400 },
});
schema.index({ partnerId: 1, createdAt: -1 });
module.exports = mongoose.model("PartnerSecurityAlert", schema);

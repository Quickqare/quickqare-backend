const mongoose = require("mongoose");

// One bounded snapshot per rule. Never copy contacts, provider errors or notes.
const schema = new mongoose.Schema({
  _id: String,
  checkedAt: Date,
  openedAt: Date,
  count: Number,
  items: [{ _id: false, id: String, reference: String, at: Date }],
  changes: [{ _id: false, at: Date, count: Number }],
});

module.exports = mongoose.model("OperationsMonitor", schema);

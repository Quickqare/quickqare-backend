/**
 * MongoDB transactions need a replica set; the in-memory test server is a
 * standalone. For tests that drive code wrapped in session.withTransaction,
 * hand out a REAL session (queries can carry it — booking creation runs its
 * unpaid-limit check on it) whose withTransaction just runs the callback once.
 */
const mongoose = require("mongoose");

const ORIGINAL_START_SESSION = mongoose.startSession;

function stubTransactions() {
  return jest.spyOn(mongoose, "startSession").mockImplementation(async (...args) => {
    const session = await ORIGINAL_START_SESSION.apply(mongoose, args);
    session.withTransaction = async (fn) => fn(session);
    return session;
  });
}

module.exports = { stubTransactions };

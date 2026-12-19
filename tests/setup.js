/**
 * Shared test setup. Boots a throwaway in-memory MongoDB before the tests in
 * each file, wipes data between tests so they can't leak into each other, and
 * shuts everything down at the end. Your real database is never touched.
 */
const mongoose = require("mongoose");
const { MongoMemoryServer, MongoMemoryReplSet } = require("mongodb-memory-server");

let mongo;

beforeAll(async () => {
  // The refund suites exercise transaction commits and rollbacks.
  const needsTransactions = /(?:adminHighFixes|adminMediumFixes|adminDecFixes|prelaunchMoney)\.test\.js$/.test(expect.getState().testPath);
  mongo = needsTransactions
    ? await MongoMemoryReplSet.create({ replSet: { count: 1 } })
    : await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});

afterEach(async () => {
  const { collections } = mongoose.connection;
  for (const key of Object.keys(collections)) {
    await collections[key].deleteMany({});
  }
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongo) await mongo.stop();
});

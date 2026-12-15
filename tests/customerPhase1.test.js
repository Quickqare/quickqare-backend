const { limitVisitDetails, recentLogin } = require("../utils/customerPrivacy");
const now = Date.now();

test.each([
  ["AC", 121, "ASSIGNED", false, false],
  ["AC", 120, "PARTNER_ACCEPTED", true, true],
  ["Mehendi", 1440, "ASSIGNED", true, true],
  ["Mehndi", 1441, "ASSIGNED", false, false],
  ["AC", 500, "ON_THE_WAY", true, true],
  ["AC", 500, "IN_PROGRESS", true, false],
  ["AC", 0, "CANCELLED", false, false],
  ["AC", 0, "COMPLETED", false, false],
])("%s %s minutes %s", (serviceCategory, minutes, status, show, code) => {
  const booking = { serviceCategory, status, scheduledStartAt: new Date(now + minutes * 60000),
    partner: {phone:"main"}, additionalPartners:[{phone:"helper"}], serviceStartCode:"fixture" };
  limitVisitDetails(booking, null, now);
  expect(Boolean(booking.partner?.phone)).toBe(show);
  expect(Boolean(booking.additionalPartners[0]?.phone)).toBe(show);
  expect(Boolean(booking.serviceStartCode)).toBe(code);
});

test("deletion requires recent login", () => {
  const next = jest.fn();
  const res = {status: jest.fn().mockReturnThis(), json: jest.fn()};
  recentLogin({}, res, next);
  recentLogin({customerIssuedAt: now/1000 - 620}, res, next);
  expect(next).not.toHaveBeenCalled();
  recentLogin({customerIssuedAt: now/1000 - 1}, res, next);
  expect(next).toHaveBeenCalledTimes(1);
});
test("logout removes this phone and revokes its session", async () => {
  const User = require("../models/User");
  const {logout} = require("../controllers/userOtp.controller");
  const {isTokenRevoked} = require("../utils/tokenRevocation");
  process.env.JWT_SECRET = "unit-fixture-only";
  const user = await User.create({name:"Test",phone:"9876500011",fcmToken:"device"});
  const token = require("jsonwebtoken").sign({id:user.id,role:"user"}, process.env.JWT_SECRET, {expiresIn:"1h"});
  const res = {status:jest.fn().mockReturnThis(),json:jest.fn(),clearCookie:jest.fn(),cookie:jest.fn()};
  await logout({headers:{authorization:"Bearer "+token},body:{fcmToken:"device"}},res);
  expect(await isTokenRevoked(token)).toBe(true);
  expect((await User.findById(user.id)).fcmToken).toBe("");
});

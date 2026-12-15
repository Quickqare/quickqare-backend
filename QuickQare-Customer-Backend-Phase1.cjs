// QuickQare customer Phase 1. Offline installer. Run from quickqare-backend.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const entries = [
  {
    "file": "controllers/booking.controller.js",
    "old": "339e9a4dd45f938aac9633ec17cb32d1e77c6fccb1b8c36aec53153496bbeed8",
    "new": "551065dbc138ac1abc4c073a3b94da2e6b082f486be3149f56a6ee89ec425d90",
    "diff": [
      [
        1342,
        1342,
        [
          "  require(\"../utils/customerPrivacy\").limitVisitDetails(booking, buildDateTime);\n"
        ]
      ]
    ]
  },
  {
    "file": "controllers/userOtp.controller.js",
    "old": "ba5787c79688c188d4c4f6218f53e83532dc24ad40add21a45ee97ddb11afee3",
    "new": "f518c33ec391504a71c977c7dbc4de951788745a48a80eeb6c1c3da03422b65c",
    "diff": [
      [
        361,
        361,
        [
          "    // Removal is conditional on both the authenticated account and this device.\n",
          "    const device = req.body?.fcmToken;\n",
          "    if (bearer && typeof device === \"string\" && device.trim()) {\n",
          "      let payload;\n",
          "      try { payload = jwt.verify(bearer, process.env.JWT_SECRET); } catch { /* expired */ }\n",
          "      if (payload?.role === \"user\" && payload.id) {\n",
          "        await User.updateOne({ _id: payload.id, fcmToken: device.trim() }, { $set: { fcmToken: \"\" } });\n",
          "      }\n",
          "    }\n"
        ]
      ]
    ]
  },
  {
    "file": "middlewares/userAuth.js",
    "old": "6cca771eb74480670c7b8a81ac61542e6c473720ebb516273d86d96d3524c91f",
    "new": "d187b4306ab4f7c6abf67636267cd71d3c120f0bcaf7cc5362bfee0921902838",
    "diff": [
      [
        38,
        39,
        [
          "    return { status: 401, code: \"SESSION_INVALID\", message: \"Invalid or expired token\" };\n"
        ]
      ],
      [
        47,
        48,
        [
          "    return { status: 401, code: \"SESSION_INVALID\", message: \"Invalid token payload\" };\n"
        ]
      ],
      [
        72,
        73,
        [
          "    return { status: 401, code: \"SESSION_REVOKED\", message: \"Your session has ended. Please log in again.\" };\n"
        ]
      ],
      [
        81,
        82,
        [
          "    return { status: 401, code: \"SESSION_INVALID\", message: \"User not found\" };\n"
        ]
      ],
      [
        93,
        94,
        [
          "      code: \"ACCOUNT_BLOCKED\", message: \"Your account has been blocked. Please contact support.\",\n"
        ]
      ],
      [
        100,
        101,
        [
          "    return { status: 401, code: \"ACCOUNT_DELETED\", message: \"This account has been deleted.\" };\n"
        ]
      ],
      [
        103,
        104,
        [
          "  return { user, issuedAt: decoded.iat };\n"
        ]
      ],
      [
        117,
        117,
        [
          "        ...(result.code && { code: result.code }),\n"
        ]
      ],
      [
        124,
        124,
        [
          "    req.customerIssuedAt = result.issuedAt;\n"
        ]
      ]
    ]
  },
  {
    "file": "routes/user.routes.js",
    "old": "f81fcfaa21761ec6be1913b9323ed379b14353f0b6353b02efca611108d05d58",
    "new": "716bee78f0921dd1ee02492a40d463a38b3a5bbb120b36f4cb859433532bf4fe",
    "diff": [
      [
        41,
        42,
        [
          "router.delete(\"/me\", userAuth, require(\"../utils/customerPrivacy\").recentLogin, deleteAccount);\n"
        ]
      ]
    ]
  },
  {
    "file": "socket/emitters.js",
    "old": "e2a05341aead0d10052fe894448aeb177993b422edc89189915c3f6fd60790b0",
    "new": "73b725ef29e1d1240c2f80f942dfb97e24e2092bb04dbb57d11b3eccf22faece",
    "diff": [
      [
        49,
        50,
        []
      ]
    ]
  },
  {
    "file": "utils/customerPrivacy.js",
    "old": null,
    "new": "8090031374d875bcb5196169f9f6afe03cd13bf095d2289863607bacb9b54988",
    "diff": [
      [
        0,
        0,
        [
          "// Apply before signing images. Only customer-facing lean copies are modified.\n",
          "function limitVisitDetails(booking, buildDateTime, now = Date.now()) {\n",
          "  if (!booking) return;\n",
          "  const active = [\"ON_THE_WAY\", \"ARRIVED\", \"IN_PROGRESS\"].includes(booking.status);\n",
          "  const assigned = [\"ASSIGNED\", \"CONFIRMED\", \"PARTNER_ACCEPTED\"].includes(booking.status);\n",
          "  const text = [booking.serviceCategory, ...(booking.services || []).flatMap(s => [s?.name, s?.category])]\n",
          "    .join(\" \");\n",
          "  const hours = /mehendi|mehndi/i.test(text) ? 24 : 2;\n",
          "  let withinWindow = false;\n",
          "  if (assigned) {\n",
          "    try {\n",
          "      const date = booking.scheduledStartAt || buildDateTime(booking.scheduledDate, booking.scheduledTime);\n",
          "      const start = date ? new Date(date).getTime() : NaN;\n",
          "      withinWindow = Number.isFinite(start) && start - now <= hours * 3600000;\n",
          "    } catch { /* Unknown schedule. Keep contact details private. */ }\n",
          "  }\n",
          "  if (!(active || withinWindow) || booking.status === \"IN_PROGRESS\") delete booking.serviceStartCode;\n",
          "  if (active || withinWindow) return;\n",
          "  if (booking.status === \"COMPLETED\") {\n",
          "    for (const p of [booking.partner, ...(booking.additionalPartners || [])]) {\n",
          "      if (p && typeof p === \"object\") {\n",
          "        delete p.phone;\n",
          "        delete p.selfieUrl;\n",
          "      }\n",
          "    }\n",
          "    return;\n",
          "  }\n",
          "  booking.partner = null;\n",
          "  booking.additionalPartners = [];\n",
          "}\n",
          "\n",
          "function recentLogin(req, res, next) {\n",
          "  const age = Date.now() / 1000 - req.customerIssuedAt;\n",
          "  if (!Number.isFinite(age) || age < 0 || age > 600) {\n",
          "    return res.status(403).json({\n",
          "      success: false, code: \"RECENT_LOGIN_REQUIRED\",\n",
          "      message: \"Please sign out and sign in again, then confirm deletion within 10 minutes.\",\n",
          "    });\n",
          "  }\n",
          "  return next();\n",
          "}\n",
          "\n",
          "module.exports = { limitVisitDetails, recentLogin };\n"
        ]
      ]
    ]
  },
  {
    "file": "tests/customerPhase1.test.js",
    "old": null,
    "new": "e02633ccb2ab1b373e0d298c2051944f3f876f7a0d62a5acb6bdcfe7ecfbf7c9",
    "diff": [
      [
        0,
        0,
        [
          "const { limitVisitDetails, recentLogin } = require(\"../utils/customerPrivacy\");\n",
          "const now = Date.now();\n",
          "\n",
          "test.each([\n",
          "  [\"AC\", 121, \"ASSIGNED\", false, false],\n",
          "  [\"AC\", 120, \"PARTNER_ACCEPTED\", true, true],\n",
          "  [\"Mehendi\", 1440, \"ASSIGNED\", true, true],\n",
          "  [\"Mehndi\", 1441, \"ASSIGNED\", false, false],\n",
          "  [\"AC\", 500, \"ON_THE_WAY\", true, true],\n",
          "  [\"AC\", 500, \"IN_PROGRESS\", true, false],\n",
          "  [\"AC\", 0, \"CANCELLED\", false, false],\n",
          "  [\"AC\", 0, \"COMPLETED\", false, false],\n",
          "])(\"%s %s minutes %s\", (serviceCategory, minutes, status, show, code) => {\n",
          "  const booking = { serviceCategory, status, scheduledStartAt: new Date(now + minutes * 60000),\n",
          "    partner: {phone:\"main\"}, additionalPartners:[{phone:\"helper\"}], serviceStartCode:\"fixture\" };\n",
          "  limitVisitDetails(booking, null, now);\n",
          "  expect(Boolean(booking.partner?.phone)).toBe(show);\n",
          "  expect(Boolean(booking.additionalPartners[0]?.phone)).toBe(show);\n",
          "  expect(Boolean(booking.serviceStartCode)).toBe(code);\n",
          "});\n",
          "\n",
          "test(\"deletion requires recent login\", () => {\n",
          "  const next = jest.fn();\n",
          "  const res = {status: jest.fn().mockReturnThis(), json: jest.fn()};\n",
          "  recentLogin({}, res, next);\n",
          "  recentLogin({customerIssuedAt: now/1000 - 620}, res, next);\n",
          "  expect(next).not.toHaveBeenCalled();\n",
          "  recentLogin({customerIssuedAt: now/1000 - 1}, res, next);\n",
          "  expect(next).toHaveBeenCalledTimes(1);\n",
          "});\n",
          "test(\"logout removes this phone and revokes its session\", async () => {\n",
          "  const User = require(\"../models/User\");\n",
          "  const {logout} = require(\"../controllers/userOtp.controller\");\n",
          "  const {isTokenRevoked} = require(\"../utils/tokenRevocation\");\n",
          "  process.env.JWT_SECRET = \"unit-fixture-only\";\n",
          "  const user = await User.create({name:\"Test\",phone:\"9876500011\",fcmToken:\"device\"});\n",
          "  const token = require(\"jsonwebtoken\").sign({id:user.id,role:\"user\"}, process.env.JWT_SECRET, {expiresIn:\"1h\"});\n",
          "  const res = {status:jest.fn().mockReturnThis(),json:jest.fn(),clearCookie:jest.fn(),cookie:jest.fn()};\n",
          "  await logout({headers:{authorization:\"Bearer \"+token},body:{fcmToken:\"device\"}},res);\n",
          "  expect(await isTokenRevoked(token)).toBe(true);\n",
          "  expect((await User.findById(user.id)).fcmToken).toBe(\"\");\n",
          "});\n"
        ]
      ]
    ]
  }
];
const hash = s => crypto.createHash("sha256").update(s).digest("hex");
const base = process.cwd();
const plan = [];
for (const {file,old,new:expected,diff} of entries) {
  const full = path.resolve(base,file);
  const present = fs.existsSync(full);
  if (present && fs.realpathSync(full) !== full) throw Error("Unexpected linked file: "+file);
  const raw = present ? fs.readFileSync(full,"utf8") : "";
  const normal = raw.replaceAll("\r\n","\n");
  if (present && hash(normal) === expected) continue;
  if ((present ? hash(normal) : null) !== old)
    throw Error("No changes made. Wrong backend folder or local edits detected in "+file);
  const lines = normal.match(/[^\n]*\n|[^\n]+$/g) || [];
  for (const [a,b,add] of diff.slice().reverse()) lines.splice(a,b-a,...add);
  const result = lines.join("");
  if (hash(result) !== expected) throw Error("Patch mismatch for "+file);
  plan.push({full,raw,present,result:raw.includes("\r\n") ? result.replaceAll("\n","\r\n") : result});
}
if (!plan.length) {console.log("Already applied.");process.exit(0);}
if (!process.argv.includes("--apply")) {
  console.log("Checked "+plan.length+" files. Run again with --apply to install.");process.exit(0);
}
const changed = [];
try {
  for (const item of plan) {
    if(item.present && fs.readFileSync(item.full,"utf8")!==item.raw) throw Error("Edited during install");
    if(item.present) changed.push(item);
    fs.writeFileSync(item.full,item.result,{flag:item.present?"w":"wx"});
    if(!item.present) changed.push(item);
  }
} catch (err) {
  for (const item of changed.reverse()) {
    if (item.present) fs.writeFileSync(item.full,item.raw);
    else fs.unlinkSync(item.full);
  }
  throw err;
}
console.log("Customer Phase 1 installed locally. No deployment was made.");

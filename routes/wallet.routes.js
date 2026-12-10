const express = require("express");
const userAuth = require("../middlewares/userAuth");
const { getWalletSummary } = require("../services/userWallet.service");

const router = express.Router();

/**
 * The customer's QuickQare credits: balance, rules and history.
 * GET /api/wallet
 */
router.get("/", userAuth, async (req, res) => {
  try {
    res.json({ success: true, ...(await getWalletSummary(req.user._id)) });
  } catch (error) {
    console.error("Get wallet error:", error);
    res.status(500).json({ success: false, message: "Unable to load your credits. Please try again." });
  }
});

module.exports = router;

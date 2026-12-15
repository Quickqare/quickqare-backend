const mongoose = require("mongoose");
const { DEFAULT_CUSTOMER_CANCEL_REASONS } = require("../../utils/cancelReasons");

const adminSettingSchema = new mongoose.Schema(
  {
    partnerSubscriptionRequired: {
      type: Boolean,
      default: false,
    },
    partnerVerificationRequired: {
      type: Boolean,
      default: false,
    },
    partnerSelfieRequired: {
      type: Boolean,
      default: false,
    },
    /* Job-spot selfie verification: partner must upload a live selfie at the
       customer's location before the service can start. The customer app also
       shows the partner's onboarding photo so the customer can match the face.
       Distinct from partnerSelfieRequired (signup selfie). */
    jobSelfieVerificationEnabled: {
      type: Boolean,
      default: false,
    },
    updatedByAdminId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AdminUser",
      default: null,
    },

    /* =============================================
       LIVE LOCATION & ASSIGNMENT
    ============================================= */
    useLiveLocation: { type: Boolean, default: false },

    /* =============================================
       H3 GEOSPATIAL ASSIGNMENT
       false (default) = pincode-based assignment (current behaviour)
       true            = H3-based assignment (flip when ready)
    ============================================= */
    useH3Zones: { type: Boolean, default: false },

    /* =============================================
       PRICING (platform fee + tax)
       Shown to the customer as a single combined
       "Fees and Taxes" line. Backend remains
       the source of truth for money.
    ============================================= */
    pricing: {
      platformFeePercent: { type: Number, default: 0 },   // % of taxable amount
      platformFeeFlatInr: { type: Number, default: 0 },   // flat ₹ added per booking
      taxPercent:         { type: Number, default: 18 },  // % of (taxable + platform fee)
    },

    /* =============================================
       CANCELLATION
       Flat ₹ penalty charged to a partner who cancels
       AFTER arriving at the customer's location (the
       trip was wasted by the partner walking away).
    ============================================= */
    cancellation: {
      arrivedCancelPenaltyInr: { type: Number, default: 100 },
      // Free-cancel abuse limit: a customer who cancelled inside the
      // free-cancel window freeCancelLimit times in freeCancelLimitDays gets
      // no window on new bookings. 0 = no limit.
      freeCancelLimit:     { type: Number, default: 3, min: 0 },
      freeCancelLimitDays: { type: Number, default: 30, min: 1 },
      // The free-cancel window also closes as soon as a professional is
      // assigned (off = it lasts until they set off). Fixed on each booking.
      freeCancelEndsOnAssign: { type: Boolean, default: false },
      // A customer who cancels late can take QuickQare credits instead of a
      // cash refund: the refund share plus this many extra percentage points
      // (0 = the choice is not offered).
      creditRefundBonusPercent: { type: Number, default: 0, min: 0, max: 100 },
      // How many jobs a partner may cancel, and what it costs them
      // (services/partnerLifecycle.service.js getPartnerCancelRules).
      partnerDailyCancelLimit:        { type: Number, default: 1,  min: 1, max: 20 },
      partnerWeeklyCancelLimit:       { type: Number, default: 5,  min: 1, max: 50 },
      partnerSuspensionDays:          { type: Number, default: 7,  min: 1, max: 90 },
      // Giving a job back this many hours (or more) before it starts is free,
      // up to partnerFreeReleasesPerWeek a week (0 = never free).
      partnerFreeReleaseMinHours:     { type: Number, default: 12, min: 0, max: 168 },
      partnerFreeReleasesPerWeek:     { type: Number, default: 2,  min: 0, max: 20 },
      // Flat ₹ taken from the partner's wallet for each cancel that counts as a
      // strike; the late amount applies instead within partnerLateCancelWithinHours
      // of the start (0 = use the normal amount). 0 = no penalty.
      partnerCancelPenaltyInr:        { type: Number, default: 0,  min: 0, max: 10000 },
      partnerLateCancelPenaltyInr:    { type: Number, default: 0,  min: 0, max: 10000 },
      partnerLateCancelWithinHours:   { type: Number, default: 4,  min: 1, max: 168 },
      // When a customer cancels late, the part of their payment we keep is
      // shared with the partner whose time it cost: partnerFeeSharePercent of
      // it (0 = off), once the partner has reached partnerFeeShareFrom.
      partnerFeeSharePercent: { type: Number, default: 0, min: 0, max: 100 },
      partnerFeeShareFrom: {
        type: String,
        enum: ["ASSIGNED", "ON_THE_WAY", "ARRIVED"],
        default: "ON_THE_WAY",
      },
      // The reasons a customer picks from when cancelling.
      customerReasons: {
        type: [String],
        default: () => [...DEFAULT_CUSTOMER_CANCEL_REASONS],
      },
    },

    /* =============================================
       CUSTOMER CREDITS (wallet)
       Credits are earned, never bought or withdrawn.
    ============================================= */
    wallet: {
      enabled:              { type: Boolean, default: true },
      maxPercentPerBooking: { type: Number, default: 20, min: 0, max: 90 },
      expiryDays:           { type: Number, default: 365, min: 0 }, // days; admin picks 30/90/180/365, 0 = never
      // Credits given once to every new sign-up. 0 = off.
      signupBonusAmount:    { type: Number, default: 0, min: 0, max: 500 },
    },

    /* =============================================
       MEHENDI HAND-PACKAGE PRICING
       Tiered line totals by number of hands: tierPrices[0] = 1 hand,
       tierPrices[1] = 2 hands, ...; beyond the last tier the total is
       round(hands × overflowPerHand) — the discounted per-hand bulk rate.
       Defaults mirror utils/pricing.js DEFAULT_MEHENDI_HANDS_PRICING; a rule
       with no positive tier price falls back to those code defaults, so a
       blank/partial admin edit can never zero out live pricing.
    ============================================= */
    mehendiHandsPricing: {
      mehendi_minimal_hands: {
        tierPrices: { type: [Number], default: [399, 699, 999, 1199] },
        overflowPerHand: { type: Number, default: 299 },
      },
      mehendi_palm_length_hands: {
        tierPrices: { type: [Number], default: [499, 798, 1149, 1499] },
        overflowPerHand: { type: Number, default: 399 },
      },
      mehendi_bangle_length_hands: {
        tierPrices: { type: [Number], default: [799, 1199, 1699, 2199] },
        overflowPerHand: { type: Number, default: 569.05 },
      },
      mehendi_mid_length_hands: {
        tierPrices: { type: [Number], default: [999, 1499, 2099, 2599] },
        overflowPerHand: { type: Number, default: 629 },
      },
      mehendi_elbow_bridal_hands: {
        tierPrices: { type: [Number], default: [1799, 3000] },
        overflowPerHand: { type: Number, default: 1349.25 },
      },
      mehendi_above_elbow_bridal_hands: {
        tierPrices: { type: [Number], default: [2000, 3500] },
        overflowPerHand: { type: Number, default: 1500 },
      },
    },

    /* =============================================
       EMERGENCY SAFETY CONTROLS
       All default false — must be explicitly enabled.
    ============================================= */
    bookingsDisabled:  { type: Boolean, default: false },
    paymentsFreezed:   { type: Boolean, default: false },
    payoutsFreezed:    { type: Boolean, default: false },
    emergencyLockdown: { type: Boolean, default: false },

    /* =============================================
       WEB DEFAULT PROMO BANNER
       When true (default), the web home page shows a
       built-in promo banner whenever no custom banner
       is active. Admin can switch it off.
    ============================================= */
    defaultBannerEnabled: { type: Boolean, default: true },

    /* =============================================
       APP HOME ICON ANIMATION
       When true (default), the customer app's category
       quick-access icons play a staggered slide-up
       entrance on the home screen. Off = icons render
       static with no motion.
    ============================================= */
    homeIconAnimationEnabled: { type: Boolean, default: true },

    /* Per-icon animation style for the home category icons (app + web).
       Only consulted when homeIconAnimationEnabled (the master switch) is
       true. "none" = that icon stays static even with the master on.
       "offers" is the app-only Offers icon at the end of the quick-row. */
    homeIconAnimation: {
      acRepair:    { type: String, enum: ["none", "bob", "bounce", "tada"], default: "bob" },
      plumbing:    { type: String, enum: ["none", "bob", "bounce", "tada"], default: "bob" },
      mehendi:     { type: String, enum: ["none", "bob", "bounce", "tada"], default: "bob" },
      electrician: { type: String, enum: ["none", "bob", "bounce", "tada"], default: "bob" },
      celebration: { type: String, enum: ["none", "bob", "bounce", "tada"], default: "bob" },
      beauty:      { type: String, enum: ["none", "bob", "bounce", "tada"], default: "bob" },
      offers:      { type: String, enum: ["none", "bob", "bounce", "tada"], default: "bob" },
    },

    /* =============================================
       HOME SCREEN THEME  (festival / campaign UI)
       All color values are CSS hex strings.
       isActive = false  →  app uses its default
                             monochrome theme.
    ============================================= */
    homeTheme: {
      isActive:         { type: Boolean, default: false },
      // "both" = app + web, "app" = mobile only, "web" = web only
      targetPlatform:   { type: String, enum: ["both", "app", "web"], default: "both" },
      themeName:        { type: String,  default: "default" },
      primaryColor:     { type: String,  default: "#0A0A0A" },
      accentColor:      { type: String,  default: "#FFFFFF" },
      backgroundColor:  { type: String,  default: "#F5F5F5" },
      // Optional: shown in the promo fallback banner when no banners are live
      promoTagBadge:    { type: String,  default: "LIMITED OFFER" },
      promoTagline:     { type: String,  default: "" },
      promoCta:         { type: String,  default: "Book now  →" },
      promoIconUrl:     { type: String,  default: "" },
      categoryIcons: {
        acRepair:           { type: String,  default: "" },
        acRepairShimmer:    { type: Boolean, default: true },
        plumbing:           { type: String,  default: "" },
        plumbingShimmer:    { type: Boolean, default: true },
        mehendi:            { type: String,  default: "" },
        mehendiShimmer:     { type: Boolean, default: true },
        electrician:        { type: String,  default: "" },
        electricianShimmer: { type: Boolean, default: true },
        celebration:        { type: String,  default: "" },
        celebrationShimmer: { type: Boolean, default: true },
        // Quick-row "Beauty" icon (opens the bundled Women’s Salon page).
        beauty:             { type: String,  default: "" },
        // Image used by the bundled Women’s Salon & Self-Care home tile.
        womenSalon:         { type: String,  default: "" },
      },
    },

    /* =============================================
       SOCIAL MEDIA LINKS
       Shown as icons in the web/app footer. Empty
       string = not shown for that platform.
    ============================================= */
    socialLinks: {
      whatsapp:  { type: String, default: "" },
      instagram: { type: String, default: "" },
      facebook:  { type: String, default: "" },
      twitter:   { type: String, default: "" }, // X (formerly Twitter)
      youtube:   { type: String, default: "" },
    },

    /* =============================================
       CONTACT US
       Shown on the web/app "Contact Us" page. Empty
       string = that field is hidden on the client.
    ============================================= */
    contactInfo: {
      email: { type: String, default: "" },
      phone: { type: String, default: "" },
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model("AdminSetting", adminSettingSchema);

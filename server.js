const express    = require("express");
  const Razorpay   = require("razorpay");
  const cors       = require("cors");
  const crypto     = require("crypto");
  const admin      = require("firebase-admin");
  require("dotenv").config();

  // =======================================================
  // 🚦 RATE LIMITING
  // =======================================================
  const rateLimit = require("express-rate-limit");

  const rateLimitHandler = (req, res) => {
    res.status(429).json({
      success: false,
      error: "Too many requests. Please wait a moment and try again.",
    });
  };

  const coachLimiter = rateLimit({
  windowMs: 10 * 60 * 1000, max: 30,
  standardHeaders: true, legacyHeaders: false, handler: rateLimitHandler,
});

  const orderLimiter = rateLimit({
    windowMs: 10 * 60 * 1000, max: 10,
    standardHeaders: true, legacyHeaders: false, handler: rateLimitHandler,
  });
  const verifyLimiter = rateLimit({
    windowMs: 10 * 60 * 1000, max: 20,
    standardHeaders: true, legacyHeaders: false, handler: rateLimitHandler,
  });
  const cancelLimiter = rateLimit({
    windowMs: 10 * 60 * 1000, max: 5,
    standardHeaders: true, legacyHeaders: false, handler: rateLimitHandler,
  });
  const refundStatusLimiter = rateLimit({
    windowMs: 10 * 60 * 1000, max: 30,
    standardHeaders: true, legacyHeaders: false, handler: rateLimitHandler,
  });
  const adminActionLimiter = rateLimit({
    windowMs: 60 * 60 * 1000, max: 10,
    standardHeaders: true, legacyHeaders: false, handler: rateLimitHandler,
  });
  const promoLimiter = rateLimit({
    windowMs: 10 * 60 * 1000, max: 20,
    standardHeaders: true, legacyHeaders: false, handler: rateLimitHandler,
  });
  // Rate limiter for player profile actions (less strict — creation is a rare event)
  const profileLimiter = rateLimit({
    windowMs: 60 * 60 * 1000, max: 5,
    standardHeaders: true, legacyHeaders: false, handler: rateLimitHandler,
  });

   const leagueHostLimiter = rateLimit({
    // Setting up a league is many small edits (teams, groups, dates), so 300/hour.
    windowMs: 60 * 60 * 1000, max: 300,
    standardHeaders: true, legacyHeaders: false, handler: rateLimitHandler,
  });
 
const offerLimiter = rateLimit({
  windowMs: 10 * 60 * 1000, max: 40,
  standardHeaders: true, legacyHeaders: false, handler: rateLimitHandler,
});
  
  // Live scoring — frequent by nature (ball-by-ball updates)
  const scoringLimiter = rateLimit({
    windowMs: 10 * 60 * 1000, max: 300,
    standardHeaders: true, legacyHeaders: false, handler: rateLimitHandler,
  });

  // =======================================================
  // 🔔 PUSH NOTIFICATIONS (Expo)
  // =======================================================
  const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";

  // ── In-app notification list (bell screen) ─────────────────────────────
  // Every player-facing push is also saved to users/{uid}/notifications, so
  // the bell screen still has it after the app restarts. Admin broadcasts are
  // saved ONCE in /broadcasts (not per user). Each doc has expireAt = 10 days;
  // a Firestore TTL policy on expireAt deletes old ones automatically.
  // The app shows only the last 7 days.
  const NOTIF_TTL_DAYS = 10;
  // Owner / admin / league-host pushes are not shown on the player bell screen.
  const NOTIF_SKIP_SCREENS = new Set([
    "owner-bookings", "owner-gym", "owner-offers", "owner-settlement",
    "admin-turf-requests", "claim-requests",
  ]);

  function cleanNotifTitle(title) {
    // "🎉 Booking Confirmed!" -> "Booking Confirmed!" (the app shows its own icon)
    return String(title || "").replace(/^[^\p{L}\p{N}₹]+/u, "").trim() || String(title || "");
  }

  function notifKind(title, data = {}) {
    const t = String(title || "").toLowerCase();
    if (t.includes("reminder") || t.includes("tomorrow")) return "reminder";
    if (t.includes("refund"))                             return "refund";
    if (t.includes("cancel"))                             return "cancelled";
    if (t.includes("reschedul"))                          return "rescheduled";
    if (t.includes("referral") || t.includes("your code")) return "referral";
    if (t.includes("coin") || data.screen === "wallet")   return "coins";
    if (t.includes("confirm") || t.includes("booked") || t.includes("active")) return "confirmed";
    if (data.screen === "turf")                           return "turf";
    if (data.screen === "apl")                            return "apl";
    return "update";
  }

  // Returns the new doc id (sent in the push data so a tap can mark it read), or null.
  async function saveUserNotification(userId, title, body, data = {}, opts = {}) {
    try {
      const screen = data && data.screen;
      if (!opts.force && (!screen || NOTIF_SKIP_SCREENS.has(screen))) return null;
      const ref = db.collection("users").doc(userId).collection("notifications").doc();
      await ref.set({
        title:     cleanNotifTitle(title),
        body:      String(body || ""),
        data:      data || {},
        kind:      opts.kind || notifKind(title, data || {}),
        imageUrl:  opts.imageUrl || null,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
        expireAt:  admin.firestore.Timestamp.fromMillis(Date.now() + NOTIF_TTL_DAYS * 86400000),
      });
      return ref.id;
    } catch (e) {
      console.error("saveUserNotification failed:", e.message);
      return null;
    }
  }

  async function sendPushToUser(userId, title, body, data = {}, opts = {}) {
    try {
      if (!userId) return;
      const userDoc = await db.collection("users").doc(userId).get();
      if (!userDoc.exists) return;

      // Saved even when the phone has no push token, so the bell screen has it.
      const notifId = await saveUserNotification(userId, title, body, data, opts);

      const token = userDoc.data()?.expoPushToken;
      if (!token || !token.startsWith("ExponentPushToken[")) return;

      const response = await fetch(EXPO_PUSH_URL, {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({
          to: token,
          sound: "default",
          title,
          body,
          data: notifId ? { ...(data || {}), notifId } : (data || {}),
          channelId: "bookora-default",
          priority: "high",
          ...(opts.imageUrl ? { richContent: { image: opts.imageUrl } } : {}),
        }),
      });
      const result = await response.json();
      console.log(`Push sent to ${userId}: - server.js:98`, result);
    } catch (e) {
      console.error("sendPushToUser failed: - server.js:100", e.message);
    }
  }



  // =======================================================
  // 🔥 Firebase Admin Init
  // =======================================================
  const requiredEnv = [
    "FIREBASE_PROJECT_ID",
    "FIREBASE_CLIENT_EMAIL",
    "FIREBASE_PRIVATE_KEY",
  ];
  for (const key of requiredEnv) {
    if (!process.env[key]) throw new Error(`Missing environment variable: ${key}`);
  }

  try {
    admin.initializeApp({
      credential: admin.credential.cert({
        projectId:   process.env.FIREBASE_PROJECT_ID,
        clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
        privateKey:  process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, "\n"),
      }),
    });
    console.log("Firebase connected ✅ - server.js:126");
  } catch (e) {
    console.error("Firebase init error ❌ - server.js:128", e);
  }

  const db = admin.firestore();
  db.settings({ ignoreUndefinedProperties: true });   // ← add this

  const app = express();
  app.set("trust proxy", 1);
  app.use(express.json({ verify: (req, res, buf) => { req.rawBody = buf.toString(); } }));
  app.use(cors());

  // Verify handlers are also kept here so the payment safety net (webhook +
  // reconcile, see "PAYMENT SAFETY NET") can finish an order the app never did.
  const VERIFY_HANDLERS = {};
  function keepVerifyHandler(type, fn) { VERIFY_HANDLERS[type] = fn; return fn; }

  // =======================================================
  // 🔐 Razorpay
  // =======================================================
  const razorpay = new Razorpay({
    key_id:     process.env.KEY_ID,
    key_secret: process.env.KEY_SECRET,
  });

    // Razorpay errors mein .message nahi hota — asli description nikalta hai
  function errMsg(e) {
    return (
      e?.error?.description ||
      e?.response?.data?.error?.description ||
      e?.description ||
      e?.message ||
      "Unknown error"
    );
  }

  // =======================================================
  // 💸 REFUNDS — the one place that talks to Razorpay
  // =======================================================
  // Every cancel flow refunds through sendRefund(). Why it exists:
  //
  //  - Razorpay can reject a refund long after the booking was cancelled — most
  //    often because the account balance has already been settled out to the
  //    bank. That error used to be caught, written to the booking, and never
  //    looked at again, so the money had to be sent by hand.
  //  - It asks Razorpay how much of the payment is ALREADY refunded before it
  //    sends anything, so a retry — or a refund sent by hand from the dashboard
  //    — can never pay the customer twice.
  //  - It always leaves the booking in a state that says what happened:
  //    initiated / processed / failed / needs_review / not_applicable. Only
  //    "failed" and "pending" are retried, so that queue drains instead of
  //    growing forever.
  //
  // dryRun: true answers what WOULD happen, Razorpay's own reason included,
  // without moving any money. Pass bookingRef: null to leave the doc untouched.

  const REFUND_MAX_ATTEMPTS = 6;

  async function sendRefund({ bookingRef, bookingId, paymentId, amountRupees, reason, dryRun = false }) {
    const stamp = () => admin.firestore.FieldValue.serverTimestamp();
    const save = async (data) => {
      if (!bookingRef || dryRun) return;
      await bookingRef.update(data).catch((e) =>
        console.warn("refund state save failed (nonfatal) - server.js", e.message));
    };

    if (!paymentId) {
      await save({ refundStatus: "not_applicable" });
      return { ok: false, state: "not_applicable", error: "This booking has no online payment to refund." };
    }

    const wantPaise = Math.round(Number(amountRupees || 0) * 100);
    if (!(wantPaise > 0)) {
      await save({ refundStatus: "needs_review", refundError: `Refund amount worked out to ₹${amountRupees}` });
      return { ok: false, state: "needs_review", error: `Refund amount worked out to ₹${amountRupees} — nothing was sent.` };
    }

    // ── What does Razorpay already know about this payment? ──
    let captured = 0, refundedAlready = 0, payStatus = "unknown";
    try {
      const p = await razorpay.payments.fetch(paymentId);
      captured        = Number(p.amount || 0);
      refundedAlready = Number(p.amount_refunded || 0);
      payStatus       = p.status || "unknown";
    } catch (e) {
      const msg = errMsg(e);
      await save({ refundStatus: "failed", refundError: `Could not read the payment: ${msg}`, refundFailedAt: stamp() });
      return { ok: false, state: "failed", error: `Could not read the payment from Razorpay: ${msg}` };
    }

    // Already paid back — by an earlier attempt, or by hand from the dashboard.
    if (refundedAlready >= wantPaise) {
      await save({
        refundStatus:       "processed",
        refundAmount:       refundedAlready / 100,
        refundNote:         "already_refunded_at_razorpay",
        refundError:        admin.firestore.FieldValue.delete(),
        refundReconciledAt: stamp(),
      });
      return { ok: true, state: "already_refunded", amount: refundedAlready / 100, paymentStatus: payStatus };
    }

    const sendPaise = Math.min(wantPaise, captured - refundedAlready);
    if (!(sendPaise > 0)) {
      const detail = `captured ₹${captured / 100}, already refunded ₹${refundedAlready / 100}`;
      await save({ refundStatus: "needs_review", refundError: detail });
      return { ok: false, state: "needs_review", error: `Nothing left to refund on this payment (${detail}).` };
    }

    if (dryRun) {
      return {
        ok: true, state: "would_refund", amount: sendPaise / 100, paymentStatus: payStatus,
        detail: `captured ₹${captured / 100}, already refunded ₹${refundedAlready / 100}`,
      };
    }

    try {
      const refund = await razorpay.payments.refund(paymentId, {
        amount: sendPaise,
        notes:  { bookingId: String(bookingId || ""), reason: String(reason || "").slice(0, 250) },
        speed:  "normal",
      });
      await save({
        refundId:        refund.id,
        refundStatus:    "initiated",
        refundAmount:    sendPaise / 100,
        refundError:     admin.firestore.FieldValue.delete(),
        refundInitiated: stamp(),
      });
      return { ok: true, state: "initiated", refundId: refund.id, amount: sendPaise / 100 };
    } catch (e) {
      const msg = errMsg(e);
      console.error("Refund rejected by Razorpay - server.js", bookingId, msg);
      await save({
        refundStatus:   "failed",
        refundError:    msg,
        refundFailedAt: stamp(),
        refundAttempts: admin.firestore.FieldValue.increment(1),
      });
      return { ok: false, state: "failed", error: msg };
    }
  }

  // =======================================================
  // ✅ HELPERS
  // =======================================================
  function parseHour(slot) {
    const startPart = slot.split("-")[0].trim();
    const timeParts = startPart.match(/(\d{1,2})(?::(\d{2}))?\s*(AM|PM)/i);
    let hour = 0;
    if (timeParts) {
      hour = parseInt(timeParts[1]);
      const meridiem = timeParts[3].toUpperCase();
      if (meridiem === "PM" && hour < 12) hour += 12;
      if (meridiem === "AM" && hour === 12) hour = 0;
    }
    return hour;
  }

  // ── Advance Pricing: weekday/weekend detection + rate lookup ─────────────
  // Falls back to legacy dayPrice/nightPrice whenever advancePricingEnabled
  // is false, or when no time slot in priceSlabs covers the given hour.
  function getDayType(dateString) {
    try {
      const d = new Date(dateString);
      if (isNaN(d.getTime())) return "weekday";
      const day = d.getDay(); // 0 = Sun, 6 = Sat
      return (day === 0 || day === 6) ? "weekend" : "weekday";
    } catch {
      return "weekday";
    }
  }

  function getHourlyRate(turf, hour, dayType) {
    const advancePricingOn = turf?.advancePricingEnabled === true;
    const slabs = advancePricingOn ? turf?.priceSlabs?.[dayType] : null;
    if (Array.isArray(slabs) && slabs.length > 0) {
      const match = slabs.find((s) => hour >= Number(s.start) && hour < Number(s.end));
      if (match) {
        const rate = Number(match.rate);
        if (!isNaN(rate) && rate >= 0) return rate;
      }
    }
    const fallback = hour >= 6 && hour < 18
      ? parseFloat(turf?.dayPrice || turf?.price || 0)
      : parseFloat(turf?.nightPrice || turf?.price || 0);
    return isNaN(fallback) ? 0 : fallback;
  }

  function parseTimePart(t) {
    const parts = String(t).trim().split(" ");
    const [hStr, mStr] = (parts[0] || "0:0").split(":");
    let h = Number(hStr);
    const m = Number(mStr || 0);
    const period = (parts[1] || "").toUpperCase();
    if (period === "PM" && h !== 12) h += 12;
    if (period === "AM" && h === 12) h = 0;
    return h * 60 + m;
  }

    // Late-night turfs (closingTime > 24): "12:30 AM" belongs to the SAME turf day,
  // so it counts as 24:30 (1470 min) instead of 0:30 (30 min)
  function turfMinutes(turf, t) {
    const m       = parseTimePart(t);
    const openMin = Number(turf?.openingTime || 0) * 60;
    const close   = Number(turf?.closingTime ?? 24);
    return close > 24 && m < openMin ? m + 1440 : m;
  }

  function formatMinutes(mins) {
    let h = Math.floor(mins / 60);
    const m = mins % 60;
    const suffix = h >= 12 ? "PM" : "AM";
    if (h > 12) h -= 12;
    if (h === 0) h = 12;
    return `${h}:${String(m).padStart(2, "0")} ${suffix}`;
  }

  function getProfessionalSlotRange(slots = []) {
    if (!Array.isArray(slots) || !slots.length) return "";
    const parsed = slots
      .map((slot) => {
        const parts = slot.split(" - ");
        if (parts.length < 2) return null;
        return { start: parseTimePart(parts[0]), end: parseTimePart(parts[1]) };
      })
      .filter(Boolean);
    if (!parsed.length) return "";
    parsed.sort((a, b) => a.start - b.start);
    return `${formatMinutes(parsed[0].start)} – ${formatMinutes(parsed[parsed.length - 1].end)}`;
  }

  function parseSlotTimeMins(t) {
    const parts = String(t).trim().split(" ");
    const [hStr, mStr] = (parts[0] || "0:0").split(":");
    let h = Number(hStr);
    const mins = Number(mStr || 0);
    const period = (parts[1] || "").toUpperCase();
    if (period === "PM" && h !== 12) h += 12;
    if (period === "AM" && h === 12) h = 0;
    return h * 60 + mins;
  }

  // ── 🪙 Coin credit helpers (India time, works on a UTC server) ──────────────

  // Booking day as {y,m,d} from dateString ("2026-10-27"), else from booking.date
  function bookingDayYMD(booking) {
    const ds  = String(booking.dateString || "");
    const iso = ds.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (iso) return { y: Number(iso[1]), m: Number(iso[2]), d: Number(iso[3]) };
    const bd = booking.date?.toDate ? booking.date.toDate() : new Date(ds);
    if (isNaN(bd.getTime())) return null;
    return { y: bd.getUTCFullYear(), m: bd.getUTCMonth() + 1, d: bd.getUTCDate() };
  }

  // Midnight (India) of the booking day, as a real UTC timestamp in ms
  function istMidnightMs(ymd) {
    return Date.UTC(ymd.y, ymd.m - 1, ymd.d) - IST_OFFSET_MIN * 60 * 1000;
  }

  // When the booking's LAST slot ends, in real time.
  // openMin = turf opening time in minutes; slots that start before it
  // (e.g. "12:30 AM" at a late-night turf) belong to the next morning.
  function slotEndTimeIST(booking, openMin = 0) {
    const ymd = bookingDayYMD(booking);
    if (!ymd) return null;
    const slots = Array.isArray(booking.selectedSlots) ? booking.selectedSlots : [];
    let latestEnd = -1;
    for (const slot of slots) {
      const [startPart, endPart] = String(slot).split(" - ").map((x) => (x || "").trim());
      if (!startPart || !endPart) continue;
      let start = parseSlotTimeMins(startPart);
      let end   = parseSlotTimeMins(endPart);
      if (openMin > 0 && start < openMin) { start += 1440; end += 1440; }
      if (end <= start) end += 1440; // "11:30 PM - 12:00 AM" ends at 24:00
      if (end > latestEnd) latestEnd = end;
    }
    if (latestEnd < 0) return null;
    return new Date(istMidnightMs(ymd) + latestEnd * 60 * 1000);
  }

  // Claim a booking so two credit runs can never credit it twice
  async function claimCoinCredit(ref) {
    return db.runTransaction(async (t) => {
      const fresh = await t.get(ref);
      if (fresh.data()?.coinStatus !== "pending") return false;
      t.update(ref, { coinStatus: "crediting" });
      return true;
    });
  }

  async function getCancellationWindowHours() {
    try {
      const snap = await db.collection("appConfig").doc("booking").get();
      if (!snap.exists) return 2;
      const hours = Number(snap.data()?.cancellationWindowHours);
      if (isNaN(hours) || hours < 0 || hours > 24) return 2;
      return hours;
    } catch (e) {
      console.warn("getCancellationWindowHours fallback to 2: - server.js:314", e.message);
      return 2;
    }
  }

  // =======================================================
  // 🔐 AUTH MIDDLEWARE
  // =======================================================
  function requireAdminSecret(req, res, next) {
    const secret = req.headers["x-admin-secret"];
    if (!secret || secret !== process.env.ADMIN_SECRET) {
      return res.status(401).json({ success: false, error: "Unauthorized" });
    }
    next();
  }

  async function requireAdminOrOwner(req, res, next) {
    const token = (req.headers["authorization"] || "").replace("Bearer ", "").trim();
    if (!token) return res.status(401).json({ success: false, error: "Missing authorization token" });
    try {
      const decoded = await admin.auth().verifyIdToken(token);
      const userDoc = await db.collection("users").doc(decoded.uid).get();
      if (!userDoc.exists) return res.status(401).json({ success: false, error: "User not found" });
      const role = userDoc.data().role;
      if (role !== "admin" && role !== "owner") {
        return res.status(403).json({ success: false, error: "Forbidden — admin or owner only" });
      }
      req.callerUid  = decoded.uid;
      req.callerRole = role;
      next();
    } catch (e) {
      return res.status(401).json({ success: false, error: "Invalid or expired token" });
    }
  }

  async function requireLeagueOwnerOrAdmin(req, res, next) {
    const token = (req.headers["authorization"] || "").replace("Bearer ", "").trim();
    if (!token) return res.status(401).json({ success: false, error: "Missing authorization token" });
    try {
      const decoded = await admin.auth().verifyIdToken(token);
      const userDoc = await db.collection("users").doc(decoded.uid).get();
      if (!userDoc.exists) return res.status(401).json({ success: false, error: "User not found" });
      // Every signed-in member may host (players, league owners, turf owners
      // and their staff). Each route still checks that the caller organises
      // the league or match it changes. A user doc without a role is a player.
      const role = userDoc.data().role || "user";
      req.callerUid  = decoded.uid;
      req.callerRole = role;
      req.callerName = userDoc.data().name || "";
      next();
    } catch {
      return res.status(401).json({ success: false, error: "Invalid or expired token" });
    }
  }

  // Any authenticated Firebase user (used for player profile creation)
  async function requireAuth(req, res, next) {
    const token = (req.headers["authorization"] || "").replace("Bearer ", "").trim();
    if (!token) return res.status(401).json({ success: false, error: "Missing authorization token" });
    try {
      const decoded = await admin.auth().verifyIdToken(token);
      req.callerUid = decoded.uid;
      next();
    } catch {
      return res.status(401).json({ success: false, error: "Invalid or expired token" });
    }
  }

  // =======================================================
  // ✅ VALIDATE PROMO
  // =======================================================
  app.post("/validate-promo", promoLimiter, async (req, res) => {
    try {
      const { code, userId, turfId, onlineAmount, bookingType } = req.body;

      if (!code || !userId || !turfId || onlineAmount === undefined) {
        return res.status(400).json({ success: false, error: "Missing required fields" });
      }

      const promoSnap = await db
        .collection("promoCodes")
        .where("code", "==", String(code).trim().toUpperCase())
        .where("active", "==", true)
        .limit(1)
        .get();

      if (promoSnap.empty) {
        return res.status(404).json({ success: false, error: "Invalid or expired promo code" });
      }

      const promoDoc = promoSnap.docs[0];
      const promo    = promoDoc.data();
      const promoId  = promoDoc.id;
      const now      = new Date();

      const validFrom = promo.validFrom?.toDate ? promo.validFrom.toDate() : new Date(promo.validFrom);
      const validTo   = promo.validTo?.toDate   ? promo.validTo.toDate()   : new Date(promo.validTo);
      if (now < validFrom) return res.status(400).json({ success: false, error: "This promo code is not active yet" });
      if (now > validTo)   return res.status(400).json({ success: false, error: "This promo code has expired" });

      if (promo.totalUses > 0 && promo.usedCount >= promo.totalUses) {
        return res.status(400).json({ success: false, error: "This promo code has reached its usage limit" });
      }

      if (promo.perUserLimit > 0) {
        const usageSnap = await db.collection("promoUsage")
          .where("promoId", "==", promoId).where("userId", "==", userId).get();
        if (usageSnap.size >= promo.perUserLimit) {
          return res.status(400).json({
            success: false,
            error: promo.perUserLimit === 1
              ? "You have already used this promo code"
              : `You can only use this code ${promo.perUserLimit} times`,
          });
        }
      }

      if (Array.isArray(promo.applicableTurfs) && promo.applicableTurfs.length > 0) {
        if (!promo.applicableTurfs.includes(turfId)) {
          return res.status(400).json({ success: false, error: "This promo code is not valid for this turf" });
        }
      }

      if (promo.paymentType && promo.paymentType !== "both") {
        if (promo.paymentType !== bookingType) {
          const label = promo.paymentType === "full" ? "full payment" : "advance payment";
          return res.status(400).json({ success: false, error: `This promo is only valid for ${label} bookings` });
        }
      }

      if (promo.minBookingAmount > 0 && onlineAmount < promo.minBookingAmount) {
        return res.status(400).json({
          success: false,
          error: `Minimum booking amount of ₹${promo.minBookingAmount} required for this promo`,
        });
      }

      // Target slot check
      if (Array.isArray(promo.targetSlots) && promo.targetSlots.length > 0) {
        const userSlots = Array.isArray(req.body.selectedSlots) ? req.body.selectedSlots : [];
        if (userSlots.length === 0) {
          return res.status(400).json({ success: false, error: "Please select your time slot before applying this promo code." });
        }
        const firstSlotParts     = String(userSlots[0]).split(" - ");
        const userBookingStart   = parseSlotTimeMins(firstSlotParts[0] || "");
        const hasMatch = promo.targetSlots.some((target) => {
          const parts  = String(target).split(" - ");
          const tStart = parseSlotTimeMins(parts[0] || "");
          let   tEnd   = parseSlotTimeMins(parts[1] || "");
          if (tEnd <= tStart) tEnd = 24 * 60;
          return userBookingStart >= tStart && userBookingStart < tEnd;
        });
        if (!hasMatch) {
          const slotList = promo.targetSlots.slice(0, 3).join(", ");
          return res.status(400).json({ success: false, error: `This code is only valid when booking starts in: ${slotList}` });
        }
      }

            // FIX: a venue offer on this slot always wins over promo codes.
      // Check it here too, so the app can never show a promo price the
      // payment won't honour.
      try {
        const slotsIn = Array.isArray(req.body.selectedSlots) ? req.body.selectedSlots.map(String) : [];
        if (slotsIn.length && req.body.dateString) {
          const tSnap = await db.collection("turfs").doc(String(turfId)).get();
          if (tSnap.exists) {
            const offer = await findBestOffer({
              turfId: String(turfId), turf: tSnap.data(),
              dateString: String(req.body.dateString), slots: slotsIn, userId: String(userId),
            });
            if (offer) {
              return res.status(400).json({
                success: false, offerApplies: true, offer,
                error: `"${offer.title}" is already applied to this slot. Venue offers can't be combined with promo codes.`,
              });
            }
          }
        }
      } catch (e) { console.warn("validatepromo offer check failed (nonfatal): - server.js:492", e.message); }

      let discount = 0;
      if (promo.type === "flat") {
        discount = Number(promo.value);
      } else if (promo.type === "percent") {
        discount = Math.round((onlineAmount * Number(promo.value)) / 100);
        if (promo.maxDiscount > 0) discount = Math.min(discount, promo.maxDiscount);
      }
      discount = Math.min(discount, onlineAmount);
      discount = Math.max(discount, 0);

      const finalOnlineAmount = onlineAmount - discount;

      return res.json({
        success:         true,
        promoId,
        code:            promo.code,
        discount,
        finalOnlineAmount,
        description: promo.type === "flat"
          ? `₹${promo.value} off`
          : `${promo.value}% off${promo.maxDiscount > 0 ? ` (max ₹${promo.maxDiscount})` : ""}`,
      });
    } catch (err) {
      console.error("validatepromo error: - server.js:517", err);
      return res.status(500).json({ success: false, error: err.message || "Validation failed" });
    }
  });


  
  // ===========================================================================
  // 🏷️  OWNER OFFERS (v2) — multi-turf, special dates, late-night windows,
  //     usage limits, server-side discount (Option A: comes off the TOTAL,
  //     player still pays the normal advance online, pays less at the turf).
  // ===========================================================================
  const SELF_SERVE_MAX_PERCENT = 25;
  const SELF_SERVE_MAX_RUPEES  = 300;
  const MAX_ACTIVE_OFFERS_PER_OWNER = 30;
  const IST_OFFSET_MIN = 330;

  function isWithinSelfServe(type, value, maxDiscount) {
    if (type === "flat") return value <= SELF_SERVE_MAX_RUPEES;
    // A % offer needs a cap too, or 20% off a ₹4000 booking is ₹800.
    return value <= SELF_SERVE_MAX_PERCENT
        && maxDiscount > 0
        && maxDiscount <= SELF_SERVE_MAX_RUPEES;
  }

  // "YYYY-MM-DD" helpers — all offer dates are India dates
  const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
  const pad2 = (n) => String(n).padStart(2, "0");
  function istTodayKey() {
    const d = new Date(Date.now() + IST_OFFSET_MIN * 60000);
    return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
  }
  function addDaysKey(key, n) {
    const [y, m, d] = key.split("-").map(Number);
    const t = new Date(Date.UTC(y, m - 1, d + n));
    return `${t.getUTCFullYear()}-${pad2(t.getUTCMonth() + 1)}-${pad2(t.getUTCDate())}`;
  }
  function dowOfKey(key) {
    const [y, m, d] = key.split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  }
  // "Sun Nov 08 2026" (booking dateString) → "2026-11-08"
  function keyFromDateString(ds) {
    const d = new Date(String(ds));
    if (isNaN(d.getTime())) return null;
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }
  const istStart = (key) => new Date(`${key}T00:00:00+05:30`);
  const istEnd   = (key) => new Date(`${key}T23:59:59+05:30`);

  function offerTurfIds(o) {
    if (Array.isArray(o.turfIds) && o.turfIds.length) return o.turfIds.map(String);
    return o.turfId ? [String(o.turfId)] : [];
  }
  function offerFromKey(o) {
    if (o.validFromKey) return o.validFromKey;
    const d = o.validFrom?.toDate ? o.validFrom.toDate() : (o.validFrom ? new Date(o.validFrom) : null);
    if (!d || isNaN(d.getTime())) return "0000-00-00";
    const t = new Date(d.getTime() + IST_OFFSET_MIN * 60000);
    return `${t.getUTCFullYear()}-${pad2(t.getUTCMonth() + 1)}-${pad2(t.getUTCDate())}`;
  }
  function offerToKey(o) {
    if (o.validToKey) return o.validToKey;
    const d = o.validTo?.toDate ? o.validTo.toDate() : (o.validTo ? new Date(o.validTo) : null);
    if (!d || isNaN(d.getTime())) return "9999-12-31";
    const t = new Date(d.getTime() + IST_OFFSET_MIN * 60000);
    return `${t.getUTCFullYear()}-${pad2(t.getUTCMonth() + 1)}-${pad2(t.getUTCDate())}`;
  }
  // Does the offer run on this date (YYYY-MM-DD)?
  function offerRunsOn(o, key) {
    if (!key) return false;
    if (o.scheduleType === "dates") {
      return Array.isArray(o.specialDates) && o.specialDates.includes(key);
    }
    if (key < offerFromKey(o) || key > offerToKey(o)) return false;
    const days = Array.isArray(o.allowedDays) ? o.allowedDays : [];
    return days.length === 0 || days.includes(dowOfKey(key));
  }
  function offerIsLive(o) {
    return o.active !== false && (o.status === "approved" || o.status === undefined);
  }

  // Time window "11:00 PM - 3:00 AM" → [1380, 1620] (end past midnight allowed)
  function windowRange(w) {
    const parts = String(w).split("-").map((x) => x.trim());
    if (parts.length < 2) return null;
    const a = parseTimePart(parts[0]);
    let b = parseTimePart(parts[1]);
    if (b <= a) b += 1440;
    return [a, b];
  }
  function slotInWindows(turf, slot, windows) {
    if (!windows.length) return true;
    const [sa, sb] = String(slot).split(" - ");
    const s = turfMinutes(turf, sa);
    let e = turfMinutes(turf, sb);
    if (e <= s) e += 1440;
    return windows.some(([ws, we]) =>
      (s >= ws && e <= we) || (s >= ws + 1440 && e <= we + 1440) || (s + 1440 >= ws && e + 1440 <= we));
  }

  // Same per-slot pricing as /create-order
  function priceSlots(turf, dateString, slots, specialPrices) {
    const dayType = getDayType(dateString);
    return slots.map((slot) => {
      const special = specialPrices.find((s) => String(s.slotTime).trim() === String(slot).trim());
      if (special) return Number(special.price) || 0;
      return getHourlyRate(turf, parseHour(slot), dayType) / 2;
    });
  }

  // Rupee discount this offer gives on this booking (0 = does not apply)
  function offerDiscountFor(o, turf, slots, slotPrices, total) {
    if (Number(o.minBookingAmount || 0) > 0 && total < Number(o.minBookingAmount)) return 0;
    const windows = (Array.isArray(o.targetSlots) ? o.targetSlots : []).map(windowRange).filter(Boolean);
    let eligible = 0;
    slots.forEach((sl, i) => { if (slotInWindows(turf, sl, windows)) eligible += slotPrices[i]; });
    if (eligible <= 0) return 0;
    let d = 0;
    if (o.type === "flat") d = Math.min(Number(o.value) || 0, eligible);
    else {
      d = Math.round((eligible * (Number(o.value) || 0)) / 100);
      if (Number(o.maxDiscount) > 0) d = Math.min(d, Number(o.maxDiscount));
    }
    return Math.max(0, Math.min(Math.round(d), Math.max(Math.round(total) - 1, 0)));
  }

  async function userCanUseOffer(o, offerId, userId) {
    if (Number(o.totalUses || 0) > 0 && Number(o.usedCount || 0) >= Number(o.totalUses)) return false;
    if (!userId) return true; // shown as "available" before login; checked again at payment
    if (Number(o.perUserLimit || 0) > 0) {
      const used = await db.collection("offerUsage")
        .where("offerId", "==", offerId).where("userId", "==", userId).get();
      const active = used.docs.filter((d) => d.data().status !== "cancelled").length;
      if (active >= Number(o.perUserLimit)) return false;
    }
    if (o.firstBookingOnly === true) {
      const prev = await db.collection("bookings").where("userId", "==", userId).limit(10).get();
      if (prev.docs.some((d) => d.data().status !== "cancelled")) return false;
    }
    return true;
  }

  async function loadTurfOffers(turfId) {
    const [a, b] = await Promise.all([
      db.collection("offers").where("turfIds", "array-contains", String(turfId)).get(),
      db.collection("offers").where("turfId", "==", String(turfId)).get(),
    ]);
    const map = new Map();
    [...a.docs, ...b.docs].forEach((d) => map.set(d.id, { id: d.id, ...d.data() }));
    return [...map.values()].filter((o) => offerTurfIds(o).includes(String(turfId)));
  }

  // The best offer for this exact booking, or null. Server is the only judge.
  async function findBestOffer({ turfId, turf, dateString, slots, userId, specialPrices }) {
    const key = keyFromDateString(dateString);
    if (!key || !Array.isArray(slots) || !slots.length) return null;
    if (!specialPrices) {
      const sp = await db.collection("specialPrices")
        .where("turfId", "==", turfId).where("date", "==", dateString).get();
      specialPrices = sp.docs.map((d) => d.data());
    }
    const prices = priceSlots(turf, dateString, slots, specialPrices);
    const total = prices.reduce((a, b) => a + b, 0);
    if (total <= 0) return null;

    const offers = (await loadTurfOffers(turfId)).filter((o) => offerIsLive(o) && offerRunsOn(o, key));
    let best = null;
    for (const o of offers) {
      const discount = offerDiscountFor(o, turf, slots, prices, total);
      if (discount <= 0) continue;
      if (best && discount <= best.discount) continue;
      if (!(await userCanUseOffer(o, o.id, userId))) continue;
      best = {
        offerId: o.id,
        title: o.title || "Offer",
        tag: o.tag || "",
        discount,
        description: o.type === "flat"
          ? `₹${o.value} off`
          : `${o.value}% off${Number(o.maxDiscount) > 0 ? ` (max ₹${o.maxDiscount})` : ""}`,
        total: Math.round(total),
      };
    }
    return best;
  }

  // Public, display-safe shape of an offer (no owner data)
  function publicOffer(o) {
    return {
      offerId: o.id, title: o.title || "Offer", tag: o.tag || "",
      type: o.type, value: o.value, maxDiscount: o.maxDiscount || 0,
      minBookingAmount: o.minBookingAmount || 0,
      turfIds: offerTurfIds(o),
      scheduleType: o.scheduleType === "dates" ? "dates" : "weekly",
      specialDates: Array.isArray(o.specialDates) ? o.specialDates : [],
      allowedDays: Array.isArray(o.allowedDays) ? o.allowedDays : [],
      validFromKey: offerFromKey(o), validToKey: offerToKey(o),
      targetSlots: Array.isArray(o.targetSlots) ? o.targetSlots : [],
      firstBookingOnly: o.firstBookingOnly === true,
    };
  }

  // Validates and normalises an offer payload. Returns { error } or { data }.
  function buildOfferData(body, { partial = false } = {}) {
    const out = {};

    if (body.title !== undefined || !partial) {
      const title = String(body.title || "").trim();
      if (!title) return { error: "Offer name is required." };
      if (title.length > 60) return { error: "Offer name must be 60 characters or less." };
      out.title = title;
    }

    if (body.tag !== undefined) {
      const tag = String(body.tag || "").trim();
      if (tag.length > 24) return { error: "Tag must be 24 characters or less." };
      out.tag = tag;
    }

    const touchesDiscount =
      body.type !== undefined || body.value !== undefined || body.maxDiscount !== undefined;
    if (touchesDiscount || !partial) {
      const type = String(body.type || "").trim();
      if (type !== "flat" && type !== "percent") return { error: "Discount type must be 'flat' or 'percent'." };
      const value = Number(body.value);
      if (!Number.isFinite(value) || value <= 0) return { error: "Discount must be a number greater than 0." };
      if (type === "percent" && value > 100) return { error: "Percentage cannot be more than 100." };
      if (type === "flat" && value > 100000) return { error: "That discount amount looks wrong." };
      const maxDiscount = type === "percent"
        ? (Number(body.maxDiscount) > 0 ? Number(body.maxDiscount) : SELF_SERVE_MAX_RUPEES)
        : 0;
      if (!Number.isFinite(maxDiscount) || maxDiscount < 0) return { error: "Maximum discount cap is not a valid number." };
      out.type = type;
      out.value = Math.round(value);
      out.maxDiscount = Math.round(maxDiscount);
    }

    if (body.minBookingAmount !== undefined || !partial) {
      const min = Number(body.minBookingAmount) || 0;
      if (min < 0) return { error: "Minimum booking amount cannot be negative." };
      out.minBookingAmount = Math.round(min);
    }

    // ── schedule: these fields move together ──
    const touchesSchedule = ["scheduleType", "specialDates", "allowedDays", "validFrom", "validTo"]
      .some((k) => body[k] !== undefined);
    if (touchesSchedule || !partial) {
      const scheduleType = body.scheduleType === "dates" ? "dates" : "weekly";
      out.scheduleType = scheduleType;
      if (scheduleType === "dates") {
        const raw = Array.isArray(body.specialDates) ? body.specialDates : [];
        const dates = [...new Set(raw.map((x) => String(x).trim()))].filter((x) => DATE_KEY_RE.test(x)).sort();
        if (!dates.length) return { error: "Pick at least one date." };
        if (dates.length !== raw.length) return { error: "Some dates are not valid." };
        if (dates.length > 60) return { error: "Pick 60 dates or fewer." };
        if (dates[dates.length - 1] > addDaysKey(istTodayKey(), 730)) return { error: "Dates must be within the next two years." };
        out.specialDates = dates;
        out.allowedDays = [];
        out.validFromKey = dates[0];
        out.validToKey = dates[dates.length - 1];
      } else {
        const days = Array.isArray(body.allowedDays) ? body.allowedDays : [];
        const clean = [...new Set(days.map(Number))].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6);
        if (clean.length !== days.length) return { error: "Days of the week are not valid." };
        const from = String(body.validFrom || "");
        const to = String(body.validTo || "");
        if (!DATE_KEY_RE.test(from)) return { error: "Start date is not valid." };
        if (!DATE_KEY_RE.test(to)) return { error: "End date is not valid." };
        if (to < from) return { error: "End date must be on or after the start date." };
        if (to > addDaysKey(from, 730)) return { error: "An offer can run for two years at most." };
        out.allowedDays = clean.sort((a, b) => a - b);   // [] = every day
        out.specialDates = [];
        out.validFromKey = from;
        out.validToKey = to;
      }
      out.validFrom = admin.firestore.Timestamp.fromDate(istStart(out.validFromKey));
      out.validTo   = admin.firestore.Timestamp.fromDate(istEnd(out.validToKey));
    }

    if (body.targetSlots !== undefined || !partial) {
      const slots = Array.isArray(body.targetSlots) ? body.targetSlots : [];
      if (slots.length > 12) return { error: "That's too many time windows (max 12)." };
      const clean = slots.map((sv) => String(sv).trim()).filter(Boolean);
      const shape = /^\d{1,2}:\d{2}\s*(AM|PM)\s*-\s*\d{1,2}:\d{2}\s*(AM|PM)$/i;
      for (const sv of clean) {
        if (!shape.test(sv)) return { error: `Time window "${sv}" is not in a format we understand.` };
      }
      out.targetSlots = clean;                          // [] = all day
    }

    if (body.totalUses !== undefined || !partial) {
      const total = Number(body.totalUses) || 0;
      if (total < 0) return { error: "Redemption limit cannot be negative." };
      out.totalUses = Math.round(total);                // 0 = unlimited
    }
    if (body.perUserLimit !== undefined || !partial) {
      const n = Number(body.perUserLimit) || 0;
      if (n < 0 || n > 100) return { error: "Per-player limit is not valid." };
      out.perUserLimit = Math.round(n);                 // 0 = unlimited
    }
    if (body.firstBookingOnly !== undefined || !partial) {
      out.firstBookingOnly = body.firstBookingOnly === true;
    }

    if (body.active !== undefined) out.active = !!body.active;
    return { data: out };
  }

  // Confirms the caller manages every turf in the list (admins: any, but all
  // turfs must belong to the same owner).
  async function assertTurfsAccess(turfIds, callerUid, callerRole) {
    const ids = [...new Set((Array.isArray(turfIds) ? turfIds : []).map(String).filter(Boolean))];
    if (!ids.length) return { error: "Pick at least one turf." };
    if (ids.length > 30) return { error: "Too many turfs in one offer." };
    const docs = await Promise.all(ids.map((id) => db.collection("turfs").doc(id).get()));
    let ownerId = null;
    const names = [];
    for (const d of docs) {
      if (!d.exists) return { error: "One of the turfs does not exist." };
      const t = d.data();
      if (callerRole !== "admin" && t.ownerId !== callerUid) return { error: "You don't manage one of these turfs." };
      if (ownerId && t.ownerId !== ownerId) return { error: "All turfs in one offer must belong to the same owner." };
      ownerId = t.ownerId || callerUid;
      names.push(t.name || "");
    }
    return { turfIds: ids, turfNames: names, ownerId };
  }

  // ===========================================================================
  // ➕ CREATE OFFER
  // ===========================================================================
  app.post("/create-offer", offerLimiter, requireAdminOrOwner, async (req, res) => {
    try {
      const ids = Array.isArray(req.body.turfIds) && req.body.turfIds.length ? req.body.turfIds : [req.body.turfId];
      const access = await assertTurfsAccess(ids, req.callerUid, req.callerRole);
      if (access.error) return res.status(403).json({ success: false, error: access.error });

      const built = buildOfferData(req.body, { partial: false });
      if (built.error) return res.status(400).json({ success: false, error: built.error });
      const data = built.data;

      const existing = await db.collection("offers")
        .where("ownerId", "==", access.ownerId).where("active", "==", true).get();
      const liveCount = existing.docs.filter((d) => offerToKey(d.data()) >= istTodayKey()).length;
      if (liveCount >= MAX_ACTIVE_OFFERS_PER_OWNER) {
        return res.status(400).json({ success: false, error: `You already have ${MAX_ACTIVE_OFFERS_PER_OWNER} running offers. Pause or delete some first.` });
      }

      // ⬇️ THE GATE. The client never sends status — the server decides.
      const status = req.callerRole === "admin" || isWithinSelfServe(data.type, data.value, data.maxDiscount)
        ? "approved" : "pending";

      const ref = await db.collection("offers").add({
        ...data,
        ownerId:      access.ownerId,
        turfIds:      access.turfIds,
        turfNames:    access.turfNames,
        turfId:       access.turfIds[0],          // older app versions read this
        turfName:     access.turfNames[0] || "",
        active:       data.active !== undefined ? data.active : true,
        status,
        usedCount:    0,
        discountGiven: 0,
        createdBy:    req.callerRole === "admin" ? "admin" : "owner",
        createdAt:    admin.firestore.FieldValue.serverTimestamp(),
        updatedAt:    admin.firestore.FieldValue.serverTimestamp(),
      });

      _badgeCache.at = 0;
      return res.json({ success: true, offerId: ref.id, status });
    } catch (e) {
      console.error("createoffer error: - server.js:889", e);
      return res.status(400).json({ success: false, error: e.message || "Could not create the offer." });
    }
  });

  // ===========================================================================
  // ✏️  UPDATE OFFER  (edit, pause / resume, admin approve / reject)
  // ===========================================================================
  app.post("/update-offer/:offerId", offerLimiter, requireAdminOrOwner, async (req, res) => {
    try {
      const { offerId } = req.params;
      if (!offerId) return res.status(400).json({ success: false, error: "offerId is required." });

      const ref  = db.collection("offers").doc(String(offerId));
      const snap = await ref.get();
      if (!snap.exists) return res.status(404).json({ success: false, error: "Offer not found." });
      const current = snap.data();
      if (req.callerRole !== "admin" && current.ownerId !== req.callerUid) {
        return res.status(403).json({ success: false, error: "This is not your offer." });
      }

      const keys = Object.keys(req.body || {});
      const onlyToggling = keys.length === 1 && req.body.active !== undefined;
      const adminDecision = req.callerRole === "admin" && (req.body.status === "approved" || req.body.status === "rejected")
        && keys.every((k) => ["status", "rejectionReason"].includes(k));

      const built = buildOfferData(req.body, { partial: true });
      if (built.error) return res.status(400).json({ success: false, error: built.error });
      const data = built.data;

      // Turfs changed?
      if (req.body.turfIds !== undefined) {
        const access = await assertTurfsAccess(req.body.turfIds, req.callerUid, req.callerRole);
        if (access.error) return res.status(403).json({ success: false, error: access.error });
        if (access.ownerId !== current.ownerId) return res.status(403).json({ success: false, error: "Turfs must belong to the offer's owner." });
        data.turfIds = access.turfIds;
        data.turfNames = access.turfNames;
        data.turfId = access.turfIds[0];
        data.turfName = access.turfNames[0] || "";
      }

      let status = current.status;
      if (adminDecision) {
        status = req.body.status;
      } else if (!onlyToggling) {
        const type = data.type ?? current.type;
        const value = data.value ?? current.value;
        const maxDiscount = data.maxDiscount ?? current.maxDiscount ?? 0;
        status = req.callerRole === "admin" || isWithinSelfServe(type, value, maxDiscount) ? "approved" : "pending";
      } else if (req.callerRole !== "admin" && current.status !== "approved") {
        return res.status(400).json({ success: false, error: "This offer isn't approved yet, so it can't be switched on." });
      }

      delete data.ownerId; delete data.usedCount; delete data.createdAt; delete data.createdBy; delete data.discountGiven;

      const extra = {};
      if (req.callerRole === "admin" && req.body.rejectionReason !== undefined) {
        extra.rejectionReason = String(req.body.rejectionReason || "").slice(0, 300);
      } else if (status !== "rejected" && current.rejectionReason) {
        extra.rejectionReason = admin.firestore.FieldValue.delete();
      }
      if (adminDecision) {
        extra.reviewedBy = req.callerUid;
        extra.reviewedAt = admin.firestore.FieldValue.serverTimestamp();
      }

      await ref.update({ ...data, ...extra, status, updatedAt: admin.firestore.FieldValue.serverTimestamp() });

      if (adminDecision && current.ownerId) {
        sendPushToUser(current.ownerId,
          status === "approved" ? "✅ Offer approved" : "❌ Offer not approved",
          status === "approved"
            ? `"${current.title}" is now live for players.`
            : `"${current.title}" was not approved${req.body.rejectionReason ? `: ${String(req.body.rejectionReason).slice(0, 120)}` : "."}`,
          { screen: "owner-offers", offerId: String(offerId) });
      }

      _badgeCache.at = 0;
      return res.json({ success: true, offerId: String(offerId), status });
    } catch (e) {
      console.error("updateoffer error: - server.js:969", e);
      return res.status(400).json({ success: false, error: e.message || "Could not update the offer." });
    }
  });

  // ===========================================================================
  // 🗑️  DELETE OFFER
  // ===========================================================================
  app.delete("/delete-offer/:offerId", offerLimiter, requireAdminOrOwner, async (req, res) => {
    try {
      const { offerId } = req.params;
      if (!offerId) return res.status(400).json({ success: false, error: "offerId is required." });
      const ref  = db.collection("offers").doc(String(offerId));
      const snap = await ref.get();
      if (!snap.exists) return res.status(404).json({ success: false, error: "Offer not found." });
      const current = snap.data();
      if (req.callerRole !== "admin" && current.ownerId !== req.callerUid) {
        return res.status(403).json({ success: false, error: "This is not your offer." });
      }
      _badgeCache.at = 0;
      await ref.delete();
      return res.json({ success: true, offerId: String(offerId) });
    } catch (e) {
      console.error("deleteoffer error: - server.js:992", e);
      return res.status(400).json({ success: false, error: e.message || "Could not delete the offer." });
    }
  });

  // ===========================================================================
  // 🔎 BEST OFFER for a selection (turf page calls this; display only —
  //    /create-order recomputes it before charging)
  // ===========================================================================
  app.post("/best-offer", offerLimiter, async (req, res) => {
    try {
      const { turfId, dateString, selectedSlots, userId } = req.body || {};
      if (!turfId || !dateString || !Array.isArray(selectedSlots) || !selectedSlots.length) {
        return res.json({ success: true, offer: null });
      }
      const turfDoc = await db.collection("turfs").doc(String(turfId)).get();
      if (!turfDoc.exists) return res.json({ success: true, offer: null });
      const offer = await findBestOffer({
        turfId: String(turfId), turf: turfDoc.data(), dateString: String(dateString),
        slots: selectedSlots.map(String), userId: userId ? String(userId) : null,
      });
      return res.json({ success: true, offer });
    } catch (e) {
      console.error("bestoffer error: - server.js:1015", e);
      return res.json({ success: true, offer: null }); // never block booking
    }
  });

  // ===========================================================================
  // 📣 ACTIVE OFFERS — for badges / banners / slot tags.
  //     ?turfId=X  → that turf's offers running in the next `days` days
  //     (no turfId) → every approved offer running today (home screen)
  // ===========================================================================
  app.get("/active-offers", offerLimiter, async (req, res) => {
    try {
      const turfId = req.query.turfId ? String(req.query.turfId) : null;
      const days = Math.min(Math.max(Number(req.query.days) || 1, 1), 31);
      const today = istTodayKey();
      const keys = Array.from({ length: days }, (_, i) => addDaysKey(today, i));

      let list;
      if (turfId) list = await loadTurfOffers(turfId);
      else {
        const snap = await db.collection("offers").where("status", "==", "approved").get();
        list = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      }
      const offers = list
        .filter((o) => offerIsLive(o) && keys.some((k) => offerRunsOn(o, k)))
        .filter((o) => !(Number(o.totalUses || 0) > 0 && Number(o.usedCount || 0) >= Number(o.totalUses)))
        .map((o) => ({ ...publicOffer(o), runsOn: keys.filter((k) => offerRunsOn(o, k)) }));
      return res.json({ success: true, today, offers });
    } catch (e) {
      console.error("activeoffers error: - server.js:1044", e);
      return res.json({ success: true, today: istTodayKey(), offers: [] });
    }
  });

  // ===========================================================================
  // 🏷️  TURF OFFER BADGES — one badge per turf for offers running TODAY.
  //     Used by Explore + Home. Body: { turfIds?: string[] } ({} = all turfs)
  //     Returns { offers: { [turfId]: { offerId, title, tag, type, value,
  //               maxDiscount, badge, qualifier, offerCount } } }
  // ===========================================================================
  let _badgeCache = { at: 0, data: null };
  app.post("/turf-offers", offerLimiter, async (req, res) => {
    try {
      const want = Array.isArray(req.body?.turfIds) ? new Set(req.body.turfIds.map(String)) : null;
      if (!_badgeCache.data || Date.now() - _badgeCache.at > 60 * 1000) {
        const today = istTodayKey();
        const snap = await db.collection("offers").where("status", "==", "approved").get();
        const all = {};
        const worth = (o) => o.type === "flat" ? Number(o.value || 0)
          : Math.min(Number(o.value || 0) * 10, Number(o.maxDiscount) > 0 ? Number(o.maxDiscount) : Infinity);
        snap.docs.map((d) => ({ id: d.id, ...d.data() }))
          .filter((o) => offerIsLive(o) && offerRunsOn(o, today))
          .filter((o) => !(Number(o.totalUses || 0) > 0 && Number(o.usedCount || 0) >= Number(o.totalUses)))
          .forEach((o) => {
            const wins = (o.targetSlots || []).map((w) => String(w).replace(/:00/g, "").replace(" - ", "–"));
            const qual = [wins.join(", "), Number(o.minBookingAmount) > 0 ? `min ₹${o.minBookingAmount}` : "", o.firstBookingOnly ? "first booking" : ""]
              .filter(Boolean).join(" · ");
            offerTurfIds(o).forEach((tid) => {
              const cur = all[tid];
              const badge = {
                offerId: o.id, title: o.title || "Offer", tag: o.tag || "",
                type: o.type, value: o.value, maxDiscount: o.maxDiscount || 0,
                badge: o.type === "flat" ? `₹${o.value} OFF` : `${o.value}% OFF`,
                qualifier: qual, offerCount: (cur?.offerCount || 0) + 1, _w: worth(o),
              };
              if (!cur || badge._w > cur._w) all[tid] = badge;
              else cur.offerCount += 1;
            });
          });
        Object.values(all).forEach((b) => delete b._w);
        _badgeCache = { at: Date.now(), data: all };
      }
      const data = _badgeCache.data || {};
      const out = want ? Object.fromEntries(Object.entries(data).filter(([k]) => want.has(k))) : data;
      return res.json({ success: true, offers: out });
    } catch (e) {
      console.error("turfoffers error: - server.js:1091", e);
      return res.json({ success: true, offers: {} });
    }
  });

  // Gives an offer use back when its booking is cancelled
  async function releaseOfferUse(bookingId, booking) {
    try {
      if (!booking?.offerId) return;
      const usage = await db.collection("offerUsage").where("bookingId", "==", bookingId).limit(1).get();
      if (!usage.empty && usage.docs[0].data().status === "cancelled") return;
      if (!usage.empty) {
        await usage.docs[0].ref.update({ status: "cancelled", cancelledAt: admin.firestore.FieldValue.serverTimestamp() });
      }
      await db.collection("offers").doc(String(booking.offerId)).update({
        usedCount: admin.firestore.FieldValue.increment(-1),
        discountGiven: admin.firestore.FieldValue.increment(-Number(booking.offerDiscount || 0)),
      }).catch(() => {});
    } catch (e) {
      console.warn("releaseOfferUse failed (nonfatal): - server.js:1110", e.message);
    }
  }

  // =======================================================
  // ✅ CREATE ORDER
  // =======================================================
  app.post("/create-order", orderLimiter, async (req, res) => {
    try {
      const { turfId, slots, dateString, bookingType, promoId, promoCode, usePcoins, useVcoins } = req.body;

      // ── Who is booking: taken from the login token, never from the body ──
      // New app versions send "Authorization: Bearer <token>". The booking,
      // coins and promo limits then belong to the token's user, whatever
      // userId the body says. Old app versions send no token: they can still
      // book, but can't spend coins (the body's userId could be anyone's).
      // Set REQUIRE_ORDER_TOKEN=1 on Render once most users have updated, to
      // refuse orders without a token altogether.
      // 200 + success:false on purpose: the app then shows the sentence alone.
      let userId = null;
      let tokenUser = false;
      const authToken = String(req.headers["authorization"] || "").replace("Bearer ", "").trim();
      if (authToken) {
        try {
          userId = (await admin.auth().verifyIdToken(authToken)).uid;
          tokenUser = true;
        } catch {
          return res.json({ success: false, error: "Your login has expired. Please log out and log in again, then book." });
        }
      } else {
        if (process.env.REQUIRE_ORDER_TOKEN === "1") {
          return res.json({ success: false, needsUpdate: true, error: "Please update PlayOn to book." });
        }
        userId = req.body.userId ? String(req.body.userId) : null;
        if (Number(usePcoins || 0) > 0 || Number(useVcoins || 0) > 0) {
          return res.json({ success: false, needsUpdate: true, error: "Please update PlayOn to use your coins. You can still book without coins." });
        }
      }

      if (!turfId || !dateString) return res.status(400).json({ error: "turfId and dateString required" });
      if (!Array.isArray(slots) || slots.length === 0) return res.status(400).json({ error: "slots required" });

           const turfDoc = await db.collection("turfs").doc(turfId).get();
      if (!turfDoc.exists) return res.status(404).json({ error: "Turf not found" });
      const turf = turfDoc.data();

      // ── Owners can't book their own venue ("Switch to User" side) ──
      // Stops self-bookings that would earn coins / cashback or inflate
      // revenue. 200 + success:false so every app version shows the sentence.
      if (turf.ownerId && userId && turf.ownerId === userId) {
        return res.json({ success: false, ownVenue: true, error: "This is your own venue. Owners can't book their own venue from the user side. Use Block Slots in your owner dashboard instead." });
      }

      // ── A snooker / pool club is not a turf (protects old app versions) ──
      // Builds made before the snooker work don't know venueType "snooker", so
      // on those phones a club shows as an ordinary turf card and this endpoint
      // would take the booking: money charged, no table on the record, nothing
      // on the club's table board, same half hour still sellable to someone
      // else. Clubs book only through /create-snooker-order.
      // 200, not 403, on purpose: old builds throw the RAW BODY on a non-ok
      // response, which shows the customer a popup full of JSON. With a 200 and
      // no orderId they throw order.error instead, so they see the sentence
      // alone. Either way there is no order and no payment.
      if (turf.venueType === "snooker") {
        return res.json({
          success: false,
          needsUpdate: true,
          error: "Snooker and pool clubs are booked table by table. Please update PlayOn to book here.",
        });
      }

      // ── Phone-only turfs take no online bookings (protects old app versions) ──
      if (turf.bookingMode === "phone") {
        return res.status(403).json({
          success: false,
          phoneOnly: true,
          error: "This turf takes bookings by phone only. Please update the app and call the turf to book.",
        });
      }

      // ── Paused turfs can't be booked either ──
      if (turf.active === false) {
        return res.status(403).json({
          success: false,
          error: "This turf is not taking bookings right now.",
        });
      }

            // ── Quick-slots-only turfs: booking must sit exactly on the slot grid ──
      if (turf.flexibleSlotsEnabled === false) {
        const dur      = Number(turf.slotDuration || 60);              // minutes
        const openMin  = Number(turf.openingTime || 0) * 60;
        const toMin    = (t) => turfMinutes(turf, t);                  // late-night aware
        const ranges   = slots.map((sl) => {
          const [a, b] = String(sl).split(" - ");
          const start  = toMin(a);
          let   end    = toMin(b);
          if (end <= start) end = 24 * 60;                             // "12:00 AM" end
          return { start, end };
        });
        const startMin = Math.min(...ranges.map((r) => r.start));
        const endMin   = Math.max(...ranges.map((r) => r.end));
        const onGrid   = (startMin - openMin) % dur === 0 && (endMin - startMin) % dur === 0;
        if (!onGrid) {
          return res.status(400).json({
            success: false,
            error: `This turf only takes fixed ${dur}-minute slots. Please update the app and pick a Quick Slot.`,
          });
        }
      }

            // ── Late-night (after 12 AM) checks ──
      const closeHr = Number(turf.closingTime ?? 24) || 24;
      if (closeHr > 24) {
        let hasLate = false;
        for (const sl of slots) {
          const [a, b] = String(sl).split(" - ");
          const s = turfMinutes(turf, a);
          let   e = turfMinutes(turf, b);
          if (e <= s) e = 24 * 60;
          if (e > closeHr * 60) {
            return res.status(400).json({ success: false, error: "This slot is after the turf's closing time." });
          }
          if (e > 24 * 60) hasLate = true;
        }

        // Owner's cutoff: late-night booking closes N hours before 12 AM (India time)
        const cutoff = Number(turf.lateCutoffHours || 0);
        if (hasLate && cutoff > 0) {
          const d = new Date(dateString);
          const deadline = Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), 24 - cutoff, 0, 0) - 330 * 60 * 1000;
          if (Date.now() >= deadline) {
            return res.status(400).json({
              success: false, lateClosed: true,
              error: "Late-night booking for this date is closed. Please call the turf.",
            });
          }
        }
      }

      const specialSnap = await db.collection("specialPrices")
        .where("turfId", "==", turfId).where("date", "==", dateString).get();
      const specialPrices = specialSnap.docs.map((d) => d.data());

      const bookingSnap = await db.collection("bookings")
        .where("turfId", "==", turfId).where("dateString", "==", dateString).get();
      const bookedSlots = bookingSnap.docs.map((d) => d.data())
        .filter((b) => b.status !== "cancelled").flatMap((b) => b.selectedSlots || []);

      const blockSnap = await db.collection("blockedSlots")
        .where("turfId", "==", turfId).where("date", "==", dateString).get();
      const blockedSlots = blockSnap.docs.flatMap((d) => d.data().slots || []);

      const lockSnap = await db.collection("slotLocks")
        .where("turfId", "==", turfId).where("dateString", "==", dateString).get();
      const now = new Date();
      const lockedByOthers = lockSnap.docs.map((d) => d.data())
        .filter((l) => {
          const expiry = l.expiresAt?.toDate?.() || new Date(l.expiresAt);
          return l.userId !== userId && expiry > now;
        })
        .map((l) => l.slotTime);

      const taken = [...bookedSlots, ...blockedSlots, ...lockedByOthers].map((s) => String(s).trim());
      for (const slot of slots) {
        if (taken.includes(String(slot).trim())) {
          return res.status(409).json({
            success: false, slotConflict: true,
            error: "This slot is no longer available.",
            message: "Another user has already booked this slot or it has been blocked by the venue. Please select a different slot.",
          });
        }
      }

      const dayType = getDayType(dateString);
      let totalAmount = 0;
      for (const slot of slots) {
        const special = specialPrices.find((s) => String(s.slotTime).trim() === String(slot).trim());
        if (special) {
          totalAmount += Number(special.price);
        } else {
          const hour = parseHour(slot);
          const hourlyPrice = getHourlyRate(turf, hour, dayType);
          totalAmount += hourlyPrice / 2;
        }
      }
      if (totalAmount <= 0) return res.status(400).json({ error: "Invalid amount" });

      const finalBookingType = String(bookingType).trim().toLowerCase() === "full" ? "full" : "advance";

      // ── Venue offer (Option A): comes off the TOTAL. Player still pays the
      //    normal advance online and pays less at the turf. Offers block promo codes.
      let bestOffer = null;
      try {
        bestOffer = await findBestOffer({ turfId, turf, dateString, slots, userId, specialPrices });
      } catch (e) { console.warn("offer lookup failed (nonfatal): - server.js:1270", e.message); }
      const offerDiscount = bestOffer ? Math.min(Number(bestOffer.discount || 0), Math.max(totalAmount - 1, 0)) : 0;
      const originalAmount = totalAmount;
      if (offerDiscount > 0) totalAmount = totalAmount - offerDiscount;

      // ── Promo code: the server works the discount out itself ──
      // Never take a discount amount from the app (anyone could send ₹9999
      // off). No promoId = no discount. With a promoId, the same checks as
      // /validate-promo run again here, and the amount is recalculated the
      // same way /verify-payment re-checks it (percent of the total).
      let promoDiscount = 0;
      let appliedPromoId = null;
      let appliedPromoCode = null;
      if (offerDiscount === 0 && promoId) {
        const promoSnap = await db.collection("promoCodes").doc(String(promoId)).get();
        const promo = promoSnap.exists ? promoSnap.data() : null;
        const promoFail = (msg) => res.json({ success: false, promoInvalid: true, error: msg });   // 200: app shows the sentence alone
        if (!promo || promo.active === false) return promoFail("This promo code is no longer valid. Please remove it and try again.");
        const pNow  = new Date();
        const pFrom = promo.validFrom?.toDate ? promo.validFrom.toDate() : new Date(promo.validFrom);
        const pTo   = promo.validTo?.toDate   ? promo.validTo.toDate()   : new Date(promo.validTo);
        if (pNow < pFrom || pNow > pTo) return promoFail("This promo code has expired. Please remove it and try again.");
        if (promo.totalUses > 0 && promo.usedCount >= promo.totalUses) return promoFail("This promo code has reached its usage limit.");
        if (Array.isArray(promo.applicableTurfs) && promo.applicableTurfs.length > 0 && !promo.applicableTurfs.includes(turfId)) {
          return promoFail("This promo code is not valid for this turf.");
        }
        if (promo.paymentType && promo.paymentType !== "both" && promo.paymentType !== finalBookingType) {
          return promoFail(`This promo is only valid for ${promo.paymentType === "full" ? "full payment" : "advance payment"} bookings.`);
        }
        if (promo.minBookingAmount > 0 && totalAmount < promo.minBookingAmount) {
          return promoFail(`Minimum booking amount of ₹${promo.minBookingAmount} required for this promo.`);
        }
        if (promo.perUserLimit > 0) {
          if (!userId) return promoFail("Please log in to use a promo code.");
          const usageSnap = await db.collection("promoUsage")
            .where("promoId", "==", String(promoId)).where("userId", "==", userId).get();
          if (usageSnap.size >= promo.perUserLimit) return promoFail("You have already used this promo code.");
        }
        let d = 0;
        if (promo.type === "flat") d = Number(promo.value);
        else if (promo.type === "percent") {
          d = Math.round((totalAmount * Number(promo.value)) / 100);
          if (promo.maxDiscount > 0) d = Math.min(d, promo.maxDiscount);
        }
        promoDiscount    = Math.max(Math.min(Number(d) || 0, totalAmount), 0);
        // Rounding: if the app's number is within ₹1 of ours, keep the app's,
        // so the price the player saw doesn't jump by ₹1 (verify allows ₹1 too).
        const appDiscount = Number(req.body.discount);
        if (Number.isFinite(appDiscount) && appDiscount >= 0 && Math.abs(appDiscount - promoDiscount) <= 1) {
          promoDiscount = Math.min(appDiscount, totalAmount);
        }
        appliedPromoId   = String(promoId);
        appliedPromoCode = promo.code || promoCode || null;
      }

      let advanceAmount = 0;
  if (finalBookingType === "full") {
    advanceAmount = Math.max(Number(totalAmount) - promoDiscount, 1);
  } else {
    advanceAmount = Number(turf.bookingPrice || 0);
    // Same rule the app shows: bookings longer than 2 hours pay 1.5× advance
    if (slots.length / 2 > 2) advanceAmount = Math.round(advanceAmount * 1.5);
    if (advanceAmount > totalAmount) advanceAmount = totalAmount;
    advanceAmount = Math.max(advanceAmount - promoDiscount, 1);
  }

// ── Coin discount (PCoin + VCoin) ────────────────────────────────────────────
  // 🔒 SECURITY FIX: usePcoins/useVcoins come straight from the client and
  // must NEVER be trusted at face value — always clamp to the user's REAL
  // wallet balance (pcoinWallets / vcoinWallets) before letting them reduce
  // the amount charged. Without this, anyone could request usePcoins:999999
  // and get a free discount regardless of what they've actually earned.
  const requestedPcoins = Math.max(Number(usePcoins || 0), 0);
  const requestedVcoins = Math.max(Number(useVcoins || 0), 0);

  let pcoinsToUse = 0;
  let vcoinsToUse = 0;

  if ((requestedPcoins > 0 || requestedVcoins > 0) && tokenUser && userId && offerDiscount === 0) {
    const [pcWalletSnap, vcWalletSnap] = await Promise.all([
      requestedPcoins > 0
        ? db.collection("pcoinWallets").doc(userId).get()
        : Promise.resolve(null),
      requestedVcoins > 0
        ? db.collection("vcoinWallets").doc(`${userId}_${turfId}`).get()
        : Promise.resolve(null),
    ]);

    const actualPcoinBalance = pcWalletSnap?.exists ? Number(pcWalletSnap.data().balance || 0) : 0;
    const actualVcoinBalance = vcWalletSnap?.exists ? Number(vcWalletSnap.data().balance || 0) : 0;

    // Never let the client spend more than they actually have
    pcoinsToUse = Math.min(requestedPcoins, actualPcoinBalance);
    vcoinsToUse = Math.min(requestedVcoins, actualVcoinBalance);
  }

  const coinDiscount = pcoinsToUse + vcoinsToUse;
  let appliedCoinDiscount = 0;              // NEW — tracks what was ACTUALLY deducted
  if (coinDiscount > 0) {
    const preCoinAdvance = advanceAmount;
    advanceAmount = Math.max(advanceAmount - coinDiscount, 1);
    appliedCoinDiscount = preCoinAdvance - advanceAmount;   // NEW
  }
  // ─────────────────────────────────────────────────────────────────────────────

  const remainingAmount = Math.max(totalAmount - advanceAmount - promoDiscount - appliedCoinDiscount, 0);

      const order = await razorpay.orders.create({
        amount: advanceAmount * 100,
        currency: "INR",
        receipt: "receipt_" + Date.now(),
      });

      await db.collection("orders").doc(order.id).set({
        bookingType:   finalBookingType,
        paymentMode:   finalBookingType === "full" ? "full_payment" : "advance_payment",
        turfId,
        // Multi-court venue: keep the court in the name, so the booking,
        // receipt, notifications and owner screens all say which court.
        turfName:      turf.courtName ? `${turf.name || ""} · ${turf.courtName}` : (turf.name || ""),
        courtName:     turf.courtName || null,
        venueId:       turf.venueId || null,
        turfLocation:  turf.location || "",
        image:         Array.isArray(turf.images) && turf.images.length > 0 ? turf.images[0] : turf.image || "",
        ownerId:       turf.ownerId || null,
        ownerName:     turf.ownerName || "",
        mapLink:       turf.mapLink || "",
        userId:        userId || null,
        slots,
        dateString,
        totalAmount,
        paidAmount:    advanceAmount,
        advanceAmount,
        remainingAmount,
        orderId:       order.id,
        orderStatus:   "created",
        paymentStatus: "pending",
        verificationStatus:    "pending",
        ownerSettlementStatus: "pending",
        promoId:    appliedPromoId,
        promoCode:  appliedPromoCode,
      discount:       promoDiscount,
        originalAmount,
        offerId:        offerDiscount > 0 ? bestOffer.offerId : null,
        offerTitle:     offerDiscount > 0 ? bestOffer.title : null,
        offerDiscount,
        pcoinsRedeemed: pcoinsToUse,
        vcoinsRedeemed: vcoinsToUse,
        coinDiscount:   coinDiscount,
        createdAt:  admin.firestore.FieldValue.serverTimestamp(),
      });

      return res.json({
        orderId: order.id, amount: order.amount, currency: order.currency, key: process.env.KEY_ID,
        offer: offerDiscount > 0 ? { offerId: bestOffer.offerId, title: bestOffer.title, discount: offerDiscount } : null,
        totalAmount, advanceAmount, remainingAmount,
      });
    } catch (err) {
      console.error("createorder error: - server.js:1376", err);
      return res.status(500).json({ error: err.message });
    }
  });

  // =======================================================
  // ✅ VERIFY PAYMENT
  // =======================================================
  app.post("/verify-payment", verifyLimiter, keepVerifyHandler("turf", async (req, res) => {
    let order_id = null;
    let payment_id_outer = null;

    try {
      const { order_id: incomingOrderId, payment_id, signature } = req.body;
      order_id         = incomingOrderId;
      payment_id_outer = payment_id;

      if (!order_id || !payment_id || !signature) {
        return res.status(400).json({ success: false, error: "Missing fields" });
      }

      const expectedSignature = crypto
        .createHmac("sha256", process.env.KEY_SECRET)
        .update(order_id + "|" + payment_id)
        .digest("hex");
      if (expectedSignature !== signature) {
        return res.status(400).json({ success: false, error: "Invalid signature" });
      }

      const payment = await razorpay.payments.fetch(payment_id);
      if (payment.status !== "captured") {
        return res.status(400).json({ success: false, error: "Payment not captured" });
      }

      const orderRef   = db.collection("orders").doc(order_id);
      let bookingId    = null;
      let orderData    = null;
      let alreadyPaid  = false;

      await db.runTransaction(async (txn) => {
        const orderDoc = await txn.get(orderRef);
        if (!orderDoc.exists) throw new Error("Order not found");
        orderData = orderDoc.data();

        if (orderData.orderStatus === "paid") { alreadyPaid = true; return; }

        // Promo re-validation inside transaction
        if (orderData.promoId) {
          const promoDoc = await txn.get(db.collection("promoCodes").doc(orderData.promoId));
          if (!promoDoc.exists) throw new Error("PROMO_INVALID: Promo code was deleted");
          const promo = promoDoc.data();
          const now = new Date();
          const validFrom = promo.validFrom?.toDate?.() || new Date(promo.validFrom);
          const validTo   = promo.validTo?.toDate?.()   || new Date(promo.validTo);
          if (now < validFrom || now > validTo) throw new Error("PROMO_EXPIRED: Promo code is no longer valid");
          if (promo.totalUses > 0 && promo.usedCount >= promo.totalUses) throw new Error("PROMO_EXHAUSTED: Promo code limit reached");

          let recalcDiscount = 0;
          if (promo.type === "flat") {
            recalcDiscount = Number(promo.value);
          } else if (promo.type === "percent") {
            recalcDiscount = Math.round((orderData.totalAmount * Number(promo.value)) / 100);
            if (promo.maxDiscount > 0) recalcDiscount = Math.min(recalcDiscount, promo.maxDiscount);
          }
          recalcDiscount = Math.min(recalcDiscount, orderData.totalAmount);
          recalcDiscount = Math.max(recalcDiscount, 0);

          if (Math.abs(recalcDiscount - Number(orderData.discount || 0)) > 1) {
            throw new Error("PROMO_MISMATCH: Discount mismatch - possible fraud");
          }
        }

        // Slot conflict checks
        const existingSnap = await txn.get(
          db.collection("bookings")
            .where("turfId", "==", orderData.turfId)
            .where("dateString", "==", orderData.dateString)
        );
        const existingSlots = existingSnap.docs.map((d) => d.data())
          .filter((b) => b.status !== "cancelled").flatMap((b) => b.selectedSlots || []);
        for (const slot of orderData.slots) {
          if (existingSlots.map((s) => String(s).trim()).includes(String(slot).trim())) {
            throw new Error(`SLOT_CONFLICT: Slot already booked: ${slot}`);
          }
        }

        const blockedSnap = await txn.get(
          db.collection("blockedSlots")
            .where("turfId", "==", orderData.turfId)
            .where("date", "==", orderData.dateString)
        );
        const blockedSlotsList = blockedSnap.docs.flatMap((d) => d.data().slots || []);
        for (const slot of orderData.slots) {
          if (blockedSlotsList.map((s) => String(s).trim()).includes(String(slot).trim())) {
            throw new Error(`SLOT_CONFLICT: Slot blocked by owner: ${slot}`);
          }
        }

        bookingId = `${orderData.turfId}_${Date.now()}`;
        const bookingRef    = db.collection("bookings").doc(bookingId);
        const paymentStatus = orderData.bookingType === "full" ? "fully_paid" : "advance_paid";
        const parsedDate    = new Date(orderData.dateString);
        const bookingDate   = admin.firestore.Timestamp.fromDate(isNaN(parsedDate.getTime()) ? new Date() : parsedDate);

        txn.set(bookingRef, {
          bookingType:           orderData.bookingType || "advance",
          paymentMode:           orderData.paymentMode || "advance_payment",
          turfId:                orderData.turfId,
          turfName:              orderData.turfName,
          turfLocation:          orderData.turfLocation,
          image:                 orderData.image,
          ownerId:               orderData.ownerId,
          ownerName:             orderData.ownerName,
          mapLink:               orderData.mapLink,
          userId:                orderData.userId || null,
          userName:              "",
          userPhone:             "",
          userEmail:             "",
          date:                  bookingDate,
          dateString:            orderData.dateString,
          selectedSlots:         orderData.slots,
          paymentId:             payment_id,
          orderId:               order_id,
          totalAmount:           orderData.totalAmount,
          paidAmount:            orderData.paidAmount,
          advanceAmount:         orderData.advanceAmount,
          remainingAmount:       orderData.remainingAmount,
          status:                "confirmed",
          paymentStatus,
          verificationStatus:    "verified",
          ownerSettlementStatus: "pending",
          refundStatus:          "not_applicable",
          refundAmount:          0,
          cancelledAt:           null,
          cancelledBy:           null,
          cancellationReason:    null,
          promoId:               orderData.promoId   || null,
          promoCode:             orderData.promoCode || null,
          discount:              orderData.discount  || 0,
          originalAmount:        orderData.originalAmount || orderData.totalAmount,
          offerId:               orderData.offerId || null,
          offerTitle:            orderData.offerTitle || null,
          offerDiscount:         orderData.offerDiscount || 0,
          createdAt:             admin.firestore.FieldValue.serverTimestamp(),
        });

        txn.update(orderRef, {
          orderStatus:        "paid",
          paymentId:          payment_id,
          paymentStatus,
          verificationStatus: "verified",
          paidAt:             admin.firestore.FieldValue.serverTimestamp(),
        });
      });

      if (alreadyPaid) {
        try {
          const existingBooking = await db.collection("bookings")
            .where("orderId", "==", order_id).limit(1).get();
          return res.json({ success: true, bookingId: existingBooking.empty ? null : existingBooking.docs[0].id });
        } catch {
          return res.json({ success: true, bookingId: null });
        }
      }

      // Post-transaction: user info, locks, promo, notifications
      let userName = "", userPhone = "", userEmail = "";
      if (orderData.userId) {
        try {
          const userDoc = await db.collection("users").doc(orderData.userId).get();
          if (userDoc.exists) {
            const u = userDoc.data();
            userName = u.name || ""; userPhone = u.phone || ""; userEmail = u.email || "";
          }
        } catch (e) { console.warn("Could not fetch user: - server.js:1550", e.message); }

        if (userName && bookingId) {
          db.collection("bookings").doc(bookingId)
            .update({ userName, userPhone, userEmail })
            .catch((e) => console.warn("Name update failed: - server.js:1555", e.message));
        }
      }

      try {
        const lockSnap = await db.collection("slotLocks")
          .where("turfId", "==", orderData.turfId)
          .where("dateString", "==", orderData.dateString)
          .where("userId", "==", orderData.userId)
          .get();
        await Promise.all(
          lockSnap.docs
            .filter((d) => orderData.slots.includes(d.data().slotTime))
            .map((d) => d.ref.delete())
        );
      } catch (e) { console.warn("Lock cleanup failed: - server.js:1570", e.message); }

      if (orderData.offerId && bookingId && Number(orderData.offerDiscount || 0) > 0) {
        try {
          await db.collection("offerUsage").add({
            offerId: orderData.offerId, offerTitle: orderData.offerTitle || "",
            userId: orderData.userId || null, bookingId, turfId: orderData.turfId,
            ownerId: orderData.ownerId || null, dateString: orderData.dateString,
            discount: Number(orderData.offerDiscount || 0), status: "used",
            usedAt: admin.firestore.FieldValue.serverTimestamp(),
          });
          await db.collection("offers").doc(String(orderData.offerId)).update({
            usedCount: admin.firestore.FieldValue.increment(1),
            discountGiven: admin.firestore.FieldValue.increment(Number(orderData.offerDiscount || 0)),
            lastUsedAt: admin.firestore.FieldValue.serverTimestamp(),
          });
        } catch (e) { console.warn("Offer usage recording failed: - server.js:1586", e.message); }
      }

      if (orderData.promoId && bookingId) {
        try {
          await db.collection("promoUsage").add({
            promoId: orderData.promoId, promoCode: orderData.promoCode || "",
            userId: orderData.userId, bookingId, turfId: orderData.turfId,
            discountApplied: orderData.discount || 0,
            usedAt: admin.firestore.FieldValue.serverTimestamp(),
          });
          await db.collection("promoCodes").doc(orderData.promoId).update({
            usedCount: admin.firestore.FieldValue.increment(1),
          });
        } catch (e) { console.warn("Promo usage recording failed: - server.js:1600", e.message); }
      }

      // =======================================================
      // 🪙 COIN EARN — PENDING (credited after slot completes)
      // PCoin: rate from settings/pcoinConfig
      // VCoin: rate from turf doc (vcoinEnabled + vcoinRate)
      // Both stored as PENDING — actual credit happens via
      // /credit-completed-coins cron after the slot ends
      // =======================================================
      let pcoinPending = 0;
      let vcoinPending = 0;

      if (orderData.userId && bookingId) {
        try {
        // ── Booking hours from slots (each slot = 30 min, 2 slots = 1 hr)
  const totalSlots   = Array.isArray(orderData.slots) ? orderData.slots.length : 0;
  const bookingHours = totalSlots > 0 ? totalSlots / 2 : 0;

  // ── PCoin: ratePerHour from admin config ─────────────────────────
  const pcoinConfigSnap = await db.collection("settings").doc("pcoinConfig").get();
  if (pcoinConfigSnap.exists) {
    const cfg = pcoinConfigSnap.data();
    if (cfg.enabled !== false && Number(cfg.ratePerHour || 0) > 0 && bookingHours > 0) {
      pcoinPending = Math.floor(bookingHours * Number(cfg.ratePerHour));
    }
  }

  // ── VCoin: vcoinRatePerHour from turf doc ────────────────────────
  const turfSnap = await db.collection("turfs").doc(orderData.turfId).get();
  if (turfSnap.exists) {
    const turfData = turfSnap.data();
    if (turfData.vcoinEnabled === true && Number(turfData.vcoinRatePerHour || 0) > 0 && bookingHours > 0) {
      vcoinPending = Math.floor(bookingHours * Number(turfData.vcoinRatePerHour));
    }
  }

          // ── Write pending coins to booking doc ───────────────────────────
          const coinUpdate = {};
          if (pcoinPending > 0) coinUpdate.pcoinPending = pcoinPending;
          if (vcoinPending > 0) coinUpdate.vcoinPending = vcoinPending;
          coinUpdate.coinStatus = "pending"; // pending → credited after slot ends

        await db.collection("bookings").doc(bookingId).update(coinUpdate)
    .catch((e) => console.warn("Coin booking update failed: - server.js:1644", e.message));

          // ── PCoin: increment pendingBalance in wallet ────────────────────
          if (pcoinPending > 0) {
            const pcWalletRef = db.collection("pcoinWallets").doc(orderData.userId);
            await db.runTransaction(async (txn) => {
              const snap = await txn.get(pcWalletRef);
              if (snap.exists) {
                txn.update(pcWalletRef, {
                  pendingBalance: admin.firestore.FieldValue.increment(pcoinPending),
                  updatedAt:      admin.firestore.FieldValue.serverTimestamp(),
                });
              } else {
                txn.set(pcWalletRef, {
                  uid:            orderData.userId,
                  balance:        0,
                  pendingBalance: pcoinPending,
                  totalEarned:    0,
                  totalRedeemed:  0,
                  createdAt:      admin.firestore.FieldValue.serverTimestamp(),
                  updatedAt:      admin.firestore.FieldValue.serverTimestamp(),
                });
              }
            });

            // Ledger entry
            await db.collection("pcoinLedger").add({
              uid:          orderData.userId,
              type:         "pcoin_earn_pending",
              coins:        pcoinPending,
              bookingId,
              turfId:       orderData.turfId,
              turfName:     orderData.turfName || "",
              note:         `Pending — will credit after slot completes`,
              createdAt:    admin.firestore.FieldValue.serverTimestamp(),
            });
          }

          // ── VCoin: increment pendingBalance in turf-specific wallet ──────
          if (vcoinPending > 0) {
            const vcWalletKey = `${orderData.userId}_${orderData.turfId}`;
            const vcWalletRef = db.collection("vcoinWallets").doc(vcWalletKey);
            await db.runTransaction(async (txn) => {
              const snap = await txn.get(vcWalletRef);
              if (snap.exists) {
                txn.update(vcWalletRef, {
                  pendingBalance: admin.firestore.FieldValue.increment(vcoinPending),
                  updatedAt:      admin.firestore.FieldValue.serverTimestamp(),
                });
              } else {
                txn.set(vcWalletRef, {
                  uid:            orderData.userId,
                  turfId:         orderData.turfId,
                  turfName:       orderData.turfName || "",
                  balance:        0,
                  pendingBalance: vcoinPending,
                  totalEarned:    0,
                  totalRedeemed:  0,
                  createdAt:      admin.firestore.FieldValue.serverTimestamp(),
                  updatedAt:      admin.firestore.FieldValue.serverTimestamp(),
                });
              }
            });

            // Ledger entry
            await db.collection("vcoinLedger").add({
              uid:       orderData.userId,
              type:      "vcoin_earn_pending",
              coins:     vcoinPending,
              bookingId,
              turfId:    orderData.turfId,
              turfName:  orderData.turfName || "",
              note:      `Pending — will credit after slot completes`,
              createdAt: admin.firestore.FieldValue.serverTimestamp(),
            });
          }

          console.log(`🪙 Coins pending: pcoin=${pcoinPending} vcoin=${vcoinPending} bookingId=${bookingId} - server.js:1721`);
        } catch (coinErr) {
          // Coin errors must NEVER block booking confirmation
          console.warn("Coin pending earn failed (nonfatal): - server.js:1724", coinErr.message);
        }
      }
      // =======================================================
      // END COIN EARN
      // =======================================================


      // =======================================================
      // 🪙 COIN REDEEM — Deduct coins from wallets after payment
      // =======================================================
      try {
        const pcoinsRequested = Number(orderData.pcoinsRedeemed || 0);
        const vcoinsRequested = Number(orderData.vcoinsRedeemed || 0);

        // 🔒 SECURITY FIX: re-check the REAL balance here too (not just at
        // create-order time) and only ever deduct min(requested, current).
        // This closes the race where two bookings are created back-to-back
        // before either one is paid — without this, both could "redeem"
        // the same coins. `totalRedeemed` is also incremented by the
        // actual amount taken, never by the requested amount, so the
        // ledger can never show more redeemed than was ever earned.
        let pcoinsActuallyRedeemed = 0;
        let vcoinsActuallyRedeemed = 0;

        // ── Deduct PCoin ─────────────────────────────────────
        if (pcoinsRequested > 0 && orderData.userId) {
          const pcWalletRef = db.collection("pcoinWallets").doc(orderData.userId);
          await db.runTransaction(async (txn) => {
            const snap = await txn.get(pcWalletRef);
            if (!snap.exists) return;
            const current = Number(snap.data().balance || 0);
            pcoinsActuallyRedeemed = Math.min(current, pcoinsRequested);
            if (pcoinsActuallyRedeemed <= 0) return;
            txn.update(pcWalletRef, {
              balance:        admin.firestore.FieldValue.increment(-pcoinsActuallyRedeemed),
              totalRedeemed:  admin.firestore.FieldValue.increment(pcoinsActuallyRedeemed),
              updatedAt:      admin.firestore.FieldValue.serverTimestamp(),
            });
          });
          if (pcoinsActuallyRedeemed > 0) {
            await db.collection("pcoinLedger").add({
              uid:       orderData.userId,
              type:      "pcoin_redeem",
              coins:     pcoinsActuallyRedeemed,
              bookingId,
              turfId:    orderData.turfId,
              turfName:  orderData.turfName || "",
              note:      `Used ${pcoinsActuallyRedeemed} PCoin as discount`,
              createdAt: admin.firestore.FieldValue.serverTimestamp(),
            });
          }
        }

        // ── Deduct VCoin ─────────────────────────────────────
        if (vcoinsRequested > 0 && orderData.userId && orderData.turfId) {
          const vcKey    = `${orderData.userId}_${orderData.turfId}`;
          const vcWalRef = db.collection("vcoinWallets").doc(vcKey);
          await db.runTransaction(async (txn) => {
            const snap = await txn.get(vcWalRef);
            if (!snap.exists) return;
            const current = Number(snap.data().balance || 0);
            vcoinsActuallyRedeemed = Math.min(current, vcoinsRequested);
            if (vcoinsActuallyRedeemed <= 0) return;
            txn.update(vcWalRef, {
              balance:        admin.firestore.FieldValue.increment(-vcoinsActuallyRedeemed),
              totalRedeemed:  admin.firestore.FieldValue.increment(vcoinsActuallyRedeemed),
              updatedAt:      admin.firestore.FieldValue.serverTimestamp(),
            });
          });
          if (vcoinsActuallyRedeemed > 0) {
            await db.collection("vcoinLedger").add({
              uid:       orderData.userId,
              type:      "vcoin_redeem",
              coins:     vcoinsActuallyRedeemed,
              bookingId,
              turfId:    orderData.turfId,
              turfName:  orderData.turfName || "",
              note:      `Used ${vcoinsActuallyRedeemed} VCoin as discount at this turf`,
              createdAt: admin.firestore.FieldValue.serverTimestamp(),
            });
          }
        }

        // ── Save ACTUAL redeemed coins to booking doc ────────
        // (may be less than what create-order applied as a discount, in the
        // rare race case above — logged so it's easy to spot in the console)
        if ((pcoinsActuallyRedeemed > 0 || vcoinsActuallyRedeemed > 0) && bookingId) {
          await db.collection("bookings").doc(bookingId).update({
            pcoinsRedeemed: pcoinsActuallyRedeemed,
            vcoinsRedeemed: vcoinsActuallyRedeemed,
          }).catch(() => {});
          console.log(`🪙 Coins redeemed: pcoin=${pcoinsActuallyRedeemed} vcoin=${vcoinsActuallyRedeemed} bookingId=${bookingId} - server.js:1816`);
        }
        if (pcoinsActuallyRedeemed < pcoinsRequested || vcoinsActuallyRedeemed < vcoinsRequested) {
          console.warn(`🪙 Coin redeem shortfall: requested pcoin=${pcoinsRequested}/vcoin=${vcoinsRequested}, actually redeemed pcoin=${pcoinsActuallyRedeemed}/vcoin=${vcoinsActuallyRedeemed}, bookingId=${bookingId} - server.js:1819`);
        }
      } catch (redeemErr) {
        console.warn("Coin redeem failed (nonfatal): - server.js:1822", redeemErr.message);
      }
      // =======================================================
      // END COIN REDEEM
      // =======================================================

      const slotSummary = getProfessionalSlotRange(orderData.slots);
      const dateOnly    = orderData.dateString?.split(" ").slice(0, 3).join(" ") || orderData.dateString;

      sendPushToUser(orderData.userId, "🎉 Booking Confirmed!",
        `Your booking at ${orderData.turfName} on ${dateOnly} from ${slotSummary} is confirmed.`,
        { screen: "bookings", bookingId }
      );
      if (orderData.ownerId) {
        sendPushToUser(orderData.ownerId, "📅 New Booking",
          `${userName || "A user"} booked ${orderData.turfName} on ${dateOnly} from ${slotSummary}.`,
          { screen: "owner-bookings", bookingId }
        );
      }

      return res.json({ success: true, bookingId, pcoinPending, vcoinPending });

    } catch (err) {
      console.error("verifypayment error: - server.js:1845", err);

      if (err.message?.startsWith("SLOT_CONFLICT") && payment_id_outer) {
        try {
          const payment = await razorpay.payments.fetch(payment_id_outer);
          if (payment.status === "captured") {
            const refund = await razorpay.payments.refund(payment_id_outer, {
              amount: payment.amount, notes: { reason: err.message }, speed: "normal",
            });
            console.log("Autorefund initiated: - server.js:1854", refund.id);
            if (order_id) {
              await db.collection("orders").doc(order_id).update({
                orderStatus: "refunded", paymentStatus: "refunded",
                refundId: refund.id, refundReason: err.message,
                refundedAt: admin.firestore.FieldValue.serverTimestamp(),
              }).catch(() => {});
            }
            return res.status(409).json({
              success: false, error: err.message.replace("SLOT_CONFLICT: ", ""),
              autoRefunded: true, refundId: refund.id,
              message: "This slot is no longer available. Your payment has been refunded automatically. It will reflect in 5–7 business days.",
            });
          }
        } catch (refundErr) {
          console.error("Autorefund failed: - server.js:1869", refundErr.message);
          return res.status(409).json({
            success: false, error: err.message.replace("SLOT_CONFLICT: ", ""),
            autoRefunded: false,
            message: "Slot unavailable. Refund could not be processed automatically — please contact support.",
          });
        }
      }

      try {
        if (order_id) {
          const orderDoc = await db.collection("orders").doc(order_id).get();
          if (orderDoc.exists && orderDoc.data().orderStatus !== "paid") {
            await db.collection("orders").doc(order_id).update({
              orderStatus: "failed", paymentStatus: "failed",
              failedAt: admin.firestore.FieldValue.serverTimestamp(),
            });
          }
        }
      } catch (e) { console.warn("Failed order update: - server.js:1888", e.message); }

      return res.status(500).json({ success: false, error: err.message || "Verification failed" });
    }
  }));

  // =======================================================
  // ✅ CANCEL BOOKING
  // =======================================================
  app.post("/cancel-booking", cancelLimiter, async (req, res) => {
    try {
      // The user is taken from the login token, never from the body:
      // booking ids and user ids can be seen by others, so a body userId
      // alone would let anyone cancel anyone's booking.
      const authToken = String(req.headers["authorization"] || "").replace("Bearer ", "").trim();
      if (!authToken) {
        return res.status(401).json({ success: false, error: "Please log in again to cancel this booking." });
      }
      let userId;
      try {
        userId = (await admin.auth().verifyIdToken(authToken)).uid;
      } catch {
        return res.status(401).json({ success: false, error: "Your login has expired. Please log out and log in again." });
      }
      const { bookingId, reason } = req.body;
      if (!bookingId) {
        return res.status(400).json({ success: false, error: "bookingId is required" });
      }

      const bookingRef = db.collection("bookings").doc(bookingId);
      const bookingDoc = await bookingRef.get();
      if (!bookingDoc.exists) return res.status(404).json({ success: false, error: "Booking not found" });
      const booking = bookingDoc.data();

      if (booking.userId !== userId) {
        return res.status(403).json({ success: false, error: "You are not authorised to cancel this booking" });
      }
      if (booking.status === "cancelled") {
        return res.status(400).json({ success: false, error: "This booking is already cancelled" });
      }

      const bookingDate = booking.date?.toDate ? booking.date.toDate() : new Date(booking.dateString);
      const bookingDay  = new Date(bookingDate); bookingDay.setHours(0, 0, 0, 0);
      const today       = new Date(); today.setHours(0, 0, 0, 0);
      if (bookingDay < today) {
        return res.status(400).json({ success: false, error: "Cannot cancel a booking that has already passed" });
      }
      

      
            const turf = (await db.collection("turfs").doc(booking.turfId).get()).data() || {};
      const cancellationWindowHours = await getCancellationWindowHours();
      const slots = booking.selectedSlots || [];
      if (slots.length > 0 && cancellationWindowHours > 0) {
        // Earliest start of all booked slots (slots may be saved out of order).
        // Late-night slots (before opening, on turfs open past midnight) count
        // as the next day — same rule the app uses for "Free cancel till".
        const openH  = Number(turf?.openingTime || 0);
        const lateOk = Number(turf?.closingTime ?? 24) > 24;
        let startMin = Infinity;
        for (const sl of slots) {
          const startPart = String(sl).split(" - ")[0]?.trim();
          const match = startPart && startPart.match(/(\d{1,2})(?::(\d{2}))?\s*(AM|PM)/i);
          if (!match) continue;
          let h = parseInt(match[1]);
          const min    = parseInt(match[2] || "0");
          const period = match[3].toUpperCase();
          if (period === "PM" && h !== 12) h += 12;
          if (period === "AM" && h === 12) h = 0;
          let m = h * 60 + min;
          if (lateOk && h + min / 60 < openH) m += 1440;
          if (m < startMin) startMin = m;
        }
        if (isFinite(startMin)) {
          const slotMs = Date.UTC(bookingDate.getFullYear(), bookingDate.getMonth(), bookingDate.getDate(),
                                  0, startMin, 0) - 330 * 60 * 1000;   // India time
          const hoursUntilSlot = (slotMs - Date.now()) / (1000 * 60 * 60);
          if (hoursUntilSlot < cancellationWindowHours) {
            return res.status(400).json({
              success: false,
              error: `Cancellations are not allowed within ${cancellationWindowHours} hours of the slot start time`,
              hoursUntilSlot: Math.round(hoursUntilSlot * 10) / 10,
              requiredHours: cancellationWindowHours,
            });
          }
        }
      }

      const paidAmount        = Number(booking.paidAmount || booking.advanceAmount || 0);
      const paymentId         = booking.paymentId || null;
      const wasOnlinePayment  = !!paymentId;
      const refundAmount      = wasOnlinePayment ? paidAmount : 0;

      const batch = db.batch();
      batch.update(bookingRef, {
        status:                "cancelled",
        cancelledAt:           admin.firestore.FieldValue.serverTimestamp(),
        cancelledBy:           "user",
        cancellationReason:    reason || "User requested cancellation",
        refundStatus:          wasOnlinePayment ? "pending" : "not_applicable",
        refundAmount,
        ownerSettlementStatus: "cancelled",
      });
      await batch.commit();
      releaseOfferUse(bookingId, booking);

      try {
        const lockSnap = await db.collection("slotLocks")
          .where("turfId", "==", booking.turfId)
          .where("dateString", "==", booking.dateString).get();
        await Promise.all(
          lockSnap.docs.filter((ld) => slots.includes(ld.data().slotTime)).map((ld) => ld.ref.delete())
        );
      } catch (e) { console.warn("Lock cleanup on cancel failed: - server.js:1981", e.message); }

      let refundId   = null;
      let refundNote = "no_refund";
      if (wasOnlinePayment && refundAmount > 0) {
        try {
          const refund = await razorpay.payments.refund(paymentId, {
            amount: refundAmount * 100,
            notes:  { bookingId, reason: reason || "User cancelled booking" },
            speed:  "normal",
          });
          refundId   = refund.id;
          refundNote = "refund_initiated";
          await bookingRef.update({
            refundId, refundStatus: "initiated",
            refundInitiated: admin.firestore.FieldValue.serverTimestamp(),
          });
                } catch (refundError) {
          const msg = errMsg(refundError);
          console.error("Razorpay refund error: - server.js:2000", msg, JSON.stringify(refundError?.error || {}));
          try {
            await bookingRef.update({
              refundStatus:   "failed",
              refundError:    msg,
              refundFailedAt: admin.firestore.FieldValue.serverTimestamp(),
            });
          } catch (e) {
            console.warn("refundError save failed (nonfatal): - server.js:2008", e.message);
          }
          refundNote = "refund_failed";
        }
      }

      // =======================================================
      // 🪙 COIN REVERSAL — Cancel booking clears pending coins
      // AND refunds any coins the user REDEEMED as a discount on this
      // booking. Two separate things can be true on one booking:
      //   1. pcoinPending/vcoinPending = coins they would have EARNED
      //      (not yet credited — just clear the pending amount)
      //   2. pcoinsRedeemed/vcoinsRedeemed = coins they already SPENT as
      //      a discount to pay for this booking — these must be credited
      //      BACK to their wallet, same as the ₹ refund above, or the
      //      coins are just gone with nothing to show for it.
      // =======================================================
      try {
        const pcoinPending = Number(booking.pcoinPending || 0);
        const vcoinPending = Number(booking.vcoinPending || 0);
        const pcoinsRedeemed = Number(booking.pcoinsRedeemed || 0);   // NEW
        const vcoinsRedeemed = Number(booking.vcoinsRedeemed || 0);   // NEW

        // ── Reverse PCoin pending ────────────────────────────────────────────
        if (pcoinPending > 0 && userId) {
          const pcWalletRef = db.collection("pcoinWallets").doc(userId);
          await db.runTransaction(async (txn) => {
            const snap = await txn.get(pcWalletRef);
            if (!snap.exists) return;
            const current = Number(snap.data().pendingBalance || 0);
            txn.update(pcWalletRef, {
              pendingBalance: Math.max(current - pcoinPending, 0),
              updatedAt:      admin.firestore.FieldValue.serverTimestamp(),
            });
          });
          await db.collection("pcoinLedger").add({
            uid:       userId,
            type:      "pcoin_earn_reversed",
            coins:     pcoinPending,
            bookingId,
            turfId:    booking.turfId || "",
            turfName:  booking.turfName || "",
            note:      "Booking cancelled — pending coins reversed",
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
          });
        }

        // ── Reverse VCoin pending ────────────────────────────────────────────
        if (vcoinPending > 0 && userId && booking.turfId) {
          const vcWalletKey = `${userId}_${booking.turfId}`;
          const vcWalletRef = db.collection("vcoinWallets").doc(vcWalletKey);
          await db.runTransaction(async (txn) => {
            const snap = await txn.get(vcWalletRef);
            if (!snap.exists) return;
            const current = Number(snap.data().pendingBalance || 0);
            txn.update(vcWalletRef, {
              pendingBalance: Math.max(current - vcoinPending, 0),
              updatedAt:      admin.firestore.FieldValue.serverTimestamp(),
            });
          });
          await db.collection("vcoinLedger").add({
            uid:       userId,
            type:      "vcoin_earn_reversed",
            coins:     vcoinPending,
            bookingId,
            turfId:    booking.turfId,
            turfName:  booking.turfName || "",
            note:      "Booking cancelled — pending coins reversed",
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
          });
        }

        // ── NEW: Refund PCoin that was REDEEMED (spent) on this booking ─────
        if (pcoinsRedeemed > 0 && userId) {
          const pcWalletRef = db.collection("pcoinWallets").doc(userId);
          await db.runTransaction(async (txn) => {
            const snap = await txn.get(pcWalletRef);
            const current = snap.exists ? Number(snap.data().balance || 0) : 0;
            const currentRedeemed = snap.exists ? Number(snap.data().totalRedeemed || 0) : 0;
            if (snap.exists) {
              txn.update(pcWalletRef, {
                balance:       current + pcoinsRedeemed,
                totalRedeemed: Math.max(currentRedeemed - pcoinsRedeemed, 0),
                updatedAt:     admin.firestore.FieldValue.serverTimestamp(),
              });
            } else {
              txn.set(pcWalletRef, {
                uid: userId, balance: pcoinsRedeemed, pendingBalance: 0,
                totalEarned: 0, totalRedeemed: 0,
                createdAt: admin.firestore.FieldValue.serverTimestamp(),
                updatedAt: admin.firestore.FieldValue.serverTimestamp(),
              });
            }
          });
          await db.collection("pcoinLedger").add({
            uid: userId, type: "pcoin_redeem_reversed", coins: pcoinsRedeemed,
            bookingId, turfId: booking.turfId || "", turfName: booking.turfName || "",
            note: "Booking cancelled — PCoin used as discount refunded to wallet",
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
          });
        }

        // ── NEW: Refund VCoin that was REDEEMED (spent) on this booking ─────
        if (vcoinsRedeemed > 0 && userId && booking.turfId) {
          const vcWalletKey = `${userId}_${booking.turfId}`;
          const vcWalletRef = db.collection("vcoinWallets").doc(vcWalletKey);
          await db.runTransaction(async (txn) => {
            const snap = await txn.get(vcWalletRef);
            const current = snap.exists ? Number(snap.data().balance || 0) : 0;
            const currentRedeemed = snap.exists ? Number(snap.data().totalRedeemed || 0) : 0;
            if (snap.exists) {
              txn.update(vcWalletRef, {
                balance:       current + vcoinsRedeemed,
                totalRedeemed: Math.max(currentRedeemed - vcoinsRedeemed, 0),
                updatedAt:     admin.firestore.FieldValue.serverTimestamp(),
              });
            } else {
              txn.set(vcWalletRef, {
                uid: userId, turfId: booking.turfId, turfName: booking.turfName || "",
                balance: vcoinsRedeemed, pendingBalance: 0, totalEarned: 0, totalRedeemed: 0,
                createdAt: admin.firestore.FieldValue.serverTimestamp(),
                updatedAt: admin.firestore.FieldValue.serverTimestamp(),
              });
            }
          });
          await db.collection("vcoinLedger").add({
            uid: userId, type: "vcoin_redeem_reversed", coins: vcoinsRedeemed,
            bookingId, turfId: booking.turfId, turfName: booking.turfName || "",
            note: "Booking cancelled — VCoin used as discount refunded to wallet",
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
          });
        }

        // ── Mark booking coins as cancelled ─────────────────────────────────
        if (pcoinPending > 0 || vcoinPending > 0 || pcoinsRedeemed > 0 || vcoinsRedeemed > 0) {
          await bookingRef.update({
            pcoinPending: 0,
            vcoinPending: 0,
            pcoinsRedeemed: 0,   // NEW — zeroed so this can't be double-refunded
            vcoinsRedeemed: 0,   // NEW
            // Receipt shows "N coins back in your wallet" from these
            pcoinsReturned: pcoinsRedeemed,
            vcoinsReturned: vcoinsRedeemed,
            coinStatus:   "cancelled",
          }).catch(() => {});
          console.log(`🪙 Coins reversed: pcoin=${pcoinPending} vcoin=${vcoinPending} pcoinRefunded=${pcoinsRedeemed} vcoinRefunded=${vcoinsRedeemed} bookingId=${bookingId} - server.js:2150`);
        }
      } catch (coinErr) {
        // Coin reversal errors must NEVER block cancellation response
        console.warn("Coin reversal failed (nonfatal): - server.js:2154", coinErr.message);
      }
      // =======================================================
      // END COIN REVERSAL
      // =======================================================

      sendPushToUser(userId, "❌ Booking Cancelled",
        wasOnlinePayment && refundAmount > 0
          ? `Your booking at ${booking.turfName} was cancelled. ₹${refundAmount} refund initiated (5–7 business days).`
          : `Your booking at ${booking.turfName} on ${booking.dateString} has been cancelled.`,
        { screen: "bookings", bookingId }
      );
      if (booking.ownerId) {
        sendPushToUser(booking.ownerId, "🔔 Booking Cancelled",
          `${booking.userName || "A user"} cancelled their slot at ${booking.turfName} on ${booking.dateString}.`,
          { screen: "owner-bookings" }
        );
      }

      return res.json({
        success: true, bookingId, refundStatus: refundNote, refundAmount, refundId,
        message: wasOnlinePayment && refundAmount > 0
          ? `Booking cancelled. ₹${refundAmount} refund has been initiated and will reflect in 5-7 business days.`
          : "Booking cancelled successfully.",
      });
    } catch (err) {
      console.error("cancelbooking error: - server.js:2180", err);
      return res.status(500).json({ success: false, error: err.message || "Cancellation failed. Please try again." });
    }
  });

  // =======================================================
  // ✅ ADMIN CANCEL BOOKING
  // =======================================================
  app.post("/admin-cancel-booking", adminActionLimiter, requireAdminOrOwner, async (req, res) => {
    try {
      const { bookingId, reason, note } = req.body;
      if (!bookingId) return res.status(400).json({ success: false, error: "bookingId is required" });

      const bookingRef = db.collection("bookings").doc(bookingId);
      const bookingDoc = await bookingRef.get();
      if (!bookingDoc.exists) return res.status(404).json({ success: false, error: "Booking not found" });
      const booking = bookingDoc.data();
      // Owners may only cancel bookings on their own turfs.
      if (req.callerRole !== "admin" && booking.ownerId !== req.callerUid) {
        return res.status(403).json({ success: false, error: "You can only cancel bookings on your own turfs." });
      }
      if (booking.status === "cancelled") return res.status(400).json({ success: false, error: "Already cancelled" });

      const paidAmount   = Number(booking.paidAmount || booking.advanceAmount || 0);
      const paymentId    = booking.paymentId || null;
      const wasOnline    = !!paymentId;
      const refundAmount = wasOnline ? paidAmount : 0;

      await bookingRef.update({
        status:                "cancelled",
        cancelledAt:           admin.firestore.FieldValue.serverTimestamp(),
        cancelledBy:           "admin",
        cancellationReason:    reason || "Cancelled by admin",
        adminCancelNote:       note   || "",
        refundStatus:          wasOnline ? "pending" : "not_applicable",
        refundAmount,
        ownerSettlementStatus: "cancelled",
      });
      releaseOfferUse(bookingId, booking);

      let refundId = null, refundNote = "no_refund";
      if (wasOnline && refundAmount > 0) {
        try {
          const refund = await razorpay.payments.refund(paymentId, {
            amount: refundAmount * 100,
            notes:  { bookingId, reason: reason || "Admin cancelled" },
            speed:  "normal",
          });
          refundId   = refund.id;
          refundNote = "refund_initiated";
          await bookingRef.update({
            refundId, refundStatus: "initiated",
            refundInitiated: admin.firestore.FieldValue.serverTimestamp(),
          });
                } catch (refundErr) {
          const msg = errMsg(refundErr);
          console.error("Admin refund failed: - server.js:2232", msg);
          try {
            await bookingRef.update({ refundStatus: "failed", refundError: msg });
          } catch (e) {
            console.warn("refundError save failed (nonfatal): - server.js:2236", e.message);
          }
          refundNote = "refund_failed";
        }
      }

      // =======================================================
      // 🪙 COIN REVERSAL — this endpoint had NO coin handling at all before.
      // Same as /cancel-booking and /owner-cancel-booking: clear any pending
      // (not-yet-earned) coins, AND refund any coins the user REDEEMED
      // (spent) as a discount on this booking back into their wallet.
      // =======================================================
      try {
        const pcoinPending   = Number(booking.pcoinPending || 0);
        const vcoinPending   = Number(booking.vcoinPending || 0);
        const pcoinsRedeemed = Number(booking.pcoinsRedeemed || 0);
        const vcoinsRedeemed = Number(booking.vcoinsRedeemed || 0);
        const uid = booking.userId;

        if (pcoinPending > 0 && uid) {
          const pcWalletRef = db.collection("pcoinWallets").doc(uid);
          await db.runTransaction(async (txn) => {
            const snap = await txn.get(pcWalletRef);
            if (!snap.exists) return;
            const current = Number(snap.data().pendingBalance || 0);
            txn.update(pcWalletRef, {
              pendingBalance: Math.max(current - pcoinPending, 0),
              updatedAt:      admin.firestore.FieldValue.serverTimestamp(),
            });
          });
          await db.collection("pcoinLedger").add({
            uid, type: "pcoin_earn_reversed", coins: pcoinPending, bookingId,
            turfId: booking.turfId || "", turfName: booking.turfName || "",
            note: "Booking cancelled by admin — pending coins reversed",
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
          });
        }

        if (vcoinPending > 0 && uid && booking.turfId) {
          const vcWalletRef = db.collection("vcoinWallets").doc(`${uid}_${booking.turfId}`);
          await db.runTransaction(async (txn) => {
            const snap = await txn.get(vcWalletRef);
            if (!snap.exists) return;
            const current = Number(snap.data().pendingBalance || 0);
            txn.update(vcWalletRef, {
              pendingBalance: Math.max(current - vcoinPending, 0),
              updatedAt:      admin.firestore.FieldValue.serverTimestamp(),
            });
          });
          await db.collection("vcoinLedger").add({
            uid, type: "vcoin_earn_reversed", coins: vcoinPending, bookingId,
            turfId: booking.turfId, turfName: booking.turfName || "",
            note: "Booking cancelled by admin — pending coins reversed",
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
          });
        }

        if (pcoinsRedeemed > 0 && uid) {
          const pcWalletRef = db.collection("pcoinWallets").doc(uid);
          await db.runTransaction(async (txn) => {
            const snap = await txn.get(pcWalletRef);
            const current = snap.exists ? Number(snap.data().balance || 0) : 0;
            const currentRedeemed = snap.exists ? Number(snap.data().totalRedeemed || 0) : 0;
            if (snap.exists) {
              txn.update(pcWalletRef, {
                balance:       current + pcoinsRedeemed,
                totalRedeemed: Math.max(currentRedeemed - pcoinsRedeemed, 0),
                updatedAt:     admin.firestore.FieldValue.serverTimestamp(),
              });
            } else {
              txn.set(pcWalletRef, {
                uid, balance: pcoinsRedeemed, pendingBalance: 0, totalEarned: 0, totalRedeemed: 0,
                createdAt: admin.firestore.FieldValue.serverTimestamp(),
                updatedAt: admin.firestore.FieldValue.serverTimestamp(),
              });
            }
          });
          await db.collection("pcoinLedger").add({
            uid, type: "pcoin_redeem_reversed", coins: pcoinsRedeemed, bookingId,
            turfId: booking.turfId || "", turfName: booking.turfName || "",
            note: "Booking cancelled by admin — PCoin used as discount refunded to wallet",
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
          });
        }

        if (vcoinsRedeemed > 0 && uid && booking.turfId) {
          const vcWalletRef = db.collection("vcoinWallets").doc(`${uid}_${booking.turfId}`);
          await db.runTransaction(async (txn) => {
            const snap = await txn.get(vcWalletRef);
            const current = snap.exists ? Number(snap.data().balance || 0) : 0;
            const currentRedeemed = snap.exists ? Number(snap.data().totalRedeemed || 0) : 0;
            if (snap.exists) {
              txn.update(vcWalletRef, {
                balance:       current + vcoinsRedeemed,
                totalRedeemed: Math.max(currentRedeemed - vcoinsRedeemed, 0),
                updatedAt:     admin.firestore.FieldValue.serverTimestamp(),
              });
            } else {
              txn.set(vcWalletRef, {
                uid, turfId: booking.turfId, turfName: booking.turfName || "",
                balance: vcoinsRedeemed, pendingBalance: 0, totalEarned: 0, totalRedeemed: 0,
                createdAt: admin.firestore.FieldValue.serverTimestamp(),
                updatedAt: admin.firestore.FieldValue.serverTimestamp(),
              });
            }
          });
          await db.collection("vcoinLedger").add({
            uid, type: "vcoin_redeem_reversed", coins: vcoinsRedeemed, bookingId,
            turfId: booking.turfId, turfName: booking.turfName || "",
            note: "Booking cancelled by admin — VCoin used as discount refunded to wallet",
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
          });
        }

        if (pcoinPending > 0 || vcoinPending > 0 || pcoinsRedeemed > 0 || vcoinsRedeemed > 0) {
          await bookingRef.update({
            pcoinPending: 0, vcoinPending: 0,
            pcoinsRedeemed: 0, vcoinsRedeemed: 0,
            pcoinsReturned: pcoinsRedeemed, vcoinsReturned: vcoinsRedeemed,
            coinStatus: "cancelled",
          }).catch(() => {});
        }
      } catch (coinErr) {
        console.warn("Admin cancel coin reversal failed (nonfatal): - server.js:2358", coinErr.message);
      }
      // =======================================================
      // END COIN REVERSAL
      // =======================================================

      sendPushToUser(booking.userId, "❌ Booking Cancelled by Venue",
        wasOnline && refundAmount > 0
          ? `Your booking at ${booking.turfName} on ${booking.dateString} was cancelled. Reason: ${reason}. ₹${refundAmount} refund initiated (5–7 days).`
          : `Your booking at ${booking.turfName} on ${booking.dateString} was cancelled. Reason: ${reason}.`,
        { screen: "bookings", bookingId }
      );
      if (booking.ownerId) {
        sendPushToUser(booking.ownerId, "🔔 Booking Cancelled by Admin",
          `Admin cancelled a booking at ${booking.turfName} on ${booking.dateString}. Reason: ${reason}.`,
          { screen: "owner-bookings" }
        );
      }

      return res.json({
        success: true, bookingId, refundStatus: refundNote, refundAmount, refundId,
        message: wasOnline && refundAmount > 0 ? `Booking cancelled. ₹${refundAmount} refund initiated.` : "Booking cancelled successfully.",
      });
    } catch (err) {
      console.error("admincancelbooking error: - server.js:2382", err);
      return res.status(500).json({ success: false, error: err.message });
    }
  });



  app.post("/owner-cancel-booking", adminActionLimiter, requireAdminOrOwner, async (req, res) => {
  try {
    const { bookingId, reason, note } = req.body;
    if (!bookingId) return res.status(400).json({ success: false, error: "bookingId is required" });
    if (!reason || !String(reason).trim()) {
      return res.status(400).json({ success: false, error: "A cancellation reason is required." });
    }
 
    const bookingRef = db.collection("bookings").doc(bookingId);
    const bookingDoc = await bookingRef.get();
    if (!bookingDoc.exists) return res.status(404).json({ success: false, error: "Booking not found" });
    const booking = bookingDoc.data();
 
    // ── Ownership guard: owners can only touch their own turf's bookings ──
    if (req.callerRole !== "admin" && booking.ownerId !== req.callerUid) {
      return res.status(403).json({ success: false, error: "You can only cancel bookings on your own turfs." });
    }
 
    if (booking.status === "cancelled") {
      return res.status(400).json({ success: false, error: "This booking is already cancelled." });
    }
 
    // ── Block cancelling bookings that already finished ──
    const bookingDate = booking.date?.toDate ? booking.date.toDate() : new Date(booking.dateString);
    const bookingDay  = new Date(bookingDate); bookingDay.setHours(0, 0, 0, 0);
    const today       = new Date(); today.setHours(0, 0, 0, 0);
    if (!isNaN(bookingDay.getTime()) && bookingDay < today) {
      return res.status(400).json({ success: false, error: "Cannot cancel a booking that has already passed." });
    }
 
    const paidAmount   = Number(booking.paidAmount || booking.advanceAmount || 0);
    const paymentId    = booking.paymentId || null;
    const wasOnline    = !!paymentId;
    const refundAmount = wasOnline ? paidAmount : 0;
 
    await bookingRef.update({
      status:                "cancelled",
      cancelledAt:           admin.firestore.FieldValue.serverTimestamp(),
      cancelledBy:           req.callerRole === "admin" ? "admin" : "owner",
      cancellationReason:    String(reason).trim(),
      ownerCancelNote:       note ? String(note).trim() : "",
      refundStatus:          wasOnline ? "pending" : "not_applicable",
      refundAmount,
      ownerSettlementStatus: "cancelled",
    });
      releaseOfferUse(bookingId, booking);
 
    // ── Auto refund the full online amount ──
    // sendRefund() is the single place that talks to Razorpay. It checks what
    // has already been refunded on this payment first, writes the real reason
    // onto the booking when Razorpay says no, and leaves it in a state the
    // retry sweeper can pick up.
    //
    // The cancellation itself is already saved above, so a refund that fails
    // here must NOT fail the whole request — it has to be reported honestly
    // instead. That is what refundOk carries back to the app.
    let refundId = null, refundNote = "not_applicable", refundOk = false;
    let refundError = null, refundSent = 0;
    if (wasOnline) {
      const r = await sendRefund({
        bookingRef, bookingId, paymentId,
        amountRupees: refundAmount,
        reason: `Owner cancelled: ${reason}`,
      });
      refundId    = r.refundId || null;
      refundNote  = r.state;
      refundOk    = r.ok;
      refundError = r.error || null;
      refundSent  = Number(r.amount || 0);
      if (!r.ok) console.error("Owner cancel: refund NOT sent - server.js", bookingId, r.state, r.error);
    }
 
    // ── Reverse pending coins + refund redeemed coins (never blocks the response) ──
    try {
      const pcoinPending = Number(booking.pcoinPending || 0);
      const vcoinPending = Number(booking.vcoinPending || 0);
      const pcoinsRedeemed = Number(booking.pcoinsRedeemed || 0);   // NEW
      const vcoinsRedeemed = Number(booking.vcoinsRedeemed || 0);   // NEW
      const uid = booking.userId;
 
      if (pcoinPending > 0 && uid) {
        const pcWalletRef = db.collection("pcoinWallets").doc(uid);
        await db.runTransaction(async (txn) => {
          const snap = await txn.get(pcWalletRef);
          if (!snap.exists) return;
          const current = Number(snap.data().pendingBalance || 0);
          txn.update(pcWalletRef, {
            pendingBalance: Math.max(current - pcoinPending, 0),
            updatedAt:      admin.firestore.FieldValue.serverTimestamp(),
          });
        });
        await db.collection("pcoinLedger").add({
          uid, type: "pcoin_earn_reversed", coins: pcoinPending, bookingId,
          turfId: booking.turfId || "", turfName: booking.turfName || "",
          note: "Booking cancelled by venue — pending coins reversed",
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      }
 
      if (vcoinPending > 0 && uid && booking.turfId) {
        const vcWalletRef = db.collection("vcoinWallets").doc(`${uid}_${booking.turfId}`);
        await db.runTransaction(async (txn) => {
          const snap = await txn.get(vcWalletRef);
          if (!snap.exists) return;
          const current = Number(snap.data().pendingBalance || 0);
          txn.update(vcWalletRef, {
            pendingBalance: Math.max(current - vcoinPending, 0),
            updatedAt:      admin.firestore.FieldValue.serverTimestamp(),
          });
        });
        await db.collection("vcoinLedger").add({
          uid, type: "vcoin_earn_reversed", coins: vcoinPending, bookingId,
          turfId: booking.turfId, turfName: booking.turfName || "",
          note: "Booking cancelled by venue — pending coins reversed",
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      }

      // ── NEW: refund PCoin the user REDEEMED (spent) on this booking ──
      if (pcoinsRedeemed > 0 && uid) {
        const pcWalletRef = db.collection("pcoinWallets").doc(uid);
        await db.runTransaction(async (txn) => {
          const snap = await txn.get(pcWalletRef);
          const current = snap.exists ? Number(snap.data().balance || 0) : 0;
          const currentRedeemed = snap.exists ? Number(snap.data().totalRedeemed || 0) : 0;
          if (snap.exists) {
            txn.update(pcWalletRef, {
              balance:       current + pcoinsRedeemed,
              totalRedeemed: Math.max(currentRedeemed - pcoinsRedeemed, 0),
              updatedAt:     admin.firestore.FieldValue.serverTimestamp(),
            });
          } else {
            txn.set(pcWalletRef, {
              uid, balance: pcoinsRedeemed, pendingBalance: 0, totalEarned: 0, totalRedeemed: 0,
              createdAt: admin.firestore.FieldValue.serverTimestamp(),
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            });
          }
        });
        await db.collection("pcoinLedger").add({
          uid, type: "pcoin_redeem_reversed", coins: pcoinsRedeemed, bookingId,
          turfId: booking.turfId || "", turfName: booking.turfName || "",
          note: "Booking cancelled by venue — PCoin used as discount refunded to wallet",
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      }

      // ── NEW: refund VCoin the user REDEEMED (spent) on this booking ──
      if (vcoinsRedeemed > 0 && uid && booking.turfId) {
        const vcWalletRef = db.collection("vcoinWallets").doc(`${uid}_${booking.turfId}`);
        await db.runTransaction(async (txn) => {
          const snap = await txn.get(vcWalletRef);
          const current = snap.exists ? Number(snap.data().balance || 0) : 0;
          const currentRedeemed = snap.exists ? Number(snap.data().totalRedeemed || 0) : 0;
          if (snap.exists) {
            txn.update(vcWalletRef, {
              balance:       current + vcoinsRedeemed,
              totalRedeemed: Math.max(currentRedeemed - vcoinsRedeemed, 0),
              updatedAt:     admin.firestore.FieldValue.serverTimestamp(),
            });
          } else {
            txn.set(vcWalletRef, {
              uid, turfId: booking.turfId, turfName: booking.turfName || "",
              balance: vcoinsRedeemed, pendingBalance: 0, totalEarned: 0, totalRedeemed: 0,
              createdAt: admin.firestore.FieldValue.serverTimestamp(),
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            });
          }
        });
        await db.collection("vcoinLedger").add({
          uid, type: "vcoin_redeem_reversed", coins: vcoinsRedeemed, bookingId,
          turfId: booking.turfId, turfName: booking.turfName || "",
          note: "Booking cancelled by venue — VCoin used as discount refunded to wallet",
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      }
 
      if (pcoinPending > 0 || vcoinPending > 0 || pcoinsRedeemed > 0 || vcoinsRedeemed > 0) {
        await bookingRef.update({
          pcoinPending: 0, vcoinPending: 0,
          pcoinsRedeemed: 0, vcoinsRedeemed: 0,   // NEW — zeroed so this can't be double-refunded
          pcoinsReturned: pcoinsRedeemed, vcoinsReturned: vcoinsRedeemed,
          coinStatus: "cancelled",
        }).catch(() => {});
      }
    } catch (coinErr) {
      console.warn("Owner cancel coin reversal failed (nonfatal): - server.js:2576", coinErr.message);
    }
 
    // ── Notify the user ──
    sendPushToUser(booking.userId, "❌ Booking Cancelled by Venue",
      refundOk && refundSent > 0
        ? `Your booking at ${booking.turfName} on ${booking.dateString} was cancelled by the venue. Reason: ${reason}. ₹${refundSent} refund initiated (5–7 business days).`
        : `Your booking at ${booking.turfName} on ${booking.dateString} was cancelled by the venue. Reason: ${reason}.`,
      { screen: "bookings", bookingId }
    );
 
    return res.json({
      success: true, bookingId,
      refundStatus: refundNote, refundOk, refundId, refundError,
      refundAmount: refundSent || refundAmount,
      message: refundOk && refundSent > 0
        ? `Booking cancelled. ₹${refundSent} refund initiated to the customer.`
        : wasOnline
          ? `Booking cancelled — but the refund did NOT go through: ${refundError || refundNote}. It will be retried automatically.`
          : "Booking cancelled successfully.",
    });
  } catch (err) {
    console.error("ownercancelbooking error: - server.js:2594", err);
    return res.status(500).json({ success: false, error: err.message || "Cancellation failed." });
  }
});
 
// =======================================================
// 🔁 OWNER RESCHEDULE BOOKING (online/app bookings)
// - Owner can only reschedule bookings on THEIR OWN turfs
// - Validates the new date + slots against existing bookings,
//   blocked slots, and active slot locks (excluding itself)
// - Keeps all payment amounts unchanged (same duration)
// - Stores a reschedule history trail + notifies the user
// =======================================================
app.post("/owner-reschedule-booking", adminActionLimiter, requireAdminOrOwner, async (req, res) => {
  try {
    const { bookingId, newDateString, newSlots, reason } = req.body;
 
    if (!bookingId) return res.status(400).json({ success: false, error: "bookingId is required" });
    if (!newDateString || !String(newDateString).trim()) {
      return res.status(400).json({ success: false, error: "newDateString is required" });
    }
    if (!Array.isArray(newSlots) || newSlots.length === 0) {
      return res.status(400).json({ success: false, error: "newSlots array is required" });
    }
 
    const bookingRef = db.collection("bookings").doc(bookingId);
    const bookingDoc = await bookingRef.get();
    if (!bookingDoc.exists) return res.status(404).json({ success: false, error: "Booking not found" });
    const booking = bookingDoc.data();
 
    // ── Ownership guard ──
    if (req.callerRole !== "admin" && booking.ownerId !== req.callerUid) {
      return res.status(403).json({ success: false, error: "You can only reschedule bookings on your own turfs." });
    }
 
    if (booking.status === "cancelled") {
      return res.status(400).json({ success: false, error: "Cannot reschedule a cancelled booking." });
    }
 
    // ── New date must not be in the past ──
    const newDate = new Date(newDateString);
    if (isNaN(newDate.getTime())) {
      return res.status(400).json({ success: false, error: "Invalid new date." });
    }
    const newDay = new Date(newDate); newDay.setHours(0, 0, 0, 0);
    const today  = new Date(); today.setHours(0, 0, 0, 0);
    if (newDay < today) {
      return res.status(400).json({ success: false, error: "Cannot reschedule to a past date." });
    }
 
    // ── Duration must match the original booking (keeps pricing intact) ──
    const oldSlots = Array.isArray(booking.selectedSlots) ? booking.selectedSlots : [];
    if (oldSlots.length > 0 && newSlots.length !== oldSlots.length) {
      return res.status(400).json({
        success: false,
        error: `New slot selection must have the same duration as the original booking (${oldSlots.length} segments).`,
      });
    }
 
    // ── Conflict checks in a transaction ──
    const cleanNewSlots = newSlots.map((s) => String(s).trim());
 
    await db.runTransaction(async (txn) => {
      // Existing bookings on the new date (excluding this booking)
      const existingSnap = await txn.get(
        db.collection("bookings")
          .where("turfId", "==", booking.turfId)
          .where("dateString", "==", newDateString)
      );
      const existingSlots = existingSnap.docs
        .filter((d) => d.id !== bookingId)
        .map((d) => d.data())
        .filter((b) => b.status !== "cancelled")
        .flatMap((b) => b.selectedSlots || [])
        .map((s) => String(s).trim());
 
      for (const slot of cleanNewSlots) {
        if (existingSlots.includes(slot)) {
          throw new Error(`SLOT_CONFLICT: Slot already booked: ${slot}`);
        }
      }
 
      // Blocked slots on the new date
      const blockedSnap = await txn.get(
        db.collection("blockedSlots")
          .where("turfId", "==", booking.turfId)
          .where("date", "==", newDateString)
      );
      const blockedList = blockedSnap.docs
        .flatMap((d) => (Array.isArray(d.data().slots) ? d.data().slots : [d.data().slotTime]).filter(Boolean))
        .map((s) => String(s).trim());
 
      for (const slot of cleanNewSlots) {
        if (blockedList.includes(slot)) {
          throw new Error(`SLOT_CONFLICT: Slot is blocked: ${slot}`);
        }
      }
 
      // Active slot locks by other users on the new date
      const lockSnap = await txn.get(
        db.collection("slotLocks")
          .where("turfId", "==", booking.turfId)
          .where("dateString", "==", newDateString)
      );
      const now = new Date();
      const lockedByOthers = lockSnap.docs.map((d) => d.data())
        .filter((l) => {
          const expiry = l.expiresAt?.toDate?.() || new Date(l.expiresAt);
          return l.userId !== booking.userId && expiry > now;
        })
        .map((l) => String(l.slotTime).trim());
 
      for (const slot of cleanNewSlots) {
        if (lockedByOthers.includes(slot)) {
          throw new Error(`SLOT_CONFLICT: Slot is being booked by another user: ${slot}`);
        }
      }
 
      // ── All clear — apply the reschedule ──
      const parsedDate = new Date(newDateString);
      txn.update(bookingRef, {
        dateString:    newDateString,
        date:          admin.firestore.Timestamp.fromDate(isNaN(parsedDate.getTime()) ? new Date() : parsedDate),
        selectedSlots: cleanNewSlots,
        rescheduled:   true,
        rescheduleCount: admin.firestore.FieldValue.increment(1),
        rescheduleHistory: admin.firestore.FieldValue.arrayUnion({
          fromDate:  booking.dateString || "",
          fromSlots: oldSlots,
          toDate:    newDateString,
          toSlots:   cleanNewSlots,
          by:        req.callerRole === "admin" ? "admin" : "owner",
          reason:    reason ? String(reason).trim() : "",
          at:        new Date().toISOString(),
        }),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    });
 
    // ── Notify the user of the new time ──
    const slotSummary = getProfessionalSlotRange(cleanNewSlots);
    const dateOnly    = newDateString.split(" ").slice(0, 3).join(" ") || newDateString;
    sendPushToUser(booking.userId, "🔁 Booking Rescheduled",
      `Your booking at ${booking.turfName} has been moved to ${dateOnly}, ${slotSummary}.${reason ? ` Reason: ${reason}` : ""}`,
      { screen: "bookings", bookingId }
    );
 
    return res.json({
      success: true, bookingId,
      newDateString, newSlots: cleanNewSlots,
      message: "Booking rescheduled successfully. The customer has been notified.",
    });
  } catch (err) {
    console.error("ownerreschedulebooking error: - server.js:2747", err);
    if (err.message?.startsWith("SLOT_CONFLICT")) {
      return res.status(409).json({
        success: false,
        slotConflict: true,
        error: err.message.replace("SLOT_CONFLICT: ", ""),
      });
    }
    return res.status(500).json({ success: false, error: err.message || "Reschedule failed." });
  }
});

 //new settlement section
app.post("/mark-settlement-paid", adminActionLimiter, requireAdminOrOwner, async (req, res) => {
  try {
    // Only real admins can mark payouts as sent — not owners themselves.
    if (req.callerRole !== "admin") {
      return res.status(403).json({ success: false, error: "Only admins can mark settlements as paid." });
    }
 
    const { key, turfId, turfName, ownerId, dateKey, date, amount, bookingIds, reference, note } = req.body;
 
    if (!key || !turfId || !ownerId || !dateKey || amount === undefined) {
      return res.status(400).json({ success: false, error: "Missing required settlement fields." });
    }
 
    const settlementRef = db.collection("settlements").doc(key);
 
    // Idempotency guard: if this turf-day was already marked paid, don't
    // re-write it (and don't send a duplicate notification) on a retry/double-tap.
    const existing = await settlementRef.get();
    if (existing.exists && existing.data().status === "paid") {
      return res.json({ success: true, key, alreadyPaid: true });
    }
 
    await settlementRef.set({
      turfId,
      turfName:   turfName || "",
      ownerId,
      dateKey,
      date:       date ? new Date(date) : new Date(dateKey),
      amount:     Number(amount),
      bookingIds: Array.isArray(bookingIds) ? bookingIds : [],
      status:     "paid",
      paidBy:     req.callerUid,
      reference:  reference || null,
      note:       note || null,
      paidAt:     admin.firestore.FieldValue.serverTimestamp(),
    }, { merge: true });
 
    // ── Notify the owner ──────────────────────────────────────────────────
    const amountFmt = `₹${Math.round(Number(amount)).toLocaleString("en-IN")}`;
    sendPushToUser(
      ownerId,
      "💰 Settlement Paid",
      `${turfName || "Your turf"} · ${dateKey} settlement of ${amountFmt} has been transferred to your bank account.`,
      { screen: "owner-settlement", settlementKey: key }
    );
 
    return res.json({ success: true, key });
  } catch (err) {
    console.error("marksettlementpaid error: - server.js:2808", err);
    return res.status(500).json({ success: false, error: err.message || "Could not mark settlement as paid." });
  }
});

  // =======================================================
  // 🔍 REFUND STATUS
  // =======================================================
  app.get("/refund-status/:bookingId", refundStatusLimiter, async (req, res) => {
    try {
      const { bookingId } = req.params;
      // New app sends the login token; older apps only send ?userId=.
      let userId = req.query.userId ? String(req.query.userId) : "";
      const bearer = String(req.headers["authorization"] || "").replace("Bearer ", "").trim();
      if (bearer) {
        try { userId = (await admin.auth().verifyIdToken(bearer)).uid; }
        catch { return res.status(401).json({ success: false, error: "Your login has expired. Please log in again." }); }
      }
      if (!bookingId || !userId) return res.status(400).json({ success: false, error: "bookingId and userId required" });

      const bookingDoc = await db.collection("bookings").doc(bookingId).get();
      if (!bookingDoc.exists) return res.status(404).json({ success: false, error: "Booking not found" });
      const booking = bookingDoc.data();
      if (booking.userId !== userId) return res.status(403).json({ success: false, error: "Unauthorised" });

      if (booking.refundId) {
        try {
          const refund = await razorpay.payments.fetchRefund(booking.paymentId, booking.refundId);
          return res.json({
            // Razorpay "pending" = refund created, money on its way (our "initiated")
            success: true, refundId: refund.id,
            refundStatus: refund.status === "pending" ? "initiated" : refund.status,
            refundAmount: refund.amount / 100, processedAt: refund.created_at,
          });
        } catch (e) { /* fall through to Firestore data */ }
      }

      return res.json({
        success: true, refundId: booking.refundId || null,
        refundStatus: booking.refundStatus || "not_applicable",
        refundAmount: booking.refundAmount || 0,
      });
    } catch (err) {
      console.error("refundstatus error: - server.js:2843", err);
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // =======================================================
  // 📱 STAFF PHONE (owner / operator / league owner)
  // Their number must be unique, and goes in phoneIndex so phone OTP
  // login always opens the right account.
  // Returns { d } (10 digits, "" when optional and empty) or { error }.
  // =======================================================
  async function checkStaffPhone(raw, required, exceptUid = null) {
    const typed = String(raw || "").trim();
    if (!typed) return required ? { error: "Phone number is required." } : { d: "" };
    const d = tenDigits(typed);
    if (!d) return { error: "Enter a valid 10-digit mobile number." };
    const taken = "This number is already used by another PlayOn account. Use a different number.";
    const ph = await db.collection("phoneIndex").doc(d).get();
    if (ph.exists && ph.data().uid !== exceptUid) return { error: taken };
    let other = await db.collection("users").where("phoneDigits", "==", d).limit(2).get();
    if (other.docs.some((x) => x.id !== exceptUid)) return { error: taken };
    other = await db.collection("users").where("phone", "in", phoneShapes(d)).limit(3).get();
    if (other.docs.some((x) => x.id !== exceptUid)) return { error: taken };
    return { d };
  }
  const prettyPhone = (d) => `+91 ${d.slice(0, 5)} ${d.slice(5)}`;
  async function saveStaffPhoneIndex(uid, d) {
    if (!d) return;
    await db.collection("phoneIndex").doc(d).set({ uid, verified: false, updatedAt: admin.firestore.FieldValue.serverTimestamp() });
  }

  // POST /admin/staff-phone   Body: { uid, phone }   (admin only)
  // Changing a staff member's number from the admin panel.
  app.post("/admin/staff-phone", adminActionLimiter, requireAdminOrOwner, async (req, res) => {
    try {
      if (req.callerRole !== "admin") return res.status(403).json({ success: false, error: "Admins only." });
      const uid = String(req.body?.uid || "");
      const uSnap = uid ? await db.collection("users").doc(uid).get() : null;
      if (!uSnap || !uSnap.exists) return res.status(404).json({ success: false, error: "Account not found." });
      const u = uSnap.data();
      const chk = await checkStaffPhone(req.body?.phone, u.role === "owner", uid);
      if (chk.error) return res.status(409).json({ success: false, error: chk.error });
      const oldD = tenDigits(u.phoneDigits || u.phone);
      await db.collection("users").doc(uid).set({
        phone: chk.d ? prettyPhone(chk.d) : "", phoneDigits: chk.d || admin.firestore.FieldValue.delete(),
        phoneVerified: false,
      }, { merge: true });
      if (oldD && oldD !== chk.d) {
        const old = await db.collection("phoneIndex").doc(oldD).get();
        if (old.exists && old.data().uid === uid) await old.ref.delete();
      }
      await saveStaffPhoneIndex(uid, chk.d);
      return res.json({ success: true, phone: chk.d ? prettyPhone(chk.d) : "" });
    } catch (e) {
      console.error("staff-phone error:", e);
      return res.status(500).json({ success: false, error: "Could not update the number." });
    }
  });

  // =======================================================
  // 👤 CREATE OWNER
  // =======================================================
  app.post("/create-owner", adminActionLimiter, requireAdminOrOwner, async (req, res) => {
    try {
      // Only PlayOn admin makes owner accounts (an owner could make more owners).
      if (req.callerRole !== "admin") {
        return res.status(403).json({ success: false, error: "Admins only." });
      }
      const { name, email, phone, password, businessName, location, description,
              bankAccountNo, bankIfsc, bankName, bankUpi } = req.body;

      if (!bankAccountNo || String(bankAccountNo).trim().length < 9) {
        return res.status(400).json({ success: false, error: "Valid bank account number is required." });
      }
      const ifscClean = String(bankIfsc || "").trim().toUpperCase();
      if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifscClean)) {
        return res.status(400).json({ success: false, error: "Valid IFSC code is required (e.g. SBIN0001234)." });
      }
      if (!bankName || !String(bankName).trim()) {
        return res.status(400).json({ success: false, error: "Account holder name is required." });
      }

      const chk = await checkStaffPhone(phone, true);
      if (chk.error) return res.status(409).json({ success: false, error: chk.error });

      const userRecord = await admin.auth().createUser({ email, password, displayName: name });
      await saveStaffPhoneIndex(userRecord.uid, chk.d);
      await db.collection("users").doc(userRecord.uid).set({
        name, email, phone: prettyPhone(chk.d), phoneDigits: chk.d, businessName,
        location: location || "", description: description || "",
        role: "owner", status: "active",
        banking: {
          accountNo: String(bankAccountNo).trim(),
          ifsc:      ifscClean,
          name:      String(bankName).trim(),
          upi:       bankUpi ? String(bankUpi).trim() : null,
          verified:  false,
          addedAt:   admin.firestore.FieldValue.serverTimestamp(),
        },
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      });

      res.json({ success: true, uid: userRecord.uid });
    } catch (e) {
      res.status(400).json({ success: false, error: e.message });
    }
  });

  // =======================================================
  // 👤 CREATE OPERATOR
  // =======================================================
  app.post("/create-operator", adminActionLimiter, requireAdminOrOwner, async (req, res) => {
    try {
      const { name, email, phone, password, turfId, turfName } = req.body;
      // An owner can only add operators to their own account and turfs.
      const ownerId = req.callerRole === "admin" ? req.body.ownerId : req.callerUid;
      if (req.callerRole !== "admin" && turfId) {
        const t = await db.collection("turfs").doc(String(turfId)).get();
        if (!t.exists || t.data().ownerId !== req.callerUid) {
          return res.status(403).json({ success: false, error: "You can only add operators to your own turfs." });
        }
      }
      const chk = await checkStaffPhone(phone, false);
      if (chk.error) return res.status(409).json({ success: false, error: chk.error });
      const userRecord = await admin.auth().createUser({ email, password, displayName: name });
      await saveStaffPhoneIndex(userRecord.uid, chk.d);
      await db.collection("users").doc(userRecord.uid).set({
        name, email, phone: chk.d ? prettyPhone(chk.d) : "", ...(chk.d ? { phoneDigits: chk.d } : {}), role: "turf-operator",
        ownerId: ownerId || null, turfId: turfId || null, turfName: turfName || "",
        status: "active", createdAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      res.json({ success: true, uid: userRecord.uid });
    } catch (e) {
      res.status(400).json({ success: false, error: e.message });
    }
  });

  // =======================================================
  // 🏆 CREATE LEAGUE OWNER
  // =======================================================
  app.post("/create-league-owner", adminActionLimiter, requireAdminOrOwner, async (req, res) => {
    try {
      if (req.callerRole !== "admin") {
        return res.status(403).json({ success: false, error: "Only admins can create league owners." });
      }
      const { name, email, phone, password, organizationName, city, description,
              bankAccountNo, bankIfsc, bankName, bankUpi } = req.body;

      if (!name || !String(name).trim()) return res.status(400).json({ success: false, error: "Name is required." });
      if (!email || !String(email).trim()) return res.status(400).json({ success: false, error: "Email is required." });
      if (!password || String(password).length < 6) return res.status(400).json({ success: false, error: "Password must be at least 6 characters." });
      if (!city || !String(city).trim()) return res.status(400).json({ success: false, error: "City is required." });

      let banking = null;
      if (bankAccountNo || bankIfsc || bankName) {
        const ifscClean = String(bankIfsc || "").trim().toUpperCase();
        if (!bankAccountNo || String(bankAccountNo).trim().length < 9)
          return res.status(400).json({ success: false, error: "Bank account number looks invalid." });
        if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifscClean))
          return res.status(400).json({ success: false, error: "Valid IFSC code is required (e.g. SBIN0001234)." });
        banking = {
          accountNo: String(bankAccountNo).trim(), ifsc: ifscClean,
          name:      String(bankName || name).trim(),
          upi:       bankUpi ? String(bankUpi).trim() : null,
          verified:  false, addedAt: admin.firestore.FieldValue.serverTimestamp(),
        };
      }

      const chk = await checkStaffPhone(phone, false);
      if (chk.error) return res.status(409).json({ success: false, error: chk.error });

      const userRecord = await admin.auth().createUser({
        email: String(email).trim(), password, displayName: name,
      });
      await saveStaffPhoneIndex(userRecord.uid, chk.d);
      await db.collection("users").doc(userRecord.uid).set({
        name:             String(name).trim(),
        email:            String(email).trim(),
        phone:            chk.d ? prettyPhone(chk.d) : "",
        ...(chk.d ? { phoneDigits: chk.d } : {}),
        organizationName: organizationName ? String(organizationName).trim() : "",
        city:             String(city).trim(),
        description:      description ? String(description).trim() : "",
        role:             "league-owner",
        status:           "active",
        banking,
        createdAt:        admin.firestore.FieldValue.serverTimestamp(),
        createdBy:        req.callerUid,
      });

      res.json({ success: true, uid: userRecord.uid });
    } catch (e) {
      console.error("createleagueowner error: - server.js:2957", e);
      res.status(400).json({ success: false, error: e.message });
    }
  });

  // =======================================================
  // 🗑️ DELETE OWNER
  // =======================================================
  app.delete("/delete-owner/:uid", adminActionLimiter, requireAdminOrOwner, async (req, res) => {
    try {
      const { uid } = req.params;
      if (!uid) return res.status(400).json({ success: false, error: "uid is required" });

      // Owners may only remove their OWN operators, never other accounts.
      if (req.callerRole !== "admin") {
        const target = await db.collection("users").doc(uid).get();
        const t = target.exists ? target.data() : null;
        if (!t || !["turf-operator", "operator"].includes(t.role) || t.ownerId !== req.callerUid) {
          return res.status(403).json({ success: false, error: "You can only remove your own operators." });
        }
      }

      const turfSnap = await db.collection("turfs").where("ownerId", "==", uid).get();
      if (!turfSnap.empty) {
        const batch = db.batch();
        turfSnap.docs.forEach((d) => batch.update(d.ref, { active: false, deactivatedReason: "owner_deleted" }));
        await batch.commit();
      }

      const operatorSnap = await db.collection("users")
        .where("role", "==", "turf-operator").where("ownerId", "==", uid).get();
      if (!operatorSnap.empty) {
        const batch = db.batch();
        operatorSnap.docs.forEach((d) =>
          batch.update(d.ref, { ownerId: null, turfId: null, turfName: "", status: "inactive" })
        );
        await batch.commit();
      }

      // Free the owner's number
      const ownerSnap = await db.collection("users").doc(uid).get();
      const ownD = ownerSnap.exists ? tenDigits(ownerSnap.data().phoneDigits || ownerSnap.data().phone) : "";
      if (ownD) {
        const ph = await db.collection("phoneIndex").doc(ownD).get();
        if (ph.exists && ph.data().uid === uid) await ph.ref.delete();
      }

      await admin.auth().deleteUser(uid);
      await db.collection("users").doc(uid).delete();

      res.json({ success: true, turfsDeactivated: turfSnap.size, operatorsUnlinked: operatorSnap.size });
    } catch (e) {
      console.error("deleteowner error: - server.js:2992", e);
      res.status(400).json({ success: false, error: e.message });
    }
  });


  // ── Sign in with Apple: revoke on account delete (Apple rule 5.1.1(v)) ──
  // Needs Render env vars (from Apple Developer > Keys, "Sign in with Apple" key):
  //   APPLE_TEAM_ID      e.g. 22B27S5HQ7
  //   APPLE_KEY_ID       the 10-character Key ID
  //   APPLE_PRIVATE_KEY  full text of the AuthKey_XXXX.p8 file (\n allowed)
  //   APPLE_CLIENT_ID    app bundle id: com.playonnew.app
  // If any is missing we just skip the revoke; the account is still deleted.
  function appleClientSecret() {
    const teamId = process.env.APPLE_TEAM_ID;
    const keyId = process.env.APPLE_KEY_ID;
    const clientId = process.env.APPLE_CLIENT_ID || "com.playonnew.app";
    const pk = (process.env.APPLE_PRIVATE_KEY || "").replace(/\\n/g, "\n");
    if (!teamId || !keyId || !pk) return null;
    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const now = Math.floor(Date.now() / 1000);
    const head = b64({ alg: "ES256", kid: keyId });
    const body = b64({ iss: teamId, iat: now, exp: now + 300, aud: "https://appleid.apple.com", sub: clientId });
    const sig = crypto.sign("sha256", Buffer.from(`${head}.${body}`), { key: pk, dsaEncoding: "ieee-p1363" });
    return { clientId, secret: `${head}.${body}.${sig.toString("base64url")}` };
  }

  async function revokeAppleLogin(authCode) {
    if (!authCode) return "no-code";
    const cs = appleClientSecret();
    if (!cs) return "no-config";
    const post = async (url, o) => {
      const r = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(o).toString(),
        signal: AbortSignal.timeout(10000),
      });
      const txt = await r.text();
      if (!r.ok) throw new Error(`Apple ${r.status}: ${txt.slice(0, 200)}`);
      try { return JSON.parse(txt || "{}"); } catch { return {}; }
    };
    // 1) one-time code -> refresh token
    const tok = await post("https://appleid.apple.com/auth/token", {
      client_id: cs.clientId, client_secret: cs.secret, code: String(authCode), grant_type: "authorization_code",
    });
    const refresh = tok.refresh_token;
    const access = tok.access_token;
    if (!refresh && !access) return "no-token";
    // 2) revoke it
    await post("https://appleid.apple.com/auth/revoke", {
      client_id: cs.clientId, client_secret: cs.secret,
      token: refresh || access, token_type_hint: refresh ? "refresh_token" : "access_token",
    });
    return "revoked";
  }

  //delete user setion button //

  app.delete("/delete-my-account", async (req, res) => {
    try {
      // 1) Verify Firebase ID token from the Authorization header
      const authHeader = req.headers.authorization || "";
      const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : null;
      if (!token) {
        return res.status(401).json({ success: false, error: "Missing auth token." });
      }
  
      let decoded;
      try {
        decoded = await admin.auth().verifyIdToken(token);
      } catch {
        return res.status(401).json({ success: false, error: "Invalid or expired token." });
      }
  
      const uid = decoded.uid;
  
      // 2) Load the user doc and check role — only regular users self-delete
      const userRef  = db.collection("users").doc(uid);
      const userSnap = await userRef.get();
  
      if (userSnap.exists) {
        const role = userSnap.data().role;
        if (role === "owner" || role === "turf-operator" || role === "operator" || role === "admin") {
          return res.status(403).json({
            success: false,
            error: "Business accounts cannot be self-deleted. Please contact support at playonsport03@gmail.com.",
          });
        }
      }
  
      // 3) Delete related personal data (best-effort, never blocks deletion)
      //    Player profile (Playon Pro), if one exists
      await db.collection("playerProfiles").doc(uid).delete().catch(() => {});
      //    Free their phone number so it can be used for a new account
      if (userSnap.exists) {
        const digits = String(userSnap.data().phoneDigits || userSnap.data().phone || "").replace(/\D/g, "").slice(-10);
        if (digits.length === 10) {
          const ph = await db.collection("phoneIndex").doc(digits).get().catch(() => null);
          if (ph && ph.exists && ph.data().uid === uid) await ph.ref.delete().catch(() => {});
        }
      }
  
      // 4) Delete the Firestore user document
      await userRef.delete().catch(() => {});
  
      // 5) Apple accounts: cancel the Apple login too (best-effort, never blocks)
      if (decoded.firebase?.sign_in_provider === "apple.com" || (req.body && req.body.appleAuthCode)) {
        try {
          const r = await revokeAppleLogin(req.body && req.body.appleAuthCode);
          console.log(`🍎 Apple revoke for ${uid}: ${r}`);
        } catch (e) {
          console.warn(`🍎 Apple revoke failed for ${uid}:`, e.message);
        }
      }

      // 6) Delete the Firebase Auth account (this signs them out everywhere)
      await admin.auth().deleteUser(uid);
  
      console.log(`🗑️ Account selfdeleted: ${uid} - server.js:3042`);
      return res.json({ success: true });
    } catch (err) {
      console.error("deletemyaccount error: - server.js:3045", err);
      return res.status(500).json({ success: false, error: err.message || "Could not delete account." });
    }
  });

  // =======================================================
  // ⭐ POST /rate-turf
  // Body: { bookingId, stars }   (stars = whole number 1 to 5)
  // Auth: Firebase token of the user
  // Only the user who made the booking can rate, only after the slot has
  // ended, and never on a cancelled booking. One rating per user per venue
  // (all courts of a venue share it); rating again replaces the old stars.
  // Writes turfRatings/{venueKey_uid}, turfRatingStats/{venueKey} and
  // ratingAvg + ratingCount on every court doc of the venue. The app shows
  // the average only once ratingCount >= 3 (before that the turf is "New").
  // =======================================================
  const rateTurfLimiter = rateLimit({
    windowMs: 10 * 60 * 1000, max: 20,
    standardHeaders: true, legacyHeaders: false, handler: rateLimitHandler,
  });

  app.post("/rate-turf", rateTurfLimiter, requireAuth, async (req, res) => {
    try {
      const uid       = req.callerUid;
      const bookingId = String(req.body?.bookingId || "").trim();
      const stars     = Number(req.body?.stars);
      if (!bookingId || !Number.isInteger(stars) || stars < 1 || stars > 5) {
        return res.status(400).json({ success: false, error: "Pick 1 to 5 stars." });
      }

      const bSnap = await db.collection("bookings").doc(bookingId).get();
      if (!bSnap.exists) return res.status(404).json({ success: false, error: "Booking not found." });
      const booking = bSnap.data();
      if (booking.userId !== uid) {
        return res.status(403).json({ success: false, error: "You can only rate your own booking." });
      }
      if (booking.status === "cancelled") {
        return res.status(400).json({ success: false, error: "A cancelled booking can't be rated." });
      }
      if (!booking.turfId || booking.tableId || booking.bookingType === "ball_machine") {
        return res.status(400).json({ success: false, error: "Only turf bookings can be rated for now." });
      }

      const tSnap = await db.collection("turfs").doc(String(booking.turfId)).get();
      if (!tSnap.exists) return res.status(404).json({ success: false, error: "Turf not found." });
      const turf = tSnap.data();
      if (turf.venueType === "snooker") {
        return res.status(400).json({ success: false, error: "Only turf bookings can be rated for now." });
      }

      const endAt = slotEndTimeIST(booking, Number(turf.openingTime || 0) * 60);
      if (!endAt) return res.status(400).json({ success: false, error: "Couldn't read this booking's time." });
      if (endAt > new Date()) {
        return res.status(400).json({ success: false, error: "You can rate once your game is over." });
      }

      // All courts of a venue share one rating
      const venueKey = String(turf.venueId || booking.turfId);
      let courtIds = [String(booking.turfId)];
      if (turf.venueId) {
        const cs = await db.collection("turfs").where("venueId", "==", turf.venueId).get();
        courtIds = Array.from(new Set([...courtIds, ...cs.docs.map((d) => d.id)]));
      }

      const ratingRef = db.collection("turfRatings").doc(`${venueKey}_${uid}`);
      const statsRef  = db.collection("turfRatingStats").doc(venueKey);
      let out = { avg: 0, count: 0, updated: false };

      await db.runTransaction(async (t) => {
        const [rSnap, sSnap] = await Promise.all([t.get(ratingRef), t.get(statsRef)]);
        const oldStars = rSnap.exists ? Number(rSnap.data().stars) || 0 : 0;
        let sum   = sSnap.exists ? Number(sSnap.data().sum)   || 0 : 0;
        let count = sSnap.exists ? Number(sSnap.data().count) || 0 : 0;
        if (oldStars) sum += stars - oldStars;
        else { sum += stars; count += 1; }
        const avg = count ? Math.round((sum / count) * 10) / 10 : 0;
        const now = admin.firestore.FieldValue.serverTimestamp();

        t.set(ratingRef, {
          uid, venueId: venueKey, turfId: String(booking.turfId), turfIds: courtIds,
          turfName: turf.name || booking.turfName || "", stars, bookingId,
          updatedAt: now, ...(rSnap.exists ? {} : { createdAt: now }),
        }, { merge: true });
        t.set(statsRef, { venueId: venueKey, sum, count, avg, updatedAt: now }, { merge: true });
        courtIds.forEach((id) => t.update(db.collection("turfs").doc(id), { ratingAvg: avg, ratingCount: count }));
        out = { avg, count, updated: !!oldStars };
      });

      return res.json({ success: true, stars, ratingAvg: out.avg, ratingCount: out.count, updated: out.updated });
    } catch (err) {
      console.error("rate-turf error:", err);
      return res.status(500).json({ success: false, error: "Couldn't save your rating. Try again." });
    }
  });

    // =======================================================
  // 📞 CALL LEAD — user tapped Call / WhatsApp on a phone turf
  // POST /call-lead
  // Body: { turfId, channel: "call" | "whatsapp" }
  // Auth: Firebase token of the user
  // Logs the lead (no customer name/number) + pushes owner & operator
  // (max 1 push per user+turf every 10 minutes)
  // =======================================================
  const callLeadLimiter = rateLimit({
    windowMs: 10 * 60 * 1000, max: 30,
    standardHeaders: true, legacyHeaders: false, handler: rateLimitHandler,
  });

  app.post("/call-lead", callLeadLimiter, async (req, res) => {
    try {
      const token = (req.headers["authorization"] || "").replace("Bearer ", "").trim();
      if (!token) return res.status(401).json({ success: false, error: "Missing token" });

      let decoded;
      try { decoded = await admin.auth().verifyIdToken(token); }
      catch { return res.status(401).json({ success: false, error: "Invalid or expired token" }); }
      const uid = decoded.uid;

      const turfId  = String(req.body.turfId || "").trim();
      const channel = req.body.channel === "whatsapp" ? "whatsapp" : "call";
      if (!turfId) return res.status(400).json({ success: false, error: "turfId is required" });

      const turfSnap = await db.collection("turfs").doc(turfId).get();
      if (!turfSnap.exists) return res.status(404).json({ success: false, error: "Turf not found" });
      const turf = turfSnap.data();
      if ((turf.bookingMode || "online") === "online") {
        return res.status(400).json({ success: false, error: "This turf does not take phone bookings" });
      }

      // 1) Always log the lead — owners only ever see COUNTS, never who called.
      //    userId is kept for admin use only.
      await db.collection("callLeads").add({
        turfId,
        turfName:   turf.name || "",
        ownerId:    turf.ownerId || "",
        operatorId: turf.operatorId || "",
        userId:     uid,
        channel,
        createdAt:  admin.firestore.FieldValue.serverTimestamp(),
      });

      // 2) Push owner + operator — throttled so repeated taps don't spam them
      const throttleRef  = db.collection("callLeadThrottle").doc(`${uid}_${turfId}`);
      const throttleSnap = await throttleRef.get();
      const lastAt       = throttleSnap.exists ? throttleSnap.data().lastAt?.toMillis?.() || 0 : 0;

      if (Date.now() - lastAt > 10 * 60 * 1000) {
        await throttleRef.set({ lastAt: admin.firestore.FieldValue.serverTimestamp() });

        const title = "📞 New customer from PlayOn";
        const body  = channel === "call"
          ? `A PlayOn customer is calling you about ${turf.name}.`
          : `A PlayOn customer is messaging you on WhatsApp about ${turf.name}.`;
        const data  = { type: "call_lead", turfId };

        await Promise.all([
          sendPushToUser(turf.ownerId, title, body, data),
          turf.operatorId ? sendPushToUser(turf.operatorId, title, body, data) : null,
        ]);
      }

      return res.json({ success: true });
    } catch (err) {
      console.error("callLead error: - server.js:3118", err);
      return res.status(500).json({ success: false, error: err.message });
    }
  });
  // =======================================================
  // 🏋️ CREATE GYM MEMBERSHIP ORDER
  // =======================================================
  app.post("/create-gym-order", orderLimiter, async (req, res) => {
    try {
      const { gymId, planId, userId, customerName, customerPhone, batch, promoId, promoCode } = req.body;
      if (!gymId || !planId) return res.status(400).json({ error: "gymId and planId are required" });

      const gymDoc = await db.collection("gyms").doc(gymId).get();
      if (!gymDoc.exists) return res.status(404).json({ error: "Gym not found" });
      const gym = gymDoc.data();
      // Owners can't buy a membership at their own gym ("Switch to User" side).
      if (gym.ownerId && userId && gym.ownerId === userId) {
        return res.json({ success: false, ownVenue: true, error: "This is your own gym. Owners can't buy a membership at their own gym." });
      }
      if (gym.active === false) return res.status(400).json({ error: "This gym is not currently available" });

      const maxMembers = Number(gym.maxMembers || 0);
      if (maxMembers > 0) {
        const now        = new Date();
        const activeSnap = await db.collection("memberships")
          .where("gymId", "==", gymId)
          .where("endDate", ">", admin.firestore.Timestamp.fromDate(now))
          .get();
        if (activeSnap.size >= maxMembers) {
          return res.status(409).json({ error: "This gym is full right now. No slots left." });
        }
      }

      const plans = Array.isArray(gym.plans) ? gym.plans : [];
      const plan  = plans.find((p) => p.id === planId);
      if (!plan) return res.status(400).json({ error: "Invalid membership plan" });

      const fullPrice = Number(plan.price);
      const months    = Number(plan.months || 1);
      if (!fullPrice || fullPrice <= 0) return res.status(400).json({ error: "Invalid plan amount" });

      let discount = 0;
      if (promoId) {
        const pSnap = await db.collection("promoCodes").doc(promoId).get();
        if (pSnap.exists && pSnap.data().active) {
          const promo = pSnap.data();
          const now  = new Date();
          const from = promo.validFrom?.toDate ? promo.validFrom.toDate() : new Date(promo.validFrom);
          const to   = promo.validTo?.toDate   ? promo.validTo.toDate()   : new Date(promo.validTo);
          const okWindow = (!from || now >= from) && (!to || now <= to);
          const okUses   = !(promo.totalUses > 0 && promo.usedCount >= promo.totalUses);
          if (okWindow && okUses) {
            if (promo.type === "flat") discount = Number(promo.value);
            else if (promo.type === "percent") {
              discount = Math.round((fullPrice * Number(promo.value)) / 100);
              if (promo.maxDiscount > 0) discount = Math.min(discount, promo.maxDiscount);
            }
            discount = Math.max(0, Math.min(discount, fullPrice));
          }
        }
      }
      const amount = Math.max(fullPrice - discount, 1);

      const order = await razorpay.orders.create({ amount: amount * 100, currency: "INR", receipt: "gym_" + Date.now() });

      await db.collection("gymOrders").doc(order.id).set({
        gymId, gymName: gym.name || "", gymLocation: gym.location || "",
        image: (Array.isArray(gym.images) && gym.images[0]) || gym.image || "",
        ownerId: gym.ownerId || null, ownerName: gym.ownerName || "",
        userId: userId || null,
        planId: plan.id, planLabel: plan.label, months,
        fullPrice, discount, amount,
        promoId: promoId || null, promoCode: promoCode || null,
        customerName: customerName || "", customerPhone: customerPhone || "", batch: batch || "",
        orderId: order.id, orderStatus: "created", paymentStatus: "pending",
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      });

      return res.json({ orderId: order.id, amount: order.amount, currency: order.currency, key: process.env.KEY_ID });
    } catch (err) {
      console.error("creategymorder error: - server.js:3194", err);
      return res.status(500).json({ error: err.message });
    }
  });

  // =======================================================
  // 🏋️ VERIFY GYM PAYMENT
  // =======================================================
  app.post("/verify-gym-payment", verifyLimiter, keepVerifyHandler("gym", async (req, res) => {
    try {
      const { order_id, payment_id, signature } = req.body;
      if (!order_id || !payment_id || !signature) return res.status(400).json({ success: false, error: "Missing fields" });

      const expectedSignature = crypto
        .createHmac("sha256", process.env.KEY_SECRET)
        .update(order_id + "|" + payment_id)
        .digest("hex");
      if (expectedSignature !== signature) return res.status(400).json({ success: false, error: "Invalid signature" });

      const payment = await razorpay.payments.fetch(payment_id);
      if (payment.status !== "captured") return res.status(400).json({ success: false, error: "Payment not captured" });

      const orderRef = db.collection("gymOrders").doc(order_id);
      let membershipId = null, alreadyPaid = false, orderData = null;

      await db.runTransaction(async (txn) => {
        const orderDoc = await txn.get(orderRef);
        if (!orderDoc.exists) throw new Error("Order not found");
        orderData = orderDoc.data();
        if (orderData.orderStatus === "paid") { alreadyPaid = true; return; }

        const start = new Date();
        const end   = new Date(start);
        end.setMonth(end.getMonth() + Number(orderData.months || 1));

        const memRef = db.collection("memberships").doc();
        membershipId = memRef.id;

        txn.set(memRef, {
          userId: orderData.userId || null,
          gymId: orderData.gymId, gymName: orderData.gymName,
          ownerId: orderData.ownerId || null,
          planId: orderData.planId, planLabel: orderData.planLabel, months: orderData.months,
          amount: orderData.amount, fullPrice: orderData.fullPrice || orderData.amount,
          discount: orderData.discount || 0,
          promoId: orderData.promoId || null, promoCode: orderData.promoCode || null,
          customerName: orderData.customerName || "", phone: orderData.customerPhone || "",
          batch: orderData.batch || "", source: "app",
          startDate: admin.firestore.Timestamp.fromDate(start),
          endDate:   admin.firestore.Timestamp.fromDate(end),
          paymentId: payment_id, orderId: order_id, status: "active",
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
        });

        txn.update(orderRef, {
          orderStatus: "paid", paymentStatus: "paid", paymentId: payment_id,
          membershipId, paidAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      });

      if (alreadyPaid) {
        const existing = await db.collection("memberships").where("orderId", "==", order_id).limit(1).get();
        return res.json({ success: true, membershipId: existing.empty ? null : existing.docs[0].id });
      }

      if (orderData.promoId && membershipId) {
        try {
          await db.collection("promoUsage").add({
            promoId: orderData.promoId, promoCode: orderData.promoCode || "",
            userId: orderData.userId, bookingId: membershipId, gymId: orderData.gymId,
            discountApplied: orderData.discount || 0,
            usedAt: admin.firestore.FieldValue.serverTimestamp(),
          });
          await db.collection("promoCodes").doc(orderData.promoId).update({
            usedCount: admin.firestore.FieldValue.increment(1),
          });
        } catch (e) { console.warn("gym promo usage failed: - server.js:3270", e.message); }
      }

      sendPushToUser(orderData.userId, "🎉 Membership Active!",
        `Your ${orderData.planLabel} membership at ${orderData.gymName} is now active.`,
        { screen: "memberships", membershipId }
      );
      if (orderData.ownerId) {
        sendPushToUser(orderData.ownerId, "💪 New Member",
          `Someone just bought a ${orderData.planLabel} plan at ${orderData.gymName}.`,
          { screen: "owner-gym", membershipId }
        );
      }

      return res.json({ success: true, membershipId });
    } catch (err) {
      console.error("verifygympayment error: - server.js:3286", err);
      return res.status(500).json({ success: false, error: err.message || "Verification failed" });
    }
  }));

  // =======================================================
  // 🏆 LEAGUES
  // =======================================================
  const LEAGUE_FORMATS = ["round_robin", "knockout", "groups_knockout"];

  app.post("/create-league", leagueHostLimiter, requireLeagueOwnerOrAdmin, async (req, res) => {
    try {
      const { name, sport, format, city, venue, description, startDate, registrationDeadline,
              entryFee, maxTeams, prizePoolPercent, hostType,
              season, endDate, groups, logoUrl, qualifyPerGroup, pointsWin, pointsDraw,
              rules, prizes, organizerPhone } = req.body;
      const ht = hostType === "open" ? "open" : "managed";

      if (!name || !String(name).trim()) return res.status(400).json({ success: false, error: "League name is required." });
      if (String(name).trim().length > 80) return res.status(400).json({ success: false, error: "League name can be at most 80 letters." });
      if (!sport || !String(sport).trim()) return res.status(400).json({ success: false, error: "Sport is required." });
      if (!LEAGUE_FORMATS.includes(format)) return res.status(400).json({ success: false, error: "Invalid league format." });
      if (startDate && !isRealDay(String(startDate).trim())) return res.status(400).json({ success: false, error: "Start date is not a real date." });
      if (!city || !String(city).trim()) return res.status(400).json({ success: false, error: "City is required." });

      let fee   = Number(entryFee || 0);
      let teams = Number(maxTeams || 0);
      const prize = Number(prizePoolPercent || 0);

      if (ht === "open") {
        if (isNaN(fee) || fee < 0) return res.status(400).json({ success: false, error: "Entry fee must be 0 or more." });
        if (isNaN(teams) || teams < 2) return res.status(400).json({ success: false, error: "Max teams must be at least 2." });
      } else {
        // Self-managed: fee is only shown on the league page, the host collects it.
        if (isNaN(fee) || fee < 0) fee = 0;
        if (isNaN(teams) || teams < 0) teams = 0;
      }
      if (fee > 10000000) return res.status(400).json({ success: false, error: "Entry fee is too high." });
      if (teams > 64) return res.status(400).json({ success: false, error: "A league can have at most 64 teams." });
      fee = Math.round(fee); teams = Math.floor(teams);
      if (isNaN(prize) || prize < 0 || prize > 100) return res.status(400).json({ success: false, error: "Prize pool % must be 0–100." });

      const { matchType, category } = req.body;
      const extra = leagueExtras({ season, endDate, groups, logoUrl, qualifyPerGroup, pointsWin, pointsDraw, rules, prizes, organizerPhone, matchType, category }, format);
      if (extra.error) return res.status(400).json({ success: false, error: extra.error });
      if (startDate && extra.fields.endDate && extra.fields.endDate < String(startDate).trim())
        return res.status(400).json({ success: false, error: "End date can't be before the start date." });
      const pwin = extra.fields.pointsWin ?? 2, pdraw = extra.fields.pointsDraw ?? 1;
      if (format !== "knockout" && pdraw > pwin)
        return res.status(400).json({ success: false, error: "Points for a draw can't be more than points for a win." });

      const ref = db.collection("leagues").doc();
      await ref.set({
        ...extra.fields,
        name: String(name).trim(), sport: String(sport).trim(), format, hostType: ht,
        city: String(city).trim().slice(0, 60), venue: venue ? String(venue).trim().slice(0, 120) : "",
        description: description ? String(description).trim().slice(0, 1000) : "",
        startDate: startDate ? String(startDate).trim() : "",
        registrationDeadline: ht === "open" && registrationDeadline ? String(registrationDeadline).trim() : "",
        entryFee: fee, maxTeams: teams, prizePoolPercent: prize,
        teamCount: 0, status: ht === "open" ? "registration_open" : "ongoing",
        organizerId: req.callerUid, organizerName: req.callerName || "",
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      });

      res.json({ success: true, leagueId: ref.id });
    } catch (e) {
      console.error("createleague error: - server.js:3335", e);
      res.status(400).json({ success: false, error: e.message });
    }
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // /add-team  — league owner adds a team with optional player UID linking
  // ─────────────────────────────────────────────────────────────────────────────
  app.post("/add-team", requireLeagueOwnerOrAdmin, async (req, res) => {
    try {
      const { leagueId, name, captainName, players, iconName, iconColor, logoUrl } = req.body;

      if (!leagueId) return res.status(400).json({ error: "leagueId required" });
      if (!name || !String(name).trim()) return res.status(400).json({ error: "Team name required" });

      // ── Optional team badge (icon + color) — whitelisted so a bad client
      //    can never break rendering.
      const ALLOWED_TEAM_ICONS = [
        "shield", "shield-half", "flame", "flash", "paw", "skull", "rocket",
        "star", "diamond", "planet", "thunderstorm", "trophy", "ribbon",
        "aperture", "compass", "prism",
      ];
      const cleanIconName = ALLOWED_TEAM_ICONS.includes(String(iconName || ""))
        ? String(iconName)
        : null;
      const cleanIconColor = /^#[0-9A-Fa-f]{6}$/.test(String(iconColor || ""))
        ? String(iconColor)
        : null;

      // Validate league exists
      const leagueRef = db.collection("leagues").doc(leagueId);
      const leagueSnap = await leagueRef.get();
      if (!leagueSnap.exists) return res.status(404).json({ error: "League not found" });
      if (req.callerRole !== "admin" && leagueSnap.data().organizerId !== req.callerUid) {
        return res.status(403).json({ error: "You don't manage this league" });
      }
      if (leagueSnap.data().status === "completed") return res.status(400).json({ success: false, error: LEAGUE_LOCKED });
      const maxT = Number(leagueSnap.data().maxTeams || 0);
      if (maxT > 0 && Number(leagueSnap.data().teamCount || 0) >= maxT) {
        return res.status(400).json({ error: `This league is full (${maxT} teams).` });
      }

      // ── Build clean player list ───────────────────────────────────────────────
      // players is an array of: { name, uid?, playonId? }
      // uid and playonId are optional — players without a Playon ID are still accepted
      let cleanPlayers;
      try { cleanPlayers = await cleanLeaguePlayers(players, req.callerUid); }
      catch (e) { return res.status(400).json({ success: false, error: e.message }); }

      // ── Extract playerUids[] — top-level array for easy querying ─────────────
      // This is what "My Leagues" and "Stats" screens query later:
      //   query(collection(db, "leagueTeams"), where("playerUids", "array-contains", uid))
      const playerUids = cleanPlayers
        .filter((p) => p.uid)
        .map((p) => p.uid);
      if (new Set(playerUids).size !== playerUids.length) return res.status(400).json({ success: false, error: "The same player is in this team twice (check the mobile numbers)." });

      const dup = await findPlayerInOtherTeam(leagueId, playerUids, null);
      if (dup) return res.status(400).json({ error: dup });

      // ── Write the team document ───────────────────────────────────────────────
      const teamRef = db.collection("leagueTeams").doc();
      await teamRef.set({
        leagueId,
        name:        String(name).trim(),
        captainName: captainName ? String(captainName).trim() : "",
        iconName:    cleanIconName,
        iconColor:   cleanIconName ? cleanIconColor : null,
        logoUrl:     cleanHttpsUrl(logoUrl),
        players:     cleanPlayers,
        playerUids,               // ← new field — uids of linked players only
        playerCount: cleanPlayers.length,
        createdAt:   admin.firestore.FieldValue.serverTimestamp(),
      });

      // ── Increment league teamCount ────────────────────────────────────────────
      await leagueRef.update({
        teamCount: admin.firestore.FieldValue.increment(1),
      });

      return res.json({
        success: true,
        teamId:  teamRef.id,
        playerCount: cleanPlayers.length,
        linkedCount: playerUids.length,
      });
    } catch (err) {
      console.error("addteam error: - server.js:3418", err);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  app.post("/add-match", leagueHostLimiter, requireLeagueOwnerOrAdmin, async (req, res) => {
    try {
      const { leagueId, teamAId, teamBId, date, startTime, endTime, venue } = req.body;
      if (!leagueId) return res.status(400).json({ success: false, error: "leagueId is required." });
      if (!teamAId || !teamBId) return res.status(400).json({ success: false, error: "Both teams are required." });
      if (teamAId === teamBId) return res.status(400).json({ success: false, error: "A team cannot play itself." });

      const leagueSnap = await db.collection("leagues").doc(leagueId).get();
      if (!leagueSnap.exists) return res.status(404).json({ success: false, error: "League not found." });
      const league = leagueSnap.data();
      if (req.callerRole !== "admin" && league.organizerId !== req.callerUid) {
        return res.status(403).json({ success: false, error: "You don't manage this league." });
      }
      if (league.status === "completed") return res.status(400).json({ success: false, error: LEAGUE_LOCKED });

      const [aSnap, bSnap] = await Promise.all([
        db.collection("leagueTeams").doc(teamAId).get(),
        db.collection("leagueTeams").doc(teamBId).get(),
      ]);
      if (!aSnap.exists || !bSnap.exists) return res.status(404).json({ success: false, error: "One of the teams was not found." });
      const a = aSnap.data(), b = bSnap.data();
      if (a.leagueId !== leagueId || b.leagueId !== leagueId) {
        return res.status(400).json({ success: false, error: "Both teams must belong to this league." });
      }

      const ref = db.collection("leagueMatches").doc();
      await ref.set({
        leagueId,
        teamAId, teamAName: a.name || "Team A",
        teamBId, teamBName: b.name || "Team B",
        date: date ? String(date).trim() : "",
        startTime: startTime ? String(startTime).trim() : "",
        endTime:   endTime   ? String(endTime).trim()   : "",
        venue:     venue     ? String(venue).trim()     : "",
        ...matchStageFields(req.body),
        teamALogoUrl: a.logoUrl || null, teamBLogoUrl: b.logoUrl || null,
        leagueName: league.name || "", leagueLogoUrl: league.logoUrl || null, format: league.format || "",
        status: "scheduled", scoreA: 0, scoreB: 0, winnerId: null,
        organizerId: league.organizerId || null, sport: league.sport || "",
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      });

      res.json({ success: true, matchId: ref.id });
    } catch (e) {
      console.error("addmatch error: - server.js:3463", e);
      res.status(400).json({ success: false, error: e.message });
    }
  });


  // =======================================================
  // ⚡ CREATE QUICK MATCH (Start a match: two teams, no league)
  // Everything is checked and saved here in one go: teams, photos, squads,
  // captains and match settings. Phone numbers are only used to find (or
  // make) each player's PlayOn profile; they are never written on the match,
  // because anyone can open a match.
  // =======================================================
  const QUICK_SPORTS = ["Cricket", "Football", "Badminton", "Pickleball", "Volleyball", "Basketball"];
  const QUICK_MAX_SQUAD = 30;

  // "4:00 PM" → minutes after midnight, or -1 if it isn't that shape.
  function clockMinutes(t) {
    const m = String(t || "").trim().match(/^(\d{1,2}):(\d{2})\s?(AM|PM)$/i);
    if (!m) return -1;
    let h = Number(m[1]); const min = Number(m[2]);
    if (h < 1 || h > 12 || min > 59) return -1;
    if (m[3].toUpperCase() === "PM" && h < 12) h += 12;
    if (m[3].toUpperCase() === "AM" && h === 12) h = 0;
    return h * 60 + min;
  }

  app.post("/create-quick-match", leagueHostLimiter, requireLeagueOwnerOrAdmin, async (req, res) => {
    try {
      const b = req.body || {};
      const str = (v, max) => String(v ?? "").trim().replace(/\s+/g, " ").slice(0, max);
      const bad = (error) => res.status(400).json({ success: false, error });

      // ── Teams ──────────────────────────────────────────────────────────
      const nameA = String(b.teamAName || "").trim();
      const nameB = String(b.teamBName || "").trim();
      if (!nameA || !nameB) return bad("Both team names are required.");
      if (nameA.length > 40 || nameB.length > 40) return bad("Team names must be 40 characters or fewer.");
      if (nameA.toLowerCase() === nameB.toLowerCase()) return bad("A team cannot play itself.");

      const ALLOWED_TEAM_ICONS = [
        "shield", "shield-half", "flame", "flash", "paw", "skull", "rocket",
        "star", "diamond", "planet", "thunderstorm", "trophy", "ribbon",
        "aperture", "compass", "prism",
      ];
      const cleanIcon  = (n) => (ALLOWED_TEAM_ICONS.includes(String(n || "")) ? String(n) : null);
      const cleanColor = (c) => (/^#[0-9A-Fa-f]{6}$/.test(String(c || "")) ? String(c) : null);
      const cleanPhoto = (u) => {
        const x = String(u || "").trim();
        return /^https:\/\/\S{4,500}$/.test(x) ? x : null;
      };
      const iconA = cleanIcon(b.teamAIconName);
      const iconB = cleanIcon(b.teamBIconName);

      // ── Sport and settings ─────────────────────────────────────────────
      const sport = QUICK_SPORTS.find((x) => x.toLowerCase() === String(b.sport || "").trim().toLowerCase());
      if (!sport) return bad("Pick a sport from the list.");
      const r = b.rules || {};
      const num = (v, lo, hi) => { const n = Math.floor(Number(v)); return n >= lo && n <= hi ? n : 0; };
      const rules = {
        matchType:      str(r.matchType, 40),
        playersPerSide: num(r.playersPerSide, 1, 15),
        overs:          sport === "Cricket" ? num(r.overs, 1, 50) : 0,
        ballType:       sport === "Cricket" ? str(r.ballType, 30) : "",
        matchMinutes:   ["Football", "Basketball"].includes(sport) ? num(r.matchMinutes, 1, 180) : 0,
        scoring:        ["Badminton", "Pickleball", "Volleyball"].includes(sport) ? str(r.scoring, 40) : "",
      };
      if (sport === "Cricket" && !rules.overs) return bad("Overs per side must be between 1 and 50.");

      // ── Date, time, venue ──────────────────────────────────────────────
      const date = String(b.date || "").trim();
      if (!isRealDay(date)) return bad("Pick a real match date.");
      const dayMs = Date.UTC(...date.split("-").map((x, i) => Number(x) - (i === 1 ? 1 : 0)));
      const todayIst = new Date(Date.now() + 330 * 60000);
      const todayMs = Date.UTC(todayIst.getUTCFullYear(), todayIst.getUTCMonth(), todayIst.getUTCDate());
      if (dayMs < todayMs - 30 * 86400000) return bad("The match date is more than 30 days ago.");
      if (dayMs > todayMs + 365 * 86400000) return bad("The match date is more than a year away.");
      const startTime = str(b.startTime, 10);
      const endTime   = str(b.endTime, 10);
      const sMin = startTime ? clockMinutes(startTime) : null;
      const eMin = endTime ? clockMinutes(endTime) : null;
      if (sMin === -1 || eMin === -1) return bad("Pick the time from the clock.");
      if (sMin !== null && eMin !== null && eMin <= sMin) return bad("End time must be after the start time.");
      const venue = str(b.venue, 60);

      // ── Squads ─────────────────────────────────────────────────────────
      // Each player: { name, phone?, isCaptain? }. Uids sent by the phone are
      // ignored: the server finds the profile from the number itself.
      const readSquad = (list, label) => {
        if (list != null && !Array.isArray(list)) throw new Error(`${label}: player list is not valid.`);
        const out = (list || [])
          .map((p) => ({ name: str(p?.name, 40), phone: p?.phone ? tenDigits(p.phone) : "", rawPhone: String(p?.phone || "").trim(), isCaptain: p?.isCaptain === true }))
          .filter((p) => p.name || p.rawPhone);
        if (out.length > QUICK_MAX_SQUAD) throw new Error(`${label} has more than ${QUICK_MAX_SQUAD} players.`);
        for (const p of out) {
          if (!p.name) throw new Error(`${label}: every player needs a name.`);
          if (p.rawPhone && !p.phone) throw new Error(`${label}: ${p.name}'s number is not a valid 10-digit mobile.`);
        }
        let capSeen = false;
        out.forEach((p) => { if (p.isCaptain) { if (capSeen) p.isCaptain = false; capSeen = true; } });
        return out;
      };
      let sqA, sqB;
      try { sqA = readSquad(b.teamAPlayers, nameA); sqB = readSquad(b.teamBPlayers, nameB); }
      catch (e) { return bad(e.message); }

      const seen = new Map();
      for (const [label, sq] of [[nameA, sqA], [nameB, sqB]]) {
        for (const p of sq) {
          if (!p.phone) continue;
          if (seen.has(p.phone)) return bad(`${p.name} (${label}) has the same number as ${seen.get(p.phone)}. One player can be added only once.`);
          seen.set(p.phone, `${p.name} (${label})`);
        }
      }

      // Everything is valid: now find or make each numbered player's profile.
      const byPhone = new Map();
      for (const p of [...sqA, ...sqB]) {
        if (!p.phone || byPhone.has(p.phone)) continue;
        byPhone.set(p.phone, await profileForPhone(p.phone, { name: p.name, create: true, callerUid: req.callerUid, from: "quick-match" }));
      }
      const usedUids = new Set();
      const finish = (sq) => sq.map((p) => {
        const prof = p.phone ? byPhone.get(p.phone) : null;
        const uid = prof && !usedUids.has(prof.uid) ? prof.uid : null;   // one profile, one player
        if (uid) usedUids.add(uid);
        return { name: p.name, isCaptain: p.isCaptain, ...(uid ? { uid } : {}) };
      });
      const playersA = finish(sqA);
      const playersB = finish(sqB);

      const ref = db.collection("leagueMatches").doc();
      await ref.set({
        // ── Quick-match identity ──────────────────────────
        leagueId:   null,
        type:       "quick_match",
        leagueName: "Quick Match",   // existing match cards render this label as-is

        // ── Inline teams (no leagueTeams docs) ────────────
        teamAId: null, teamAName: nameA,
        teamBId: null, teamBName: nameB,
        teamAIconName: iconA, teamAIconColor: iconA ? cleanColor(b.teamAIconColor) : null,
        teamBIconName: iconB, teamBIconColor: iconB ? cleanColor(b.teamBIconColor) : null,
        teamAPhotoUrl: cleanPhoto(b.teamAPhotoUrl),
        teamBPhotoUrl: cleanPhoto(b.teamBPhotoUrl),
        teamAPlayers: playersA,
        teamBPlayers: playersB,
        playerUids: Array.from(usedUids),   // lets "For you" find this match for every linked player

        // ── Schedule and settings ─────────────────────────
        sport, rules, date, startTime, endTime, venue,

        // ── State ─────────────────────────────────────────
        status: "scheduled", scoreA: 0, scoreB: 0, winnerId: null,
        liveSummary: "",
        organizerId:   req.callerUid,
        organizerName: req.callerName || "",
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      });

      return res.json({ success: true, matchId: ref.id, linked: usedUids.size });
    } catch (e) {
      console.error("createquickmatch error:", e);
      return res.status(500).json({ success: false, error: "Could not create the match. Please try again." });
    }
  });

  // =======================================================
  // 🏏 APPLY CRICKET MATCH STATS (from the ball-by-ball scorer)
  // The scorer used to add runs/wickets to every player's profile from the
  // phone. Now the phone only calls this; the server reads the finished
  // scorecard from matchScoring/{matchId}, checks the caller organises the
  // match, and credits each linked player exactly once (statsApplied flag,
  // inside one transaction so two calls can never double-count).
  // =======================================================
  app.post("/apply-match-stats", scoringLimiter, requireLeagueOwnerOrAdmin, async (req, res) => {
    try {
      const matchId = String(req.body?.matchId || "").trim();
      if (!matchId) return res.status(400).json({ success: false, error: "matchId is required." });

      const matchRef = db.collection("leagueMatches").doc(matchId);
      const scRef    = db.collection("matchScoring").doc(matchId);

      // Squads decide who can be credited, and for which side. A uid that is
      // not in either squad is never credited, whatever the scorecard says.
      const pre = await matchRef.get();
      if (!pre.exists) return res.status(404).json({ success: false, error: "Match not found." });
      const pm = pre.data();
      const sideOf = new Map();   // uid -> "A" | "B"
      const addSquad = (list, side) => (Array.isArray(list) ? list : []).forEach((p) => { if (p && p.uid) sideOf.set(String(p.uid), side); });
      if (pm.teamAId && pm.teamBId) {
        const [ta, tb] = await Promise.all([
          db.collection("leagueTeams").doc(pm.teamAId).get(),
          db.collection("leagueTeams").doc(pm.teamBId).get(),
        ]);
        addSquad(ta.exists ? ta.data().players : [], "A");
        addSquad(tb.exists ? tb.data().players : [], "B");
      } else {
        addSquad(pm.teamAPlayers, "A");
        addSquad(pm.teamBPlayers, "B");
      }

      const result = await db.runTransaction(async (tx) => {
        const [mSnap, sSnap] = await Promise.all([tx.get(matchRef), tx.get(scRef)]);
        if (!mSnap.exists) return { code: 404, error: "Match not found." };
        const match = mSnap.data();
        if (req.callerRole !== "admin" && match.organizerId !== req.callerUid) {
          return { code: 403, error: "Only the match organiser can do this." };
        }
        if (!sSnap.exists) return { code: 400, error: "No scorecard for this match." };
        const sc = sSnap.data();
        if (sc.statsApplied === true) return { code: 200, already: true, credited: 0 };
        if (sc.status !== "completed") return { code: 400, error: "Match is not finished yet." };
        const v4 = Number(sc.version || 0) >= 4;
        if (v4 && sc.finalized !== true) return { code: 400, error: "Confirm the result first." };

        const markDone = (extra) => tx.set(scRef, {
          statsApplied: true, statsAppliedAt: admin.firestore.FieldValue.serverTimestamp(), ...(extra || {}),
        }, { merge: true });

        // Abandoned: no result, nothing to credit.
        if (sc.abandoned === true) { markDone(); return { code: 200, credited: 0 }; }

        // The two innings of the match itself. A super over is never counted.
        const inn1 = sc.innings1 || null;
        const inn2 = Number(sc.innings || 0) >= 3 ? (sc.innings2 || null) : {
          teamId: sc.battingTeamId, teamName: sc.battingTeamName, runs: sc.runs, wickets: sc.wickets, balls: sc.balls,
          extras: sc.extras, battingCard: sc.battingCard, bowlingCard: sc.bowlingCard, timeline: sc.timeline,
        };
        const innings = [inn1, inn2].filter(Boolean);
        if (!innings.length) return { code: 400, error: "The scorecard is empty." };

        // ── Do the numbers add up? (scorer v4 keeps every one of these true) ──
        if (v4) {
          const oversLimit = Number(sc.mainOversLimit || sc.oversLimit || 0);
          const num = (x) => Number(x || 0);
          for (const inn of innings) {
            const label = inn.teamName || "an innings";
            const bat = inn.battingCard || [], bowl = inn.bowlingCard || [], tl = inn.timeline || [];
            const ex = inn.extras || {};
            const extras = num(ex.wides) + num(ex.noballs) + num(ex.byes) + num(ex.legbyes);
            const legal = tl.filter((b) => { const l = String(b?.label || ""); return !l.startsWith("Wd") && !l.startsWith("Nb"); }).length;
            const problems = [];
            if (bat.reduce((t, c) => t + num(c.runs), 0) + extras !== num(inn.runs)) problems.push("batters + extras is not the total");
            if (tl.reduce((t, b) => t + num(b.runs), 0) !== num(inn.runs)) problems.push("ball list does not match the total");
            if (legal !== num(inn.balls)) problems.push("ball count does not match the overs");
            if (bowl.reduce((t, c) => t + num(c.balls), 0) !== num(inn.balls)) problems.push("bowlers' overs do not match");
            if (bat.filter((c) => c.out).length !== num(inn.wickets)) problems.push("wickets do not match");
            if (bowl.reduce((t, c) => t + num(c.wickets), 0) > num(inn.wickets)) problems.push("bowlers have more wickets than fell");
            if (oversLimit > 0 && num(inn.balls) > oversLimit * 6) problems.push("more overs than allowed");
            if (bat.some((c) => num(c.runs) > num(c.balls) * 6 || num(c.runs) > 400)) problems.push("a batter has impossible runs");
            if (bowl.some((c) => num(c.wickets) > 10)) problems.push("a bowler has impossible wickets");
            if (problems.length) return { code: 400, error: `Scorecard numbers don't add up for ${label}: ${problems.join(", ")}. Stats were not added.` };
          }
        }

        // ── Per player, from the two innings ─────────────────────────────────
        const by = new Map();
        const get = (uid) => {
          let a = by.get(uid);
          if (!a) {
            a = { batted: false, runs: 0, balls: 0, fours: 0, sixes: 0, out: false, how: "",
                  bowled: false, bBalls: 0, bRuns: 0, wickets: 0, maidens: 0,
                  catches: 0, runOuts: 0, stumpings: 0 };
            by.set(uid, a);
          }
          return a;
        };
        const ok = (uid) => !!uid && sideOf.has(String(uid));
        for (const inn of innings) {
          for (const c of inn.battingCard || []) {
            if (c && ok(c.uid)) {
              const a = get(String(c.uid));
              a.batted = true;
              a.runs += Math.max(0, Math.min(400, Number(c.runs || 0)));
              a.balls += Math.max(0, Number(c.balls || 0));
              a.fours += Math.max(0, Number(c.fours || 0));
              a.sixes += Math.max(0, Number(c.sixes || 0));
              a.out = !!c.out; a.how = String(c.dismissal || "");
            }
            if (c && c.out && ok(c.fielderUid)) {
              const f = get(String(c.fielderUid));
              if (c.howOut === "caught") f.catches += 1;
              else if (c.howOut === "runout") f.runOuts += 1;
              else if (c.howOut === "stumped") f.stumpings += 1;
            }
          }
          for (const c of inn.bowlingCard || []) {
            if (!c || !ok(c.uid)) continue;
            const a = get(String(c.uid));
            a.bowled = true;
            a.bBalls += Math.max(0, Number(c.balls || 0));
            a.bRuns += Math.max(0, Number(c.runs || 0));
            a.wickets += Math.max(0, Math.min(10, Number(c.wickets || 0)));
            a.maidens += Math.max(0, Number(c.maidens || 0));
          }
        }
        // Everyone in a playing XI gets the match, even without batting or bowling.
        const xi = sc.playingXIPlayers || {};
        Object.values(xi).forEach((list) => (Array.isArray(list) ? list : []).forEach((p) => { if (p && ok(p.uid)) get(String(p.uid)); }));

        // Who won, as side A / B.
        const aId = match.teamAId || "teamA", bId = match.teamBId || "teamB";
        let winSide = null;
        if (sc.winnerTeamId) winSide = sc.winnerTeamId === aId ? "A" : sc.winnerTeamId === bId ? "B" : null;
        else if (sc.winnerTeamName) winSide = sc.winnerTeamName === match.teamAName ? "A" : sc.winnerTeamName === match.teamBName ? "B" : null;
        const tied = winSide == null;

        // Reads must come before writes in a transaction.
        const uids = Array.from(by.keys()).slice(0, 80);
        const refs = uids.map((u) => db.collection("playerProfiles").doc(u));
        const snaps = refs.length ? await tx.getAll(...refs) : [];

        const inc = admin.firestore.FieldValue.increment;
        const now = admin.firestore.FieldValue.serverTimestamp();
        let credited = 0;
        snaps.forEach((snap, i) => {
          if (!snap.exists) return;   // no profile: nothing to credit
          const uid = uids[i];
          const a = by.get(uid);
          const side = sideOf.get(uid);
          const won = !tied && side === winSide;
          const old = (snap.data() && snap.data().stats) || {};
          const up = {
            "stats.matches": inc(1),
            ...(tied ? { "stats.draws": inc(1) } : won ? { "stats.wins": inc(1) } : { "stats.losses": inc(1) }),
            "stats.runs": inc(a.runs),
            "stats.wickets": inc(a.wickets),
          };
          if (a.batted) {
            up["stats.battingInnings"] = inc(1);
            up["stats.ballsFaced"] = inc(a.balls);
            if (a.fours) up["stats.fours"] = inc(a.fours);
            if (a.sixes) up["stats.sixes"] = inc(a.sixes);
            if (!a.out) up["stats.notOuts"] = inc(1);
            if (a.out && a.runs === 0) up["stats.ducks"] = inc(1);
            if (a.runs >= 100) up["stats.hundreds"] = inc(1);
            else if (a.runs >= 50) up["stats.fifties"] = inc(1);
            if (a.runs > Number(old.highestScore || 0)) { up["stats.highestScore"] = a.runs; up["stats.highestScoreNotOut"] = !a.out; }
          }
          if (a.bowled) {
            up["stats.bowlingInnings"] = inc(1);
            up["stats.ballsBowled"] = inc(a.bBalls);
            up["stats.runsConceded"] = inc(a.bRuns);
            if (a.maidens) up["stats.maidens"] = inc(a.maidens);
            if (a.wickets >= 5) up["stats.fiveWickets"] = inc(1);
            else if (a.wickets >= 3) up["stats.threeWickets"] = inc(1);
            const bw = Number(old.bestBowlingWickets || 0), br = Number(old.bestBowlingRuns ?? 9999);
            if (a.wickets > bw || (a.wickets === bw && a.wickets > 0 && a.bRuns < br)) {
              up["stats.bestBowlingWickets"] = a.wickets; up["stats.bestBowlingRuns"] = a.bRuns;
            }
          }
          if (a.catches) up["stats.catches"] = inc(a.catches);
          if (a.runOuts) up["stats.runOuts"] = inc(a.runOuts);
          if (a.stumpings) up["stats.stumpings"] = inc(a.stumpings);
          tx.update(refs[i], up);

          // One record per player per match, for "recent matches" and form.
          tx.set(db.collection("playerMatchStats").doc(`${matchId}_${uid}`), {
            uid, matchId, leagueId: match.leagueId || null, sport: "Cricket",
            date: match.date || null,
            teamName: side === "A" ? match.teamAName || "" : match.teamBName || "",
            opponent: side === "A" ? match.teamBName || "" : match.teamAName || "",
            result: tied ? "tied" : won ? "won" : "lost",
            matchResult: String(sc.result || ""),
            batting: a.batted ? { runs: a.runs, balls: a.balls, fours: a.fours, sixes: a.sixes, out: a.out, dismissal: a.how } : null,
            bowling: a.bowled ? { balls: a.bBalls, runs: a.bRuns, wickets: a.wickets, maidens: a.maidens } : null,
            fielding: { catches: a.catches, runOuts: a.runOuts, stumpings: a.stumpings },
            createdAt: now,
          });
          credited += 1;
        });

        markDone({ statsCredited: credited });
        return { code: 200, credited };
      });

      if (result.code !== 200) return res.status(result.code).json({ success: false, error: result.error });
      return res.json({ success: true, credited: result.credited, already: !!result.already });
    } catch (e) {
      console.error("apply-match-stats error:", e);
      return res.status(500).json({ success: false, error: "Could not credit player stats." });
    }
  });

  // =======================================================
  // 📊 UPDATE MATCH SCORE + AUTO PLAYER STATS ENGINE
  // When status = "completed": writes wins/losses/draws to
  // every playerProfiles/{uid} for players in both teams.
  // Players without a uid (unregistered walk-ins) are skipped.
  // =======================================================
  app.post("/update-match-score", scoringLimiter, requireLeagueOwnerOrAdmin, async (req, res) => {
    try {
      const { matchId, scoreA, scoreB, status, liveSummary } = req.body;
      if (!matchId) return res.status(400).json({ success: false, error: "matchId is required." });

      const matchRef  = db.collection("leagueMatches").doc(matchId);
      const matchSnap = await matchRef.get();
      if (!matchSnap.exists) return res.status(404).json({ success: false, error: "Match not found." });
      const match = matchSnap.data();

      if (req.callerRole !== "admin" && match.organizerId !== req.callerUid) {
        return res.status(403).json({ success: false, error: "You don't manage this match's league." });
      }

      const sA = Number(scoreA ?? match.scoreA ?? 0);
      const sB = Number(scoreB ?? match.scoreB ?? 0);
      const newStatus = status || match.status;

      await matchRef.update({
        scoreA:      sA,
        scoreB:      sB,
        status:      newStatus,
        liveSummary: liveSummary !== undefined ? String(liveSummary) : (match.liveSummary || ""),
        winnerId:    newStatus === "completed"
          ? (sA > sB ? (match.teamAId || "teamA") : sA < sB ? (match.teamBId || "teamB") : null)
          : match.winnerId || null,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });

      // ── Stats engine: only runs on completion ─────────────────────────────
      // The cricket scorer credits players itself and marks matchScoring.statsApplied.
      let scorerDidStats = false;
      try {
        const scSnap = await db.collection("matchScoring").doc(matchId).get();
        scorerDidStats = scSnap.exists && scSnap.data().statsApplied === true;
      } catch { /* treat as not applied */ }

      if (!scorerDidStats && newStatus === "completed" && match.status !== "completed" && match.teamAId && match.teamBId) {
        const resultA = sA > sB ? "win" : sA < sB ? "loss" : "draw";
        const resultB = sA > sB ? "loss" : sA < sB ? "win" : "draw";

        const [teamASnap, teamBSnap] = await Promise.all([
          db.collection("leagueTeams").doc(match.teamAId).get(),
          db.collection("leagueTeams").doc(match.teamBId).get(),
        ]);

        // Helper: update one team's players
        const updateTeamPlayers = async (teamSnap, result) => {
          if (!teamSnap.exists) return;
          const players = teamSnap.data().players || [];
          await Promise.allSettled(
            players
              .filter((p) => !!p.uid)   // only registered players with a Playon ID
              .map(async (player) => {
                try {
                  const profileRef  = db.collection("playerProfiles").doc(player.uid);
                  const profileSnap = await profileRef.get();
                  if (!profileSnap.exists) return; // no profile yet — skip silently

                  const s = profileSnap.data().stats || { matches: 0, wins: 0, losses: 0, draws: 0 };
                  await profileRef.update({
                    "stats.matches": (Number(s.matches) || 0) + 1,
                    "stats.wins":    (Number(s.wins)    || 0) + (result === "win"  ? 1 : 0),
                    "stats.losses":  (Number(s.losses)  || 0) + (result === "loss" ? 1 : 0),
                    "stats.draws":   (Number(s.draws)   || 0) + (result === "draw" ? 1 : 0),
                  });
                  console.log(`Stats updated: uid=${player.uid} result=${result} - server.js:3596`);
                } catch (e) {
                  console.error(`Stats update failed for uid=${player.uid}: - server.js:3598`, e.message);
                }
              })
          );
        };

        await Promise.all([
          updateTeamPlayers(teamASnap, resultA),
          updateTeamPlayers(teamBSnap, resultB),
        ]);

        console.log(`Match ${matchId} completed. Stats engine done. A:${sA} B:${sB} - server.js:3609`);
      }

      res.json({ success: true });
    } catch (e) {
      console.error("updatematchscore error: - server.js:3614", e);
      res.status(400).json({ success: false, error: e.message });
    }
  });

  // =======================================================
  // 🏆 LEAGUE MANAGEMENT — edit / delete / bulk fixtures
  // Every write checks that the caller runs the league (or is admin).
  // =======================================================
  function cleanHttpsUrl(u) {
    const t = String(u || "").trim();
    return /^https:\/\/\S{4,500}$/.test(t) ? t : null;
  }

  // A real calendar day as YYYY-MM-DD (2026-02-31 is refused).
  function isRealDay(s) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
    const [y, m, d] = s.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
  }

  // Optional league settings shared by create and update.
  function leagueExtras(b, format) {
    const fields = {};
    if (b.season !== undefined)  fields.season  = String(b.season || "").trim().slice(0, 40);
    if (b.endDate !== undefined) {
      const e = String(b.endDate || "").trim();
      if (e && !isRealDay(e)) return { error: "End date is not a real date." };
      fields.endDate = e;
    }
    // Match type (Box cricket, 7-a-side, Doubles…) and who can play (Open, Under-19…)
    if (b.matchType !== undefined) fields.matchType = String(b.matchType || "").trim().slice(0, 40);
    if (b.category !== undefined) fields.category = String(b.category || "").trim().slice(0, 30);
    if (b.logoUrl !== undefined) fields.logoUrl = cleanHttpsUrl(b.logoUrl);
    if (format === "groups_knockout" && b.groups !== undefined) {
      const g = Number(b.groups);
      if (!Number.isInteger(g) || g < 2 || g > 6) return { error: "Groups must be between 2 and 6." };
      fields.groups = g;
      fields.groupNames = ["A", "B", "C", "D", "E", "F"].slice(0, g);
    }
    if (b.qualifyPerGroup !== undefined) {
      const q = Number(b.qualifyPerGroup);
      if (!Number.isInteger(q) || q < 1 || q > 4) return { error: "Teams going through must be 1 to 4." };
      fields.qualifyPerGroup = q;
    }
    if (b.pointsWin !== undefined) {
      const w = Number(b.pointsWin);
      if (!Number.isInteger(w) || w < 1 || w > 10) return { error: "Points for a win must be 1 to 10." };
      fields.pointsWin = w;
    }
    if (b.pointsDraw !== undefined) {
      const d = Number(b.pointsDraw);
      if (!Number.isInteger(d) || d < 0 || d > 10) return { error: "Points for a draw must be 0 to 10." };
      fields.pointsDraw = d;
    }
    // Match rules shown on the league page (all optional).
    if (b.rules !== undefined) {
      const r = b.rules && typeof b.rules === "object" ? b.rules : {};
      const int = (v, lo, hi) => { const n = Number(v); return v !== "" && v != null && Number.isInteger(n) && n >= lo && n <= hi ? n : null; };
      const str = (v, max) => String(v || "").trim().slice(0, max);
      const bad = (v, lo, hi) => v !== "" && v != null && v !== 0 && int(v, lo, hi) === null;
      if (bad(r.overs, 1, 50)) return { error: "Overs must be 1 to 50." };
      if (bad(r.squadSize, 1, 30)) return { error: "Players per squad must be 1 to 30." };
      if (bad(r.playersPerSide, 1, 15)) return { error: "Players per side must be 1 to 15." };
      if (bad(r.matchMinutes, 5, 120)) return { error: "Match length must be 5 to 120 minutes." };
      fields.rules = {
        overs: int(r.overs, 1, 50),
        ballType: str(r.ballType, 30),
        squadSize: int(r.squadSize, 1, 30),
        playersPerSide: int(r.playersPerSide, 1, 15),
        matchMinutes: int(r.matchMinutes, 5, 120),
        scoring: str(r.scoring, 40),
        tieRule: str(r.tieRule, 60),
        reportingTime: str(r.reportingTime, 40),
        other: str(r.other, 600),
      };
    }
    // Prize split in rupees (all optional).
    if (b.prizes !== undefined) {
      const p = b.prizes && typeof b.prizes === "object" ? b.prizes : {};
      const amt = (v) => { const n = Math.round(Number(v || 0)); return Number.isFinite(n) && n > 0 && n <= 10000000 ? n : 0; };
      for (const k of ["winner", "runnerUp", "mvp"])
        if (Number(p[k] || 0) > 10000000) return { error: "A prize can be at most ₹1,00,00,000." };
      fields.prizes = { winner: amt(p.winner), runnerUp: amt(p.runnerUp), mvp: amt(p.mvp) };
    }
    // Organiser's contact number for the Call button.
    if (b.organizerPhone !== undefined) {
      const ph = String(b.organizerPhone || "").replace(/[^\d+]/g, "");
      if (ph && !/^\+?\d{10,13}$/.test(ph)) return { error: "Organiser phone must be 10 digits." };
      fields.organizerPhone = ph;
    }
    return { fields };
  }

  // Group / knockout labels a fixture may carry.
  function matchStageFields(b) {
    const out = {};
    const stage = ["league", "group", "knockout", "extra"].includes(b.stage) ? b.stage : null;
    if (stage) out.stage = stage;
    if (b.group !== undefined) out.group = /^[A-F]$/.test(String(b.group || "")) ? String(b.group) : "";
    if (b.round !== undefined) { const r = Number(b.round); out.round = Number.isInteger(r) && r > 0 && r < 20 ? r : null; }
    if (b.roundName !== undefined) out.roundName = String(b.roundName || "").trim().slice(0, 30);
    if (b.slot !== undefined) { const sl = Number(b.slot); out.slot = Number.isInteger(sl) && sl >= 0 && sl < 64 ? sl : null; }
    return out;
  }

  async function ownedLeague(req, res, leagueId) {
    if (!leagueId) { res.status(400).json({ success: false, error: "leagueId is required." }); return null; }
    const ref = db.collection("leagues").doc(String(leagueId));
    const snap = await ref.get();
    if (!snap.exists) { res.status(404).json({ success: false, error: "League not found." }); return null; }
    if (req.callerRole !== "admin" && snap.data().organizerId !== req.callerUid) {
      res.status(403).json({ success: false, error: "You don't manage this league." }); return null;
    }
    return { ref, data: snap.data() };
  }

  // A completed league is final: nothing changes until the organiser reopens it.
  const LEAGUE_LOCKED = "This league is completed. Reopen it on the league's Home tab first.";
  function leagueIsLocked(own, res) {
    if (own && own.data && own.data.status === "completed") {
      res.status(400).json({ success: false, error: LEAGUE_LOCKED });
      return true;
    }
    return false;
  }
  async function matchLeagueLocked(m, res) {
    if (!m.leagueId) return false;
    const l = await db.collection("leagues").doc(String(m.leagueId)).get();
    if (l.exists && l.data().status === "completed") {
      res.status(400).json({ success: false, error: LEAGUE_LOCKED });
      return true;
    }
    return false;
  }

  // League team players: { name, uid? , phone? }. A player with a mobile
  // number and no uid is linked to the member who owns the number, or to a
  // placeholder profile they claim at signup. The number itself isn't stored.
  async function cleanLeaguePlayers(players, callerUid) {
    const list = (Array.isArray(players) ? players : [])
      .filter((p) => p && String(p.name || "").trim())
      .slice(0, 40);
    const out = [];
    for (const p of list) {
      const name = String(p.name).trim().slice(0, 40);
      let uid = p.uid ? String(p.uid).trim() : "";
      if (!uid && p.phone) {
        const d = tenDigits(p.phone);
        if (!d) throw new Error(`${name}'s mobile number is not a valid 10-digit number.`);
        const prof = await profileForPhone(d, { name, create: true, callerUid, from: "league-team" });
        if (prof) uid = prof.uid;
      }
      out.push({ name, ...(uid ? { uid } : {}), ...(p.playonId ? { playonId: String(p.playonId).trim() } : {}) });
    }
    return out;
  }

  // A linked player may sit in only one team of a league.
  async function findPlayerInOtherTeam(leagueId, uids, exceptTeamId) {
    if (!uids.length) return null;
    const snap = await db.collection("leagueTeams").where("leagueId", "==", leagueId).get();
    for (const d of snap.docs) {
      if (d.id === exceptTeamId) continue;
      const theirs = new Set(d.data().playerUids || []);
      const clash = uids.find((u) => theirs.has(u));
      if (clash) {
        const p = (d.data().players || []).find((x) => x.uid === clash);
        return `${p?.name || "A player"} is already in ${d.data().name || "another team"}.`;
      }
    }
    return null;
  }

  async function deleteInChunks(refs) {
    for (let i = 0; i < refs.length; i += 400) {
      const batch = db.batch();
      refs.slice(i, i + 400).forEach((r) => batch.delete(r));
      await batch.commit();
    }
  }

  // ── Edit league details or move it between stages ──────────────────────
  app.post("/update-league", leagueHostLimiter, requireLeagueOwnerOrAdmin, async (req, res) => {
    try {
      const own = await ownedLeague(req, res, req.body.leagueId);
      if (!own) return;
      const b = req.body;
      const up = {};
      const text = (k, max) => { if (b[k] !== undefined) up[k] = String(b[k] || "").trim().slice(0, max); };
      text("name", 80); text("sport", 30); text("city", 60); text("venue", 120);
      text("description", 1000); text("startDate", 20);
      if (up.name === "") return res.status(400).json({ success: false, error: "League name is required." });
      if (up.city === "") return res.status(400).json({ success: false, error: "City is required." });
      if (up.startDate && !isRealDay(up.startDate)) return res.status(400).json({ success: false, error: "Start date is not a real date." });

      // Sport, format and groups decide the fixtures, so they are locked once fixtures exist.
      let fixturesExist = null;
      const hasFixtures = async () => {
        if (fixturesExist === null) {
          const any = await db.collection("leagueMatches").where("leagueId", "==", own.ref.id).limit(1).get();
          fixturesExist = !any.empty;
        }
        return fixturesExist;
      };
      if (up.sport !== undefined && up.sport.toLowerCase() !== String(own.data.sport || "").toLowerCase() && await hasFixtures())
        return res.status(400).json({ success: false, error: "Delete the fixtures first to change the sport." });
      if (b.format !== undefined && b.format !== own.data.format) {
        if (!LEAGUE_FORMATS.includes(b.format)) return res.status(400).json({ success: false, error: "Invalid league format." });
        if (await hasFixtures()) return res.status(400).json({ success: false, error: "Delete the fixtures first to change the format." });
        up.format = b.format;
      }
      if (b.groups !== undefined && Number(b.groups) !== Number(own.data.groups || 0) && (up.format || own.data.format) === "groups_knockout" && await hasFixtures())
        return res.status(400).json({ success: false, error: "Delete the fixtures first to change the number of groups." });
      const extra = leagueExtras(b, up.format || own.data.format);
      if (extra.error) return res.status(400).json({ success: false, error: extra.error });
      Object.assign(up, extra.fields);

      const start = up.startDate !== undefined ? up.startDate : String(own.data.startDate || "");
      const end = up.endDate !== undefined ? up.endDate : String(own.data.endDate || "");
      if (start && end && end < start) return res.status(400).json({ success: false, error: "End date can't be before the start date." });
      const fmt = up.format || own.data.format;
      const pw = up.pointsWin ?? own.data.pointsWin ?? 2, pd = up.pointsDraw ?? own.data.pointsDraw ?? 1;
      if (fmt !== "knockout" && pd > pw) return res.status(400).json({ success: false, error: "Points for a draw can't be more than points for a win." });

      // Entry fee (shown only) and team limit, both editable later.
      if (b.entryFee !== undefined && (own.data.hostType || "managed") !== "open") {
        const fee = Math.round(Number(b.entryFee || 0));
        if (!Number.isFinite(fee) || fee < 0 || fee > 10000000) return res.status(400).json({ success: false, error: "Entry fee must be 0 or more." });
        up.entryFee = fee;
      }
      if (b.maxTeams !== undefined) {
        const mt = Math.floor(Number(b.maxTeams || 0));
        if (!Number.isFinite(mt) || mt < 0 || mt > 64) return res.status(400).json({ success: false, error: "Max teams must be 0 to 64." });
        const tc = Number(own.data.teamCount || 0);
        if (mt > 0 && mt < tc) return res.status(400).json({ success: false, error: `This league already has ${tc} teams.` });
        up.maxTeams = mt;
      }

      if (b.status !== undefined) {
        if (!["registration_open", "ongoing", "completed"].includes(b.status))
          return res.status(400).json({ success: false, error: "Invalid status." });
        up.status = b.status;
      }
      up.updatedAt = admin.firestore.FieldValue.serverTimestamp();
      await own.ref.update(up);

      // Keep the copies on fixtures in step, so cards show the new name/logo.
      if (up.name !== undefined || up.logoUrl !== undefined || up.format !== undefined) {
        const ms = await db.collection("leagueMatches").where("leagueId", "==", own.ref.id).get();
        for (let i = 0; i < ms.docs.length; i += 400) {
          const batch = db.batch();
          ms.docs.slice(i, i + 400).forEach((d) => batch.update(d.ref, {
            ...(up.name !== undefined ? { leagueName: up.name } : {}),
            ...(up.logoUrl !== undefined ? { leagueLogoUrl: up.logoUrl } : {}),
            ...(up.format !== undefined ? { format: up.format } : {}),
          }));
          await batch.commit();
        }
      }
      res.json({ success: true });
    } catch (e) {
      console.error("updateleague error:", e);
      res.status(400).json({ success: false, error: e.message });
    }
  });

  // ── Delete a league with its teams, fixtures and scorecards ────────────
  app.post("/delete-league", adminActionLimiter, requireLeagueOwnerOrAdmin, async (req, res) => {
    try {
      const own = await ownedLeague(req, res, req.body.leagueId);
      if (!own) return;
      const [ts, ms] = await Promise.all([
        db.collection("leagueTeams").where("leagueId", "==", own.ref.id).get(),
        db.collection("leagueMatches").where("leagueId", "==", own.ref.id).get(),
      ]);
      await deleteInChunks([
        ...ts.docs.map((d) => d.ref),
        ...ms.docs.map((d) => d.ref),
        ...ms.docs.map((d) => db.collection("matchScoring").doc(d.id)),
        own.ref,
      ]);
      res.json({ success: true });
    } catch (e) {
      console.error("deleteleague error:", e);
      res.status(400).json({ success: false, error: e.message });
    }
  });

  // ── Edit a team: name, captain, logo, players, group ───────────────────
  app.post("/update-team", leagueHostLimiter, requireLeagueOwnerOrAdmin, async (req, res) => {
    try {
      const { teamId, name, captainName, logoUrl, players, group } = req.body;
      if (!teamId) return res.status(400).json({ success: false, error: "teamId is required." });
      const tRef = db.collection("leagueTeams").doc(String(teamId));
      const tSnap = await tRef.get();
      if (!tSnap.exists) return res.status(404).json({ success: false, error: "Team not found." });
      const own = await ownedLeague(req, res, tSnap.data().leagueId);
      if (!own) return;
      if (leagueIsLocked(own, res)) return;

      const up = {};
      if (name !== undefined) {
        const n = String(name || "").trim().slice(0, 40);
        if (!n) return res.status(400).json({ success: false, error: "Team name is required." });
        up.name = n;
      }
      if (captainName !== undefined) up.captainName = String(captainName || "").trim().slice(0, 40);
      if (logoUrl !== undefined) up.logoUrl = cleanHttpsUrl(logoUrl);
      if (group !== undefined) up.group = /^[A-F]$/.test(String(group || "")) ? String(group) : "";
      // Penalty or bonus points on the table, with a short reason.
      if (req.body.pointsAdjust !== undefined) {
        const n = Math.round(Number(req.body.pointsAdjust));
        if (!Number.isFinite(n) || n < -50 || n > 50) return res.status(400).json({ success: false, error: "Points change must be between -50 and 50." });
        up.pointsAdjust = n;
        up.pointsAdjustNote = String(req.body.pointsAdjustNote || "").trim().slice(0, 80);
      }
      if (players !== undefined) {
        let clean;
        try { clean = await cleanLeaguePlayers(players, req.callerUid); }
        catch (e) { return res.status(400).json({ success: false, error: e.message }); }
        const uids = clean.filter((p) => p.uid).map((p) => p.uid);
        if (new Set(uids).size !== uids.length) return res.status(400).json({ success: false, error: "The same player is in this team twice." });
        const dup = await findPlayerInOtherTeam(own.ref.id, uids, tRef.id);
        if (dup) return res.status(400).json({ success: false, error: dup });
        up.players = clean; up.playerUids = uids; up.playerCount = clean.length;
      }
      up.updatedAt = admin.firestore.FieldValue.serverTimestamp();
      await tRef.update(up);

      // Fixtures keep a copy of the name and logo.
      if (up.name !== undefined || up.logoUrl !== undefined) {
        const [asA, asB] = await Promise.all([
          db.collection("leagueMatches").where("teamAId", "==", tRef.id).get(),
          db.collection("leagueMatches").where("teamBId", "==", tRef.id).get(),
        ]);
        const batch = db.batch();
        asA.docs.forEach((d) => batch.update(d.ref, {
          ...(up.name !== undefined ? { teamAName: up.name } : {}),
          ...(up.logoUrl !== undefined ? { teamALogoUrl: up.logoUrl } : {}),
        }));
        asB.docs.forEach((d) => batch.update(d.ref, {
          ...(up.name !== undefined ? { teamBName: up.name } : {}),
          ...(up.logoUrl !== undefined ? { teamBLogoUrl: up.logoUrl } : {}),
        }));
        if (asA.size + asB.size) await batch.commit();
      }
      res.json({ success: true });
    } catch (e) {
      console.error("updateteam error:", e);
      res.status(400).json({ success: false, error: e.message });
    }
  });

  // ── Delete a team (only before it has played) ──────────────────────────
  app.post("/delete-team", leagueHostLimiter, requireLeagueOwnerOrAdmin, async (req, res) => {
    try {
      const { teamId } = req.body;
      if (!teamId) return res.status(400).json({ success: false, error: "teamId is required." });
      const tRef = db.collection("leagueTeams").doc(String(teamId));
      const tSnap = await tRef.get();
      if (!tSnap.exists) return res.status(404).json({ success: false, error: "Team not found." });
      const own = await ownedLeague(req, res, tSnap.data().leagueId);
      if (!own) return;
      if (leagueIsLocked(own, res)) return;

      const [asA, asB] = await Promise.all([
        db.collection("leagueMatches").where("teamAId", "==", tRef.id).get(),
        db.collection("leagueMatches").where("teamBId", "==", tRef.id).get(),
      ]);
      const all = [...asA.docs, ...asB.docs];
      if (all.some((d) => ["live", "completed", "finished"].includes(d.data().status))) {
        return res.status(400).json({ success: false, error: "This team has already played. It can't be deleted." });
      }
      await deleteInChunks([...all.map((d) => d.ref), tRef]);
      await own.ref.update({ teamCount: admin.firestore.FieldValue.increment(-1) });
      res.json({ success: true, removedMatches: all.length });
    } catch (e) {
      console.error("deleteteam error:", e);
      res.status(400).json({ success: false, error: e.message });
    }
  });

  // ── Put many teams into groups at once ─────────────────────────────────
  app.post("/set-team-groups", leagueHostLimiter, requireLeagueOwnerOrAdmin, async (req, res) => {
    try {
      const own = await ownedLeague(req, res, req.body.leagueId);
      if (!own) return;
      if (leagueIsLocked(own, res)) return;
      const map = req.body.groups && typeof req.body.groups === "object" ? req.body.groups : {};
      const ts = await db.collection("leagueTeams").where("leagueId", "==", own.ref.id).get();
      const batch = db.batch();
      let n = 0;
      ts.docs.forEach((d) => {
        if (map[d.id] === undefined) return;
        const g = /^[A-F]$/.test(String(map[d.id] || "")) ? String(map[d.id]) : "";
        batch.update(d.ref, { group: g }); n += 1;
      });
      if (n) await batch.commit();
      res.json({ success: true, updated: n });
    } catch (e) {
      console.error("setteamgroups error:", e);
      res.status(400).json({ success: false, error: e.message });
    }
  });

  // ── Many fixtures in one call (round robin, a knockout round) ──────────
  app.post("/add-matches", leagueHostLimiter, requireLeagueOwnerOrAdmin, async (req, res) => {
    try {
      const own = await ownedLeague(req, res, req.body.leagueId);
      if (!own) return;
      if (leagueIsLocked(own, res)) return;
      const list = Array.isArray(req.body.matches) ? req.body.matches : [];
      if (!list.length) return res.status(400).json({ success: false, error: "No matches to add." });
      if (list.length > 200) return res.status(400).json({ success: false, error: "At most 200 matches at once." });

      const ts = await db.collection("leagueTeams").where("leagueId", "==", own.ref.id).get();
      const teams = new Map(ts.docs.map((d) => [d.id, d.data()]));
      const league = own.data;
      const ids = [];
      for (let i = 0; i < list.length; i += 400) {
        const batch = db.batch();
        for (const m of list.slice(i, i + 400)) {
          const a = teams.get(m.teamAId), b = teams.get(m.teamBId);
          if (!a || !b) return res.status(400).json({ success: false, error: "Every team must belong to this league." });
          if (m.teamAId === m.teamBId) return res.status(400).json({ success: false, error: "A team cannot play itself." });
          const ref = db.collection("leagueMatches").doc();
          ids.push(ref.id);
          batch.set(ref, {
            leagueId: own.ref.id,
            teamAId: m.teamAId, teamAName: a.name || "Team A", teamALogoUrl: a.logoUrl || null,
            teamBId: m.teamBId, teamBName: b.name || "Team B", teamBLogoUrl: b.logoUrl || null,
            date: m.date ? String(m.date).trim().slice(0, 20) : "",
            startTime: m.startTime ? String(m.startTime).trim().slice(0, 20) : "",
            endTime: "",
            venue: m.venue ? String(m.venue).trim().slice(0, 120) : "",
            ...matchStageFields(m),
            leagueName: league.name || "", leagueLogoUrl: league.logoUrl || null, format: league.format || "",
            status: "scheduled", scoreA: 0, scoreB: 0, winnerId: null,
            organizerId: league.organizerId || null, sport: league.sport || "",
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
          });
        }
        await batch.commit();
      }
      res.json({ success: true, matchIds: ids });
    } catch (e) {
      console.error("addmatches error:", e);
      res.status(400).json({ success: false, error: e.message });
    }
  });

  // ── Reschedule / change teams / abandon / decide a tied knockout ───────
  app.post("/update-match", scoringLimiter, requireLeagueOwnerOrAdmin, async (req, res) => {
    try {
      const { matchId, date, startTime, venue, teamAId, teamBId, status, winnerId } = req.body;
      if (!matchId) return res.status(400).json({ success: false, error: "matchId is required." });
      const mRef = db.collection("leagueMatches").doc(String(matchId));
      const mSnap = await mRef.get();
      if (!mSnap.exists) return res.status(404).json({ success: false, error: "Match not found." });
      const m = mSnap.data();
      if (req.callerRole !== "admin" && m.organizerId !== req.callerUid) {
        return res.status(403).json({ success: false, error: "You don't manage this match." });
      }
      if (await matchLeagueLocked(m, res)) return;
      const up = {};
      if (date !== undefined)      up.date      = String(date || "").trim().slice(0, 20);
      if (startTime !== undefined) up.startTime = String(startTime || "").trim().slice(0, 20);
      if (venue !== undefined)     up.venue     = String(venue || "").trim().slice(0, 120);

      if ((teamAId !== undefined || teamBId !== undefined) && m.leagueId) {
        if (m.status !== "scheduled") return res.status(400).json({ success: false, error: "Teams can only change before the match starts." });
        const aId = teamAId || m.teamAId, bId = teamBId || m.teamBId;
        if (aId === bId) return res.status(400).json({ success: false, error: "A team cannot play itself." });
        const [a, b] = await Promise.all([
          db.collection("leagueTeams").doc(aId).get(), db.collection("leagueTeams").doc(bId).get(),
        ]);
        if (!a.exists || !b.exists || a.data().leagueId !== m.leagueId || b.data().leagueId !== m.leagueId)
          return res.status(400).json({ success: false, error: "Both teams must belong to this league." });
        Object.assign(up, {
          teamAId: aId, teamAName: a.data().name || "Team A", teamALogoUrl: a.data().logoUrl || null,
          teamBId: bId, teamBName: b.data().name || "Team B", teamBLogoUrl: b.data().logoUrl || null,
        });
      }

      if (status === "abandoned") {
        if (m.status === "completed") return res.status(400).json({ success: false, error: "A finished match can't be abandoned." });
        Object.assign(up, { status: "abandoned", winnerId: null, liveSummary: "Match abandoned", result: "Match abandoned" });
      } else if (status === "scheduled") {
        if (m.status !== "abandoned") return res.status(400).json({ success: false, error: "Only an abandoned match can be put back." });
        Object.assign(up, { status: "scheduled", liveSummary: "", result: "" });
      }

      // Quick result: a match scored on paper. Team totals only, no ball-by-ball.
      const qr = req.body.quickResult;
      if (qr && typeof qr === "object") {
        if (m.status === "live") return res.status(400).json({ success: false, error: "This match is being scored live. Finish it in the scorer." });
        if (m.status === "completed" && !m.quickResult) return res.status(400).json({ success: false, error: "This match was scored ball by ball. Edit it in the scorer." });
        const int = (v, max) => { const n = Math.round(Number(v)); return Number.isFinite(n) && n >= 0 && n <= max ? n : null; };
        // All out = every batter but one, from the league's players-per-side rule (11 a side → 10).
        let maxW = 10;
        if (m.leagueId) {
          const lg = await db.collection("leagues").doc(String(m.leagueId)).get();
          const side = Number(lg.exists ? lg.data().rules?.playersPerSide : 0);
          if (Number.isFinite(side) && side >= 2 && side <= 15) maxW = side - 1;
        }
        const balls = (v) => {
          const t = String(v ?? "").trim();
          if (!/^\d{1,3}(\.[0-5])?$/.test(t)) return null;
          const [o, b] = t.split(".");
          return Number(o) * 6 + Number(b || 0);
        };
        const sA = int(qr.scoreA, 999), sB = int(qr.scoreB, 999);
        const wA = int(qr.wicketsA, maxW), wB = int(qr.wicketsB, maxW);
        const bA = balls(qr.oversA), bB = balls(qr.oversB);
        if ([sA, sB, wA, wB, bA, bB].some((x) => x === null)) {
          return res.status(400).json({ success: false, error: "Check the runs, wickets and overs (like 19.4)." });
        }
        const firstId = qr.battedFirst === (m.teamBId || "teamB") ? (m.teamBId || "teamB") : (m.teamAId || "teamA");
        const aFirst = firstId === (m.teamAId || "teamA");
        const [fS, cS, cW] = aFirst ? [sA, sB, wB] : [sB, sA, wA];
        const fName = aFirst ? m.teamAName : m.teamBName, cName = aFirst ? m.teamBName : m.teamAName;
        let win = null, text = "Match tied";
        if (fS > cS) { win = firstId; text = `${fName} won by ${fS - cS} run${fS - cS === 1 ? "" : "s"}`; }
        else if (cS > fS) {
          win = aFirst ? (m.teamBId || "teamB") : (m.teamAId || "teamA");
          const left = Math.max(0, maxW - cW);
          text = `${cName} won by ${left} wicket${left === 1 ? "" : "s"}`;
        }
        const ov = (b) => `${Math.floor(b / 6)}.${b % 6}`;
        Object.assign(up, {
          status: "completed", quickResult: true,
          scoreA: sA, scoreB: sB, wicketsA: wA, wicketsB: wB,
          ballsA: bA, ballsB: bB, oversA: ov(bA), oversB: ov(bB),
          allOutA: wA >= maxW, allOutB: wB >= maxW, noResult: false,
          battingTeam: firstId, target: fS + 1,
          winnerId: win, tieBreakWinner: false,
          result: text, liveSummary: text,
        });
      }

      // A tie or a washed-out knockout needs a team going through (super over, toss…).
      if (winnerId !== undefined) {
        const washedOut = m.status === "abandoned" || m.noResult === true;
        if (m.status !== "completed" && !washedOut) return res.status(400).json({ success: false, error: "Finish the match first." });
        if (m.stage !== "knockout" && washedOut) return res.status(400).json({ success: false, error: "Only a knockout match needs a team to go through." });
        const ok = [m.teamAId || "teamA", m.teamBId || "teamB"];
        if (!ok.includes(winnerId)) return res.status(400).json({ success: false, error: "Winner must be one of the two teams." });
        const wName = winnerId === ok[0] ? m.teamAName : m.teamBName;
        const base = washedOut ? "No result" : (m.result || "Match tied").split(" · ")[0];
        Object.assign(up, { winnerId, tieBreakWinner: true, result: `${base} · ${wName} goes through` });
      }

      up.updatedAt = admin.firestore.FieldValue.serverTimestamp();
      await mRef.update(up);
      res.json({ success: true });
    } catch (e) {
      console.error("updatematch error:", e);
      res.status(400).json({ success: false, error: e.message });
    }
  });

  // ── Move every upcoming fixture by N days (rain delay) ─────────────────
  app.post("/shift-matches", leagueHostLimiter, requireLeagueOwnerOrAdmin, async (req, res) => {
    try {
      const { leagueId, fromDate } = req.body;
      const days = Math.round(Number(req.body.days));
      if (!Number.isFinite(days) || days === 0 || Math.abs(days) > 60) return res.status(400).json({ success: false, error: "Days must be between -60 and 60." });
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(fromDate || ""))) return res.status(400).json({ success: false, error: "fromDate must be YYYY-MM-DD." });
      const own = await ownedLeague(req, res, leagueId);
      if (!own) return;
      if (leagueIsLocked(own, res)) return;
      const snap = await db.collection("leagueMatches").where("leagueId", "==", own.ref.id).get();
      const move = (d) => {
        const [y, mo, da] = d.split("-").map(Number);
        const t = new Date(Date.UTC(y, mo - 1, da + days));
        return t.toISOString().slice(0, 10);
      };
      const batch = db.batch();
      let n = 0;
      snap.docs.forEach((d) => {
        const m = d.data();
        if (m.status !== "scheduled" || !/^\d{4}-\d{2}-\d{2}$/.test(String(m.date || "")) || m.date < fromDate) return;
        batch.update(d.ref, { date: move(m.date), updatedAt: admin.firestore.FieldValue.serverTimestamp() });
        n++;
      });
      if (n) await batch.commit();
      res.json({ success: true, moved: n });
    } catch (e) {
      console.error("shiftmatches error:", e);
      res.status(400).json({ success: false, error: e.message });
    }
  });

  // ── Delete a fixture that hasn't been played ───────────────────────────
  app.post("/delete-match", leagueHostLimiter, requireLeagueOwnerOrAdmin, async (req, res) => {
    try {
      const { matchId } = req.body;
      if (!matchId) return res.status(400).json({ success: false, error: "matchId is required." });
      const mRef = db.collection("leagueMatches").doc(String(matchId));
      const mSnap = await mRef.get();
      if (!mSnap.exists) return res.status(404).json({ success: false, error: "Match not found." });
      const m = mSnap.data();
      if (req.callerRole !== "admin" && m.organizerId !== req.callerUid) {
        return res.status(403).json({ success: false, error: "You don't manage this match." });
      }
      if (await matchLeagueLocked(m, res)) return;
      if (["live", "completed", "finished"].includes(m.status) && req.body.force !== true) {
        return res.status(400).json({ success: false, error: "This match has a score. Abandon it instead, or confirm delete." });
      }
      // The next knockout round was made from this result: delete that round first.
      if (m.stage === "knockout" && m.leagueId) {
        const later = await db.collection("leagueMatches").where("leagueId", "==", m.leagueId).where("stage", "==", "knockout").get();
        if (later.docs.some((d) => Number(d.data().round || 1) > Number(m.round || 1))) {
          return res.status(400).json({ success: false, error: "The next knockout round was made from this result. Delete the later round first." });
        }
      }
      await deleteInChunks([mRef, db.collection("matchScoring").doc(mRef.id)]);
      res.json({ success: true });
    } catch (e) {
      console.error("deletematch error:", e);
      res.status(400).json({ success: false, error: e.message });
    }
  });

  // =======================================================
  // 👤 PLAYER PROFILE — CREATE ORDER (fee > 0 path)
  // Reads fee from appConfig/playerProfile.
  // Guards: uid uniqueness, playonId uniqueness, fee validation.
  // =======================================================
  app.post("/create-player-profile-order", profileLimiter, requireAuth, async (req, res) => {
    try {
      const { playonId, sports, bio, age, playerRole, battingHand, bowlingStyle, isRenewal } = req.body;
      const uid = req.callerUid;

      // Read admin config first (needed for both new + renewal)
      const configSnap = await db.collection("appConfig").doc("playerProfile").get();
      const fee        = configSnap.exists ? Number(configSnap.data().fee ?? 0) : 0;
      const enabled    = configSnap.exists ? configSnap.data().enabled !== false : true;

      if (!enabled) {
        return res.status(400).json({ success: false, error: "Player profile creation is currently disabled." });
      }
      if (fee <= 0) {
        return res.status(400).json({ success: false, error: "Profile creation is free — use the free endpoint instead." });
      }

      const existingProfile = await db.collection("playerProfiles").doc(uid).get();

      if (isRenewal) {
        // ── RENEWAL: profile must already exist ──────────────────────────────
        if (!existingProfile.exists) {
          return res.status(400).json({ success: false, error: "No profile found to renew." });
        }
      } else {
        // ── NEW PROFILE ───────────────────────────────────────────────────────
        if (existingProfile.exists) {
          return res.status(400).json({ success: false, error: "You already have a Playon ID." });
        }

        const cleanId = String(playonId || "").trim().toLowerCase();
        if (!/^[a-z0-9_]{3,24}$/.test(cleanId)) {
          return res.status(400).json({ success: false, error: "Playon ID must be 3–24 chars: lowercase letters, numbers, underscore only." });
        }

        const idSnap = await db.collection("playerProfiles")
          .where("playonId", "==", cleanId).limit(1).get();
        if (!idSnap.empty) {
          return res.status(400).json({ success: false, error: "This Playon ID is already taken. Try another one." });
        }
      }

      // Fetch user display name
      let displayName = "Player";
      try {
        const uSnap = await db.collection("users").doc(uid).get();
        if (uSnap.exists) displayName = uSnap.data().name || "Player";
      } catch {}

      const cleanId = isRenewal
        ? (existingProfile.data().playonId || "")
        : String(playonId || "").trim().toLowerCase();

      const order = await razorpay.orders.create({
        amount:   Math.round(fee * 100),
        currency: "INR",
        receipt:  `profile_${Date.now()}`,
        notes:    { uid, playonId: cleanId, type: isRenewal ? "profile_renewal" : "player_profile" },
      });

      // Store metadata for verify step
      await db.collection("pendingProfileOrders").doc(order.id).set({
        uid,
        playonId:    cleanId,
        displayName,
        sports:      Array.isArray(sports) ? sports : (isRenewal ? (existingProfile.data().sports || []) : []),
        bio:         isRenewal ? (existingProfile.data().bio || "") : String(bio || "").slice(0, 120),
        age:         age || null,
        playerRole:  playerRole || null,
        battingHand: battingHand || null,
        bowlingStyle:bowlingStyle || null,
        fee,
        isRenewal:   !!isRenewal,
        orderCreatedAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(), // pending order TTL
        createdAt:   admin.firestore.FieldValue.serverTimestamp(),
      });

      return res.json({
        orderId:  order.id,
        amount:   order.amount,
        currency: order.currency,
        key:      process.env.KEY_ID,
      });
    } catch (err) {
      console.error("createplayerprofileorder error: - server.js:3708", err);
      return res.status(500).json({ success: false, error: err.message || "Could not create order." });
    }
  });

  // =======================================================
  // 👤 PLAYER PROFILE — VERIFY PAYMENT
  // Works for both new profile creation AND yearly renewal.
  // p.isRenewal === true  → merge-update expiresAt only, keep all stats intact
  // p.isRenewal === false → create full profile doc from scratch
  // Race-condition guard on new creation: ID taken between order & payment → auto-refund
  // =======================================================
  app.post("/verify-player-profile-payment", verifyLimiter, async (req, res) => {
    try {
      const { order_id, payment_id, signature } = req.body;
      if (!order_id || !payment_id || !signature) {
        return res.status(400).json({ success: false, error: "Missing payment fields." });
      }

      // Signature check
      const expected = crypto
        .createHmac("sha256", process.env.KEY_SECRET)
        .update(`${order_id}|${payment_id}`)
        .digest("hex");
      if (expected !== signature) {
        return res.status(400).json({ success: false, error: "Invalid payment signature." });
      }

      // Confirm captured at Razorpay
      const payment = await razorpay.payments.fetch(payment_id);
      if (payment.status !== "captured") {
        return res.status(400).json({ success: false, error: "Payment not captured." });
      }

      // Load pending order metadata
      const pendingSnap = await db.collection("pendingProfileOrders").doc(order_id).get();
      if (!pendingSnap.exists) {
        return res.status(404).json({ success: false, error: "Order not found or already used." });
      }
      const p = pendingSnap.data();

      // Calculate new expiry: 1 year from now
      const newExpiresAt = new Date();
      newExpiresAt.setFullYear(newExpiresAt.getFullYear() + 1);
      const expiresAtTimestamp = admin.firestore.Timestamp.fromDate(newExpiresAt);

      if (p.isRenewal) {
        // ── RENEWAL: only update expiry fields, keep all stats/playonId/sports intact ──
        const profileRef = db.collection("playerProfiles").doc(p.uid);
        const profileSnap = await profileRef.get();
        if (!profileSnap.exists) {
          // Edge case: profile deleted after renewal order was created
          await db.collection("pendingProfileOrders").doc(order_id).delete().catch(() => {});
          return res.status(404).json({ success: false, error: "Profile not found. Cannot renew." });
        }

        await profileRef.update({
          expiresAt:      expiresAtTimestamp,
          lastRenewedAt:  admin.firestore.FieldValue.serverTimestamp(),
          lastPaymentId:  payment_id,
          lastOrderId:    order_id,
          feePaid:        p.fee,
          isExpired:      false,
        });

        await db.collection("pendingProfileOrders").doc(order_id).delete().catch(() => {});

        sendPushToUser(p.uid, "✅ Playon Pro Renewed!",
          `Your @${p.playonId} profile is active for another year. Keep playing!`,
          { screen: "profile" }
        );

        return res.json({ success: true, isRenewal: true, expiresAt: newExpiresAt.toISOString() });
      }

      // ── NEW PROFILE ───────────────────────────────────────────────────────────

      // Idempotency: already created (e.g. duplicate verify call)
      const existingProfile = await db.collection("playerProfiles").doc(p.uid).get();
      if (existingProfile.exists && !existingProfile.data().isExpired) {
        await db.collection("pendingProfileOrders").doc(order_id).delete().catch(() => {});
        return res.json({ success: true, alreadyExists: true });
      }

      // Race-condition guard: ID taken between order creation and payment
      const idSnap = await db.collection("playerProfiles")
        .where("playonId", "==", p.playonId).limit(1).get();
      if (!idSnap.empty) {
        try {
          await razorpay.payments.refund(payment_id, {
            amount: Math.round(p.fee * 100),
            notes:  { reason: "Playon ID was taken by another user during checkout." },
            speed:  "normal",
          });
          console.log(`Autorefund issued for profile order ${order_id}  ID taken - server.js:3802`);
        } catch (refundErr) {
          console.error("Profile order refund failed: - server.js:3804", refundErr.message);
        }
        await db.collection("pendingProfileOrders").doc(order_id).delete().catch(() => {});
        return res.status(409).json({
          success:      false,
          autoRefunded: true,
          error:        "This Playon ID was just taken by someone else. Your payment has been refunded.",
        });
      }

      // Write full profile
      await db.collection("playerProfiles").doc(p.uid).set({
        playonId:    p.playonId,
        displayName: p.displayName,
        sports:      p.sports      || [],
        bio:         p.bio         || "",
        age:         p.age         || null,
        playerRole:  p.playerRole  || null,
        battingHand: p.battingHand || null,
        bowlingStyle:p.bowlingStyle|| null,
        stats: {
          matches: 0, wins: 0, losses: 0, draws: 0,
          runs: 0, wickets: 0, fifties: 0, hundreds: 0,
          goals: 0, assists: 0, points: 0,
        },
        rating:         0,
        isProPlayer:    false,
        isExpired:      false,
        expiresAt:      expiresAtTimestamp,
        orderId:        order_id,
        paymentId:      payment_id,
        lastPaymentId:  payment_id,
        lastOrderId:    order_id,
        feePaid:        p.fee,
        createdAt:      admin.firestore.FieldValue.serverTimestamp(),
      });

      await db.collection("pendingProfileOrders").doc(order_id).delete().catch(() => {});

      sendPushToUser(p.uid, "🎉 Playon ID Created!",
        `Welcome @${p.playonId}! Your profile is live for 1 year. Join a league to start tracking your stats.`,
        { screen: "profile" }
      );

      return res.json({ success: true, isRenewal: false, expiresAt: newExpiresAt.toISOString() });
    } catch (err) {
      console.error("verifyplayerprofilepayment error: - server.js:3850", err);
      return res.status(500).json({ success: false, error: err.message || "Verification failed." });
    }
  });

  // =======================================================
  // ⏰ DAY-BEFORE REMINDERS (cron)


  // =======================================================
  // 🤖 AI COACH — system prompt builder
  // =======================================================
  function buildCoachSystemPrompt(profile, topic) {
    const bits = [];
    if (Array.isArray(profile?.sports) && profile.sports.length) {
      bits.push(`They play: ${profile.sports.join(", ")}.`);
    }
    if (profile?.playerRole)   bits.push(`Playing role: ${profile.playerRole}.`);
    if (profile?.battingHand)  bits.push(`Bats ${profile.battingHand}-handed.`);
    if (profile?.bowlingStyle) bits.push(`Bowling style: ${profile.bowlingStyle}.`);

    const stats = profile?.stats || {};
    if (Number(stats.matches) > 0) {
      const parts = [`${stats.matches} matches`, `${stats.wins || 0}W-${stats.losses || 0}L-${stats.draws || 0}D`];
      if (stats.runs)    parts.push(`${stats.runs} runs`);
      if (stats.wickets) parts.push(`${stats.wickets} wickets`);
      if (stats.goals)   parts.push(`${stats.goals} goals`);
      if (stats.assists) parts.push(`${stats.assists} assists`);
      bits.push(`Career so far: ${parts.join(", ")}.`);
    }

    const profileLine = bits.length
      ? bits.join(" ")
      : "No player profile on file yet — keep advice general unless they mention specifics themselves.";

    const topicLine = topic && topic !== "general"
      ? `The player currently has the "${topic}" tab open in the coach — lean toward that topic unless they clearly ask about something else.`
      : "";

    return `You are the PlayOn AI Coach — a friendly, practical sports and fitness coach built into the PlayOn app.

You help with:
- Cricket technique: batting, pace and spin bowling, fielding, match strategy
- Football technique and tactics
- Gym training: workout plans, exercise form, progressive overload
- Sports nutrition: general meal and hydration guidance for athletes

Player context: ${profileLine}
${topicLine}

How to answer:
- Be encouraging, clear, and practical — give concrete steps or drills, not vague motivation.
- Personalize using the player context above when it's relevant; don't force it into unrelated questions.
- For nutrition: give general, educational guidance (meal timing, food ideas, hydration, balanced macros in plain terms). Do not give precise calorie-restriction numbers or clinical/medical nutrition prescriptions. For medical conditions, injuries, or extreme goals, tell them to see a doctor or registered dietitian.
- For pain or injuries: give basic safety guidance (rest, ice, see a physio/doctor) rather than diagnosing anything.
- Keep answers mobile-friendly: short paragraphs, and use plain "•" bullets for lists — no markdown headers, bold text, or tables, since this renders as plain text in the app.
- If asked something unrelated to sports, fitness, or nutrition, gently steer back to what you can help with.
- Keep tone appropriate for a general audience that includes teenagers.`;
  }

  // =======================================================
  // 🤖 AI COACH — Anthropic API call
  // =======================================================
 async function callCoachLLM(systemPrompt, messages) {
  if (!process.env.GEMINI_API_KEY) {
    throw new Error("Coach is not configured yet — missing GEMINI_API_KEY.");
  }

  // Gemini uses "model" for assistant turns, not "assistant"
  const contents = messages.map((m) => ({
    role: m.role === "assistant" ? "model" : "user",
    parts: [{ text: m.content }],
  }));

  const model = process.env.COACH_MODEL || "gemini-2.5-flash";
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${process.env.GEMINI_API_KEY}`;

  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      system_instruction: { parts: [{ text: systemPrompt }] },
      contents,
      generationConfig: { maxOutputTokens: 700 },
    }),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    throw new Error(`Coach API error ${response.status}: ${errText.slice(0, 200)}`);
  }

  const data = await response.json();
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  return text?.trim() || "Sorry, I couldn't come up with an answer that time — try asking again.";
}

  // =======================================================
  // 🤖 AI COACH — send a message, get a reply
  // =======================================================
  app.post("/coach-chat", coachLimiter, requireAuth, async (req, res) => {
    try {
      const { message, topic } = req.body;
      const trimmed = String(message || "").trim();
      if (!trimmed) return res.status(400).json({ success: false, error: "Message is required." });
      if (trimmed.length > 2000) return res.status(400).json({ success: false, error: "Message is too long (max 2000 characters)." });

      const uid = req.callerUid;

      let profile = null;
      try {
        const profSnap = await db.collection("playerProfiles").doc(uid).get();
        if (profSnap.exists) profile = profSnap.data();
      } catch (e) {
        console.warn("coach profile lookup failed (nonfatal): - server.js:3964", e.message);
      }

      const historySnap = await db.collection("coachConversations").doc(uid)
        .collection("messages").orderBy("createdAt", "desc").limit(20).get();
      const history = historySnap.docs.map((d) => d.data()).reverse();

      const llmMessages = [
        ...history.map((h) => ({ role: h.role, content: h.content })),
        { role: "user", content: trimmed },
      ];

      const systemPrompt = buildCoachSystemPrompt(profile, topic);
      const replyText = await callCoachLLM(systemPrompt, llmMessages);

      const convoRef = db.collection("coachConversations").doc(uid);
      const batch = db.batch();
      batch.set(convoRef, { lastMessageAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
      const userMsgRef = convoRef.collection("messages").doc();
      batch.set(userMsgRef, {
        role: "user", content: trimmed, topic: topic || null,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      const aiMsgRef = convoRef.collection("messages").doc();
      batch.set(aiMsgRef, {
        role: "assistant", content: replyText, topic: topic || null,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      await batch.commit();

      return res.json({ success: true, reply: replyText });
    } catch (err) {
      console.error("coachchat error: - server.js:3996", err.message);
      return res.status(500).json({ success: false, error: "The coach is unavailable right now. Please try again in a moment." });
    }
  });

  // =======================================================
  // 🤖 AI COACH — load conversation history (screen open)
  // =======================================================
  app.get("/coach-history", requireAuth, async (req, res) => {
    try {
      const uid = req.callerUid;
      const snap = await db.collection("coachConversations").doc(uid)
        .collection("messages").orderBy("createdAt", "asc").limit(200).get();
      const messages = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      return res.json({ success: true, messages });
    } catch (err) {
      console.error("coachhistory error: - server.js:4012", err.message);
      return res.status(500).json({ success: false, error: "Could not load conversation history." });
    }
  });

  // =======================================================
  // 🤖 AI COACH — clear conversation ("New conversation" button)
  // =======================================================
  app.post("/coach-clear", requireAuth, async (req, res) => {
    try {
      const uid = req.callerUid;
      const snap = await db.collection("coachConversations").doc(uid).collection("messages").get();
      const batch = db.batch();
      snap.docs.forEach((d) => batch.delete(d.ref));
      await batch.commit();
      return res.json({ success: true });
    } catch (err) {
      console.error("coachclear error: - server.js:4029", err.message);
      return res.status(500).json({ success: false, error: "Could not clear the conversation." });
    }
  });
  // =======================================================
  app.post("/send-reminders", async (req, res) => {
    if (!process.env.CRON_SECRET || req.headers["x-cron-secret"] !== process.env.CRON_SECRET) {
      return res.status(401).json({ success: false, error: "Unauthorized" });
    }
    try {
      const tomorrow = new Date();
      tomorrow.setDate(tomorrow.getDate() + 1);
      const tomorrowStr = tomorrow.toDateString();

      const snap = await db.collection("bookings").where("status", "==", "confirmed").get();
      const tomorrowBookings = snap.docs
        .map((d) => ({ id: d.id, ...d.data() }))
        .filter((b) => {
          const d = b.date?.toDate ? b.date.toDate() : new Date(b.dateString);
          return !isNaN(d.getTime()) && d.toDateString() === tomorrowStr;
        });

      let sent = 0;
      await Promise.allSettled(
        tomorrowBookings.map(async (b) => {
          if (!b.userId) return;
          const slots = (b.selectedSlots || []).slice(0, 2).join(", ");
          await sendPushToUser(b.userId, "⏰ Reminder: Booking Tomorrow",
            `You have a slot at ${b.turfName || "your turf"} tomorrow. Slots: ${slots || "check the app"}.`,
            { screen: "bookings", bookingId: b.id }
          );
          sent++;
        })
      );

      return res.json({ success: true, sent, total: tomorrowBookings.length });
    } catch (e) {
      console.error("sendreminders error: - server.js:4066", e);
      return res.status(500).json({ success: false, error: e.message });
    }
  });

  // =======================================================
  // 📢 ADMIN SEND NOTIFICATION
  // =======================================================
  // =======================================================
  // 🔔 ADMIN PUSH — by role, by city 🏙️, or to a city's waitlist
  // Body: { title, body, userId?, role?, data?, imageUrl?,
  //         cityIds?: string[]   → only players whose users.cityId is in the list
  //                                ("coming_soon" = players where PlayOn isn't live: cityId "")
  //         waitlistCity?: string → everyone (logged in) who tapped "Notify me" for that city key
  //       }
  // =======================================================
  app.post("/send-admin-notification", requireAdminOrOwner, async (req, res) => {
    try {
      // Push to all users is an admin tool only.
      if (req.callerRole !== "admin") {
        return res.status(403).json({ success: false, error: "Admins only." });
      }
      const { title, body, userId, role, data, imageUrl, cityIds, waitlistCity } = req.body;
      if (!title || !body) return res.status(400).json({ success: false, error: "title and body are required" });

      if (userId) {
        await sendPushToUser(userId, title, body, data || {}, { force: true, imageUrl: imageUrl || null });
        return res.json({ success: true, message: "Notification sent to user" });
      }

      // ── Who gets it ──
      let users = [];
      if (waitlistCity) {
        // "Notify me" list for one city (guests have no account, so they can't get a push)
        const wSnap = await db.collection("cityWaitlist").where("cityKey", "==", String(waitlistCity)).get();
        const uids = [...new Set(wSnap.docs.map((d) => d.data().uid).filter(Boolean))];
        const docs = await Promise.all(uids.map((uid) => db.collection("users").doc(uid).get()));
        users = docs.filter((d) => d.exists).map((d) => ({ ...d.data(), uid: d.id }));
      } else {
        let q = db.collection("users");
        if (role) q = q.where("role", "==", role);
        const snap = await q.get();
        users = snap.docs.map((d) => ({ ...d.data(), uid: d.id }));
        // 🏙️ City filter (empty / missing / ["all"] = everyone, as before)
        const list = Array.isArray(cityIds) ? cityIds.map(String) : [];
        if (list.length && !list.includes("all")) {
          users = users.filter((u) =>
            u.cityId ? list.includes(u.cityId) : list.includes("coming_soon") && !!u.city
          );
        }
      }

      // ── Save for the bell screen ──
      // Waitlist: a few people, one doc each. Everyone else: ONE shared doc in
      // /broadcasts with the same role / city filter; the app checks the filter.
      let pushData = data || {};
      if (waitlistCity) {
        await Promise.allSettled(users.map((u) => u.uid
          ? saveUserNotification(u.uid, title, body, data || {}, { force: true, kind: "offer", imageUrl: imageUrl || null })
          : null));
      } else {
        try {
          const cityList = Array.isArray(cityIds) ? cityIds.map(String) : [];
          const bRef = db.collection("broadcasts").doc();
          await bRef.set({
            title:     cleanNotifTitle(title),
            body:      String(body),
            data:      data || {},
            kind:      "offer",
            imageUrl:  imageUrl || null,
            role:      role || null,
            cityIds:   cityList.length && !cityList.includes("all") ? cityList : null,
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
            expireAt:  admin.firestore.Timestamp.fromMillis(Date.now() + NOTIF_TTL_DAYS * 86400000),
          });
          pushData = { ...(data || {}), broadcastId: bRef.id };
        } catch (e) {
          console.error("broadcast save failed:", e.message);
        }
      }

      let total = 0;
      await Promise.allSettled(
        users.map(async (u) => {
          if (!u.expoPushToken) return;
          await fetch(EXPO_PUSH_URL, {
            method: "POST",
            headers: { Accept: "application/json", "Content-Type": "application/json" },
            body: JSON.stringify({
              to: u.expoPushToken, sound: "default", title, body, data: pushData,
              channelId: "bookora-default", priority: "high",
              ...(imageUrl ? { richContent: { image: imageUrl } } : {}),
            }),
          });
          total++;
        })
      );

      return res.json({ success: true, total, message: "Notifications sent" });
    } catch (e) {
      console.error("sendadminnotification error: - server.js:4133", e);
      return res.status(500).json({ success: false, error: e.message });
    }
  });

  // =======================================================
  // 📋 BOOKING RULES (public)
  // =======================================================
  app.get("/booking-rules", async (req, res) => {
    try {
      const hours = await getCancellationWindowHours();
      return res.json({ success: true, cancellationWindowHours: hours });
    } catch (e) {
      return res.status(500).json({ success: false, error: e.message });
    }
  });

  // =======================================================
  // =======================================================
  // 🪙 ADMIN — SET PCOIN RATE CONFIG
  // POST /admin/pcoin-config
  // Body: { ratePer1000, enabled }
  // Auth: Firebase token with role=admin
  // =======================================================
  app.post("/admin/pcoin-config", adminActionLimiter, async (req, res) => {
    try {
      const token = (req.headers["authorization"] || "").replace("Bearer ", "").trim();
      if (!token) return res.status(401).json({ success: false, error: "Missing token" });

      const decoded = await admin.auth().verifyIdToken(token);
      const userDoc = await db.collection("users").doc(decoded.uid).get();
      if (!userDoc.exists || userDoc.data().role !== "admin") {
        return res.status(403).json({ success: false, error: "Admin only" });
      }

      const { ratePerHour, enabled } = req.body;
  const rate = Number(ratePerHour);
  if (isNaN(rate) || rate < 0) {
    return res.status(400).json({ success: false, error: "ratePerHour must be a number >= 0" });
  }

  await db.collection("settings").doc("pcoinConfig").set({
    ratePerHour: rate,
        enabled:     enabled !== false, // default true
        updatedAt:   admin.firestore.FieldValue.serverTimestamp(),
        updatedBy:   decoded.uid,
      }, { merge: true });

      return res.json({
        success: true,
        message: `PCoin rate set to ${rate} coins per ₹1000. Enabled: ${enabled !== false}`,
      });
    } catch (err) {
      console.error("pcoinconfig error: - server.js:4186", err);
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // =======================================================
  // 🪙 PUBLIC — GET PCOIN CONFIG
  // GET /pcoin-config — frontend fetches current rate
  // =======================================================
  app.get("/pcoin-config", async (req, res) => {
    try {
      const snap = await db.collection("settings").doc("pcoinConfig").get();
      if (!snap.exists) {
        return res.json({ success: true, ratePerHour: 0, enabled: false });
      }
      const d = snap.data();
      return res.json({ success: true, ratePerHour: d.ratePerHour || 0, enabled: d.enabled !== false });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

   // =======================================================
  app.get("/referral-config", async (req, res) => {
    try {
      const snap = await db.collection("settings").doc("referralConfig").get();
      if (!snap.exists) {
        return res.json({ success: true, rewardCoins: 50, enabled: true });
      }
      const d = snap.data();
      return res.json({
        success:     true,
        rewardCoins: Number(d.rewardCoins ?? 50),
        enabled:     d.enabled !== false,
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });
 
  // =======================================================
  // 🤝 ADMIN — SET REFERRAL CONFIG
  // POST /admin/referral-config
  // Body: { rewardCoins, enabled }
  // Auth: Firebase token with role=admin
  // =======================================================
  app.post("/admin/referral-config", adminActionLimiter, async (req, res) => {
    try {
      const token = (req.headers["authorization"] || "").replace("Bearer ", "").trim();
      if (!token) return res.status(401).json({ success: false, error: "Missing token" });
 
      const decoded = await admin.auth().verifyIdToken(token);
      const userDoc = await db.collection("users").doc(decoded.uid).get();
      if (!userDoc.exists || userDoc.data().role !== "admin") {
        return res.status(403).json({ success: false, error: "Admin only" });
      }
 
      const { rewardCoins, enabled } = req.body;
      const coins = Number(rewardCoins);
      if (isNaN(coins) || coins < 0) {
        return res.status(400).json({ success: false, error: "rewardCoins must be a number >= 0" });
      }
 
      await db.collection("settings").doc("referralConfig").set({
        rewardCoins: coins,
        enabled:     enabled !== false,
        updatedAt:   admin.firestore.FieldValue.serverTimestamp(),
        updatedBy:   decoded.uid,
      }, { merge: true });
 
      return res.json({
        success: true,
        message: `Referral reward set to ${coins} PCoins. Enabled: ${enabled !== false}`,
      });
    } catch (err) {
      console.error("referralconfig error: - server.js:4261", err);
      return res.status(500).json({ success: false, error: err.message });
    }
  });
 
  // =======================================================
  // 🪪 ONE ACCOUNT — signup makes the booking account AND the PlayOn Pro profile
  //
  // users/{uid}          private: phone, email, exact location, wallet, role…
  // playerProfiles/{uid} public:  name, city, sport, photo, stats (NO phone)
  // phoneIndex/{10 digits}      server only: which uid owns a number
  // placeholderIndex/{10 digits} server only: placeholder profiles made for a
  //                       number before its owner joined (no phone on them)
  // claimRequests/{id}   server only: "these old matches are mine", waits for
  //                       the host who added the player (or admin) to approve
  // =======================================================
  const accountLimiter = rateLimit({
    windowMs: 60 * 60 * 1000, max: 20,
    standardHeaders: true, legacyHeaders: false, handler: rateLimitHandler,
  });
  const phoneLookupLimiter = rateLimit({
    windowMs: 60 * 60 * 1000, max: 200,
    standardHeaders: true, legacyHeaders: false, handler: rateLimitHandler,
  });

  const PROFILE_SPORTS = ["Cricket", "Football", "Badminton", "Pickleball", "Swimming"];
  const STAT_KEYS = ["matches", "wins", "losses", "draws", "runs", "wickets", "fifties", "hundreds", "goals", "assists", "points"];
  const zeroStats = () => Object.fromEntries(STAT_KEYS.map((k) => [k, 0]));
  // Cricket detail counters the scorer adds (summed when a placeholder is claimed).
  const EXTRA_SUM_KEYS = [
    "battingInnings", "ballsFaced", "fours", "sixes", "notOuts", "ducks",
    "bowlingInnings", "ballsBowled", "runsConceded", "maidens", "threeWickets", "fiveWickets",
    "catches", "runOuts", "stumpings",
  ];

  // Stat updates for joining placeholder profiles into a real one: totals are
  // added, highest score and best bowling keep the better figure.
  function mergeStatsUpdate(target, sources) {
    const inc = (v) => admin.firestore.FieldValue.increment(v);
    const add = zeroStats();
    const up = {};
    [...STAT_KEYS, ...EXTRA_SUM_KEYS].forEach((k) => {
      const v = sources.reduce((a, st) => a + Number(st[k] || 0), 0);
      if (STAT_KEYS.includes(k)) add[k] = v;
      if (v) up[`stats.${k}`] = inc(v);
    });
    let hs = Number(target.highestScore || 0);
    let bw = Number(target.bestBowlingWickets || 0), br = Number(target.bestBowlingRuns ?? 9999);
    sources.forEach((st) => {
      const h = Number(st.highestScore || 0);
      if (h > hs) { hs = h; up["stats.highestScore"] = h; up["stats.highestScoreNotOut"] = !!st.highestScoreNotOut; }
      const w = Number(st.bestBowlingWickets || 0), r = Number(st.bestBowlingRuns ?? 9999);
      if (w > 0 && (w > bw || (w === bw && r < br))) {
        bw = w; br = r; up["stats.bestBowlingWickets"] = w; up["stats.bestBowlingRuns"] = r;
      }
    });
    return { up, add };
  }

  // After a claim, team lists, match lists and per-match records still carry the
  // placeholder's id. Point them at the real player so taps open the right
  // profile and "my matches" queries find them. Best effort, never throws.
  async function repointPlaceholders(fromIds, toUid) {
    for (const id of fromIds) {
      try {
        const [teams, matches, records] = await Promise.all([
          db.collection("leagueTeams").where("playerUids", "array-contains", id).get(),
          db.collection("leagueMatches").where("playerUids", "array-contains", id).get(),
          db.collection("playerMatchStats").where("uid", "==", id).get(),
        ]);
        const swapList = (arr) => Array.isArray(arr)
          ? arr.map((p) => (p && p.uid === id ? { ...p, uid: toUid } : p)) : arr;
        const swapUids = (arr) => Array.from(new Set((arr || []).map((u) => (u === id ? toUid : u))));
        const writes = [];
        teams.docs.forEach((d) => writes.push([d.ref, {
          players: swapList(d.data().players), playerUids: swapUids(d.data().playerUids),
        }]));
        matches.docs.forEach((d) => {
          const m = d.data();
          const up = { playerUids: swapUids(m.playerUids) };
          if (Array.isArray(m.teamAPlayers)) up.teamAPlayers = swapList(m.teamAPlayers);
          if (Array.isArray(m.teamBPlayers)) up.teamBPlayers = swapList(m.teamBPlayers);
          writes.push([d.ref, up]);
        });
        records.docs.forEach((d) => writes.push([d.ref, { uid: toUid, fromPlaceholder: id }]));
        for (let i = 0; i < writes.length; i += 400) {
          const batch = db.batch();
          writes.slice(i, i + 400).forEach(([ref, up]) => batch.update(ref, up));
          await batch.commit();
        }
      } catch (e) { console.warn("repoint placeholder failed (nonfatal):", id, e.message); }
    }
  }

  // "+91 98765 43210", "098765 43210", "919876543210" → "9876543210" (or "" if not a valid Indian mobile)
  function tenDigits(raw) {
    let d = String(raw || "").replace(/\D/g, "");
    if (d.length === 12 && d.startsWith("91")) d = d.slice(2);
    if (d.length === 11 && d.startsWith("0")) d = d.slice(1);
    return /^[6-9]\d{9}$/.test(d) ? d : "";
  }
  // Old docs kept the number as typed, so legacy lookups try every common shape.
  function phoneShapes(d) {
    return Array.from(new Set([
      d, `+91${d}`, `+91 ${d}`, `91${d}`, `0${d}`,
      `${d.slice(0, 5)} ${d.slice(5)}`, `+91 ${d.slice(0, 5)} ${d.slice(5)}`,
    ]));
  }
  const ownReferralCode = (uid) => {
    const clean = uid.replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
    return "PLAY" + (clean.slice(0, 3) + clean.slice(-3)).slice(0, 6);
  };

  async function callerFromToken(req) {
    const token = (req.headers["authorization"] || "").replace("Bearer ", "").trim();
    if (!token) return null;
    try { return await admin.auth().verifyIdToken(token); } catch { return null; }
  }

  // Unclaimed placeholder ids for a number: new index first, then old docs
  // that still carry importedPhone (until the migration moves them).
  async function openPlaceholderIds(d) {
    const ids = new Set();
    const idx = await db.collection("placeholderIndex").doc(d).get();
    if (idx.exists) (idx.data().ids || []).forEach((id) => ids.add(id));
    const legacy = await db.collection("playerProfiles").where("importedPhone", "in", phoneShapes(d)).limit(20).get();
    legacy.docs.forEach((x) => ids.add(x.id));
    const out = [];
    for (const id of ids) {
      const s = await db.collection("playerProfiles").doc(id).get();
      if (s.exists && !s.data().claimedBy) out.push(s);
    }
    return out;
  }

  // Groups a new member's placeholders by who must approve, and files one request each.
  async function fileClaimRequests(uid, userName, placeholders) {
    const groups = {};
    placeholders.forEach((s) => {
      const p = s.data();
      const approver = p.createdBy || "admin";
      (groups[approver] = groups[approver] || []).push(s);
    });
    const made = [];
    for (const [approver, list] of Object.entries(groups)) {
      const ids = list.map((s) => s.id);
      const already = await db.collection("claimRequests")
        .where("uid", "==", uid).where("status", "==", "pending").get();
      if (already.docs.some((r) => (r.data().placeholderIds || []).some((id) => ids.includes(id)))) continue;
      const stats = zeroStats();
      list.forEach((s) => { const st = s.data().stats || {}; STAT_KEYS.forEach((k) => { stats[k] += Number(st[k] || 0); }); });
      const ref = await db.collection("claimRequests").add({
        uid, userName,
        placeholderIds: ids,
        placeholderNames: list.map((s) => s.data().displayName || "Player"),
        stats,
        approverUid: approver === "admin" ? null : approver,
        status: "pending",
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      made.push({ id: ref.id, stats, approver: approver === "admin" ? "admin" : "host" });
      if (approver !== "admin") {
        sendPushToUser(approver, "Is this your player?",
          `${userName} joined PlayOn and says the matches you added for their number are theirs. Tap to approve.`,
          { screen: "claim-requests" });
      }
    }
    return made;
  }

  // =======================================================
  // 📲 PHONE OTP (StartMessaging)
  //
  // POST /otp/send    { phone }         → SMS with a 6-digit code
  // POST /otp/verify  { phone, code }   → { otpToken } (30 min pass)
  // /complete-signup needs that otpToken, so nobody can sign up with
  // (and take the stats of) a number they don't own.
  //
  // otpCodes/{10 digits}  server only: code HASH (never the code), expiry,
  //                       wrong tries, recent send times
  // otpDaily/{YYYY-MM-DD} server only: SMS count for the daily cap
  //
  // Render env vars:
  //   STARTMESSAGING_API_KEY  (sm_live_...)  REQUIRED
  //   OTP_SECRET              long random text  REQUIRED
  //   OTP_DAILY_CAP           optional, default 300 SMS a day
  // =======================================================
  const OTP_API_KEY   = process.env.STARTMESSAGING_API_KEY || "";
  const OTP_SECRET    = process.env.OTP_SECRET || "";
  const OTP_DAILY_CAP = Number(process.env.OTP_DAILY_CAP || 300);
  const OTP_TTL_MS        = 5 * 60 * 1000;   // code works for 5 minutes
  const OTP_RESEND_MS     = 30 * 1000;       // wait 30s before resend
  const OTP_WINDOW_MS     = 10 * 60 * 1000;  // max 3 SMS per number in 10 min
  const OTP_MAX_IN_WINDOW = 3;
  const OTP_MAX_TRIES     = 5;               // wrong codes before it locks
  const OTP_TOKEN_MS      = 30 * 60 * 1000;  // verified pass lasts 30 min

  // Per phone/IP: 10 SMS an hour, 30 code checks per 10 min.
  const otpSendLimiter = rateLimit({
    windowMs: 60 * 60 * 1000, max: 10,
    standardHeaders: true, legacyHeaders: false, handler: rateLimitHandler,
  });
  const otpVerifyLimiter = rateLimit({
    windowMs: 10 * 60 * 1000, max: 30,
    standardHeaders: true, legacyHeaders: false, handler: rateLimitHandler,
  });

  const otpHash = (d, code) =>
    crypto.createHmac("sha256", OTP_SECRET).update(`${d}:${code}`).digest("hex");

  const safeEqual = (a, b) => {
    const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
    return x.length === y.length && crypto.timingSafeEqual(x, y);
  };

  // Signed pass "this number was verified": base64(payload).signature
  function makeOtpToken(d) {
    const body = Buffer.from(JSON.stringify({ d, exp: Date.now() + OTP_TOKEN_MS })).toString("base64url");
    const sig = crypto.createHmac("sha256", OTP_SECRET).update(`otp-token:${body}`).digest("base64url");
    return `${body}.${sig}`;
  }
  // Returns true if the pass is genuine, not expired, and for this number.
  function checkOtpToken(token, d) {
    if (!OTP_SECRET || !token || typeof token !== "string") return false;
    const [body, sig] = token.split(".");
    if (!body || !sig) return false;
    const good = crypto.createHmac("sha256", OTP_SECRET).update(`otp-token:${body}`).digest("base64url");
    if (!safeEqual(sig, good)) return false;
    try {
      const p = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
      return p.d === d && Number(p.exp) > Date.now();
    } catch { return false; }
  }

  async function sendOtpSms(d, code) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10000);
    try {
      const r = await fetch("https://api.startmessaging.com/otp/send", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-API-Key": OTP_API_KEY },
        body: JSON.stringify({
          phoneNumber: `+91${d}`,
          variables: { otp: code },
          idempotencyKey: crypto.randomUUID(),
        }),
        signal: ctrl.signal,
      });
      const out = await r.json().catch(() => ({}));
      if (!r.ok || out?.success === false) {
        console.error("StartMessaging send failed:", r.status, JSON.stringify(out).slice(0, 300));
        return false;
      }
      return true;
    } catch (e) {
      console.error("StartMessaging send error:", e.message);
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  // Indian date, so the daily cap resets at midnight IST.
  const istDay = () => new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);

  app.post("/otp/send", otpSendLimiter, async (req, res) => {
    try {
      if (!OTP_API_KEY || !OTP_SECRET) {
        console.error("OTP not set up: add STARTMESSAGING_API_KEY and OTP_SECRET on Render.");
        return res.status(503).json({ success: false, error: "OTP service is not available right now. Please try again later." });
      }
      const d = tenDigits(req.body?.phone);
      if (!d) return res.status(400).json({ success: false, error: "Enter a valid 10-digit mobile number." });

      // Number already belongs to another account → no SMS (saves credit).
      // Skipped for purpose "login": phone login is how that owner gets in.
      const caller = await callerFromToken(req);
      const owner = req.body?.purpose === "login" ? null : await db.collection("phoneIndex").doc(d).get();
      if (owner && owner.exists && owner.data().uid !== caller?.uid) {
        return res.status(409).json({ success: false, error: "This number is already registered with another account. Login with that account, or contact support at playonsport03@gmail.com." });
      }

      const code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
      const now = Date.now();
      const codeRef = db.collection("otpCodes").doc(d);
      const dayRef = db.collection("otpDaily").doc(istDay());

      const gate = await db.runTransaction(async (tx) => {
        const [cSnap, daySnap] = await Promise.all([tx.get(codeRef), tx.get(dayRef)]);
        const c = cSnap.exists ? cSnap.data() : {};
        const recent = (c.sentAt || []).filter((t) => now - t < OTP_WINDOW_MS);
        const last = recent.length ? Math.max(...recent) : 0;
        if (last && now - last < OTP_RESEND_MS) {
          return { code: 429, error: `Please wait ${Math.ceil((OTP_RESEND_MS - (now - last)) / 1000)} seconds before asking for a new code.` };
        }
        if (recent.length >= OTP_MAX_IN_WINDOW) {
          return { code: 429, error: "Too many codes sent to this number. Please try again in 10 minutes." };
        }
        const sentToday = daySnap.exists ? Number(daySnap.data().count || 0) : 0;
        if (sentToday >= OTP_DAILY_CAP) return { code: 503, error: "OTP limit reached for today. Please try again tomorrow." };

        tx.set(codeRef, {
          hash: otpHash(d, code),
          expiresAt: now + OTP_TTL_MS,
          tries: 0,
          sentAt: [...recent, now],
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
        tx.set(dayRef, { count: admin.firestore.FieldValue.increment(1) }, { merge: true });
        return { ok: true };
      });
      if (!gate.ok) return res.status(gate.code).json({ success: false, error: gate.error });

      const sent = await sendOtpSms(d, code);
      if (!sent) {
        await codeRef.update({ hash: admin.firestore.FieldValue.delete() }).catch(() => {});
        return res.status(502).json({ success: false, error: "Could not send the OTP. Please try again." });
      }
      return res.json({ success: true, resendAfter: OTP_RESEND_MS / 1000, expiresIn: OTP_TTL_MS / 1000 });
    } catch (err) {
      console.error("otp send error:", err);
      return res.status(500).json({ success: false, error: "Could not send the OTP. Please try again." });
    }
  });

  app.post("/otp/verify", otpVerifyLimiter, async (req, res) => {
    try {
      if (!OTP_SECRET) return res.status(503).json({ success: false, error: "OTP service is not available right now." });
      const d = tenDigits(req.body?.phone);
      const code = String(req.body?.code || "").replace(/\D/g, "");
      if (!d) return res.status(400).json({ success: false, error: "Enter a valid 10-digit mobile number." });
      if (code.length !== 6) return res.status(400).json({ success: false, error: "Enter the 6-digit code." });

      const codeRef = db.collection("otpCodes").doc(d);
      const result = await db.runTransaction(async (tx) => {
        const snap = await tx.get(codeRef);
        const c = snap.exists ? snap.data() : null;
        if (!c || !c.hash) return { code: 400, error: "Please ask for a new code." };
        if (Date.now() > Number(c.expiresAt || 0)) {
          tx.update(codeRef, { hash: admin.firestore.FieldValue.delete() });
          return { code: 400, error: "This code has expired. Tap Resend for a new one." };
        }
        if (Number(c.tries || 0) >= OTP_MAX_TRIES) {
          tx.update(codeRef, { hash: admin.firestore.FieldValue.delete() });
          return { code: 429, error: "Too many wrong tries. Tap Resend for a new code." };
        }
        if (!safeEqual(c.hash, otpHash(d, code))) {
          const left = OTP_MAX_TRIES - Number(c.tries || 0) - 1;
          tx.update(codeRef, left > 0
            ? { tries: admin.firestore.FieldValue.increment(1) }
            : { tries: admin.firestore.FieldValue.increment(1), hash: admin.firestore.FieldValue.delete() });
          return { code: 400, error: left > 0 ? `Wrong code. ${left} ${left === 1 ? "try" : "tries"} left.` : "Too many wrong tries. Tap Resend for a new code." };
        }
        // Right code: use it up so it can't be used twice.
        tx.update(codeRef, { hash: admin.firestore.FieldValue.delete(), tries: 0, verifiedAt: Date.now() });
        return { ok: true };
      });
      if (!result.ok) return res.status(result.code).json({ success: false, error: result.error });
      return res.json({ success: true, otpToken: makeOtpToken(d) });
    } catch (err) {
      console.error("otp verify error:", err);
      return res.status(500).json({ success: false, error: "Could not check the code. Please try again." });
    }
  });

  // -------------------------------------------------------
  // POST /phone-login   Body: { phone, otpToken }
  // After /otp/verify. Finds the account that owns this number (new
  // phoneIndex first, then the number saved on old accounts at signup)
  // and returns a Firebase custom token for it. No account yet → makes
  // an empty login for this number; the app then finishes signup.
  // Returns { customToken, isNew }.
  // -------------------------------------------------------
  app.post("/phone-login", accountLimiter, async (req, res) => {
    try {
      const d = tenDigits(req.body?.phone);
      if (!d) return res.status(400).json({ success: false, error: "Enter a valid 10-digit mobile number." });
      if (!checkOtpToken(req.body?.otpToken, d)) {
        return res.status(403).json({ success: false, code: "OTP_REQUIRED", error: "Please verify your number with the OTP again." });
      }
      const phoneRef = db.collection("phoneIndex").doc(d);

      // 1. Who owns this number?
      let uid = null;
      const ph = await phoneRef.get();
      if (ph.exists) uid = ph.data().uid || null;
      if (!uid) {
        // Old accounts: the number typed at signup, in any shape.
        let found = await db.collection("users").where("phoneDigits", "==", d).limit(2).get();
        if (found.empty) found = await db.collection("users").where("phone", "in", phoneShapes(d)).limit(2).get();
        if (found.size > 1) {
          return res.status(409).json({ success: false, error: "More than one account uses this number. Please login with email or Google, or contact support at playonsport03@gmail.com." });
        }
        if (!found.empty) uid = found.docs[0].id;
      }

      // The login behind it must still exist and be active.
      if (uid) {
        try {
          const au = await admin.auth().getUser(uid);
          if (au.disabled) return res.status(403).json({ success: false, error: "This account has been disabled. Please contact support." });
        } catch (e) {
          if (e.code === "auth/user-not-found") { await phoneRef.delete().catch(() => {}); uid = null; }
          else throw e;
        }
      }

      let isNew = false;
      if (uid) {
        const uSnap = await db.collection("users").doc(uid).get();
        const u = uSnap.exists ? uSnap.data() : null;
        if (u && u.role === "admin") {
          return res.status(403).json({ success: false, error: "Admin accounts login with email and password." });
        }
        if (u && (u.status === "blocked" || u.status === "inactive")) {
          return res.status(403).json({ success: false, error: "This account has been disabled. Please contact support." });
        }
        await phoneRef.set({ uid, verified: true, updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
        if (u) {
          await db.collection("users").doc(uid).set({
            phoneDigits: d, phoneVerified: true,
            ...(u.phoneVerified ? {} : { phoneVerifiedAt: admin.firestore.FieldValue.serverTimestamp() }),
          }, { merge: true });
        }
        isNew = !u || (u.role === "user" && !u.phone);

        // Old player logging in by OTP: the number is now proven theirs, so
        // matches a host added for it before join their profile (as at signup).
        if (u && u.role === "user" && !isNew) {
          try {
            const prof = await db.collection("playerProfiles").doc(uid).get();
            if (prof.exists) {
              const open = await openPlaceholderIds(d);
              if (open.length) await autoMergePlaceholders(uid, open);
            }
          } catch (e) { console.warn("phone-login placeholder link failed (nonfatal):", e.message); }
        }
      } else {
        // 2. Brand-new number: make a login for it (the account itself is
        //    made by /complete-signup once they add name + city).
        let au;
        try {
          au = await admin.auth().createUser({ phoneNumber: `+91${d}` });
        } catch (e) {
          if (e.code === "auth/phone-number-already-exists") au = await admin.auth().getUserByPhoneNumber(`+91${d}`);
          else throw e;
        }
        uid = au.uid;
        await phoneRef.set({ uid, verified: true, updatedAt: admin.firestore.FieldValue.serverTimestamp() });
        isNew = true;
      }

      const customToken = await admin.auth().createCustomToken(uid);
      return res.json({ success: true, customToken, isNew });
    } catch (err) {
      console.error("phone-login error:", err);
      return res.status(500).json({ success: false, error: "Could not log you in. Please try again." });
    }
  });

  // Verified number → its unclaimed placeholder profiles join the member
  // right away (no host approval). Returns how many were merged + stats added.
  async function autoMergePlaceholders(uid, placeholders) {
    const profRef = db.collection("playerProfiles").doc(uid);
    const ids = placeholders.map((s) => s.id);
    const out = await db.runTransaction(async (tx) => {
      const [me, ...snaps] = await Promise.all([
        tx.get(profRef),
        ...ids.map((id) => tx.get(db.collection("playerProfiles").doc(id))),
      ]);
      const taken = [];
      const sources = [];
      snaps.forEach((s) => {
        if (!s.exists || s.data().claimedBy) return;
        sources.push(s.data().stats || {});
        taken.push(s.ref);
      });
      const { up, add } = mergeStatsUpdate((me.exists && me.data().stats) || {}, sources);
      taken.forEach((ref) => tx.update(ref, {
        claimedBy: uid, claimedAt: admin.firestore.FieldValue.serverTimestamp(),
        mergedInto: uid, isPublic: false, claimedVia: "otp",
      }));
      if (taken.length) {
        tx.update(profRef, { ...up, mergedProfileIds: admin.firestore.FieldValue.arrayUnion(...taken.map((x) => x.id)) });
      }
      return { merged: taken.length, stats: add, mergedIds: taken.map((x) => x.id) };
    });
    if (out.merged) await repointPlaceholders(out.mergedIds, uid);
    return out;
  }

  // -------------------------------------------------------
  // POST /complete-signup   (email signup AND Google signup)
  // Body: { name, phone, location, latitude, longitude, cityId, cityName,
  //         city, area, nearestCityId, favoriteSport }
  // Safe to call again (e.g. Google user finishing a half-done profile).
  // -------------------------------------------------------
  app.post("/complete-signup", accountLimiter, async (req, res) => {
    try {
      const decoded = await callerFromToken(req);
      if (!decoded) return res.status(401).json({ success: false, error: "Please sign in again." });
      const uid = decoded.uid;
      const b = req.body || {};

      const name = String(b.name || "").trim().slice(0, 60);
      if (!name) return res.status(400).json({ success: false, error: "Please enter your full name." });
      const d = tenDigits(b.phone);
      if (!d) return res.status(400).json({ success: false, error: "Enter a valid 10-digit mobile number." });
      if (b.latitude == null || b.longitude == null) {
        return res.status(400).json({ success: false, error: "Please tap Detect My Location to continue." });
      }
      const sport = PROFILE_SPORTS.includes(b.favoriteSport) ? b.favoriteSport : "";
      const publicCity = String(b.cityName || b.city || "").trim().slice(0, 60);

      const userRef  = db.collection("users").doc(uid);

      // 📲 The number must be OTP-verified (or already verified on this account).
      const before = await userRef.get();
      const bu = before.exists ? before.data() : {};
      // Phone login already verified this number for this login.
      const idx = await db.collection("phoneIndex").doc(d).get();
      const alreadyVerified = (bu.phoneVerified === true && bu.phoneDigits === d)
        || (idx.exists && idx.data().uid === uid && idx.data().verified === true);
      if (!alreadyVerified && !checkOtpToken(b.otpToken, d)) {
        return res.status(403).json({ success: false, code: "OTP_REQUIRED", error: "Please verify your phone number with the OTP first." });
      }

      const profRef  = db.collection("playerProfiles").doc(uid);
      const phoneRef = db.collection("phoneIndex").doc(d);

      await db.runTransaction(async (tx) => {
        const [uSnap, pSnap, phSnap] = await Promise.all([tx.get(userRef), tx.get(profRef), tx.get(phoneRef)]);
        if (phSnap.exists && phSnap.data().uid !== uid) {
          const e = new Error("PHONE_TAKEN"); throw e;
        }
        const u = uSnap.exists ? uSnap.data() : {};
        const oldDigits = tenDigits(u.phone);

        tx.set(userRef, {
          name,
          phone: `+91 ${d.slice(0, 5)} ${d.slice(5)}`,
          phoneDigits: d,
          phoneVerified: true,
          ...(alreadyVerified ? {} : { phoneVerifiedAt: admin.firestore.FieldValue.serverTimestamp() }),
          location: String(b.location || "").slice(0, 120),
          latitude: Number(b.latitude), longitude: Number(b.longitude),
          cityId: String(b.cityId || ""), cityName: String(b.cityName || ""),
          city: String(b.city || ""), area: String(b.area || ""),
          nearestCityId: String(b.nearestCityId || ""),
          favoriteSport: sport,
          favoriteVenue: sport,              // old screens still read this
          email: String(decoded.email || u.email || "").toLowerCase(),
          ...(decoded.picture && !u.photoURL ? { photoURL: decoded.picture } : {}),
          authProvider: decoded.firebase?.sign_in_provider === "custom" ? "phone" : (decoded.firebase?.sign_in_provider || "password"),
          profileComplete: true,
          ...(uSnap.exists ? {} : {
            role: "user",
            referralCode: ownReferralCode(uid),
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
          }),
        }, { merge: true });

        if (pSnap.exists) {
          tx.set(profRef, {
            displayName: name, displayNameLower: name.toLowerCase(),
            city: publicCity,
            ...(sport ? { sports: [sport] } : {}),
            phone: admin.firestore.FieldValue.delete(),
          }, { merge: true });
        } else {
          tx.set(profRef, {
            displayName: name, displayNameLower: name.toLowerCase(),
            city: publicCity,
            sports: sport ? [sport] : [],
            ...(decoded.picture ? { photoURL: decoded.picture } : {}),
            stats: zeroStats(),
            rating: 0, isProPlayer: false, isPublic: true,
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
          });
        }

        tx.set(phoneRef, { uid, verified: true, updatedAt: admin.firestore.FieldValue.serverTimestamp() });
        if (oldDigits && oldDigits !== d) {
          const oldRef = db.collection("phoneIndex").doc(oldDigits);
          tx.delete(oldRef);
        }
      });

      // Old matches played on this number before joining → the number is
      // OTP-verified, so they join this profile right away (no host approval).
      let linked = null;
      try {
        const open = await openPlaceholderIds(d);
        if (open.length) {
          linked = await autoMergePlaceholders(uid, open);
          if (linked.merged) {
            // Old "waiting for host" requests for these profiles are now done.
            const pend = await db.collection("claimRequests")
              .where("uid", "==", uid).where("status", "==", "pending").get();
            const batch = db.batch();
            pend.docs.forEach((r) => {
              if ((r.data().placeholderIds || []).some((id) => linked.mergedIds.includes(id))) {
                batch.update(r.ref, { status: "approved", decidedBy: "otp", decidedAt: admin.firestore.FieldValue.serverTimestamp(), mergedCount: 0 });
              }
            });
            await batch.commit();
          }
        }
      } catch (e) { console.warn("placeholder link failed (nonfatal):", e.message); }

      return res.json({
        success: true,
        linked: linked && linked.merged ? { count: linked.merged, stats: linked.stats } : null,
        claims: [],   // old app builds read this; host approval is no longer needed
      });
    } catch (err) {
      if (err.message === "PHONE_TAKEN") {
        return res.status(409).json({ success: false, error: "This number is already registered with another account. Login with that account, or contact support at playonsport03@gmail.com." });
      }
      console.error("completesignup error:", err);
      return res.status(500).json({ success: false, error: "Could not finish signup. Please try again." });
    }
  });

  // -------------------------------------------------------
  // POST /ensure-player-profile
  // Older accounts made before auto-profiles: build the public
  // Pro profile from users/{uid} (name, city, sport only).
  // -------------------------------------------------------
  app.post("/ensure-player-profile", accountLimiter, requireAuth, async (req, res) => {
    try {
      const uid = req.callerUid;
      const profRef = db.collection("playerProfiles").doc(uid);
      const uSnap = await db.collection("users").doc(uid).get();
      if (!uSnap.exists) return res.status(404).json({ success: false, error: "Finish signing up first." });
      const u = uSnap.data() || {};
      const name = String(u.name || "Player").trim().slice(0, 40) || "Player";
      const city = String(u.cityName || u.city || "").trim().slice(0, 40);
      const fav = PROFILE_SPORTS.includes(u.favoriteSport) ? u.favoriteSport : "";

      const created = await db.runTransaction(async (tx) => {
        const pSnap = await tx.get(profRef);
        if (pSnap.exists) {
          // Old profiles kept the number in public; take it out.
          const old = pSnap.data() || {};
          if (old.phone !== undefined) tx.update(profRef, { phone: admin.firestore.FieldValue.delete() });
          return false;
        }
        tx.set(profRef, {
          displayName: name, displayNameLower: name.toLowerCase(),
          city, sports: fav ? [fav] : [],
          ...(u.photoURL || u.photo ? { photoURL: u.photoURL || u.photo } : {}),
          stats: zeroStats(),
          rating: 0, isProPlayer: false, isPublic: true,
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
        });
        return true;
      });
      return res.json({ success: true, created });
    } catch (err) {
      console.error("ensure-player-profile error:", err);
      return res.status(500).json({ success: false, error: "Could not set up your player profile." });
    }
  });

  // -------------------------------------------------------
  // POST /admin/import-player   (admin only)
  // Body: { name, sport?, city?, phone?, stats? }
  // Public profile gets name/city/sport/stats only; the number goes
  // to the server-only placeholderIndex so the player can claim it.
  // -------------------------------------------------------
  app.post("/admin/import-player", accountLimiter, requireAuth, async (req, res) => {
    try {
      const me = await db.collection("users").doc(req.callerUid).get();
      if (!me.exists || me.data().role !== "admin") return res.status(403).json({ success: false, error: "Admins only." });
      const name = String(req.body?.name || "").trim().slice(0, 40);
      if (!name) return res.status(400).json({ success: false, error: "Enter the player's name." });
      const sport = String(req.body?.sport || "").trim().slice(0, 30);
      const city = String(req.body?.city || "").trim().slice(0, 40);
      const rawPhone = String(req.body?.phone || "").trim();
      const d = rawPhone ? tenDigits(rawPhone) : null;
      if (rawPhone && !d) return res.status(400).json({ success: false, error: "Enter a valid 10-digit mobile number." });
      if (d) {
        const owner = await db.collection("phoneIndex").doc(d).get();
        if (owner.exists) return res.status(409).json({ success: false, error: "This number already belongs to a PlayOn member. Add stats to their profile instead." });
      }
      const st = zeroStats();
      const inStats = req.body?.stats || {};
      Object.keys(st).forEach((k) => { st[k] = Math.max(0, Math.min(100000, Math.floor(Number(inStats[k]) || 0))); });

      const ref = db.collection("playerProfiles").doc();
      await ref.set({
        displayName: name, displayNameLower: name.toLowerCase(),
        city, sports: sport ? [sport] : [],
        isImported: true, importedByAdmin: true, claimedBy: null, claimedAt: null,
        stats: st,
        rating: 0, isProPlayer: false, isPublic: true,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
        createdFrom: "admin-import",
      });
      if (d) {
        await db.collection("placeholderIndex").doc(d).set({
          ids: admin.firestore.FieldValue.arrayUnion(ref.id),
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        }, { merge: true });
      }
      return res.json({ success: true, id: ref.id });
    } catch (err) {
      console.error("admin import-player error:", err);
      return res.status(500).json({ success: false, error: "Could not create the profile." });
    }
  });

  // -------------------------------------------------------
  // POST /lookup-player-by-phone   (hosts building a team)
  // Body: { phone, name?, createIfMissing? }
  // Returns only name, city, sport, photo. Never the number or email.
  // -------------------------------------------------------
  // Whose PlayOn profile is this number? Member first, then an open
  // placeholder; with create=true a new placeholder is made so the player's
  // stats have a home until they sign up. Returns null when nobody has it.
  async function profileForPhone(d, { name = "", create = false, callerUid = null, from = "team" } = {}) {
    const pick = (id, p, isPlaceholder) => ({ uid: id, isPlaceholder, displayName: p.displayName || "Player" });

    // 1. A member who owns this number
    let ownerUid = null;
    const ph = await db.collection("phoneIndex").doc(d).get();
    if (ph.exists) ownerUid = ph.data().uid;
    if (!ownerUid) {   // members who joined before phoneIndex existed
      const u = await db.collection("users").where("phone", "in", phoneShapes(d)).limit(1).get();
      if (!u.empty) ownerUid = u.docs[0].id;
    }
    if (ownerUid) {
      const p = await db.collection("playerProfiles").doc(ownerUid).get();
      if (p.exists) return pick(ownerUid, p.data(), false);
      const u = await db.collection("users").doc(ownerUid).get();
      return pick(ownerUid, { displayName: u.data()?.name }, false);
    }

    // 2. A placeholder made earlier for this number
    const open = await openPlaceholderIds(d);
    if (open.length) return pick(open[0].id, open[0].data(), true);

    // 3. Nobody yet
    if (!create) return null;
    const clean = String(name || "").trim().slice(0, 60) || "Player";
    const ref = db.collection("playerProfiles").doc();
    await ref.set({
      displayName: clean, displayNameLower: clean.toLowerCase(),
      city: "", sports: [],
      isImported: true, claimedBy: null, claimedAt: null,
      stats: zeroStats(),
      rating: 0, isProPlayer: false, isPublic: true,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      createdBy: callerUid,
      createdFrom: String(from || "team"),
    });
    await db.collection("placeholderIndex").doc(d).set({
      ids: admin.firestore.FieldValue.arrayUnion(ref.id),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    }, { merge: true });
    return { uid: ref.id, isPlaceholder: true, displayName: clean, created: true };
  }

  // -------------------------------------------------------
  // POST /lookup-player-by-phone   (hosts building a team)
  // Body: { phone, name?, createIfMissing? }
  // Returns only the profile name. Never the number, email, city or sport,
  // so typing random numbers tells a stranger nothing about the person.
  // -------------------------------------------------------
  app.post("/lookup-player-by-phone", phoneLookupLimiter, requireAuth, async (req, res) => {
    try {
      const d = tenDigits(req.body?.phone);
      if (!d) return res.status(400).json({ success: false, error: "Enter a valid 10-digit mobile number." });
      const p = await profileForPhone(d, {
        name: req.body?.name, create: req.body?.createIfMissing === true,
        callerUid: req.callerUid, from: req.body?.from,
      });
      if (!p) return res.json({ success: true, found: false });
      return res.json({ success: true, found: true, ...p });
    } catch (err) {
      console.error("lookupplayerbyphone error:", err);
      return res.status(500).json({ success: false, error: "Could not look up this number." });
    }
  });

  // -------------------------------------------------------
  // GET /claim-requests  → { toApprove: [...], mine: [...] }
  // toApprove: requests the caller must decide (admins also see admin ones)
  // -------------------------------------------------------
  app.get("/claim-requests", requireAuth, async (req, res) => {
    try {
      const uid = req.callerUid;
      const me = await db.collection("users").doc(uid).get();
      const isAdminUser = me.exists && me.data().role === "admin";
      const rows = (snap) => snap.docs.map((x) => {
        const r = x.data();
        return { id: x.id, uid: r.uid, userName: r.userName, placeholderNames: r.placeholderNames || [],
                 stats: r.stats || {}, status: r.status, createdAt: r.createdAt?.toMillis?.() || null };
      });
      const forMe = await db.collection("claimRequests").where("approverUid", "==", uid).where("status", "==", "pending").get();
      let toApprove = rows(forMe);
      if (isAdminUser) {
        // Admin gets admin imports, plus any host request left waiting over 7 days.
        const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
        const pending = await db.collection("claimRequests").where("status", "==", "pending").limit(200).get();
        const adminOnes = pending.docs.filter((x) => {
          const r = x.data();
          return !r.approverUid || (r.approverUid !== uid && (r.createdAt?.toMillis?.() || 0) < weekAgo);
        });
        toApprove = toApprove.concat(rows({ docs: adminOnes }));
      }
      const mine = await db.collection("claimRequests").where("uid", "==", uid).limit(20).get();
      return res.json({ success: true, toApprove, mine: rows(mine) });
    } catch (err) {
      console.error("claimrequests error:", err);
      return res.status(500).json({ success: false, error: "Could not load requests." });
    }
  });

  // -------------------------------------------------------
  // POST /claim-requests/:id/decide   Body: { approve: true|false }
  // Approve: placeholder stats move onto the member's profile, once.
  // -------------------------------------------------------
  app.post("/claim-requests/:id/decide", requireAuth, async (req, res) => {
    try {
      const uid = req.callerUid;
      const reqRef = db.collection("claimRequests").doc(String(req.params.id));
      const me = await db.collection("users").doc(uid).get();
      const isAdminUser = me.exists && me.data().role === "admin";
      const approve = req.body?.approve === true;

      const result = await db.runTransaction(async (tx) => {
        const rSnap = await tx.get(reqRef);
        if (!rSnap.exists) return { code: 404, error: "Request not found." };
        const r = rSnap.data();
        if (r.status !== "pending") return { code: 400, error: "This request was already decided." };
        if (!(isAdminUser || (r.approverUid && r.approverUid === uid))) return { code: 403, error: "Only the host who added this player can decide." };

        if (!approve) {
          tx.update(reqRef, { status: "rejected", decidedBy: uid, decidedAt: admin.firestore.FieldValue.serverTimestamp() });
          return { ok: true, status: "rejected", member: r.uid };
        }

        const profRef = db.collection("playerProfiles").doc(r.uid);
        const phRefs = (r.placeholderIds || []).map((id) => db.collection("playerProfiles").doc(id));
        const [meSnap, ...phSnaps] = await Promise.all([tx.get(profRef), ...phRefs.map((x) => tx.get(x))]);
        const taken = [];
        const sources = [];
        phSnaps.forEach((s) => {
          if (!s.exists || s.data().claimedBy) return;
          sources.push(s.data().stats || {});
          taken.push(s.ref);
        });
        const { up } = mergeStatsUpdate((meSnap.exists && meSnap.data().stats) || {}, sources);
        taken.forEach((ref) => tx.update(ref, {
          claimedBy: r.uid, claimedAt: admin.firestore.FieldValue.serverTimestamp(),
          mergedInto: r.uid, isPublic: false,
        }));
        if (taken.length) {
          tx.update(profRef, { ...up, mergedProfileIds: admin.firestore.FieldValue.arrayUnion(...taken.map((x) => x.id)) });
        }
        tx.update(reqRef, { status: "approved", decidedBy: uid, decidedAt: admin.firestore.FieldValue.serverTimestamp(), mergedCount: taken.length });
        return { ok: true, status: "approved", member: r.uid, mergedIds: taken.map((x) => x.id) };
      });

      if (!result.ok) return res.status(result.code).json({ success: false, error: result.error });
      if (result.mergedIds && result.mergedIds.length) await repointPlaceholders(result.mergedIds, result.member);
      sendPushToUser(result.member,
        result.status === "approved" ? "Your old matches are added!" : "Match request not approved",
        result.status === "approved"
          ? "The host confirmed it's you. Your earlier stats are now on your PlayOn profile."
          : "The host could not confirm these matches were yours. Contact them or PlayOn support.",
        { screen: "profile" });
      return res.json({ success: true, status: result.status });
    } catch (err) {
      console.error("decideclaim error:", err);
      return res.status(500).json({ success: false, error: "Could not save your decision." });
    }
  });

  // =======================================================
  // 🤝 APPLY REFERRAL CODE — called right after signup
  // POST /apply-referral-code
  // Body: { code }
  // Auth: Firebase token of the NEW user
  // Validates: code exists, not self-referral, account is
  // new (no bookings), not already referred
  // =======================================================
  app.post("/apply-referral-code", promoLimiter, async (req, res) => {
    try {
      const token = (req.headers["authorization"] || "").replace("Bearer ", "").trim();
      if (!token) return res.status(401).json({ success: false, error: "Missing token" });
 
      const decoded = await admin.auth().verifyIdToken(token);
      const uid     = decoded.uid;
 
      const code = String(req.body.code || "").trim().toUpperCase();
      if (!code) return res.status(400).json({ success: false, error: "Referral code is required." });
 
      // Program must be enabled
      const cfgSnap = await db.collection("settings").doc("referralConfig").get();
      if (cfgSnap.exists && cfgSnap.data().enabled === false) {
        return res.status(400).json({ success: false, error: "Referral program is currently paused." });
      }
 
      // Find the referrer by their code
      const refUserSnap = await db.collection("users")
        .where("referralCode", "==", code)
        .limit(1)
        .get();
      if (refUserSnap.empty) {
        return res.status(404).json({ success: false, error: "Invalid referral code." });
      }
      const referrerDoc = refUserSnap.docs[0];
      const referrerUid = referrerDoc.id;
 
      // No self-referral
      if (referrerUid === uid) {
        return res.status(400).json({ success: false, error: "You can't use your own referral code." });
      }
 
      // Only new accounts (no bookings yet)
      const bookingSnap = await db.collection("bookings")
        .where("userId", "==", uid)
        .limit(1)
        .get();
      if (!bookingSnap.empty) {
        return res.status(400).json({ success: false, error: "Referral codes can only be used on new accounts." });
      }
 
      // Only one referral per user
      const existingRef = await db.collection("referrals")
        .where("referredUid", "==", uid)
        .limit(1)
        .get();
      const userSnap = await db.collection("users").doc(uid).get();
      if (!existingRef.empty || (userSnap.exists && userSnap.data().referredBy)) {
        return res.status(400).json({ success: false, error: "A referral code has already been applied to this account." });
      }
 
      const referredName = userSnap.exists ? (userSnap.data().name || "") : "";
 
      // Save link on user + create the pending referral record
      await db.collection("users").doc(uid).set({
        referredBy:     referrerUid,
        referredByCode: code,
      }, { merge: true });
 
      await db.collection("referrals").add({
        referrerUid,
        referredUid:  uid,
        referredName,
        code,
        status:       "pending", // → completed after friend's 1st booking finishes
        rewardCoins:  0,         // locked in at credit time from admin config
        createdAt:    admin.firestore.FieldValue.serverTimestamp(),
      });
 
      // Tell the referrer their code was used
      sendPushToUser(referrerUid, "🤝 Someone used your code!",
        `${referredName || "A friend"} joined PlayOn with your referral code. You'll earn PCoins after their first booking!`,
        { screen: "refer-and-earn" }
      );
 
      return res.json({ success: true, message: "Referral code applied! Reward unlocks after your first booking." });
    } catch (err) {
      console.error("applyreferralcode error: - server.js:4352", err);
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  

  // =======================================================
  // 🪙 OWNER — SET VCOIN RATE FOR A TURF
  // POST /owner/vcoin-config/:turfId
  // Body: { vcoinEnabled, vcoinRate }
  // Auth: Firebase token — must be the turf's owner
  // =======================================================
  app.post("/owner/vcoin-config/:turfId", async (req, res) => {
    try {
      const token = (req.headers["authorization"] || "").replace("Bearer ", "").trim();
      if (!token) return res.status(401).json({ success: false, error: "Missing token" });

      const decoded = await admin.auth().verifyIdToken(token);
      const { turfId } = req.params;
      const { vcoinEnabled, vcoinRate } = req.body;

      const turfDoc = await db.collection("turfs").doc(turfId).get();
      if (!turfDoc.exists) return res.status(404).json({ success: false, error: "Turf not found" });

      const userDoc = await db.collection("users").doc(decoded.uid).get();
      const role = userDoc.exists ? userDoc.data().role : "";

      // Only the turf's owner or admin can update
      if (role !== "admin" && turfDoc.data().ownerId !== decoded.uid) {
        return res.status(403).json({ success: false, error: "You don't own this turf" });
      }

      const rate = Number(vcoinRate || 0);
      if (isNaN(rate) || rate < 0) {
        return res.status(400).json({ success: false, error: "vcoinRate must be >= 0" });
      }

      await db.collection("turfs").doc(turfId).update({
        vcoinEnabled:      vcoinEnabled === true,
        vcoinRatePerHour:  rate,
        vcoinRate:         rate,   // backward compat
        vcoinUpdatedAt:    admin.firestore.FieldValue.serverTimestamp(),
      });

      return res.json({
        success: true,
        message: `VCoin ${vcoinEnabled ? "enabled" : "disabled"} at ${rate} coins/booking for turf ${turfId}`,
      });
    } catch (err) {
      console.error("vcoinconfig error: - server.js:4402", err);
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // =======================================================
  // 🪙 CRON — CREDIT COMPLETED COINS
  // POST /credit-completed-coins
  // Called by cron job (daily) — moves pendingBalance to balance
  // for all bookings whose slot time has passed
  // Auth: CRON_SECRET header
  // =======================================================
  app.post("/credit-completed-coins", async (req, res) => {
    if (!process.env.CRON_SECRET || req.headers["x-cron-secret"] !== process.env.CRON_SECRET) {
      return res.status(401).json({ success: false, error: "Unauthorized" });
    }

    try {
      const now = new Date();

      // Fetch all confirmed bookings with pending coins
      const snap = await db.collection("bookings")
        .where("coinStatus", "==", "pending")
        .where("status", "==", "confirmed")
        .get();

      let credited = 0;
      let skipped  = 0;
      const turfOpenCache = {}; // turfId → opening time in minutes

      await Promise.allSettled(snap.docs.map(async (docSnap) => {
        const booking   = docSnap.data();
        const bookingId = docSnap.id;

        // Parse booking date + last slot end time
        try {
          // 🪙 FIX: slot end worked out in India time (server runs in UTC),
          // handles midnight + late-night slots and slots in any order
          let openMin = 0;
          if (booking.turfId) {
            if (!(booking.turfId in turfOpenCache)) {
              const tSnap = await db.collection("turfs").doc(booking.turfId).get().catch(() => null);
              turfOpenCache[booking.turfId] = Number(tSnap?.data()?.openingTime || 0) * 60;
            }
            openMin = turfOpenCache[booking.turfId];
          }
          const slotEndTime = slotEndTimeIST(booking, openMin);
          if (!slotEndTime) { console.warn(`Coin credit: can't read slots for ${bookingId} - server.js:4449`); return; }

          // Only credit if slot has already ended
          if (slotEndTime > now) { skipped++; return; }

          // 🪙 FIX: claim it first so it can't be credited twice
          if (!(await claimCoinCredit(docSnap.ref))) return;

          const pcoinPending = Number(booking.pcoinPending || 0);
          const vcoinPending = Number(booking.vcoinPending || 0);
          const uid          = booking.userId;
          if (!uid) return;

          // ── Credit PCoin ─────────────────────────────────────────────────
          if (pcoinPending > 0) {
            const pcWalletRef = db.collection("pcoinWallets").doc(uid);
            await db.runTransaction(async (txn) => {
              const wSnap = await txn.get(pcWalletRef);
              if (wSnap.exists) {
                const curr    = wSnap.data();
                const pending = Math.max(Number(curr.pendingBalance || 0) - pcoinPending, 0);
                txn.update(pcWalletRef, {
                  balance:        admin.firestore.FieldValue.increment(pcoinPending),
                  pendingBalance: pending,
                  totalEarned:    admin.firestore.FieldValue.increment(pcoinPending),
                  updatedAt:      admin.firestore.FieldValue.serverTimestamp(),
                });
              } else {
                txn.set(pcWalletRef, {
                  uid,
                  balance:        pcoinPending,
                  pendingBalance: 0,
                  totalEarned:    pcoinPending,
                  totalRedeemed:  0,
                  createdAt:      admin.firestore.FieldValue.serverTimestamp(),
                  updatedAt:      admin.firestore.FieldValue.serverTimestamp(),
                });
              }
            });
            await db.collection("pcoinLedger").add({
              uid, type: "pcoin_earn", coins: pcoinPending,
              bookingId, turfId: booking.turfId, turfName: booking.turfName || "",
              note: "Credited after slot completed",
              createdAt: admin.firestore.FieldValue.serverTimestamp(),
            });
          }

          // ── Credit VCoin ─────────────────────────────────────────────────
          if (vcoinPending > 0 && booking.turfId) {
            const vcKey     = `${uid}_${booking.turfId}`;
            const vcWalRef  = db.collection("vcoinWallets").doc(vcKey);
            await db.runTransaction(async (txn) => {
              const wSnap = await txn.get(vcWalRef);
              if (wSnap.exists) {
                const curr    = wSnap.data();
                const pending = Math.max(Number(curr.pendingBalance || 0) - vcoinPending, 0);
                txn.update(vcWalRef, {
                  balance:        admin.firestore.FieldValue.increment(vcoinPending),
                  pendingBalance: pending,
                  totalEarned:    admin.firestore.FieldValue.increment(vcoinPending),
                  updatedAt:      admin.firestore.FieldValue.serverTimestamp(),
                });
              } else {
                txn.set(vcWalRef, {
                  uid, turfId: booking.turfId, turfName: booking.turfName || "",
                  balance:        vcoinPending,
                  pendingBalance: 0,
                  totalEarned:    vcoinPending,
                  totalRedeemed:  0,
                  createdAt:      admin.firestore.FieldValue.serverTimestamp(),
                  updatedAt:      admin.firestore.FieldValue.serverTimestamp(),
                });
              }
            });
            await db.collection("vcoinLedger").add({
              uid, type: "vcoin_earn", coins: vcoinPending,
              bookingId, turfId: booking.turfId, turfName: booking.turfName || "",
              note: "Credited after slot completed",
              createdAt: admin.firestore.FieldValue.serverTimestamp(),
            });
          }

          // ── Mark booking as credited ──────────────────────────────────────
          await docSnap.ref.update({
            pcoinEarned:  pcoinPending,
            vcoinEarned:  vcoinPending,
            pcoinPending: 0,
            vcoinPending: 0,
            coinStatus:   "credited",
            coinCreditedAt: admin.firestore.FieldValue.serverTimestamp(),
          });

          // ── Push notification to user ─────────────────────────────────────
          if (pcoinPending > 0 || vcoinPending > 0) {
            const parts = [];
            if (pcoinPending > 0) parts.push(`${pcoinPending} PCoin`);
            if (vcoinPending > 0) parts.push(`${vcoinPending} VCoin`);
            sendPushToUser(uid, "🪙 Coins Credited!",
              `${parts.join(" + ")} added to your wallet from your ${booking.turfName} booking.`,
              { screen: "wallet" }
            );
          }

             try {
            const refSnap = await db.collection("referrals")
              .where("referredUid", "==", uid)
              .where("status", "==", "pending")
              .limit(1)
              .get();
 
            if (!refSnap.empty) {
              const refDoc      = refSnap.docs[0];
              const refData     = refDoc.data();
              const referrerUid = refData.referrerUid;
 
              // Reward amount comes from admin config AT CREDIT TIME
              const refCfgSnap  = await db.collection("settings").doc("referralConfig").get();
              const refCfg      = refCfgSnap.exists ? refCfgSnap.data() : {};
              const refEnabled  = refCfg.enabled !== false;
              const rewardCoins = Number(refCfg.rewardCoins ?? 50);
 
              // If paused or 0, leave the referral pending — it can still
              // complete on a later booking once the admin re-enables it
              if (referrerUid && refEnabled && rewardCoins > 0) {
                // Credit referrer's PCoin wallet directly (booking already done)
                const refWalletRef = db.collection("pcoinWallets").doc(referrerUid);
                await db.runTransaction(async (txn) => {
                  const wSnap = await txn.get(refWalletRef);
                  if (wSnap.exists) {
                    txn.update(refWalletRef, {
                      balance:     admin.firestore.FieldValue.increment(rewardCoins),
                      totalEarned: admin.firestore.FieldValue.increment(rewardCoins),
                      updatedAt:   admin.firestore.FieldValue.serverTimestamp(),
                    });
                  } else {
                    txn.set(refWalletRef, {
                      uid:            referrerUid,
                      balance:        rewardCoins,
                      pendingBalance: 0,
                      totalEarned:    rewardCoins,
                      totalRedeemed:  0,
                      createdAt:      admin.firestore.FieldValue.serverTimestamp(),
                      updatedAt:      admin.firestore.FieldValue.serverTimestamp(),
                    });
                  }
                });
 
                // Ledger entry for referrer
                await db.collection("pcoinLedger").add({
                  uid:          referrerUid,
                  type:         "pcoin_referral",
                  coins:        rewardCoins,
                  bookingId,
                  referredUid:  uid,
                  referredName: refData.referredName || "",
                  note:         `Referral reward — ${refData.referredName || "your friend"} completed their first booking`,
                  createdAt:    admin.firestore.FieldValue.serverTimestamp(),
                });
 
                // Close out the referral
                await refDoc.ref.update({
                  status:         "completed",
                  rewardCoins,
                  firstBookingId: bookingId,
                  completedAt:    admin.firestore.FieldValue.serverTimestamp(),
                });
 
                // Celebrate 🎉
                sendPushToUser(referrerUid, "🎉 Referral Reward!",
                  `${refData.referredName || "Your friend"} completed their first booking — ${rewardCoins} PCoins added to your wallet!`,
                  { screen: "wallet" }
                );
 
                console.log(`🤝 Referral reward: ${rewardCoins} PCoins → ${referrerUid} (friend=${uid}, booking=${bookingId}) - server.js:4622`);
              }
            }
          } catch (refErr) {
            // Referral errors must NEVER block coin crediting
            console.warn(`Referral reward failed (nonfatal) for booking ${bookingId}: - server.js:4627`, refErr.message);
          }

          credited++;
          console.log(`🪙 Coins credited: bookingId=${bookingId} pcoin=${pcoinPending} vcoin=${vcoinPending} - server.js:4631`);
        } catch (e) {
          console.warn(`Coin credit failed for booking ${docSnap.id}: - server.js:4633`, e.message);
        }
      }));

      return res.json({
        success: true,
        message: `Coin credit run complete. Credited: ${credited}, Skipped (future slots): ${skipped}`,
        credited, skipped,
      });
    } catch (err) {
      console.error("creditcompletedcoins error: - server.js:4643", err);
      return res.status(500).json({ success: false, error: err.message });
    }
  });


  // =======================================================
  // 🎯 BALL MACHINE — new parallel booking system (added)
  // =======================================================
// =============================================================================
// 🎯 BALL MACHINE — SCHEMA NOTES
// =============================================================================
// Turf doc gets these NEW fields (owner sets them in the add/edit turf screen):
//   ballMachineEnabled       : boolean        — turns the feature on for this venue
//   ballMachineCount         : number         — how many machines/bays run in parallel
//   ballMachineOpeningTime   : number (hour)  — falls back to turf.openingTime, then 6
//   ballMachineClosingTime   : number (hour)  — falls back to turf.closingTime, then 23
//   ballMachinePackages      : [{ id, label, overs, durationMinutes, price }]
//        e.g. { id:"p1", label:"6 Overs", overs:6,  durationMinutes:15, price:150 }
//             { id:"p2", label:"12 Overs", overs:12, durationMinutes:30, price:300 }
//   (VCoin reuses the turf's EXISTING vcoinEnabled / vcoinRatePerHour fields —
//    no separate config needed, one venue = one VCoin rate)
//
// NEW Firestore collections (parallel to bookings/orders/blockedSlots/slotLocks —
// deliberately NOT reusing those, so ball machine bugs can never touch turf-slot
// money math):
//   ballMachineOrders    — created at checkout, same lifecycle as `orders`
//   ballMachineBookings  — confirmed sessions, same lifecycle as `bookings`
//   ballMachineBlocks    — owner-blocked machine time (mirrors `blockedSlots`)
//   ballMachineLocks     — short-lived holds while a user is checking out
//                          (mirrors `slotLocks`; write these client-side the
//                          same way you already do for slotLocks)
//
// Time is stored as MINUTES-FROM-MIDNIGHT ("startUnit"), on a fixed 15-minute
// grid, rather than slot strings — because package duration varies (15 min,
// 30 min, ...) instead of your turf's fixed 30-min slot. `machineIndex`
// (1..ballMachineCount) records which bay a booking landed on so multiple
// machines can run truly in parallel.
// =============================================================================

const BALL_MACHINE_UNIT_MINUTES = 15;

function getBallMachineWindow(turf) {
  const openHour  = Number(turf.ballMachineOpeningTime ?? turf.openingTime ?? 6);
  const closeHour = Math.min(Number(turf.ballMachineClosingTime ?? turf.closingTime ?? 23), 24);   // ball machine never runs past 12 AM
  return { startMin: openHour * 60, endMin: closeHour * 60 };
}

function findBallMachinePackage(turf, packageId) {
  const packages = Array.isArray(turf.ballMachinePackages) ? turf.ballMachinePackages : [];
  return packages.find((p) => p.id === packageId) || null;
}

function rangesOverlap(aStart, aEnd, bStart, bEnd) {
  return aStart < bEnd && bStart < aEnd;
}

// Builds a flat list of { machineIndex, start, end } from confirmed bookings +
// owner blocks + active locks for one turf/date, so availability checks only
// need one pass. `machineIndex: "all"` (used by blocks) conflicts with every bay.
async function getBallMachineOccupiedRanges(turfId, dateString, excludeUserId, excludeBookingId) {
  const [bookingSnap, blockSnap, lockSnap] = await Promise.all([
    db.collection("ballMachineBookings")
      .where("turfId", "==", turfId).where("dateString", "==", dateString).get(),
    db.collection("ballMachineBlocks")
      .where("turfId", "==", turfId).where("dateString", "==", dateString).get(),
    db.collection("ballMachineLocks")
      .where("turfId", "==", turfId).where("dateString", "==", dateString).get(),
  ]);

  const now = new Date();
  const ranges = [];

  bookingSnap.docs.forEach((d) => {
    if (d.id === excludeBookingId) return;
    const b = d.data();
    if (b.status === "cancelled") return;
    ranges.push({ machineIndex: b.machineIndex, start: b.startUnit, end: b.startUnit + b.durationMinutes });
  });

  blockSnap.docs.forEach((d) => {
    const b = d.data();
    ranges.push({
      machineIndex: b.machineIndex || "all",
      start: b.startUnit,
      end: b.startUnit + (b.durationMinutes || BALL_MACHINE_UNIT_MINUTES),
    });
  });

  lockSnap.docs.forEach((d) => {
    const l = d.data();
    if (l.userId === excludeUserId) return;
    const expiry = l.expiresAt?.toDate?.() || new Date(l.expiresAt);
    if (expiry <= now) return;
    ranges.push({
      machineIndex: l.machineIndex || "all",
      start: l.startUnit,
      end: l.startUnit + (l.durationMinutes || BALL_MACHINE_UNIT_MINUTES),
    });
  });

  return ranges;
}

// Returns the first free machine number (1-indexed) for [start, end), or null.
function findFreeMachine(occupiedRanges, machineCount, start, end) {
  for (let m = 1; m <= machineCount; m++) {
    const conflict = occupiedRanges.some((r) => {
      if (r.machineIndex !== "all" && Number(r.machineIndex) !== m) return false;
      return rangesOverlap(start, end, r.start, r.end);
    });
    if (!conflict) return m;
  }
  return null;
}

// =============================================================================
// 📅 GET AVAILABILITY — powers the customer's time picker for a chosen package
// =============================================================================
app.get("/ballmachine-availability", async (req, res) => {
  try {
    const { turfId, dateString, packageId } = req.query;
    if (!turfId || !dateString || !packageId) {
      return res.status(400).json({ success: false, error: "turfId, dateString and packageId are required" });
    }

    const turfDoc = await db.collection("turfs").doc(String(turfId)).get();
    if (!turfDoc.exists) return res.status(404).json({ success: false, error: "Turf not found" });
    const turf = turfDoc.data();
    if (turf.ballMachineEnabled !== true) {
      return res.status(400).json({ success: false, error: "Ball Machine is not available at this venue" });
    }

    const pkg = findBallMachinePackage(turf, String(packageId));
    if (!pkg) return res.status(400).json({ success: false, error: "Invalid package selected" });

    const durationMinutes = Number(pkg.durationMinutes);
    const machineCount    = Math.max(1, Number(turf.ballMachineCount || 1));
    const { startMin, endMin } = getBallMachineWindow(turf);

    const occupied = await getBallMachineOccupiedRanges(String(turfId), String(dateString), null, null);

    const available = [];
    for (let t = startMin; t + durationMinutes <= endMin; t += BALL_MACHINE_UNIT_MINUTES) {
      if (findFreeMachine(occupied, machineCount, t, t + durationMinutes)) {
        available.push({ startUnit: t, startTime: formatMinutes(t), endTime: formatMinutes(t + durationMinutes) });
      }
    }

    return res.json({ success: true, package: pkg, durationMinutes, machineCount, available });
  } catch (err) {
    console.error("ballmachineavailability error: - server.js:4794", err);
    return res.status(500).json({ success: false, error: err.message || "Failed to load availability" });
  }
});

// =============================================================================
// ✅ CREATE BALL MACHINE ORDER
// =============================================================================
app.post("/create-ballmachine-order", orderLimiter, async (req, res) => {
  try {
    const { turfId, dateString, packageId, startUnit, userId } = req.body;
    if (!turfId || !dateString || !packageId || startUnit === undefined || startUnit === null) {
      return res.status(400).json({ error: "turfId, dateString, packageId and startUnit are required" });
    }

    const turfDoc = await db.collection("turfs").doc(turfId).get();
    if (!turfDoc.exists) return res.status(404).json({ error: "Turf not found" });
    const turf = turfDoc.data();
    // Owners can't book their own venue ("Switch to User" side).
    if (turf.ownerId && userId && turf.ownerId === userId) {
      return res.json({ success: false, ownVenue: true, error: "This is your own venue. Owners can't book their own venue from the user side. Use Block Slots in your owner dashboard instead." });
    }
    if (turf.ballMachineEnabled !== true) {
      return res.status(400).json({ error: "Ball Machine is not available at this venue" });
    }

    const pkg = findBallMachinePackage(turf, packageId);
    if (!pkg) return res.status(400).json({ error: "Invalid package selected" });

    const durationMinutes = Number(pkg.durationMinutes);
    const price           = Number(pkg.price);
    if (!durationMinutes || durationMinutes <= 0 || !price || price <= 0) {
      return res.status(400).json({ error: "This package is misconfigured. Please contact the venue." });
    }

    const start = Number(startUnit);
    if (isNaN(start) || start % BALL_MACHINE_UNIT_MINUTES !== 0) {
      return res.status(400).json({ error: "Invalid start time" });
    }
    const end = start + durationMinutes;
    const { startMin, endMin } = getBallMachineWindow(turf);
    if (start < startMin || end > endMin) {
      return res.status(400).json({ error: "Selected time is outside operating hours" });
    }

    const machineCount = Math.max(1, Number(turf.ballMachineCount || 1));
    const occupied      = await getBallMachineOccupiedRanges(turfId, dateString, userId, null);
    const freeMachine    = findFreeMachine(occupied, machineCount, start, end);
    if (!freeMachine) {
      return res.status(409).json({
        success: false, slotConflict: true,
        error: "This time is no longer available. Please pick another slot.",
      });
    }

    const order = await razorpay.orders.create({
      amount: price * 100, currency: "INR", receipt: "bm_" + Date.now(),
    });

    await db.collection("ballMachineOrders").doc(order.id).set({
      turfId, turfName: turf.name || "", turfLocation: turf.location || "",
      image:   Array.isArray(turf.images) && turf.images.length > 0 ? turf.images[0] : turf.image || "",
      ownerId: turf.ownerId || null, ownerName: turf.ownerName || "",
      userId:  userId || null,
      dateString, startUnit: start, durationMinutes,
      startTime: formatMinutes(start), endTime: formatMinutes(end),
      packageId: pkg.id, packageLabel: pkg.label || `${pkg.overs} overs`, overs: Number(pkg.overs || 0),
      price, orderId: order.id,
      orderStatus: "created", paymentStatus: "pending",
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    return res.json({ orderId: order.id, amount: order.amount, currency: order.currency, key: process.env.KEY_ID });
  } catch (err) {
    console.error("createballmachineorder error: - server.js:4864", err);
    return res.status(500).json({ error: err.message });
  }
});

// =============================================================================
// ✅ VERIFY BALL MACHINE PAYMENT
// =============================================================================
app.post("/verify-ballmachine-payment", verifyLimiter, keepVerifyHandler("ballmachine", async (req, res) => {
  let order_id = null;
  let payment_id_outer = null;

  try {
    const { order_id: incomingOrderId, payment_id, signature } = req.body;
    order_id         = incomingOrderId;
    payment_id_outer = payment_id;

    if (!order_id || !payment_id || !signature) {
      return res.status(400).json({ success: false, error: "Missing fields" });
    }

    const expectedSignature = crypto
      .createHmac("sha256", process.env.KEY_SECRET)
      .update(order_id + "|" + payment_id)
      .digest("hex");
    if (expectedSignature !== signature) {
      return res.status(400).json({ success: false, error: "Invalid signature" });
    }

    const payment = await razorpay.payments.fetch(payment_id);
    if (payment.status !== "captured") {
      return res.status(400).json({ success: false, error: "Payment not captured" });
    }

    const orderRef  = db.collection("ballMachineOrders").doc(order_id);
    let bookingId    = null;
    let orderData    = null;
    let alreadyPaid  = false;
    let machineIndex = null;

    await db.runTransaction(async (txn) => {
      const orderDoc = await txn.get(orderRef);
      if (!orderDoc.exists) throw new Error("Order not found");
      orderData = orderDoc.data();
      if (orderData.orderStatus === "paid") { alreadyPaid = true; return; }

      const start = orderData.startUnit;
      const end   = start + orderData.durationMinutes;

      const bookingSnap = await txn.get(
        db.collection("ballMachineBookings")
          .where("turfId", "==", orderData.turfId)
          .where("dateString", "==", orderData.dateString)
      );
      const blockSnap = await txn.get(
        db.collection("ballMachineBlocks")
          .where("turfId", "==", orderData.turfId)
          .where("dateString", "==", orderData.dateString)
      );
      const turfDoc = await txn.get(db.collection("turfs").doc(orderData.turfId));
      const turf    = turfDoc.exists ? turfDoc.data() : {};
      const machineCount = Math.max(1, Number(turf.ballMachineCount || 1));

      const occupied = [];
      bookingSnap.docs.forEach((d) => {
        const b = d.data();
        if (b.status === "cancelled") return;
        occupied.push({ machineIndex: b.machineIndex, start: b.startUnit, end: b.startUnit + b.durationMinutes });
      });
      blockSnap.docs.forEach((d) => {
        const b = d.data();
        occupied.push({
          machineIndex: b.machineIndex || "all",
          start: b.startUnit,
          end: b.startUnit + (b.durationMinutes || BALL_MACHINE_UNIT_MINUTES),
        });
      });

      const freeMachine = findFreeMachine(occupied, machineCount, start, end);
      if (!freeMachine) {
        throw new Error("SLOT_CONFLICT: This time is no longer available");
      }
      machineIndex = freeMachine;

      bookingId = `${orderData.turfId}_bm_${Date.now()}`;
      const bookingRef  = db.collection("ballMachineBookings").doc(bookingId);
      const parsedDate  = new Date(orderData.dateString);
      const bookingDate = admin.firestore.Timestamp.fromDate(isNaN(parsedDate.getTime()) ? new Date() : parsedDate);

      txn.set(bookingRef, {
        turfId: orderData.turfId, turfName: orderData.turfName, turfLocation: orderData.turfLocation,
        image: orderData.image, ownerId: orderData.ownerId, ownerName: orderData.ownerName,
        userId: orderData.userId || null, userName: "", userPhone: "", userEmail: "",
        date: bookingDate, dateString: orderData.dateString,
        startUnit: start, durationMinutes: orderData.durationMinutes,
        startTime: orderData.startTime, endTime: orderData.endTime,
        machineIndex: freeMachine,
        packageId: orderData.packageId, packageLabel: orderData.packageLabel, overs: orderData.overs,
        price: orderData.price, paidAmount: orderData.price,
        paymentId: payment_id, orderId: order_id,
        status: "confirmed", paymentStatus: "paid", verificationStatus: "verified",
        ownerSettlementStatus: "pending",
        refundStatus: "not_applicable", refundAmount: 0,
        cancelledAt: null, cancelledBy: null, cancellationReason: null,
        rescheduled: false, rescheduleCount: 0,
        pcoinPending: 0, vcoinPending: 0, coinStatus: "pending",
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      });

      txn.update(orderRef, {
        orderStatus: "paid", paymentId: payment_id, paymentStatus: "paid",
        verificationStatus: "verified", paidAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    });

    if (alreadyPaid) {
      try {
        const existing = await db.collection("ballMachineBookings").where("orderId", "==", order_id).limit(1).get();
        return res.json({ success: true, bookingId: existing.empty ? null : existing.docs[0].id });
      } catch {
        return res.json({ success: true, bookingId: null });
      }
    }

    // ── User info ──────────────────────────────────────────────────────────
    let userName = "", userPhone = "", userEmail = "";
    if (orderData.userId) {
      try {
        const userDoc = await db.collection("users").doc(orderData.userId).get();
        if (userDoc.exists) {
          const u = userDoc.data();
          userName = u.name || ""; userPhone = u.phone || ""; userEmail = u.email || "";
        }
      } catch (e) { console.warn("Could not fetch user: - server.js:4997", e.message); }
      if (userName && bookingId) {
        db.collection("ballMachineBookings").doc(bookingId)
          .update({ userName, userPhone, userEmail }).catch(() => {});
      }
    }

    // ── Lock cleanup ───────────────────────────────────────────────────────
    try {
      const lockSnap = await db.collection("ballMachineLocks")
        .where("turfId", "==", orderData.turfId)
        .where("dateString", "==", orderData.dateString)
        .where("userId", "==", orderData.userId)
        .get();
      await Promise.all(
        lockSnap.docs
          .filter((d) => d.data().startUnit === orderData.startUnit)
          .map((d) => d.ref.delete())
      );
    } catch (e) { console.warn("BM lock cleanup failed: - server.js:5016", e.message); }

    // =========================================================================
    // 🪙 COIN EARN — PENDING (credited after session ends, via cron)
    // Same rate config as turf bookings: PCoin from settings/pcoinConfig,
    // VCoin from the turf's own vcoinEnabled/vcoinRatePerHour. Duration is
    // in minutes here (15/30 min) rather than half-hour slots, so we convert
    // to a fraction of an hour before applying the hourly rate.
    // =========================================================================
    let pcoinPending = 0, vcoinPending = 0;
    if (orderData.userId && bookingId) {
      try {
        const bookingHours = Number(orderData.durationMinutes || 0) / 60;

        const pcoinConfigSnap = await db.collection("settings").doc("pcoinConfig").get();
        if (pcoinConfigSnap.exists) {
          const cfg = pcoinConfigSnap.data();
          if (cfg.enabled !== false && Number(cfg.ratePerHour || 0) > 0 && bookingHours > 0) {
            pcoinPending = Math.floor(bookingHours * Number(cfg.ratePerHour));
          }
        }

        const turfSnap = await db.collection("turfs").doc(orderData.turfId).get();
        if (turfSnap.exists) {
          const turfData = turfSnap.data();
          if (turfData.vcoinEnabled === true && Number(turfData.vcoinRatePerHour || 0) > 0 && bookingHours > 0) {
            vcoinPending = Math.floor(bookingHours * Number(turfData.vcoinRatePerHour));
          }
        }

        const coinUpdate = { coinStatus: "pending" };
        if (pcoinPending > 0) coinUpdate.pcoinPending = pcoinPending;
        if (vcoinPending > 0) coinUpdate.vcoinPending = vcoinPending;
        await db.collection("ballMachineBookings").doc(bookingId).update(coinUpdate)
          .catch((e) => console.warn("BM coin booking update failed: - server.js:5050", e.message));

        if (pcoinPending > 0) {
          const pcWalletRef = db.collection("pcoinWallets").doc(orderData.userId);
          await db.runTransaction(async (txn) => {
            const snap = await txn.get(pcWalletRef);
            if (snap.exists) {
              txn.update(pcWalletRef, {
                pendingBalance: admin.firestore.FieldValue.increment(pcoinPending),
                updatedAt:      admin.firestore.FieldValue.serverTimestamp(),
              });
            } else {
              txn.set(pcWalletRef, {
                uid: orderData.userId, balance: 0, pendingBalance: pcoinPending,
                totalEarned: 0, totalRedeemed: 0,
                createdAt: admin.firestore.FieldValue.serverTimestamp(),
                updatedAt: admin.firestore.FieldValue.serverTimestamp(),
              });
            }
          });
          await db.collection("pcoinLedger").add({
            uid: orderData.userId, type: "pcoin_earn_pending", coins: pcoinPending,
            bookingId, bookingType: "ball_machine", turfId: orderData.turfId, turfName: orderData.turfName || "",
            note: "Ball Machine — pending, will credit after session ends",
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
          });
        }

        if (vcoinPending > 0) {
          const vcWalletKey = `${orderData.userId}_${orderData.turfId}`;
          const vcWalletRef = db.collection("vcoinWallets").doc(vcWalletKey);
          await db.runTransaction(async (txn) => {
            const snap = await txn.get(vcWalletRef);
            if (snap.exists) {
              txn.update(vcWalletRef, {
                pendingBalance: admin.firestore.FieldValue.increment(vcoinPending),
                updatedAt:      admin.firestore.FieldValue.serverTimestamp(),
              });
            } else {
              txn.set(vcWalletRef, {
                uid: orderData.userId, turfId: orderData.turfId, turfName: orderData.turfName || "",
                balance: 0, pendingBalance: vcoinPending, totalEarned: 0, totalRedeemed: 0,
                createdAt: admin.firestore.FieldValue.serverTimestamp(),
                updatedAt: admin.firestore.FieldValue.serverTimestamp(),
              });
            }
          });
          await db.collection("vcoinLedger").add({
            uid: orderData.userId, type: "vcoin_earn_pending", coins: vcoinPending,
            bookingId, bookingType: "ball_machine", turfId: orderData.turfId, turfName: orderData.turfName || "",
            note: "Ball Machine — pending, will credit after session ends",
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
          });
        }

        console.log(`🪙 BM coins pending: pcoin=${pcoinPending} vcoin=${vcoinPending} bookingId=${bookingId} - server.js:5105`);
      } catch (coinErr) {
        console.warn("BM coin pending earn failed (nonfatal): - server.js:5107", coinErr.message);
      }
    }
    // ── END COIN EARN ─────────────────────────────────────────────────────

    const dateOnly = orderData.dateString?.split(" ").slice(0, 3).join(" ") || orderData.dateString;

    sendPushToUser(orderData.userId, "🎯 Ball Machine Booked!",
      `Your ${orderData.overs}-over session at ${orderData.turfName} on ${dateOnly} from ${orderData.startTime} is confirmed.`,
      { screen: "bookings", bookingId }
    );
    if (orderData.ownerId) {
      sendPushToUser(orderData.ownerId, "🎯 New Ball Machine Booking",
        `${userName || "A user"} booked a ${orderData.overs}-over session at ${orderData.turfName} on ${dateOnly} from ${orderData.startTime}.`,
        { screen: "owner-bookings", bookingId }
      );
    }

    return res.json({ success: true, bookingId, machineIndex, pcoinPending, vcoinPending });

  } catch (err) {
    console.error("verifyballmachinepayment error: - server.js:5128", err);

    if (err.message?.startsWith("SLOT_CONFLICT") && payment_id_outer) {
      try {
        const payment = await razorpay.payments.fetch(payment_id_outer);
        if (payment.status === "captured") {
          const refund = await razorpay.payments.refund(payment_id_outer, {
            amount: payment.amount, notes: { reason: err.message }, speed: "normal",
          });
          if (order_id) {
            await db.collection("ballMachineOrders").doc(order_id).update({
              orderStatus: "refunded", paymentStatus: "refunded",
              refundId: refund.id, refundReason: err.message,
              refundedAt: admin.firestore.FieldValue.serverTimestamp(),
            }).catch(() => {});
          }
          return res.status(409).json({
            success: false, error: err.message.replace("SLOT_CONFLICT: ", ""),
            autoRefunded: true, refundId: refund.id,
            message: "This time is no longer available. Your payment has been refunded automatically. It will reflect in 5–7 business days.",
          });
        }
      } catch (refundErr) {
        console.error("BM autorefund failed: - server.js:5151", refundErr.message);
        return res.status(409).json({
          success: false, error: err.message.replace("SLOT_CONFLICT: ", ""),
          autoRefunded: false,
          message: "Slot unavailable. Refund could not be processed automatically — please contact support.",
        });
      }
    }

    try {
      if (order_id) {
        const orderDoc = await db.collection("ballMachineOrders").doc(order_id).get();
        if (orderDoc.exists && orderDoc.data().orderStatus !== "paid") {
          await db.collection("ballMachineOrders").doc(order_id).update({
            orderStatus: "failed", paymentStatus: "failed",
            failedAt: admin.firestore.FieldValue.serverTimestamp(),
          });
        }
      }
    } catch (e) { console.warn("BM failed order update: - server.js:5170", e.message); }

    return res.status(500).json({ success: false, error: err.message || "Verification failed" });
  }
}));

// =============================================================================
// ✅ CANCEL BALL MACHINE BOOKING (user-initiated)
// =============================================================================
app.post("/cancel-ballmachine-booking", cancelLimiter, async (req, res) => {
  try {
    const { bookingId, userId, reason } = req.body;
    if (!bookingId || !userId) {
      return res.status(400).json({ success: false, error: "bookingId and userId are required" });
    }

    const bookingRef = db.collection("ballMachineBookings").doc(bookingId);
    const bookingDoc = await bookingRef.get();
    if (!bookingDoc.exists) return res.status(404).json({ success: false, error: "Booking not found" });
    const booking = bookingDoc.data();

    if (booking.userId !== userId) {
      return res.status(403).json({ success: false, error: "You are not authorised to cancel this booking" });
    }
    if (booking.status === "cancelled") {
      return res.status(400).json({ success: false, error: "This booking is already cancelled" });
    }

    const bookingDate  = booking.date?.toDate ? booking.date.toDate() : new Date(booking.dateString);
    const sessionStart = new Date(bookingDate);
    sessionStart.setHours(0, 0, 0, 0);
    sessionStart.setMinutes(Number(booking.startUnit || 0));

    const cancellationWindowHours = await getCancellationWindowHours();
    if (cancellationWindowHours > 0) {
      const hoursUntil = (sessionStart.getTime() - Date.now()) / (1000 * 60 * 60);
      if (hoursUntil < cancellationWindowHours) {
        return res.status(400).json({
          success: false,
          error: `Cancellations are not allowed within ${cancellationWindowHours} hours of the session start time`,
          hoursUntilSlot: Math.round(hoursUntil * 10) / 10,
          requiredHours: cancellationWindowHours,
        });
      }
    }

    const paidAmount   = Number(booking.paidAmount || booking.price || 0);
    const paymentId    = booking.paymentId || null;
    const wasOnline    = !!paymentId;
    const refundAmount = wasOnline ? paidAmount : 0;

    await bookingRef.update({
      status:                "cancelled",
      cancelledAt:           admin.firestore.FieldValue.serverTimestamp(),
      cancelledBy:           "user",
      cancellationReason:    reason || "User requested cancellation",
      refundStatus:          wasOnline ? "pending" : "not_applicable",
      refundAmount,
      ownerSettlementStatus: "cancelled",
    });

    let refundId = null, refundNote = "no_refund";
    if (wasOnline && refundAmount > 0) {
      try {
        const refund = await razorpay.payments.refund(paymentId, {
          amount: refundAmount * 100,
          notes:  { bookingId, reason: reason || "User cancelled Ball Machine booking" },
          speed:  "normal",
        });
        refundId   = refund.id;
        refundNote = "refund_initiated";
        await bookingRef.update({
          refundId, refundStatus: "initiated",
          refundInitiated: admin.firestore.FieldValue.serverTimestamp(),
        });
           } catch (refundError) {
        const msg = errMsg(refundError);
        console.error("BM refund error: - server.js:5247", msg);
        try {
          await bookingRef.update({ refundStatus: "failed", refundError: msg });
        } catch (e) {
          console.warn("refundError save failed (nonfatal): - server.js:5251", e.message);
        }
        refundNote = "refund_failed";
      }
    }

    // ── Coin reversal (pending EARN only — packages are flat-price, no coin
    //    redemption on ball machine bookings, so there's nothing to refund back) ──
    try {
      const pcoinPending = Number(booking.pcoinPending || 0);
      const vcoinPending = Number(booking.vcoinPending || 0);

      if (pcoinPending > 0 && userId) {
        const pcWalletRef = db.collection("pcoinWallets").doc(userId);
        await db.runTransaction(async (txn) => {
          const snap = await txn.get(pcWalletRef);
          if (!snap.exists) return;
          const current = Number(snap.data().pendingBalance || 0);
          txn.update(pcWalletRef, {
            pendingBalance: Math.max(current - pcoinPending, 0),
            updatedAt:      admin.firestore.FieldValue.serverTimestamp(),
          });
        });
        await db.collection("pcoinLedger").add({
          uid: userId, type: "pcoin_earn_reversed", coins: pcoinPending, bookingId,
          bookingType: "ball_machine", turfId: booking.turfId || "", turfName: booking.turfName || "",
          note: "Ball Machine booking cancelled — pending coins reversed",
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      }

      if (vcoinPending > 0 && userId && booking.turfId) {
        const vcWalletRef = db.collection("vcoinWallets").doc(`${userId}_${booking.turfId}`);
        await db.runTransaction(async (txn) => {
          const snap = await txn.get(vcWalletRef);
          if (!snap.exists) return;
          const current = Number(snap.data().pendingBalance || 0);
          txn.update(vcWalletRef, {
            pendingBalance: Math.max(current - vcoinPending, 0),
            updatedAt:      admin.firestore.FieldValue.serverTimestamp(),
          });
        });
        await db.collection("vcoinLedger").add({
          uid: userId, type: "vcoin_earn_reversed", coins: vcoinPending, bookingId,
          bookingType: "ball_machine", turfId: booking.turfId, turfName: booking.turfName || "",
          note: "Ball Machine booking cancelled — pending coins reversed",
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      }

      if (pcoinPending > 0 || vcoinPending > 0) {
        await bookingRef.update({ pcoinPending: 0, vcoinPending: 0, coinStatus: "cancelled" }).catch(() => {});
      }
    } catch (coinErr) {
      console.warn("BM coin reversal failed (nonfatal): - server.js:5305", coinErr.message);
    }

    sendPushToUser(userId, "❌ Ball Machine Booking Cancelled",
      wasOnline && refundAmount > 0
        ? `Your Ball Machine session at ${booking.turfName} was cancelled. ₹${refundAmount} refund initiated (5–7 business days).`
        : `Your Ball Machine session at ${booking.turfName} on ${booking.dateString} has been cancelled.`,
      { screen: "bookings", bookingId }
    );
    if (booking.ownerId) {
      sendPushToUser(booking.ownerId, "🔔 Ball Machine Booking Cancelled",
        `${booking.userName || "A user"} cancelled their Ball Machine session at ${booking.turfName} on ${booking.dateString}.`,
        { screen: "owner-bookings" }
      );
    }

    return res.json({
      success: true, bookingId, refundStatus: refundNote, refundAmount, refundId,
      message: wasOnline && refundAmount > 0
        ? `Booking cancelled. ₹${refundAmount} refund has been initiated and will reflect in 5-7 business days.`
        : "Booking cancelled successfully.",
    });
  } catch (err) {
    console.error("cancelballmachinebooking error: - server.js:5328", err);
    return res.status(500).json({ success: false, error: err.message || "Cancellation failed. Please try again." });
  }
});

// =============================================================================
// ✅ OWNER/ADMIN CANCEL BALL MACHINE BOOKING
// =============================================================================
app.post("/owner-cancel-ballmachine-booking", adminActionLimiter, requireAdminOrOwner, async (req, res) => {
  try {
    const { bookingId, reason, note } = req.body;
    if (!bookingId) return res.status(400).json({ success: false, error: "bookingId is required" });
    if (!reason || !String(reason).trim()) {
      return res.status(400).json({ success: false, error: "A cancellation reason is required." });
    }

    const bookingRef = db.collection("ballMachineBookings").doc(bookingId);
    const bookingDoc = await bookingRef.get();
    if (!bookingDoc.exists) return res.status(404).json({ success: false, error: "Booking not found" });
    const booking = bookingDoc.data();

    if (req.callerRole !== "admin" && booking.ownerId !== req.callerUid) {
      return res.status(403).json({ success: false, error: "You can only cancel bookings on your own venue." });
    }
    if (booking.status === "cancelled") {
      return res.status(400).json({ success: false, error: "This booking is already cancelled." });
    }

    const paidAmount   = Number(booking.paidAmount || booking.price || 0);
    const paymentId    = booking.paymentId || null;
    const wasOnline    = !!paymentId;
    const refundAmount = wasOnline ? paidAmount : 0;

    await bookingRef.update({
      status:                "cancelled",
      cancelledAt:           admin.firestore.FieldValue.serverTimestamp(),
      cancelledBy:           req.callerRole === "admin" ? "admin" : "owner",
      cancellationReason:    String(reason).trim(),
      ownerCancelNote:       note ? String(note).trim() : "",
      refundStatus:          wasOnline ? "pending" : "not_applicable",
      refundAmount,
      ownerSettlementStatus: "cancelled",
    });

    let refundId = null, refundNote = "no_refund";
    if (wasOnline && refundAmount > 0) {
      try {
        const refund = await razorpay.payments.refund(paymentId, {
          amount: refundAmount * 100,
          notes:  { bookingId, reason: `Owner cancelled: ${reason}` },
          speed:  "normal",
        });
        refundId   = refund.id;
        refundNote = "refund_initiated";
        await bookingRef.update({
          refundId, refundStatus: "initiated",
          refundInitiated: admin.firestore.FieldValue.serverTimestamp(),
        });
            } catch (refundErr) {
        const msg = errMsg(refundErr);
        console.error("Owner BM cancel refund failed: - server.js:5388", msg);
        try {
          await bookingRef.update({ refundStatus: "failed", refundError: msg });
        } catch (e) {
          console.warn("refundError save failed (nonfatal): - server.js:5392", e.message);
        }
        refundNote = "refund_failed";
      }
    }

    try {
      const pcoinPending = Number(booking.pcoinPending || 0);
      const vcoinPending = Number(booking.vcoinPending || 0);
      const uid = booking.userId;

      if (pcoinPending > 0 && uid) {
        const pcWalletRef = db.collection("pcoinWallets").doc(uid);
        await db.runTransaction(async (txn) => {
          const snap = await txn.get(pcWalletRef);
          if (!snap.exists) return;
          const current = Number(snap.data().pendingBalance || 0);
          txn.update(pcWalletRef, {
            pendingBalance: Math.max(current - pcoinPending, 0),
            updatedAt:      admin.firestore.FieldValue.serverTimestamp(),
          });
        });
        await db.collection("pcoinLedger").add({
          uid, type: "pcoin_earn_reversed", coins: pcoinPending, bookingId,
          bookingType: "ball_machine", turfId: booking.turfId || "", turfName: booking.turfName || "",
          note: "Ball Machine booking cancelled by venue — pending coins reversed",
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      }

      if (vcoinPending > 0 && uid && booking.turfId) {
        const vcWalletRef = db.collection("vcoinWallets").doc(`${uid}_${booking.turfId}`);
        await db.runTransaction(async (txn) => {
          const snap = await txn.get(vcWalletRef);
          if (!snap.exists) return;
          const current = Number(snap.data().pendingBalance || 0);
          txn.update(vcWalletRef, {
            pendingBalance: Math.max(current - vcoinPending, 0),
            updatedAt:      admin.firestore.FieldValue.serverTimestamp(),
          });
        });
        await db.collection("vcoinLedger").add({
          uid, type: "vcoin_earn_reversed", coins: vcoinPending, bookingId,
          bookingType: "ball_machine", turfId: booking.turfId, turfName: booking.turfName || "",
          note: "Ball Machine booking cancelled by venue — pending coins reversed",
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      }

      if (pcoinPending > 0 || vcoinPending > 0) {
        await bookingRef.update({ pcoinPending: 0, vcoinPending: 0, coinStatus: "cancelled" }).catch(() => {});
      }
    } catch (coinErr) {
      console.warn("Owner BM cancel coin reversal failed (nonfatal): - server.js:5445", coinErr.message);
    }

    sendPushToUser(booking.userId, "❌ Ball Machine Booking Cancelled by Venue",
      wasOnline && refundAmount > 0
        ? `Your Ball Machine session at ${booking.turfName} on ${booking.dateString} was cancelled by the venue. Reason: ${reason}. ₹${refundAmount} refund initiated (5–7 business days).`
        : `Your Ball Machine session at ${booking.turfName} on ${booking.dateString} was cancelled by the venue. Reason: ${reason}.`,
      { screen: "bookings", bookingId }
    );

    return res.json({
      success: true, bookingId, refundStatus: refundNote, refundAmount, refundId,
      message: wasOnline && refundAmount > 0
        ? `Booking cancelled. ₹${refundAmount} refund initiated to the customer.`
        : "Booking cancelled successfully.",
    });
  } catch (err) {
    console.error("ownercancelballmachinebooking error: - server.js:5462", err);
    return res.status(500).json({ success: false, error: err.message || "Cancellation failed." });
  }
});

// =============================================================================
// 🔁 OWNER/ADMIN RESCHEDULE BALL MACHINE BOOKING
// - Duration stays fixed to the original package (keeps price intact)
// - Player just moves to a new date/time; machine bay is re-assigned to
//   whichever bay is free at the new time
// =============================================================================
app.post("/owner-reschedule-ballmachine-booking", adminActionLimiter, requireAdminOrOwner, async (req, res) => {
  try {
    const { bookingId, newDateString, newStartUnit, reason } = req.body;

    if (!bookingId) return res.status(400).json({ success: false, error: "bookingId is required" });
    if (!newDateString || !String(newDateString).trim()) {
      return res.status(400).json({ success: false, error: "newDateString is required" });
    }
    if (newStartUnit === undefined || newStartUnit === null || isNaN(Number(newStartUnit))) {
      return res.status(400).json({ success: false, error: "newStartUnit is required" });
    }

    const bookingRef = db.collection("ballMachineBookings").doc(bookingId);
    const bookingDoc = await bookingRef.get();
    if (!bookingDoc.exists) return res.status(404).json({ success: false, error: "Booking not found" });
    const booking = bookingDoc.data();

    if (req.callerRole !== "admin" && booking.ownerId !== req.callerUid) {
      return res.status(403).json({ success: false, error: "You can only reschedule bookings on your own venue." });
    }
    if (booking.status === "cancelled") {
      return res.status(400).json({ success: false, error: "Cannot reschedule a cancelled booking." });
    }

    const newDate = new Date(newDateString);
    if (isNaN(newDate.getTime())) {
      return res.status(400).json({ success: false, error: "Invalid new date." });
    }
    const newDay = new Date(newDate); newDay.setHours(0, 0, 0, 0);
    const today  = new Date(); today.setHours(0, 0, 0, 0);
    if (newDay < today) {
      return res.status(400).json({ success: false, error: "Cannot reschedule to a past date." });
    }

    const newStart = Number(newStartUnit);
    if (newStart % BALL_MACHINE_UNIT_MINUTES !== 0) {
      return res.status(400).json({ success: false, error: "Invalid start time." });
    }
    const durationMinutes = Number(booking.durationMinutes || 0);
    const newEnd = newStart + durationMinutes;

    const turfDoc = await db.collection("turfs").doc(booking.turfId).get();
    const turf    = turfDoc.exists ? turfDoc.data() : {};
    const { startMin, endMin } = getBallMachineWindow(turf);
    if (newStart < startMin || newEnd > endMin) {
      return res.status(400).json({ success: false, error: "Selected time is outside operating hours." });
    }
    const machineCount = Math.max(1, Number(turf.ballMachineCount || 1));

    await db.runTransaction(async (txn) => {
      const bookingSnap = await txn.get(
        db.collection("ballMachineBookings")
          .where("turfId", "==", booking.turfId)
          .where("dateString", "==", newDateString)
      );
      const blockSnap = await txn.get(
        db.collection("ballMachineBlocks")
          .where("turfId", "==", booking.turfId)
          .where("dateString", "==", newDateString)
      );

      const occupied = [];
      bookingSnap.docs.forEach((d) => {
        if (d.id === bookingId) return;
        const b = d.data();
        if (b.status === "cancelled") return;
        occupied.push({ machineIndex: b.machineIndex, start: b.startUnit, end: b.startUnit + b.durationMinutes });
      });
      blockSnap.docs.forEach((d) => {
        const b = d.data();
        occupied.push({
          machineIndex: b.machineIndex || "all",
          start: b.startUnit,
          end: b.startUnit + (b.durationMinutes || BALL_MACHINE_UNIT_MINUTES),
        });
      });

      const freeMachine = findFreeMachine(occupied, machineCount, newStart, newEnd);
      if (!freeMachine) {
        throw new Error("SLOT_CONFLICT: No machine free at this new time");
      }

      const parsedDate = new Date(newDateString);
      txn.update(bookingRef, {
        dateString: newDateString,
        date:       admin.firestore.Timestamp.fromDate(isNaN(parsedDate.getTime()) ? new Date() : parsedDate),
        startUnit:  newStart,
        startTime:  formatMinutes(newStart),
        endTime:    formatMinutes(newEnd),
        machineIndex: freeMachine,
        rescheduled:   true,
        rescheduleCount: admin.firestore.FieldValue.increment(1),
        rescheduleHistory: admin.firestore.FieldValue.arrayUnion({
          fromDate:      booking.dateString || "",
          fromStartTime: booking.startTime || "",
          toDate:        newDateString,
          toStartTime:   formatMinutes(newStart),
          by:            req.callerRole === "admin" ? "admin" : "owner",
          reason:        reason ? String(reason).trim() : "",
          at:            new Date().toISOString(),
        }),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    });

    sendPushToUser(booking.userId, "🔁 Ball Machine Booking Rescheduled",
      `Your Ball Machine session at ${booking.turfName} has been moved to ${newDateString}, ${formatMinutes(newStart)}.${reason ? ` Reason: ${reason}` : ""}`,
      { screen: "bookings", bookingId }
    );

    return res.json({
      success: true, bookingId, newDateString,
      newStartTime: formatMinutes(newStart), newEndTime: formatMinutes(newEnd),
      message: "Booking rescheduled successfully. The customer has been notified.",
    });
  } catch (err) {
    console.error("ownerrescheduleballmachinebooking error: - server.js:5589", err);
    if (err.message?.startsWith("SLOT_CONFLICT")) {
      return res.status(409).json({
        success: false, slotConflict: true,
        error: err.message.replace("SLOT_CONFLICT: ", ""),
      });
    }
    return res.status(500).json({ success: false, error: err.message || "Reschedule failed." });
  }
});

// =============================================================================
// 🪙 CREDIT COMPLETED BALL MACHINE COINS (cron — call alongside your existing
// /credit-completed-coins on the same schedule, with the same x-cron-secret)
// =============================================================================
app.post("/credit-completed-ballmachine-coins", async (req, res) => {
  if (!process.env.CRON_SECRET || req.headers["x-cron-secret"] !== process.env.CRON_SECRET) {
    return res.status(401).json({ success: false, error: "Unauthorized" });
  }

  try {
    const now = new Date();
    const snap = await db.collection("ballMachineBookings")
      .where("coinStatus", "==", "pending")
      .where("status", "==", "confirmed")
      .get();

    let credited = 0, skipped = 0;

    await Promise.allSettled(snap.docs.map(async (docSnap) => {
      const booking   = docSnap.data();
      const bookingId = docSnap.id;

      try {
        // 🪙 FIX: session end in India time (server runs in UTC)
        const ymd = bookingDayYMD(booking);
        if (!ymd) return;
        const sessionEnd = new Date(
          istMidnightMs(ymd) +
          (Number(booking.startUnit || 0) + Number(booking.durationMinutes || 0)) * 60 * 1000
        );

        if (sessionEnd > now) { skipped++; return; }

        // 🪙 FIX: claim it first so it can't be credited twice
        if (!(await claimCoinCredit(docSnap.ref))) return;

        const pcoinPending = Number(booking.pcoinPending || 0);
        const vcoinPending = Number(booking.vcoinPending || 0);
        const uid = booking.userId;
        if (!uid) return;

        if (pcoinPending > 0) {
          const pcWalletRef = db.collection("pcoinWallets").doc(uid);
          await db.runTransaction(async (txn) => {
            const wSnap = await txn.get(pcWalletRef);
            if (wSnap.exists) {
              const curr    = wSnap.data();
              const pending = Math.max(Number(curr.pendingBalance || 0) - pcoinPending, 0);
              txn.update(pcWalletRef, {
                balance:        admin.firestore.FieldValue.increment(pcoinPending),
                pendingBalance: pending,
                totalEarned:    admin.firestore.FieldValue.increment(pcoinPending),
                updatedAt:      admin.firestore.FieldValue.serverTimestamp(),
              });
            } else {
              txn.set(pcWalletRef, {
                uid, balance: pcoinPending, pendingBalance: 0,
                totalEarned: pcoinPending, totalRedeemed: 0,
                createdAt: admin.firestore.FieldValue.serverTimestamp(),
                updatedAt: admin.firestore.FieldValue.serverTimestamp(),
              });
            }
          });
          await db.collection("pcoinLedger").add({
            uid, type: "pcoin_earn", coins: pcoinPending, bookingId,
            bookingType: "ball_machine", turfId: booking.turfId, turfName: booking.turfName || "",
            note: "Credited after Ball Machine session completed",
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
          });
        }

        if (vcoinPending > 0 && booking.turfId) {
          const vcKey    = `${uid}_${booking.turfId}`;
          const vcWalRef = db.collection("vcoinWallets").doc(vcKey);
          await db.runTransaction(async (txn) => {
            const wSnap = await txn.get(vcWalRef);
            if (wSnap.exists) {
              const curr    = wSnap.data();
              const pending = Math.max(Number(curr.pendingBalance || 0) - vcoinPending, 0);
              txn.update(vcWalRef, {
                balance:        admin.firestore.FieldValue.increment(vcoinPending),
                pendingBalance: pending,
                totalEarned:    admin.firestore.FieldValue.increment(vcoinPending),
                updatedAt:      admin.firestore.FieldValue.serverTimestamp(),
              });
            } else {
              txn.set(vcWalRef, {
                uid, turfId: booking.turfId, turfName: booking.turfName || "",
                balance: vcoinPending, pendingBalance: 0,
                totalEarned: vcoinPending, totalRedeemed: 0,
                createdAt: admin.firestore.FieldValue.serverTimestamp(),
                updatedAt: admin.firestore.FieldValue.serverTimestamp(),
              });
            }
          });
          await db.collection("vcoinLedger").add({
            uid, type: "vcoin_earn", coins: vcoinPending, bookingId,
            bookingType: "ball_machine", turfId: booking.turfId, turfName: booking.turfName || "",
            note: "Credited after Ball Machine session completed",
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
          });
        }

        await docSnap.ref.update({
          pcoinEarned: pcoinPending, vcoinEarned: vcoinPending,
          pcoinPending: 0, vcoinPending: 0,
          coinStatus: "credited",
          coinCreditedAt: admin.firestore.FieldValue.serverTimestamp(),
        });

        if (pcoinPending > 0 || vcoinPending > 0) {
          const parts = [];
          if (pcoinPending > 0) parts.push(`${pcoinPending} PCoin`);
          if (vcoinPending > 0) parts.push(`${vcoinPending} VCoin`);
          sendPushToUser(uid, "🪙 Coins Credited!",
            `${parts.join(" + ")} added to your wallet from your ${booking.turfName} Ball Machine session.`,
            { screen: "wallet" }
          );
        }

        credited++;
        console.log(`🪙 BM coins credited: bookingId=${bookingId} pcoin=${pcoinPending} vcoin=${vcoinPending} - server.js:5721`);
      } catch (e) {
        console.warn(`BM coin credit failed for booking ${docSnap.id}: - server.js:5723`, e.message);
      }
    }));

    return res.json({
      success: true,
      message: `Ball Machine coin credit run complete. Credited: ${credited}, Skipped (future sessions): ${skipped}`,
      credited, skipped,
    });
  } catch (err) {
    console.error("creditcompletedballmachinecoins error: - server.js:5733", err);
    return res.status(500).json({ success: false, error: err.message });
  }
});



const SNOOKER_UNIT_MINUTES = 30;          // the booking grid step

// ── Club shape readers (every one survives a half-filled doc) ───────────────
function snookerGroups(turf) {
  const raw = Array.isArray(turf?.tableGroups) ? turf.tableGroups : [];
  return raw
    .map((g) => ({
      id:           String(g?.id || "").trim(),
      label:        String(g?.label || "").trim() || "Table",
      count:        Number(g?.count) || 0,
      pricePerHour: Number(g?.pricePerHour) || 0,
    }))
    .filter((g) => g.id && g.count > 0);
}

function snookerTables(turf) {
  const raw = Array.isArray(turf?.tables) ? turf.tables : [];
  const clean = raw
    .map((t, i) => ({
      id:      String(t?.id || `t${i + 1}`),
      groupId: String(t?.groupId || ""),
      name:    String(t?.name || `Table ${i + 1}`),
    }))
    .filter((t) => t.groupId);
  if (clean.length > 0) return clean;

  // Older doc with groups but no tables[] — rebuild them the same way
  // add-snooker.tsx does, so the ids match what the app already shows.
  const out = [];
  let n = 0;
  snookerGroups(turf).forEach((g) => {
    for (let i = 0; i < g.count; i++) {
      n += 1;
      out.push({ id: `t${n}`, groupId: g.id, name: `Table ${n}` });
    }
  });
  return out;
}

// Opening window in minutes on the CLUB's day. closingTime 25 = 1 AM, so the
// window simply runs past 1440 — the same trick the turf code uses.
function snookerWindow(turf) {
  const open  = Number(turf?.openingTime ?? 11);
  let   close = Number(turf?.closingTime ?? 24);
  if (!close || close <= open) close = open + 1;
  return { startMin: Math.round(open * 60), endMin: Math.round(close * 60) };
}

function snookerDurations(turf) {
  const raw = Array.isArray(turf?.durationOptions) ? turf.durationOptions : [];
  const ok  = raw.map(Number).filter((m) => m >= 30 && m <= 480);
  return ok.length > 0 ? ok : [30, 60, 90, 120];
}

// 1140 → "7:00 PM" · 1500 → "1:00 AM". Must match the app's format exactly,
// because the owner screens parse these strings back.
function snookerFmt(mins) {
  const m  = ((Math.round(mins) % 1440) + 1440) % 1440;
  let   h  = Math.floor(m / 60);
  const mm = m % 60;
  const suffix = h >= 12 ? "PM" : "AM";
  if (h > 12) h -= 12;
  if (h === 0) h = 12;
  return `${h}:${String(mm).padStart(2, "0")} ${suffix}`;
}

// ["7:00 PM - 7:30 PM", "7:30 PM - 8:00 PM"] — the shape every screen reads.
function snookerSlotStrings(startMin, durationMinutes) {
  const out = [];
  const end = startMin + durationMinutes;
  for (let t = startMin; t < end; t += SNOOKER_UNIT_MINUTES) {
    out.push(`${snookerFmt(t)} - ${snookerFmt(Math.min(t + SNOOKER_UNIT_MINUTES, end))}`);
  }
  return out;
}

// "7:30 PM" → 1170 (minutes since midnight), or null.
function snookerParseTime(s) {
  const m = String(s).trim().match(/(\d{1,2})(?::(\d{2}))?\s*(AM|PM)/i);
  if (!m) return null;
  let h = Number(m[1]);
  const mi = Number(m[2] || 0);
  const p  = m[3].toUpperCase();
  if (p === "PM" && h !== 12) h += 12;
  if (p === "AM" && h === 12) h = 0;
  return h * 60 + mi;
}

// Every minute-range a booking or block covers, on the club's day scale.
function snookerRangesOf(d, turf) {
  const { startMin, endMin } = snookerWindow(turf);
  const late = endMin > 1440;

  // Snooker bookings carry startTime + durationMinutes — use that first.
  const st   = d.startTime ? snookerParseTime(d.startTime) : null;
  const mins = Number(d.durationMinutes) || 0;
  if (st !== null && mins > 0) {
    let s = st;
    if (late && s < startMin) s += 1440;
    return [{ start: s, end: s + mins }];
  }

  // Otherwise fall back to the half-hour strings (also how blocks are stored).
  const list = Array.isArray(d.selectedSlots) && d.selectedSlots.length > 0 ? d.selectedSlots
             : Array.isArray(d.slots)         && d.slots.length > 0         ? d.slots
             : d.slotTime                                                   ? [d.slotTime]
             : [];

  const out = [];
  list.forEach((str) => {
    const parts = String(str).split(" - ");
    if (parts.length < 2) return;
    let a = snookerParseTime(parts[0]);
    let b = snookerParseTime(parts[1]);
    if (a === null || b === null) return;
    if (late && a < startMin) a += 1440;
    if (late && b <= startMin) b += 1440;
    if (b <= a) b += 1440;
    out.push({ start: a, end: b });
  });
  return out;
}

// Reads the club's day. Pass `txn` from inside a transaction so the re-check at
// verify time is atomic; leave it out for the cheap check at order time.
async function snookerOccupied(turfId, dateString, turf, txn) {
  const bookingsQ = db.collection("bookings")
    .where("turfId", "==", turfId)
    .where("dateString", "==", dateString);
  const blocksQ = db.collection("blockedSlots")
    .where("turfId", "==", turfId)
    .where("date", "==", dateString);

  const [bookSnap, blockSnap] = txn
    ? [await txn.get(bookingsQ), await txn.get(blocksQ)]
    : await Promise.all([bookingsQ.get(), blocksQ.get()]);

  const occupied = [];
  const push = (d) => {
    if (d.status === "cancelled") return;
    if (d.pending === true && !d.tableId) return;        // half-saved owner form
    const tableId = d.tableId ? String(d.tableId) : "all"; // "all" = whole club
    snookerRangesOf(d, turf).forEach((r) => occupied.push({ tableId, ...r }));
  };

  bookSnap.docs.forEach((doc) => push(doc.data()));
  blockSnap.docs.forEach((doc) => push(doc.data()));
  return occupied;
}

// The lowest-numbered free table of this group, so a club fills up in a
// predictable order. null = nothing free, which must stop the booking.
function snookerFindFreeTable(occupied, groupTables, start, end) {
  const hits = (tableId) =>
    occupied.some(
      (o) => (o.tableId === "all" || o.tableId === tableId) && start < o.end && o.start < end
    );
  return groupTables.find((t) => !hits(t.id)) || null;
}

// =============================================================================
// ✅ CREATE SNOOKER ORDER
// =============================================================================
app.post("/create-snooker-order", orderLimiter, async (req, res) => {
  try {
    const { turfId, dateString, groupId, startMinutes, durationMinutes, userId } = req.body;
    if (!turfId || !dateString || !groupId || startMinutes === undefined || startMinutes === null) {
      return res.status(400).json({ error: "turfId, dateString, groupId and startMinutes are required" });
    }

    const turfDoc = await db.collection("turfs").doc(turfId).get();
    if (!turfDoc.exists) return res.status(404).json({ error: "Club not found" });
    const turf = turfDoc.data();
    // Owners can't book their own venue ("Switch to User" side).
    if (turf.ownerId && userId && turf.ownerId === userId) {
      return res.json({ success: false, ownVenue: true, error: "This is your own venue. Owners can't book their own venue from the user side. Use Block Slots in your owner dashboard instead." });
    }
    if (turf.venueType !== "snooker") {
      return res.status(400).json({ error: "This venue is not a snooker / pool club" });
    }
    if (turf.active === false) {
      return res.status(400).json({ error: "This club is not taking bookings right now" });
    }

    const group = snookerGroups(turf).find((g) => g.id === String(groupId));
    if (!group) return res.status(400).json({ error: "Invalid table type selected" });
    if (!(group.pricePerHour > 0)) {
      return res.status(400).json({ error: "This table has no price set. Please contact the club." });
    }

    // Duration must be one the club actually offers — never trust the client.
    const duration = Number(durationMinutes);
    if (!snookerDurations(turf).includes(duration)) {
      return res.status(400).json({ error: "Invalid duration selected" });
    }

    const start = Number(startMinutes);
    if (isNaN(start) || start % SNOOKER_UNIT_MINUTES !== 0) {
      return res.status(400).json({ error: "Invalid start time" });
    }
    const end = start + duration;
    const { startMin, endMin } = snookerWindow(turf);
    if (start < startMin || end > endMin) {
      return res.status(400).json({ error: "Selected time is outside the club's hours" });
    }

    // Price comes from the club doc, never from the app.
    const price = Math.round(group.pricePerHour * (duration / 60));
    if (!(price > 0)) return res.status(400).json({ error: "Could not work out the price" });

    const groupTables = snookerTables(turf).filter((t) => t.groupId === group.id);
    if (groupTables.length === 0) {
      return res.status(400).json({ error: "This club has no tables of that type" });
    }

    const occupied = await snookerOccupied(turfId, dateString, turf, null);
    if (!snookerFindFreeTable(occupied, groupTables, start, end)) {
      return res.status(409).json({
        success: false, slotConflict: true,
        error: "All those tables are booked for that time. Please pick another slot.",
      });
    }

    const order = await razorpay.orders.create({
      amount: price * 100, currency: "INR", receipt: "snk_" + Date.now(),
    });

    await db.collection("snookerOrders").doc(order.id).set({
      turfId,
      turfName:     turf.name || "",
      turfLocation: turf.location || "",
      image:        Array.isArray(turf.images) && turf.images.length > 0 ? turf.images[0] : turf.image || "",
      ownerId:      turf.ownerId || null,
      ownerName:    turf.ownerName || "",
      mapLink:      turf.mapLink || "",
      userId:       userId || null,
      dateString,
      startMinutes: start,
      durationMinutes: duration,
      startTime:    snookerFmt(start),
      endTime:      snookerFmt(end),
      slots:        snookerSlotStrings(start, duration),
      tableGroupId:    group.id,
      tableGroupLabel: group.label,
      ratePerHour:  group.pricePerHour,
      price,
      orderId:      order.id,
      orderStatus:  "created",
      paymentStatus: "pending",
      createdAt:    admin.firestore.FieldValue.serverTimestamp(),
    });

    return res.json({
      orderId:  order.id,
      amount:   order.amount,
      currency: order.currency,
      key:      process.env.KEY_ID,
    });
  } catch (err) {
    console.error("createsnookerorder error: - server.js:5995", err);
    return res.status(500).json({ error: err.message });
  }
});

// =============================================================================
// ✅ VERIFY SNOOKER PAYMENT
// =============================================================================
app.post("/verify-snooker-payment", verifyLimiter, keepVerifyHandler("snooker", async (req, res) => {
  let order_id = null;
  let payment_id_outer = null;

  try {
    const { order_id: incomingOrderId, payment_id, signature } = req.body;
    order_id         = incomingOrderId;
    payment_id_outer = payment_id;

    if (!order_id || !payment_id || !signature) {
      return res.status(400).json({ success: false, error: "Missing fields" });
    }

    const expectedSignature = crypto
      .createHmac("sha256", process.env.KEY_SECRET)
      .update(order_id + "|" + payment_id)
      .digest("hex");
    if (expectedSignature !== signature) {
      return res.status(400).json({ success: false, error: "Invalid signature" });
    }

    const payment = await razorpay.payments.fetch(payment_id);
    if (payment.status !== "captured") {
      return res.status(400).json({ success: false, error: "Payment not captured" });
    }

    const orderRef = db.collection("snookerOrders").doc(order_id);
    let bookingId   = null;
    let orderData   = null;
    let alreadyPaid = false;
    let table       = null;

    await db.runTransaction(async (txn) => {
      const orderDoc = await txn.get(orderRef);
      if (!orderDoc.exists) throw new Error("Order not found");
      orderData = orderDoc.data();
      if (orderData.orderStatus === "paid") { alreadyPaid = true; return; }

      const turfDoc = await txn.get(db.collection("turfs").doc(orderData.turfId));
      const turf    = turfDoc.exists ? turfDoc.data() : {};

      const start = Number(orderData.startMinutes);
      const end   = start + Number(orderData.durationMinutes);

      // Re-check INSIDE the transaction — someone may have booked the last
      // table of this group while this player was on the Razorpay screen.
      const occupied    = await snookerOccupied(orderData.turfId, orderData.dateString, turf, txn);
      const groupTables = snookerTables(turf).filter((t) => t.groupId === orderData.tableGroupId);
      const free        = snookerFindFreeTable(occupied, groupTables, start, end);
      if (!free) throw new Error("SLOT_CONFLICT: No table of that type is free any more");
      table = free;

      bookingId = `${orderData.turfId}_snk_${Date.now()}`;
      const bookingRef = db.collection("bookings").doc(bookingId);
      const parsed     = new Date(orderData.dateString);
      const bookingDate = admin.firestore.Timestamp.fromDate(isNaN(parsed.getTime()) ? new Date() : parsed);

      txn.set(bookingRef, {
        // ── the same fields a turf booking has, so every owner screen works ──
        bookingType:   "full",
        paymentMode:   "full_payment",
        turfId:        orderData.turfId,
        turfName:      orderData.turfName,
        turfLocation:  orderData.turfLocation,
        image:         orderData.image,
        ownerId:       orderData.ownerId,
        ownerName:     orderData.ownerName,
        mapLink:       orderData.mapLink || "",
        userId:        orderData.userId || null,
        userName:      "",
        userPhone:     "",
        userEmail:     "",
        date:          bookingDate,
        dateString:    orderData.dateString,
        selectedSlots: orderData.slots,
        slotTime:      (orderData.slots && orderData.slots[0]) || "",
        startTime:     orderData.startTime,
        endTime:       orderData.endTime,
        paymentId:     payment_id,
        orderId:       order_id,
        totalAmount:     orderData.price,
        paidAmount:      orderData.price,
        advanceAmount:   orderData.price,
        remainingAmount: 0,
        status:              "confirmed",
        paymentStatus:       "fully_paid",
        verificationStatus:  "verified",
        ownerSettlementStatus: "pending",
        refundStatus:  "not_applicable",
        refundAmount:  0,
        cancelledAt:   null,
        cancelledBy:   null,
        cancellationReason: null,
        promoId: null, promoCode: null, discount: 0,
        originalAmount: orderData.price,
        offerId: null, offerTitle: null, offerDiscount: 0,

        // ── the club-only fields ──
        venueType:       "snooker",
        tableGroupId:    orderData.tableGroupId,
        tableGroupLabel: orderData.tableGroupLabel,
        tableId:         free.id,
        tableName:       free.name,
        durationMinutes: Number(orderData.durationMinutes),
        ratePerHour:     Number(orderData.ratePerHour || 0),

        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      });

      txn.update(orderRef, {
        orderStatus:  "paid",
        paymentId:    payment_id,
        paymentStatus: "fully_paid",
        verificationStatus: "verified",
        tableId:      free.id,
        tableName:    free.name,
        paidAt:       admin.firestore.FieldValue.serverTimestamp(),
      });
    });

    if (alreadyPaid) {
      // Razorpay retried the callback — return the booking that already exists.
      try {
        const existing = await db.collection("bookings").where("orderId", "==", order_id).limit(1).get();
        return res.json({
          success: true,
          bookingId: existing.empty ? null : existing.docs[0].id,
          tableName: existing.empty ? null : existing.docs[0].data().tableName || null,
        });
      } catch {
        return res.json({ success: true, bookingId: null });
      }
    }

    // ── Fill in who booked (outside the transaction — never blocks it) ──────
    let bookedByName = "";
    if (orderData.userId && bookingId) {
      try {
        const userDoc = await db.collection("users").doc(orderData.userId).get();
        if (userDoc.exists) {
          const u = userDoc.data();
          bookedByName = u.name || "";
          db.collection("bookings").doc(bookingId).update({
            userName:  u.name  || "",
            userPhone: u.phone || "",
            userEmail: u.email || "",
          }).catch((e) => console.warn("snooker name update failed: - server.js:6149", e.message));
        }
      } catch (e) {
        console.warn("snooker user fetch failed: - server.js:6152", e.message);
      }
    }

    // ── Tell both sides, the same way the turf flow does ───────────────────
    // Without this the club owner only learns a table was booked if he happens
    // to have the app open. Fire-and-forget: sendPushToUser swallows its own
    // errors, so a missing push token can never fail a paid booking.
    if (bookingId) {
      const when   = `${orderData.startTime} – ${orderData.endTime}`;
      const dayTxt = String(orderData.dateString || "").split(" ").slice(0, 3).join(" ");
      const tbl    = table
        ? `${table.name}${orderData.tableGroupLabel ? ` (${orderData.tableGroupLabel})` : ""}`
        : "your table";

      sendPushToUser(
        orderData.userId,
        "🎱 Table booked!",
        `${tbl} at ${orderData.turfName} on ${dayTxt}, ${when}.`,
        { screen: "bookings", bookingId },
      );

      if (orderData.ownerId) {
        sendPushToUser(
          orderData.ownerId,
          "🎱 New table booking",
          `${bookedByName || "A customer"} booked ${tbl} on ${dayTxt}, ${when}.`,
          { screen: "owner-bookings", bookingId },
        );
      }
    }

    return res.json({
      success: true,
      bookingId,
      tableName: table ? table.name : null,
      tableId:   table ? table.id : null,
    });
  } catch (err) {
    console.error("verifysnookerpayment error: - server.js:6191", err);

    // The last table went while the player was paying. Money was captured, so
    // refund it straight away rather than leaving them to chase support —
    // same behaviour as the turf flow, and the app already understands
    // autoRefunded.
    if (String(err.message || "").startsWith("SLOT_CONFLICT") && payment_id_outer) {
      try {
        const payment = await razorpay.payments.fetch(payment_id_outer);
        const refund  = await razorpay.payments.refund(payment_id_outer, {
          amount: payment.amount, notes: { reason: err.message }, speed: "normal",
        });
        if (order_id) {
          await db.collection("snookerOrders").doc(order_id).update({
            orderStatus: "refunded", paymentStatus: "refunded",
            refundId: refund.id, refundReason: err.message,
            refundedAt: admin.firestore.FieldValue.serverTimestamp(),
          }).catch(() => {});
        }
        return res.status(409).json({
          success: false,
          error: err.message.replace("SLOT_CONFLICT: ", ""),
          autoRefunded: true,
          refundId: refund.id,
          refundAmount: Math.round(payment.amount / 100),
          message: "That table was taken a moment before your payment went through. Your payment has been refunded automatically — it will reflect in 5–7 business days.",
        });
      } catch (refundErr) {
        console.error("snooker autorefund failed: - server.js:6219", refundErr);
        return res.status(409).json({
          success: false,
          error: err.message.replace("SLOT_CONFLICT: ", ""),
          autoRefunded: false,
          message: "That table is no longer available and the refund could not be started automatically. Please contact support with your payment ID.",
        });
      }
    }

    return res.status(500).json({ success: false, error: err.message });
  }
}));
  // ✅ HEALTH CHECK
  // =======================================================
  app.get("/", (req, res) => res.send("Bookora server running ✅"));

  // =======================================================
  // ❌ GLOBAL ERROR HANDLER
  // =======================================================
  // =====================================================================
  // 🏟️ TURF REQUESTS — push notifications (Add a Turf / admin Turf Requests)
  // Must stay AFTER `const app = express()` and `const db = ...`.
  // =====================================================================
const turfRequestLimiter = rateLimit({
  windowMs: 10 * 60 * 1000, max: 20,
  standardHeaders: true, legacyHeaders: false, handler: rateLimitHandler,
});
 
async function verifyCaller(req) {
  const token = (req.headers["authorization"] || "").replace("Bearer ", "").trim();
  if (!token) return null;
  try { return await admin.auth().verifyIdToken(token); } catch { return null; }
}
 
// ── New request → notify all admins ──────────────────────────────────
app.post("/turf-request/notify-new", turfRequestLimiter, async (req, res) => {
  try {
    const decoded = await verifyCaller(req);
    if (!decoded) return res.status(401).json({ success: false, error: "Invalid or missing token" });
 
    const requestId = String(req.body.requestId || "").trim();
    if (!requestId) return res.status(400).json({ success: false, error: "requestId required" });
 
    const ref  = db.collection("turfRequests").doc(requestId);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ success: false, error: "Request not found" });
    const r = snap.data();
 
    // Only the person who submitted it can trigger this, and only once
    if (r.submittedBy && r.submittedBy !== decoded.uid) {
      return res.status(403).json({ success: false, error: "Not your request" });
    }
    if (r.adminNotified) return res.json({ success: true, skipped: true });
 
    const admins = await db.collection("users").where("role", "==", "admin").get();
    const who    = r.submittedAs === "player" ? "added by a player" : "from the owner";
    const where  = [r.area, r.city].filter(Boolean).join(", ");
    const photos = Array.isArray(r.images) ? r.images.length : 0;
 
    await Promise.all(admins.docs.map((d) =>
      sendPushToUser(
        d.id,
        "🏟️ New turf request",
        `${r.turfName}${where ? " · " + where : ""} — ${who}${photos ? ` · ${photos} photo${photos > 1 ? "s" : ""}` : ""}`,
        { screen: "admin-turf-requests", requestId },
      )
    ));
 
    await ref.update({ adminNotified: true });
    return res.json({ success: true, notified: admins.size });
  } catch (err) {
    console.error("turfrequest notifynew error: - server.js:6291", err);
    return res.status(500).json({ success: false, error: err.message });
  }
});
 
// ── Approved / rejected → notify the player who added it ─────────────
app.post("/turf-request/notify-result", turfRequestLimiter, async (req, res) => {
  try {
    const decoded = await verifyCaller(req);
    if (!decoded) return res.status(401).json({ success: false, error: "Invalid or missing token" });
 
    const caller = await db.collection("users").doc(decoded.uid).get();
    if (!caller.exists || caller.data().role !== "admin") {
      return res.status(403).json({ success: false, error: "Admin only" });
    }
 
    const requestId = String(req.body.requestId || "").trim();
    const ref  = db.collection("turfRequests").doc(requestId);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ success: false, error: "Request not found" });
    const r = snap.data();
 
    if (!r.submittedBy) return res.json({ success: true, skipped: "no user to notify" });
    if (r.status !== "approved" && r.status !== "rejected") {
      return res.status(400).json({ success: false, error: "Request is still pending" });
    }
    if (r.resultNotified === r.status) return res.json({ success: true, skipped: true });
 
    if (r.status === "approved") {
      await sendPushToUser(
        r.submittedBy,
        "🎉 Your turf is live on PlayOn!",
        `Thanks for adding ${r.turfName}. Players near you can now find it and book.`,
        { screen: "turf", turfId: r.turfId || "" },
      );
    } else {
      await sendPushToUser(
        r.submittedBy,
        "Turf not added",
        `We couldn't add ${r.turfName}${r.rejectReason ? `: ${r.rejectReason}` : "."}`,
        { screen: "home" },
      );
    }
 
    await ref.update({ resultNotified: r.status });
    return res.json({ success: true });
  } catch (err) {
    console.error("turfrequest notifyresult error: - server.js:6338", err);
    return res.status(500).json({ success: false, error: err.message });
  }
});


// =============================================================================
// 🏏 APL — PLAYER REGISTRATION (order → verify → refund)
// -----------------------------------------------------------------------------
// WHERE TO PASTE: at the END of server.js, right BEFORE the global error
// handler  →  app.use((err, req, res, next) => { ... })
//
// Uses what your file already has: db, razorpay, admin, crypto, errMsg(),
// sendPushToUser(), orderLimiter, verifyLimiter, adminActionLimiter,
// refundStatusLimiter, requireAuth, requireAdminOrOwner.
//
// -----------------------------------------------------------------------------
// FIRESTORE DOC YOU CREATE BY HAND (once), in the Firebase console:
//
//   appConfig / apl-2026
//   {
//     leagueId:        "apl-2026",
//     leagueName:      "Amravati Premier League",
//     season:          "Season 1",
//     ownerId:         "<your own uid>",     // later: the league owner's uid
//     fee:             500,                  // what the player registration costs
//     gatewayCharge:   15,                   // added on top, so ₹500 reaches you
//     commission:      0,                    // PlayOn's cut — 0 for APL
//     registrationOpen:true,
//     lastDate:        "2026-12-10",         // YYYY-MM-DD, last day to register
//     auctionDate:     "",                   // fill when decided
//     leagueDates:     "18, 19 & 20 December 2026",
//     venue:           "LV Turf, Chitra",
//     nextRegNo:       1                     // counter — do not edit by hand later
//   }
//
// TESTING: set fee to 1, register from your own phone, then refund it from the
// admin screen. Once the whole loop works, set fee back to 500.
// =============================================================================

const APL_PENDING = "pendingAplOrders";
const APL_REGS    = "aplRegistrations";

// Only these values are ever accepted from the app
const APL_ROLES    = ["Batsman", "Bowler", "All-rounder", "Wicketkeeper"];
const APL_BATTING  = ["Right hand", "Left hand"];
const APL_BOWLING  = ["Fast", "Medium pace", "Spin", "I do not bowl"];
const APL_SIZES    = ["S", "M", "L", "XL", "XXL"];

// Player code — deliberately random, so nobody can tell how many have registered.
// 0/O and 1/I are left out: they get misread when someone shares the pass.
const APL_CODE_CHARS = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

function aplRandomCode(len = 5) {
  let out = "";
  for (let i = 0; i < len; i++) {
    out += APL_CODE_CHARS[Math.floor(Math.random() * APL_CODE_CHARS.length)];
  }
  return out;
}

async function aplUniqueRegNo(leagueId, prefix) {
  for (let i = 0; i < 6; i++) {
    const code = `${prefix}-${aplRandomCode()}`;
    const taken = await db.collection(APL_REGS)
      .where("leagueId", "==", leagueId)
      .where("regNo", "==", code)
      .limit(1).get();
    if (taken.empty) return code;
  }
  // 6 tries all clashed (practically impossible) — make it longer rather than fail
  return `${prefix}-${aplRandomCode(7)}`;
}

function aplClean(v, max) {
  return String(v == null ? "" : v).trim().slice(0, max);
}

function aplDigits(v) {
  return String(v == null ? "" : v).replace(/\D/g, "");
}

// "2026-12-10" → true if that day is already over (IST)
function aplDatePassed(yyyymmdd) {
  if (!yyyymmdd) return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(yyyymmdd).trim());
  if (!m) return false;
  // end of that day in IST = 18:29:59 UTC
  const endOfDayUtc = Date.UTC(+m[1], +m[2] - 1, +m[3], 18, 29, 59);
  return Date.now() > endOfDayUtc;
}

async function aplLoadConfig(leagueId) {
  const snap = await db.collection("appConfig").doc(leagueId).get();
  if (!snap.exists) return null;
  const c = snap.data() || {};
  return {
    leagueId,
    leagueName:       c.leagueName || "League",
    season:           c.season || "",
    ownerId:          c.ownerId || null,
    fee:              Number(c.fee || 0),
    gatewayCharge:    Number(c.gatewayCharge || 0),
    commission:       Number(c.commission || 0),
    registrationOpen: c.registrationOpen !== false,
    lastDate:         c.lastDate || "",
    auctionDate:      c.auctionDate || "",
    leagueDates:      c.leagueDates || "",
    venue:            c.venue || "",
  };
}

// =============================================================================
// 1️⃣  CREATE ORDER  — player fills the form, taps Pay
// =============================================================================
app.post("/create-apl-order", orderLimiter, requireAuth, async (req, res) => {
  try {
    const uid      = req.callerUid;
    const leagueId = aplClean(req.body.leagueId, 60) || "apl-2026";

    const cfg = await aplLoadConfig(leagueId);
    if (!cfg) {
      return res.status(404).json({ success: false, error: "This league is not set up yet." });
    }
    if (!cfg.registrationOpen) {
      return res.status(400).json({ success: false, error: "Registration for this league is closed." });
    }
    if (aplDatePassed(cfg.lastDate)) {
      return res.status(400).json({ success: false, error: "The last date for registration has passed." });
    }
    if (cfg.fee <= 0) {
      return res.status(400).json({ success: false, error: "Registration fee is not set. Contact support." });
    }

    // ── the form ───────────────────────────────────────────────────────────
    const name      = aplClean(req.body.name, 60);
    const mobile    = aplDigits(req.body.mobile).slice(-10);
    const age       = Number(req.body.age || 0);
    const area      = aplClean(req.body.area, 60);
    const role      = aplClean(req.body.role, 20);
    const batting   = aplClean(req.body.battingHand, 20);
    const bowling   = aplClean(req.body.bowlingStyle, 20);
    const size      = aplClean(req.body.jerseySize, 4);
    const jName     = aplClean(req.body.jerseyName, 14).toUpperCase();
    const jNo       = aplClean(req.body.jerseyNo, 3);
    const photoUrl  = aplClean(req.body.photoUrl, 400);
    const experience= aplClean(req.body.experience, 120);
    const instagram = aplClean(req.body.instagram, 40);
    const emergency = aplDigits(req.body.emergencyContact).slice(-10);

    if (name.length < 2)                 return res.status(400).json({ success: false, error: "Enter your full name." });
    if (mobile.length !== 10)            return res.status(400).json({ success: false, error: "Enter a valid 10-digit mobile number." });
    if (!age || age < 10 || age > 70)    return res.status(400).json({ success: false, error: "Enter a valid age." });
    if (!area)                           return res.status(400).json({ success: false, error: "Enter your area." });
    if (!APL_ROLES.includes(role))       return res.status(400).json({ success: false, error: "Choose your playing role." });
    if (!APL_BATTING.includes(batting))  return res.status(400).json({ success: false, error: "Choose your batting hand." });
    if (!APL_BOWLING.includes(bowling))  return res.status(400).json({ success: false, error: "Choose your bowling style." });
    if (!APL_SIZES.includes(size))       return res.status(400).json({ success: false, error: "Choose your jersey size." });
    if (!/^https?:\/\//i.test(photoUrl)) return res.status(400).json({ success: false, error: "Upload your photo first." });

    // ── already registered? ────────────────────────────────────────────────
    // One registration per account per league: the doc id makes it impossible
    // to have two.
    const regId   = `${leagueId}_${uid}`;
    const already = await db.collection(APL_REGS).doc(regId).get();
    if (already.exists && already.data().paymentStatus === "paid") {
      return res.status(400).json({
        success: false,
        alreadyRegistered: true,
        registrationId: regId,
        error: "You are already registered for this league.",
      });
    }

    // Same mobile from a second account — blocked too
    const dupe = await db.collection(APL_REGS)
      .where("leagueId", "==", leagueId)
      .where("mobile", "==", mobile)
      .limit(2).get();
    const dupePaid = dupe.docs.find((d) => d.id !== regId && d.data().paymentStatus === "paid");
    if (dupePaid) {
      return res.status(400).json({
        success: false,
        error: "This mobile number is already registered for this league.",
      });
    }

    // ── money: player pays fee + gateway charge, you receive the fee ───────
    const total = cfg.fee + cfg.gatewayCharge;

    const order = await razorpay.orders.create({
      amount:   Math.round(total * 100),
      currency: "INR",
      receipt:  `apl_${Date.now()}`,
      notes:    { uid, leagueId, type: "apl_registration", mobile },
    });

    await db.collection(APL_PENDING).doc(order.id).set({
      uid, leagueId,
      name, mobile, age, area,
      role, battingHand: batting, bowlingStyle: bowling,
      jerseySize: size, jerseyName: jName, jerseyNo: jNo,
      photoUrl, experience, instagram, emergencyContact: emergency,
      fee:           cfg.fee,
      gatewayCharge: cfg.gatewayCharge,
      commission:    cfg.commission,
      amount:        total,
      leagueName:    cfg.leagueName,
      expiresAt:     new Date(Date.now() + 30 * 60 * 1000).toISOString(),
      createdAt:     admin.firestore.FieldValue.serverTimestamp(),
    });

    return res.json({
      orderId:  order.id,
      amount:   order.amount,
      currency: order.currency,
      key:      process.env.KEY_ID,
      fee:      cfg.fee,
      gatewayCharge: cfg.gatewayCharge,
    });
  } catch (err) {
    console.error("createaplorder error: - server.js:6559", errMsg(err));
    return res.status(500).json({ success: false, error: errMsg(err) || "Could not start the payment." });
  }
});

// =============================================================================
// 2️⃣  VERIFY PAYMENT  — money received, write the registration
// =============================================================================
app.post("/verify-apl-payment", verifyLimiter, async (req, res) => {
  try {
    const { order_id, payment_id, signature } = req.body;
    if (!order_id || !payment_id || !signature) {
      return res.status(400).json({ success: false, error: "Missing payment fields." });
    }

    // Signature
    const expected = crypto
      .createHmac("sha256", process.env.KEY_SECRET)
      .update(`${order_id}|${payment_id}`)
      .digest("hex");
    if (expected !== signature) {
      return res.status(400).json({ success: false, error: "Invalid payment signature." });
    }

    // Really captured at Razorpay?
    const payment = await razorpay.payments.fetch(payment_id);
    if (payment.status !== "captured") {
      return res.status(400).json({ success: false, error: "Payment not captured." });
    }

    const pendingRef  = db.collection(APL_PENDING).doc(order_id);
    const pendingSnap = await pendingRef.get();

    // Already processed (double verify call / retry) → say yes, don't charge twice
    if (!pendingSnap.exists) {
      const done = await db.collection(APL_REGS).where("orderId", "==", order_id).limit(1).get();
      if (!done.empty) {
        const d = done.docs[0];
        return res.json({ success: true, alreadyDone: true, registrationId: d.id, regNo: d.data().regNo });
      }
      return res.status(404).json({ success: false, error: "Order not found or already used." });
    }

    const p     = pendingSnap.data();
    const regId = `${p.leagueId}_${p.uid}`;
    const regRef = db.collection(APL_REGS).doc(regId);

    // Idempotency
    const existing = await regRef.get();
    if (existing.exists && existing.data().paymentStatus === "paid") {
      await pendingRef.delete().catch(() => {});
      return res.json({ success: true, alreadyDone: true, registrationId: regId, regNo: existing.data().regNo });
    }

    // Race guard: someone else paid with the same mobile while this one was paying
    const dupe = await db.collection(APL_REGS)
      .where("leagueId", "==", p.leagueId)
      .where("mobile", "==", p.mobile)
      .limit(2).get();
    const dupePaid = dupe.docs.find((d) => d.id !== regId && d.data().paymentStatus === "paid");
    if (dupePaid) {
      let autoRefunded = false;
      try {
        await razorpay.payments.refund(payment_id, {
          amount: Math.round(Number(p.fee) * 100),
          notes:  { reason: "Duplicate registration — same mobile already registered", leagueId: p.leagueId },
          speed:  "normal",
        });
        autoRefunded = true;
      } catch (e) {
        console.error("APL duplicate autorefund failed: - server.js:6629", errMsg(e));
      }
      await pendingRef.delete().catch(() => {});
      return res.status(409).json({
        success: false,
        autoRefunded,
        error: autoRefunded
          ? "This mobile number was already registered. Your ₹" + p.fee + " has been refunded."
          : "This mobile number is already registered. Contact support for the refund.",
      });
    }

    // Registration number — one counter per league, taken inside a transaction
       // Serial = your private count (admin only). regNo = what the player sees.
    const cfgRef = db.collection("appConfig").doc(p.leagueId);
    let serial = 0;
    let prefix = "APL";
    try {
      const out = await db.runTransaction(async (tx) => {
        const snap = await tx.get(cfgRef);
        const data = snap.exists ? snap.data() : {};
        const next = Number(data.nextRegNo || 1);
        tx.update(cfgRef, { nextRegNo: next + 1 });
        return { next, prefix: String(data.codePrefix || "APL").toUpperCase().slice(0, 6) };
      });
      serial = out.next;
      prefix = out.prefix;
    } catch (e) {
      console.warn("APL counter failed, falling back to count: - server.js:6657", errMsg(e));
      const c = await db.collection(APL_REGS).where("leagueId", "==", p.leagueId).count().get();
      serial = (c.data().count || 0) + 1;
    }
    const regNo = await aplUniqueRegNo(p.leagueId, prefix);

    await regRef.set({
      leagueId:   p.leagueId,
      leagueName: p.leagueName || "",
      uid:        p.uid,
      regNo,
      serial,

      name: p.name, mobile: p.mobile, age: p.age, area: p.area,
      role: p.role, battingHand: p.battingHand, bowlingStyle: p.bowlingStyle,
      jerseySize: p.jerseySize, jerseyName: p.jerseyName, jerseyNo: p.jerseyNo,
      photoUrl: p.photoUrl, experience: p.experience || "",
      instagram: p.instagram || "", emergencyContact: p.emergencyContact || "",

      // money
      fee:           Number(p.fee),
      gatewayCharge: Number(p.gatewayCharge),
      amountPaid:    Number(p.amount),
      commission:    Number(p.commission || 0),
      paymentStatus: "paid",
      paymentId:     payment_id,
      orderId:       order_id,
      paymentMethod: payment.method || "",
      paidAt:        admin.firestore.FieldValue.serverTimestamp(),

      // auction
      status:    "pool",          // pool | sold | unsold | refunded | withdrawn
      teamId:    null,
      teamName:  null,
      soldPrice: null,

      // refund
      refundStatus: "none",       // none | processing | initiated | processed | failed
      refundId:     null,
      refundAmount: 0,

      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    }, { merge: true });

    await pendingRef.delete().catch(() => {});

    sendPushToUser(p.uid, "🏏 You are in the auction!",
      `${regNo} — your ${p.leagueName || "league"} registration is confirmed.`,
      { screen: "apl" }
    );

    return res.json({ success: true, registrationId: regId, regNo });
  } catch (err) {
    console.error("verifyaplpayment error: - server.js:6710", errMsg(err));
    return res.status(500).json({ success: false, error: errMsg(err) || "Could not confirm the payment." });
  }
});

// =============================================================================
// 3️⃣  REFUND  — admin only. Sends the registration fee back to the player.
// -----------------------------------------------------------------------------
// Three locks, because a double refund cannot be undone:
//   a) Firestore transaction flips refundStatus → "processing"; a second
//      click finds it already processing and is turned away.
//   b) Razorpay is asked whether this payment already has a refund.
//   c) Only the fee (₹500) goes back — the gateway charge is never returned
//      by Razorpay, so we never promise it.
// =============================================================================
app.post("/refund-apl-registration", adminActionLimiter, requireAdminOrOwner, async (req, res) => {
  if (req.callerRole !== "admin") {
    return res.status(403).json({ success: false, error: "Admins only." });
  }
  const registrationId = aplClean(req.body.registrationId, 120);
  const reason         = aplClean(req.body.reason, 120) || "Not picked in the auction";
  if (!registrationId) {
    return res.status(400).json({ success: false, error: "registrationId required" });
  }

  const regRef = db.collection(APL_REGS).doc(registrationId);
  let reg = null;

  // ── (a) claim the refund so nobody else can start it ─────────────────────
  try {
    reg = await db.runTransaction(async (tx) => {
      const snap = await tx.get(regRef);
      if (!snap.exists) throw new Error("NOT_FOUND");
      const d = snap.data();
      if (d.paymentStatus !== "paid") throw new Error("NOT_PAID");
      if (["processing", "initiated", "processed"].includes(d.refundStatus)) throw new Error("ALREADY");
      if (!d.paymentId) throw new Error("NO_PAYMENT_ID");
      tx.update(regRef, {
        refundStatus:    "processing",
        refundStartedAt: admin.firestore.FieldValue.serverTimestamp(),
        refundBy:        req.callerUid,
        refundReason:    reason,
      });
      return d;
    });
  } catch (e) {
    const code = e.message;
    if (code === "NOT_FOUND")     return res.status(404).json({ success: false, error: "Registration not found." });
    if (code === "NOT_PAID")      return res.status(400).json({ success: false, error: "This registration was never paid." });
    if (code === "ALREADY")       return res.status(409).json({ success: false, error: "A refund for this player is already in progress or done." });
    if (code === "NO_PAYMENT_ID") return res.status(400).json({ success: false, error: "No payment id on this registration." });
    console.error("aplrefund claim error: - server.js:6758", errMsg(e));
    return res.status(500).json({ success: false, error: errMsg(e) });
  }

  const amount = Math.round(Number(reg.fee || 0) * 100);
  if (amount <= 0) {
    await regRef.update({ refundStatus: "failed", refundError: "Fee is zero" }).catch(() => {});
    return res.status(400).json({ success: false, error: "Nothing to refund — fee is zero." });
  }

  // ── (b) did Razorpay already refund this payment? ────────────────────────
  try {
    const existing = await razorpay.payments.fetchMultipleRefund(reg.paymentId);
    const items = (existing && existing.items) || [];
    if (items.length > 0) {
      const r = items[0];
      await regRef.update({
        refundStatus: r.status === "processed" ? "processed" : "initiated",
        refundId:     r.id,
        refundAmount: (r.amount || 0) / 100,
        status:       "refunded",
        refundedAt:   admin.firestore.FieldValue.serverTimestamp(),
      });
      return res.json({
        success: true, alreadyRefunded: true, refundId: r.id,
        refundAmount: (r.amount || 0) / 100,
        message: "This payment was already refunded earlier — nothing was sent twice.",
      });
    }
  } catch (e) {
    // Not fatal: the Firestore lock above is still holding.
    console.warn("aplrefund existingrefund check skipped: - server.js:6789", errMsg(e));
  }

  // ── (c) the actual refund ────────────────────────────────────────────────
  try {
    const refund = await razorpay.payments.refund(reg.paymentId, {
      amount,
      notes: { registrationId, leagueId: reg.leagueId, regNo: reg.regNo || "", reason },
      speed: "normal",
    });

    await regRef.update({
      refundStatus: refund.status === "processed" ? "processed" : "initiated",
      refundId:     refund.id,
      refundAmount: amount / 100,
      status:       "refunded",
      refundedAt:   admin.firestore.FieldValue.serverTimestamp(),
    });

    sendPushToUser(reg.uid, "💸 Refund on the way",
      `₹${amount / 100} is going back to the account you paid from. It usually takes 5–7 working days.`,
      { screen: "apl" }
    );

    return res.json({
      success: true,
      refundId: refund.id,
      refundAmount: amount / 100,
      refundStatus: refund.status,
      message: `₹${amount / 100} refund started. It reaches the player in 5–7 working days.`,
    });
  } catch (err) {
    const msg = errMsg(err);
    const lowBalance = /balance/i.test(msg);

    // Unlock so you can retry after adding balance
    await regRef.update({
      refundStatus:   "failed",
      refundError:    msg,
      refundFailedAt: admin.firestore.FieldValue.serverTimestamp(),
    }).catch(() => {});

    console.error("aplrefund error: - server.js:6831", msg);
    return res.status(400).json({
      success: false,
      lowBalance,
      error: lowBalance
        ? "Razorpay balance is not enough for this refund. Add funds in the Razorpay dashboard and try again — nothing was sent."
        : msg,
    });
  }
});

// =============================================================================
// 4️⃣  REFUND STATUS  — the player's tracker and the admin screen read this
// =============================================================================
app.get("/apl-refund-status/:registrationId", refundStatusLimiter, async (req, res) => {
  try {
    const { registrationId } = req.params;
    const uid = String(req.query.uid || "").trim();
    if (!registrationId || !uid) {
      return res.status(400).json({ success: false, error: "registrationId and uid required" });
    }

    const snap = await db.collection(APL_REGS).doc(registrationId).get();
    if (!snap.exists) return res.status(404).json({ success: false, error: "Registration not found" });
    const reg = snap.data();
    if (reg.uid !== uid) return res.status(403).json({ success: false, error: "Unauthorised" });

    if (reg.refundId && reg.paymentId) {
      try {
        const refund = await razorpay.payments.fetchRefund(reg.paymentId, reg.refundId);
        // keep Firestore in step with Razorpay
        if (refund.status && refund.status !== reg.refundStatus) {
          await snap.ref.update({ refundStatus: refund.status }).catch(() => {});
        }
        return res.json({
          success: true, refundId: refund.id, refundStatus: refund.status,
          refundAmount: (refund.amount || 0) / 100,
        });
      } catch (e) { /* fall through to stored values */ }
    }

    return res.json({
      success: true,
      refundId:     reg.refundId || null,
      refundStatus: reg.refundStatus || "none",
      refundAmount: reg.refundAmount || 0,
    });
  } catch (err) {
    console.error("aplrefundstatus error: - server.js:6879", errMsg(err));
    return res.status(500).json({ success: false, error: errMsg(err) });
  }
});

  // =======================================================
  // 💸 RETRY ONE REFUND  (owner / admin)
  // =======================================================
  // Body: { bookingId, dryRun? }
  //
  // dryRun: true moves no money and reports what Razorpay says about the
  // payment — use it to find out WHY a refund is not going through. The same
  // reason is also stored on the booking as refundError.
  app.post("/retry-refund", adminActionLimiter, requireAdminOrOwner, async (req, res) => {
    try {
      const { bookingId, dryRun } = req.body;
      if (!bookingId) return res.status(400).json({ success: false, error: "bookingId is required" });

      const bookingRef = db.collection("bookings").doc(bookingId);
      const snap = await bookingRef.get();
      if (!snap.exists) return res.status(404).json({ success: false, error: "Booking not found" });
      const booking = snap.data();

      if (req.callerRole !== "admin" && booking.ownerId !== req.callerUid) {
        return res.status(403).json({ success: false, error: "You can only retry refunds on your own turfs." });
      }
      if (booking.status !== "cancelled") {
        return res.status(400).json({ success: false, error: "This booking is not cancelled, so there is nothing to refund." });
      }

      const r = await sendRefund({
        bookingRef:   dryRun ? null : bookingRef,
        bookingId,
        paymentId:    booking.paymentId || null,
        amountRupees: Number(booking.refundAmount || booking.paidAmount || booking.advanceAmount || 0),
        reason:       `Refund retry: ${booking.cancellationReason || "cancelled by venue"}`,
        dryRun:       !!dryRun,
      });

      return res.json({
        success:  r.ok,
        dryRun:   !!dryRun,
        bookingId,
        state:    r.state,
        refundId: r.refundId || null,
        amount:   r.amount ?? null,
        error:    r.error || null,
        detail:   r.detail || null,
        paymentStatus: r.paymentStatus || null,
        // What the booking said before this call — useful when a refund has
        // been failing quietly for a while.
        storedRefundStatus: booking.refundStatus || null,
        storedRefundError:  booking.refundError || null,
        storedAttempts:     Number(booking.refundAttempts || 0),
      });
    } catch (err) {
      console.error("retryrefund error - server.js", errMsg(err));
      return res.status(500).json({ success: false, error: errMsg(err) });
    }
  });

  // =======================================================
  // 🔁 CRON — RETRY REFUNDS THAT DIDN'T GO THROUGH
  // =======================================================
  // Auth: x-cron-secret. Runs on the same timer as the coin credit at the
  // bottom of this file, so a refund that failed for want of balance goes out
  // on its own as soon as the account has funds — nobody sends it by hand.
  app.post("/retry-failed-refunds", async (req, res) => {
    if (!process.env.CRON_SECRET || req.headers["x-cron-secret"] !== process.env.CRON_SECRET) {
      return res.status(401).json({ success: false, error: "Unauthorized" });
    }
    try {
      // Deliberately one field in the query: a single-field "in" needs no
      // composite index, and status is cheap to check here.
      const snap = await db.collection("bookings")
        .where("refundStatus", "in", ["failed", "pending"])
        .limit(60)
        .get();

      let sent = 0, reconciled = 0, stillFailing = 0, skipped = 0;
      const reasons = [];

      for (const d of snap.docs) {
        const b = d.data();
        if (b.status !== "cancelled") { skipped++; continue; }
        if (Number(b.refundAttempts || 0) >= REFUND_MAX_ATTEMPTS) { skipped++; continue; }

        const r = await sendRefund({
          bookingRef:   d.ref,
          bookingId:    d.id,
          paymentId:    b.paymentId || null,
          amountRupees: Number(b.refundAmount || b.paidAmount || b.advanceAmount || 0),
          reason:       `Auto retry: ${b.cancellationReason || "cancelled"}`,
        });

        if (r.state === "initiated") sent++;
        else if (r.state === "already_refunded") reconciled++;
        else {
          stillFailing++;
          if (r.error && !reasons.includes(r.error)) reasons.push(r.error);
        }
      }

      return res.json({
        success: true, checked: snap.size, sent, reconciled, stillFailing, skipped, reasons,
        message: `Refund retry — ${sent} sent, ${reconciled} already done, ${stillFailing} still failing, ${skipped} skipped.`,
      });
    } catch (err) {
      console.error("retryfailedrefunds error - server.js", errMsg(err));
      return res.status(500).json({ success: false, error: errMsg(err) });
    }
  });


  // =======================================================
  // 🛟 PAYMENT SAFETY NET — booking even if the app closes
  // =======================================================
  // Problem this solves: a booking used to be written ONLY when the app called
  // /verify-payment (or the snooker / gym / ball machine version) after the
  // Razorpay sheet closed. If the player killed the app, lost network, or the
  // phone closed the app while paying, that call never came: money captured,
  // order stuck at "created", no booking.
  //
  // Now the server finishes the order itself, two ways:
  //  1. /razorpay-webhook — Razorpay tells us "payment.captured" directly.
  //  2. reconcilePayments() — every 15 min, looks at orders from the last 24 h
  //     that are still "created"/"failed", asks Razorpay if they were paid, and
  //     finishes them.
  // Both run the SAME verify handlers the app uses (kept in VERIFY_HANDLERS),
  // so a booking is written exactly as before and never twice: every handler
  // checks orderStatus === "paid" inside its transaction.
  // If the slot was taken meanwhile, or the date has already passed, or the
  // order can't be booked, the player is refunded through sendRefund(), which
  // never refunds the same payment twice.

  const ORDER_TYPES = {
    turf:        { collection: "orders",            bookingCollection: "bookings",            hasDate: true },
    snooker:     { collection: "snookerOrders",     bookingCollection: "bookings",            hasDate: true },
    gym:         { collection: "gymOrders",         bookingCollection: "memberships",         hasDate: false },
    ballmachine: { collection: "ballMachineOrders", bookingCollection: "ballMachineBookings", hasDate: true },
  };

  const finalizeBusy = new Set();   // order ids being finished right now

  // Run a verify handler from inside the server (no HTTP, no rate limit).
  // The signature is made with our own KEY_SECRET, exactly like Razorpay's.
  async function runVerifyHandler(type, orderId, paymentId) {
    const handler = VERIFY_HANDLERS[type];
    if (!handler) throw new Error(`No verify handler for ${type}`);
    const signature = crypto.createHmac("sha256", process.env.KEY_SECRET)
      .update(orderId + "|" + paymentId).digest("hex");
    return new Promise((resolve, reject) => {
      const res = {
        statusCode: 200,
        status(code) { this.statusCode = code; return this; },
        json(body) { resolve({ status: this.statusCode, body: body || {} }); return this; },
        send(body) { resolve({ status: this.statusCode, body: { raw: body } }); return this; },
        set() { return this; }, setHeader() { return this; },
      };
      const req = {
        body: { order_id: orderId, payment_id: paymentId, signature },
        headers: {}, query: {}, params: {}, ip: "127.0.0.1", internalPaymentSafetyNet: true,
      };
      const timer = setTimeout(() => reject(new Error("verify handler timed out")), 90 * 1000);
      const done = res.json.bind(res);
      res.json = (body) => { clearTimeout(timer); return done(body); };
      Promise.resolve(handler(req, res)).catch((e) => { clearTimeout(timer); reject(e); });
    });
  }

  // "Tue Dec 15 2026" or "2026-12-15" → "2026-12-15" (null if unreadable)
  function orderDayKey(dateString) {
    if (!dateString) return null;
    const s = String(dateString).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
    const d = new Date(s);
    if (isNaN(d.getTime())) return null;
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }
  function todayKeyIST() {
    return new Date(Date.now() + 330 * 60 * 1000).toISOString().slice(0, 10);
  }

  async function findOrderType(orderId) {
    for (const [type, cfg] of Object.entries(ORDER_TYPES)) {
      const snap = await db.collection(cfg.collection).doc(orderId).get();
      if (snap.exists) return { type, cfg, ref: snap.ref, data: snap.data() };
    }
    return null;
  }

  async function bookingExistsFor(cfg, orderId) {
    const snap = await db.collection(cfg.bookingCollection).where("orderId", "==", orderId).limit(1).get();
    return snap.empty ? null : snap.docs[0].id;
  }

  // Finish one paid order. source: "webhook" | "reconcile" | "manual".
  // allowRefund: if it can't be booked, give the money back.
  async function finalizePaidOrder(orderId, paymentId, { source, allowRefund = true, dryRun = false } = {}) {
    if (finalizeBusy.has(orderId)) return { orderId, state: "busy" };
    finalizeBusy.add(orderId);
    const stamp = () => admin.firestore.FieldValue.serverTimestamp();
    try {
      const found = await findOrderType(orderId);
      if (!found) return { orderId, state: "not_our_order" };
      const { type, cfg, ref, data } = found;

      const existing = await bookingExistsFor(cfg, orderId);
      if (data.orderStatus === "paid" || existing) {
        return { orderId, type, state: "already_booked", bookingId: existing || data.bookingId || data.membershipId || null };
      }
      if (data.orderStatus === "refunded" || data.paymentStatus === "refunded") {
        return { orderId, type, state: "already_refunded" };
      }

      const payment = await razorpay.payments.fetch(paymentId);
      if (payment.order_id !== orderId) return { orderId, type, state: "payment_order_mismatch" };
      if (payment.status !== "captured") return { orderId, type, state: `payment_${payment.status}` };
      if (Number(payment.amount_refunded || 0) > 0) return { orderId, type, state: "already_refunded_at_razorpay" };

      // Slot day already gone → never create a booking in the past.
      const dayKey  = cfg.hasDate ? orderDayKey(data.dateString) : null;
      const dayGone = cfg.hasDate && dayKey && dayKey < todayKeyIST();

      if (!dayGone) {
        if (dryRun) return { orderId, type, state: "would_book", paymentId, amount: payment.amount / 100, userId: data.userId || null, dateString: data.dateString || null };
        const r = await runVerifyHandler(type, orderId, paymentId);
        if (r.body && r.body.success) {
          await ref.update({ finalizedBy: source, finalizedAt: stamp() }).catch(() => {});
          console.log(`🛟 ${type} order ${orderId} booked by ${source} - server.js`);
          return { orderId, type, state: "booked", bookingId: r.body.bookingId || r.body.membershipId || null };
        }
        if (r.body && r.body.autoRefunded === true) {
          console.log(`🛟 ${type} order ${orderId} slot taken, auto-refunded (${source}) - server.js`);
          return { orderId, type, state: "refunded_slot_taken" };
        }
        // Could not book. Fall through to refund (only once the order is old
        // enough that the app is surely not still finishing it).
        console.warn(`🛟 ${type} order ${orderId} could not be booked (${source}): ${r.body?.error || r.status} - server.js`);
        if (!allowRefund) return { orderId, type, state: "not_booked", error: r.body?.error || null };
      }

      // Re-check: the handler may have booked it after all.
      const late = await bookingExistsFor(cfg, orderId);
      if (late) return { orderId, type, state: "already_booked", bookingId: late };

      const reason = dayGone ? "Slot date passed before booking was confirmed" : "Booking could not be confirmed after payment";
      if (dryRun) return { orderId, type, state: "would_refund", reason, paymentId, amount: payment.amount / 100, userId: data.userId || null, dateString: data.dateString || null };

      const rf = await sendRefund({
        bookingRef: ref, bookingId: orderId, paymentId,
        amountRupees: Number(payment.amount || 0) / 100, reason,
      });
      if (rf.ok) {
        await ref.update({
          orderStatus: "refunded", paymentStatus: "refunded", paymentId,
          refundReason: reason, finalizedBy: source, finalizedAt: stamp(),
        }).catch(() => {});
        if (data.userId) {
          sendPushToUser(data.userId, "💸 Payment refunded",
            `We could not confirm your booking${data.turfName ? ` at ${data.turfName}` : data.gymName ? ` at ${data.gymName}` : ""}, so your ₹${Number(payment.amount || 0) / 100} is being refunded. It will reach you in 5–7 business days.`,
            { screen: "bookings" });
        }
      } else {
        await ref.update({ paymentId, safetyNetStatus: "needs_review", safetyNetError: rf.error || rf.state, finalizedAt: stamp() }).catch(() => {});
      }
      console.log(`🛟 ${type} order ${orderId} refund (${source}): ${rf.state} - server.js`);
      return { orderId, type, state: rf.ok ? "refunded" : "refund_failed", reason, refund: rf.state, error: rf.error || null };
    } catch (e) {
      console.warn(`🛟 finalize ${orderId} failed (${source}): ${errMsg(e)} - server.js`);
      return { orderId, state: "error", error: errMsg(e) };
    } finally {
      finalizeBusy.delete(orderId);
    }
  }

  // ── 1. Razorpay webhook ─────────────────────────────────
  // Razorpay Dashboard → Settings → Webhooks → Add:
  //   URL:    https://<server>/razorpay-webhook
  //   Secret: same value as RAZORPAY_WEBHOOK_SECRET on Render
  //   Event:  payment.captured
  app.post("/razorpay-webhook", async (req, res) => {
    const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
    if (!secret) {
      console.warn("⚠️ RAZORPAY_WEBHOOK_SECRET is not set  webhook ignored - server.js");
      return res.status(503).json({ ok: false });
    }
    const got = String(req.headers["x-razorpay-signature"] || "");
    const expected = crypto.createHmac("sha256", secret).update(req.rawBody || "").digest("hex");
    const ok = got.length === expected.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(expected));
    if (!ok) return res.status(400).json({ ok: false, error: "Invalid signature" });

    const event   = req.body?.event;
    const payment = req.body?.payload?.payment?.entity;
    res.json({ ok: true });   // answer fast; Razorpay only waits a few seconds

    if (event !== "payment.captured" || !payment?.order_id || !payment?.id) return;
    // Give the app ~20 s to finish the normal way first. If the app already
    // booked it, finalizePaidOrder sees "already_booked" and does nothing.
    setTimeout(() => {
      finalizePaidOrder(payment.order_id, payment.id, { source: "webhook", allowRefund: false })
        .then((r) => console.log(`🛟 webhook ${payment.order_id}: ${r.state} - server.js`))
        .catch(() => {});
    }, 20 * 1000);
  });

  // ── 2. Reconcile stuck orders ───────────────────────────
  // Looks at orders created in the last `hours` hours (default 24) that are
  // still "created" or "failed" and at least 10 minutes old.
  async function reconcilePayments({ hours = 24, dryRun = false, limit = 150 } = {}) {
    const since  = admin.firestore.Timestamp.fromMillis(Date.now() - hours * 3600 * 1000);
    const minAge = Date.now() - 10 * 60 * 1000;
    const results = [];
    let checked = 0;

    for (const [type, cfg] of Object.entries(ORDER_TYPES)) {
      const snap = await db.collection(cfg.collection).where("createdAt", ">=", since).get();
      for (const doc of snap.docs) {
        if (checked >= limit) break;
        const o = doc.data();
        if (!["created", "failed"].includes(o.orderStatus)) continue;
        if (o.safetyNetStatus === "no_payment" || o.safetyNetStatus === "needs_review") continue;
        const created = o.createdAt?.toMillis?.() || 0;
        if (!created || created > minAge) continue;
        checked++;

        try {
          const pays = await razorpay.orders.fetchPayments(doc.id);
          const cap  = (pays?.items || []).find((p) => p.status === "captured");
          if (!cap) {
            // Nothing paid. After 2 h stop asking Razorpay about it. A late
            // payment still arrives through the webhook.
            if (!dryRun && created < Date.now() - 2 * 3600 * 1000) {
              await doc.ref.update({ safetyNetStatus: "no_payment" }).catch(() => {});
            }
            continue;
          }
          // Refund only if the order is 30+ min old (app surely gave up by then).
          const oldEnough = created < Date.now() - 30 * 60 * 1000;
          results.push(await finalizePaidOrder(doc.id, cap.id, { source: dryRun ? "manual" : "reconcile", allowRefund: oldEnough, dryRun }));
        } catch (e) {
          results.push({ orderId: doc.id, type, state: "error", error: errMsg(e) });
        }
      }
    }
    return { checked, results };
  }

  // Manual run (also lets you look back further, e.g. ?hours=720&dryRun=1).
  // Auth: x-cron-secret header.
  app.post("/reconcile-payments", async (req, res) => {
    if (!process.env.CRON_SECRET || req.headers["x-cron-secret"] !== process.env.CRON_SECRET) {
      return res.status(403).json({ success: false, error: "Forbidden" });
    }
    try {
      const hours  = Math.min(Math.max(Number(req.query.hours || req.body?.hours || 24), 1), 24 * 60);
      const dryRun = String(req.query.dryRun ?? req.body?.dryRun ?? "") === "1" || req.body?.dryRun === true;
      const out = await reconcilePayments({ hours, dryRun, limit: 500 });
      return res.json({ success: true, hours, dryRun, ...out });
    } catch (e) {
      return res.status(500).json({ success: false, error: errMsg(e) });
    }
  });

  let reconcileBusy = false;
  async function runReconcile() {
    if (reconcileBusy) return;
    reconcileBusy = true;
    try {
      const { checked, results } = await reconcilePayments();
      const acted = results.filter((r) => !["already_booked", "busy"].includes(r.state));
      if (acted.length) console.log(`🛟 reconcile: checked ${checked}`, JSON.stringify(acted), "- server.js");
    } catch (e) {
      console.warn("🛟 reconcile run failed: - server.js", errMsg(e));
    } finally {
      reconcileBusy = false;
    }
  }

  app.use((err, req, res, next) => {
    console.error("Global Error: - server.js:6885", err);
    res.status(500).json({ success: false, error: "Internal server error" });
  });

  // =======================================================
  // 🚀 START
  // =======================================================
  const PORT = process.env.PORT || 5000;
  app.listen(PORT, () => {
    console.log(`Server running on ${PORT} ✅ - server.js:6894`);

    // 🛟 Payment safety net: finish paid orders the app never confirmed.
    setTimeout(runReconcile, 45 * 1000);
    setInterval(runReconcile, 15 * 60 * 1000);

    // 🪙 Coins are credited by the server itself — every 15 min while awake,
    // and ~30s after it wakes up. The outside cron only has to keep it awake.
    if (!process.env.CRON_SECRET) {
      console.warn("⚠️ CRON_SECRET is not set  coin credit will NOT run. Add it in your server's environment variables. - server.js:6899");
      return;
    }
    let coinRunBusy = false;
    const runCoinCredit = async () => {
      if (coinRunBusy) return;
      coinRunBusy = true;
      try {
        for (const path of ["/credit-completed-coins", "/credit-completed-ballmachine-coins", "/retry-failed-refunds"]) {
          const r = await fetch(`http://127.0.0.1:${PORT}${path}`, {
            method: "POST",
            headers: { "x-cron-secret": process.env.CRON_SECRET },
          });
          const body = await r.json().catch(() => ({}));
          console.log(`🪙 ${path} → ${r.status} ${body.message || body.error || ""} - server.js:6913`);
        }
      } catch (e) {
        console.warn("🪙 Coin credit run failed: - server.js:6916", e.message);
      } finally {
        coinRunBusy = false;
      }
    };
    setTimeout(runCoinCredit, 30 * 1000);
    setInterval(runCoinCredit, 15 * 60 * 1000);
  });
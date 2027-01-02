require("dotenv").config();

// Validate required environment variables before starting
const requiredEnvVars = [
  "MONGO_URI",
  "JWT_SECRET",
];

const missingVars = requiredEnvVars.filter(
  (v) => !process.env[v] || process.env[v].trim() === ""
);

if (missingVars.length > 0) {
  console.error(
    "FATAL: Missing required environment variables: " +
      missingVars.join(", ")
  );
  process.exit(1);
}

// Warn about recommended but optional variables
if (!process.env.PAYSTACK_SECRET_KEY) {
  console.warn(
    "WARNING: PAYSTACK_SECRET_KEY not set. Payment features will not work."
  );
}

require("./jobs/subscriptionJob");
require("./jobs/payoutJob");
require("./jobs/trendingJob");
require("./jobs/recommendationBatchJob");
require("./jobs/notificationJob");
const mediaServer =
  require("./streaming/mediaServer");
const { startStaleSweep } = require("./streaming/staleSweep");
startStaleSweep();
const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const mongoose = require("mongoose");

const connectDB = require("./config/db");
const { startPaymentFulfillmentJob, stopPaymentFulfillmentJob } = require("./jobs/paymentFulfillmentJob");

// Rate limiting middleware
const {
  authLimiter,
  paymentLimiter,
  apiLimiter,
} = require("./middleware/rateLimitMiddleware");

const authRoutes = require("./routes/authRoutes");
const mediaRoutes = require("./routes/mediaRoutes");
const homeRoutes = require("./routes/homeRoutes");
const historyRoutes = require("./routes/historyRoutes");
const subscriptionRoutes = require("./routes/subscriptionRoutes");
const adminRoutes = require("./routes/adminRoutes");
const analyticsRoutes = require("./routes/analyticsRoutes");
const favoriteRoutes = require("./routes/favoriteRoutes");
const followRoutes = require("./routes/followRoutes");const app = express();
const watchRoutes = require("./routes/watchRoutes");
const creatorRoutes = require("./routes/creatorRoutes");
const creatorContentRoutes = require("./routes/creatorContentRoutes");
const engagementRoutes = require("./routes/engagementRoutes");
const walletRoutes = require("./routes/walletRoutes");
const subscriptionPlanRoutes = require("./routes/subscriptionRoutes");
const paymentRoutes = require("./routes/paymentRoutes");
const creatorStudioRoutes = require("./routes/creatorStudioRoutes");
const uploadRoutes = require("./routes/uploadRoutes");
const recommendationRoutes = require("./routes/recommendationRoutes");
const creatorUploadRoutes = require("./routes/creatorUploadRoutes");
const liveRoutes = require("./routes/liveRoutes");
const liveChatRoutes = require("./routes/liveChatRoutes");
const donationRoutes = require("./routes/donationRoutes");
const seedGifts = require("./utils/seedGifts");
const coinRoutes = require("./routes/coinRoutes");
const giftRoutes = require("./routes/giftRoutes");
const userCoinWalletRoutes = require("./routes/userCoinWalletRoutes");
const rewardRoutes = require("./routes/rewardRoutes");
const referralRoutes = require("./routes/referralRoutes");
const leaderboardRoutes = require("./routes/leaderboardRoutes");
const notificationRoutes = require("./routes/notificationRoutes");
const aiRecommendationRoutes = require("./routes/aiRecommendationRoutes");
const creatorAnalyticsRoutes = require("./routes/creatorAnalyticsRoutes");
const businessRoutes = require("./routes/businessRoutes");
const kpiRoutes = require("./routes/kpiRoutes");
const recommendationV2Routes = require("./routes/recommendationV2Routes");
const liveStreamRoutes = require("./routes/liveStreamRoutes");
const path = require("path");
seedGifts();
const databaseReady = connectDB();
mediaServer.run();

// CORS configuration - environment driven allowlist
const allowedOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(",").map((o) => o.trim())
  : [];

const corsOptions = {
  origin: function (origin, callback) {
    // Allow requests with no origin (mobile apps, curl, etc.)
    if (!origin) return callback(null, true);

    // In development, allow localhost
    if (process.env.NODE_ENV !== "production") {
      if (
        origin.startsWith("http://localhost") ||
        origin.startsWith("http://127.0.0.1") ||
        origin.startsWith("http://192.168.")
      ) {
        return callback(null, true);
      }
    }

    // Check allowlist
    if (allowedOrigins.length > 0 && allowedOrigins.includes(origin)) {
      return callback(null, true);
    }

    // In production, deny any origin that is not allowlisted
    if (process.env.NODE_ENV === "production") {
      return callback(new Error("CORS not allowed"));
    }

    // Development fallback
    callback(null, true);
  },
  credentials: true,
};

app.use(cors(corsOptions));
// Security headers
app.use(
  helmet({
    contentSecurityPolicy: false, // API-only, no browser CSP needed
    crossOriginEmbedderPolicy: false, // Allow media embeds
    crossOriginResourcePolicy: { policy: "cross-origin" }, // Allow cross-origin media
  })
);
// Skip express.json() for webhook route (needs raw body for signature verification)
app.use((req, res, next) => {
  if (
    req.path === "/api/payments/webhook" ||
    req.path === "/webhook"
  ) {
    next();
  } else {
    express.json()(req, res, next);
  }
});

// Apply rate limiting to sensitive routes
app.use("/api/auth", authLimiter);
app.use("/api/payments", paymentLimiter);
// Phase 30.3: live polling endpoints carry their own dedicated limiter
// (livePollLimiter on the route). Exempt them from the shared 100/15min
// apiLimiter so studio polling can never exhaust the global API budget.
// Phase 30.6: same for explicit creator-action endpoints (liveActionLimiter
// on the route) so End Live can never 429 after a long broadcast. NOTE:
// inside app.use("/api") Express strips the mount point, so req.path is
// "/live-streams/..." (no "/api" prefix) — match originalUrl too so the
// exemption actually fires (previously the "/api/..." prefixes never matched).
const LIVE_EXEMPT_PREFIXES = [
  "/live-streams/mine",
  "/live-streams/status/",
  "/live-streams/mobile-signal/",
  "/live-streams/ingest/",
  "/live-streams/start/",
  "/live-streams/end/",
];
app.use("/api", (req, res, next) => {
  try {
    const paths = [req.path, req.originalUrl ? req.originalUrl.split("?")[0] : ""];
    if (paths.some((p) => p && LIVE_EXEMPT_PREFIXES.some((pre) =>
      pre.endsWith("/") ? (p === pre.slice(0, -1) || p.startsWith(pre) || p.startsWith(`/api${pre}`)) : (p === pre || p.startsWith(`${pre}/`) || p === `/api${pre}` || p.startsWith(`/api${pre}/`))
    ))) {
      return next();
    }
    // Exact create/schedule/patch roots have no trailing id segment.
    if (paths.some((p) => p === "/live-streams" || p === "/api/live-streams" ||
      p === "/live-streams/schedule" || p === "/api/live-streams/schedule" ||
      (p.startsWith("/live-streams/") && /^\/live-streams\/[^/]+$/.test(p)) ||
      (p.startsWith("/api/live-streams/") && /^\/api\/live-streams\/[^/]+$/.test(p)))) {
      const method = String(req.method || "").toUpperCase();
      // Only exempt the write/action verbs; public GET discovery keeps shared budget.
      if (method === "POST" || method === "PUT" || method === "PATCH") return next();
    }
  } catch (_err) { /* fall through to shared limiter */ }
  return apiLimiter(req, res, next);
});

app.use("/api/auth", authRoutes);
app.use("/api/studio", creatorStudioRoutes);
app.use("/api/media", mediaRoutes);
app.use("/api/home", homeRoutes);
app.use("/api/history", historyRoutes);
app.use("/api/subscriptions", subscriptionRoutes);
app.use("/api/subscription-plans", subscriptionRoutes);
app.use("/api/wallet", walletRoutes);
app.use("/api/engagement", engagementRoutes);
app.use("/api/admin", adminRoutes);
const reportRoutes = require("./routes/reportRoutes");
app.use("/api/reports", reportRoutes);
app.use("/api/analytics", analyticsRoutes);
app.use("/api/favorites", favoriteRoutes);
app.use("/api/follows", followRoutes);
app.use("/api/watch",watchRoutes);
app.use("/api/creators", creatorRoutes);
app.use("/api/creators", creatorContentRoutes);
app.use("/api/recommendations", recommendationRoutes);
app.use("/api/payments", paymentRoutes);
app.use("/api/upload", uploadRoutes);
app.use("/api/creator", creatorUploadRoutes);
app.use("/api/live-streams", liveStreamRoutes);
app.use("/api/live", liveRoutes);
app.use("/api/live-chat", liveChatRoutes);
app.use("/api/donations", donationRoutes);
app.use("/api/coins", coinRoutes);
app.use("/api/rewards", rewardRoutes);
app.use("/api/gifts", giftRoutes);
app.use("/api/coin-wallet", userCoinWalletRoutes);
app.use("/api/referrals", referralRoutes);
app.use("/api/leaderboards", leaderboardRoutes);
app.use("/api/notifications", notificationRoutes);
app.use("/api/ai", aiRecommendationRoutes);
app.use("/api/creator-analytics", creatorAnalyticsRoutes);
app.use("/api/business", businessRoutes);
app.use("/api/kpi", kpiRoutes);
app.use("/api/recommendations-v2", recommendationV2Routes);
app.get("/health", (req, res) => {
  const databaseStates = {
    0: "disconnected",
    1: "connected",
    2: "connecting",
    3: "disconnecting",
  };
  const readyState =
    mongoose.connection.readyState;

  res.json({
    status: "ok",
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    database: {
      readyState,
      state:
        databaseStates[readyState] ||
        "unknown",
    },
  });
});

app.get("/", (req, res) => {
  res.json({
    message: "Media Streaming API Running",
  });
});
/* Phase 31.1: serve HLS from the CANONICAL media root (same dir the packager
 * writes) on the main API too, so viewers can fetch playlists/segments via
 * the LAN IP even if they hit the API port. Correct content types + CORS.
 * Keys are never exposed — only m3u8/TS bytes. */
const LIVE_MEDIA_ROOT = process.env.MEDIA_ROOT || path.join(__dirname, "../media");
app.use("/live", (req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});
app.use(
  "/live",
  express.static(path.join(LIVE_MEDIA_ROOT, "live"), {
    fallthrough: true,
    setHeaders(res, filePath) {
      if (filePath.endsWith(".m3u8")) {
        res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
        res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      } else if (filePath.endsWith(".ts")) {
        res.setHeader("Content-Type", "video/mp2t");
        res.setHeader("Cache-Control", "public, max-age=60");
      }
    },
  })
);
app.use(
  "/media",
  express.static(
    path.join(
      __dirname,
      "../media"
    )
  )
);
app.use((err, req, res, next) => {
  console.error(err);

  res.status(err.status || 500).json({
    success: false,
    message:
      err.message ||
      "Internal Server Error",
  });
});

const PORT = process.env.PORT || 5000;

const http =
  require("http");

const {
  initializeSocket,
} = require("./socket");

const server =
  http.createServer(app);

initializeSocket(server);

databaseReady
  .then(() => {
    startPaymentFulfillmentJob();
    server.listen(
      PORT,
      () => {
        console.log(
          `Server running on ${PORT}`
        );
      }
    );
  })
  .catch((error) => {
    console.error("Server startup blocked by database verification:", error);
    process.exit(1);
  });

// Graceful shutdown
function shutdown(signal) {
  stopPaymentFulfillmentJob();
  console.log(
    `${signal} received. Shutting down gracefully...`
  );

  server.close(() => {
    console.log("HTTP server closed");

    // Mongoose 8: close() returns a promise (callback form throws).
    mongoose.connection
      .close()
      .then(() => {
        console.log(
          "MongoDB connection closed"
        );
        process.exit(0);
      })
      .catch((err) => {
        console.error(
          "Error closing MongoDB connection:",
          err
        );
        process.exit(1);
      });

    // Force exit after 10 seconds
    setTimeout(() => {
      console.error(
        "Forced shutdown after timeout"
      );
      process.exit(1);
    }, 10000);
  });
}

process.on("SIGTERM", () =>
  shutdown("SIGTERM")
);

process.on("SIGINT", () =>
  shutdown("SIGINT")
);

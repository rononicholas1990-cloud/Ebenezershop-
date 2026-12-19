"use strict";

const crypto = require("crypto");
const path = require("path");
const express = require("express");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");

require("dotenv").config();

const app = express();

const PORT = process.env.PORT || 3000;

const API_BASE = (
  process.env.ZETUPAY_API_BASE ||
  "https://pay.zetupay.co.ke/api/v1"
).replace(/\/+$/, "");

const SECRET = process.env.ZETUPAY_SECRET_KEY;

const WEBHOOK_SECRET =
  process.env.ZETUPAY_WEBHOOK_SECRET_KEY || SECRET;

app.disable("x-powered-by");

app.use(helmet({
  contentSecurityPolicy: false
}));

app.use(express.static(path.join(__dirname, "public")));

// Kenyan phone number normalization
function normalizeKenyanPhone(input) {
  const digits = String(input || "").replace(/\D/g, "");

  if (digits.length === 12 && digits.startsWith("254")) {
    return digits;
  }

  if (
    digits.length === 10 &&
    (digits.startsWith("07") || digits.startsWith("01"))
  ) {
    return "254" + digits.slice(1);
  }

  if (
    digits.length === 9 &&
    (digits.startsWith("7") || digits.startsWith("1"))
  ) {
    return "254" + digits;
  }

  return null;
}

// Webhook signature comparison
function safeEqualHex(a, b) {
  if (
    typeof a !== "string" ||
    typeof b !== "string" ||
    a.length !== b.length
  ) {
    return false;
  }

  try {
    return crypto.timingSafeEqual(
      Buffer.from(a, "hex"),
      Buffer.from(b, "hex")
    );
  } catch {
    return false;
  }
}

// ZetuPay webhook
app.post(
  "/api/webhooks/zetupay",
  express.raw({
    type: "application/json",
    limit: "256kb"
  }),
  (req, res) => {
    if (!WEBHOOK_SECRET) {
      return res.sendStatus(503);
    }

    const header =
      req.get("x-zetupay-signature") || "";

    const parts = Object.fromEntries(
      header.split(",").map(part => {
        const index = part.indexOf("=");

        return index < 0
          ? [part.trim(), ""]
          : [
              part.slice(0, index).trim(),
              part.slice(index + 1).trim()
            ];
      })
    );

    const timestamp = Number(parts.t);
    const signature = parts.v1 || "";

    const fresh =
      Number.isFinite(timestamp) &&
      Math.abs(Date.now() / 1000 - timestamp) < 300;

    const expected = crypto
      .createHmac("sha256", WEBHOOK_SECRET)
      .update(
        `${parts.t}.${req.body.toString("utf8")}`
      )
      .digest("hex");

    if (!fresh || !safeEqualHex(signature, expected)) {
      console.warn("Invalid ZetuPay webhook signature");
      return res.sendStatus(401);
    }

    let event;

    try {
      event = JSON.parse(req.body.toString("utf8"));
    } catch {
      return res.sendStatus(400);
    }

    console.log("Verified ZetuPay webhook:", {
      event: event.event,
      reference: event.reference,
      status: event.status,
      amount: event.amount
    });

    return res.status(200).send("OK");
  }
);

// Parse normal JSON requests
app.use(express.json({
  limit: "32kb"
}));

// Health check
app.get("/healthz", (req, res) => {
  res.json({ ok: true });
});

// Limit repeated payment attempts
const paymentLimiter = rateLimit({
  windowMs: 60000,
  limit: 5,
  standardHeaders: "draft-7",
  legacyHeaders: false
});

// Initiate STK Push
app.post(
  "/api/mpesa/stk-push",
  paymentLimiter,
  async (req, res) => {
    try {
      if (!SECRET) {
        return res.status(500).json({
          success: false,
          message: "ZetuPay secret key is missing."
        });
      }

      const phoneNumber =
        normalizeKenyanPhone(req.body?.phone);

      const amount = Number(req.body?.amount);

      if (!phoneNumber) {
        return res.status(400).json({
          success: false,
          message: "Enter a valid Kenyan phone number."
        });
      }

      if (
        !Number.isInteger(amount) ||
        amount < 1 ||
        amount > 250000
      ) {
        return res.status(400).json({
          success: false,
          message: "Enter a valid amount."
        });
      }

      const reference =
        "WEB-" +
        crypto.randomUUID().replace(/-/g, "").slice(0, 20);

      const controller = new AbortController();

      const timeout = setTimeout(
        () => controller.abort(),
        20000
      );

      let response;

      try {
        response = await fetch(
          `${API_BASE}/payment/stk-push`,
          {
            method: "POST",
            signal: controller.signal,
            headers: {
              Authorization: `Bearer ${SECRET}`,
              "Content-Type": "application/json",
              "Idempotency-Key": reference
            },
            body: JSON.stringify({
              amount,
              phoneNumber,
              reference
            })
          }
        );
      } finally {
        clearTimeout(timeout);
      }

      const result = await response.json().catch(() => ({}));

      if (
        !response.ok ||
        result.success !== true ||
        !result.data?.paymentKey
      ) {
        console.error(
          "ZetuPay rejection:",
          response.status,
          result
        );

        return res.status(response.status || 502).json({
          success: false,
          message:
            result.message ||
            "ZetuPay rejected the STK Push request."
        });
      }

      const payment = result.data;

      return res.status(202).json({
        success: true,
        reference: payment.reference || reference,
        paymentKey: payment.paymentKey,
        status: payment.status || "processing",
        amount: payment.amount,
        message:
          result.message ||
          "Check your phone for the M-Pesa prompt."
      });

    } catch (error) {
      console.error(
        "STK Push error:",
        error.name,
        error.message
      );

      return res.status(502).json({
        success: false,
        message:
          error.name === "AbortError"
            ? "Payment provider timed out. Check transaction status before retrying."
            : "Unable to contact payment provider."
      });
    }
  }
);

// Verify payment
app.get(
  "/api/mpesa/verify/:paymentKey",
  async (req, res) => {
    try {
      if (!SECRET) {
        return res.status(500).json({
          success: false,
          message: "Payment API key is missing."
        });
      }

      const paymentKey =
        String(req.params.paymentKey || "").trim();

      if (!paymentKey || paymentKey.length > 250) {
        return res.status(400).json({
          success: false,
          message: "Invalid payment reference."
        });
      }

      const controller = new AbortController();

      const timeout = setTimeout(
        () => controller.abort(),
        15000
      );

      let response;

      try {
        response = await fetch(
          `${API_BASE}/payment/stk-push/${encodeURIComponent(paymentKey)}`,
          {
            method: "GET",
            signal: controller.signal,
            headers: {
              Authorization: `Bearer ${SECRET}`
            }
          }
        );
      } finally {
        clearTimeout(timeout);
      }

      const result = await response.json().catch(() => ({}));

      if (!response.ok || result.success !== true || !result.data) {
        return res.status(response.status || 502).json({
          success: false,
          message:
            result.message ||
            "Unable to verify payment."
        });
      }

      const payment = result.data;

      return res.json({
        success: true,
        paymentKey: payment.paymentKey,
        reference: payment.reference,
        amount: payment.amount,
        status: payment.status,
        receiptNumber: payment.receiptNumber || null,
        resultDesc: payment.resultDesc || null
      });

    } catch (error) {
      console.error("Verification error:", error.message);

      return res.status(502).json({
        success: false,
        message: "Payment verification unavailable."
      });
    }
  }
);

// Start server
app.listen(PORT, () => {
  console.log(
    `ZetuPay checkout server running on port ${PORT}`
  );
});

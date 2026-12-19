const crypto = require("crypto");
const path = require("path");
const express = require("express");
require("dotenv").config();

const app = express();
const PORT = process.env.PORT || 3000;

const ZETUPAY_SECRET_KEY = process.env.ZETUPAY_SECRET_KEY;
const ZETUPAY_API_BASE = (
  process.env.ZETUPAY_API_BASE ||
  process.env.PROVIDER_API_BASE ||
  "https://api.zetupay.co.ke"
).replace(/\/+$/, "");
const ZETUPAY_STK_PATH = (
  process.env.ZETUPAY_STK_PATH ||
  process.env.PROVIDER_STK_PATH ||
  "/v1/charges/mobile-money"
).replace(/^\/+/, "");
const ZETUPAY_VERIFY_PATH = (
  process.env.ZETUPAY_VERIFY_PATH ||
  process.env.PROVIDER_VERIFY_PATH ||
  "/v1/transactions"
).replace(/^\/+/, "");
const ZETUPAY_AMOUNT_MODE = (
  process.env.ZETUPAY_AMOUNT_MODE ||
  process.env.PROVIDER_AMOUNT_MODE ||
  "subunits"
).toLowerCase(); // "subunits" | "kes"
const ZETUPAY_WEBHOOK_SECRET =
  process.env.ZETUPAY_WEBHOOK_SECRET ||
  process.env.PROVIDER_WEBHOOK_SECRET ||
  "";
const FALLBACK_CHECKOUT_EMAIL = (process.env.FALLBACK_CHECKOUT_EMAIL || "").trim();

app.use(
  express.json({
    limit: "256kb",
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  })
);

app.use(express.static(path.join(__dirname, "public")));

const transactions = new Map();

function normalizeKenyanPhone(rawPhone) {
  const digits = String(rawPhone || "").replace(/\D/g, "");
  if (digits.startsWith("254") && digits.length === 12) return `+${digits}`;
  if ((digits.startsWith("07") || digits.startsWith("01")) && digits.length === 10) {
    return `+254${digits.slice(1)}`;
  }
  if ((digits.startsWith("7") || digits.startsWith("1")) && digits.length === 9) {
    return `+254${digits}`;
  }
  return null;
}

function normalizeStatus(rawStatus) {
  const s = String(rawStatus || "").toLowerCase();
  if (["success", "succeeded", "paid", "completed", "approved"].includes(s)) {
    return "success";
  }
  if (["failed", "declined", "cancelled", "canceled", "reversed"].includes(s)) {
    return "failed";
  }
  return "pending";
}

function verifyWebhookSignature(req) {
  if (!ZETUPAY_WEBHOOK_SECRET) return true; // Only allow unsigned when explicitly unset
  const rawSig =
    req.headers["x-zetupay-signature"] ||
    req.headers["x-webhook-signature"] ||
    req.headers["x-signature"];
  if (!req.rawBody || !rawSig) return false;

  const cleaned = String(rawSig).replace(/^sha256=/i, "").trim();
  const expectedHex = crypto
    .createHmac("sha256", ZETUPAY_WEBHOOK_SECRET)
    .update(req.rawBody)
    .digest("hex");
  const expectedB64 = crypto
    .createHmac("sha256", ZETUPAY_WEBHOOK_SECRET)
    .update(req.rawBody)
    .digest("base64");

  const sigBuf = Buffer.from(cleaned, "utf8");
  for (const exp of [expectedHex, expectedB64]) {
    const expBuf = Buffer.from(exp, "utf8");
    if (sigBuf.length === expBuf.length && crypto.timingSafeEqual(sigBuf, expBuf)) {
      return true;
    }
  }
  return false;
}

app.get("/healthz", (_req, res) => {
  res.status(200).json({ ok: true });
});

app.post("/api/mpesa/stk-push", async (req, res) => {
  try {
    if (!ZETUPAY_SECRET_KEY) {
      return res.status(500).json({
        success: false,
        message: "ZETUPAY_SECRET_KEY is not configured on the server.",
      });
    }

    const phone = normalizeKenyanPhone(req.body?.phone);
    if (!phone) {
      return res.status(400).json({
        success: false,
        message: "Please enter a valid Kenyan number (e.g. 0712345678 or 0112345678).",
      });
    }

    const amountKes = Number(req.body?.amount);
    if (!Number.isFinite(amountKes) || amountKes < 1) {
      return res.status(400).json({
        success: false,
        message: "Please enter a valid amount in KES (at least 1).",
      });
    }

    const rawEmail = req.body?.email ? String(req.body.email).trim() : "";
    const email =
      rawEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)
        ? rawEmail
        : FALLBACK_CHECKOUT_EMAIL;

    if (!email) {
      return res.status(400).json({
        success: false,
        message: "A valid email address is required to complete checkout.",
      });
    }

    const amountPayload =
      ZETUPAY_AMOUNT_MODE === "kes"
        ? amountKes
        : Math.round(amountKes * 100);

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);

    const response = await fetch(`${ZETUPAY_API_BASE}/${ZETUPAY_STK_PATH}`, {
      method: "POST",
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${ZETUPAY_SECRET_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        email,
        amount: amountPayload,
        currency: "KES",
        phone,
        phone_number: phone,
        provider: "mpesa",
      }),
    }).finally(() => clearTimeout(timeout));

    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.status === false) {
      return res.status(response.status || 400).json({
        success: false,
        message: data.message || "ZetuPay rejected the M-Pesa STK push request.",
      });
    }

    const reference = String(
      data.data?.reference || data.reference || data.id || `tx_${Date.now()}`
    );
    const status = normalizeStatus(data.data?.status || data.status || "pending");
    const message =
      data.data?.display_text ||
      data.message ||
      "Check your phone and enter your M-Pesa PIN.";

    transactions.set(reference, {
      reference,
      amount: amountKes,
      status,
      updatedAt: new Date().toISOString(),
    });

    return res.json({ success: true, reference, status, message });
  } catch (err) {
    console.error("STK Push error:", err?.name || err);
    return res.status(500).json({
      success: false,
      message: "Server error while triggering M-Pesa prompt.",
    });
  }
});

app.get("/api/mpesa/verify/:reference", async (req, res) => {
  try {
    const reference = String(req.params.reference || "").trim();
    if (!reference) {
      return res.status(400).json({ success: false, message: "Missing reference." });
    }

    const cached = transactions.get(reference);
    if (!ZETUPAY_SECRET_KEY) {
      return res.status(500).json({
        success: false,
        message: "ZETUPAY_SECRET_KEY is not configured on the server.",
      });
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);

    const response = await fetch(
      `${ZETUPAY_API_BASE}/${ZETUPAY_VERIFY_PATH}/${encodeURIComponent(reference)}`,
      {
        signal: controller.signal,
        headers: { Authorization: `Bearer ${ZETUPAY_SECRET_KEY}` },
      }
    ).finally(() => clearTimeout(timeout));

    if (!response.ok) {
      if (cached) {
        return res.json({ success: true, ...cached });
      }
      return res.status(response.status).json({
        success: false,
        message: "Unable to verify transaction status.",
      });
    }

    const data = await response.json().catch(() => ({}));
    const tx = data.data || data;
    const updated = {
      ...(cached || {}),
      reference,
      status: normalizeStatus(tx.status || cached?.status || "pending"),
      amount:
        typeof tx.amount === "number"
          ? ZETUPAY_AMOUNT_MODE === "kes"
            ? tx.amount
            : tx.amount / 100
          : cached?.amount,
      updatedAt: new Date().toISOString(),
    };
    transactions.set(reference, updated);

    return res.json({ success: true, ...updated });
  } catch (err) {
    console.error("Verify error:", err?.name || err);
    return res.status(500).json({
      success: false,
      message: "Server error while verifying payment.",
    });
  }
});

app.post("/api/webhooks/payments", (req, res) => {
  if (!verifyWebhookSignature(req)) {
    return res.sendStatus(401);
  }

  const event = req.body || {};
  const reference = event.data?.reference || event.reference;
  const status = normalizeStatus(event.data?.status || event.status);

  if (reference && (event.event === "charge.success" || status === "success")) {
    const prev = transactions.get(String(reference)) || {};
    transactions.set(String(reference), {
      ...prev,
      reference: String(reference),
      status: "success",
      updatedAt: new Date().toISOString(),
    });
  } else if (reference && status === "failed") {
    const prev = transactions.get(String(reference)) || {};
    transactions.set(String(reference), {
      ...prev,
      reference: String(reference),
      status: "failed",
      updatedAt: new Date().toISOString(),
    });
  }

  return res.sendStatus(200);
});

app.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});

const crypto = require("crypto");
const path = require("path");
const express = require("express");
require("dotenv").config();

const app = express();
const PORT = process.env.PORT || 3000;
const PAYSTACK_SECRET_KEY = process.env.PAYSTACK_SECRET_KEY;

// Preserve raw body bytes so Paystack HMAC-SHA512 webhook signature verification is exact
app.use(
  express.json({
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  })
);

app.use(express.static(path.join(__dirname, "public")));

// In-memory store for recent checkout statuses (swap with a database for persistent history)
const transactions = new Map();

function normalizeKenyanPhone(rawPhone) {
  const digits = String(rawPhone || "").replace(/\D/g, "");
  if (digits.startsWith("254") && digits.length === 12) {
    return `+${digits}`;
  }
  if ((digits.startsWith("07") || digits.startsWith("01")) && digits.length === 10) {
    return `+254${digits.slice(1)}`;
  }
  if ((digits.startsWith("7") || digits.startsWith("1")) && digits.length === 9) {
    return `+254${digits}`;
  }
  return null;
}

// Health check endpoint for Render
app.get("/healthz", (_req, res) => {
  res.status(200).json({ ok: true });
});

// 1. Frontend submits phone + amount -> Backend sends M-Pesa STK Push via Paystack
app.post("/api/mpesa/stk-push", async (req, res) => {
  try {
    if (!PAYSTACK_SECRET_KEY || PAYSTACK_SECRET_KEY.includes("replace_with")) {
      return res.status(500).json({
        success: false,
        message: "PAYSTACK_SECRET_KEY is not configured on the server.",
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

    // Paystack expects KES amount in minor subunits (KES * 100)
    const amountSubunits = Math.round(amountKes * 100);
    const email =
      req.body?.email && String(req.body.email).includes("@")
        ? String(req.body.email).trim()
        : `${phone.replace("+", "")}@checkout.local`;

    const response = await fetch("https://api.paystack.co/charge", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        email,
        amount: amountSubunits,
        currency: "KES",
        mobile_money: {
          phone,
          provider: "mpesa",
        },
      }),
    });

    const data = await response.json();

    if (!response.ok || !data.status) {
      return res.status(response.status || 400).json({
        success: false,
        message: data.message || "Paystack rejected the M-Pesa STK push request.",
      });
    }

    const reference = data.data?.reference;
    const txRecord = {
      reference,
      phone,
      amount: amountKes,
      status: data.data?.status || "pending",
      displayText:
        data.data?.display_text ||
        "Check your phone and enter your M-Pesa PIN within 180 seconds.",
      updatedAt: new Date().toISOString(),
    };

    if (reference) {
      transactions.set(reference, txRecord);
    }

    return res.json({
      success: true,
      reference,
      status: txRecord.status,
      message: txRecord.displayText,
    });
  } catch (err) {
    console.error("STK Push error:", err);
    return res.status(500).json({
      success: false,
      message: "Server error while triggering M-Pesa prompt.",
    });
  }
});

// 2. Verify transaction outcome with Paystack
app.get("/api/mpesa/verify/:reference", async (req, res) => {
  try {
    if (!PAYSTACK_SECRET_KEY || PAYSTACK_SECRET_KEY.includes("replace_with")) {
      return res.status(500).json({
        success: false,
        message: "PAYSTACK_SECRET_KEY is not configured on the server.",
      });
    }

    const { reference } = req.params;
    const response = await fetch(
      `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
      {
        headers: {
          Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`,
        },
      }
    );

    const data = await response.json();

    if (!response.ok || !data.status) {
      return res.status(response.status || 400).json({
        success: false,
        message: data.message || "Unable to verify transaction status.",
      });
    }

    const tx = data.data || {};
    const amountKes = typeof tx.amount === "number" ? tx.amount / 100 : undefined;
    const previous = transactions.get(reference) || {};

    const updated = {
      ...previous,
      reference,
      status: tx.status || previous.status || "pending",
      amount: amountKes ?? previous.amount,
      gatewayResponse: tx.gateway_response || "",
      updatedAt: new Date().toISOString(),
    };
    transactions.set(reference, updated);

    return res.json({
      success: true,
      reference,
      status: updated.status,
      amount: updated.amount,
      gatewayResponse: updated.gatewayResponse,
    });
  } catch (err) {
    console.error("Verify error:", err);
    return res.status(500).json({
      success: false,
      message: "Server error while verifying payment.",
    });
  }
});

// 3. Paystack Webhook for asynchronous payment confirmation
app.post("/api/paystack/webhook", (req, res) => {
  const signature = req.headers["x-paystack-signature"];
  if (!signature || !PAYSTACK_SECRET_KEY || !req.rawBody) {
    return res.sendStatus(401);
  }

  const expectedSignature = crypto
    .createHmac("sha512", PAYSTACK_SECRET_KEY)
    .update(req.rawBody)
    .digest("hex");

  const sigBuf = Buffer.from(String(signature), "utf8");
  const expBuf = Buffer.from(expectedSignature, "utf8");
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return res.sendStatus(401);
  }

  const event = req.body;
  if (event?.event === "charge.success" && event?.data?.reference) {
    const tx = event.data;
    const existing = transactions.get(tx.reference) || {};
    transactions.set(tx.reference, {
      ...existing,
      reference: tx.reference,
      status: "success",
      amount: typeof tx.amount === "number" ? tx.amount / 100 : existing.amount,
      gatewayResponse: tx.gateway_response || "Approved",
      updatedAt: new Date().toISOString(),
    });
    console.log("Verified charge.success webhook:", tx.reference);
  }

  return res.sendStatus(200);
});

app.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});

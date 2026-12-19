ZetuPay M-Pesa Checkout

Website: https://ebenezershop-tape.onrender.com

Requirements

- Node.js 18 or newer
- Active ZetuPay merchant account
- ZetuPay Secret Key
- Configured M-Pesa collection channel
- Active payment service

Installation

Run:

npm install

Configuration

Create a ".env" file locally, or add the following environment variables in your Render dashboard under:

Render Dashboard → Your Service → Environment

ZETUPAY_SECRET_KEY=YOUR_SECRET_KEY
ZETUPAY_WEBHOOK_SECRET_KEY=YOUR_LIVE_SECRET_KEY
ZETUPAY_API_BASE=https://pay.zetupay.co.ke/api/v1

Important: Replace the placeholders with your actual ZetuPay credentials. Never publish your secret keys on GitHub.

Start server

Run:

npm start

Health check

Open:

https://ebenezershop-tape.onrender.com/healthz

Expected response:

{"ok":true}

Payment page

Open:

https://ebenezershop-tape.onrender.com/

Webhook

Configure this callback URL in your ZetuPay dashboard:

https://ebenezershop-tape.onrender.com/api/webhooks/zetupay

Render deployment

Build command:

npm install

Start command:

npm start

Important security notes

- Keep your ZetuPay Secret Key private.
- Do not commit your ".env" file to GitHub.
- Verify payment status before delivering goods or services.
- Configure the correct M-Pesa collection channel in your ZetuPay merchant account.
- Ensure your webhook URL matches the route configured in "server.js".

Website links

- Website: https://ebenezershop-tape.onrender.com/
- Health check: https://ebenezershop-tape.onrender.com/healthz
- Payment endpoint: "POST /api/mpesa/stk-push"
- Verification endpoint: "GET /api/mpesa/verify/:paymentKey"
- Webhook endpoint: "POST /api/webhooks/zetupay"

# ZetuPay M-Pesa Checkout

## Requirements

- Node.js 18 or newer
- Active ZetuPay merchant account
- ZetuPay Secret Key
- Configured M-Pesa collection channel
- Active payment service

## Installation

Run:

npm install

## Configuration

Create a .env file.

Add your ZetuPay credentials:

ZETUPAY_SECRET_KEY=YOUR_SECRET_KEY

ZETUPAY_WEBHOOK_SECRET_KEY=YOUR_LIVE_SECRET_KEY

ZETUPAY_API_BASE=https://pay.zetupay.co.ke/api/v1

## Start server

npm start

## Health check

Open:

https://YOUR-DOMAIN/healthz

Expected response:

{"ok":true}

## Payment page

Open:

https://YOUR-DOMAIN/

## Webhook

Configure this callback URL in ZetuPay:

https://YOUR-DOMAIN/api/webhooks/zetupay

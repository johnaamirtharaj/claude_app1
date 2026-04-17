/**
 * UPI Proxy Server
 * ================
 * The Anthropic API key lives HERE, in a .env file on your machine/VPS.
 * The Android APK never sees the key — it just calls POST /parse on this server.
 *
 * Setup:
 *   1. cp .env.example .env
 *   2. Edit .env → set ANTHROPIC_API_KEY
 *   3. npm install
 *   4. npm start          (or npm run dev for auto-restart)
 *
 * The app should point to http://<your-local-ip>:3000  (same Wi-Fi)
 * or https://<your-domain>  if you deploy to a VPS.
 */

'use strict';

require('dotenv').config();

const express = require('express');
const cors    = require('cors');

const app  = express();
const PORT = process.env.PORT || 3000;

// ── Middleware ───────────────────────────────────────────────────────────────

app.use(cors());
app.use(express.json({ limit: '64kb' }));

// Simple request logger
app.use((req, _res, next) => {
  console.log(`[${new Date().toISOString()}] ${req.method} ${req.path}`);
  next();
});

// ── Claude API config ────────────────────────────────────────────────────────

const ANTHROPIC_API_URL = 'https://api.anthropic.com/v1/messages';

const SYSTEM_PROMPT = `You are a UPI payment message parser.
Extract transaction details from the given UPI SMS notification.
Map the fields as follows:
- "from":   the bank account / VPA the payment was sent FROM (e.g. "HDFC Bank A/C *5132")
- "to":     the recipient name or VPA
- "amount": the transaction amount including currency symbol (e.g. "Rs.120.00")
- "date":   the transaction date as shown in the message
- "ref":    the reference / transaction ID number
Respond ONLY with valid JSON matching the schema. No explanation, no markdown.`;

const OUTPUT_SCHEMA = {
  type: 'json_schema',
  schema: {
    type: 'object',
    properties: {
      from:   { type: 'string' },
      to:     { type: 'string' },
      amount: { type: 'string' },
      date:   { type: 'string' },
      ref:    { type: 'string' },
    },
    required: ['from', 'to', 'amount', 'date', 'ref'],
    additionalProperties: false,
  },
};

// ── Health check ─────────────────────────────────────────────────────────────

app.get('/health', (_req, res) => {
  res.json({
    status:  'ok',
    keySet:  !!process.env.ANTHROPIC_API_KEY,
    version: '1.0.0',
  });
});

// ── POST /parse ───────────────────────────────────────────────────────────────
//
//  Request body:  { "sms": "<raw UPI SMS text>" }
//  Response:      { "from", "to", "amount", "date", "ref" }

app.post('/parse', async (req, res) => {
  const apiKey = process.env.ANTHROPIC_API_KEY;

  if (!apiKey) {
    return res.status(500).json({ error: 'ANTHROPIC_API_KEY not set on server. Edit .env and restart.' });
  }

  const { sms } = req.body;
  if (!sms || typeof sms !== 'string' || !sms.trim()) {
    return res.status(400).json({ error: 'Request body must contain a non-empty "sms" string.' });
  }

  try {
    const upstream = await fetch(ANTHROPIC_API_URL, {
      method:  'POST',
      headers: {
        'Content-Type':      'application/json',
        'x-api-key':         apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model:      'claude-opus-4-5',
        max_tokens: 512,
        system:     SYSTEM_PROMPT,
        messages: [
          {
            role:    'user',
            content: `Parse this UPI payment notification:\n\n${sms.trim()}`,
          },
        ],
        output_config: { format: OUTPUT_SCHEMA },
      }),
    });

    if (!upstream.ok) {
      const errBody = await upstream.json().catch(() => ({}));
      const msg     = errBody?.error?.message ?? `Upstream HTTP ${upstream.status}`;
      console.error('Claude API error:', msg);

      if (upstream.status === 401) {
        return res.status(502).json({ error: 'INVALID_API_KEY', detail: msg });
      }
      return res.status(502).json({ error: msg });
    }

    const data = await upstream.json();
    const text = data?.content?.find((b) => b.type === 'text')?.text;

    if (!text) {
      return res.status(502).json({ error: 'Empty response from Claude API' });
    }

    const parsed = JSON.parse(text);
    return res.json(parsed);

  } catch (err) {
    console.error('Proxy error:', err);
    return res.status(500).json({ error: err.message });
  }
});

// ── POST /parse-sms ──────────────────────────────────────────────────────────
//
//  New endpoint used by the updated app.
//  Request body:  { "sms_body": "...", "sender": "..." }
//  Response:      { amount, type, merchant, category, description,
//                   timestamp, upi_id, bank, account_last4, is_upi_transaction }

const PARSE_SMS_PROMPT = `You are an expert UPI/banking SMS parser for Indian banks.
Extract transaction details precisely and return ONLY valid JSON — no markdown, no explanation.

Parse the SMS and return a JSON object with these exact fields:
{
  "amount": <number — transaction amount, 0 if not found>,
  "type": <"debit" or "credit">,
  "merchant": <string — merchant or payee name, "Unknown" if not found>,
  "category": <one of: "Food & Dining", "Shopping", "Transport", "Bills & Utilities", "Entertainment", "Health", "Education", "Transfer", "Other">,
  "description": <string — one-line description>,
  "timestamp": <ISO 8601 datetime — extract from SMS, use current time if absent>,
  "upi_id": <string — UPI ID if present, else "">,
  "bank": <string — bank name, else "">,
  "account_last4": <string — last 4 digits of account, else "">,
  "is_upi_transaction": <boolean — true if this is a UPI/IMPS/NEFT/banking transaction>
}

Category rules:
- Swiggy, Zomato, restaurants, cafes → Food & Dining
- Amazon, Flipkart, Myntra, retail → Shopping
- Uber, Ola, metro, petrol, fuel → Transport
- Electricity, water, Jio, Airtel, Netflix, insurance → Bills & Utilities
- Movies, PVR, BookMyShow, Spotify → Entertainment
- Hospitals, Apollo, medical, pharmacy → Health
- Schools, colleges, Udemy, fees → Education
- Transfers to a person name or UPI handle → Transfer
- Everything else → Other`;

app.post('/parse-sms', async (req, res) => {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ detail: 'ANTHROPIC_API_KEY not set on server.' });
  }

  const { sms_body, sender = '' } = req.body;
  if (!sms_body || typeof sms_body !== 'string' || !sms_body.trim()) {
    return res.status(400).json({ detail: 'Request body must contain a non-empty "sms_body" string.' });
  }

  const userContent = `SMS: "${sms_body.trim()}"\nSender: "${sender}"\nCurrent time: ${new Date().toISOString()}`;

  const MAX_RETRIES = 3;

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      const upstream = await fetch(ANTHROPIC_API_URL, {
        method: 'POST',
        headers: {
          'Content-Type':      'application/json',
          'x-api-key':         apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model:      'claude-sonnet-4-6',
          max_tokens: 1024,
          system:     PARSE_SMS_PROMPT,
          messages:   [{ role: 'user', content: userContent }],
        }),
      });

      // Handle overloaded (529) — wait and retry
      if (upstream.status === 529 || upstream.status === 503) {
        const wait = attempt * 2000;
        console.warn(`Claude overloaded (attempt ${attempt}/${MAX_RETRIES}), retrying in ${wait}ms…`);
        if (attempt < MAX_RETRIES) {
          await new Promise(r => setTimeout(r, wait));
          continue;
        }
        return res.status(503).json({ detail: 'Claude API is overloaded. Please try again in a moment.' });
      }

      if (!upstream.ok) {
        const errBody = await upstream.json().catch(() => ({}));
        const msg     = errBody?.error?.message ?? `Upstream HTTP ${upstream.status}`;
        return res.status(502).json({ detail: msg });
      }

      const data = await upstream.json();
      let text   = data?.content?.find((b) => b.type === 'text')?.text ?? '';

      // Strip markdown fences if Claude adds them
      if (text.includes('```')) {
        text = text.replace(/```(?:json)?\n?/g, '').replace(/```/g, '');
      }

      const parsed = JSON.parse(text.trim());
      if (!parsed.timestamp) parsed.timestamp = new Date().toISOString();
      return res.json(parsed);

    } catch (err) {
      console.error(`parse-sms error (attempt ${attempt}):`, err.message);
      if (attempt === MAX_RETRIES) {
        return res.status(500).json({ detail: err.message });
      }
      await new Promise(r => setTimeout(r, attempt * 1000));
    }
  }
});

// ── 404 handler ──────────────────────────────────────────────────────────────

app.use((_req, res) => {
  res.status(404).json({ error: 'Not found. Routes: GET /health  POST /parse  POST /parse-sms' });
});

// ── Start ─────────────────────────────────────────────────────────────────────

app.listen(PORT, '0.0.0.0', () => {
  console.log(`\n  UPI Proxy Server running`);
  console.log(`  ─────────────────────────────────────────`);
  console.log(`  Local  : http://localhost:${PORT}`);
  console.log(`  Network: http://<your-ip>:${PORT}`);
  console.log(`  Key set: ${!!process.env.ANTHROPIC_API_KEY ? '✓ yes' : '✗ NO — edit .env'}\n`);
});

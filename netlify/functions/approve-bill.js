// ─── Approve Bill — Netlify Serverless Function ──────────────────────────────
// Handles one-click approval links sent in the job-complete email.
// GET /.netlify/functions/approve-bill?bill_id=X&action=approve|hold&token=Y

const crypto = require('crypto');

const RV_KEY    = process.env.RENTVINE_API_KEY;
const RV_SECRET = process.env.RENTVINE_API_SECRET;
const RV_BASE   = 'https://firsttierrentals.rentvine.com/api/manager';
const APPROVE_SECRET = process.env.APPROVE_SECRET || 'ftr-approve-secret-change-me';

function rvHeaders() {
  const creds = Buffer.from(`${RV_KEY}:${RV_SECRET}`).toString('base64');
  return { Authorization: `Basic ${creds}`, 'Content-Type': 'application/json', Accept: 'application/json' };
}

async function rvFetch(method, path, body = null) {
  const opts = { method, headers: rvHeaders() };
  if (body) opts.body = JSON.stringify(body);
  const res = await fetch(`${RV_BASE}${path}`, opts);
  return res.json().catch(() => ({}));
}

function makeToken(billId) {
  return crypto.createHmac('sha256', APPROVE_SECRET).update(String(billId)).digest('hex').slice(0, 16);
}

function page(title, body, color = '#16a34a') {
  return {
    statusCode: 200,
    headers: { 'Content-Type': 'text/html' },
    body: `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${title} — First Tier Rentals</title>
  <style>
    body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#f8fafc;margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center}
    .card{background:white;border-radius:16px;padding:48px 40px;max-width:480px;width:100%;box-shadow:0 4px 32px rgba(0,0,0,0.08);text-align:center}
    .icon{font-size:48px;margin-bottom:16px}
    h1{color:#0f2a4a;font-size:24px;margin-bottom:8px}
    p{color:#64748b;font-size:15px;line-height:1.6}
    .badge{display:inline-block;background:${color};color:white;padding:4px 14px;border-radius:20px;font-size:13px;font-weight:600;margin-bottom:20px}
    a{color:#0f2a4a;font-weight:600;text-decoration:none}
  </style>
</head>
<body>
  <div class="card">
    ${body}
    <p style="margin-top:32px;font-size:12px;color:#94a3b8">First Tier Rentals Maintenance Portal</p>
  </div>
</body>
</html>`
  };
}

exports.handler = async (event) => {
  const { bill_id, action, token } = event.queryStringParameters || {};

  // Validate inputs
  if (!bill_id || !token) {
    return page('Error', `
      <div class="icon">❌</div>
      <div class="badge" style="background:#dc2626">Invalid Link</div>
      <h1>Missing Parameters</h1>
      <p>This approval link is incomplete. Please use the link from the email.</p>
    `, '#dc2626');
  }

  if (makeToken(bill_id) !== token) {
    return page('Error', `
      <div class="icon">🔒</div>
      <div class="badge" style="background:#dc2626">Unauthorized</div>
      <h1>Invalid Token</h1>
      <p>This link has expired or is invalid. Please use the original email link.</p>
    `, '#dc2626');
  }

  // Approve: close the bill in Rentvine
  if (action === 'approve') {
    await rvFetch('POST', `/accounting/bills/${bill_id}/approve`);
    return page('Bill Approved', `
      <div class="icon">✅</div>
      <div class="badge">Approved</div>
      <h1>Bill Approved &amp; Closed</h1>
      <p>Bill #${bill_id} has been approved and closed in Rentvine.</p>
    `);
  }

  // Hold: flag as turnover, leave open
  if (action === 'hold') {
    await rvFetch('POST', `/accounting/bills/${bill_id}`, {
      notes: 'TURNOVER — Do not close. Job not fully complete. Flagged via portal.'
    });
    return page('Marked as Turnover', `
      <div class="icon">⚠️</div>
      <div class="badge" style="background:#d97706">Turnover</div>
      <h1>Bill Left Open</h1>
      <p>Bill #${bill_id} has been flagged as a turnover and remains open in Rentvine. Close it manually when the job is fully complete.</p>
    `, '#d97706');
  }

  return page('Error', `
    <div class="icon">❓</div>
    <div class="badge" style="background:#dc2626">Unknown Action</div>
    <h1>Unknown Action</h1>
    <p>Action "${action || ''}" is not recognized.</p>
  `, '#dc2626');
};

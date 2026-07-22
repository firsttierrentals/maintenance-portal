// âââ Rentvine Proxy â Netlify Serverless Function âââââââââââââââââââââââââââ
// All Rentvine API calls go through here so credentials never touch the browser.
// Called by index.html via POST /.netlify/functions/rentvine-proxy
// Body: { action: "...", ...params }

const crypto = require('crypto');

const RV_KEY    = process.env.RENTVINE_API_KEY;
const RV_SECRET = process.env.RENTVINE_API_SECRET;
const RV_BASE   = 'https://firsttierrentals.rentvine.com/api/manager';
const ADMIN_PW  = process.env.ADMIN_PASSWORD || 'admin123';
const RESEND_KEY = process.env.RESEND_API_KEY;
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'aidan@firsttierrentals.com';
const APPROVE_SECRET = process.env.APPROVE_SECRET || 'ftr-approve-secret-change-me';
const PORTAL_URL = process.env.PORTAL_URL || 'https://incomparable-khapse-3b7236.netlify.app';

// âââ Technicians âââââââââââââââââââââââââââââââââââââââââââââââââââââââââââââ
// Set TECHS_CONFIG env var to override. Format:
// [{"id":1,"name":"Darren","pin":"1234"},{"id":2,"name":"Emma","pin":"5678"}]
const DEFAULT_TECHS = [
  { id: 1, name: 'Darren', pin: '0000' },
  { id: 2, name: 'Emma',   pin: '0000' },
  { id: 3, name: 'Rafael', pin: '0000' }
];

function getTechs() {
  try { return JSON.parse(process.env.TECHS_CONFIG || 'null') || DEFAULT_TECHS; }
  catch { return DEFAULT_TECHS; }
}

// âââ Rentvine helpers âââââââââââââââââââââââââââââââââââââââââââââââââââââââââ
function rvHeaders() {
  const creds = Buffer.from(`${RV_KEY}:${RV_SECRET}`).toString('base64');
  return {
    Authorization: `Basic ${creds}`,
    'Content-Type': 'application/json',
    Accept: 'application/json'
  };
}

async function rvFetch(method, path, body = null) {
  const opts = { method, headers: rvHeaders() };
  if (body) opts.body = JSON.stringify(body);
  const res = await fetch(`${RV_BASE}${path}`, opts);
  const text = await res.text();
  try {
    const json = JSON.parse(text);
    if (!res.ok) throw new Error(JSON.stringify(json));
    return json;
  } catch (e) {
    if (!res.ok) throw new Error(`Rentvine ${res.status}: ${text.slice(0, 200)}`);
    return text;
  }
}

// âââ Token helpers (for email approval links) âââââââââââââââââââââââââââââââââ
function makeToken(billId) {
  return crypto.createHmac('sha256', APPROVE_SECRET).update(String(billId)).digest('hex').slice(0, 16);
}
function checkToken(billId, token) {
  return makeToken(billId) === token;
}

// âââ Response helpers âââââââââââââââââââââââââââââââââââââââââââââââââââââââââ
const ok  = data => ({ statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
const err = (msg, code = 400) => ({ statusCode: code, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: msg }) });

// âââ Main handler âââââââââââââââââââââââââââââââââââââââââââââââââââââââââââââ
exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 200 };

  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch { return err('Invalid JSON'); }

  const { action } = body;

  try {
    // ââ Auth ââââââââââââââââââââââââââââââââââââââââââââââââââââââââââââââââââ
    if (action === 'techLogin') {
      const { name, pin } = body;
      const tech = getTechs().find(t => t.name === name && t.pin === pin);
      if (!tech) return err('Invalid name or PIN', 401);
      return ok({ success: true, tech: { id: tech.id, name: tech.name } });
    }

    if (action === 'adminLogin') {
      if (body.password !== ADMIN_PW) return err('Invalid password', 401);
      return ok({ success: true });
    }

    if (action === 'getTechs') {
      return ok({ techs: getTechs().map(({ id, name }) => ({ id, name })) });
    }

    // ââ Work Orders âââââââââââââââââââââââââââââââââââââââââââââââââââââââââââ
    if (action === 'listWorkOrders') {
      const qs = new URLSearchParams();
      if (body.status) qs.set('status', body.status);
      // Rentvine may support limit/offset
      qs.set('limit', body.limit || 100);
      const data = await rvFetch('GET', `/maintenance/work-orders?${qs}`);
      return ok(data);
    }

    if (action === 'getWorkOrder') {
      const data = await rvFetch('GET', `/maintenance/work-orders/${body.id}`);
      return ok(data);
    }

    if (action === 'listProperties') {
      const qs = new URLSearchParams();
      qs.set('limit', body.limit || 500);
      if (body.search) qs.set('search', body.search);
      const data = await rvFetch('GET', `/properties?${qs}`);
      return ok(data);
    }

    if (action === 'createWorkOrder') {
      const { address, propertyID, portfolioID, jobType, scheduledDate, scheduledTime, description, assignedTo } = body;
      // Build description that includes assignment so techs can filter their jobs
      const fullDesc = [
        description,
        `Assigned: ${assignedTo || 'Unassigned'}`
      ].filter(Boolean).join(' | ');

      const payload = {
        description: `[${jobType}] ${address}`,
        notes: fullDesc,
        work_order_type: jobType,
      };
      if (propertyID)  payload.propertyID  = propertyID;
      if (portfolioID) payload.portfolioID = portfolioID;
      if (scheduledDate) {
        payload.scheduled_start = scheduledTime
          ? `${scheduledDate}T${scheduledTime}:00`
          : scheduledDate;
      }
      const data = await rvFetch('POST', '/maintenance/work-orders', payload);
      return ok(data);
    }

    if (action === 'updateWorkOrder') {
      const { id, ...updates } = body;
      const data = await rvFetch('POST', `/maintenance/work-orders/${id}`, updates);
      return ok(data);
    }

    // ââ Close Work Order + Create Bill + Send Email âââââââââââââââââââââââââââ
    if (action === 'closeWorkOrder') {
      const {
        workOrderId,   // Rentvine WO id (numeric)
        workOrderRef,  // display number e.g. "WO-2047"
        techName,
        address,
        jobType,
        timeIn,
        timeOut,
        mileage,
        materials = [],
        notes,
        isTurnover = false
      } = body;

      // Calculate hours
      const toMins = t => { const [h, m] = (t || '0:0').split(':').map(Number); return h * 60 + m; };
      const hours = Math.max(0, (toMins(timeOut) - toMins(timeIn)) / 60);

      // 1. Mark work order closed in Rentvine (if we have an id)
      if (workOrderId) {
        await rvFetch('POST', `/maintenance/work-orders/${workOrderId}`, {
          status: isTurnover ? 'in_progress' : 'completed',
          notes: `Closed by ${techName}. ${notes || ''}`.trim()
        }).catch(e => console.error('WO update error:', e.message));
      }

      // 2. Build bill line items
      const lineItems = [];
      if (hours > 0) {
        lineItems.push({
          description: `Labor â ${techName} (${hours.toFixed(2)} hrs)`,
          quantity: parseFloat(hours.toFixed(2)),
          unit_price: 0,   // PM will fill pricing at approval
          amount: 0
        });
      }
      for (const m of materials) {
        const cost  = parseFloat(m.cost)  || 0;
        const qty   = parseFloat(m.qty)   || 1;
        lineItems.push({ description: m.name, quantity: qty, unit_price: cost, amount: qty * cost });
      }
      if (parseFloat(mileage) > 0) {
        lineItems.push({
          description: `Mileage â ${mileage} mi (one-way)`,
          quantity: parseFloat(mileage),
          unit_price: 0,
          amount: 0
        });
      }

      const matTotal = materials.reduce((s, m) => s + (parseFloat(m.qty) || 1) * (parseFloat(m.cost) || 0), 0);

      // 3. Create bill in Rentvine
      let billId = null;
      try {
        const bill = await rvFetch('POST', '/accounting/bills', {
          description: `${workOrderRef || workOrderId} â ${address}`,
          work_order_id: workOrderId || null,
          line_items: lineItems,
          notes: [
            `Tech: ${techName}`,
            `Job: ${jobType}`,
            `Time: ${timeIn || 'N/A'} â ${timeOut || 'N/A'} (${hours.toFixed(2)} hrs)`,
            `Mileage: ${mileage || 0} mi`,
            notes && `Notes: ${notes}`,
            isTurnover ? 'TURNOVER â job not fully complete' : null
          ].filter(Boolean).join('\n')
        });
        billId = bill?.id ?? bill?.data?.id ?? bill?.bill_id ?? null;
      } catch (e) {
        console.error('Bill creation failed:', e.message);
      }

      // 4. Send approval email via Resend
      if (RESEND_KEY) {
        const token = billId ? makeToken(billId) : null;
        const baseLink = `${PORTAL_URL}/.netlify/functions/approve-bill?bill_id=${billId}&token=${token}`;
        const approveUrl = `${baseLink}&action=approve`;
        const holdUrl    = `${baseLink}&action=hold`;

        const matRows = materials.map(m =>
          `<tr>
            <td style="padding:6px 10px;border-bottom:1px solid #e5e7eb">${m.name}</td>
            <td style="padding:6px 10px;border-bottom:1px solid #e5e7eb;text-align:center">${m.qty || 1}</td>
            <td style="padding:6px 10px;border-bottom:1px solid #e5e7eb;text-align:right">$${parseFloat(m.cost || 0).toFixed(2)}</td>
          </tr>`
        ).join('');

        const emailHtml = `
<!DOCTYPE html>
<html>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#f8fafc;margin:0;padding:24px">
  <div style="max-width:600px;margin:0 auto;background:white;border-radius:12px;overflow:hidden;box-shadow:0 2px 16px rgba(0,0,0,0.08)">
    <div style="background:#0f2a4a;padding:24px;color:white">
      <div style="font-size:11px;letter-spacing:2px;text-transform:uppercase;opacity:0.7">First Tier Rentals</div>
      <h1 style="font-size:20px;margin:8px 0 0">Job Complete â Review Required</h1>
    </div>
    <div style="padding:28px">
      <table style="width:100%;border-collapse:collapse;margin-bottom:24px">
        <tr><td style="padding:6px 0;color:#64748b;width:140px">Work Order</td><td style="padding:6px 0;font-weight:600">${workOrderRef || workOrderId || 'Manual Entry'}</td></tr>
        <tr><td style="padding:6px 0;color:#64748b">Property</td><td style="padding:6px 0;font-weight:600">${address}</td></tr>
        <tr><td style="padding:6px 0;color:#64748b">Technician</td><td style="padding:6px 0">${techName}</td></tr>
        <tr><td style="padding:6px 0;color:#64748b">Job Type</td><td style="padding:6px 0">${jobType}</td></tr>
        <tr><td style="padding:6px 0;color:#64748b">Time</td><td style="padding:6px 0">${timeIn || 'â'} â ${timeOut || 'â'} <span style="color:#64748b">(${hours.toFixed(2)} hrs)</span></td></tr>
        <tr><td style="padding:6px 0;color:#64748b">Mileage</td><td style="padding:6px 0">${mileage || 0} mi (one-way)</td></tr>
      </table>

      ${materials.length > 0 ? `
      <h3 style="font-size:14px;color:#374151;margin-bottom:10px">Materials Used</h3>
      <table style="width:100%;border-collapse:collapse;border:1px solid #e5e7eb;border-radius:8px;overflow:hidden;margin-bottom:24px">
        <thead>
          <tr style="background:#f8fafc">
            <th style="padding:8px 10px;text-align:left;font-size:12px;color:#64748b">Item</th>
            <th style="padding:8px 10px;text-align:center;font-size:12px;color:#64748b">Qty</th>
            <th style="padding:8px 10px;text-align:right;font-size:12px;color:#64748b">Cost</th>
          </tr>
        </thead>
        <tbody>${matRows}</tbody>
        <tfoot>
          <tr style="background:#f8fafc">
            <td colspan="2" style="padding:8px 10px;font-weight:600">Materials Total</td>
            <td style="padding:8px 10px;text-align:right;font-weight:600">$${matTotal.toFixed(2)}</td>
          </tr>
        </tfoot>
      </table>` : ''}

      ${notes ? `
      <h3 style="font-size:14px;color:#374151;margin-bottom:6px">Tech Notes</h3>
      <p style="color:#374151;background:#f8fafc;padding:12px;border-radius:8px;margin-bottom:24px">${notes}</p>` : ''}

      ${isTurnover ? `
      <div style="background:#fef9c3;border:1px solid #fde047;border-radius:8px;padding:12px;margin-bottom:24px;color:#854d0e">
        â ï¸ <strong>Turnover job</strong> â work is not fully complete. Bill should remain open.
      </div>` : ''}

      ${billId ? `
      <div style="text-align:center;padding:8px 0">
        <a href="${approveUrl}"
           style="display:inline-block;background:#16a34a;color:white;padding:14px 28px;text-decoration:none;border-radius:8px;font-weight:600;font-size:15px;margin-right:12px">
          â Approve &amp; Close Bill
        </a>
        <a href="${holdUrl}"
           style="display:inline-block;background:#d97706;color:white;padding:14px 28px;text-decoration:none;border-radius:8px;font-weight:600;font-size:15px">
          â  Turnover â Keep Open
        </a>
      </div>
      <p style="text-align:center;font-size:12px;color:#94a3b8;margin-top:12px">Bill #${billId} in Rentvine</p>
      ` : `<p style="color:#dc2626;font-size:13px">â  Bill could not be auto-created in Rentvine â please create manually.</p>`}
    </div>
  </div>
</body>
</html>`;

        await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: { Authorization: `Bearer ${RESEND_KEY}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            from: 'Maintenance Portal <noreply@firsttierrentals.com>',
            to: ADMIN_EMAIL,
            subject: `â Job Complete â ${workOrderRef || address} (${techName})`,
            html: emailHtml
          })
        }).then(r => r.json())
          .then(r => { if (r.error) console.error('Resend error:', r.error); })
          .catch(e => console.error('Email failed:', e.message));
      }

      return ok({ success: true, billId });
    }

    // ââ Leases (for renewal workflow â Phase 2) âââââââââââââââââââââââââââââââ
    if (action === 'listLeases') {
      const qs = new URLSearchParams();
      qs.set('limit', body.limit || 200);
      if (body.status) qs.set('status', body.status);
      const data = await rvFetch('GET', `/leases?${qs}`);
      return ok(data);
    }

    if (action === 'getLease') {
      const data = await rvFetch('GET', `/leases/${body.id}`);
      return ok(data);
    }

    if (action === 'updateTenant') {
      const { tenantId, updates } = body;
      const data = await rvFetch('POST', `/tenants/${tenantId}`, updates);
      return ok(data);
    }

    // ââ Send approval token verify (used by approve-bill fn) âââââââââââââââââ
    if (action === 'verifyToken') {
      return ok({ valid: checkToken(body.billId, body.token) });
    }

    return err(`Unknown action: ${action}`);

  } catch (e) {
    console.error(`[${action}] Error:`, e.message);
    return err(e.message, 500);
  }
};

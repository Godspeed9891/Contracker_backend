
// "Report a problem": stores each report in the `issues` collection and emails it to the developer.

const crypto = require('crypto');
const { kvGet, kvSet } = require('../models/kv.model');
const { sendMail } = require('./mailer.service');

const MAX_KEEP = 500;                 // oldest reports are dropped beyond this
const LIMIT = 5, WINDOW_MS = 10 * 60 * 1000;   // 5 reports per person per 10 minutes
const recent = new Map();             // who -> [timestamps]

const clip = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, n);
const rateLimited = who => {
  const now = Date.now(), list = (recent.get(who) || []).filter(t => now - t < WINDOW_MS);
  if (list.length >= LIMIT) { recent.set(who, list); return true; }
  list.push(now); recent.set(who, list); return false;
};

function cleanContext(c) {
  c = c && typeof c === 'object' ? c : {};
  return {
    tab: clip(c.tab, 40), app: clip(c.app, 60), page: clip(c.page, 80), ua: clip(c.ua, 250), screen: clip(c.screen, 20),
    online: c.online === false ? false : true,
    errors: (Array.isArray(c.errors) ? c.errors : []).slice(-5).map(e => ({ t: clip(e && e.t, 30), m: clip(e && e.m, 200) }))
  };
}

async function submitReport(user, body) {
  user = user || {};
  const message = clip(body.message, 1500);
  if (message.length < 5) return { status: 400, body: { error: 'Please say a little more about what went wrong.' } };
  const who = String(user.id || user.username || user.name || 'unknown');
  if (rateLimited(who)) return { status: 429, body: { error: 'Too many reports just now. Please wait a few minutes.' } };

  const report = {
    id: crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2),
    at: new Date().toISOString(), status: 'new',
    category: clip(body.category, 60) || 'Other', message, phone: clip(body.phone, 30),
    from: { name: clip(user.name || user.username, 80), role: clip(user.role, 30), department: clip(user.department, 40), terminalId: clip(user.terminalId, 60) },
    context: cleanContext(body.context)
  };

  const all = (await kvGet('issues')) || [];
  all.push(report);
  await kvSet('issues', all.slice(-MAX_KEEP));

  notifyDeveloper(report).catch(err => console.error('Could not email the problem report:', err.message));
  return { status: 200, body: { ok: true, id: report.id } };
}

async function notifyDeveloper(r) {
  const to = String(process.env.REPORT_EMAIL_TO || '').trim();
  if (!to) return;
  const f = r.from, c = r.context;
  const text = [
    r.category + '\n', r.message + '\n',
    'From: ' + [f.name, f.role, f.department].filter(Boolean).join(' · ') + (f.terminalId ? ' (terminal ' + f.terminalId + ')' : ''),
    r.phone ? 'Call-back: ' + r.phone : '',
    'Screen: ' + (c.tab || '-') + ' · ' + (c.screen || '-') + (c.online ? '' : ' · OFFLINE'),
    'Browser: ' + c.ua,
    c.errors.length ? 'Recent page errors:\n' + c.errors.map(e => ' - ' + e.t + ' ' + e.m).join('\n') : '',
    '\nReport id: ' + r.id + ' · ' + r.at
  ].filter(Boolean).join('\n');
  await sendMail({ to, subject: '[ConTracker] ' + r.category + ' — ' + (f.name || 'user'), text });
}

module.exports = { submitReport };
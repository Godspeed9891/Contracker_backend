// src/services/referral.service.js  (replaces the old file)
// Saving the 'referrals' collection. People rows can be filed by hand (importer/agent, always pending) and have their status
// set by the terminal's Admin. Credits and skips are written by the server only. Redeem rows are handed back to the caller
// (as `redeems`) to be checked against the real wallet and applied by referralWallet.service.applyRedeems.
// Anything else a browser sends for a row that already exists is ignored: the stored row wins (so a stale page can't undo anything).

const { referralVisibleTo } = require('../policies/visibility.policy');
const { restoreUndeleted } = require('./merge.helpers');

const isTermAdmin = u => !!u && u.role === 'admin' && u.department === 'Admin' && !!u.terminalId;
const clip = (v, n) => (typeof v === 'string' ? v.replace(/[<>]/g, '').trim().slice(0, n) : '');
const TYPES = ['importer_discount', 'agent_discount', 'staff_commission'];
const STATUSES = ['pending', 'approved', 'declined'];

function checkAndMergeReferrals(full, parsed, user, profile, body) {
  const view = full.filter(r => referralVisibleTo(user, profile, r));
  parsed = restoreUndeleted(view, parsed, body, user);
  const visible = new Set(view.map(r => r.id)), fullIds = new Set(full.map(r => r.id));
  if (parsed.some(r => fullIds.has(r.id) && !visible.has(r.id))) return { error: 'One of those referrals belongs to someone else.' };
  const incoming = new Map(parsed.map(r => [r.id, r]));

  const out = [];
  for (const r of full) {
    const n = visible.has(r.id) ? incoming.get(r.id) : null;
    if (n && !r.kind && n.status !== r.status && STATUSES.includes(n.status) && isTermAdmin(user) && r.terminalId === user.terminalId) {
      out.push(Object.assign({}, r, { status: n.status }));
    } else out.push(r);
  }
  const redeems = [];
  for (const n of parsed) {
    if (fullIds.has(n.id)) continue;
    if (n.kind === 'redeem') { redeems.push(n); continue; }
    if (n.kind) return { error: 'That entry can only be made by the server.' };
    if (!profile || n.referrerName !== profile.name) return { error: 'A referral must be submitted under your own name.' };
    const name = clip(n.referredName, 120);
    if (!name) return { error: 'Enter the name of the person you are referring.' };
    out.push({
      id: String(n.id).slice(0, 40), referrerId: user.id, referrerName: profile.name, referrerRole: user.role,
      referredName: name, referredContact: clip(n.referredContact, 120), type: TYPES.includes(n.type) ? n.type : 'staff_commission',
      note: clip(n.note, 500), status: 'pending', terminalId: profile.terminalId || null, date: new Date().toISOString()
    });
  }
  return { merged: out, redeems };
}

module.exports = { checkAndMergeReferrals };
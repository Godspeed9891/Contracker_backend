// src/services/referralWallet.service.js
// Refer & earn, matching the client's page. Everything lives in the 'referrals' collection:
//   a person row (no `kind`)  = who referred whom   { referrerName, referredName, status: pending|approved|rewarded|declined, viaLink, ... }
//   kind:'credit'             = a bonus paid into the referrer's wallet (written by the SERVER only)
//   kind:'redeem'             = wallet money taken as a discount on a job (checked and applied by the server)
//   kind:'skip'               = a cleared job that earned nothing (bonus switched off / size not 20 or 40); stops it paying later
// A terminal's bonus settings are on its terminal record: terminal.referralBonus = { enabled, ft40, ft20 }.
// A job that has had wallet money applied carries job.walletDiscount (total Naira), set by the server only.

const crypto = require('crypto');
const { withTransaction } = require('../config/db');
const { kvGet, kvLock, kvUpsert } = require('../models/kv.model');
const { findUserById } = require('../models/user.model');

const reply = (status, body, changed) => ({ status, body, changed });
const fail = (status, message) => reply(status, { error: message });
const isClient = u => !!u && (u.role === 'importer' || u.role === 'agent');
const norm = s => String(s == null ? '' : s).trim().toLowerCase();
const naira = n => '₦' + Number(n).toLocaleString('en-NG');
const newId = p => p + Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
const ID_OK = /^[A-Za-z0-9_-]{1,40}$/;

// Must stay identical to refCodeOf() in the pages.
function refCodeOf(u) {
  let h = 5381; const s = String((u && u.id) || '');
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return 'REF-' + h.toString(36).toUpperCase().padStart(6, '0').slice(-6);
}
function terminalBonus(t) {
  const b = (t && t.referralBonus) || {};
  const n = (v, d) => (v === undefined || v === null || v === '' || !Number.isFinite(Number(v)) || Number(v) < 0) ? d : Math.round(Number(v));
  return { enabled: b.enabled !== false, ft40: n(b.ft40, 50000), ft20: n(b.ft20, 25000) };
}
const isCleared = c => !!c && c.stageIdx === 14 && !(c.steppedDown && (c.steppedDown.status || c.steppedDown.ever));
const isMineJob = (c, p) => !!p && (norm(c.owner) === norm(p.name) || norm(c.agent) === norm(p.name) || (p.org && (norm(c.owner) === norm(p.org) || norm(c.agent) === norm(p.org))));
const ownsRow = (r, id, name) => r.referrerId ? r.referrerId === id : norm(r.referrerName) === norm(name);

function walletBalance(refs, id, name) {
  let earned = 0, used = 0;
  for (const r of refs) {
    if (!r || !ownsRow(r, id, name)) continue;
    if (r.kind === 'credit') earned += Number(r.amount) || 0;
    if (r.kind === 'redeem') used += Number(r.amount) || 0;
  }
  return earned - used;
}

// ---- sign-up with a referral code (called inside the register transaction, before the new user is pushed) ----
// Sets clean.usedReferralCode only when the code is real, and files the "who referred whom" row.
async function applyReferralCode(client, users, clean, rawCode) {
  const code = String(rawCode || '').trim().toUpperCase().slice(0, 20);
  if (!code || !isClient(clean)) return;
  const ref = users.find(u => u && isClient(u) && u.status === 'active' && refCodeOf(u) === code);
  if (!ref || ref.id === clean.id || ref.terminalId !== clean.terminalId) return;   // the link only works at the referrer's own terminal
  const row = await kvLock(client, 'referrals');
  const refs = (row && row.value) || [];
  refs.push({
    id: newId('r'), referrerId: ref.id, referrerName: ref.name, referrerRole: ref.role, terminalId: clean.terminalId,
    referredName: clean.name, referredUserId: clean.id, referredContact: clean.phone || clean.login || '', type: clean.role,
    note: 'Signed up with ' + ref.name + "'s referral link.", status: 'pending', date: new Date().toISOString(), viaLink: true
  });
  await kvUpsert(client, 'referrals', refs);
  clean.usedReferralCode = code;
}

// ---- paying the bonus ----
// Run after every save of the jobs (and of the referrals). A job pays once, when it reaches Returned Empty (stage 14) and was
// never stepped down. Safe to run again and again. Returns true when a credit was added.
async function settleBonuses(containers) {
  try {
    const cleared = (containers || []).filter(isCleared);
    if (!cleared.length) return false;
    const peek = (await kvGet('referrals')) || [];
    if (!peek.some(r => r && !r.kind)) return false;
    const [users, terms] = await Promise.all([kvGet('users'), kvGet('terminals')]);
    let added = false;
    await withTransaction(async client => {
      const row = await kvLock(client, 'referrals');
      const refs = (row && row.value) || [];
      const done = new Set(refs.filter(r => r && (r.kind === 'credit' || r.kind === 'skip')).map(r => r.jobId));
      const people = refs.filter(r => r && !r.kind && r.status !== 'declined' && (r.viaLink || r.status === 'approved' || r.status === 'rewarded'))
        .sort((a, b) => String(a.date).localeCompare(String(b.date)));
      const fresh = []; let changed = false;
      for (const r of people) {
        const referrer = (users || []).find(u => u && u.id === r.referrerId);
        if (!referrer || !isClient(referrer) || referrer.status !== 'active') continue;
        const ru = r.referredUserId && (users || []).find(u => u && u.id === r.referredUserId);
        const names = new Set([norm(r.referredName)]); if (ru) { names.add(norm(ru.name)); if (ru.org) names.add(norm(ru.org)); }
        names.delete('');
        if (names.has(norm(referrer.name)) || (referrer.org && names.has(norm(referrer.org)))) continue;      // nobody can refer themselves
        const joined = Date.parse(r.date || '');
        for (const c of cleared) {
          if (done.has(c.id) || c.terminalId !== r.terminalId) continue;
          if (!(names.has(norm(c.owner)) || names.has(norm(c.agent)))) continue;
          const made = Date.parse(c.createdAt || '');
          if (Number.isFinite(joined) && Number.isFinite(made) && made < joined) continue;                     // jobs from before the referral do not count
          const b = terminalBonus((terms || []).find(t => t && t.id === c.terminalId));
          const amount = !b.enabled ? 0 : (/40/.test(String(c.size || '')) ? b.ft40 : (/20/.test(String(c.size || '')) ? b.ft20 : 0));
          const base = { id: newId(amount ? 'w' : 's'), referralId: r.id, referrerId: r.referrerId, referrerName: r.referrerName, referrerRole: r.referrerRole,
            terminalId: c.terminalId, referredName: r.referredName, jobId: c.id, containerNumber: c.containerNumber, size: c.size, date: new Date().toISOString() };
          if (amount > 0) { fresh.push(Object.assign(base, { kind: 'credit', amount, status: 'credited' })); r.status = 'rewarded'; added = true; }
          else fresh.push(Object.assign(base, { kind: 'skip', amount: 0, status: b.enabled ? 'no bonus for this size' : 'bonus was switched off' }));
          done.add(c.id); changed = true;
        }
      }
      if (changed) await kvUpsert(client, 'referrals', refs.concat(fresh));
      return changed ? {} : { rollback: true };
    });
    return added;
  } catch (e) {
    console.error('referral bonus check failed:', e);
    return false;
  }
}

// ---- using the wallet ----
// `rows` are the new kind:'redeem' rows the page sent. Each is checked against the real wallet and the real job, then stored,
// and the job's walletDiscount is raised. Returns { status, body, changed } like the other services.
async function applyRedeems(user, rows) {
  if (!isClient(user)) return fail(403, 'Only importers and agents can use the referral wallet.');
  const profile = await findUserById(user.id);
  if (!profile) return fail(404, 'Account not found.');
  try {
    const outcome = await withTransaction(async client => {
      const cRow = await kvLock(client, 'containers');
      const rRow = await kvLock(client, 'referrals');
      const containers = (cRow && cRow.value) || [];
      const refs = (rRow && rRow.value) || [];
      let balance = walletBalance(refs, user.id, profile.name);
      const taken = new Set(refs.map(r => r && r.id));
      for (const n of rows) {
        const amount = Math.floor(Number(n.amount));
        if (!(amount > 0)) return { rollback: true, response: fail(400, 'Enter an amount greater than zero.') };
        const i = containers.findIndex(c => c && c.id === n.jobId);
        if (i < 0) return { rollback: true, response: fail(404, 'That job was not found.') };
        const c = containers[i];
        if (c.terminalId !== profile.terminalId || !isMineJob(c, profile)) return { rollback: true, response: fail(403, 'You can only use your wallet on your own jobs.') };
        if (c.archived || c.stageIdx >= 14 || (c.steppedDown && c.steppedDown.status)) return { rollback: true, response: fail(409, 'A discount can only be added to an active job.') };
        if (amount > balance) return { rollback: true, response: fail(400, 'That is more than your wallet balance (' + naira(balance) + ').') };
        const already = Number(c.walletDiscount) || 0;
        const charge = Number(c.financial && c.financial.processingCharge) || 0;
        if (charge > 0 && already + amount > charge) return { rollback: true, response: fail(400, 'The discount on a job cannot be more than its processing charge (' + naira(charge) + ').') };
        const id = (typeof n.id === 'string' && ID_OK.test(n.id) && !taken.has(n.id)) ? n.id : newId('x');
        taken.add(id); balance -= amount;
        refs.push({ id, kind: 'redeem', referrerId: user.id, referrerName: profile.name, referrerRole: user.role, terminalId: c.terminalId,
          jobId: c.id, containerNumber: c.containerNumber, amount, status: 'applied', date: new Date().toISOString() });
        containers[i] = Object.assign({}, c, { walletDiscount: already + amount, _v: (c._v || 0) + 1 });
      }
      await kvUpsert(client, 'containers', containers);
      await kvUpsert(client, 'referrals', refs);
      return {};
    });
    if (outcome.response) return outcome.response;
    return reply(200, { ok: true }, ['containers', 'referrals']);
  } catch (e) {
    console.error('referral redeem failed:', e);
    return fail(500, 'Could not apply the discount. Please try again.');
  }
}

module.exports = { refCodeOf, terminalBonus, isCleared, applyReferralCode, settleBonuses, applyRedeems };
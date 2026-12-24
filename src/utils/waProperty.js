// Property + site-visit helpers used by the WhatsApp agent (waAiBot.js).
// Properties are one shared catalogue in this app (Property has no tenant scope), so search is over every
// property that is not sold / rented.

const crypto = require('crypto');
const Property = require('../models/Property.model');
const Lead = require('../models/Lead.model');
const { visitAtUTC } = require('./visitStatus');

const IST_MS = 5.5 * 60 * 60 * 1000;
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const FROM_H = Number(process.env.VISIT_HOURS_FROM) || 9;     // agents take visits 9 AM ...
const TO_H = Number(process.env.VISIT_HOURS_TO) || 20;        // ... to 8 PM
const MAX_DAYS = 60;

const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const loose = (s) => esc(String(s).trim()).replace(/\s+/g, '\\s*');          // "shewale wadi" ~ "shewalewadi"

const TYPE_RX = {
  flat: /flat|apartment/i, plot: /plot|land/i, bungalow: /bungalow|villa|row\s*house/i, shop: /shop|commercial|office/i,
};
const PLACE_FIELDS = ['location', 'nearbyLocalities', 'address', 'projectName', 'society'];

// "45 Lakh" / "1.2 Cr" / "4500000" / "25k" -> rupees. null when it cannot be told.
function parsePrice(v) {
  const m = /([\d][\d,]*\.?\d*)\s*(cr|crore|crores|l|lac|lacs|lakh|lakhs|k|thousand)?/i.exec(String(v || ''));
  if (!m) return null;
  const n = parseFloat(m[1].replace(/,/g, ''));
  const unit = (m[2] || '').toLowerCase();
  if (/^cr/.test(unit)) return n * 1e7;
  if (/^l/.test(unit)) return n * 1e5;
  if (/^(k|thousand)/.test(unit)) return n * 1e3;
  return n >= 1000 ? n : null;                      // a bare small number is ambiguous
}

const isRent = (p) => p.listingType === 'Rent';
const priceOf = (p) => parsePrice(isRent(p) ? p.monthlyRent : p.price);

/**
 * wants: { location, type, bhk, intent, max_budget }.  exclude: property ids already offered or declined.
 * Returns { items, exact }.  exact=false means the location matched but the BHK / type did not.
 */
async function findProperties(wants, exclude = []) {
  if (!wants?.location) return { items: [], exact: true };
  const base = { status: { $nin: ['sold', 'rented'] }, listingType: wants.intent === 'rent' ? 'Rent' : { $ne: 'Rent' } };
  if (exclude.length) base._id = { $nin: exclude };

  const place = (text) => ({ $or: PLACE_FIELDS.map((f) => ({ [f]: new RegExp(text, 'i') })) });
  const conds = [];
  if (wants.bhk) {
    const n = /(\d+(?:\.\d+)?)\s*(bhk|rk)/i.exec(wants.bhk);
    if (n) conds.push({ flatConfig: new RegExp(`\\b${esc(n[1])}\\s*${n[2]}`, 'i') });
  }
  const trx = TYPE_RX[wants.type];
  if (trx) conds.push({ $or: [{ propertyType: trx }, { flatConfig: trx }] });

  const loc = loose(wants.location);
  // typo tolerance: "Shewalewadi" should still find "Shewalwadi"
  const prefix = wants.location.trim().length >= 6 ? `\\b${esc(wants.location.trim().slice(0, Math.max(4, Math.ceil(wants.location.trim().length * 0.6))))}` : null;

  const tries = [[loc, true], ...(prefix ? [[prefix, true]] : []), [loc, false], ...(prefix ? [[prefix, false]] : [])];
  for (const [text, strict] of tries) {
    const q = { ...base, $and: [place(text), ...(strict ? conds : [])] };
    let items = await Property.find(q).sort({ createdAt: -1 }).limit(10).lean();
    if (wants.max_budget) items = items.filter((p) => { const x = priceOf(p); return x == null || x <= wants.max_budget * 1.15; });
    if (items.length) return { items: items.slice(0, 5), exact: strict || !conds.length };
  }
  return { items: [], exact: true };
}

const getProperty = (id) => Property.findById(id).lean();

// the same permanent public link the app's "Share" button makes: <base>/p/<token>
async function shareUrl(p) {
  let token = p.shareToken;
  if (!token) {
    do { token = crypto.randomBytes(8).toString('base64url'); } while (await Property.exists({ shareToken: token }));
    await Property.updateOne({ _id: p._id }, { shareToken: token });
  }
  const base = (process.env.BACKEND_URL || process.env.APP_URL || process.env.PUBLIC_BASE_URL || '').replace(/\/$/, '');
  return `${base}/p/${token}`;
}

const money = (v) => (/^\d/.test(String(v || '').trim()) ? `₹${String(v).trim()}` : String(v || '').trim());
const label = (p) => [p.flatConfig, p.propertyType].filter(Boolean).join(' ') || 'property';
const describe = (p) => `${p.projectName ? `${p.projectName}, ` : ''}${p.location} · ${label(p)}`;

// A few facts only (no invented text): what, where, price, possession.
function offerText(p, { exact = true, wants = {}, another = false } = {}) {
  const price = isRent(p) ? (p.monthlyRent ? `${money(p.monthlyRent)}/month rent` : '') : (p.price ? money(p.price) : '');
  const facts = `${p.projectName ? ` (${p.projectName})` : ''}${price ? `, ${price} me` : ''}${p.possession ? `, ${p.possession}` : ''}`;
  if (!exact) {
    const asked = [wants.bhk, wants.type].filter(Boolean).join(' ') || 'aapki requirement';
    return `${wants.location} me ${asked} to abhi nahi hai, lekin ek ${label(p)} hai${facts}. Aap dekhna chahenge?`;
  }
  return `${another ? 'Ek aur option hai: ' : 'Humare paas '}${p.location} me ${another ? '' : 'ek '}${label(p)} hai${facts}. Aap dekhna chahenge?`;
}

/* ───────── site visit ───────── */
// Validates what the customer said against real-world rules and returns the strings the app stores.
function checkVisit(dateISO, time24) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateISO || ''));
  if (!m) return { error: 'bad' };
  const [y, mo, d] = [Number(m[1]), Number(m[2]) - 1, Number(m[3])];
  const day = new Date(Date.UTC(y, mo, d));
  if (day.getUTCMonth() !== mo || day.getUTCDate() !== d) return { error: 'bad' };
  const now = new Date(Date.now() + IST_MS);
  const days = Math.round((day - Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())) / 86400000);
  if (days < 0) return { error: 'past' };
  if (days > MAX_DAYS) return { error: 'far' };
  let time = null;
  if (time24) {
    const t = /^(\d{1,2}):(\d{2})$/.exec(String(time24));
    if (!t) return { error: 'bad' };
    const h = Number(t[1]), mi = Number(t[2]);
    if (h > 23 || mi > 59) return { error: 'bad' };
    if (h < FROM_H || h > TO_H || (h === TO_H && mi > 0)) return { error: 'hours' };
    if (days === 0 && h * 60 + mi <= now.getUTCHours() * 60 + now.getUTCMinutes() + 30) return { error: 'past' };
    time = `${String(h % 12 || 12).padStart(2, '0')}:${String(mi).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
  }
  return { ok: true, date: `${String(d).padStart(2, '0')} ${MON[mo]} ${y}`, time };
}

// a visit the team (or an earlier chat) already fixed for a future time: the bot never overrides it
const hasUpcomingVisit = (lead) => {
  if (!lead.visitorDate || (lead.visitStatus || 'upcoming') !== 'upcoming') return false;
  const at = visitAtUTC(lead.visitorDate, lead.visitorTime);
  return !!at && at.getTime() > Date.now();
};

// Same fields the app's "set visitor date" action writes, so it shows up on the Visitors screen and reminders work.
async function bookVisit(lead, v, note) {
  const had = !!lead.visitorDate;
  const when = `${v.date}${v.time ? ` at ${v.time}` : ''}`;
  await Lead.updateOne({ _id: lead._id, tenantId: lead.tenantId }, {
    $set: { visitorDate: v.date, visitorTime: v.time || '', visitStatus: 'upcoming', visitPromptSent: false },
    $unset: { visitOutcome: 1 },
    $push: {
      visitHistory: { action: had ? 'rescheduled' : 'scheduled', date: v.date, time: v.time || '', prevDate: had ? lead.visitorDate : '',
        prevTime: had ? lead.visitorTime || '' : '', note: note || '', byName: 'WhatsApp AI' },
      timeline: { type: 'whatsapp_ai', description: `AI booked site visit: ${when}${note ? ` (${note})` : ''}` },
    },
  });
  return when;
}

module.exports = { findProperties, getProperty, shareUrl, offerText, describe, label, checkVisit, hasUpcomingVisit, bookVisit, parsePrice, FROM_H, TO_H };

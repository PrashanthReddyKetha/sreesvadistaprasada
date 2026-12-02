// Reads a receipt's text (from a PDF's own text, from text recognition on a photo, or from the server's reading of a
// photo) into one shape, whoever the supplier is:
//
//   { supplier, channel, ref, date, method, layout,
//     items: [{ name, count, qty, unit, fullPence, pricePence, paidPence, status, note }],
//     notes, shelfPence, offersPence, vouchersPence, chargesPence, refundPence, orderTotal, total, warnings }
//
// Three prices per line: fullPence is the shelf price, pricePence is after offers on that line (multibuy, member price,
// 10% off), paidPence is after its share of order-wide vouchers. `total` is what left the account.
// The sums must close: items − vouchers + delivery, fees and bags = order total; order total − refunds = paid.
//
// Layouts with their own reader: Asda orders, Morrisons receipts, Deliveroo grocery receipts, Sujash receipts and
// wholesale invoices (Deli Fresh). Anything else goes through the general online-order and till-receipt rules.

import { SUPPLIERS } from "./util.js";

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const PRICE = "(\\d{1,4}(?:[.,]\\d{1,2})?)";
const P2 = "(\\d{1,5}\\.\\d{2})";
const pence = (s) => Math.round(parseFloat(String(s).replace(",", ".")) * 100);
const r3 = (n) => Math.round(n * 1000) / 1000;
const gbp = (p) => "£" + (p / 100).toFixed(2);
const sumOf = (xs, f) => xs.reduce((a, x) => a + (f(x) || 0), 0);

// Lines from positioned text pieces (pdf.js text items): same height on the page = same line, left to right.
export function linesFromPieces(pieces, tolerance = 3, sep = "  ") {
  const out = [];
  const pages = new Map();
  for (const p of pieces) { if (!pages.has(p.page)) pages.set(p.page, []); pages.get(p.page).push(p); }
  for (const [, ps] of [...pages.entries()].sort((a, b) => a[0] - b[0])) {
    ps.sort((a, b) => b.y - a.y || a.x - b.x);
    let row = [], y = null;
    const flush = () => { if (row.length) out.push(row.sort((a, b) => a.x - b.x).map((p) => p.str.trim()).filter(Boolean).join(sep)); row = []; };
    for (const p of ps) {
      if (!p.str.trim()) continue;
      if (y !== null && Math.abs(p.y - y) > tolerance) flush();
      if (!row.length) y = p.y;
      row.push(p);
    }
    flush();
  }
  return out;
}

// Size of one pack from a product name: "400g", "5 Litres", "4 x 400g", "4 Pints", "Pack of 30". Weights in kg,
// volumes in litres. Eggs are counted, whatever weight is printed.
export function sizeOf(name) {
  const n = String(name).toLowerCase();
  if (/\beggs?\b/.test(n)) {
    const e = n.match(/pack of (\d{1,3})\b/) || n.match(/\b(\d{1,3})\s+(?:[a-z-]+\s+){0,4}eggs?\b/);
    if (e) return { qty: +e[1], unit: "each" };
  }
  const unitOf = (u) => /^(kg|kilos?)$/.test(u) ? ["kg", 1] : /^(g|gm|gms|grams?)$/.test(u) ? ["kg", 0.001]
    : /^(ml)$/.test(u) ? ["L", 0.001] : /^(cl)$/.test(u) ? ["L", 0.01] : /^(l|lt|ltr|litres?|liters?)$/.test(u) ? ["L", 1] : null;
  const U = "(kg|kilos?|g|gm|gms|grams?|ml|cl|l|lt|ltr|litres?|liters?)";
  const pack = n.match(new RegExp(`(\\d+)\\s*x\\s*(\\d+(?:\\.\\d+)?)\\s*${U}\\b`));
  if (pack) { const u = unitOf(pack[3]); if (u) return { qty: r3(+pack[1] * +pack[2] * u[1]), unit: u[0] }; }
  const all = [...n.matchAll(new RegExp(`(\\d+(?:\\.\\d+)?)\\s*${U}\\b`, "g"))];
  if (all.length) { const m = all[all.length - 1]; const u = unitOf(m[2]); if (u) return { qty: r3(+m[1] * u[1]), unit: u[0] }; }
  const pints = n.match(/(\d+(?:\.\d+)?)\s*pints?\b/);
  if (pints) return { qty: r3(+pints[1] * 0.56826), unit: "L" };
  const pcs = n.match(/pack of (\d{1,3})\b/) || n.match(/(\d+)\s*(?:pcs|pieces|pack|pk|ea)\b/);
  if (pcs) return { qty: +pcs[1], unit: "each" };
  if (/\bbunch(es)?\b/.test(n)) return { qty: 1, unit: "bunch" };
  return null;
}

function normalise(line) {
  return String(line)
    .replace(/[€]/g, "£")
    .replace(/(\d)[oO](\d)/g, "$10$2").replace(/(\d)[oO](\d)/g, "$10$2").replace(/([.,]\d)[oO]\b/g, "$10")
    .replace(/(\d) ?[.,] ?(\d{2})\b/g, "$1.$2")
    .replace(/[|]/g, " ")
    .replace(/\s+$/g, "");
}

export function findSupplier(text, extra = []) {
  const t = text.toLowerCase();
  const rules = [["Deli Fresh", /deli\s*fresh/], ["Sainsbury's", /sainsbury/], ["Sujash", /\bsujash\b|\bsuja'?s\b/], ["Morrisons", /morrisons/],
    ["Co-op", /\bco-?op\b/], ["Costco", /costco/], ["Booker", /\bbooker\b/],
    ...SUPPLIERS.filter((s) => !/sainsbury|sujash|morrisons|co-op|deli fresh/i.test(s)).map((s) => [s, new RegExp(`\\b${s.toLowerCase()}\\b`)])];
  for (const s of extra) if (s && s.length >= 3) rules.unshift([s, new RegExp(`\\b${s.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`)]);
  for (const [name, rx] of rules) if (rx.test(t)) return name;
  return null;
}

export function findDate(text) {
  const t = text.toLowerCase();
  const MON = "(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?";
  let m = t.match(new RegExp(`\\b(\\d{1,2})\\s*${MON},?\\s*(\\d{4})\\b`));
  if (m) return ymd(+m[3], MONTHS[m[2]], +m[1]);
  m = t.match(new RegExp(`\\b${MON}\\s+(\\d{1,2}),?\\s+(\\d{4})\\b`));          // "Nov 26, 2026"
  if (m) return ymd(+m[3], MONTHS[m[1]], +m[2]);
  m = t.match(/\b(\d{1,2})[/.](\d{1,2})[/.](\d{2,4})\b/) || t.match(/(?:^|[^\d-])(\d{1,2})-(\d{1,2})-(\d{4})\b/);
  if (m) { let y = +m[3]; if (y < 100) y += 2000; return ymd(y, +m[2], +m[1]); }
  m = t.match(/\b(20\d{2})-(\d{2})-(\d{2})\b/);
  if (m) return ymd(+m[1], +m[2], +m[3]);
  return null;
}
function ymd(y, mo, d) {
  if (!(y >= 2000 && y <= 2100 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31)) return null;
  const dt = new Date(y, mo - 1, d);
  if (dt.getMonth() !== mo - 1) return null;
  return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

// A total is money: it has a £ sign or pence, so "your total plus 5%" is not one.
const MONEY = "(?:£\\s?(\\d{1,5}(?:\\.\\d{1,2})?)|(\\d{1,5}\\.\\d{2}))";
export function findTotal(lines) {
  let best = null;
  for (const raw of lines) {
    const l = normalise(raw).toLowerCase();
    if (/(sub ?-?total|shopping total|total before|savings|saved|multibuy|vat|points|items?\b.*total)/.test(l)) continue;
    const m = l.match(new RegExp(`\\b(total|balance due|amount due|to pay|grand total|total to pay|amount paid)\\b[^\\d£-]*${MONEY}`));
    if (m) best = pence(m[2] ?? m[3]);
  }
  if (best != null) return best;
  for (const raw of lines) {                        // the card payment line, if there is no total line
    const m = normalise(raw).toLowerCase().match(new RegExp(`\\b(visa|mastercard|debit|contactless|card)\\b.*?${MONEY}\\s*$`));
    if (m) best = pence(m[2] ?? m[3]);
  }
  return best;
}

const pounds = (l) => [...l.matchAll(/£\s?(\d+(?:\.\d{1,2})?)/g)].map((x) => pence(x[1]));
function amount(L, rx) { for (const l of L) { const m = l.match(rx); if (m) return pence(m[1]); } return null; }
const AMT = "£\\s?(\\d+(?:\\.\\d{1,2})?)";
const MINUS = "[−–-]";

// Shares an amount between lines in proportion to their price, to the penny.
function share(total, lines, weightOf) {
  const base = sumOf(lines, weightOf);
  if (!lines.length || base <= 0) return lines.map(() => 0);
  const out = lines.map((x) => Math.round(total * weightOf(x) / base));
  let biggest = 0;
  lines.forEach((x, i) => { if (weightOf(x) > weightOf(lines[biggest])) biggest = i; });
  out[biggest] += total - out.reduce((a, b) => a + b, 0);
  return out;
}

// Order-wide vouchers land on each line that does not already say what was paid for it.
export function spreadVouchers(items, vouchersPence) {
  const open = items.filter((i) => i.paidPence == null);
  if (!open.length) return items;
  const given = sumOf(items.filter((i) => i.paidPence != null), (i) => i.pricePence - i.paidPence);
  const left = Math.min(Math.max(0, (vouchersPence || 0) - given), sumOf(open, (i) => Math.max(0, i.pricePence)));
  const shares = share(left, open, (i) => Math.max(0, i.pricePence));
  open.forEach((i, k) => { i.paidPence = i.pricePence - shares[k]; });
  return items;
}

// ---- Asda online order ----
// "3 x Product 400g  £9.60" then "0.4kg  £4.13": the shelf price, then the price after the order's vouchers.
// "Any 2 for £5" under a line is a multibuy. "You ordered … We sent …" is a substitution: only what was sent counts.
const ONLINE_ITEM = /^(\d{1,3})\s*x\s+(.+)$/i;
const OFFER = /(?:any\s+)?(\d+)\s+for\s+£\s?(\d+(?:\.\d{1,2})?)/i;

function readAsda(lines) {
  const L = lines.map((l) => normalise(l).trim());
  const NOISE = /^(https?:\/\/|\d{2}\/\d{2}\/\d{4}, \d{2}:\d{2})/i;
  const STOP = /^(you ordered|we sent|rest of order|substitutes|shopping total|delivery cost|write a review|total\b)|\(\d+ items?\)/i;
  const SIZE = /^(\d+(?:\.\d+)?)\s?(kg|g|lt|l|ml|cl|ea|m)\b/i;
  const items = [], notes = [];
  let mode = "", ordered = "";
  for (let i = 0; i < L.length; i++) {
    const l = L[i];
    if (/^you ordered$/i.test(l)) { mode = "ordered"; continue; }
    if (/^we sent$/i.test(l)) { mode = "sent"; continue; }
    const m = l.match(ONLINE_ITEM);
    if (!m) continue;
    const count = +m[1];
    let name = m[2]; const prices = [];
    const cut = name.search(/\s+£\s?\d/);
    if (cut >= 0) { prices.push(...pounds(name.slice(cut))); name = name.slice(0, cut); }
    name = name.trim();
    let offer = null, line = null, unavailable = false;
    for (let j = i + 1, seen = 0; j < L.length && seen < 6; j++) {
      const x = L[j];
      if (NOISE.test(x)) continue;
      if (ONLINE_ITEM.test(x) || STOP.test(x)) break;
      seen++;
      if (/not available/i.test(x)) { unavailable = true; continue; }
      const o = x.match(OFFER);
      if (o) { offer = [+o[1], pence(o[2])]; continue; }
      const s = x.match(SIZE);
      if (s && !line) line = [parseFloat(s[1]), s[2].toLowerCase()];
      prices.push(...pounds(x));
    }
    const was = mode; mode = "";
    if (was === "ordered") { ordered = `${count} x ${name}`; continue; }
    if (unavailable) { notes.push(`Not available, not charged: ${count} x ${name}`); continue; }
    // The pack size printed under the name fills in when the name has none; a count ("15ea") beats a weight.
    let size = sizeOf(name);
    if (line) {
      const [q, u] = line;
      const under = u === "ea" ? { qty: q, unit: "each" } : u === "m" ? null : sizeOf(`${q}${u}`);
      if (under && (!size || (u === "ea" && q > 1))) size = under;
    }
    if (was === "sent") {
      if (prices.length) items.push({ name, count, size, paid: prices[0], sub: true, note: ordered ? `Sent instead of ${ordered}` : "Substitute" });
      ordered = "";
      continue;
    }
    if (!prices.length || !name) continue;
    const full = prices[0];
    let price = full;
    if (offer && count >= offer[0]) price = Math.round(Math.floor(count / offer[0]) * offer[1] + (count % offer[0]) * (full / count));
    items.push({ name, count, size, full, price, paid: prices.length > 1 ? prices[prices.length - 1] : price, note: offer ? `Any ${offer[0]} for ${gbp(offer[1])}` : "" });
  }
  const shopping = amount(L, new RegExp(`^shopping total\\s*${AMT}`, "i"));
  // A substitute shows only what was paid for it; its shelf price is what is left of the shopping total.
  const subs = items.filter((it) => it.sub);
  if (subs.length) {
    const pool = shopping != null ? shopping - sumOf(items.filter((it) => !it.sub), (it) => it.full) : null;
    const paid = sumOf(subs, (it) => it.paid);
    const fulls = pool != null && pool >= paid ? share(pool, subs, (it) => it.paid) : subs.map((it) => it.paid);
    subs.forEach((it, k) => { it.full = it.price = fulls[k]; });
  }
  if (L.some((l) => /we sometimes have to swap items/i.test(l))) notes.push("Saved before delivery: the total is Asda's estimate and can still change");
  const total = amount(L, new RegExp(`^total\\s*${AMT}`, "i"));
  const day = L.find((l) => /\b(mon|tue|wed|thu|fri|sat|sun)[a-z]*\s+\d{1,2}\s+[a-z]{3,}\s+\d{4}/i.test(l));
  return {
    supplier: "Asda", layout: "Asda order", method: "card",
    ref: (L.join("\n").match(/\bOrder:\s*(\d{8,})/i) || [])[1] || "",
    date: findDate(day || L.join("\n")),
    items, notes,
    offers: amount(L, new RegExp(`^multibuy savings\\s*${MINUS}?\\s*${AMT}`, "i")) || 0,
    vouchers: amount(L, new RegExp(`^evouchers?\\s*${MINUS}?\\s*${AMT}`, "i")) || 0,
    charges: amount(L, new RegExp(`^delivery cost\\s*${AMT}`, "i")) || 0,
    total, paid: amount(L, new RegExp(`^\\W*\\d{4}\\s+${AMT}\\s*$`)) ?? total,
  };
}

// ---- Morrisons.com receipt ----
// "Product (5kg)  £5.00/each  10  £50.00": the price each is already the offer price; offer savings and vouchers are
// order totals. Missing, substituted and returned lines sit in their own table and were not charged.
function readMorrisons(lines) {
  const L = lines.map((l) => normalise(l).trim());
  const items = [], notes = [];
  const start = L.findIndex((l) => /^your items/i.test(l));
  for (let i = start + 1; start >= 0 && i < L.length; i++) {
    if (/use by dates above/i.test(L[i])) break;
    const m = L[i].match(new RegExp(`^(.+?)\\s+£${P2}\\s?\\/\\s?(each|kg)\\s+(\\d+(?:\\.\\d+)?)\\s+£${P2}\\s*\\*?$`, "i"));
    if (!m) continue;
    let name = m[1].trim();
    const paren = name.match(/\s*\(([^)]*)\)\s*$/);
    if (paren) { name = name.slice(0, paren.index).trim(); if (!sizeOf(name) && sizeOf(paren[1])) name += " " + paren[1]; }
    if (/kg/i.test(m[3])) items.push({ name, count: 1, weight: parseFloat(m[4]), price: pence(m[5]) });
    else items.push({ name, count: Math.max(1, Math.round(+m[4])), price: pence(m[5]), check: pence(m[2]) * Math.round(+m[4]) !== pence(m[5]) });
  }
  const from = L.findIndex((l) => /^changes to your order/i.test(l));
  let kind = "";
  for (let i = from + 1; from >= 0 && i < L.length; i++) {
    const l = L[i];
    if (/^(what price do i pay|your items)/i.test(l)) break;
    if (/^missing items/i.test(l)) { kind = "Not delivered, not charged"; continue; }
    if (/^substituted items/i.test(l)) { kind = "Out of stock, a substitute was offered"; continue; }
    if (/^returns/i.test(l)) { kind = "Returned"; continue; }
    const m = l.match(/^(.+?)\s+(-?\d+)\s+(-?\d+)\s+(-|\d+)\s+£/);
    if (m && kind) notes.push(`${kind}: ${+m[2] > 1 ? m[2] + " x " : ""}${m[1].replace(/\b(\S+)\s+\1$/i, "$1")}`);
  }
  const plus = (rx) => amount(L, rx) || 0;
  return {
    supplier: "Morrisons", layout: "Morrisons receipt", method: "card",
    ref: (L.join("\n").match(/order reference:\s*(\d+)/i) || [])[1] || "",
    date: findDate(L.find((l) => /slot booked/i.test(l)) || L.join("\n")),
    items, notes,
    offers: plus(new RegExp(`^offer savings[^£]*${MINUS}\\s?${AMT}`, "i")),
    vouchers: sumOf(L, (l) => { const m = l.match(new RegExp(`^voucher[^£]*${MINUS}\\s?${AMT}`, "i")); return m ? pence(m[1]) : 0; }),
    charges: plus(new RegExp(`slot charge\\s+\\+?\\s?${AMT}`, "i")) + plus(new RegExp(`^carrier bag charges[^£]*\\+?\\s?${AMT}`, "i"))
      - plus(new RegExp(`carrier bags returned[^£]*${MINUS}\\s?${AMT}`, "i")),
    total: amount(L, new RegExp(`^total charge\\s+${AMT}`, "i")),
  };
}

// ---- Deliveroo grocery receipt ----
// "2.0  Product  £13.00" (the total for that quantity), long names wrap onto the next line. The shop is the supplier;
// the service fee and bags are charges. The tax invoice on the second page repeats the fees and is not read.
function readDeliveroo(lines) {
  const L = lines.map((l) => normalise(l).trim());
  const items = [];
  let charges = 0, vouchers = 0, total = null, subtotal = null, done = false;
  const at = L.findIndex((l) => /^order receipt/i.test(l));
  for (let i = at + 1; at >= 0 && i < L.length; i++) {
    const l = L[i];
    let m = l.match(new RegExp(`^total\\s+${AMT}$`, "i"));
    if (m) { total = pence(m[1]); break; }
    if (/^(quantity\b|restaurant subtotal|deliveroo subtotal)/i.test(l)) {
      if (/^restaurant subtotal/i.test(l)) subtotal = pounds(l)[0] ?? null;
      if (/subtotal/i.test(l)) done = true;
      continue;
    }
    m = l.match(new RegExp(`^(.+?)\\s+(${MINUS})?\\s?£${P2}$`));
    const q = !done && l.match(new RegExp(`^(\\d+(?:\\.\\d+)?)\\s+(.+?)\\s+£${P2}$`));
    if (q) { items.push({ name: q[2].trim(), count: Math.max(1, Math.round(+q[1])), price: pence(q[3]) }); continue; }
    if (m && done) { if (m[2] || /discount|promo|credit|voucher|offer/i.test(m[1])) vouchers += pence(m[3]); else charges += pence(m[3]); continue; }
    if (!done && items.length && !/£/.test(l)) items[items.length - 1].name += " " + l;
  }
  const text = L.join("\n");
  const shopAt = L.findIndex((l) => /^restaurant\b/i.test(l));
  const shop = shopAt >= 0 ? (L[shopAt + 1] || "").split(/\s{2,}/)[0].split(/\s+-\s+/)[0].trim() : "";
  return {
    supplier: findSupplier(shop) || shop.replace(/\b([A-Z])([A-Z]+)\b/g, (_, a, b) => a + b.toLowerCase()) || "Deliveroo",
    channel: "Deliveroo", layout: "Deliveroo receipt", method: "card",
    ref: (text.match(/order number:\s*#?(\d+)/i) || [])[1] || "",
    date: findDate((text.match(/order date:\s*([\d/.-]+)/i) || [])[1] || text),
    items, notes: [], offers: 0, vouchers, charges, total,
    unlisted: subtotal != null ? Math.max(0, subtotal - sumOf(items, (it) => it.price)) : 0,     // the shop's subtotal can be more than its lines
  };
}

// ---- Sujash receipt ----
// "Product 1Kg  £6.84", the price before the discount struck through beneath it, then "2 x £3.42" and the discount's
// name ("10% OFF OVER £30 (10%)", "Buy 1 Get 1 Free (100%)"). A long name wraps before the "2 x" line. A free line
// joins the same product above it. Struck-through print reads badly from a photo, so a struck price is only believed
// when it agrees with the discount named; otherwise the shelf price is worked out from the discount.
function readSujash(lines) {
  const L = lines.map((l) => normalise(l).trim().replace(/\s{2,}/g, " ")).filter(Boolean);
  const start = L.findIndex((l) => /^sale\b/i.test(l));
  let end = L.findIndex((l) => /^sub ?total\b/i.test(l));
  if (end < 0) end = L.findIndex((l) => /^order total\b/i.test(l));
  if (end < 0) end = L.length;
  const QTY = new RegExp(`^(\\d{1,3})\\s*x\\s*£?\\s?${P2}(.*)$`, "i");
  const HEAD = new RegExp(`^(.*[A-Za-z].*?)\\s+£\\s?${P2}$`);
  const rows = [];
  let cur = null;
  for (let i = start + 1; i < end; i++) {
    const l = L[i];
    let m = l.match(QTY);
    if (m) { if (cur) { cur.count = +m[1]; cur.each = pence(m[2]); cur.was.push(...pounds(m[3])); cur.closed = true; } continue; }
    m = l.match(HEAD);
    if (m) {
      const p = pence(m[2]);
      // no "2 x" line yet and a higher price beside the text: the name's second line with the struck-through price
      if (cur && !cur.closed && p > cur.price && p <= cur.price * 2.5) { cur.name += " " + m[1].trim(); cur.was.push(p); continue; }
      cur = { name: m[1].trim(), price: p, was: [], count: 1 }; rows.push(cur);
      continue;
    }
    if (!cur) continue;
    m = l.match(new RegExp(`^£\\s?${P2}$`));
    if (m) { cur.was.push(pence(m[1])); continue; }
    if (cur.closed || /%\)?\s*$/.test(l)) {
      const pct = l.match(/(\d{1,3})\s?%\)?\s*$/);
      if (pct) cur.pct = +pct[1];
      cur.closed = true;
      if (!/^\(\d+%\)$/.test(l) && /%|\b(off|free|buy)\b/i.test(l)) cur.disc = ((cur.disc ? cur.disc + " " : "") + l.replace(/\s*\(\d+%\)\s*$/, "")).trim();
      continue;
    }
    if (l.length <= 48) { cur.was.push(...pounds(l)); cur.name += " " + l.replace(/\s*£\S*$/, "").trim(); }
  }
  const items = [];
  for (const r of rows) {
    const prev = items[items.length - 1];
    if (r.price === 0 && prev && prev.name.toLowerCase() === r.name.toLowerCase()) {       // the free one of a buy-one-get-one
      prev.full += Math.round(prev.price / prev.count) * r.count; prev.count += r.count;
      prev.note = r.disc || "Free with the one above";
      continue;
    }
    const expected = r.pct > 0 && r.pct < 100 ? r.price / (1 - r.pct / 100) : null;
    const struck = r.was.filter((w) => w > r.price && w <= r.price * 2.5);
    let full = r.price, about = false;
    if (expected) {
      full = struck.find((w) => Math.abs(w - expected) <= Math.max(2, expected * 0.03)) || 0;
      if (!full) { full = Math.round(expected); about = true; }
    } else if (struck.length) full = struck[0];
    items.push({ name: r.name.replace(/\s{2,}/g, " ").trim(), count: r.count, full, price: r.price,
      note: (r.disc || "") + (about ? " (shelf price worked out from the discount)" : ""), check: !!r.each && r.each * r.count !== r.price, noQty: !r.each });
  }
  const text = L.join("\n");
  const total = amount(L, new RegExp(`^order total\\s*£?\\s?${P2}`, "i")) ?? amount(L, new RegExp(`^sub ?total\\s*£?\\s?${P2}`, "i"))
    ?? amount(L.slice(end), new RegExp(`^£\\s?${P2}$`));
  const cash = amount(L, new RegExp(`^cash\\s+£?\\s?${P2}`, "i"));
  return {
    supplier: "Sujash", layout: "Sujash receipt", method: cash != null ? "cash" : "card",
    ref: (text.match(/receipt:?\s*#\s?([\w-]+)/i) || [])[1] || "",
    date: findDate(L.slice(end).join("\n")) || findDate(text),
    items, notes: [], offers: 0, vouchers: 0, charges: 0, total,
    paid: amount(L, new RegExp(`^card\\s+£?\\s?${P2}`, "i")) ?? cash ?? total,
  };
}

// ---- Wholesale invoice (Deli Fresh) ----
// "2.00  Loose Tomato  8.50  0.00  17.00": quantity, description, unit price, VAT, net. Sold by the box or sack:
// where the name carries no weight the unit is "box" and the app fills in the weight the owner taught it.
function readInvoice(lines, extraSuppliers) {
  const L = lines.map((l) => normalise(l).trim());
  const items = [];
  for (const l of L) {
    const m = l.match(new RegExp(`^(\\d{1,3}(?:\\.\\d{1,2})?)\\s+(.*[A-Za-z].*?)\\s+£?${P2}\\s+£?${P2}\\s+£?${P2}$`));
    if (!m) continue;
    const q = parseFloat(m[1]), unit = pence(m[3]), vat = pence(m[4]), net = pence(m[5]);
    const name = m[2].trim();
    const whole = Number.isInteger(q);
    items.push({ name, count: whole ? q : 1, weight: whole ? undefined : q, box: !sizeOf(name), price: net + vat, check: Math.abs(Math.round(q * unit) - net) > 1 });
  }
  const text = L.join("\n");
  const total = amount(L, new RegExp(`invoice total\\s*£?\\s*${P2}`, "i")) ?? amount(L, new RegExp(`total balance\\s*£?\\s*${P2}`, "i")) ?? findTotal(L);
  return {
    supplier: findSupplier(text, extraSuppliers) || "", layout: "Supplier invoice", method: /bank transfer|via bank|sort code/i.test(text) ? "bank" : "card",
    ref: (text.match(/invoice\s*(?:no|number|#)\.?\s*:?\s*([A-Z0-9-]{3,})/i) || [])[1] || "",
    date: findDate((text.match(/invoice date\s*:?\s*([\d/.-]+)/i) || [])[1] || "") || findDate(text.replace(/sort code:?\s*[\d-]+/gi, "")),
    items, notes: [], offers: 0, vouchers: 0, charges: 0, total,
  };
}

// ---- Any other online order ("3 x Product 400g" with the full line price; Tesco, Sainsbury's) ----
function readOnline(lines, extraSuppliers) {
  const items = [];
  for (let i = 0; i < lines.length; i++) {
    const m = normalise(lines[i]).match(ONLINE_ITEM);
    if (!m) continue;
    const count = +m[1];
    let name = m[2], prices = [];
    const cut = name.search(/£\s?\d/);
    if (cut >= 0) { prices.push(...pounds(name.slice(cut))); name = name.slice(0, cut); }
    let offer = null;
    for (let j = i + 1; j < Math.min(lines.length, i + 5); j++) {
      const l = normalise(lines[j]);
      if (ONLINE_ITEM.test(l) || /\(\d+ items?\)|total|delivery/i.test(l)) break;
      const o = l.match(OFFER);
      if (o) { offer = [+o[1], pence(o[2])]; continue; }
      prices.push(...pounds(l));
    }
    name = name.trim().replace(/\s{2,}.*$/, "");
    if (!prices.length || !name) continue;
    const full = prices[0];
    let price = full;
    if (offer && count >= offer[0]) price = Math.round(Math.floor(count / offer[0]) * offer[1] + (count % offer[0]) * (full / count));
    items.push({ name, count, full, price });
  }
  const text = lines.join("\n");
  return { supplier: findSupplier(text, extraSuppliers) || "", layout: "online order", date: findDate(text), items, notes: [], loose: true, total: findTotal(lines) };
}

// ---- Any other till receipt: one product per line with its price at the end, quantity, weight and discount lines ----
const SKIP = /\b(sub ?-?total|total|balance|change|cash|card|visa|mastercard|maestro|amex|debit|credit|contactless|chip|pin|auth|vat|tax|tendered|due|paid|refund|points|clubcard points|nectar points|merchant|terminal|tel|phone|www|http|thank|receipt|store|till|cashier|served|items? sold|no of items|qty|reg no|vat no|ref|transaction|aid|pan|approved|copy|customer)\b/i;
const DISCOUNT = /\b(discount|offer|saving|savings|price cut|reduced|clubcard price|nectar price|lidl plus|coupon|promo|multibuy|deal)\b/i;

function readTill(lines, extraSuppliers) {
  const items = [];
  const last = () => items[items.length - 1];
  const near = (a, b) => Math.abs(a - b) <= 2;
  // Tills print quantity and weight lines either above or below the product, so each is matched by its price.
  let pendingName = null, pendingQty = null;
  for (const raw of lines) {
    const l = normalise(raw).trim();
    if (!l) continue;
    // "2 x £1.29" / "2 @ 1.29": a quantity and unit price
    let m = l.match(new RegExp(`^(\\d{1,3})\\s*[x@*]\\s*£?\\s?${PRICE}(?:\\s+£?\\s?${PRICE})?\\s*[A-Z*]?$`, "i"));
    if (m) {
      const q = { count: +m[1], each: pence(m[2]) };
      if (last() && last().count === 1 && near(last().price, q.count * q.each)) last().count = q.count;
      else pendingQty = q;
      continue;
    }
    // "0.512 kg @ £2.50/kg  1.28": a weighed item, its name usually on the line above
    m = l.match(new RegExp(`(\\d+[.,]\\d+)\\s*kg\\s*@\\s*£?\\s?(\\d+[.,]\\d{2})\\s*\\/\\s*kg(?:\\s+£?\\s?${PRICE})?`, "i"));
    if (m) {
      const weight = parseFloat(m[1].replace(",", "."));
      const price = m[3] ? pence(m[3]) : Math.round(weight * pence(m[2]));
      if (pendingName) items.push({ name: pendingName, count: 1, weight, price, full: price });
      else if (last() && near(last().price, price)) last().weight = weight;
      else items.push({ name: "Loose item", count: 1, weight, price, full: price });
      pendingName = null;
      continue;
    }
    m = l.match(new RegExp(`^(.*?[A-Za-z].*?)\\s+(-)?\\s?£?\\s?${PRICE}\\s*(-)?\\s*(?:[A-Z]{1,2}|\\*)?$`));
    if (!m) {
      if (/[A-Za-z]{3}/.test(l) && !SKIP.test(l) && l.length <= 40) pendingName = l;
      continue;
    }
    const name = m[1].replace(/\s+£$/, "").trim();
    const value = pence(m[3]) * (m[2] || m[4] ? -1 : 1);
    if (DISCOUNT.test(name) || value < 0) { if (last()) { last().price -= Math.abs(value); last().note = name; } continue; }
    if (SKIP.test(name) || name.replace(/[^A-Za-z]/g, "").length < 2) continue;
    if (!/[.,]\d{2}$/.test(m[3])) continue;          // a till price always has pence
    let count = 1, clean = name;
    const lead = clean.match(/^(\d{1,2})\s*x?\s+(?=[A-Za-z])/i);
    if (lead && +lead[1] <= 30) { count = +lead[1]; clean = clean.slice(lead[0].length); }
    if (pendingQty && near(value, pendingQty.count * pendingQty.each)) count = pendingQty.count;
    pendingQty = null; pendingName = null;
    items.push({ name: clean, count, price: value, full: value });
  }
  const text = lines.join("\n");
  return { supplier: findSupplier(text, extraSuppliers) || "", layout: "till receipt", date: findDate(text), items: items.filter((it) => it.price > 0), notes: [], loose: true, total: findTotal(lines) };
}

// ---- The same checks and sums for every layout ----
function finish(r) {
  const warnings = [];
  const items = r.items.map((it) => {
    const count = Math.max(1, it.count || 1);
    const size = it.size || sizeOf(it.name);
    const [qty, unit] = it.weight ? [r3(it.weight), "kg"] : size ? [r3(size.qty * count), size.unit] : [count, it.box ? "box" : "each"];
    const price = Math.max(0, it.price ?? 0);
    return { name: count > 1 ? `${count} x ${it.name}` : it.name, count, qty, unit, fullPence: Math.max(it.full ?? price, price), pricePence: price,
      paidPence: it.paid ?? null, status: "", note: (it.note || "").trim(), check: !!it.check, noQty: !!it.noQty };
  });
  const goods = sumOf(items, (i) => i.pricePence);
  const lineOffers = sumOf(items, (i) => i.fullPence - i.pricePence);
  let offers = Math.max(r.offers || 0, lineOffers);
  if (r.offers && lineOffers && Math.abs(r.offers - lineOffers) > 1) {
    warnings.push(`The offers on the lines come to ${gbp(lineOffers)} but the receipt says ${gbp(r.offers)}.`);
    offers = r.offers;
  }
  // Offer savings printed only as one figure for the order: on a one-line receipt they belong to that line.
  if (offers > lineOffers && items.length === 1) items[0].fullPence += offers - lineOffers;
  const charges = r.charges || 0;
  let vouchers = r.vouchers || 0;
  const printed = sumOf(items.filter((i) => i.paidPence != null), (i) => i.pricePence - i.paidPence);
  if (!vouchers && printed > 0) vouchers = printed;
  spreadVouchers(items, vouchers);
  const shared = sumOf(items, (i) => i.pricePence - i.paidPence);
  if (Math.abs(shared - vouchers) > items.length) warnings.push(`The vouchers on the lines come to ${gbp(shared)} but the receipt says ${gbp(vouchers)}.`);
  const expected = goods - vouchers + charges;
  let orderTotal = r.total;
  if (orderTotal == null) { orderTotal = items.length ? expected : null; if (items.length) warnings.push("No total was found on the receipt: the amount is the items added up. Check it against the receipt."); }
  else if (r.unlisted > 0 && Math.abs(expected + r.unlisted - orderTotal) <= 2) {
    warnings.push(`The receipt lists items worth ${gbp(goods)} but charges ${gbp(goods + r.unlisted)} for them: ${gbp(r.unlisted)} is not shown on any line. The amount paid is right; the lines explain all but that.`);
  } else if (items.length && Math.abs(expected - orderTotal) > 2) {
    warnings.push(r.loose && expected < orderTotal
      ? `The items read add up to ${gbp(expected)}; the receipt total is ${gbp(orderTotal)}. Some lines may be missing, or the rest is delivery and bags.`
      : `The items, vouchers and charges add up to ${gbp(expected)} but the receipt total is ${gbp(orderTotal)}. Check the prices.`);
  }
  const paid = r.paid ?? orderTotal;
  let refund = 0;
  if (paid != null && orderTotal != null && paid < orderTotal) {
    refund = orderTotal - paid;
    const hit = items.filter((i) => i.paidPence === refund);
    if (hit.length === 1) { hit[0].status = "refunded"; hit[0].note = (hit[0].note ? hit[0].note + ". " : "") + "Refunded: the card was charged without it"; }
    warnings.push(`The card was charged ${gbp(paid)}, ${gbp(refund)} less than the order total` + (hit.length === 1 ? `: “${hit[0].name}” looks refunded.` : ". Mark what was refunded."));
  }
  for (const i of items) if (i.check) warnings.push(`Check “${i.name}”: its quantity and price do not multiply out.`);
  const blind = items.filter((i) => i.noQty).map((i) => `“${i.name}”`);
  if (blind.length) warnings.push(`The “2 x” line under ${blind.join(", ")} could not be read, so 1 is assumed. Check the quantity.`);
  return {
    supplier: r.supplier || null, channel: r.channel || "", ref: r.ref || "", date: r.date || null, method: r.method || "", layout: r.layout,
    items: items.map(({ check, noQty, ...i }) => i), notes: r.notes || [], // eslint-disable-line no-unused-vars
    shelfPence: goods + offers, offersPence: offers, vouchersPence: vouchers, chargesPence: charges, refundPence: refund,
    orderTotal, total: paid, warnings,
  };
}

export function parseReceipt(lines, extraSuppliers = []) {
  const text = lines.join("\n");
  const count = (rx) => lines.filter((l) => rx.test(normalise(l).trim())).length;
  let raw;
  if (/roofoods|deliveroo/i.test(text) && /order receipt/i.test(text)) {
    raw = readDeliveroo(lines);
    // Deliveroo's refund for an earlier order: amounts in brackets. Not a purchase; it belongs on that order's expense.
    const back = lines.some((l) => /^\s*refund\s*$/i.test(l)) && text.match(/^\s*Total\s+\(£(\d+\.\d{2})\)/mi);
    if (back) return { ...finish({ ...raw, items: [], total: null, unlisted: 0, layout: "Deliveroo refund" }), refundOfPence: pence(back[1]) };
  }
  else if (/morrisons\.com receipt|wm morrison/i.test(text)) raw = readMorrisons(lines);
  else if (/\basda\b/i.test(text) && count(ONLINE_ITEM) >= 1 && /shopping total|order:\s*\d/i.test(text)) raw = readAsda(lines);
  else if (/sujash/i.test(text) && /\bsale\b|sub ?total|order total/i.test(text)) raw = readSujash(lines);
  else if (/deli\s*fresh/i.test(text) || (/unit price/i.test(text) && /net amt|vat amt/i.test(text))) raw = readInvoice(lines, extraSuppliers);
  else if (count(ONLINE_ITEM) >= 2 && count(new RegExp(`^\\d{1,3}\\s*x\\s*£?\\s?${P2}`, "i")) < 2) raw = readOnline(lines, extraSuppliers);
  else raw = readTill(lines, extraSuppliers);
  return finish(raw);
}

// The server's reading of a photo (routes/expenses.py `read`) in the same shape, through the same checks.
export function fromServer(j, extraSuppliers = []) {
  const n = (v) => (Number.isFinite(v) && v > 0 ? Math.round(v) : 0);
  const items = (j.items || []).filter((it) => it && String(it.name || "").trim()).map((it) => {
    const name = String(it.name).trim().replace(/^\d{1,3}\s*x\s+/i, "");
    const price = n(it.price_pence);
    return { name, count: Math.max(1, n(it.packs) || 1), weight: it.weight_kg > 0 ? it.weight_kg : undefined, box: !!it.box && !sizeOf(name),
      full: Math.max(n(it.shelf_pence), price), price, note: String(it.discount_note || "").trim() };
  });
  const supplier = String(j.supplier || "").trim();
  return finish({
    supplier: findSupplier(supplier, extraSuppliers) || supplier, channel: String(j.bought_through || "").trim(), ref: String(j.order_ref || "").trim(),
    date: /^\d{4}-\d{2}-\d{2}$/.test(j.date || "") ? j.date : null, method: ["card", "bank", "cash"].includes(j.payment) ? j.payment : "",
    layout: "read by Claude", items, notes: (j.not_delivered || []).map((s) => `Not delivered: ${s}`),
    offers: n(j.offers_pence), vouchers: n(j.vouchers_pence), charges: n(j.charges_pence),
    total: n(j.total_pence) || null, paid: n(j.charged_pence) || null,
  });
}

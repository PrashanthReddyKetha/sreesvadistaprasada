// Receipt rules and names: node --test expenses-app/tests
// The figures below were worked out by hand from the owner's own receipts (2 Dec 2026); receipts.mjs holds their text.
import test from "node:test";
import assert from "node:assert/strict";
import { parseReceipt, fromServer, spreadVouchers, linesFromPieces, sizeOf, findDate } from "../js/parse.js";
import { standardize, cleanName, brandOf, isPersonal, boxSize } from "../js/names.js";
import { canonSupplier } from "../js/util.js";
import * as R from "./receipts.mjs";

const sum = (xs, k) => xs.reduce((a, x) => a + x[k], 0);
const line = (r, name) => r.items.find((i) => i.name.includes(name));
// Every receipt must close: lines − vouchers + charges = order total, and order total − refund = paid.
function closes(r) {
  assert.equal(sum(r.items, "pricePence") - r.vouchersPence + r.chargesPence, r.orderTotal, "lines, vouchers and charges make the order total");
  assert.equal(r.orderTotal - r.refundPence, r.total, "order total less refunds is what was paid");
  assert.equal(sum(r.items, "pricePence") - sum(r.items, "paidPence"), r.vouchersPence, "the vouchers are shared over the lines to the penny");
  assert.equal(r.shelfPence - r.offersPence, sum(r.items, "pricePence"), "shelf price less offers is the lines");
}
const head = (r) => [r.supplier, r.channel, r.date, r.ref, r.total];
const money = (r) => [r.shelfPence, r.offersPence, r.vouchersPence, r.chargesPence, r.refundPence, r.total];

test("Asda 24 Oct: multibuys come off the line, the voucher is shared, sizes multiply out", () => {
  const r = parseReceipt(R.ASDA_24OCT_A);
  assert.deepEqual(head(r), ["Asda", "", "2026-10-24", "70000080459923", 3212]);
  assert.deepEqual(money(r), [6498, 436, 3000, 150, 0, 3212]);
  assert.equal(r.items.length, 12);
  assert.deepEqual(r.warnings, []);
  closes(r);
  const peas = line(r, "Chick Peas");
  assert.deepEqual([peas.count, peas.qty, peas.unit, peas.fullPence, peas.pricePence, peas.paidPence, peas.note], [10, 4, "kg", 650, 400, 202, "Any 5 for £2.00"]);
  assert.deepEqual([line(r, "Cheddar").pricePence, line(r, "Cashews").pricePence, line(r, "Sunflower Oil").qty], [820, 350, 15]);
});

test("Asda 24 Oct, second order: a substitute counts once, sizes come from the line under the name", () => {
  const r = parseReceipt(R.ASDA_24OCT_B);
  assert.deepEqual(money(r), [6154, 0, 3000, 150, 0, 3304]);
  assert.equal(r.items.length, 17);
  closes(r);
  assert.equal(line(r, "Mission 10 Original"), undefined);                 // what was ordered but not sent is not a purchase
  const wraps = line(r, "MISSION DELI WRAPS");
  assert.deepEqual([wraps.qty, wraps.unit, wraps.fullPence, wraps.paidPence, wraps.note], [12, "each", 234, 118, "Sent instead of 1 x Mission 10 Original Wraps 612g"]);
  assert.deepEqual([line(r, "Easy Cook").qty, line(r, "Easy Cook").unit], [4, "kg"]);
  assert.deepEqual([line(r, "Salad Tomatoes").qty, line(r, "Avocados").qty, line(r, "Chickpeas in Water").qty], [60, 8, 4]);
  assert.deepEqual([line(r, "Mozzarella").pricePence, line(r, "Mozzarella").paidPence], [110, 110]);   // one price printed: no voucher share
});

test("Asda 13 Nov: a pack with no size in its name takes it from the line below", () => {
  const r = parseReceipt(R.ASDA_13NOV);
  assert.deepEqual(head(r), ["Asda", "", "2026-11-13", "70000084197153", 3347]);
  assert.deepEqual(money(r), [6197, 0, 3000, 150, 0, 3347]);
  closes(r);
  assert.deepEqual(r.items.map((i) => [i.qty, i.unit, i.paidPence]), [[11.9, "kg", 1885], [4.4, "kg", 561], [3, "kg", 751]]);
});

test("Asda 19 Nov: unavailable lines are left out, and the card charged less means a refund", () => {
  const r = parseReceipt(R.ASDA_19NOV);
  assert.deepEqual(money(r), [5394, 0, 2070, 150, 1300, 2174]);
  assert.equal(r.orderTotal, 3474);
  assert.equal(r.items.length, 14);
  closes(r);
  assert.deepEqual(r.notes, ["Not available, not charged: 1 x Riya's Wholemeal Chapatti 800g"]);
  const rice = line(r, "TROPHY RICE");
  assert.deepEqual([rice.status, rice.paidPence, rice.qty], ["refunded", 1300, 10]);
  assert.match(r.warnings[0], /charged £21\.74, £13\.00 less .* “TROPHY RICE BSMTI 10KG” looks refunded/);
  assert.deepEqual([line(r, "Yummy Eggs").qty, line(r, "Yummy Eggs").unit, line(r, "Milk").unit, line(r, "Riya's Wholemeal").qty], [60, "each", "L", 20]);
  assert.equal(r.items.filter((i) => /Riya's Wholemeal/.test(i.name)).length, 1);
});

test("Asda 2 Dec: an order not delivered yet is marked as an estimate", () => {
  const r = parseReceipt(R.ASDA_2DEC);
  assert.deepEqual(money(r), [6314, 294, 3000, 150, 0, 3170]);
  closes(r);
  const sub = line(r, "LAILA LONG GRAIN");
  assert.deepEqual([sub.count, sub.qty, sub.fullPence, sub.paidPence], [4, 20, 3360, 1686]);
  assert.deepEqual([line(r, "Fairy").pricePence, line(r, "Cling Film").unit, line(r, "Cling Film").qty], [600, "each", 4]);
  assert.match(r.notes[0], /before delivery/);
});

test("Morrisons 7 Nov: the total is the total charge, ten bags are 50 kg, the missing two are a note", () => {
  const r = parseReceipt(R.MORRISONS_7NOV);
  assert.deepEqual(head(r), ["Morrisons", "", "2026-11-07", "1870716962028", 3000]);
  assert.deepEqual(money(r), [9000, 4000, 2000, 0, 0, 3000]);
  closes(r);
  assert.deepEqual(r.items.map((i) => [i.name, i.count, i.qty, i.unit, i.fullPence, i.pricePence, i.paidPence]),
    [["10 x Shankar Andhra Sonamasoori Rice 5kg", 10, 50, "kg", 9000, 5000, 3000]]);
  assert.deepEqual(r.notes, ["Not delivered, not charged: 2 x Shankar Andhra Sonamasoori Rice 5kg"]);
});

test("Morrisons 27 Nov: returned and out-of-stock lines are not purchases; slot and bags are charges", () => {
  const r = parseReceipt(R.MORRISONS_27NOV);
  assert.deepEqual(head(r), ["Morrisons", "", "2026-11-27", "1863978106295", 3185]);
  assert.deepEqual(money(r), [6655, 1650, 2000, 180, 0, 3185]);
  closes(r);
  assert.deepEqual(r.items.map((i) => [i.name, i.qty, i.unit, i.pricePence]),
    [["3 x Kohinoor Gold Basmati Rice 5kg", 15, "kg", 2400], ["3 x Morrisons Sunflower Oil 3L", 9, "L", 1305], ["2 x Pura Refined Sunflower Oil 5L", 10, "L", 1300]]);
  assert.deepEqual(r.notes, ["Returned: Laila Basmati Rice 5kg", "Out of stock, a substitute was offered: Laila Basmati Rice 10kg"]);
});

test("Deliveroo, Co-op 14 Oct: the shop is the supplier, fees are charges, the tax-invoice page is ignored", () => {
  const r = parseReceipt(R.DELIVEROO_COOP_14OCT);
  assert.deepEqual(head(r), ["Co-op", "Deliveroo", "2026-10-14", "51229752263", 3286]);
  assert.deepEqual(money(r), [2955, 0, 0, 331, 0, 3286]);
  assert.deepEqual(r.warnings, []);
  closes(r);
  assert.deepEqual(r.items.map((i) => [i.name, i.qty, i.unit, i.pricePence]), [
    ["2 x Co-op Space to Thrive British Large Whole Chicken", 2, "each", 1300], ["2 x Co-op Greek Style Natural Yogurt 500g", 1, "kg", 260],
    ["2 x Co-op British Chicken Thigh Fillets 500G", 1, "kg", 1140], ["Co-op Onions 3 Pack", 3, "each", 110], ["Co-op Cauliflower", 1, "each", 145]]);
});

test("Deliveroo, Co-op 20 Oct: the receipt's own lines fall £2.19 short of its subtotal, and the app says so", () => {
  const r = parseReceipt(R.DELIVEROO_COOP_20OCT);
  assert.deepEqual(head(r), ["Co-op", "Deliveroo", "2026-10-20", "51241446885", 4336]);
  assert.equal(sum(r.items, "pricePence"), 3691);
  assert.equal(r.chargesPence, 426);
  assert.match(r.warnings[0], /lists items worth £36\.91 but charges £39\.10 for them: £2\.19 is not shown on any line/);
  assert.deepEqual([line(r, "Eggs").name, line(r, "Eggs").qty, line(r, "Eggs").unit], ["Co-op Honest Value 10 Mixed Weight Free Range Eggs 440g", 10, "each"]);
  assert.equal(isPersonal(line(r, "Cider").name), true);
});

test("Deliveroo refund: amounts in brackets are money back on an earlier order, not a purchase", () => {
  const r = parseReceipt(["REFUND", "Recipient  Roofoods Limited", "Restaurant  Order number: #51241446885", "Co-op - Bradwell - High Street  Order date: 20/10/2026",
    "Order receipt (information only)", "Quantity  Item  Total", "0.0913  Co-op Space to Thrive British Large Whole  (£0.79)", "Chicken",
    "0.1371  Thatchers Vintage Founder's Cider 500ml  (£0.59)", "Restaurant subtotal  (£1.98)", "Service Fee  (£0.00)", "Deliveroo subtotal  (£1.98)", "Total  (£1.98)",
    "Credit Note", "Total  £0.00  £0.00  £0.00", "Reason for adjustment: consumer refund"]);
  assert.deepEqual([r.layout, r.supplier, r.channel, r.ref, r.date, r.refundOfPence, r.items.length, r.total], ["Deliveroo refund", "Co-op", "Deliveroo", "51241446885", "2026-10-20", 198, 0, null]);
});

test("Deliveroo, Sujash 15 Nov", () => {
  const r = parseReceipt(R.DELIVEROO_SUJASH_15NOV);
  assert.deepEqual(head(r), ["Sujash", "Deliveroo", "2026-11-15", "51322366466", 1416]);
  assert.deepEqual(money(r), [1242, 0, 0, 174, 0, 1416]);
  closes(r);
  assert.deepEqual([line(r, "Ginger").qty, line(r, "Curry Leaves").qty, line(r, "Onion").qty], [0.5, 0.1, 4]);
});

// The Sujash account receipt (26 Nov), as its text reads when clean.
const SUJASH = ["SUJASH", "www.sujash.co.uk", "SALE",
  "Clearence - 0.50p  £1.00", "2 x £0.50",
  "Balaji Wheelos 55g  £1.80", "2 x £0.90  £1.98", "10% OFF OVER £30 (10%)",
  "Anna's Multigrain Fresh Instant  £6.84", "Dosa and Idli Batter 1Kg  £7.58", "2 x £3.42", "10% OFF OVER £30 (10%)",
  "Ktc Sunflower Oil 5Ltr-POS  £7.99", "1 x £7.99",
  "Top-Op Aam Papad | Mango Bar  £2.25", "200g  £2.49", "1 x £2.25", "10% OFF OVER £30 (10%)",
  "Taj Frozen Drumsticks 340g  £9.00", "5 x £1.80  £9.95", "10% OFF OVER £30 (10%)",
  "Haldiram Pulka Roti (Pack of 30)  £5.29", "1 x £5.29",
  "Haldiram Pulka Roti (Pack of 30)  £0.00", "1 x £0.00  £5.29", "Pulka roti 900g- Buy 1 Get 1 Free", "(100%)",
  "Fresh Eggs Large (Pack of 30)  £3.99", "1 x £3.99",
  "Subtotal  £38.16", "ORDER TOTAL", "£38.16", "Card  £38.16", "Sold to: Test Customer", "Nov 26, 2026, 06:11 PM", "Receipt: #13-25760", "Thanks For Shopping With Us"];

test("Sujash receipt: struck-through prices, 10% off and buy-one-get-one-free", () => {
  const r = parseReceipt(SUJASH);
  assert.deepEqual(head(r), ["Sujash", "", "2026-11-26", "13-25760", 3816]);
  assert.deepEqual(money(r), [4556, 740, 0, 0, 0, 3816]);
  assert.deepEqual(r.warnings, []);
  closes(r);
  assert.deepEqual(r.items.map((i) => [i.name, i.count, i.qty, i.unit, i.fullPence, i.pricePence]), [
    ["2 x Clearence - 0.50p", 2, 2, "each", 100, 100], ["2 x Balaji Wheelos 55g", 2, 0.11, "kg", 198, 180],
    ["2 x Anna's Multigrain Fresh Instant Dosa and Idli Batter 1Kg", 2, 2, "kg", 758, 684], ["Ktc Sunflower Oil 5Ltr-POS", 1, 5, "L", 799, 799],
    ["Top-Op Aam Papad Mango Bar 200g", 1, 0.2, "kg", 249, 225], ["5 x Taj Frozen Drumsticks 340g", 5, 1.7, "kg", 995, 900],
    ["2 x Haldiram Pulka Roti (Pack of 30)", 2, 60, "each", 1058, 529], ["Fresh Eggs Large (Pack of 30)", 1, 30, "each", 399, 399]]);
  assert.equal(line(r, "Pulka").note, "Pulka roti 900g- Buy 1 Get 1 Free");
});

test("Sujash receipt read from a photo: a garbled struck price is not believed, a lost '2 x' line does not swallow the next product", () => {
  const r = parseReceipt(["SUJASH", "SALE", "Balaji Wheelos 55g £1.80", "2x £0.90 £98", "10% OFF OVER £30 (10%)",
    "Anna's Multigrain Fresh Instant £6.84", "Dosa and Idli Batter 1Kg £758", "10% OFF OVER £30 (10%)", "Ktc Sunflower Oil 5Ltr-POS £7.99", "1x £7.99",
    "Subtotal £16.63", "Card £16.63", "Nov 26, 2026, 06:11 PM"]);
  assert.deepEqual(r.items.map((i) => [i.name, i.fullPence, i.pricePence]),
    [["2 x Balaji Wheelos 55g", 200, 180], ["Anna's Multigrain Fresh Instant Dosa and Idli Batter 1Kg", 760, 684], ["Ktc Sunflower Oil 5Ltr-POS", 799, 799]]);
  assert.match(r.items[0].note, /worked out from the discount/);
  assert.equal(r.total, 1663);
  assert.match(r.warnings.join(" "), /“2 x” line under “Anna's Multigrain Fresh Instant Dosa and Idli Batter 1Kg” could not be read, so 1 is assumed/);
});

// The Deli Fresh invoices (17 and 22 Nov), as their text reads when clean.
const DELI = ["DELI FRESH FRUIT & VEG.", "1 NEW ROAD, SANDY, SG19 1NX.", "BANK DETAILS:", "NAME: DELI FRESH FOOD FARM LTD", "SORT CODE: 04-06-05", "TIDE BUSINESS BANK",
  "Invoice Date  17/11/2026", "Account Ref  SREESVAD", "- PLEASE PAY YOUR OUTSTANDING BALANCE UPON DELIVERY VIA BANK -",
  "Quantity  Description  Unit Price  Vat Amt  Net Amt",
  "1.00  Vine Tomato 5Kg  8.50  0.00  8.50", "1.00  Ginger  15.50  0.00  15.50", "1.00  Garlic Loose  17.50  0.00  17.50", "1.00  Lime  13.50  0.00  13.50",
  "1.00  Coriander  7.50  0.00  7.50", "1.00  Carrot Box  6.50  0.00  6.50", "1.00  Okra  19.50  0.00  19.50", "1.00  Onion 9 Kg  4.99  0.00  4.99", "1.00  Mint  9.50  0.00  9.50",
  "Vat Total  £  0.00", "Invoice Total  £  102.99", "Balance Forward  £  0.00", "Total Balance  £  102.99"];

test("Deli Fresh invoice: quantity × unit price, paid by bank, boxes with no weight stay boxes", () => {
  const r = parseReceipt(DELI);
  assert.deepEqual([r.supplier, r.date, r.method, r.total], ["Deli Fresh", "2026-11-17", "bank", 10299]);    // the date is not the sort code
  assert.deepEqual(r.warnings, []);
  closes(r);
  assert.deepEqual(r.items.map((i) => [i.name, i.qty, i.unit, i.pricePence]), [["Vine Tomato 5Kg", 5, "kg", 850], ["Ginger", 1, "box", 1550], ["Garlic Loose", 1, "box", 1750],
    ["Lime", 1, "box", 1350], ["Coriander", 1, "box", 750], ["Carrot Box", 1, "box", 650], ["Okra", 1, "box", 1950], ["Onion 9 Kg", 9, "kg", 499], ["Mint", 1, "box", 950]]);
});

test("box weights: the owner's figures, and her own once she sets one", () => {
  assert.deepEqual(["Ginger", "Garlic Loose", "Lime", "Loose Tomato", "Vine Tomato", "Okra", "Kenya Chilli", "Carrot Box"].map((n) => boxSize(n).qty), [10, 7, 4.5, 6.5, 5, 4, 2, 10]);
  assert.equal(boxSize("Coriander"), null);
  assert.deepEqual(boxSize("Coriander", { coriander: { qty: 30, unit: "bunch" } }), { qty: 30, unit: "bunch" });
});

test("a photo read on the server goes through the same checks", () => {
  const r = fromServer({ supplier: "DELI FRESH FRUIT & VEG", bought_through: "", order_ref: "", date: "2026-11-22", payment: "bank", not_delivered: [],
    items: [{ name: "Loose Tomato", packs: 2, shelf_pence: 1700, price_pence: 1700, weight_kg: 0, box: true, discount_note: "" },
      { name: "Onion 10 Kg", packs: 1, shelf_pence: 499, price_pence: 499, weight_kg: 0, box: true, discount_note: "" },
      { name: "Coriander", packs: 1, shelf_pence: 950, price_pence: 950, weight_kg: 0, box: true, discount_note: "" },
      { name: "Kenya Chilli", packs: 1, shelf_pence: 1250, price_pence: 1250, weight_kg: 0, box: true, discount_note: "" }],
    offers_pence: 0, vouchers_pence: 0, charges_pence: 0, total_pence: 4399, charged_pence: 0 });
  assert.deepEqual([r.supplier, r.date, r.method, r.total], ["Deli Fresh", "2026-11-22", "bank", 4399]);
  assert.deepEqual(r.warnings, []);
  closes(r);
  assert.deepEqual(r.items.map((i) => [i.name, i.qty, i.unit]), [["2 x Loose Tomato", 2, "box"], ["Onion 10 Kg", 10, "kg"], ["Coriander", 1, "box"], ["Kenya Chilli", 1, "box"]]);
  // a misread price cannot slip through: the lines no longer make the total
  const bad = fromServer({ supplier: "Sujash", date: "2026-11-26", items: [{ name: "Desi Paneer Block 1Kg", packs: 1, shelf_pence: 699, price_pence: 699 }], total_pence: 599 });
  assert.match(bad.warnings[0], /add up to £6\.99 but the receipt total is £5\.99/);
});

test("vouchers are shared to the penny, and lines that already say what was paid keep it", () => {
  const rows = [{ pricePence: 2400, paidPence: null }, { pricePence: 1305, paidPence: null }, { pricePence: 1300, paidPence: null }];
  spreadVouchers(rows, 2000);
  assert.deepEqual(rows.map((x) => x.paidPence), [1440, 784, 781]);
  const mixed = [{ pricePence: 1000, paidPence: 600 }, { pricePence: 1000, paidPence: null }];
  spreadVouchers(mixed, 700);
  assert.deepEqual(mixed.map((x) => x.paidPence), [600, 700]);
});

test("till receipt: quantity, weight and discount lines land on the right product", () => {
  const r = parseReceipt(["LIDL", "24/10/26 14:32", "TRS TOOR DAL 2KG  5.99", "2 x 1.29", "CURRY LEAVES  2.58", "ONIONS LOOSE",
    "0.850 kg @ £1.20/kg  1.02", "CORIANDER BUNCH  0.79", "OFFER SAVING  -0.20", "SUBTOTAL  10.38", "TOTAL  £10.18", "VISA CONTACTLESS  10.18"]);
  assert.deepEqual([r.supplier, r.date, r.total, r.offersPence], ["Lidl", "2026-10-24", 1018, 20]);
  closes(r);
  assert.deepEqual(r.items.map((i) => [i.name, i.qty, i.unit, i.fullPence, i.pricePence]), [
    ["TRS TOOR DAL 2KG", 2, "kg", 599, 599], ["2 x CURRY LEAVES", 2, "each", 258, 258], ["ONIONS LOOSE", 0.85, "kg", 102, 102], ["CORIANDER BUNCH", 1, "bunch", 79, 59]]);
});

test("text recognition slips: £ read as €, a letter O in a price; 'total plus 5%' is not a total", () => {
  const r = parseReceipt(["LIDL", "Sunflower Oil 1L  €1.8O A", "TOTAL  1.80"]);
  assert.equal(r.items[0].pricePence, 180);
  assert.equal(r.supplier, "Lidl");
  assert.equal(parseReceipt(["Tesco", "a pre-authorisation amount of your total plus 5% was held", "Milk 2L  1.65", "Total to pay £1.65"]).total, 165);
});

test("lines are rebuilt from positions", () => {
  const lines = linesFromPieces([{ page: 1, x: 500, y: 100, str: "£5.99" }, { page: 1, x: 10, y: 101, str: "Toor dal 2kg" }, { page: 1, x: 10, y: 80, str: "Total" }]);
  assert.deepEqual(lines, ["Toor dal 2kg  £5.99", "Total"]);
});

test("pack sizes and dates", () => {
  assert.deepEqual(sizeOf("KTC Coconut Milk 400ml"), { qty: 0.4, unit: "L" });
  assert.deepEqual(sizeOf("Heera Chana Dal 4 x 500g"), { qty: 2, unit: "kg" });
  assert.deepEqual(sizeOf("Sunflower Oil 5 Litres"), { qty: 5, unit: "L" });
  assert.deepEqual(sizeOf("Haldiram Pulka Roti (Pack of 30)"), { qty: 30, unit: "each" });
  assert.deepEqual(sizeOf("Yummy Eggs 15 Mixed Weight Eggs 805g"), { qty: 15, unit: "each" });
  assert.deepEqual(sizeOf("ASDA Whole British Milk 4 Pints"), { qty: 2.273, unit: "L" });
  assert.deepEqual(sizeOf("Fresh Mint (Bunch)"), { qty: 1, unit: "bunch" });
  assert.equal(sizeOf("Curry leaves"), null);
  assert.equal(findDate("Nov 26, 2026, 06:11 PM"), "2026-11-26");
  assert.equal(findDate("Saturday 07 November 2026"), "2026-11-07");
  assert.equal(findDate("SORT CODE: 04-06-05"), null);
});

test("names: Telugu, Hindi and English names meet; her own names win", () => {
  assert.equal(standardize("TRS Kandi Pappu 2kg").standard, "Toor dal");
  assert.equal(standardize("Arhar Dal 1kg").standard, "Toor dal");
  assert.equal(standardize("Coconut Milk 400ml").standard, "Coconut milk");
  assert.equal(standardize("Chick Peas in Salted Water 400g").standard, "Chickpeas (tinned)");
  assert.equal(standardize("British Salted Butter 250g").standard, "Butter");
  assert.equal(standardize("Frozen Okra 1kg").standard, "Okra (frozen)");
  assert.equal(standardize("Mystery Spice Mix 100g").source, "guess");
  const learned = { [cleanName("Surya Whole Baby Okra 300g")]: "Baby okra" };
  assert.equal(standardize("3 x Surya Whole Baby Okra 300g", learned).standard, "Baby okra");
});

test("names from these receipts, brands, and what starts as personal", () => {
  const std = (n) => standardize(n).standard;
  assert.deepEqual(["10 x Shankar Andhra Sonamasoori Rice 5kg", "TROPHY RICE BSMTI 10KG", "4 x LAILA LONG GRAIN EXTRA 5KG", "Haldiram Pulka Roti (Pack of 30)",
    "7 x ASDA Succulent Large Chicken 1.7kg", "5 x ASDA British Chicken Drum Fillets", "Aachi Chicken Curry Masala 100g", "Taj Frozen Drumsticks 340g",
    "ASDA Organic Organic Spring Onions", "JUST ESSENTIALS by ASDA Cooking Peppers 700g", "Kenya Chilli", "Sujash Daria Dal 3kg"].map(std),
  ["Sona Masoori rice", "Basmati rice", "Long grain rice", "Chapati", "Whole chicken", "Chicken drumsticks", "Chicken masala", "Drumsticks (frozen)",
    "Spring onions", "Peppers", "Green chillies", "Roasted chana dal (daria)"]);
  assert.deepEqual(["3 x KTC Pure Sunflower Oil 5 Litres", "JUST ESSENTIALS by ASDA Onions 1kg", "The BAKERY at ASDA The Bakery Soft White Toastie", "2 x Co-op Greek Style Natural Yogurt 500g",
    "RIYAS FROZEN CHAPATI PLAIN 20PK", "Loose Tomato"].map(brandOf), ["KTC", "Asda Just Essentials", "The Bakery at Asda", "Co-op", "Riya's", ""]);
  assert.deepEqual(["3 x Thatchers Vintage Founder's Cider 500ml", "2 x Balaji Wheelos 55g", "Top-Op Aam Papad | Mango Bar 200g", "Nutella Hazelnut Chocolate Spread Jar 1000g",
    "Taj Crushed Ginger 400g", "Top-Op Dry Rose Petals 100g"].map((n) => isPersonal(n)), [true, true, true, false, false, false]);
  assert.equal(isPersonal("Nutella Hazelnut Chocolate Spread Jar 1000g", { [cleanName("Nutella Hazelnut Chocolate Spread Jar 1000g")]: true }), true);
  assert.deepEqual(["Sujas", "SUJASH", "co-op", "Deli Fresh Fruit & Veg", "Asda"].map(canonSupplier), ["Sujash", "Sujash", "Co-op", "Deli Fresh", "Asda"]);
});

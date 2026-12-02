"""Reading a photographed receipt with Claude, for the owner's expense app.

Owner, 2 Dec 2026: photos of receipts may be read on the server when the phone is online. This is the one AI use that
is on while `ai_ops.AI_OFF` keeps the others off, so it has its own switch and its own monthly limits here. PDFs with
their own text never come here (the app reads those itself, on the phone), and with no signal, no API key or the limit
reached the app falls back to reading the photo on the phone.

What is sent: the receipt image only. What comes back: the lines and totals as data; the app checks the arithmetic
(lines, vouchers and charges against the total) before the owner saves anything. Every call is written to `ai_usage`
with the purpose "receipt", so Admin shows what it cost.
"""
import json
import logging
import os
from datetime import datetime

import anthropic

from ai_ops import estimate_cost, record_usage
from database import db

logger = logging.getLogger(__name__)

MODEL = "claude-haiku-5-5"
RECEIPTS_ON = True
MONTHLY_RECEIPT_CAP = 300
MONTHLY_RECEIPT_COST_CAP_USD = 3.00
PURPOSE = "receipt"

RECEIPT_SCHEMA = {
    "type": "object",
    "properties": {
        "supplier": {"type": "string", "description": "The shop or supplier the goods came from. For an order placed through Deliveroo, Uber Eats or Just Eat this is the shop, not the app."},
        "bought_through": {"type": "string", "description": "The delivery app the order was placed through, or an empty string."},
        "order_ref": {"type": "string", "description": "The order, receipt or invoice number as printed, or an empty string."},
        "date": {"type": "string", "description": "The purchase, delivery or invoice date as YYYY-MM-DD, or an empty string if none is printed."},
        "payment": {"type": "string", "enum": ["card", "bank", "cash", "unknown"]},
        "items": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "name": {"type": "string", "description": "The product name exactly as printed, pack size included, wrapped lines joined, without a leading quantity."},
                    "packs": {"type": "integer", "description": "How many were bought."},
                    "shelf_pence": {"type": "integer", "description": "The line's price before any discount, in pence."},
                    "price_pence": {"type": "integer", "description": "The line's price after discounts printed on that line, in pence. 0 for a free line."},
                    "weight_kg": {"type": "number", "description": "The weight in kg for loose goods sold by weight; 0 otherwise."},
                    "box": {"type": "boolean", "description": "True when sold by the box, sack or crate with no weight in the name (a wholesale invoice)."},
                    "discount_note": {"type": "string", "description": "The printed name of the discount on this line, or an empty string."},
                },
                "required": ["name", "packs", "shelf_pence", "price_pence", "weight_kg", "box", "discount_note"],
                "additionalProperties": False,
            },
        },
        "not_delivered": {"type": "array", "items": {"type": "string"}, "description": "Lines printed but not supplied or not charged: unavailable, missing, replaced by a substitute, returned."},
        "offers_pence": {"type": "integer", "description": "Savings from offers printed as one figure for the order (multibuy savings, offer savings); 0 if none."},
        "vouchers_pence": {"type": "integer", "description": "Vouchers, coupons or credit taken off the whole order; 0 if none."},
        "charges_pence": {"type": "integer", "description": "Delivery, service fee, bags and tip added together; 0 if none."},
        "total_pence": {"type": "integer", "description": "The order or invoice total as printed; 0 if none is printed."},
        "charged_pence": {"type": "integer", "description": "The amount charged to the card or paid, when printed separately from the total; otherwise 0."},
    },
    "required": ["supplier", "bought_through", "order_ref", "date", "payment", "items", "not_delivered", "offers_pence", "vouchers_pence",
                 "charges_pence", "total_pence", "charged_pence"],
    "additionalProperties": False,
}

SYSTEM = (
    "You read shop receipts, online grocery orders and supplier invoices for a small food business in the United Kingdom "
    "and return what is printed as data. The business records exactly what each product cost, so every digit matters: "
    "read each figure character by character, and where a quantity, a unit price and a line total are all printed, make "
    "sure they multiply out before you answer. Never invent a line or a figure; if a figure cannot be read, use 0.\n\n"
    "All money is in pence: £4.99 is 499. Dates on UK receipts are day/month/year.\n\n"
    "Lines: one entry for each product actually supplied and charged. A struck-through or 'was' price is the shelf price; "
    "the price beside it is what the line cost. Where a discount is its own line under a product (10% off, price cut, "
    "member price), take it off that product's price and name it in discount_note. A free item (buy one get one free) "
    "stays as its own line with price 0 and its normal price as the shelf price. In a substitution keep only what was "
    "sent, and list what was ordered but not supplied in not_delivered.\n\n"
    "Totals: fees, bags and delivery are charges, never product lines. Vouchers that apply to the whole order are "
    "vouchers, not line discounts. If the picture is not a receipt, return no items and zeros.\n\n"
    "The receipt may arrive as several overlapping strips, top to bottom. Lines in the overlap appear twice: count each once."
)


async def month_to_date(now=None) -> dict:
    now = now or datetime.utcnow()
    start = now.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    rows = await db.ai_usage.find({"at": {"$gte": start}, "purpose": PURPOSE}, {"_id": 0}).to_list(None)
    used = [r for r in rows if r.get("input_tokens") or r.get("output_tokens")]
    return {"calls": len(used), "cost_usd": round(sum(r.get("cost_usd") or 0 for r in rows), 4),
            "call_cap": MONTHLY_RECEIPT_CAP, "cost_cap_usd": MONTHLY_RECEIPT_COST_CAP_USD}


async def allowed() -> tuple:
    if not RECEIPTS_ON:
        return False, "reading receipts on the server is switched off"
    if not os.environ.get("ANTHROPIC_API_KEY"):
        return False, "AI is not set up on the server (no API key)"
    used = await month_to_date()
    if used["calls"] >= used["call_cap"]:
        return False, f"this month's limit of {used['call_cap']} receipts read on the server has been reached"
    if used["cost_usd"] >= used["cost_cap_usd"]:
        return False, f"this month's limit of ${used['cost_cap_usd']:.2f} for reading receipts has been reached"
    return True, ""


async def read(images: list) -> dict:
    """`images` is [{"type": media type, "data": base64}], top of the receipt first. Returns {"ok", "receipt" | "why"}."""
    ok, why = await allowed()
    if not ok:
        return {"ok": False, "why": why}
    content = [{"type": "image", "source": {"type": "base64", "media_type": i["type"], "data": i["data"]}} for i in images]
    content.append({"type": "text", "text": "Read this receipt." if len(images) == 1 else f"Read this receipt. It is in {len(images)} overlapping strips, top first."})
    client = anthropic.AsyncAnthropic(timeout=90.0, max_retries=1)
    try:
        response = await client.messages.create(
            model=MODEL,
            max_tokens=16000,
            system=SYSTEM,
            output_config={"format": {"type": "json_schema", "schema": RECEIPT_SCHEMA}},
            messages=[{"role": "user", "content": content}],
        )
    except anthropic.RateLimitError:
        await record_usage(PURPOSE, MODEL, 0, 0, "rate limited")
        return {"ok": False, "why": "the AI service was busy"}
    except anthropic.APIStatusError as e:
        logger.error("receipt read failed: %s", e)
        await record_usage(PURPOSE, MODEL, 0, 0, f"error {e.status_code}")
        return {"ok": False, "why": f"the AI service returned an error ({e.status_code}); check the account's credit"}
    except anthropic.APIConnectionError:
        await record_usage(PURPOSE, MODEL, 0, 0, "could not connect")
        return {"ok": False, "why": "the AI service could not be reached"}

    usage = response.usage
    if response.stop_reason == "refusal":
        await record_usage(PURPOSE, response.model, usage.input_tokens, usage.output_tokens, "declined")
        return {"ok": False, "why": "the AI declined to read this picture"}
    if response.stop_reason == "max_tokens":
        await record_usage(PURPOSE, response.model, usage.input_tokens, usage.output_tokens, "cut short")
        return {"ok": False, "why": "the receipt was too long to read in one go"}
    text = next((b.text for b in response.content if b.type == "text"), "")
    try:
        receipt = json.loads(text)
    except json.JSONDecodeError:
        await record_usage(PURPOSE, response.model, usage.input_tokens, usage.output_tokens, "unreadable answer")
        return {"ok": False, "why": "the AI's answer could not be read"}
    await record_usage(PURPOSE, response.model, usage.input_tokens, usage.output_tokens, "answered")
    return {"ok": True, "receipt": receipt, "cost_usd": estimate_cost(usage.input_tokens, usage.output_tokens, response.model)}

"""The expense app's copy on the server: admin only, sync by number, later edit wins, receipts round-trip."""
from tests.conftest import run, token

ADMIN = lambda: token("admin1", "admin")  # noqa: E731


def expense(**kw):
    return {"date": "2026-10-24", "amountPence": 3212, "category": "ingredients", "method": "card", "supplier": "Asda",
            "note": "", "items": [{"name": "2 x ASDA Cashews 200g", "standard": "Cashews", "qty": 0.4, "unit": "kg", "pricePence": 350}],
            "createdAt": "2026-10-24T11:00:00.000Z", "updatedAt": "2026-10-24T11:00:00.000Z", **kw}


def test_only_the_admin_can_read_or_write(client):
    assert client.get("/api/expenses/changes").status_code == 401
    assert client.get("/api/expenses/changes", headers=token("u1")).status_code == 403
    assert client.put("/api/expenses/abcdefgh1", json=expense(), headers=token("u1")).status_code == 403
    assert client.put("/api/expenses/receipts/rcpt00001", content=b"x", headers={**token("u1"), "Content-Type": "image/jpeg"}).status_code == 403
    assert client.get("/api/expenses/state", headers=token("u1")).status_code == 403


def test_saved_expenses_come_back_after_the_cursor(client):
    a = client.put("/api/expenses/expense-a1", json=expense(), headers=ADMIN()).json()
    b = client.put("/api/expenses/expense-b1", json=expense(amountPence=500), headers=ADMIN()).json()
    assert a["applied"] and b["applied"] and b["expense"]["seq"] > a["expense"]["seq"]
    first = client.get("/api/expenses/changes?after=0", headers=ADMIN()).json()
    assert [e["id"] for e in first["expenses"]] == ["expense-a1", "expense-b1"]
    assert first["expenses"][0]["items"][0]["standard"] == "Cashews"
    again = client.get(f"/api/expenses/changes?after={first['cursor']}", headers=ADMIN()).json()
    assert again["expenses"] == [] and again["cursor"] == first["cursor"]


def test_an_older_edit_does_not_overwrite_a_newer_one(client):
    client.put("/api/expenses/expense-a1", json=expense(updatedAt="2026-10-24T12:00:00.000Z", note="newer"), headers=ADMIN())
    r = client.put("/api/expenses/expense-a1", json=expense(updatedAt="2026-10-24T11:30:00.000Z", note="older"), headers=ADMIN()).json()
    assert r["applied"] is False and r["expense"]["note"] == "newer"


def test_a_delete_is_kept_as_a_tombstone_and_its_receipt_removed(client, db):
    client.put("/api/expenses/receipts/rcpt00001", content=b"%PDF-1.4 test", headers={**ADMIN(), "Content-Type": "application/pdf"})
    client.put("/api/expenses/expense-a1", json=expense(receiptId="rcpt00001", receiptType="application/pdf"), headers=ADMIN())
    after = client.get("/api/expenses/changes", headers=ADMIN()).json()["cursor"]
    r = client.put("/api/expenses/expense-a1", json=expense(deleted=True, updatedAt="2026-10-24T13:00:00.000Z", receiptId="rcpt00001",
                                                            receiptType="application/pdf"), headers=ADMIN()).json()
    assert r["applied"]
    changed = client.get(f"/api/expenses/changes?after={after}", headers=ADMIN()).json()["expenses"]
    assert changed[0]["deleted"] is True and changed[0]["items"] == []
    assert run(db.expense_receipts.find_one({"id": "rcpt00001"})) is None


def test_receipts_round_trip_and_bad_files_are_refused(client):
    body = b"\xff\xd8\xff\xe0 fake jpeg"
    assert client.put("/api/expenses/receipts/rcpt00002", content=body, headers={**ADMIN(), "Content-Type": "image/jpeg"}).status_code == 200
    got = client.get("/api/expenses/receipts/rcpt00002", headers=ADMIN())
    assert got.status_code == 200 and got.content == body and got.headers["content-type"] == "image/jpeg"
    assert client.put("/api/expenses/receipts/rcpt00003", content=b"<html>", headers={**ADMIN(), "Content-Type": "text/html"}).status_code == 415
    big = b"0" * (8 * 1024 * 1024 + 1)
    assert client.put("/api/expenses/receipts/rcpt00004", content=big, headers={**ADMIN(), "Content-Type": "image/png"}).status_code == 413
    assert client.get("/api/expenses/receipts/missing00", headers=ADMIN()).status_code == 404


def test_bad_expenses_are_refused(client):
    assert client.put("/api/expenses/short", json=expense(), headers=ADMIN()).status_code == 400
    assert client.put("/api/expenses/expense-a1", json=expense(date="2026-02-30"), headers=ADMIN()).status_code == 422
    assert client.put("/api/expenses/expense-a1", json=expense(category="holidays"), headers=ADMIN()).status_code == 422
    assert client.put("/api/expenses/expense-a1", json=expense(items=[{"name": "x", "unit": "tonne"}]), headers=ADMIN()).status_code == 422


def test_app_state_later_write_wins(client):
    s = {"shopping": [{"item": "Toor dal", "qty": 5, "unit": "kg", "done": False}], "names": {"kandi pappu": "Toor dal"},
         "suppliers": ["Sujas"], "updatedAt": "2026-10-24T12:00:00.000Z"}
    assert client.put("/api/expenses/state", json=s, headers=ADMIN()).json()["applied"]
    old = {**s, "shopping": [], "updatedAt": "2026-10-24T11:00:00.000Z"}
    assert client.put("/api/expenses/state", json=old, headers=ADMIN()).json()["applied"] is False
    got = client.get("/api/expenses/state", headers=ADMIN()).json()
    assert got["names"] == {"kandi pappu": "Toor dal"} and got["shopping"][0]["item"] == "Toor dal"


def test_expense_writes_stay_out_of_the_admin_log(client, db):
    client.put("/api/expenses/expense-a1", json=expense(), headers=ADMIN())
    assert run(db.admin_audit.count_documents({"target": {"$regex": "^expenses"}})) == 0


def test_the_breakdown_and_line_prices_round_trip(client):
    line = {"name": "10 x KTC Chick Peas in Salted Water 400g", "standard": "Chickpeas (tinned)", "qty": 4, "unit": "kg", "count": 10,
            "fullPence": 650, "pricePence": 400, "paidPence": 202, "brand": "KTC", "note": "Any 5 for £2.00"}
    box = {"name": "Ginger", "standard": "Ginger", "qty": 10, "unit": "kg", "pricePence": 1550, "note": "1 box of 10 kg"}
    cider = {"name": "3 x Thatchers Cider 500ml", "qty": 1.5, "unit": "L", "pricePence": 1290, "paidPence": 1290, "personal": True}
    gone = {"name": "TROPHY RICE BSMTI 10KG", "qty": 10, "unit": "kg", "pricePence": 1502, "paidPence": 1300, "status": "refunded"}
    crate = {"name": "Coriander", "qty": 1, "unit": "box", "pricePence": 950}
    r = client.put("/api/expenses/expense-a1", headers=ADMIN(), json=expense(
        items=[line, box, cider, gone, crate], ref="70000080459923", channel="Deliveroo", offersPence=436, vouchersPence=3000,
        chargesPence=150, refundPence=1300, personalPence=1290)).json()
    assert r["applied"]
    saved = client.get("/api/expenses/changes", headers=ADMIN()).json()["expenses"][0]
    assert (saved["ref"], saved["channel"], saved["vouchersPence"], saved["refundPence"], saved["personalPence"]) == ("70000080459923", "Deliveroo", 3000, 1300, 1290)
    assert saved["items"][0] == {**line, "status": "", "personal": False}
    assert saved["items"][2]["personal"] is True and saved["items"][3]["status"] == "refunded" and saved["items"][4]["unit"] == "box"
    # an expense saved by the earlier app, with none of the new fields, still saves and reads back with the defaults
    old = client.put("/api/expenses/expense-b1", json=expense(), headers=ADMIN()).json()["expense"]
    assert old["vouchersPence"] == 0 and old["items"][0]["count"] == 1 and old["items"][0]["fullPence"] is None
    assert client.put("/api/expenses/expense-c1", json=expense(items=[{**line, "status": "lost"}]), headers=ADMIN()).status_code == 422


def test_app_state_keeps_personal_ticks_and_box_sizes(client):
    s = {"shopping": [], "names": {}, "suppliers": [], "personal": {"nutella hazelnut chocolate spread jar": True, "cider": False},
         "sizes": {"coriander": {"qty": 30, "unit": "bunch"}, "bad": {"qty": -1, "unit": "kg"}, "worse": "10kg"}, "updatedAt": "2026-12-02T12:00:00.000Z"}
    assert client.put("/api/expenses/state", json=s, headers=ADMIN()).json()["applied"]
    got = client.get("/api/expenses/state", headers=ADMIN()).json()
    assert got["personal"] == {"nutella hazelnut chocolate spread jar": True, "cider": False}
    assert got["sizes"] == {"coriander": {"qty": 30.0, "unit": "bunch"}}


PHOTO = {"images": [{"type": "image/jpeg", "data": "QUJD" * 40}]}
READ = {"supplier": "Deli Fresh", "bought_through": "", "order_ref": "", "date": "2026-11-22", "payment": "bank",
        "items": [{"name": "Loose Tomato", "packs": 2, "shelf_pence": 1700, "price_pence": 1700, "weight_kg": 0, "box": True, "discount_note": ""}],
        "not_delivered": [], "offers_pence": 0, "vouchers_pence": 0, "charges_pence": 0, "total_pence": 4399, "charged_pence": 0}


def _fake_claude(monkeypatch, answer=None, stop="end_turn"):
    """Stands in for the AI service: records what it was sent and answers with `answer`."""
    import json
    from types import SimpleNamespace
    import receipt_reader
    seen = []

    class Messages:
        async def create(self, **kw):
            seen.append(kw)
            return SimpleNamespace(stop_reason=stop, model="claude-haiku-5-5", usage=SimpleNamespace(input_tokens=3000, output_tokens=900),
                                   content=[SimpleNamespace(type="thinking", thinking=""), SimpleNamespace(type="text", text=json.dumps(answer or READ))])

    monkeypatch.setenv("ANTHROPIC_API_KEY", "test-key")
    monkeypatch.setattr(receipt_reader.anthropic, "AsyncAnthropic", lambda **kw: SimpleNamespace(messages=Messages()))
    return seen


def test_reading_a_receipt_photo_is_admin_only_and_off_without_a_key(client, monkeypatch):
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    assert client.post("/api/expenses/read", json=PHOTO).status_code == 401
    assert client.post("/api/expenses/read", json=PHOTO, headers=token("u1")).status_code == 403
    r = client.post("/api/expenses/read", json=PHOTO, headers=ADMIN()).json()
    assert r["ok"] is False and "no API key" in r["why"]            # the app then reads the photo on the phone


def test_a_receipt_photo_is_read_and_the_call_is_logged(client, db, monkeypatch):
    seen = _fake_claude(monkeypatch)
    r = client.post("/api/expenses/read", json=PHOTO, headers=ADMIN()).json()
    assert r["ok"] is True and r["receipt"]["total_pence"] == 4399 and r["receipt"]["items"][0]["name"] == "Loose Tomato"
    sent = seen[0]
    assert sent["model"] == "claude-haiku-5-5" and sent["output_config"]["format"]["type"] == "json_schema"
    assert sent["messages"][0]["content"][0] == {"type": "image", "source": {"type": "base64", "media_type": "image/jpeg", "data": PHOTO["images"][0]["data"]}}
    row = run(db.ai_usage.find_one({"purpose": "receipt"}))
    assert row["outcome"] == "answered" and row["model"] == "claude-haiku-5-5" and row["cost_usd"] == 0.00075   # 3,000 in + 900 out at Haiku 5.5 prices


def test_receipt_reading_stops_at_its_monthly_limit_and_on_a_refusal(client, db, monkeypatch):
    import receipt_reader
    seen = _fake_claude(monkeypatch, stop="refusal")
    r = client.post("/api/expenses/read", json=PHOTO, headers=ADMIN()).json()
    assert r["ok"] is False and "declined" in r["why"]
    monkeypatch.setattr(receipt_reader, "MONTHLY_RECEIPT_CAP", 1)
    r = client.post("/api/expenses/read", json=PHOTO, headers=ADMIN()).json()
    assert r["ok"] is False and "limit of 1 receipts" in r["why"] and len(seen) == 1    # the second was never sent


def test_a_broken_or_oversized_photo_is_refused(client, monkeypatch):
    seen = _fake_claude(monkeypatch)
    assert client.post("/api/expenses/read", json={"images": [{"type": "image/jpeg", "data": "not base64 !!" * 10}]}, headers=ADMIN()).status_code == 400
    assert client.post("/api/expenses/read", json={"images": [{"type": "application/pdf", "data": "QUJD" * 40}]}, headers=ADMIN()).status_code == 422
    assert client.post("/api/expenses/read", json={"images": PHOTO["images"] * 5}, headers=ADMIN()).status_code == 422
    assert seen == []

"""
Daily Needs - Tally sync for Supplier Payment Advice on dnds.co.in.

Runs on the Tally server. Reads reconciled supplier payments from TallyPrime
(port 9000, which stays private) and PUSHES them to dnds.co.in, which makes
the PDF, sends the WhatsApp and tracks delivery. Nothing is sent from here.

Needs, in the same folder:
  payment_advice.py   the Tally-reading code (same file as the local sender)
  config.json         Tally settings, plus:
                        "api_url":   "https://api.dnds.co.in"
                        "api_token": the service-account token (x-access-token)

Usage:
  python tally_sync.py               last lookback_days (default 45) up to today
  python tally_sync.py --dry-run     read Tally and show what would be pushed
  python tally_sync.py --date 2026-12-07 [--to-date 2026-12-07]

Every run re-reads the window; dnds.co.in keeps one row per voucher+supplier,
so pushing the same payment again is harmless and never sends twice.
"""
import argparse
import datetime as dt
import json
import sys
from pathlib import Path

import requests

import payment_advice as pa

HERE = Path(__file__).resolve().parent
BATCH = 500


def read_payments(cfg, d1, d2):
    """Reconciled supplier payments between d1 and d2 (voucher dates)."""
    print(f"Reading Tally Day Book {d1} to {d2} ({(d2 - d1).days + 1} days) ...")
    root = pa.fetch_daybook_by_day(cfg, d1, d2)
    for parent in list(root.iter()):
        for v in list(parent.findall("VOUCHER")):
            vd = pa._tally_date(pa._txt(v, "DATE"))
            if vd and not (d1 <= vd <= d2):
                parent.remove(v)
    recs = pa.parse_payments(root, cfg["payment_voucher_types"], True)
    print(f"  {len(recs)} payment line(s) found")

    ledgers = pa.fetch_ledgers(cfg)
    wanted = {g.strip().lower() for g in cfg.get("payee_groups", ["Sundry Creditors"]) if g.strip()}
    if wanted:
        try:
            groups = pa.fetch_groups(cfg)
        except Exception as e:
            print(f"  Could not read groups ({str(e)[:100]}); checking direct parent only")
            groups = {}
        recs = [r for r in recs if pa.under_groups(ledgers.get(r["party"].lower()), groups, wanted)]
        print(f"  {len(recs)} to ledgers under {cfg.get('payee_groups')}")

    reconciled = [r for r in recs if r["bank"].get("bank_date")]
    print(f"  {len(reconciled)} reconciled (have a BRS bank date); {len(recs) - len(reconciled)} waiting for BRS")
    return reconciled, ledgers


def to_record(r, ledgers):
    led = ledgers.get(r["party"].lower()) or {}
    b = r["bank"]
    ref = b.get("utr") or b.get("instrument_no") or ""
    if ref and not ref.strip("0 "):
        ref = ""
    return {
        "source_key": r["voucher_key"],
        "voucher_no": r["voucher_no"],
        "voucher_type": r["voucher_type"],
        "voucher_date": r["date"].isoformat() if r["date"] else None,
        "bank_date": b["bank_date"].isoformat() if b.get("bank_date") else None,
        "ledger_name": r["party"],
        "amount": round(r["amount"], 2),
        "bank_ledger": b.get("ledger"),
        "payment_mode": b.get("mode"),
        "reference_no": ref or None,
        "narration": r["narration"] or None,
        "bills": [{"ref": x["ref"], "type": x["type"], "amount": round(x["amount"], 2)} for x in r["bills"]],
        "party": {
            "address": led.get("address", [])[:4],
            "gstin": led.get("gstin") or None,
            # the account the money went to: the voucher's e-payment details,
            # else the bank details on the supplier's ledger
            **{k: v or None for k, v in (b.get("beneficiary") or led.get("beneficiary") or {}).items()},
        },
        "tally_mobile": led.get("mobile") or led.get("phone") or None,
    }


def push(cfg, records):
    url = cfg["api_url"].rstrip("/") + "/payment-advice/ingest"
    headers = {"x-access-token": cfg["api_token"], "Content-Type": "application/json"}
    totals = {}
    for i in range(0, len(records), BATCH):
        chunk = records[i:i + BATCH]
        r = requests.post(url, headers=headers, data=json.dumps({"records": chunk}), timeout=120)
        try:
            body = r.json()
        except ValueError:
            body = {"msg": r.text[:300]}
        if r.status_code >= 300 or body.get("code") not in (200, None):
            sys.exit(f"dnds.co.in refused the push ({r.status_code}): {body.get('msg') or body}")
        for k, v in body.items():
            if isinstance(v, int) and k != "code":
                totals[k] = totals.get(k, 0) + v
    return totals


def main():
    ap = argparse.ArgumentParser(description="Push reconciled Tally supplier payments to dnds.co.in")
    ap.add_argument("--date", help="voucher date from, YYYY-MM-DD (default: today minus lookback_days)")
    ap.add_argument("--to-date", help="YYYY-MM-DD")
    ap.add_argument("--dry-run", action="store_true", help="read Tally, show the records, push nothing")
    ap.add_argument("--config", default=str(HERE / "config.json"))
    a = ap.parse_args()

    cfg = pa.load_config(a.config)
    today = dt.date.today()
    if a.date:
        d1 = dt.date.fromisoformat(a.date)
        d2 = dt.date.fromisoformat(a.to_date) if a.to_date else d1
    else:
        d1, d2 = today - dt.timedelta(days=int(cfg["lookback_days"])), today

    payments, ledgers = read_payments(cfg, d1, d2)
    records = [to_record(r, ledgers) for r in payments]

    if a.dry_run:
        for x in records[:20]:
            print(f"  {x['voucher_no']:>6} | {x['ledger_name'][:35]:<35} | Rs {pa.inr(x['amount']):>14}"
                  f" | bank date {x['bank_date']} | mobile {'yes' if x['tally_mobile'] else 'NO'}"
                  f" | a/c {x['party'].get('account_no') or 'NO'} {x['party'].get('ifsc') or ''}")
        with_ac = sum(1 for x in records if x["party"].get("account_no"))
        print(f"\n  {with_ac} of {len(records)} have the supplier's account number and IFSC")
        if len(records) > 20:
            print(f"  ... and {len(records) - 20} more")
        print(f"\nDRY RUN - {len(records)} record(s) would be pushed. Nothing sent.")
        return

    if not cfg.get("api_url") or not str(cfg.get("api_token", "")).strip():
        sys.exit('Set "api_url" and "api_token" in config.json first.')
    if not records:
        print("Nothing to push.")
        return
    totals = push(cfg, records)
    print("\nPushed to dnds.co.in:", ", ".join(f"{k}={v}" for k, v in totals.items()))


if __name__ == "__main__":
    main()

"""
Daily Needs - bulk WhatsApp payment advice from TallyPrime.

Flow:
  1. Pull the Day Book for a date from TallyPrime's XML server (port 9000).
  2. Keep payment vouchers (types listed in config), find the payee ledger(s).
  3. Look up each payee's WhatsApp number (override CSV first, then ledger mobile).
  4. Build a PDF payment advice per payee per voucher.
  5. Upload the PDF to Meta Cloud API and send the approved template.
  6. Log every send to sent_log.csv so a voucher is never sent twice.

Usage:
  python payment_advice.py                       # last 45 days of vouchers, reconciled + unsent only, DRY RUN
  python payment_advice.py --date 2026-12-07     # a specific day, dry run
  python payment_advice.py --date 2026-12-07 --send
  python payment_advice.py --send --test-number 9xxxxxxxxx   # send all to your own phone
  python payment_advice.py --send --only "ABC Traders"       # one supplier only
"""

import argparse
import csv
import datetime as dt
import json
import re
import sys
import time
from pathlib import Path
import xml.etree.ElementTree as ET

import requests
from reportlab.lib import colors
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import getSampleStyleSheet, ParagraphStyle
from reportlab.lib.units import mm
from reportlab.platypus import Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle

HERE = Path(__file__).resolve().parent
LOG_FIELDS = ["sent_at", "voucher_key", "voucher_no", "date", "bank_date", "party", "amount",
              "to", "status", "message_id", "error"]


# ----------------------------------------------------------------- config

def load_config(path):
    with open(path, encoding="utf-8") as f:
        cfg = json.load(f)
    cfg.setdefault("tally_url", "http://localhost:9000")
    cfg.setdefault("payment_voucher_types", ["Payment"])
    cfg.setdefault("graph_api_version", "v21.0")
    cfg.setdefault("template_language", "en")
    cfg.setdefault("output_dir", "advices")
    cfg.setdefault("overrides_csv", "supplier_whatsapp.csv")
    cfg.setdefault("sent_log", "sent_log.csv")
    cfg.setdefault("require_brs", True)
    cfg.setdefault("lookback_days", 45)
    cfg.setdefault("start_date", "")
    cfg.setdefault("payee_groups", ["Sundry Creditors"])
    return cfg


# ----------------------------------------------------------------- Tally

_BAD_XML_CHARS = re.compile(r"&#(?:x0*[0-8bcef]|x0*1[0-9a-f]|0*[0-8]|0*1[1-2]|0*1[4-9]|0*2[0-9]|0*3[01]);", re.I)


def tally_request(cfg, body_xml):
    r = requests.post(cfg["tally_url"], data=body_xml.encode("utf-8"),
                      headers={"Content-Type": "text/xml; charset=utf-8"}, timeout=120)
    r.raise_for_status()
    raw = r.content
    if raw[:2] in (b"\xff\xfe", b"\xfe\xff"):
        text = raw.decode("utf-16")
    else:
        text = raw.decode("utf-8", errors="replace")
    text = _BAD_XML_CHARS.sub("", text)
    text = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f]", "", text)
    # Tally writes tags like <UDF:FIELD> without declaring the prefix; make them plain names
    text = re.sub(r"<(/?)([A-Za-z_][\w.-]*):([A-Za-z_])", r"<\1\2_\3", text)
    text = re.sub(r"\sxmlns:[\w.-]+=\"[^\"]*\"", "", text)
    text = re.sub(r"(<[^>]*?\s)([A-Za-z_][\w.-]*):([A-Za-z_][\w.-]*=)", r"\1\2_\3", text)
    return ET.fromstring(text)


def _company_var(cfg):
    c = cfg.get("tally_company", "").strip()
    return f"<SVCURRENTCOMPANY>{xml_escape(c)}</SVCURRENTCOMPANY>" if c else ""


def xml_escape(s):
    return (s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
             .replace('"', "&quot;"))


def _tdate(d):
    return f"{d.day}-{d:%b-%Y}"          # 7-Dec-2026


def fetch_payment_vouchers(cfg, from_date, to_date):
    """Payment vouchers between two dates, filtered inside Tally (does not depend on Tally's current date)."""
    req = f"""<ENVELOPE>
 <HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Collection</TYPE><ID>DNPayAdvVch</ID></HEADER>
 <BODY><DESC>
  <STATICVARIABLES>
   <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
   <SVFROMDATE TYPE="Date">{_tdate(from_date)}</SVFROMDATE>
   <SVTODATE TYPE="Date">{_tdate(to_date)}</SVTODATE>
   {_company_var(cfg)}
  </STATICVARIABLES>
  <TDL><TDLMESSAGE>
   <COLLECTION NAME="DNPayAdvVch" ISMODIFY="No">
    <TYPE>Voucher</TYPE>
    <FETCH>Date, VoucherTypeName, VoucherNumber, Narration, GUID, MasterID, IsCancelled, IsOptional, PartyLedgerName</FETCH>
    <FETCH>AllLedgerEntries.LedgerName, AllLedgerEntries.Amount, AllLedgerEntries.IsDeemedPositive</FETCH>
    <FETCH>AllLedgerEntries.BillAllocations.Name, AllLedgerEntries.BillAllocations.Amount, AllLedgerEntries.BillAllocations.BillType</FETCH>
    <FETCH>AllLedgerEntries.BankAllocations.TransactionType, AllLedgerEntries.BankAllocations.InstrumentNumber, AllLedgerEntries.BankAllocations.InstrumentDate, AllLedgerEntries.BankAllocations.BankersDate, AllLedgerEntries.BankAllocations.Amount, AllLedgerEntries.BankAllocations.UniqueReferenceNumber</FETCH>
    <FILTER>DNPayAdvIsPay, DNPayAdvInRange</FILTER>
   </COLLECTION>
   <SYSTEM TYPE="Formulae" NAME="DNPayAdvIsPay">$$IsPayment:$VoucherTypeName</SYSTEM>
   <SYSTEM TYPE="Formulae" NAME="DNPayAdvInRange">$Date &gt;= ##SVFromDate AND $Date &lt;= ##SVToDate</SYSTEM>
  </TDLMESSAGE></TDL>
 </DESC></BODY>
</ENVELOPE>"""
    return tally_request(cfg, req)


def fetch_daybook_by_day(cfg, from_date, to_date):
    """Day Book follows Tally's current date, so ask one day at a time and merge."""
    merged = ET.Element("ENVELOPE")
    seen = set()
    d = from_date
    while d <= to_date:
        root = fetch_daybook(cfg, d, d)
        for v in root.iter("VOUCHER"):
            k = _txt(v, "GUID") or ET.tostring(v)[:300]
            if k in seen:
                continue
            seen.add(k)
            merged.append(v)
        d += dt.timedelta(days=1)
    return merged


def fetch_daybook(cfg, from_date, to_date):
    req = f"""<ENVELOPE>
 <HEADER><TALLYREQUEST>Export Data</TALLYREQUEST></HEADER>
 <BODY><EXPORTDATA><REQUESTDESC>
  <REPORTNAME>Day Book</REPORTNAME>
  <STATICVARIABLES>
   <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
   <SVFROMDATE TYPE="Date">{_tdate(from_date)}</SVFROMDATE>
   <SVTODATE TYPE="Date">{_tdate(to_date)}</SVTODATE>
   <SVCURRENTDATE TYPE="Date">{_tdate(to_date)}</SVCURRENTDATE>
   {_company_var(cfg)}
  </STATICVARIABLES>
 </REQUESTDESC></EXPORTDATA></BODY>
</ENVELOPE>"""
    return tally_request(cfg, req)


def _parse_ledgers(root):
    ledgers = {}
    for led in root.iter("LEDGER"):
        name = (led.get("NAME") or _txt(led, "NAME")).strip()
        if not name:
            continue
        addr = [(a.text or "").strip() for a in led.iter("ADDRESS") if (a.text or "").strip()]
        gstin = _txt(led, "PARTYGSTIN")
        if not gstin:
            for g in led.iter("GSTIN"):
                if (g.text or "").strip():
                    gstin = g.text.strip()
                    break
        ledgers[name.lower()] = {
            "name": name,
            "mobile": _txt(led, "LEDGERMOBILE"),
            "phone": _txt(led, "LEDGERPHONE"),
            "parent": _txt(led, "PARENT"),
            "address": addr[:4],
            "gstin": gstin,
            # ledger master bank details (PAYMENTDETAILS.LIST), used when the voucher has none
            "beneficiary": next(
                (x for x in (_beneficiary(pd) for pd in led.iter("PAYMENTDETAILS.LIST")) if x), {}
            ) or _beneficiary(led),
        }
    return ledgers


def fetch_ledgers(cfg):
    req = f"""<ENVELOPE>
 <HEADER><TALLYREQUEST>Export Data</TALLYREQUEST></HEADER>
 <BODY><EXPORTDATA><REQUESTDESC>
  <REPORTNAME>List of Accounts</REPORTNAME>
  <STATICVARIABLES>
   <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
   <ACCOUNTTYPE>Ledgers</ACCOUNTTYPE>
   {_company_var(cfg)}
  </STATICVARIABLES>
 </REQUESTDESC></EXPORTDATA></BODY>
</ENVELOPE>"""
    return _parse_ledgers(tally_request(cfg, req))


def fetch_groups(cfg):
    req = f"""<ENVELOPE>
 <HEADER><TALLYREQUEST>Export Data</TALLYREQUEST></HEADER>
 <BODY><EXPORTDATA><REQUESTDESC>
  <REPORTNAME>List of Accounts</REPORTNAME>
  <STATICVARIABLES>
   <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
   <ACCOUNTTYPE>Groups</ACCOUNTTYPE>
   {_company_var(cfg)}
  </STATICVARIABLES>
 </REQUESTDESC></EXPORTDATA></BODY>
</ENVELOPE>"""
    root = tally_request(cfg, req)
    groups = {}
    for g in root.iter("GROUP"):
        name = (g.get("NAME") or _txt(g, "NAME")).strip()
        if name:
            groups[name.lower()] = _txt(g, "PARENT").strip().lower()
    return groups


def under_groups(ledger, groups, wanted):
    """True if the ledger's group, or any parent group, is in `wanted`."""
    g = (ledger or {}).get("parent", "").strip().lower()
    seen = set()
    while g and g not in seen:
        if g in wanted:
            return True
        seen.add(g)
        g = groups.get(g, "")
    return False


def _txt(el, tag):
    x = el.find(tag)
    return (x.text or "").strip() if x is not None and x.text else ""


def _amt(s):
    try:
        return float((s or "0").replace(",", "").split()[0])
    except (ValueError, IndexError):
        return 0.0


def _tally_date(s):
    try:
        return dt.datetime.strptime(s.strip(), "%Y%m%d").date()
    except (ValueError, AttributeError):
        return None


def _first(el, *tags):
    """First non-empty text among `tags` under `el` (direct children first, then anywhere)."""
    if el is None:
        return ""
    for t in tags:
        v = _txt(el, t)
        if v:
            return v
    for t in tags:
        for x in el.iter(t):
            if (x.text or "").strip():
                return x.text.strip()
    return ""


def _beneficiary(el):
    """Supplier bank account from a bank allocation or a ledger's payment details."""
    acct = _first(el, "ACCOUNTNUMBER", "BENEFICIARYACCOUNTNUMBER", "BANKACCOUNTNUMBER")
    acct = re.sub(r"\s+", "", acct)
    ifsc = re.sub(r"\s+", "", _first(el, "IFSCODE", "IFSCCODE", "IFSC")).upper()
    return {
        "account_no": acct,
        "ifsc": ifsc,
        "bank_name": _first(el, "BANKNAME", "BENEFICIARYBANKNAME"),
    } if (acct or ifsc) else {}


def _bank_date(bank_allocs):
    """Reconciled (BRS) bank date: set by Tally when the entry is reconciled."""
    for b in bank_allocs:
        d = _tally_date(_txt(b, "BANKERSDATE") or _txt(b, "BANKERDATE"))
        if d:
            return d
    return None


def parse_payments(root, voucher_types, check_types=True):
    """Return one record per (voucher, payee ledger)."""
    types = {t.strip().lower() for t in voucher_types}
    out = []
    for v in root.iter("VOUCHER"):
        vtype = (_txt(v, "VOUCHERTYPENAME") or v.get("VCHTYPE") or "").strip()
        if check_types and vtype.lower() not in types:
            continue
        if _txt(v, "ISCANCELLED").lower() == "yes" or _txt(v, "ISOPTIONAL").lower() == "yes":
            continue

        entries = list(v.findall("ALLLEDGERENTRIES.LIST")) + list(v.findall("LEDGERENTRIES.LIST"))
        bank = None
        payees = []
        for e in entries:
            name = _txt(e, "LEDGERNAME")
            if not name:
                continue
            # Tally writes an empty <BANKALLOCATIONS.LIST> on every ledger line; only real ones count
            bank_allocs = [b for b in e.findall("BANKALLOCATIONS.LIST") if len(b) or (b.text or "").strip()]
            is_debit = _txt(e, "ISDEEMEDPOSITIVE").lower() == "yes"
            if bank_allocs or not is_debit:
                if bank is None:
                    b = bank_allocs[0] if bank_allocs else None
                    bank = {
                        "ledger": name,
                        "mode": _txt(b, "TRANSACTIONTYPE") if b is not None else "",
                        "instrument_no": _txt(b, "INSTRUMENTNUMBER") if b is not None else "",
                        # UNIQUEREFERENCENUMBER is Tally's internal id, not the bank UTR - don't use it
                        "utr": _txt(b, "UTRNUMBER") if b is not None else "",
                        "instrument_date": _tally_date(_txt(b, "INSTRUMENTDATE")) if b is not None else None,
                        "bank_date": _bank_date(bank_allocs),
                        # e-payment: Tally keeps the supplier's A/c no. and IFSC here
                        "beneficiary": next((x for x in (_beneficiary(a) for a in bank_allocs) if x), {}),
                    }
                continue
            bills = []
            for ba in e.findall("BILLALLOCATIONS.LIST"):
                bname = _txt(ba, "NAME")
                if not bname and not _txt(ba, "AMOUNT"):
                    continue
                bills.append({"ref": bname or "-", "type": _txt(ba, "BILLTYPE"),
                              "amount": abs(_amt(_txt(ba, "AMOUNT")))})
            payees.append({"party": name, "amount": abs(_amt(_txt(e, "AMOUNT"))), "bills": bills})

        vdate = _tally_date(_txt(v, "DATE"))
        key_base = _txt(v, "GUID") or _txt(v, "MASTERID") or f"{vtype}|{_txt(v, 'VOUCHERNUMBER')}|{vdate}"
        for p in payees:
            if p["amount"] <= 0:
                continue
            out.append({
                "voucher_key": f"{key_base}|{p['party']}",
                "voucher_no": _txt(v, "VOUCHERNUMBER"),
                "voucher_type": vtype,
                "date": vdate,
                "narration": _txt(v, "NARRATION"),
                "bank": bank or {},
                **p,
            })
    return out


# ----------------------------------------------------------------- phones

def normalise_phone(raw):
    """Return 91XXXXXXXXXX for an Indian mobile, else ''. Takes the first number if several."""
    if not raw:
        return ""
    for part in re.split(r"[,/;]| {2,}", raw):
        d = re.sub(r"\D", "", part)
        if d.startswith("0"):
            d = d.lstrip("0")
        if len(d) == 12 and d.startswith("91") and d[2] in "6789":
            return d
        if len(d) == 10 and d[0] in "6789":
            return "91" + d
    return ""


def load_overrides(path):
    """CSV with columns: ledger_name, whatsapp   (whatsapp blank or 'skip' = never send)."""
    m = {}
    p = Path(path)
    if not p.exists():
        return m
    with open(p, encoding="utf-8-sig", newline="") as f:
        for row in csv.DictReader(f):
            name = (row.get("ledger_name") or "").strip().lower()
            if name:
                m[name] = (row.get("whatsapp") or "").strip()
    return m


def resolve_number(party, ledgers, overrides):
    key = party.lower()
    if key in overrides:
        val = overrides[key]
        if val.lower() == "skip":
            return "", "skipped by override"
        n = normalise_phone(val)
        return (n, "override") if n else ("", "bad number in override CSV")
    led = ledgers.get(key)
    if not led:
        return "", "ledger not found"
    n = normalise_phone(led["mobile"]) or normalise_phone(led["phone"])
    return (n, "ledger") if n else ("", "no mobile in ledger")


# ----------------------------------------------------------------- PDF

_ONES = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten",
         "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen",
         "Eighteen", "Nineteen"]
_TENS = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"]


def _two(n):
    return _ONES[n] if n < 20 else (_TENS[n // 10] + (" " + _ONES[n % 10] if n % 10 else ""))


def _three(n):
    h, r = divmod(n, 100)
    s = (_ONES[h] + " Hundred") if h else ""
    if r:
        s += (" " if s else "") + _two(r)
    return s


def rupees_in_words(amount):
    rupees = int(amount)
    paise = int(round((amount - rupees) * 100))
    if paise == 100:
        rupees, paise = rupees + 1, 0
    parts = []
    crore, rupees = divmod(rupees, 10_000_000)
    lakh, rupees = divmod(rupees, 100_000)
    thousand, rupees = divmod(rupees, 1000)
    if crore:
        parts.append(_three(crore) + " Crore")
    if lakh:
        parts.append(_two(lakh) + " Lakh")
    if thousand:
        parts.append(_two(thousand) + " Thousand")
    if rupees:
        parts.append(_three(rupees))
    words = " ".join(parts) or "Zero"
    s = f"Rupees {words}"
    if paise:
        s += f" and {_two(paise)} Paise"
    return s + " Only"


def inr(x):
    """Indian digit grouping: 12,34,567.00"""
    neg = x < 0
    x = abs(x)
    whole, frac = f"{x:.2f}".split(".")
    if len(whole) > 3:
        head, tail = whole[:-3], whole[-3:]
        head = re.sub(r"(\d)(?=(\d{2})+$)", r"\1,", head)
        whole = f"{head},{tail}"
    return ("-" if neg else "") + f"{whole}.{frac}"


def payment_ref(rec):
    b = rec["bank"]
    for v in (b.get("utr"), b.get("instrument_no")):
        if v and v.strip("0 "):          # skip blanks and 000000000000000
            return v
    return f"Voucher {rec['voucher_no']}" if rec["voucher_no"] else "-"


def _hex(c, default):
    try:
        return colors.HexColor(c)
    except Exception:
        return colors.HexColor(default)


def build_pdf(rec, cfg, out_path):
    from reportlab.lib.enums import TA_RIGHT, TA_LEFT, TA_CENTER
    from reportlab.lib.utils import ImageReader
    from reportlab.platypus import KeepTogether

    co = cfg.get("company", {})
    brand = _hex(cfg.get("brand_color", "#742F8F"), "#742F8F")
    light = colors.Color(brand.red, brand.green, brand.blue, alpha=0.08)
    grey = colors.HexColor("#5F6368")
    accent = _hex(cfg.get("accent_color", "#F58220"), "#F58220")
    line = colors.HexColor("#D5D9DD")
    W, H = A4
    M = 16 * mm
    accounts_phone = co.get("accounts_phone") or "9788599044"

    base = ParagraphStyle("b", fontName="Helvetica", fontSize=9, leading=12, textColor=colors.HexColor("#202124"))
    small = ParagraphStyle("s", parent=base, fontSize=8, leading=10.5, textColor=grey)
    label = ParagraphStyle("l", parent=base, fontSize=7.5, leading=10, textColor=grey)
    bold = ParagraphStyle("bd", parent=base, fontName="Helvetica-Bold")
    big = ParagraphStyle("bg", parent=base, fontName="Helvetica-Bold", fontSize=11, leading=14)
    right = ParagraphStyle("r", parent=base, alignment=TA_RIGHT)
    rightb = ParagraphStyle("rb", parent=bold, alignment=TA_RIGHT)
    head = ParagraphStyle("h", parent=base, fontName="Helvetica-Bold", fontSize=8, textColor=colors.white)
    headr = ParagraphStyle("hr", parent=head, alignment=TA_RIGHT)

    logo_path = None
    lp = cfg.get("logo", "logo.png")
    if lp:
        lp = Path(lp) if Path(lp).is_absolute() else HERE / lp
        if lp.exists():
            logo_path = lp

    b = rec["bank"]
    pay_date = rec["date"].strftime("%d %b %Y") if rec["date"] else "-"
    bank_date = b["bank_date"].strftime("%d %b %Y") if b.get("bank_date") else "-"

    def page(c, doc):
        c.saveState()
        # top band
        band_h = 30 * mm
        c.setFillColor(brand)
        c.rect(0, H - 4 * mm, W, 4 * mm, stroke=0, fill=1)
        x_text = M
        if logo_path:
            try:
                img = ImageReader(str(logo_path))
                iw, ih = img.getSize()
                h = 17 * mm
                w = min(h * iw / ih, 62 * mm)
                h = w * ih / iw
                c.drawImage(img, M - 1 * mm, H - 8 * mm - h, width=w, height=h, mask="auto")
                x_text = M + w + 6 * mm
            except Exception:
                pass
        # company block, right-aligned
        c.setFillColor(colors.HexColor("#202124"))
        c.setFont("Helvetica-Bold", 12)
        c.drawRightString(W - M, H - 12 * mm, co.get("name", "DailyNeeds Department Store"))
        c.setFont("Helvetica", 8)
        c.setFillColor(grey)
        y = H - 16.5 * mm
        for ln in [co.get("address", ""),
                   "  |  ".join(x for x in [co.get("gstin") and f"GSTIN: {co['gstin']}", co.get("email")] if x)]:
            if ln:
                c.drawRightString(W - M, y, ln)
                y -= 4 * mm
        # accent line
        c.setFillColor(accent)
        c.rect(M, H - 29 * mm, W - 2 * M, 0.9 * mm, stroke=0, fill=1)
        # title row
        c.setFillColor(brand)
        c.setFont("Helvetica-Bold", 17)
        c.drawString(M, H - 38 * mm, "PAYMENT ADVICE")
        c.setFont("Helvetica", 8.5)
        c.setFillColor(grey)
        c.drawRightString(W - M, H - 34.5 * mm, f"Advice No.  PA-{rec['voucher_no'] or '-'}")
        c.drawRightString(W - M, H - 38.5 * mm, f"Date  {pay_date}")
        # footer
        c.setStrokeColor(line)
        c.line(M, 18 * mm, W - M, 18 * mm)
        c.setFont("Helvetica", 7.5)
        c.setFillColor(grey)
        c.drawString(M, 13.5 * mm, "This is a computer-generated advice and does not require a signature.")
        c.drawRightString(W - M, 13.5 * mm,
                          f"Accounts: {accounts_phone}" + (f"  |  {co['email']}" if co.get("email") else ""))
        c.setFillColor(brand)
        c.rect(0, 0, W, 3 * mm, stroke=0, fill=1)
        c.restoreState()

    doc = SimpleDocTemplate(str(out_path), pagesize=A4, leftMargin=M, rightMargin=M,
                            topMargin=46 * mm, bottomMargin=24 * mm,
                            title=f"Payment Advice {rec['voucher_no']} - {rec['party']}",
                            author=co.get("name", ""))
    CW = W - 2 * M
    el = []

    # --- Paid to / Payment details
    led = rec.get("ledger") or {}
    to_lines = [Paragraph("PAID TO", label), Paragraph(xml_escape(rec["party"]), big)]
    for a in led.get("address", []):
        to_lines.append(Paragraph(xml_escape(a), small))
    if led.get("gstin"):
        to_lines.append(Paragraph(f"GSTIN: {xml_escape(led['gstin'])}", small))

    ref = payment_ref(rec)
    det = [
        ("Payment date", pay_date),
        ("Bank date", bank_date),
        ("Mode", b.get("mode") or "-"),
        ("Paid from", b.get("ledger") or "-"),
        ("Reference / UTR", ref),
        ("Voucher no.", rec["voucher_no"] or "-"),
    ]
    det_tbl = Table([[Paragraph(k, label), Paragraph(xml_escape(str(v)), bold)] for k, v in det],
                    colWidths=[28 * mm, CW * 0.5 - 32 * mm])
    det_tbl.setStyle(TableStyle([
        ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
        ("TOPPADDING", (0, 0), (-1, -1), 1.5), ("BOTTOMPADDING", (0, 0), (-1, -1), 1.5),
        ("LEFTPADDING", (0, 0), (-1, -1), 0),
    ]))
    top = Table([[to_lines, [Paragraph("PAYMENT DETAILS", label), Spacer(1, 1.5 * mm), det_tbl]]],
                colWidths=[CW * 0.5, CW * 0.5])
    top.setStyle(TableStyle([
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ("BACKGROUND", (1, 0), (1, 0), light),
        ("LEFTPADDING", (0, 0), (0, 0), 0),
        ("LEFTPADDING", (1, 0), (1, 0), 4 * mm), ("RIGHTPADDING", (1, 0), (1, 0), 4 * mm),
        ("TOPPADDING", (1, 0), (1, 0), 3 * mm), ("BOTTOMPADDING", (1, 0), (1, 0), 3 * mm),
    ]))
    el += [top, Spacer(1, 7 * mm)]

    # --- amount highlight
    amt = Table([[Paragraph("AMOUNT PAID", ParagraphStyle("al", parent=label, textColor=colors.white)),
                  Paragraph(f"Rs. {inr(rec['amount'])}",
                            ParagraphStyle("av", parent=base, fontName="Helvetica-Bold", fontSize=15,
                                           leading=18, textColor=colors.white, alignment=TA_RIGHT))],
                 [Paragraph(rupees_in_words(rec["amount"]),
                            ParagraphStyle("aw", parent=small, textColor=colors.white)), ""]],
                colWidths=[CW * 0.45, CW * 0.55])
    amt.setStyle(TableStyle([
        ("BACKGROUND", (0, 0), (-1, -1), brand),
        ("SPAN", (0, 1), (1, 1)),
        ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
        ("LEFTPADDING", (0, 0), (-1, -1), 4 * mm), ("RIGHTPADDING", (0, 0), (-1, -1), 4 * mm),
        ("TOPPADDING", (0, 0), (-1, 0), 3 * mm), ("BOTTOMPADDING", (0, 1), (-1, 1), 3 * mm),
    ]))
    el += [amt, Spacer(1, 7 * mm)]

    # --- bills
    el.append(Paragraph("BILLS SETTLED BY THIS PAYMENT", label))
    el.append(Spacer(1, 2 * mm))
    rows = [[Paragraph("#", head), Paragraph("Bill reference", head), Paragraph("Type", head),
             Paragraph("Amount (Rs.)", headr)]]
    bills = rec["bills"] or [{"ref": "On Account", "type": "", "amount": rec["amount"]}]
    for i, bl in enumerate(bills, 1):
        rows.append([Paragraph(str(i), base), Paragraph(xml_escape(bl["ref"]), base),
                     Paragraph(xml_escape(bl["type"] or "-"), base), Paragraph(inr(bl["amount"]), right)])
    rows.append(["", Paragraph("Total", bold), "", Paragraph(inr(rec["amount"]), rightb)])
    bt = Table(rows, colWidths=[10 * mm, CW - 80 * mm, 30 * mm, 40 * mm], repeatRows=1)
    st = [
        ("BACKGROUND", (0, 0), (-1, 0), brand),
        ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
        ("TOPPADDING", (0, 0), (-1, -1), 2.2 * mm), ("BOTTOMPADDING", (0, 0), (-1, -1), 2.2 * mm),
        ("LINEBELOW", (0, 1), (-1, -2), 0.4, line),
        ("LINEABOVE", (0, -1), (-1, -1), 0.9, brand),
        ("BACKGROUND", (0, -1), (-1, -1), light),
    ]
    for r_i in range(2, len(rows) - 1, 2):
        st.append(("BACKGROUND", (0, r_i), (-1, r_i), colors.HexColor("#F7F8F9")))
    bt.setStyle(TableStyle(st))
    el.append(bt)

    if rec["narration"]:
        el += [Spacer(1, 4 * mm), Paragraph(f"<b>Narration:</b> {xml_escape(rec['narration'])}", small)]

    contact = [f"<b>Phone:</b> {accounts_phone}"]
    if co.get("email"):
        contact.append(f"<b>Email:</b> {co['email']}")
    note = Table([[[
        Paragraph("PAYMENT QUERIES", ParagraphStyle("nq", parent=label, textColor=brand,
                                                    fontName="Helvetica-Bold")),
        Spacer(1, 1.5 * mm),
        Paragraph("Kindly reconcile this payment with your records. In case of any discrepancy, "
                  "please reach our Accounts Team within 7 days of receipt.", base),
        Spacer(1, 1.5 * mm),
        Paragraph("&nbsp;&nbsp;&nbsp;|&nbsp;&nbsp;&nbsp;".join(contact), base),
    ]]], colWidths=[CW])
    note.setStyle(TableStyle([
        ("BACKGROUND", (0, 0), (-1, -1), colors.HexColor("#F7F8F9")),
        ("LINEBEFORE", (0, 0), (0, -1), 2.5, accent),
        ("LEFTPADDING", (0, 0), (-1, -1), 4.5 * mm), ("RIGHTPADDING", (0, 0), (-1, -1), 4 * mm),
        ("TOPPADDING", (0, 0), (-1, -1), 3 * mm), ("BOTTOMPADDING", (0, 0), (-1, -1), 3 * mm),
    ]))
    el += [Spacer(1, 9 * mm), KeepTogether([note])]
    doc.build(el, onFirstPage=page, onLaterPages=page)


# ----------------------------------------------------------------- WhatsApp

class WhatsApp:
    def __init__(self, cfg):
        self.base = f"https://graph.facebook.com/{cfg['graph_api_version']}/{cfg['phone_number_id']}"
        self.h = {"Authorization": f"Bearer {cfg['access_token']}"}
        self.template = cfg["template_name"]
        self.lang = cfg["template_language"]

    def upload_pdf(self, path):
        with open(path, "rb") as f:
            r = requests.post(f"{self.base}/media", headers=self.h, timeout=60,
                              data={"messaging_product": "whatsapp", "type": "application/pdf"},
                              files={"file": (path.name, f, "application/pdf")})
        if r.status_code >= 300:
            raise RuntimeError(f"upload failed {r.status_code}: {r.text[:300]}")
        return r.json()["id"]

    def send_advice(self, to, media_id, filename, params):
        payload = {
            "messaging_product": "whatsapp",
            "to": to,
            "type": "template",
            "template": {
                "name": self.template,
                "language": {"code": self.lang},
                "components": [
                    {"type": "header", "parameters": [
                        {"type": "document", "document": {"id": media_id, "filename": filename}}]},
                    {"type": "body", "parameters": [{"type": "text", "text": p} for p in params]},
                ],
            },
        }
        r = requests.post(f"{self.base}/messages", headers={**self.h, "Content-Type": "application/json"},
                          json=payload, timeout=60)
        if r.status_code >= 300:
            raise RuntimeError(f"send failed {r.status_code}: {r.text[:300]}")
        return r.json()["messages"][0]["id"]


# ----------------------------------------------------------------- log

def load_sent(path):
    p = Path(path)
    if not p.exists():
        return set()
    with open(p, encoding="utf-8", newline="") as f:
        return {row["voucher_key"] for row in csv.DictReader(f) if row.get("status") == "sent"}


def append_log(path, row):
    p = Path(path)
    new = not p.exists()
    with open(p, "a", encoding="utf-8", newline="") as f:
        w = csv.DictWriter(f, fieldnames=LOG_FIELDS)
        if new:
            w.writeheader()
        w.writerow({k: row.get(k, "") for k in LOG_FIELDS})


def safe_name(s):
    return re.sub(r"[^A-Za-z0-9 ._-]", "", s).strip().replace(" ", "_")[:60] or "party"


# ----------------------------------------------------------------- main

def main():
    ap = argparse.ArgumentParser(description="Send Tally payment advices on WhatsApp")
    ap.add_argument("--date", help="voucher date from, YYYY-MM-DD (default: today minus lookback_days)")
    ap.add_argument("--to-date", help="YYYY-MM-DD, for a range")
    ap.add_argument("--send", action="store_true", help="actually send (default is dry run)")
    ap.add_argument("--only", help="only this party ledger name")
    ap.add_argument("--test-number", help="send everything to this number instead of suppliers")
    ap.add_argument("--resend", action="store_true", help="ignore sent_log and send again")
    ap.add_argument("--config", default=str(HERE / "config.json"))
    ap.add_argument("--debug", action="store_true", help="show voucher types and save raw Tally XML")
    ap.add_argument("--source", choices=["auto", "collection", "daybook"], default="auto",
                    help="how to read Tally (default auto)")
    ap.add_argument("--debug-count", type=int, default=3, help="vouchers to show with --debug")
    ap.add_argument("--daybook-xml", help="read Day Book from a saved XML file instead of Tally")
    ap.add_argument("--ledgers-xml", help="read ledgers from a saved XML file instead of Tally")
    a = ap.parse_args()

    cfg = load_config(a.config)
    today = dt.date.today()
    if a.date:
        d1 = dt.date.fromisoformat(a.date)
        d2 = dt.date.fromisoformat(a.to_date) if a.to_date else d1
    else:
        d1, d2 = today - dt.timedelta(days=int(cfg["lookback_days"])), today

    def resolve(p):
        p = Path(p)
        return p if p.is_absolute() else HERE / p

    out_dir = resolve(cfg["output_dir"]) / f"{today:%Y-%m-%d}"
    out_dir.mkdir(parents=True, exist_ok=True)
    log_path = resolve(cfg["sent_log"])

    print(f"Reading payment vouchers from Tally, {d1} to {d2} ...")
    check_types = True
    if a.daybook_xml:
        daybook = ET.parse(a.daybook_xml).getroot()
    else:
        daybook, check_types = None, False

        def has_lines(root):
            return any(e.find("LEDGERNAME") is not None and (e.find("LEDGERNAME").text or "").strip()
                       for e in root.iter("ALLLEDGERENTRIES.LIST"))
        def has_bank(root):
            return any(len(b) for b in root.iter("BANKALLOCATIONS.LIST"))
        if a.source != "daybook":
            try:
                daybook = fetch_payment_vouchers(cfg, d1, d2)
                if not has_lines(daybook):
                    print("  Payment voucher query gave no ledger lines, switching to Day Book ...")
                    daybook = None
                elif not has_bank(daybook) and a.source != "collection":
                    print("  Payment voucher query gave no bank details (needed for BRS), switching to Day Book ...")
                    daybook = None
            except Exception as e:
                print(f"  Payment voucher query failed ({str(e)[:120]}), switching to Day Book ...")
        if daybook is None:
            print(f"  Reading Day Book day by day ({(d2 - d1).days + 1} days) ...")
            daybook, check_types = fetch_daybook_by_day(cfg, d1, d2), True
    # never trust Tally's period blindly: keep only vouchers inside the requested dates
    for parent in list(daybook.iter()):
        for v in list(parent.findall("VOUCHER")):
            vd = _tally_date(_txt(v, "DATE"))
            if vd and not (d1 <= vd <= d2):
                parent.remove(v)
    recs = parse_payments(daybook, cfg["payment_voucher_types"], check_types)
    if not recs or a.debug:
        from collections import Counter
        raw_path = out_dir / "daybook_raw.xml"
        raw_path.write_bytes(ET.tostring(daybook, encoding="utf-8"))
        vouchers = list(daybook.iter("VOUCHER"))
        types = Counter((_txt(v, "VOUCHERTYPENAME") or v.get("VCHTYPE") or "?") for v in vouchers)
        dates = sorted(d for d in (_tally_date(_txt(v, "DATE")) for v in vouchers) if d)
        print(f"  Tally returned {len(vouchers)} voucher(s) in total"
              + (f", dates {dates[0]} to {dates[-1]}" if dates else ""))
        for t, n in types.most_common():
            print(f"    {n:>6}  {t}")
        print(f"  Looking for voucher types: {cfg['payment_voucher_types']}")
        print(f"  Raw Tally reply saved to {raw_path}")
        shown = 0
        for v in vouchers:
            vt = (_txt(v, "VOUCHERTYPENAME") or v.get("VCHTYPE") or "")
            if "pay" not in vt.lower() or shown >= (a.debug_count if a.debug else 3):
                continue
            shown += 1
            print(f"  -- {vt} no. {_txt(v, 'VOUCHERNUMBER')} | cancelled={_txt(v, 'ISCANCELLED') or '-'}"
                  f" optional={_txt(v, 'ISOPTIONAL') or '-'} party={_txt(v, 'PARTYLEDGERNAME') or '-'}")
            lists = sorted({c.tag for c in v if c.tag.endswith('.LIST')})
            print(f"     lists: {', '.join(lists) or 'none'}")
            for e in list(v.findall("ALLLEDGERENTRIES.LIST")) + list(v.findall("LEDGERENTRIES.LIST")):
                print(f"     {e.tag[:3]} {_txt(e, 'LEDGERNAME')[:30]:<30} dr={_txt(e, 'ISDEEMEDPOSITIVE') or '-':<3}"
                      f" amt={_txt(e, 'AMOUNT'):>12} bank={len([b for b in e.findall('BANKALLOCATIONS.LIST') if len(b)])}"
                      f" bills={len(e.findall('BILLALLOCATIONS.LIST'))}")
                for b in e.findall("BANKALLOCATIONS.LIST"):
                    kv = [f"{c.tag}={(c.text or '').strip()}" for c in b if (c.text or "").strip()]
                    if kv:
                        print(f"        bank: {' | '.join(kv)[:300]}")
        if not vouchers:
            head = ET.tostring(daybook, encoding="unicode")[:400]
            print(f"  Start of Tally reply: {head}")
    if a.only:
        recs = [r for r in recs if r["party"].lower() == a.only.lower()]
    print(f"  {len(recs)} supplier payment(s) found")
    if not recs:
        return

    ledgers = fetch_ledgers_from_file(a.ledgers_xml) if a.ledgers_xml else fetch_ledgers(cfg)
    wanted = {g.strip().lower() for g in cfg["payee_groups"] if g.strip()}
    if wanted:
        try:
            groups = {} if a.ledgers_xml else fetch_groups(cfg)
        except Exception as e:
            print(f"  Could not read groups ({str(e)[:100]}); checking direct parent only")
            groups = {}
        before = len(recs)
        recs = [r for r in recs if under_groups(ledgers.get(r["party"].lower()), groups, wanted)]
        print(f"  {len(recs)} of {before} are to ledgers under {cfg['payee_groups']} "
              f"(cash, staff, expenses etc. left out)")
    overrides = load_overrides(resolve(cfg["overrides_csv"]))
    sent = set() if a.resend else load_sent(log_path)
    test_to = normalise_phone(a.test_number) if a.test_number else ""
    if a.test_number and not test_to:
        sys.exit("--test-number is not a valid Indian mobile")

    wa = WhatsApp(cfg) if a.send else None
    stats = {"sent": 0, "failed": 0, "no_number": 0, "awaiting_brs": 0, "already": 0, "before_start": 0, "dry": 0}
    start_date = dt.date.fromisoformat(cfg["start_date"]) if cfg.get("start_date") else None
    if a.send and not start_date and not test_to:
        sys.exit("Set \"start_date\" in config.json (e.g. \"2026-12-08\") first, so old payments "
                 "already reconciled are not all sent on the first run.")
    missing = []

    for r in recs:
        tag = f"{r['voucher_no']:>6} | {r['party'][:35]:<35} | Rs {inr(r['amount']):>14}"
        if r["voucher_key"] in sent:
            stats["already"] += 1
            print(f"  = {tag} | already sent")
            continue
        if cfg["require_brs"] and not r["bank"].get("bank_date"):
            stats["awaiting_brs"] += 1
            print(f"  ~ {tag} | not reconciled yet - will go after BRS")
            continue
        if start_date and not test_to and r["bank"].get("bank_date") and r["bank"]["bank_date"] < start_date:
            stats["before_start"] += 1
            continue
        number, src = resolve_number(r["party"], ledgers, overrides)
        to = test_to or number
        if not to:
            stats["no_number"] += 1
            missing.append((r["party"], src))
            print(f"  ! {tag} | {src}")
            continue

        fname = f"PaymentAdvice_{safe_name(r['party'])}_{safe_name(r['voucher_no'])}.pdf"
        pdf = out_dir / fname
        r["ledger"] = ledgers.get(r["party"].lower(), {})
        build_pdf(r, cfg, pdf)
        params = [r["party"], inr(r["amount"]),
                  r["date"].strftime("%d-%m-%Y") if r["date"] else "-", payment_ref(r)]

        if not a.send:
            stats["dry"] += 1
            print(f"  - {tag} | would send to {to} ({src})")
            continue

        row = {"sent_at": dt.datetime.now().isoformat(timespec="seconds"),
               "voucher_key": r["voucher_key"], "voucher_no": r["voucher_no"],
               "date": r["date"], "bank_date": r["bank"].get("bank_date"), "party": r["party"], "amount": r["amount"], "to": to}
        try:
            media_id = wa.upload_pdf(pdf)
            mid = wa.send_advice(to, media_id, fname, params)
            row.update(status="sent" if not test_to else "test", message_id=mid)
            stats["sent"] += 1
            print(f"  + {tag} | sent to {to}")
        except Exception as e:  # keep going for the rest
            row.update(status="failed", error=str(e)[:300])
            stats["failed"] += 1
            print(f"  x {tag} | {e}")
        append_log(log_path, row)
        time.sleep(0.3)

    if stats["before_start"]:
        print(f"  ({stats['before_start']} reconciled before start_date {start_date} were skipped)")
    print("\nSummary:", ", ".join(f"{k}={v}" for k, v in stats.items() if v))
    print(f"PDFs: {out_dir}")
    if missing:
        miss_path = out_dir / "missing_numbers.csv"
        with open(miss_path, "w", encoding="utf-8", newline="") as f:
            w = csv.writer(f)
            w.writerow(["ledger_name", "whatsapp", "reason"])
            for party, why in sorted(set(missing)):
                w.writerow([party, "", why])
        print(f"Suppliers without a number: {miss_path}  (fill and copy rows into {cfg['overrides_csv']})")
    if not a.send:
        print("\nDRY RUN - nothing was sent. Add --send to send.")


def fetch_ledgers_from_file(path):
    return _parse_ledgers(ET.parse(path).getroot())


if __name__ == "__main__":
    main()

# Supplier Payment Advice on WhatsApp

Every reconciled supplier payment in Tally gets a PDF payment advice on the supplier's WhatsApp, sent from the Daily Needs WhatsApp Business number. The accounts team sees each one's status on **Accounts → Payment Advices** in the web app.

## How it works

```
Tally server                                  dnds.co.in (Lightsail)
------------                                  ----------------------
TallyPrime :9000 (private)                    POST /payment-advice/ingest   (service-account token)
  ↑ XML                                          → payment_advice rows (one per voucher + supplier)
scripts/payment_advice/tally_sync.py  ──push──►  worker: PDF (services/pdf) → WhatsApp Cloud API
  (Task Scheduler, after daily BRS)              Meta webhook → DELIVERED / READ / FAILED
```

* **Only reconciled payments.** The sync agent pushes a payment only when Tally has a BRS bank date for it, and only for ledgers under **Sundry Creditors** (or the groups in `payee_groups`).
* **Never twice.** `source_key` = Tally voucher GUID + supplier ledger. Re-pushing updates a row that has not gone out; a sent row is never rewritten. A send that may or may not have reached WhatsApp (server died mid-send) is closed `FAILED / INTERRUPTED` and is never re-sent automatically.
* **Start date.** Payments with a bank date before `PAYMENT_ADVICE_START_DATE` are recorded as `SKIPPED / BEFORE_START_DATE`.
* **Number.** A number the accounts team sets on the page wins; otherwise the Tally ledger's Mobile No. A ledger can be set to "never send".

## Statuses

| Status | Meaning |
|---|---|
| PENDING | Ready; the worker sends it within a minute (if sending is enabled) |
| NO_NUMBER | No WhatsApp number. Add one on the page and it goes out |
| SENDING | Being sent now |
| SENT → DELIVERED → READ | From Meta. Never moves backwards |
| FAILED | `failure_code` / `failure_reason` say why. **Resend** after fixing |
| SKIPPED | Before start date, not reconciled, "never send", or skipped by hand |

## API

| Method | Path | Permission |
|---|---|---|
| POST | `/payment-advice/ingest` `{records:[…]}` | `ingest_payment_advice` |
| GET | `/payment-advice/summary` `?from_date&to_date&search` | `view_payment_advice` |
| GET | `/payment-advice` `?from_date&to_date&status=A,B&search&sort&order&limit&offset` | `view_payment_advice` |
| GET | `/payment-advice/:id` | `view_payment_advice` |
| GET | `/payment-advice/:id/pdf` | `view_payment_advice` |
| POST | `/payment-advice/:id/resend` `{force?:true}` | `manage_payment_advice` |
| POST | `/payment-advice/:id/skip` | `manage_payment_advice` |
| PUT | `/payment-advice/contact` `{ledger_name, whatsapp, skip}` | `manage_payment_advice` |
| GET/POST | `/payment-advice/webhook` | public: verify token / Meta HMAC signature |

## Production setup

1. **Deploy** (migration `20270210120000-payment-advice` runs on deploy): adds `payment_advice`, `payment_advice_contact` and three permission keys.
2. **`.env` on the server** — sending stays **off** until step 5:

   ```
   WA_PHONE_NUMBER_ID=1360267477173154        # +91 96299 16199 (Daily Needs WABA 125983830603924)
   WA_ACCESS_TOKEN=EAA...                     # System user "payment-advice", never expires
   WA_GRAPH_VERSION=v21.0
   PAYMENT_ADVICE_TEMPLATE=payment_advice     # Utility, Document header, 4 body variables
   PAYMENT_ADVICE_TEMPLATE_LANG=en
   PAYMENT_ADVICE_START_DATE=2026-12-08
   PAYMENT_ADVICE_SEND_ENABLED=false
   # optional - delivery / read ticks:
   META_APP_SECRET=...                        # Daily Needs app → Settings → Basic → App secret
   META_WEBHOOK_VERIFY_TOKEN=<random string>
   ```
   Reload PM2 after editing.
3. **Service account for the sync agent**, following `scripts/auth/service-accounts.sql`: a login flagged `is_service_account = 1`, with an IP allow-list of the Tally server's address, on a designation that holds **only** `ingest_payment_advice`. Issue its token and put it in the Tally server's `config.json` as `api_token`.
4. **Grant** `view_payment_advice` (and `manage_payment_advice` for the accounts head) to the accounts designations.
5. **Tally server:** put `tally_sync.py` next to `payment_advice.py` and `config.json` (with `"api_url": "https://api.dnds.co.in"` and `api_token`). Run `python tally_sync.py --dry-run`, then `python tally_sync.py`. Check the page: rows appear, nothing is sent yet.
6. **Turn sending on:** `PAYMENT_ADVICE_SEND_ENABLED=true`, reload PM2. Watch the page.
7. **Schedule** `tally_sync.py` on the Tally server (Task Scheduler), e.g. 1 pm and 7 pm, after BRS. TallyPrime must be open with the company loaded.
8. *(Optional)* **Webhook** for delivered/read: in the Daily Needs app → WhatsApp → Configuration, callback `https://api.dnds.co.in/payment-advice/webhook`, verify token as above, subscribe to `messages`. **Check first** that this app's webhook is not already used by the customer-bill system — an app has one callback URL.

## Turning it off

`PAYMENT_ADVICE_SEND_ENABLED=false` and reload: nothing more is sent; pushes are still received and listed. To stop pushes, disable the service account (`user.status = 0`).

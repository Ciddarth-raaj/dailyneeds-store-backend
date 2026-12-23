# Google Reviews

Head office sees every Google review of the five outlets on **Miscellaneous → Google Reviews** (`/google-reviews`), gets an AI-drafted reply, and approves, edits or skips it.

**Nothing is ever posted to Google without a person approving the exact text.** There is no setting, job or flag that posts by itself.

## How it works

```
Google Business Profile                     dnds.co.in (Lightsail)
-----------------------                     ----------------------
reviews  ──hourly: what changed──────────►  google_review            CACHE, 25 days at most
         ──4:40 am: every review─────────►
                                            Claude drafts a reply  → google_review_reply (DRAFT)
                                            a person approves the exact text
reply    ◄──one PUT──────────────────────   DRAFT → POSTING → POSTED
```

* **Drafts by themselves** only for unanswered reviews written after Google was first connected. Older ones get a draft when someone presses **Draft reply**. Reconnecting does not move that date.
* **Before posting**, the review is read from Google again. Deleted, edited since the draft, or already answered: nothing is posted.
* **A post is never sent twice.** Every status change names the status it expects, and a review has at most one open row.
* **After a timeout** Google is asked whether the reply is there, three times over a few seconds. There: `POSTED`. Not there: `FAILED`. Google cannot be asked: it stays `POSTING` ("Waiting for Google to confirm") and a job that only reads settles it, every 5 minutes. A person decides whether to post again.
* **Replies made elsewhere** (another tool, or on Google itself) are shown but never drafted over, edited or deleted here. Only a reply posted from this page, and not changed on Google since, can be edited or deleted here.

## Google's rules that shaped this

[Business Profile API policies](https://developers.google.com/my-business/content/policies), read again on 23 Dec 2026.

* Review content may be stored for 30 days at most. A row not re-read for 25 days is deleted at 4:20 am, **also with the sync off or the connection broken**, so then the list empties itself.
* It may not be aggregated: the cards show Google's own rating and count. Do not build trend reports or complaint summaries on `google_review` without a policy check.
* `google_review_reply` is our own record and is kept: reply text, who approved, times. It has no review text and no customer name column. A first name that is part of the reply ("Dear Revathy") stays, by Vinodh's decision of 23 Dec 2026.
* `ai_call_log` (purpose `google_review_reply`) holds cost, language and flags. No review text, no reply text.

## Statuses

| Status | Meaning |
|---|---|
| DRAFT | Waiting for approval |
| POSTING | Sent, or Google has not confirmed yet |
| POSTED | On Google |
| FAILED | Not on Google. `failure_reason` says why; approve again to retry |
| SKIPPED | Closed: by hand, already replied on Google, or review deleted |
| STALE | The customer edited the review after the draft. Redraft it |

`action` is `REPLY`, or `EDIT` / `DELETE` for a change to a posted reply. For those, `POSTED` means the change is done on Google.

## Permissions

| Key | Allows |
|---|---|
| `view_google_reviews` | See reviews of the person's **own outlet** only. No drafts |
| `reply_google_reviews` | All outlets; draft, edit, approve and post, skip, edit and delete replies. Needs no other key |
| `manage_google_reviews` | All outlets; connect Google, match outlets, sync. No drafts or replies |

Administrators have all three. The migration adds the keys and **grants nothing**: give them on the rights screen.

The own outlet is read live from Employee Master (`repository/employee_branch.js`), never from the login token. No active employee record or no branch is refused. HR's `employee_scope_all_branches` does not apply here.

## API

| Method | Path | Permission |
|---|---|---|
| GET | `/google-reviews/status` | any of the three |
| GET | `/google-reviews/summary` | any, scoped |
| GET | `/google-reviews` `?waiting&outlet_id&location_id&stars&replied=yes\|no&from_date&to_date&search&limit&offset` | any, scoped; `waiting` needs reply |
| POST | `/google-reviews/:reviewId/draft` `{text?}` | reply |
| PUT | `/google-reviews/replies/:id` `{text}` | reply |
| POST | `/google-reviews/replies/:id/approve` `{text}` (exactly the text shown) | reply |
| POST | `/google-reviews/replies/:id/skip` | reply |
| PUT | `/google-reviews/:reviewId/posted-reply` `{text, confirm:true}` | reply |
| DELETE | `/google-reviews/:reviewId/posted-reply?confirm=true` | reply |
| POST | `/google-reviews/sync` `{full?}` | manage |
| GET | `/google-reviews/oauth/start` | manage |
| GET | `/google-reviews/oauth/callback` | public: one-time `state`, 10 minutes |
| PUT | `/google-reviews/locations/:id` `{outlet_id}` | manage |

Google and AI failures are answered as 4xx on purpose: the web app drops the message of a 5xx.

## Where it lives

| File | What |
|---|---|
| `usecase/google_reviews.js` | the rules: connect, sync, draft, approve, recover |
| `repository/google_reviews.js` | storage. Text travels as bytes because the shared pool uses 3-byte utf8, which destroys emoji |
| `services/google_business_client.js` | Google over axios. Reads retry; writes never do. Its errors carry no secret |
| `services/google_review_drafter.js` | the prompt, and the checks on what comes back |
| `utils/google_reviews.js` | who sees what; Google's formats |
| `test_support/google_reviews.js` | fake Google and Claude, and the scenarios run on both memory and MySQL |

The review is untrusted text: it goes to Claude as JSON data, and the answer is checked in code (no refund, discount, staff action, date, "we have told...", link or other phone number). A draft that breaks a rule is thrown away and a person types the reply. The word checks cannot catch everything; the person approving is the safeguard.

## Settings (`.env` on the server)

| Variable | Meaning |
|---|---|
| `GOOGLE_REVIEWS_CLIENT_ID` | OAuth client id |
| `GOOGLE_REVIEWS_CLIENT_SECRET` | OAuth client secret |
| `GOOGLE_REVIEWS_TOKEN_KEY` | 64 hex characters (`openssl rand -hex 32`). Changing it means reconnecting Google |
| `GOOGLE_REVIEWS_REDIRECT_URI` | default `https://api.dnds.co.in/google-reviews/oauth/callback` |
| `GOOGLE_REVIEWS_SYNC_ENABLED` | `true` runs the hourly and nightly sync. Default off |
| `GOOGLE_REVIEWS_POST_ENABLED` | `true` allows posting. **Default off** |
| `GOOGLE_REVIEWS_CONTACT_PHONE` | default `74022 99999` |
| `GOOGLE_REVIEWS_PAGE_URL` | where the sign-in returns to, default `https://dnds.co.in/google-reviews` |

`ANTHROPIC_API_KEY` is already there. Reload PM2 after a change. With nothing set the app starts normally and the page says what is missing.

## Web server logs: do this before connecting Google

Google's sign-in returns to `/google-reviews/oauth/callback?code=...&state=...`. The app never logs that address, but **nginx does by default**, in its access log and, when the app is down, in its error log. On the server:

1. Find the file that serves the API:
   `sudo nginx -T 2>/dev/null | grep -nE "configuration file|server_name|proxy_pass"`
   Use the file whose block has `server_name api.dnds.co.in` and a `proxy_pass`.
2. Copy it **outside** the nginx folders, so that nginx does not load the copy too: `sudo cp <file> ~/nginx-api-backup.conf`
3. Open it (`sudo nano <file>`). In the `server { ... }` block for `api.dnds.co.in` that listens on **443**, find the existing `location / { ... }`. Add this **above** it:

   ```nginx
   # Google sign-in: the address holds a one-time code. Never log it.
   location = /google-reviews/oauth/callback {
       access_log off;
       error_log /dev/null emerg;
       # then the same lines as inside "location / { ... }":
       # proxy_pass ... and every proxy_set_header ...
   }
   ```
4. Check it: `sudo nginx -t`. Only if it says *test is successful*: `sudo systemctl reload nginx`. If not, put the copy back: `sudo cp ~/nginx-api-backup.conf <file>`
5. Prove it, with made-up values: open
   `https://api.dnds.co.in/google-reviews/oauth/callback?code=TEST123&state=TEST123`
   then run `sudo grep -rl TEST123 /var/log/nginx/ ~/.pm2/logs/`. It must print nothing. If step 1 shows an `access_log` in another folder, search that folder too.

If the domain is behind anything else that keeps request logs (a load balancer, a CDN), it needs the same exclusion.

## Going live

1. Google Cloud project `daily-needs-review`: enable **Google My Business API**, **My Business Account Management API** and **My Business Business Information API**.
2. OAuth consent screen: External, then publish to **In production** (in Testing, Google ends the connection after 7 days). The "unverified app" warning at sign-in is expected.
3. OAuth client of type **Web application**, with the redirect address above. Never paste the client secret into a chat.
4. Put the settings in `.env`, sync and posting both off.
5. Deploy the backend (the migration runs), then the frontend.
6. Do the web server steps above.
7. On the page press **Connect Google**, sign in with the login that manages the listings, and check the five outlet matches.
8. Press **Sync now** and compare each outlet's total with Google. Then set `GOOGLE_REVIEWS_SYNC_ENABLED=true`.
9. Give the permissions on the rights screen.
10. Set `GOOGLE_REVIEWS_POST_ENABLED=true` and post **one** reply that Vinodh chooses. Check it on Google Maps before normal use.

**To undo:** set both switches to off and reload PM2. The page keeps working and nothing is sent to Google. With the sync off, cached reviews disappear after 25 days.

## Tests

```
node --test usecase/google_reviews.test.js services/google_reviews.test.js routes/google_reviews.test.js
GR_TEST_MYSQL=mysql://user:pass@127.0.0.1:3306/scratch node --test repository/google_reviews.mysql.test.js
```

The second drops tables: use a scratch database only.

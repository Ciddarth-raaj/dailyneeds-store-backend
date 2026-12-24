# Instagram & Facebook comments

**Status: access check only.** The module is not built yet. First we prove that Meta gives us ordinary customers' comments.

## Meta setup (at a computer)

Checked against Meta's developer docs on 24 Dec 2026. Meta moves its screens often, so a button may be named slightly differently.

**Leave the existing "Daily Needs" app, its webhook and its token alone.** WhatsApp payment advices run on them.

### 1. Find the right business

Open `https://business.facebook.com/settings` and choose the business that owns the Facebook Page. Under **Accounts**, check that both the **Page** and the **Instagram account** are listed.

### 2. Make a new app

1. Open `https://developers.facebook.com/apps/creation/`.
2. App name `Daily Needs Comments`, and a contact email. **Next**.
3. Use cases: choose **Manage everything on your Page**. If one for managing Instagram comments or content is offered, choose that too.
4. Business: choose the same business as in step 1.
5. Finish, then **Go to dashboard**. If the use cases list permissions to add, add the ones in step 4 below.

### 3. Make a new system user

In Business settings, **System users → Add**:

1. Name `dnds-comments`, role **Employee** (an Admin one can reach everything).
2. **Assign assets**, and give it only these:
   * **App** "Daily Needs Comments": Manage app
   * **Page**: the rights to view content, create content, and moderate comments
   * **Instagram account**: the rights to view content and manage comments

### 4. Make the token

1. On the system user press **Generate token** and choose "Daily Needs Comments".
2. Expiry: **Never**.
3. Tick exactly these: `pages_show_list`, `pages_read_engagement`, `pages_read_user_content`, `pages_manage_engagement`, `instagram_basic`, `instagram_manage_comments`, `business_management`.
4. The token is shown once. Copy it straight into the server's `.env`. **Never into a chat, a screenshot or git.**

### 5. Put it on the server

```
cd ~/dailyneeds-store-backend
nano .env
```

Add these lines at the end, then save (Ctrl+O, Enter, Ctrl+X):

```
SOCIAL_META_TOKEN=<the token>
SOCIAL_FB_PAGE_ID=<the Page id, digits only>
```

The Page id is in Business settings → Pages, under the Page's name. If you cannot find it, leave it out: the check lists it. Nothing needs a restart.

### 6. Run the check

It only reads, and it runs from the branch without deploying anything:

```
cd ~/dailyneeds-store-backend
git fetch origin feat/social-comments
git show origin/feat/social-comments:scripts/social/check-access.js | node -
```

It prints counts, permission names, our own account ids and Meta's error codes. It never prints the token, customers' names or comment text, so the output is safe to share.

| Result | What it means |
|---|---|
| All `OK` and `NOTE` | We can build the rest |
| `STOP ... gives none from other people` | The app may have to be switched to Live, or need Meta's App Review. New apps start in Development mode |
| `STOP Missing permissions` | Make the token again with the missing ones ticked |
| `STOP ... does not reach the Page` | Assign the Page to the system user (step 3) |
| `NOTE no recent comments to test with` | Comment on a post from a personal account that has **no** role on the app or the business, then run it again |

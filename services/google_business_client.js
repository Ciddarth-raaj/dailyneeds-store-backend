const axios = require("axios");

/**
 * Google Business Profile over axios (the server's Node has no global fetch).
 *
 * EVERY ERROR LEAVING THIS FILE IS A GoogleError. An axios error carries the
 * whole request - client secret, authorisation code, tokens - so none may
 * reach a log or a caller.
 *
 * Reads retry 429, 5xx and network failures with backoff. WRITES ARE NEVER
 * RETRIED: after a timeout nobody knows whether Google took the reply, so the
 * usecase reads the review instead (`uncertain` marks those errors).
 */

const SCOPE = "https://www.googleapis.com/auth/business.manage";
const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const ACCOUNTS_URL = "https://mybusinessaccountmanagement.googleapis.com/v1/accounts";
const INFO_URL = "https://mybusinessbusinessinformation.googleapis.com/v1";
const REVIEWS_URL = "https://mybusiness.googleapis.com/v4";

const TIMEOUT_MS = 20000;
const BACKOFF_MS = [1000, 3000, 8000];

class GoogleError extends Error {
  constructor(message, { status = 0, code = null, uncertain = false } = {}) {
    super(message);
    this.name = "GoogleError";
    this.status = status;
    this.code = code;
    this.uncertain = uncertain;
  }
}

function toGoogleError(err) {
  if (err instanceof GoogleError) return err;
  const res = err && err.response;
  if (!res) {
    const timedOut = err && (err.code === "ECONNABORTED" || err.code === "ETIMEDOUT");
    return new GoogleError(timedOut ? "Google did not answer in time" : "Could not reach Google", {
      code: timedOut ? "TIMEOUT" : "NETWORK",
      uncertain: true,
    });
  }
  const body = res.data || {};
  // The token endpoint answers {error: "invalid_grant"}; the APIs {error: {status, message}}.
  const code = typeof body.error === "string" ? body.error : (body.error && body.error.status) || `HTTP_${res.status}`;
  const detail = body.error && typeof body.error === "object" && body.error.message ? `: ${body.error.message}` : "";
  return new GoogleError(`Google answered ${res.status} (${code})${String(detail).slice(0, 250)}`, {
    status: res.status,
    code: String(code).slice(0, 64),
    uncertain: res.status >= 500 || res.status === 408,
  });
}

const RESOURCE_RE = /^[A-Za-z0-9_\-./=]+$/;
function resource(name) {
  if (!RESOURCE_RE.test(String(name)) || String(name).includes("..")) {
    throw new GoogleError("Unexpected Google resource name", { code: "BAD_NAME" });
  }
  return name;
}

function authUrl({ clientId, redirectUri, state }) {
  const q = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: SCOPE,
    access_type: "offline",
    prompt: "consent",
    state,
  });
  return `${AUTH_URL}?${q.toString()}`;
}

function createGoogleBusiness(deps = {}) {
  const http = deps.http || axios;
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = deps.now || (() => Date.now());

  async function tokenRequest(form) {
    try {
      const res = await http.request({
        method: "POST",
        url: TOKEN_URL,
        data: new URLSearchParams(form).toString(),
        headers: { "content-type": "application/x-www-form-urlencoded" },
        timeout: TIMEOUT_MS,
      });
      return res.data || {};
    } catch (err) {
      throw toGoogleError(err);
    }
  }

  /** The one-time code from the sign-in, for tokens. */
  async function exchangeCode({ clientId, clientSecret, redirectUri, code }) {
    const t = await tokenRequest({
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      grant_type: "authorization_code",
      code,
    });
    return { refreshToken: t.refresh_token || null, scope: String(t.scope || "") };
  }

  /** API calls for one refresh token. The access token lives here, in memory only. */
  function session({ clientId, clientSecret, refreshToken }) {
    let access = null; // { token, until }

    async function accessToken() {
      if (access && access.until > now()) return access.token;
      const t = await withRetry(() =>
        tokenRequest({
          client_id: clientId,
          client_secret: clientSecret,
          refresh_token: refreshToken,
          grant_type: "refresh_token",
        })
      );
      access = { token: t.access_token, until: now() + (Number(t.expires_in || 3600) - 120) * 1000 };
      return access.token;
    }

    async function withRetry(fn, retries = BACKOFF_MS.length) {
      for (let attempt = 0; ; attempt++) {
        try {
          return await fn();
        } catch (e) {
          const err = toGoogleError(e);
          const retryable = err.uncertain || err.status === 429;
          if (!retryable || attempt >= retries) throw err;
          await sleep(BACKOFF_MS[attempt]);
        }
      }
    }

    async function send({ method, url, params, data, timeout = TIMEOUT_MS }) {
      for (let attempt = 0; ; attempt++) {
        let token;
        try {
          token = await accessToken();
        } catch (e) {
          // No API call was made, so a write certainly did not happen.
          const err = toGoogleError(e);
          err.uncertain = method === "GET" ? err.uncertain : false;
          throw err;
        }
        try {
          const res = await http.request({
            method, url, params, data, timeout,
            headers: { authorization: `Bearer ${token}` },
          });
          return res.data || {};
        } catch (e) {
          const err = toGoogleError(e);
          // An expired access token: refused before anything was done, so once more is safe.
          if (err.status === 401 && attempt === 0) {
            access = null;
            continue;
          }
          throw err;
        }
      }
    }

    const read = (req, retries) => withRetry(() => send({ method: "GET", ...req }), retries);

    async function all(url, params, key) {
      const out = [];
      let pageToken;
      const seen = new Set();
      do {
        const page = await read({ url, params: pageToken ? { ...params, pageToken } : params });
        out.push(...(page[key] || []));
        pageToken = page.nextPageToken;
        if (pageToken && seen.has(pageToken)) throw new GoogleError("Google repeated a page", { code: "PAGING" });
        if (pageToken) seen.add(pageToken);
      } while (pageToken);
      return out;
    }

    return {
      listAccounts: () => all(ACCOUNTS_URL, { pageSize: 20 }, "accounts"),
      listLocations: (account) =>
        all(
          `${INFO_URL}/${resource(account)}/locations`,
          { readMask: "name,title,storeCode,metadata", pageSize: 100 },
          "locations"
        ),
      listReviews: (account, location, pageToken) =>
        read({
          url: `${REVIEWS_URL}/${resource(account)}/${resource(location)}/reviews`,
          params: { pageSize: 50, orderBy: "updateTime desc", ...(pageToken ? { pageToken } : {}) },
        }),
      /** `quick` for a check while somebody waits: one attempt, short timeout. */
      getReview: (name, { quick = false } = {}) =>
        read({ url: `${REVIEWS_URL}/${resource(name)}`, timeout: quick ? 8000 : TIMEOUT_MS }, quick ? 0 : 1),
      putReply: (name, comment) =>
        send({ method: "PUT", url: `${REVIEWS_URL}/${resource(name)}/reply`, data: { comment } }),
      deleteReply: (name) => send({ method: "DELETE", url: `${REVIEWS_URL}/${resource(name)}/reply` }),
    };
  }

  return { authUrl, exchangeCode, session };
}

module.exports = { createGoogleBusiness, GoogleError, toGoogleError, authUrl, SCOPE };

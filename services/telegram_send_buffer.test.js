/**
 * sendDocumentBuffer, against a local HTTP server standing in for Telegram.
 *
 *   node --test services/telegram_send_buffer.test.js
 */
const { it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");

process.env.TELEGRAM_BOT_TOKEN = "1:TEST";
delete process.env.IS_TEST;

let server;
let seen;
let answer;
let telegram;

before(async () => {
  server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    // Node's own multipart parser: the body must be well formed.
    const form = await new Response(Buffer.concat(chunks), { headers: { "content-type": req.headers["content-type"] } }).formData();
    const file = form.get("document");
    seen = {
      url: req.url,
      chat: form.get("chat_id"),
      caption: form.get("caption"),
      name: file.name,
      type: file.type,
      bytes: Buffer.from(await file.arrayBuffer()),
    };
    res.writeHead(answer.status, { "content-type": "application/json" });
    res.end(JSON.stringify(answer.body));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));

  // The service builds its own client; point that client at the local server.
  const axios = require(require.resolve("axios", { paths: [require.resolve("messaging-api-telegram")] }));
  const create = axios.create;
  axios.create = (config) => create({ ...config, proxy: false, baseURL: `http://127.0.0.1:${server.address().port}/bot1:TEST/` });
  telegram = require("./telegram")();
  axios.create = create;
});
after(() => server.close());

it("uploads the bytes, caption and a safe file name", async () => {
  answer = { status: 200, body: { ok: true, result: { message_id: 1 } } };
  const bytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0x0d, 0x0a, 0x2d]);
  const r = await telegram.sendDocumentBuffer("-100123", bytes, 'Missing "x"\r\n_ECR 2026-12-30.pdf', "Missing punch\nECR – 2");
  assert.deepEqual(r, { code: 200 });
  assert.equal(seen.url, "/bot1:TEST/sendDocument");
  assert.equal(seen.chat, "-100123");
  assert.equal(seen.caption.replace(/\r\n/g, "\n"), "Missing punch\nECR – 2");
  assert.equal(seen.name, "Missing_x__ECR_2026-12-30.pdf");
  assert.equal(seen.type, "application/pdf");
  assert.ok(seen.bytes.equals(bytes));
});

it("rejects with Telegram's own reason, and never the token", async () => {
  answer = { status: 400, body: { ok: false, error_code: 400, description: "Bad Request: chat not found" } };
  await assert.rejects(telegram.sendDocumentBuffer("-1", Buffer.from("x"), "a.pdf"), (err) => {
    assert.equal(err.message, "Telegram API - Bad Request: chat not found");
    assert.ok(!JSON.stringify(err).includes("1:TEST"));
    return true;
  });
});

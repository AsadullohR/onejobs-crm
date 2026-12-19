// node --test "test/*.test.js"
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const express = require("express");
const multer = require("multer");
const { setupReceiptCapture, TTL_MS } = require("../receiptCapture");

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 1)]);

async function withApp(fn, { clock } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rc-"));
  const receiptUpload = multer({
    storage: multer.diskStorage({ destination: dir, filename: (r, f, cb) => cb(null, "rcpt-" + Math.random().toString(36).slice(2) + path.extname(f.originalname).toLowerCase()) }),
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: (r, f, cb) => cb(null, /\.(jpe?g|png|gif|pdf)$/i.test(f.originalname)),
  });
  const app = express();
  app.use(express.json());
  // fake auth: the user comes from a header
  const auth = (req, res, next) => { const u = req.headers["x-user"]; if (!u) return res.status(401).json({ error: "no" }); const [id, role] = u.split(":"); req.user = { id: Number(id), role }; next(); };
  const needRole = (roles) => (req, res, next) => (roles.includes(req.user.role) ? next() : res.status(403).json({ error: "Ruxsat yo'q" }));
  setupReceiptCapture({ app, auth, needRole, enterRoles: ["cashier", "admin"], receiptUpload, now: clock });
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const j = async (method, url, opts = {}) => { const r = await fetch(base + url, { method, ...opts }); const t = await r.text(); let b; try { b = JSON.parse(t); } catch (e) { b = t; } return { status: r.status, body: b }; };
  const photo = (buf = JPEG, name = "chek.jpg") => { const fd = new FormData(); fd.append("file", new Blob([buf]), name); return { body: fd }; };
  try { return await fn({ j, photo, dir }); } finally { server.close(); fs.rmSync(dir, { recursive: true, force: true }); }
}
const U = (id = 7, role = "cashier") => ({ headers: { "x-user": `${id}:${role}` } });

test("only a cashier or admin can open a session", async () => {
  await withApp(async ({ j }) => {
    assert.equal((await j("POST", "/api/cashier/receipt-session")).status, 401);
    assert.equal((await j("POST", "/api/cashier/receipt-session", U(1, "manager"))).status, 403);
    assert.equal((await j("POST", "/api/cashier/receipt-session", U(1, "sales"))).status, 403);
    assert.equal((await j("POST", "/api/cashier/receipt-session", U(7, "cashier"))).status, 200);
  });
});

test("full flow: session -> phone page -> photo -> computer sees the file URL", async () => {
  await withApp(async ({ j, photo, dir }) => {
    const s = (await j("POST", "/api/cashier/receipt-session", U())).body;
    assert.match(s.url, /\/api\/c\/[\w-]{30,}$/);
    assert.equal(s.expiresInSec, 600);
    assert.deepEqual((await j("GET", `/api/cashier/receipt-session/${s.token}`, U())).body, { status: "pending", url: null });
    const page = await j("GET", `/api/c/${s.token}`);
    assert.equal(page.status, 200); assert.match(page.body, /capture="environment"/); assert.match(page.body, new RegExp(`/api/receipt-capture/${s.token}`));
    assert.equal((await j("POST", `/api/receipt-capture/${s.token}`, photo())).status, 200);   // phone: no login
    const st = (await j("GET", `/api/cashier/receipt-session/${s.token}`, U())).body;
    assert.equal(st.status, "done"); assert.match(st.url, /\/uploads\/rcpt-.*\.jpg$/);
    assert.equal(fs.readdirSync(dir).length, 1);
  });
});

test("a link works once: second photo and a reopened page are refused", async () => {
  await withApp(async ({ j, photo, dir }) => {
    const s = (await j("POST", "/api/cashier/receipt-session", U())).body;
    assert.equal((await j("POST", `/api/receipt-capture/${s.token}`, photo())).status, 200);
    assert.equal((await j("POST", `/api/receipt-capture/${s.token}`, photo())).status, 410);
    assert.equal((await j("GET", `/api/c/${s.token}`)).status, 410);
    assert.equal(fs.readdirSync(dir).length, 1);
  });
});

test("unknown token: 404 and nothing is written", async () => {
  await withApp(async ({ j, photo, dir }) => {
    assert.equal((await j("POST", "/api/receipt-capture/not-a-token", photo())).status, 404);
    assert.equal((await j("GET", "/api/c/not-a-token")).status, 404);
    assert.equal(fs.readdirSync(dir).length, 0);
  });
});

test("links expire after 10 minutes", async () => {
  let t = 1_000_000;
  await withApp(async ({ j, photo, dir }) => {
    const s = (await j("POST", "/api/cashier/receipt-session", U())).body;
    t += TTL_MS + 1;
    assert.equal((await j("POST", `/api/receipt-capture/${s.token}`, photo())).status, 404);
    assert.equal((await j("GET", `/api/cashier/receipt-session/${s.token}`, U())).status, 404);
    assert.equal(fs.readdirSync(dir).length, 0);
  }, { clock: () => t });
});

test("only images are accepted; a fake .jpg is deleted", async () => {
  await withApp(async ({ j, photo, dir }) => {
    const s = (await j("POST", "/api/cashier/receipt-session", U())).body;
    assert.equal((await j("POST", `/api/receipt-capture/${s.token}`, photo(Buffer.from("<script>alert(1)</script>"), "x.jpg"))).status, 400);
    assert.equal((await j("POST", `/api/receipt-capture/${s.token}`, photo(JPEG, "x.exe"))).status, 400);
    assert.equal(fs.readdirSync(dir).length, 0);
    assert.equal((await j("POST", `/api/receipt-capture/${s.token}`, photo())).status, 200);   // still usable after a bad try
  });
});

test("another user cannot read someone else's session", async () => {
  await withApp(async ({ j }) => {
    const s = (await j("POST", "/api/cashier/receipt-session", U(7))).body;
    assert.equal((await j("GET", `/api/cashier/receipt-session/${s.token}`, U(8, "cashier"))).status, 404);
    assert.equal((await j("GET", `/api/cashier/receipt-session/${s.token}`, U(7))).status, 200);
  });
});

test("at most 10 open links per user: the oldest is dropped", async () => {
  await withApp(async ({ j }) => {
    const first = (await j("POST", "/api/cashier/receipt-session", U())).body;
    for (let i = 0; i < 10; i++) await j("POST", "/api/cashier/receipt-session", U());
    assert.equal((await j("GET", `/api/cashier/receipt-session/${first.token}`, U())).status, 404);
  });
});

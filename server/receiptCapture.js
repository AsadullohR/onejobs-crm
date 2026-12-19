/**
 * Phone camera -> Kassa check photo, through a QR code.
 *
 *  1. The cashier's computer asks POST /api/cashier/receipt-session for a one-time link and shows it as a QR code.
 *  2. The phone opens GET /api/c/<token> (a tiny self-contained page), takes the photo and sends it to
 *     POST /api/receipt-capture/<token>. That route needs no login: the unguessable, single-use, short-lived token
 *     IS the permission, and it can do nothing except attach one image to that session.
 *  3. The computer polls GET /api/cashier/receipt-session/<token> and gets the stored file's URL, which it then
 *     sends with the payment exactly like an ordinary uploaded receipt.
 *
 * Sessions live in memory (one server process): a restart only loses links that were still waiting for a photo.
 */
const crypto = require("crypto");
const fs = require("fs");

const TTL_MS = 10 * 60 * 1000;
const MAX_ACTIVE_PER_USER = 10;

const looksLikeImage = (buf) =>
  (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) ||                       // jpeg
  (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) ||    // png
  (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) ||                       // gif
  (buf.slice(0, 4).toString() === "RIFF" && buf.slice(8, 12).toString() === "WEBP"); // webp

const PAGE = (title, body, script = "") => `<!doctype html><html lang="uz"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${title}</title><style>
body{margin:0;font-family:system-ui,sans-serif;background:#0f172a;color:#f8fafc;display:flex;min-height:100vh;align-items:center;justify-content:center;text-align:center}
main{padding:24px;max-width:420px;width:100%}h1{font-size:20px;margin:0 0 8px}p{color:#94a3b8;font-size:14px;margin:6px 0 18px}
label.btn{display:block;background:#2563eb;color:#fff;border-radius:14px;padding:20px;font-size:18px;font-weight:700}
input{display:none}#msg{margin-top:18px;font-size:15px;min-height:22px}.ok{color:#4ade80}.err{color:#f87171}
</style></head><body><main>${body}</main>${script}</body></html>`;

const CAPTURE_SCRIPT = (token) => `<script>
const input=document.getElementById('f'),msg=document.getElementById('msg'),lab=document.getElementById('lab');
const say=(t,c)=>{msg.textContent=t;msg.className=c||''};
function shrink(file){return new Promise((res,rej)=>{const img=new Image(),u=URL.createObjectURL(file);
 img.onload=()=>{const m=1600,k=Math.min(1,m/Math.max(img.width,img.height)),c=document.createElement('canvas');
 c.width=Math.round(img.width*k);c.height=Math.round(img.height*k);c.getContext('2d').drawImage(img,0,0,c.width,c.height);
 URL.revokeObjectURL(u);c.toBlob(b=>b?res(b):rej(new Error('rasm')),'image/jpeg',0.82)};
 img.onerror=()=>rej(new Error('Rasmni o\\'qib bo\\'lmadi'));img.src=u})}
input.addEventListener('change',async()=>{const f=input.files&&input.files[0];if(!f)return;
 say('Yuborilmoqda…');
 try{const blob=await shrink(f),fd=new FormData();fd.append('file',blob,'chek.jpg');
  const r=await fetch('/api/receipt-capture/${token}',{method:'POST',body:fd});const j=await r.json().catch(()=>({}));
  if(!r.ok)throw new Error(j.error||('Xato '+r.status));
  lab.style.display='none';say('✅ Yuborildi. Bu oynani yopishingiz mumkin.','ok')}
 catch(e){say('⚠️ '+e.message+' — qayta urinib ko\\'ring','err')}input.value=''});
</script>`;

function setupReceiptCapture({ app, auth, needRole, enterRoles, receiptUpload, now = Date.now }) {
  const sessions = new Map(); // token -> { userId, createdAt, done, url, busy }

  const sweep = () => {
    const t = now();
    for (const [k, s] of sessions) if (t - s.createdAt > TTL_MS) sessions.delete(k);
  };
  const live = (token) => {
    sweep();
    const s = sessions.get(token);
    return s && now() - s.createdAt <= TTL_MS ? s : null;
  };

  // 1. computer: new session
  app.post("/api/cashier/receipt-session", auth, needRole(enterRoles), (req, res) => {
    sweep();
    const mine = [...sessions.entries()].filter(([, s]) => s.userId === req.user.id).sort((a, b) => a[1].createdAt - b[1].createdAt);
    while (mine.length >= MAX_ACTIVE_PER_USER) sessions.delete(mine.shift()[0]);
    const token = crypto.randomBytes(24).toString("base64url");
    sessions.set(token, { userId: req.user.id, createdAt: now(), done: false, url: null, busy: false });
    res.json({ token, url: `${req.protocol}://${req.get("host")}/api/c/${token}`, expiresInSec: TTL_MS / 1000 });
  });

  // 3. computer: has the photo arrived?
  app.get("/api/cashier/receipt-session/:token", auth, needRole(enterRoles), (req, res) => {
    const s = live(req.params.token);
    if (!s || s.userId !== req.user.id) return res.status(404).json({ error: "Havola eskirgan" });
    res.json({ status: s.done ? "done" : "pending", url: s.url });
  });

  // 2a. phone: the page
  app.get("/api/c/:token", (req, res) => {
    res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex" });
    const s = live(req.params.token);
    if (!s || s.done) {
      return res.status(s ? 410 : 404).send(PAGE("Chek rasmi",
        `<h1>${s ? "Rasm allaqachon yuborilgan" : "Havola eskirgan"}</h1><p>Kassadagi ekranda yangi QR kod oching.</p>`));
    }
    res.send(PAGE("Chek rasmi",
      `<h1>🧾 Chek rasmi</h1><p>Chekni tekis joyga qo'ying va rasmga oling.</p>
       <label class="btn" id="lab">📷 Rasmga olish<input id="f" type="file" accept="image/*" capture="environment"></label><div id="msg"></div>`,
      CAPTURE_SCRIPT(req.params.token)));
  });

  // 2b. phone: the photo. No login: the token is the permission, and it works once.
  app.post("/api/receipt-capture/:token", (req, res) => {
    const s = live(req.params.token);
    if (!s) return res.status(404).json({ error: "Havola eskirgan — kassada yangi QR kod oching" });
    if (s.done) return res.status(410).json({ error: "Rasm allaqachon yuborilgan" });
    if (s.busy) return res.status(409).json({ error: "Yuborilmoqda, kuting" });
    s.busy = true;
    receiptUpload.single("file")(req, res, (err) => {
      const fail = (code, msg) => { s.busy = false; return res.status(code).json({ error: msg }); };
      if (err) return fail(400, err.code === "LIMIT_FILE_SIZE" ? "Rasm 5MB dan katta" : "Yuklab bo'lmadi");
      if (!req.file) return fail(400, "Rasm yuboring (jpg yoki png)");
      let head;
      try { const fd = fs.openSync(req.file.path, "r"); head = Buffer.alloc(12); fs.readSync(fd, head, 0, 12, 0); fs.closeSync(fd); }
      catch (e) { head = Buffer.alloc(12); }
      if (!looksLikeImage(head)) {
        try { fs.unlinkSync(req.file.path); } catch (e) { /* already gone */ }
        return fail(400, "Bu rasm emas");
      }
      s.done = true; s.busy = false;
      s.url = `${req.protocol}://${req.get("host")}/uploads/${req.file.filename}`;
      res.json({ ok: true });
    });
  });

  return { sessions };
}

module.exports = { setupReceiptCapture, TTL_MS, looksLikeImage };

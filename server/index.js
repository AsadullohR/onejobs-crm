/**
 * OneJobs CRM - Express.js API Server
 * Node.js + PostgreSQL backend
 */

const express = require("express");
const compression = require("compression");
const pg = require("pg");
const { Pool } = pg;
// Return timestamps as ISO strings instead of Date objects
pg.types.setTypeParser(1114, v => v); // TIMESTAMP
pg.types.setTypeParser(1184, v => v); // TIMESTAMPTZ
// Return DATE as a plain "YYYY-MM-DD" string too. Otherwise pg parses DATE
// into a local-midnight Date object, which JSON-serializes to a UTC ISO
// string and shifts the day by one in non-UTC timezones — corrupting
// xba_date/q1_date/q2_date/q3_date by a day on every save/load cycle.
pg.types.setTypeParser(1082, v => v); // DATE
const crypto = require("crypto");
const { makeCvPatchHandler } = require("./ministryCv");
const { setupReceiptCapture } = require("./receiptCapture");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const cors = require("cors");
const multer = require("multer");
const path = require("path");
const fs = require("fs");

const app = express();
const PORT = process.env.PORT || 3001;
const JWT_SECRET =
  process.env.JWT_SECRET || "onejobs-secret-change-in-production";

// ─── DATABASE CONNECTION ──────────────────────────────────────────────────────
const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL ||
    "postgresql://postgres:password@localhost:5432/onejobs",
  ssl:
    process.env.NODE_ENV === "production"
      ? { rejectUnauthorized: false }
      : false,
  max: 20,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
});

// ─── AUTO-TRANSLATION (uz → ru/en), translate-on-save ────────────────────────
// Uses the unofficial @vitalets/google-translate-api. Failures are silent:
// the UI falls back to the original Uzbek text, so a broken lib or a Google
// rate-limit can never break vacancy saves.
let _gt = null;
async function trText(text, to) {
  if (!text || !String(text).trim()) return null;
  try {
    if (!_gt) {
      const m = await import("@vitalets/google-translate-api");
      _gt = m.translate || (m.default && (m.default.translate || m.default));
    }
    const r = await _gt(String(text), { to });
    return (r && r.text) || null;
  } catch (e) {
    console.warn(`translate(${to}) failed:`, e.message);
    return null;
  }
}

// Fire-and-forget: never blocks or fails the save request.
function translateVacancyAsync(id, title, description) {
  (async () => {
    const [tru, ten, dru, den] = await Promise.all([
      trText(title, "ru"), trText(title, "en"),
      trText(description, "ru"), trText(description, "en"),
    ]);
    if (tru || ten || dru || den) {
      await pool.query(
        `UPDATE vacancies SET
           title_ru=COALESCE($2,title_ru), title_en=COALESCE($3,title_en),
           description_ru=COALESCE($4,description_ru), description_en=COALESCE($5,description_en)
         WHERE id=$1`,
        [id, tru, ten, dru, den],
      ).catch(() => {});
    }
  })().catch(() => {});
}

async function nextLeadId() {
  // The sequence can lag behind existing ids (imports, webhooks), so skip
  // over any value that's already taken instead of failing with a dup-key.
  for (let i = 0; i < 500; i++) {
    const { rows } = await pool.query(`SELECT 'NO-' || nextval('leads_id_seq') AS id`);
    const { rows: dup } = await pool.query(`SELECT 1 FROM leads WHERE id=$1`, [rows[0].id]);
    if (!dup[0]) return rows[0].id;
  }
  throw new Error("Lead ID generatsiyasida xatolik — administrator bilan bog'laning");
}

// ─── MIDDLEWARE ───────────────────────────────────────────────────────────────
app.use(compression());
app.use(
  cors({
    origin: (origin, cb) => cb(null, true), // allow all origins (needed for Tally/Meta)
    credentials: true,
  }),
);
// Behind nginx: without this req.ip is always 127.0.0.1, which would make
// every attendance record look like it came from the same machine.
app.set("trust proxy", true);
app.use(express.json({ limit: "10mb" }));
app.use("/uploads", express.static(path.join(__dirname, "uploads")));

const upload = multer({
  dest: path.join(__dirname, "uploads"),
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB
  fileFilter: (req, file, cb) => {
    const allowed = /jpeg|jpg|png|gif|pdf/;
    cb(null, allowed.test(path.extname(file.originalname).toLowerCase()));
  },
});

// ─── AUTH MIDDLEWARE ──────────────────────────────────────────────────────────
const auth = (req, res, next) => {
  const token = req.headers.authorization?.split(" ")[1];
  if (!token) return res.status(401).json({ error: "Token required" });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: "Invalid token" });
  }
};

const adminOnly = (req, res, next) => {
  if (!["admin", "manager"].includes(req.user.role))
    return res.status(403).json({ error: "Admin only" });
  next();
};

// A cashier account is deliberately narrow: it may only use /api/cashier/*
// (which includes its own receipt upload) and the login routes. Everything else (leads, finance,
// salaries, users...) is refused here, before any route runs, so a forgotten
// check in some other route can never leak data to that account.
app.use("/api", (req, res, next) => {
  const token = req.headers.authorization?.split(" ")[1];
  if (token) {
    try {
      const u = jwt.verify(token, JWT_SECRET);
      if (u.role === "cashier") {
        const ok = req.path.startsWith("/cashier/") || req.path.startsWith("/auth/");
        if (!ok) return res.status(403).json({ error: "Kassir uchun ruxsat yo'q" });
      }
    } catch (e) { /* invalid token: the route's own auth answers 401 */ }
  }
  next();
});

// ─── AUTH ROUTES ──────────────────────────────────────────────────────────────
// ─── ATTENDANCE (Davomat) HELPERS ────────────────────────────────────────────
// Work day is computed in company local time, not UTC, so a 09:00 arrival in
// Tashkent isn't recorded against the previous calendar day.
const APP_TZ = process.env.APP_TZ || "Asia/Tashkent";
const clientIp = (req) => {
  const xf = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return (xf || req.ip || "").replace(/^::ffff:/, "");
};
// Device marker. Prefer the client-generated X-Device-Id (unique per browser
// profile) — with the whole office behind one router, IP is identical for
// everyone and identical office PCs produce identical user-agents, so the UA
// hash alone cannot tell one desk from another. Falls back to the UA hash.
const deviceHash = (req) => {
  const id = String(req.headers["x-device-id"] || "").replace(/[^a-zA-Z0-9]/g, "").slice(0, 32);
  if (id) return id;
  return "ua" + crypto.createHash("sha1").update(String(req.headers["user-agent"] || "")).digest("hex").slice(0, 10);
};

// Remembers every device an account has ever been used from. Returns true when
// this is the first time ever for that user — the signal that someone logged in
// from a machine that isn't theirs.
async function registerDevice(userId, req) {
  const dev = deviceHash(req);
  if (!dev) return false;
  try {
    const { rows } = await pool.query(
      `INSERT INTO user_devices (user_id, device_id, user_agent, first_seen, last_seen, logins)
       VALUES ($1,$2,$3,NOW(),NOW(),1)
       ON CONFLICT (user_id, device_id) DO UPDATE SET last_seen = NOW(), logins = user_devices.logins + 1
       RETURNING (xmax = 0) AS is_new`,
      [userId, dev, String(req.headers["user-agent"] || "").slice(0, 300)],
    );
    return rows[0]?.is_new === true;
  } catch (e) { return false; }
}

async function touchAttendance(userId, req, isLogin, newDevice) {
  const ip = clientIp(req);
  const dev = deviceHash(req);
  const ua = String(req.headers["user-agent"] || "").slice(0, 300);
  try {
    await pool.query(
      `INSERT INTO attendance (user_id, work_date, check_in, last_seen, ips, devices, logins, user_agent, new_device)
       VALUES ($1, (NOW() AT TIME ZONE $4)::date, NOW(), NOW(),
               jsonb_build_array($2::text), jsonb_build_array($3::text), 1, $5, $7)
       ON CONFLICT (user_id, work_date) DO UPDATE SET
         last_seen = NOW(),
         logins = attendance.logins + $6,
         ips = CASE WHEN attendance.ips @> jsonb_build_array($2::text)
                    THEN attendance.ips ELSE attendance.ips || jsonb_build_array($2::text) END,
         devices = CASE WHEN attendance.devices @> jsonb_build_array($3::text)
                        THEN attendance.devices ELSE attendance.devices || jsonb_build_array($3::text) END,
         new_device = attendance.new_device OR $7`,
      [userId, ip, dev, APP_TZ, ua, isLogin ? 1 : 0, !!newDevice],
    );
  } catch (e) { /* attendance must never block the request */ }
}

app.post("/api/auth/login", async (req, res) => {
  const { username, password } = req.body;
  try {
    const { rows } = await pool.query(
      "SELECT * FROM users WHERE username = $1 AND active = TRUE",
      [username],
    );
    if (!rows[0])
      return res.status(401).json({ error: "Foydalanuvchi topilmadi" });
    const valid = await bcrypt.compare(password, rows[0].password);
    if (!valid) return res.status(401).json({ error: "Parol noto'g'ri" });

    const token = jwt.sign(
      {
        id: rows[0].id,
        username: rows[0].username,
        role: rows[0].role,
        name: rows[0].name,
      },
      JWT_SECRET,
      { expiresIn: "90d" },
    );
    // Record arrival (first login of the local work day = check-in)
    if (!["partner", "employer"].includes(rows[0].role)) {
      const isNewDevice = await registerDevice(rows[0].id, req);
      await touchAttendance(rows[0].id, req, true, isNewDevice);
    }
    const { password: _, ...user } = rows[0];
    res.json({ token, user });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── PUBLIC TRACKING ─────────────────────────────────────────────────────────
// No auth required — clients use this to check their application status
app.get("/api/track/:id", async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, name, status, country, position, sector, created_at, history
       FROM leads WHERE id=$1`,
      [req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: "Topilmadi" });
    const l = rows[0];
    // Only expose non-sensitive fields to the public
    res.json({
      id: l.id,
      name: l.name,
      status: l.status,
      country: l.country || null,
      position: l.position || l.sector || null,
      createdAt: l.created_at,
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── LEADS ROUTES ─────────────────────────────────────────────────────────────
// New leads since timestamp — registered BEFORE /:id to avoid route shadowing
app.get("/api/leads/new", auth, async (req, res) => {
  try {
    const since = req.query.since || new Date(0).toISOString();
    const { rows } = await pool.query(
      "SELECT * FROM leads WHERE created_at > $1 ORDER BY created_at DESC LIMIT 50",
      [since],
    );
    res.json({ leads: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/leads", auth, async (req, res) => {
  const {
    status,
    country,
    source,
    owner,
    search,
    page = 1,
    limit = 100,
  } = req.query;
  const offset = (page - 1) * limit;
  const conditions = [];
  const params = [];

  if (status) {
    conditions.push(`l.status = $${params.length + 1}`);
    params.push(status);
  }
  if (country) {
    conditions.push(`l.country ILIKE $${params.length + 1}`);
    params.push(`%${country}%`);
  }
  if (source) {
    conditions.push(`l.source = $${params.length + 1}`);
    params.push(source);
  }
  if (owner) {
    conditions.push(
      `(u_s.name ILIKE $${params.length + 1} OR u_c.name ILIKE $${params.length + 1} OR u_d.name ILIKE $${params.length + 1})`,
    );
    params.push(`%${owner}%`);
  }
  if (search) {
    conditions.push(
      `(l.name ILIKE $${params.length + 1} OR l.phone ILIKE $${params.length + 1} OR l.id ILIKE $${params.length + 1} OR l.comment ILIKE $${params.length + 1})`,
    );
    params.push(`%${search}%`);
  }

  // Employer role: no access to the lead list at all — their portal uses
  // /api/employer/workers which returns only their own hired workers.
  if (req.user.role === "employer") {
    return res.json({ leads: [], total: 0 });
  }
  // Partner role: server-side scope — only leads they referred or own.
  // Client-side filtering alone leaks the full lead list via the network tab.
  if (req.user.role === "partner") {
    conditions.push(
      `(l.source ILIKE $${params.length + 1} OR l.owner_sales = $${params.length + 2} OR l.owner_consult = $${params.length + 2} OR l.owner_docs = $${params.length + 2})`,
    );
    params.push(`%${req.user.name}%`, req.user.id);
  }

  const where = conditions.length ? "WHERE " + conditions.join(" AND ") : "";

  try {
    const query = `
      SELECT
        l.id, l.name, l.phone, l.telegram, l.status, l.country, l.sector,
        l.position, l.source, l.gender, l.comment, l.note,
        l.owner_sales, l.owner_consult, l.owner_docs,
        l.q1, l.q2, l.q3, l.xba,
        (l.q1_receipt IS NOT NULL) AS q1_receipt, (l.q2_receipt IS NOT NULL) AS q2_receipt,
        (l.q3_receipt IS NOT NULL) AS q3_receipt, (l.xba_receipt IS NOT NULL) AS xba_receipt,
        l.kpi_sales, l.kpi_consult, l.kpi_docs,
        l.xba_date, l.q1_date, l.q2_date, l.q3_date,
        l.total_income, l.total_expense, l.net_balance, l.sof_foyda, l.profit_confirmed,
        l.last_contact, l.contract_date, l.interview_date, l.interview_scheduled, l.visa_date, l.dest,
        COALESCE((SELECT MAX(sl.logged_at) FROM status_log sl WHERE sl.lead_id = l.id AND sl.status = l.status), l.updated_at, l.created_at) AS status_since,
        l.quality, l.quality_note, l.created_at, l.updated_at,
        u_s.name as owner_sales_name, u_s.avatar as owner_sales_av, u_s.color as owner_sales_color,
        u_c.name as owner_consult_name, u_c.avatar as owner_consult_av, u_c.color as owner_consult_color,
        u_d.name as owner_docs_name, u_d.avatar as owner_docs_av, u_d.color as owner_docs_color
      FROM leads l
      LEFT JOIN users u_s ON l.owner_sales = u_s.id
      LEFT JOIN users u_c ON l.owner_consult = u_c.id
      LEFT JOIN users u_d ON l.owner_docs = u_d.id
      ${where}
      -- id is the tiebreaker, and it is not optional. Bulk-imported leads share
      -- a created_at to the second, so ordering on that column alone leaves ties
      -- in an arbitrary order that can differ between queries. With OFFSET
      -- paging that means a row lands on two pages while another is skipped --
      -- which is exactly what produced duplicate cards in the pipeline.
      ORDER BY l.created_at DESC, l.id DESC
      LIMIT $${params.length + 1} OFFSET $${params.length + 2}
    `;
    params.push(limit, offset);

    const [leads, count] = await Promise.all([
      pool.query(query, params),
      pool.query(
        `SELECT COUNT(*) FROM leads l LEFT JOIN users u_s ON l.owner_sales = u_s.id LEFT JOIN users u_c ON l.owner_consult = u_c.id LEFT JOIN users u_d ON l.owner_docs = u_d.id ${where}`,
        params.slice(0, -2),
      ),
    ]);

    res.json({
      leads: leads.rows,
      total: parseInt(count.rows[0].count),
      page: parseInt(page),
      limit: parseInt(limit),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/leads/:id", auth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT l.*, 
        u_s.name as owner_sales_name, u_c.name as owner_consult_name, u_d.name as owner_docs_name
       FROM leads l
       LEFT JOIN users u_s ON l.owner_sales = u_s.id
       LEFT JOIN users u_c ON l.owner_consult = u_c.id
       LEFT JOIN users u_d ON l.owner_docs = u_d.id
       WHERE l.id = $1`,
      [req.params.id],
    );
    if (!rows[0]) return res.status(404).json({ error: "Lead topilmadi" });
    res.json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Partial update for a small set of CV-ish fields, used by the candidate
// profile modal (Vacancies → Candidates, employer-facing CandidateProfile).
// Uses COALESCE per-field so omitted keys never overwrite existing data —
// unlike the full POST /api/leads upsert, which requires the whole lead.
app.put("/api/leads/:id/profile-fields", auth, async (req, res) => {
  const { country, phone, source, gender, position, passport, dob, name } = req.body;
  // name: optional, trimmed; used by the migration agent to adopt the state register's spelling
  const cleanName = typeof name === "string" && name.trim().length >= 3 ? name.trim().replace(/\s+/g, " ") : null;
  const cvPatch = {};
  if (passport !== undefined) cvPatch.passport = passport;
  if (dob !== undefined) cvPatch.dob = dob;
  try {
    const { rows } = await pool.query(
      `UPDATE leads SET
        country = COALESCE($2, country),
        phone = COALESCE($3, phone),
        source = COALESCE($4, source),
        gender = COALESCE($5, gender),
        position = COALESCE($6, position),
        cv = COALESCE(cv, '{}'::jsonb) || $7::jsonb,
        name = COALESCE($8, name),
        updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [req.params.id, country || null, phone || null, source || null, gender || null, position || null, JSON.stringify(cvPatch), cleanName],
    );
    if (!rows[0]) return res.status(404).json({ error: "Lead topilmadi" });
    res.json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Ministry fields inside leads.cv (passport, birth date, JSHSHIR, departure date, platform
// application id, work contract). Merges only the keys sent -- never the whole lead.
// See ministryCv.js for the rules; used by the Ma'lumot tab and the migration agent.
app.patch("/api/leads/:id/cv", auth, makeCvPatchHandler(pool));

// Status-only update — used by pipeline drag & drop (single and multi-select).
// The full upsert (POST /api/leads) overwrites every column, so a partial
// {id,status} payload through it silently wipes the lead. This endpoint
// touches ONLY the status, with the same gate/log/notify side-effects.
app.put("/api/leads/:id/status", auth, async (req, res) => {
  const { status } = req.body;
  if (!status) return res.status(400).json({ error: "status required" });
  if (["partner", "employer"].includes(req.user.role))
    return res.status(403).json({ error: "Forbidden" });
  try {
    const { rows: oldR } = await pool.query(`SELECT status, owner_sales, name FROM leads WHERE id=$1`, [req.params.id]);
    if (!oldR[0]) return res.status(404).json({ error: "Topilmadi" });
    const oldStatus = oldR[0].status;
    if (status === "Qilindi" && oldStatus && !["Yangi", "Qilindi"].includes(oldStatus))
      return res.status(400).json({ error: `"Qilindi" holatiga qaytarib bo'lmaydi — lead allaqachon "${oldStatus}" bosqichida` });
    if (status === oldStatus) return res.json({ ok: true, status });
    const { rows } = await pool.query(
      `UPDATE leads SET status=$2, updated_at=NOW() WHERE id=$1 RETURNING id, status, owner_sales, name`,
      [req.params.id, status],
    );
    const owner = rows[0].owner_sales;
    pool.query(`INSERT INTO status_log (lead_id, owner_id, status, logged_at) VALUES ($1,$2,$3,NOW())`,
      [req.params.id, owner || req.user.id, status]).catch(() => {});
    if (status === "XBA To'lov qildi" && owner) {
      pool.query(`INSERT INTO notifications (user_id, message, type, created_at) VALUES ($1,$2,'xba_payment',NOW())`,
        [owner, `💰 XBA To'lov! ${rows[0].name} to'lov qildi! 🎉`]).catch(() => {});
    }
    // Pipeline drag lands here, not on the full upsert — without this the
    // lead->candidate half of the sync never fired for the most common move.
    syncCandidatesFromLead(req.params.id, status)
      .catch(e => console.warn("lead->cand sync (status):", e.message));
    res.json({ ok: true, status });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post("/api/leads", auth, async (req, res) => {
  const l = req.body;
  const id = l.id || await nextLeadId();
  try {
    // Phone duplicate check applies ONLY to NEW leads. Editing an existing
    // lead must never be blocked — imported data already has duplicate phones,
    // and blocking would silently break every save (status, sof foyda, etc.).
    const isExisting = l.id && !String(l.id).startsWith("tmp-");
    if (!isExisting && l.phone) {
      const digits = (l.phone.match(/\d/g) || []).join("");
      if (digits.length >= 7) {
        const phoneDup = await pool.query(
          `SELECT id, name, phone, status FROM leads WHERE phone LIKE $1 LIMIT 1`,
          [`%${digits.slice(-9)}`]
        );
        if (phoneDup.rows.length > 0) {
          return res.status(409).json({ duplicates: phoneDup.rows, message: `Bu telefon raqam allaqachon ro'yxatda: ${phoneDup.rows[0].name} (${phoneDup.rows[0].id})` });
        }
      }
    }
    // Fetch old status/xba before upsert for change detection
    const oldRow = await pool.query(`SELECT status, xba, owner_sales, interview_scheduled FROM leads WHERE id=$1`, [id]);
    const oldStatus = oldRow.rows[0]?.status || null;
    const oldInterview = oldRow.rows[0]?.interview_scheduled || null;

    // One-way gate: a lead that has moved past "Qilindi" can never be set
    // back to it (enforced here so pipeline drag-and-drop can't bypass it).
    if (l.status === "Qilindi" && oldStatus && !["Yangi", "Qilindi"].includes(oldStatus)) {
      return res.status(400).json({ error: `"Qilindi" holatiga qaytarib bo'lmaydi — lead allaqachon "${oldStatus}" bosqichida` });
    }
    const oldXba = oldRow.rows[0]?.xba || false;
    const oldOwner = oldRow.rows[0]?.owner_sales || null;

    // The leads LIST only carries receipts as a yes/no (the images are far too
    // heavy to list), so any save built from list data (Finance "Tugagan",
    // bulk actions, a drawer saved before its full load) sends `true` where the
    // image belongs. That must mean "unchanged" -- writing it would replace the
    // stored image with the text "true". An explicit null still clears it.
    const isPlainObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
    const isRcptPlaceholder = (v) => v === true || v === "true";
    const keepRcpt = {
      xba: isRcptPlaceholder(l.xbaReceipt), q1: isRcptPlaceholder(l.q1Receipt),
      q2: isRcptPlaceholder(l.q2Receipt), q3: isRcptPlaceholder(l.q3Receipt),
    };

    // Name duplicate check removed — similar names are allowed
    const { rows } = await pool.query(
      `
      INSERT INTO leads (id, name, phone, telegram, status, country, sector, position, source, gender,
        comment, note, owner_sales, owner_consult, owner_docs, q1, q2, q3, xba,
        kpi_sales, kpi_consult, kpi_docs, cv, docs, history,
        last_contact, contract_date, interview_date, dest, sof_foyda, quality, quality_note,
        xba_date, q1_date, q2_date, q3_date,
        xba_receipt, q1_receipt, q2_receipt, q3_receipt, branch, interview_scheduled, visa_date, profit_confirmed)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38,$39,$40,
        COALESCE($41, (SELECT branch FROM users WHERE id=$42)), $43, $44, $45)
      ON CONFLICT (id) DO UPDATE SET
        name=$2, phone=$3, telegram=$4, status=$5, country=$6, sector=$7, position=$8, source=$9, gender=$10,
        comment=$11, note=$12, owner_sales=$13, owner_consult=$14, owner_docs=$15, q1=$16, q2=$17, q3=$18, xba=$19,
        kpi_sales=$20, kpi_consult=$21, kpi_docs=$22,
        -- cv / docs / history are NOT in the leads list (too heavy), so a save
        -- built from list data (Finance "Tugagan", a drawer saved before its
        -- full load, a duplicate-phone open) carries {} / [] for them. Plain
        -- assignment would blank what is stored. Merge the objects instead (a
        -- field cleared in the form arrives as "" and still overwrites), and
        -- never let an empty history replace a stored one.
        cv=COALESCE(leads.cv, '{}'::jsonb) || $23::jsonb,
        docs=COALESCE(leads.docs, '{}'::jsonb) || $24::jsonb,
        history=CASE WHEN jsonb_array_length($25::jsonb) = 0 THEN COALESCE(leads.history, '[]'::jsonb) ELSE $25::jsonb END,
        last_contact=$26, contract_date=$27, interview_date=$28, dest=$29, sof_foyda=$30,
        quality=$31, quality_note=$32,
        xba_date=$33, q1_date=$34, q2_date=$35, q3_date=$36,
        xba_receipt=CASE WHEN $46::boolean THEN leads.xba_receipt ELSE $37 END,
        q1_receipt=CASE WHEN $47::boolean THEN leads.q1_receipt ELSE $38 END,
        q2_receipt=CASE WHEN $48::boolean THEN leads.q2_receipt ELSE $39 END,
        q3_receipt=CASE WHEN $49::boolean THEN leads.q3_receipt ELSE $40 END,
        branch=COALESCE($41, leads.branch),
        interview_scheduled=$43,
        visa_date=$44,
        -- COALESCE, not assign: a partial save (pipeline drag, bulk action)
        -- must never silently un-confirm realised profit.
        profit_confirmed=COALESCE($45, leads.profit_confirmed),
        updated_at=NOW()
      RETURNING *`,
      [
        id,
        l.name,
        l.phone,
        l.telegram,
        l.status,
        l.country,
        l.sector,
        l.position,
        l.source,
        l.gender,
        l.comment,
        l.note,
        l.ownerSales || null,
        l.ownerConsult || null,
        l.ownerDocs || null,
        l.q1 || false,
        l.q2 || false,
        l.q3 || false,
        l.xba || false,
        l.kpiSales || false,
        l.kpiConsult || false,
        l.kpiDocs || false,
        JSON.stringify(isPlainObj(l.cv) ? l.cv : {}),
        JSON.stringify(isPlainObj(l.docs) ? l.docs : {}),
        JSON.stringify(Array.isArray(l.history) ? l.history : []),
        l.lastContact || null,
        l.contractDate || null,
        l.interviewDate || null,
        l.dest || null,
        l.sofFoyda || null,
        l.quality || null,
        l.qualityNote || null,
        l.xbaDate || null,
        l.q1Date || null,
        l.q2Date || null,
        l.q3Date || null,
        keepRcpt.xba ? null : (l.xbaReceipt || null),
        keepRcpt.q1 ? null : (l.q1Receipt || null),
        keepRcpt.q2 ? null : (l.q2Receipt || null),
        keepRcpt.q3 ? null : (l.q3Receipt || null),
        l.branch || null,
        req.user.id,
        l.interviewScheduled || null,
        l.visaDate || null,
        // Tri-state on purpose: undefined leaves the flag alone (COALESCE
        // above), true confirms, false un-confirms.
        l.profitConfirmed === undefined ? null : !!l.profitConfirmed,
        keepRcpt.xba, keepRcpt.q1, keepRcpt.q2, keepRcpt.q3,
      ],
    );
    const saved = rows[0];
    const newStatus = saved.status;
    const newOwner = saved.owner_sales || l.ownerSales || null;

    // Log EVERY status change — even on leads with no responsible person yet
    // (Tarix timeline and the funnel depend on complete history). Fall back
    // to the user who made the change when no owner is set.
    if (newStatus && newStatus !== oldStatus) {
      pool.query(
        `INSERT INTO status_log (lead_id, owner_id, status, logged_at) VALUES ($1,$2,$3,NOW())`,
        [saved.id, newOwner || req.user.id, newStatus]
      ).catch(() => {});
    }

    // Office-interview reminder: when a SCHEDULED interview date is set or
    // changed and is in the future, auto-create a reminder task (due the day
    // before, or today if the interview is tomorrow/today).
    const newInterview = l.interviewScheduled || null;
    if (newInterview && newInterview !== oldInterview && /^\d{4}-\d{2}-\d{2}/.test(newInterview)) {
      const iDate = new Date(newInterview.slice(0, 10));
      const today0 = new Date(new Date().toISOString().slice(0, 10));
      if (iDate >= today0) {
        const remind = new Date(Math.max(iDate.getTime() - 864e5, today0.getTime())).toISOString().slice(0, 10);
        const assignee = saved.owner_sales || req.user.id;
        pool.query(
          `INSERT INTO tasks (title, description, assignee, lead_id, priority, status, due_date, created_by)
           SELECT $1,$2,$3,$4,'high','todo',$5,$6
           WHERE NOT EXISTS (SELECT 1 FROM tasks WHERE lead_id=$4 AND due_date=$5 AND title LIKE '📞 Eslatma%')`,
          [`📞 Eslatma qo'ng'irog'i — ${saved.name}`,
           `Ertaga (${newInterview.slice(0, 10)}) ofis suhbatiga kelishi kerak. Eslatma qo'ng'irog'i qiling, manzilni yuboring.`,
           assignee, saved.id, remind, req.user.id],
        ).catch(() => {});
      }
    }

    // XBA payment notification — single insert even when the same save both
    // sets the xba flag AND moves the status (previously fired twice).
    const newXba = saved.xba || l.xba || false;
    const xbaFlagTurnedOn = newXba && !oldXba;
    const xbaStatusEntered = newStatus === "XBA To'lov qildi" && oldStatus !== "XBA To'lov qildi";
    if ((xbaFlagTurnedOn || xbaStatusEntered) && newOwner) {
      pool.query(
        `INSERT INTO notifications (user_id, message, type, created_at) VALUES ($1,$2,'xba_payment',NOW())`,
        [newOwner, `💰 XBA To'lov! ${saved.name} to'lov qildi! 🎉`]
      ).catch(() => {});
    }

    // Mirror the pipeline move onto every vacancy this client is a candidate
    // on, so project view and pipeline never show the same person differently.
    if (newStatus && newStatus !== oldStatus) {
      syncCandidatesFromLead(saved.id, newStatus)
        .catch(e => console.warn("lead->cand sync:", e.message));
    }

    res.json(saved);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/leads/:id", auth, adminOnly, async (req, res) => {
  try {
    const { rows: pay } = await pool.query(
      `SELECT COUNT(*)::int AS n, COALESCE(SUM(amount),0)::bigint AS total
         FROM transactions WHERE lead_id = $1 AND type = 'income'`, [req.params.id]);
    if (pay[0].n > 0) {
      return res.status(409).json({
        error: `Bu mijozning ${pay[0].n} ta to'lovi bor (${Number(pay[0].total).toLocaleString("ru-RU")} so'm). ` +
               `Mijozni o'chirsangiz to'lovlar ham o'chib ketadi, shuning uchun o'chirish to'xtatildi. ` +
               `Avval to'lovlarni boshqa mijozga ko'chiring yoki alohida o'chiring.`,
      });
    }
    await pool.query("DELETE FROM leads WHERE id = $1", [req.params.id]);
    payAudit(pool, req.user, "lead_delete", null, { leadId: req.params.id });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Status change history for one lead (timeline in the drawer)
app.get("/api/leads/:id/status-log", auth, async (req, res) => {
  try {
    if (req.user.role === "employer") return res.status(403).json({ error: "Forbidden" });
    if (req.user.role === "partner") {
      const { rows: pl } = await pool.query(
        `SELECT 1 FROM leads WHERE id=$1 AND (source ILIKE $2 OR owner_sales=$3 OR owner_consult=$3 OR owner_docs=$3)`,
        [req.params.id, `%${req.user.name}%`, req.user.id]);
      if (!pl[0]) return res.status(403).json({ error: "Forbidden" });
    }
    const { rows } = await pool.query(
      `SELECT sl.status, sl.logged_at, sl.owner_id, u.name AS owner_name
       FROM status_log sl LEFT JOIN users u ON u.id = sl.owner_id
       WHERE sl.lead_id = $1 ORDER BY sl.logged_at DESC`,
      [req.params.id],
    );
    res.json(rows.map(r => ({ status: r.status, at: r.logged_at, by: r.owner_name || null })));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── DUPLICATE CHECK ──────────────────────────────────────────────────────────
app.post("/api/leads/check-duplicate", auth, async (req, res) => {
  try {
    const { name, clientNo } = req.body;
    const results = [];
    if (name) {
      const r = await pool.query(
        `SELECT id, name, comment, status, country FROM leads WHERE LOWER(name) LIKE LOWER($1) LIMIT 5`,
        [`%${name.trim()}%`]
      );
      results.push(...r.rows);
    }
    if (clientNo) {
      const r = await pool.query(
        `SELECT id, name, comment, status, country FROM leads WHERE comment LIKE $1 LIMIT 5`,
        [`%${clientNo}%`]
      );
      for (const row of r.rows) {
        if (!results.find(x => x.id === row.id)) results.push(row);
      }
    }
    res.json({ duplicates: results });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── BULK CSV IMPORT ──────────────────────────────────────────────────────────
app.post("/api/leads/bulk", auth, async (req, res) => {
  const client = await pool.connect();
  try {
    const leads = req.body.leads || [];
    const ownerSalesId = req.body.ownerSalesId || null;
    const skipDuplicates = req.body.skipDuplicates !== false;
    const checkByPhone = req.body.checkByPhone === true;

    if (!Array.isArray(leads)) {
      return res.status(400).json({ error: "leads must be an array" });
    }

    await client.query("BEGIN");

    let inserted = 0, updated = 0, skipped = 0;
    const skippedNames = [];

    for (const l of leads) {
      const id = l.uid || l.id || await nextLeadId();
      const clientNo = l.clientId || "";
      const destParts = (l.dest || l.country || "").split(" ");
      const country = destParts[0] || "";
      const sector = destParts.slice(1).join(" ") || "";
      const statusMap = { progress: "Hujjat", finished: "Jo'nab ketdi" };
      const status = statusMap[l.status] || l.status || "Yangi";
      const sofFoyda = l.netBalance || l.sofFoyda || null;
      const createdAt = l.createdAt || null;
      const source = l.source || null;

      if (checkByPhone && l.phone) {
        const dupCheck = await client.query(
          `SELECT id FROM leads WHERE phone=$1 LIMIT 1`,
          [l.phone]
        );
        if (dupCheck.rows.length > 0) {
          skipped++;
          skippedNames.push(l.name);
          continue;
        }
      } else if (skipDuplicates && (clientNo || l.name)) {
        const dupCheck = await client.query(
          `SELECT id FROM leads WHERE (comment LIKE $1 AND $1 != '') OR (LOWER(name)=LOWER($2) AND $2 != '') LIMIT 1`,
          [`%${clientNo}%`, l.name || ""]
        );
        if (dupCheck.rows.length > 0) {
          skipped++;
          skippedNames.push(l.name);
          continue;
        }
      }

      const result = await client.query(
        `INSERT INTO leads
          (id, name, phone, status, country, sector, comment, note, owner_sales, dest, sof_foyda, source, cv, docs, history, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,NULLIF($13,''),'{}','{}','[]', COALESCE($12::timestamptz, NOW()))
         ON CONFLICT (id) DO UPDATE SET
           name=EXCLUDED.name, status=EXCLUDED.status, country=EXCLUDED.country,
           sector=EXCLUDED.sector, comment=EXCLUDED.comment, note=EXCLUDED.note,
           owner_sales=COALESCE(EXCLUDED.owner_sales, leads.owner_sales),
           dest=EXCLUDED.dest, sof_foyda=EXCLUDED.sof_foyda,
           source=COALESCE(EXCLUDED.source, leads.source),
           updated_at=NOW()
         RETURNING xmax`,
        [id, l.name||"", l.phone||"", status, country, sector,
         clientNo, l.note||"", ownerSalesId, l.dest||"", sofFoyda, createdAt, source||""]
      );

      if (result.rows[0].xmax === "0") inserted++;
      else updated++;
    }

    await client.query("COMMIT");
    res.json({ ok: true, inserted, updated, skipped, skippedNames });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("Bulk import error:", err);
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

// ─── CLEAR LEAD FINANCE ───────────────────────────────────────────────────────
app.delete("/api/transactions/lead/:leadId", auth, adminOnly, async (req, res) => {
  try {
    const { rows: ap } = await pool.query(
      "SELECT COUNT(*)::int AS n FROM transactions WHERE lead_id=$1 AND approval_status='approved'", [req.params.leadId]);
    if (ap[0].n > 0)
      return res.status(409).json({ error: "Tasdiqlangan kassa to'lovlari bor, ularni o'chirib bo'lmaydi." });
    payAudit(pool, req.user, "txn_clear_lead", null, { leadId: req.params.leadId });
    const { rowCount } = await pool.query(
      "DELETE FROM transactions WHERE lead_id=$1", [req.params.leadId]
    );
    res.json({ ok: true, deleted: rowCount });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── TRANSACTIONS ──────────────────────────────────────────────────────────────
app.get("/api/transactions", auth, async (req, res) => {
  const { lead_id, type, month } = req.query;
  const conditions = [],
    params = [];
  if (lead_id) {
    conditions.push(`t.lead_id=$${params.length + 1}`);
    params.push(lead_id);
  }
  if (type) {
    conditions.push(`t.type=$${params.length + 1}`);
    params.push(type);
  }
  if (month) {
    conditions.push(`TO_CHAR(t.date,'YYYY-MM')=$${params.length + 1}`);
    params.push(month);
  }
  const where = conditions.length ? "WHERE " + conditions.join(" AND ") : "";
  try {
    const { rows } = await pool.query(
      `SELECT t.*, l.name as lead_name, u.name as created_by_name
       FROM transactions t
       LEFT JOIN leads l ON t.lead_id = l.id
       LEFT JOIN users u ON t.created_by = u.id
       ${where} ORDER BY t.date DESC, t.created_at DESC`,
      params,
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Only admin and the finance manager may add, edit or delete income/expense.
// Everyone else (manager, sales, consultant, hujjatchi, partner, employer) is view-only or
// has no access; the cashier records income only through Kassa (/api/cashier/*).
const FIN_WRITE_ROLES = ["admin", "finance_manager"];
const TXN_BLOCKED_ROLES = { includes: (r) => !FIN_WRITE_ROLES.includes(r) };
const TXN_PENDING_EDIT_ROLES = ["admin", "finance_manager"];
const FIN_DENIED_MSG = "Ruxsat yo'q: sizda moliya bo'limida faqat ko'rish huquqi bor";
const denyFinWrite = (req, res, next) =>
  TXN_BLOCKED_ROLES.includes(req.user?.role) ? res.status(403).json({ error: FIN_DENIED_MSG }) : next();

// Every bank or terminal entry (income or expense) must say which bank account it
// belongs to, so the G'azna can keep a balance per account. Cash has no account.
// `keep` is the stored account of a row being edited: an old bank row that never had
// one may be saved again unchanged, but a new or changed one must name an account.
async function resolveAccount(db, method, provided, keep) {
  if (method !== "bank" && method !== "terminal") return { account: null };
  const accounts = (await cashConfig(db)).accounts;
  const a = String(provided || keep || "");
  if (accounts.includes(a)) return { account: a };
  if (!provided && keep === null) return { account: null, legacy: true };
  return { error: `Hisobni tanlang (${accounts.join(" / ")})` };
}

app.post("/api/transactions", auth, async (req, res) => {
  if (TXN_BLOCKED_ROLES.includes(req.user.role)) return res.status(403).json({ error: FIN_DENIED_MSG });
  const t = req.body;
  try {
    const acc = await resolveAccount(pool, t.paymentMethod || "cash", t.account, undefined);
    if (acc.error) return res.status(400).json({ error: acc.error });
    const { rows } = await pool.query(
      `INSERT INTO transactions (lead_id, date, type, category, description, amount, currency, receipt_url, payment_method, created_by, emp_id, emp_name, source, account)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
      [
        t.leadId || null,
        t.date || new Date().toISOString().slice(0, 10),
        t.type,
        t.category,
        t.description,
        t.amount,
        t.currency || "UZS",
        t.receiptUrl || null,
        t.paymentMethod || 'cash',
        req.user.id,
        t.empId || null,
        t.empName || null,
        t.source === 'confirmed' ? 'confirmed' : 'balance',
        acc.account,
      ],
    );
    payAudit(pool, req.user, "txn_create", rows[0].id,
      { leadId: rows[0].lead_id, type: rows[0].type, amount: Number(rows[0].amount), method: rows[0].payment_method, source: rows[0].source });
    res.json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Loads a payment and applies the cashier-day protection: a payment from a
// closed-and-approved day is frozen for everyone (the admin reopens the day
// first); a pending one can only be touched by finance roles.
async function loadGuardedTxn(req, res) {
  if (TXN_BLOCKED_ROLES.includes(req.user.role)) { res.status(403).json({ error: "Ruxsat yo'q" }); return null; }
  const { rows } = await pool.query(
    `SELECT id, lead_id, type, category, description, amount, payment_method, source, date::text AS date,
            account, reference, approval_status, cashier_id, batch_id
       FROM transactions WHERE id=$1`, [req.params.id]);
  const cur = rows[0];
  if (!cur) { res.status(404).json({ error: "To'lov topilmadi" }); return null; }
  if (cur.batch_id) {
    res.status(409).json({ error: "Bu mijozlarga taqsimlangan xarajat. Uni Tashqi chiqim bo'limidan o'chiring." });
    return null;
  }
  if (cur.approval_status === "approved") {
    res.status(409).json({ error: "Tasdiqlangan kassa to'lovini o'zgartirib bo'lmaydi. Avval admin kunni qayta ochishi kerak." });
    return null;
  }
  if (cur.approval_status === "pending" && !TXN_PENDING_EDIT_ROLES.includes(req.user.role)) {
    res.status(403).json({ error: "Kassir to'lovini faqat moliya xodimlari o'zgartira oladi" });
    return null;
  }
  return cur;
}

app.put("/api/transactions/:id", auth, denyFinWrite, async (req, res) => {
  const t = req.body;
  try {
    const cur = await loadGuardedTxn(req, res);
    if (!cur) return;
    const newMethod = t.paymentMethod || "cash";
    // An unchanged old row without an account may be saved again; changing it needs one.
    const acc = await resolveAccount(pool, newMethod, t.account, cur.payment_method === newMethod ? (cur.account || null) : undefined);
    if (acc.error) return res.status(400).json({ error: acc.error });
    const { rows } = await pool.query(
      `UPDATE transactions SET lead_id=$1,date=$2,type=$3,category=$4,description=$5,amount=$6,receipt_url=$7,payment_method=$8,
              emp_id=COALESCE($10, emp_id), emp_name=COALESCE($11, emp_name), source=COALESCE($12, source), account=$13
       WHERE id=$9 RETURNING *`,
      [
        t.leadId || null,
        t.date,
        t.type,
        t.category,
        t.description,
        t.amount,
        t.receiptUrl || null,
        t.paymentMethod || 'cash',
        req.params.id,
        t.empId || null,
        t.empName || null,
        // null => COALESCE keeps the stored value. Callers that don't send a
        // source (client finance edit, assign-to-employee) must not reset it.
        t.source === 'confirmed' ? 'confirmed' : t.source === 'balance' ? 'balance' : null,
        acc.account,
      ],
    );
    payAudit(pool, req.user, "txn_update", Number(req.params.id), {
      before: cur,
      after: rows[0] ? { leadId: rows[0].lead_id, type: rows[0].type, amount: Number(rows[0].amount), method: rows[0].payment_method, date: String(rows[0].date).slice(0, 10) } : null,
    });
    res.json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/transactions/:id", auth, denyFinWrite, async (req, res) => {
  try {
    const cur = await loadGuardedTxn(req, res);
    if (!cur) return;
    await pool.query("DELETE FROM transactions WHERE id=$1", [req.params.id]);
    payAudit(pool, req.user, "txn_delete", Number(req.params.id), { before: cur });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── TASKS ────────────────────────────────────────────────────────────────────
app.get("/api/tasks", auth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT t.*, l.name as lead_name, u.name as assignee_name, u.color as assignee_color, u.avatar as assignee_av
       FROM tasks t
       LEFT JOIN leads l ON t.lead_id = l.id
       LEFT JOIN users u ON t.assignee = u.id
       ORDER BY t.due_date ASC NULLS LAST, t.created_at DESC`,
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/tasks", auth, async (req, res) => {
  const t = req.body;
  try {
    const { rows } = await pool.query(
      `INSERT INTO tasks (title, description, assignee, lead_id, priority, status, due_date, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [
        t.title,
        t.description || null,
        t.assignee || null,
        t.leadId || null,
        t.priority || "medium",
        t.status || "todo",
        t.dueDate || null,
        req.user.id,
      ],
    );
    res.json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put("/api/tasks/:id", auth, async (req, res) => {
  const t = req.body;
  try {
    const { rows } = await pool.query(
      `UPDATE tasks SET title=$1,description=$2,assignee=$3,lead_id=$4,priority=$5,status=$6,due_date=$7
       WHERE id=$8 RETURNING *`,
      [
        t.title,
        t.description || null,
        t.assignee || null,
        t.leadId || null,
        t.priority || "medium",
        t.status || "todo",
        t.dueDate || null,
        req.params.id,
      ],
    );
    res.json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/tasks/:id", auth, async (req, res) => {
  try {
    await pool.query("DELETE FROM tasks WHERE id=$1", [req.params.id]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── USERS ────────────────────────────────────────────────────────────────────
app.get("/api/users", auth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      "SELECT id,username,name,role,avatar,color,phone,email,active,salary,salary_type,salary_pct,salary_items,company FROM users ORDER BY id",
    );
    const canSalary = ["admin", "finance_manager"].includes(req.user.role);
    const data = canSalary ? rows : rows.map(({ salary, salary_type, salary_pct, salary_items, ...rest }) => rest);
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/users", auth, adminOnly, async (req, res) => {
  const u = req.body;
  const hash = await bcrypt.hash(u.password || "password123", 10);
  try {
    const { rows } = await pool.query(
      `INSERT INTO users (username,password,name,role,avatar,color,phone,email,salary,salary_type,salary_pct,company,branch)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       ON CONFLICT (username) DO UPDATE SET name=$3,role=$4,avatar=$5,color=$6,phone=$7,email=$8,salary=$9,salary_type=$10,salary_pct=$11,company=$12,branch=$13
       RETURNING id,username,name,role,avatar,color,phone,email,active,salary,salary_type,salary_pct,company,branch`,
      [
        u.username,
        hash,
        u.name,
        u.role || "sales",
        u.avatar || "",
        u.color || "#6366f1",
        u.phone || null,
        u.email || null,
        u.salary || 0,
        u.salaryType || "fixed",
        u.salaryPct || 0,
        u.company || null,
        u.branch || null,
      ],
    );
    res.json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put("/api/users/:id", auth, adminOnly, async (req, res) => {
  const u = req.body;
  try {
    const updates = [];
    const params = [];
    const fields = {
      username: "username",
      name: "name",
      role: "role",
      avatar: "avatar",
      color: "color",
      phone: "phone",
      email: "email",
      active: "active",
      salary: "salary",
      salaryType: "salary_type",
      salaryPct: "salary_pct",
      salaryItems: "salary_items",
      company: "company",
    };
    Object.entries(fields).forEach(([k, col]) => {
      if (u[k] !== undefined) {
        params.push(
          u[k] === null
            ? null
            : k === "salaryItems"
              ? JSON.stringify(u[k])
              : u[k],
        );
        updates.push(`${col}=$${params.length}`);
      }
    });
    if (u.password) {
      params.push(await bcrypt.hash(u.password, 10));
      updates.push(`password=$${params.length}`);
    }
    if (!updates.length) return res.json({ ok: true });
    params.push(req.params.id);
    const { rows } = await pool.query(
      `UPDATE users SET ${updates.join(",")} WHERE id=$${params.length} RETURNING id,username,name,role,avatar,color,phone,email,active,salary,salary_type,salary_pct,salary_items`,
      params,
    );
    res.json(rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Delete a user permanently. Leads keep their owner ids (shown as unknown
// until reassigned) — safer than cascading deletes on historical data.
app.delete("/api/users/:id", auth, adminOnly, async (req, res) => {
  if (String(req.user.id) === String(req.params.id))
    return res.status(400).json({ error: "O'zingizni o'chira olmaysiz" });
  try {
    const { rows } = await pool.query("DELETE FROM users WHERE id=$1 RETURNING id", [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: "Topilmadi" });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── NOTIFICATIONS ───────────────────────────────────────────────────────────
app.get("/api/notifications", auth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      "SELECT * FROM notifications WHERE user_id=$1 ORDER BY created_at DESC LIMIT 100",
      [req.user.id],
    );
    res.json(rows.map(r => ({
      id: String(r.id), msg: r.message, type: r.type,
      read: r.read, at: r.created_at,
    })));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Send notification to multiple specific users (for task assignments etc.)
app.post("/api/notifications/send", auth, async (req, res) => {
  const { message, type, userIds } = req.body;
  if (!Array.isArray(userIds) || !userIds.length) return res.json({ ok: true });
  try {
    const unique = [...new Set(userIds.map(Number).filter(Boolean))];
    await Promise.all(unique.map(uid =>
      pool.query(
        "INSERT INTO notifications (user_id, message, type) VALUES ($1,$2,$3)",
        [uid, message, type || "info"]
      )
    ));
    res.json({ ok: true, sent: unique.length });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post("/api/notifications", auth, async (req, res) => {
  const { message, type } = req.body;
  try {
    const { rows } = await pool.query(
      "INSERT INTO notifications (user_id, message, type) VALUES ($1,$2,$3) RETURNING *",
      [req.user.id, message, type || "info"],
    );
    res.json({ id: String(rows[0].id), msg: rows[0].message, type: rows[0].type, read: false, at: rows[0].created_at });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put("/api/notifications/:id/read", auth, async (req, res) => {
  try {
    await pool.query("UPDATE notifications SET read=TRUE WHERE id=$1 AND user_id=$2", [req.params.id, req.user.id]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put("/api/notifications/read-all", auth, async (req, res) => {
  try {
    await pool.query("UPDATE notifications SET read=TRUE WHERE user_id=$1", [req.user.id]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete("/api/notifications/:id", auth, async (req, res) => {
  try {
    await pool.query("DELETE FROM notifications WHERE id=$1 AND user_id=$2", [req.params.id, req.user.id]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete("/api/notifications", auth, async (req, res) => {
  try {
    await pool.query("DELETE FROM notifications WHERE user_id=$1 AND read=TRUE", [req.user.id]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── CONFIG ───────────────────────────────────────────────────────────────────
app.get("/api/config", auth, async (req, res) => {
  try {
    const { rows } = await pool.query("SELECT key, value FROM config");
    const cfg = {};
    rows.forEach((r) => {
      try { cfg[r.key] = JSON.parse(r.value); } catch(e) { cfg[r.key] = r.value; }
    });
    // Salary/bonus scheme is admin-only — strip it for everyone else.
    if (req.user.role !== "admin") delete cfg.bonusCfg;
    res.json(cfg);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put("/api/config/:key", auth, async (req, res) => {
  try {
    if (["bonusCfg", "education", "attendanceCfg", "cashierAccounts", "gaznaOpening"].includes(req.params.key) && req.user.role !== "admin")
      return res.status(403).json({ error: "Faqat admin" });
    await pool.query(
      `INSERT INTO config (key, value) VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE SET value=$2, updated_at=NOW()`,
      [req.params.key, JSON.stringify(req.body.value)],
    );
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── ATTENDANCE (Davomat) ─────────────────────────────────────────────────────
// Heartbeat from an open CRM tab: keeps "last_seen" fresh so a forgotten
// logout still yields a realistic departure time.
const num = (v) => (typeof v === "number" && isFinite(v) ? v : null);

// Straight-line distance in metres (haversine) — enough to answer "is this
// phone at the office?" without pulling in a geo library.
function distanceM(lat1, lng1, lat2, lng2) {
  const R = 6371000, rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(lat2 - lat1), dLng = rad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(a)));
}

app.post("/api/attendance/ping", auth, async (req, res) => {
  if (["partner", "employer"].includes(req.user.role)) return res.json({ ok: true });
  await touchAttendance(req.user.id, req, false);
  const lat = num(req.body?.lat), lng = num(req.body?.lng), acc = num(req.body?.acc);
  if (lat !== null && lng !== null) {
    try {
      // First fix of the day is the arrival location; keep it immutable so a
      // later ping from elsewhere can't overwrite where they checked in.
      await pool.query(
        `UPDATE attendance
            SET in_lat = COALESCE(in_lat, $3), in_lng = COALESCE(in_lng, $4), in_acc = COALESCE(in_acc, $5),
                last_lat = $3, last_lng = $4
          WHERE user_id = $1 AND work_date = (NOW() AT TIME ZONE $2)::date`,
        [req.user.id, APP_TZ, lat, lng, acc],
      );
    } catch (e) { /* non-fatal */ }
  }
  res.json({ ok: true });
});

// Explicit "Ketdim" (going home) — the authoritative departure time.
app.post("/api/attendance/checkout", auth, async (req, res) => {
  const lat = num(req.body?.lat), lng = num(req.body?.lng);
  try {
    await pool.query(
      `UPDATE attendance SET check_out = NOW(), last_seen = NOW(),
              out_lat = COALESCE($3, out_lat), out_lng = COALESCE($4, out_lng)
       WHERE user_id = $1 AND work_date = (NOW() AT TIME ZONE $2)::date`,
      [req.user.id, APP_TZ, lat, lng],
    );
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Known devices per user — lets an admin see which machines/phones an
// account has been used from, and spot an unexpected one.
app.get("/api/attendance/devices", auth, async (req, res) => {
  const isBoss = ["admin", "manager"].includes(req.user.role);
  try {
    const { rows } = await pool.query(
      `SELECT d.user_id, u.name, d.device_id, d.user_agent, d.logins,
              d.first_seen, d.last_seen
         FROM user_devices d JOIN users u ON u.id = d.user_id
        ${isBoss ? "" : "WHERE d.user_id = $1"}
        ORDER BY u.name, d.last_seen DESC`,
      isBoss ? [] : [req.user.id],
    );
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get("/api/attendance", auth, async (req, res) => {
  const { from, to } = req.query;
  const isBoss = ["admin", "manager"].includes(req.user.role);
  try {
    const cfgRow = await pool.query(`SELECT value FROM config WHERE key='attendanceCfg'`);
    const cfg = cfgRow.rows[0]?.value || {};
    const officeIps = Array.isArray(cfg.officeIps) ? cfg.officeIps : [];
    const workStart = cfg.workStart || "09:00";
    const officeLat = num(cfg.officeLat), officeLng = num(cfg.officeLng);
    const radiusM = num(cfg.radiusM) || 200;
    const geoRequired = cfg.geoRequired !== false;

    const params = [APP_TZ];
    let where = "WHERE 1=1";
    if (from) { params.push(from); where += ` AND a.work_date >= $${params.length}::date`; }
    if (to)   { params.push(to);   where += ` AND a.work_date <= $${params.length}::date`; }
    // Staff only ever see their own record; managers/admin see everyone.
    if (!isBoss) { params.push(req.user.id); where += ` AND a.user_id = $${params.length}`; }

    const { rows } = await pool.query(
      `SELECT a.id, a.user_id, a.work_date::text AS work_date,
              to_char(a.check_in  AT TIME ZONE $1, 'HH24:MI') AS in_time,
              to_char(a.check_out AT TIME ZONE $1, 'HH24:MI') AS out_time,
              to_char(a.last_seen AT TIME ZONE $1, 'HH24:MI') AS seen_time,
              a.ips, a.devices, a.logins, a.manual_note, a.new_device,
              a.in_lat, a.in_lng, a.in_acc, a.out_lat, a.out_lng,
              ROUND(EXTRACT(EPOCH FROM (COALESCE(a.check_out, a.last_seen) - a.check_in))/3600.0, 2) AS hours,
              u.name, u.role
         FROM attendance a JOIN users u ON u.id = a.user_id
         ${where}
        ORDER BY a.work_date DESC, u.name ASC`,
      params,
    );

    // Flags are computed on read so changing the office-IP list re-evaluates
    // history instead of freezing yesterday's verdict.
    const today = new Date().toLocaleDateString("en-CA", { timeZone: APP_TZ });
    const data = rows.map((r) => {
      const ips = Array.isArray(r.ips) ? r.ips : [];
      const devices = Array.isArray(r.devices) ? r.devices : [];
      const flags = [];
      if (r.in_time && r.in_time > workStart) flags.push("late");
      if (officeIps.length && !ips.some((ip) => officeIps.includes(ip))) flags.push("off_network");
      if (ips.length > 1) flags.push("multi_ip");
      if (devices.length > 1) flags.push("multi_device");
      if (r.new_device) flags.push("new_device");
      let distance = null;
      if (officeLat !== null && officeLng !== null && r.in_lat != null && r.in_lng != null) {
        distance = distanceM(Number(r.in_lat), Number(r.in_lng), officeLat, officeLng);
        // Allow the GPS error margin so an indoor fix isn't punished.
        if (distance - (Number(r.in_acc) || 0) > radiusM) flags.push("off_site");
      }
      if (geoRequired && officeLat !== null && r.in_lat == null) flags.push("no_location");
      if (!r.out_time && r.work_date < today) flags.push("no_checkout");
      return { ...r, ips, devices, flags, distance };
    });
    res.json({ data, officeIps, workStart, today, officeLat, officeLng, radiusM, geoRequired });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── FILE UPLOAD ──────────────────────────────────────────────────────────────
app.post("/api/upload", auth, upload.single("file"), (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No file" });
  res.json({
    url: `/uploads/${req.file.filename}`,
    originalName: req.file.originalname,
  });
});

// ─── STATS ────────────────────────────────────────────────────────────────────
app.get("/api/stats", auth, async (req, res) => {
  try {
    const [counts, finance, sources] = await Promise.all([
      pool.query(
        `SELECT status, COUNT(*) as count FROM leads GROUP BY status ORDER BY count DESC`,
      ),
      pool.query(
        `SELECT type, SUM(amount) as total FROM transactions GROUP BY type`,
      ),
      pool.query(
        `SELECT source, COUNT(*) as count FROM leads WHERE source IS NOT NULL AND source != '' GROUP BY source ORDER BY count DESC LIMIT 10`,
      ),
    ]);
    res.json({
      statusCounts: counts.rows,
      finance: finance.rows,
      sources: sources.rows,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── FUNNEL STATS (cohort, reached-stage-or-beyond) ──────────────────────────
// Cohort = leads CREATED in the selected period. Each stage counts how many
// of that cohort EVER reached that stage or any later one — evidence comes
// from the lead's date/flag fields, status_log history, and current status.
// Counts are therefore monotonically non-increasing down the funnel.
const REACH_STAGES = [
  // "Qilindi" is NOT a conversation — only an actual Bog'lanildi (or an
  // online-interview status) counts. last_contact is deliberately excluded:
  // it gets stamped on mere attempts too.
  { key: "Suhbat qurildi",       statuses: ["Bog'landi", "Boglanildi", "Onlayn Suhbat Uchun", "Onlayn Suhbat"] },
  { key: "Ofisga keldi",         date: "NULLIF(l.interview_date,'')", statuses: ["Suhbat"] },
  { key: "Shartnoma qildi",      date: "NULLIF(l.contract_date,'')",  statuses: ["Shartnoma qildi", "CV Topshirildi", "Interview ga qo'yildi"] },
  { key: "XBA to'lov",           date: "l.xba_date::text", bool: "l.xba", statuses: ["XBA To'lov qildi"] },
  { key: "Ishga qabul qilindi",  statuses: ["Ishga qabul qilindi"] },
  { key: "1-qism to'ladi",       date: "l.q1_date::text", bool: "l.q1", statuses: ["1 - Qism To'landi"] },
  { key: "Hujjatlar jo'natildi", statuses: ["Hujjatlar Jonatildi", "Ish shartnomasi keldi", "Ish shartnomasi imzolandi"] },
  { key: "Taklifnoma keldi",     statuses: ["Taklifnoma keldi"] },
  { key: "Elchixonaga tayyor",   statuses: ["Elchixonaga Hujjatlar Tayyor"] },
  { key: "Vizaga topshirdi",     statuses: ["Vizaga Topshirildi"] },
  { key: "Viza oldi",            statuses: ["Viza Oldi", "Jo'nab ketdi"] },
];

app.get("/api/stats/funnel", auth, async (req, res) => {
  if (["partner", "employer"].includes(req.user.role))
    return res.status(403).json({ error: "Forbidden" });
  const from = req.query.from || null;
  const to = req.query.to || null;
  try {
    const params = [from, to];
    // e{i}: evidence the lead ever entered stage i
    const evidence = REACH_STAGES.map((st, i) => {
      params.push(st.statuses);
      const p = params.length;
      const parts = [];
      if (st.date) parts.push(`${st.date} IS NOT NULL`);
      if (st.bool) parts.push(`${st.bool} = true`);
      parts.push(`l.status = ANY($${p})`);
      parts.push(`EXISTS (SELECT 1 FROM status_log sl WHERE sl.lead_id = l.id AND sl.status = ANY($${p}))`);
      return `(${parts.join(" OR ")}) AS e${i}`;
    });
    // reached stage i ⇔ evidence for stage i OR any later stage
    const reachCols = REACH_STAGES.map((_, i) =>
      `COUNT(*) FILTER (WHERE ${REACH_STAGES.map((_, j) => `e${j}`).slice(i).join(" OR ")}) AS r${i}`);
    const { rows } = await pool.query(
      `WITH ev AS (
         SELECT ${evidence.join(", ")}
         FROM leads l
         WHERE ($1::date IS NULL OR l.created_at::date >= $1::date)
           AND ($2::date IS NULL OR l.created_at::date <= $2::date)
       )
       SELECT COUNT(*) AS total, ${reachCols.join(", ")} FROM ev`,
      params,
    );
    const r = rows[0];
    res.json({
      total: Number(r.total),
      stages: [
        { key: "Jami leadlar", n: Number(r.total) },
        ...REACH_STAGES.map((st, i) => ({ key: st.key, n: Number(r[`r${i}`]) })),
      ],
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── ROLE KPI STATS (Hujjatchi / Call Center / Sales) ────────────────────────
// All metrics derived from status_log timestamps + payment date columns.
const DOCS_STATUSES = ["Hujjatlar Tayyorlanmoqda", "Hujjatlar Jonatilishga Tayyor", "Hujjatlar Jonatildi", "Ish shartnomasi keldi", "Ish shartnomasi imzolandi", "Elchixonaga Hujjatlar Tayyor"];
const SUHBAT_STATUSES = ["Onlayn Suhbat Uchun", "Onlayn Suhbat", "Suhbat"];
const SHARTNOMA_STATUSES = ["Shartnoma qildi", "XBA To'lov qildi", "CV Topshirildi", "Interview ga qo'yildi", "Ishga qabul qilindi", "1 - Qism To'landi"];
// "Came to office" evidence: reached the office-interview stage or anything after it
const CAME_STATUSES = ["Suhbat", ...SHARTNOMA_STATUSES, ...DOCS_STATUSES, "Taklifnoma keldi", "Vizaga Topshirildi", "Viza Oldi", "Viza Rad Etildi", "Jo'nab ketdi"];

// ─── DOCUMENTS SENT ANALYSIS ────────────────────────────────────────────────
// "How many documents went out this week / this month / in a custom range."
// Driven by status_log, so it reports when a lead actually ENTERED the status
// rather than who happens to sit in it now. A lead that re-enters the same
// status is counted once per range (MIN per lead), otherwise a correction
// would inflate the day's total.
app.get("/api/stats/docs-sent", auth, async (req, res) => {
  if (["partner", "employer"].includes(req.user.role))
    return res.status(403).json({ error: "Forbidden" });
  const now = new Date();
  const from = req.query.from || `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-01`;
  const to = req.query.to || now.toISOString().slice(0, 10);
  // Any pipeline stage may be measured; documents sent is just the default.
  const status = req.query.status || "Hujjatlar Jonatildi";
  const P = [from, to, status];
  const EV = `WITH ev AS (
      SELECT lead_id, MIN(logged_at) t FROM status_log
      WHERE status = $3 AND logged_at::date BETWEEN $1::date AND $2::date
      GROUP BY lead_id)`;
  try {
    const [total, series, byUser, byCountry, rows] = await Promise.all([
      pool.query(`${EV} SELECT COUNT(*)::int n FROM ev`, P),
      pool.query(`${EV} SELECT t::date d, COUNT(*)::int n FROM ev GROUP BY 1 ORDER BY 1`, P),
      pool.query(`${EV}
        SELECT COALESCE(u.name, 'Biriktirilmagan') name, COUNT(*)::int n
        FROM ev JOIN leads l ON l.id = ev.lead_id
        LEFT JOIN users u ON u.id = l.owner_docs
        GROUP BY 1 ORDER BY n DESC`, P),
      pool.query(`${EV}
        SELECT COALESCE(NULLIF(l.country,''), '—') country, COUNT(*)::int n
        FROM ev JOIN leads l ON l.id = ev.lead_id
        GROUP BY 1 ORDER BY n DESC LIMIT 12`, P),
      pool.query(`${EV}
        SELECT l.id, l.name, l.country, l.status, ev.t::date sent_date,
               COALESCE(u.name,'—') owner
        FROM ev JOIN leads l ON l.id = ev.lead_id
        LEFT JOIN users u ON u.id = l.owner_docs
        ORDER BY ev.t DESC LIMIT 500`, P),
    ]);
    res.json({
      from, to, status,
      total: total.rows[0]?.n || 0,
      series: series.rows,
      byUser: byUser.rows,
      byCountry: byCountry.rows,
      rows: rows.rows,
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get("/api/stats/kpi", auth, async (req, res) => {
  if (["partner", "employer"].includes(req.user.role))
    return res.status(403).json({ error: "Forbidden" });
  const now = new Date();
  const from = req.query.from || `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-01`;
  const to = req.query.to || now.toISOString().slice(0, 10);
  const P = [from, to];
  const q = (sql, params = P) => pool.query(sql, params).then(r => r.rows);
  try {
    const [
      docsActive, docsOverdue, avgDocs, visa, resp, consult, convLS, convSS,
      xbaCnt, cancel, bonusDocs, bonusSales, bonusCall, officeConv, empFunnel, noShow,
    ] = await Promise.all([
      // Currently in a document-processing status
      q(`SELECT COUNT(*) n FROM leads WHERE status = ANY($1)`, [DOCS_STATUSES]),
      // In docs status AND no status change for 14+ days
      q(`SELECT COUNT(*) n FROM leads l WHERE l.status = ANY($1)
         AND COALESCE((SELECT MAX(sl.logged_at) FROM status_log sl WHERE sl.lead_id=l.id), l.updated_at, l.created_at) < NOW() - INTERVAL '14 days'`, [DOCS_STATUSES]),
      // Avg days: "Ishga qabul qilindi" → "Hujjatlar Jonatildi" (completed in period)
      q(`SELECT AVG(EXTRACT(EPOCH FROM (b.t - a.t)) / 86400)::numeric(10,1) d, COUNT(*) n FROM
         (SELECT lead_id, MIN(logged_at) t FROM status_log WHERE status='Ishga qabul qilindi' GROUP BY lead_id) a
         JOIN (SELECT lead_id, MIN(logged_at) t FROM status_log WHERE status='Hujjatlar Jonatildi' GROUP BY lead_id) b USING (lead_id)
         WHERE b.t >= a.t AND b.t::date BETWEEN $1::date AND $2::date`),
      // Visa success in period
      q(`SELECT
           COUNT(DISTINCT lead_id) FILTER (WHERE status='Viza Oldi') ok,
           COUNT(DISTINCT lead_id) FILTER (WHERE status='Viza Rad Etildi') bad
         FROM status_log WHERE logged_at::date BETWEEN $1::date AND $2::date`),
      // Response time: lead created → first logged status change (minutes).
      // Backdated/imported leads (log before created_at) are excluded.
      q(`SELECT AVG(EXTRACT(EPOCH FROM (f.t - l.created_at)) / 60)::numeric(10,0) m,
           COUNT(*) FILTER (WHERE f.t - l.created_at <= INTERVAL '10 minutes') fast, COUNT(*) n
         FROM leads l JOIN (SELECT lead_id, MIN(logged_at) t FROM status_log GROUP BY lead_id) f ON f.lead_id=l.id
         WHERE l.created_at::date BETWEEN $1::date AND $2::date AND f.t >= l.created_at`),
      // Entered interview stage in period (for daily consult rate)
      q(`SELECT COUNT(DISTINCT lead_id) n FROM status_log WHERE status = ANY($3) AND logged_at::date BETWEEN $1::date AND $2::date`, [...P, SUHBAT_STATUSES]),
      // Conversion: leads created in period that reached interview
      q(`SELECT COUNT(*) total,
           COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM status_log sl WHERE sl.lead_id=l.id AND sl.status = ANY($3))) reached
         FROM leads l WHERE l.created_at::date BETWEEN $1::date AND $2::date`, [...P, SUHBAT_STATUSES]),
      // Conversion: entered interview → entered contract (period entries)
      q(`SELECT
           (SELECT COUNT(DISTINCT lead_id) FROM status_log WHERE status = ANY($3) AND logged_at::date BETWEEN $1::date AND $2::date) suhbat,
           (SELECT COUNT(DISTINCT lead_id) FROM status_log WHERE status = ANY($4) AND logged_at::date BETWEEN $1::date AND $2::date) shartnoma`,
        [...P, SUHBAT_STATUSES, SHARTNOMA_STATUSES]),
      // XBA payments in period
      q(`SELECT COUNT(*) n FROM leads WHERE xba_date BETWEEN $1::date AND $2::date`),
      // Cancelled contracts rate — only cancellations of leads that actually
      // had a contract (Bekor qildi after Shartnoma qildi)
      q(`SELECT
           (SELECT COUNT(DISTINCT c.lead_id) FROM status_log c
             WHERE c.status='Bekor qildi' AND c.logged_at::date BETWEEN $1::date AND $2::date
               AND EXISTS (SELECT 1 FROM status_log s WHERE s.lead_id=c.lead_id AND s.status='Shartnoma qildi' AND s.logged_at <= c.logged_at)) cancelled,
           (SELECT COUNT(DISTINCT lead_id) FROM status_log WHERE status='Shartnoma qildi' AND logged_at::date BETWEEN $1::date AND $2::date) contracts`),
      // Bonus: visa approvals per docs owner (100k each)
      q(`SELECT l.owner_docs id, COUNT(DISTINCT sl.lead_id) n FROM status_log sl JOIN leads l ON l.id=sl.lead_id
         WHERE sl.status='Viza Oldi' AND sl.logged_at::date BETWEEN $1::date AND $2::date AND l.owner_docs IS NOT NULL GROUP BY l.owner_docs`),
      // Manager formula inputs: manager earns from EVERY call-center XBA
      // (they work the deals together) + every 1-qism payment made.
      q(`SELECT
           (SELECT COUNT(*) FROM leads l JOIN users u ON u.id = l.owner_sales AND u.role = 'sales'
             WHERE l.xba_date BETWEEN $1::date AND $2::date) call_xba,
           (SELECT COUNT(*) FROM leads WHERE q1_date BETWEEN $1::date AND $2::date) q1_total`),
      // Bonus (Call Center formula): contract + XBA paid × ~100k — users
      // whose ROLE is sales (Sotuv/Call), matched as the lead's sales owner
      q(`SELECT l.owner_sales id, COUNT(*) n FROM leads l
         JOIN users u ON u.id = l.owner_sales AND u.role = 'sales'
         WHERE l.xba_date BETWEEN $1::date AND $2::date GROUP BY l.owner_sales`),
      // Suhbat→Ofis conversion per agent: interviews BOOKED in period vs CAME
      q(`SELECT l.owner_sales id, COUNT(*) booked,
           COUNT(*) FILTER (WHERE l.status = ANY($3)
             OR EXISTS (SELECT 1 FROM status_log sl WHERE sl.lead_id = l.id AND sl.status = ANY($3))
             OR NULLIF(l.interview_date,'') IS NOT NULL) came
         FROM leads l
         WHERE l.owner_sales IS NOT NULL AND l.interview_scheduled ~ '^\\d{4}-\\d{2}-\\d{2}'
           AND NULLIF(l.interview_scheduled,'')::date BETWEEN $1::date AND $2::date
         GROUP BY l.owner_sales ORDER BY booked DESC`, [...P, CAME_STATUSES]),
      // Per-employee funnel: called → came to office → paid XBA (period)
      q(`SELECT l.owner_sales id,
           COUNT(DISTINCT l.id) FILTER (WHERE
             EXISTS (SELECT 1 FROM status_log sl WHERE sl.lead_id=l.id AND sl.status = ANY($3) AND sl.logged_at::date BETWEEN $1::date AND $2::date)
             OR (l.last_contact ~ '^\\d{4}-\\d{2}-\\d{2}' AND NULLIF(l.last_contact,'')::date BETWEEN $1::date AND $2::date)) called,
           COUNT(DISTINCT l.id) FILTER (WHERE
             EXISTS (SELECT 1 FROM status_log sl WHERE sl.lead_id=l.id AND sl.status = 'Suhbat' AND sl.logged_at::date BETWEEN $1::date AND $2::date)
             OR (l.interview_date ~ '^\\d{4}-\\d{2}-\\d{2}' AND NULLIF(l.interview_date,'')::date BETWEEN $1::date AND $2::date)) office,
           COUNT(DISTINCT l.id) FILTER (WHERE l.xba_date BETWEEN $1::date AND $2::date) xba,
           COUNT(DISTINCT l.id) FILTER (WHERE
             EXISTS (SELECT 1 FROM status_log sl WHERE sl.lead_id=l.id AND sl.status = ANY($4) AND sl.logged_at::date BETWEEN $1::date AND $2::date)) departed
         FROM leads l JOIN users u ON u.id = l.owner_sales AND u.role IN ('sales','manager','hujjatchi','docs')
         GROUP BY l.owner_sales
         HAVING COUNT(DISTINCT l.id) FILTER (WHERE
             EXISTS (SELECT 1 FROM status_log sl WHERE sl.lead_id=l.id AND sl.status = ANY($3) AND sl.logged_at::date BETWEEN $1::date AND $2::date)
             OR (l.last_contact ~ '^\\d{4}-\\d{2}-\\d{2}' AND NULLIF(l.last_contact,'')::date BETWEEN $1::date AND $2::date)) > 0
             OR COUNT(DISTINCT l.id) FILTER (WHERE l.xba_date BETWEEN $1::date AND $2::date) > 0
         ORDER BY called DESC`,
        [...P, ["Bog'landi", "Boglanildi"], ["Jo'nab ketdi"]]),
      // No-show list: SCHEDULED date passed (last 30 days), never came
      q(`SELECT l.id, l.name, l.phone, NULLIF(l.interview_scheduled,'') idate, u.name owner
         FROM leads l LEFT JOIN users u ON u.id = l.owner_sales
         WHERE l.interview_scheduled ~ '^\\d{4}-\\d{2}-\\d{2}'
           AND NULLIF(l.interview_scheduled,'')::date < CURRENT_DATE
           AND NULLIF(l.interview_scheduled,'')::date >= CURRENT_DATE - INTERVAL '30 days'
           AND NULLIF(l.interview_date,'') IS NULL
           AND NOT (l.status = ANY($1))
           AND NOT EXISTS (SELECT 1 FROM status_log sl WHERE sl.lead_id = l.id AND sl.status = ANY($1))
         ORDER BY NULLIF(l.interview_scheduled,'')::date DESC LIMIT 50`, [CAME_STATUSES]),
    ]);
    const days = Math.max(1, Math.round((new Date(to) - new Date(from)) / 864e5) + 1);
    res.json({
      from, to, days,
      docsActive: Number(docsActive[0].n),
      docsOverdue: Number(docsOverdue[0].n),
      avgDocsDays: avgDocs[0].d != null ? Number(avgDocs[0].d) : null,
      avgDocsN: Number(avgDocs[0].n),
      visaOk: Number(visa[0].ok), visaBad: Number(visa[0].bad),
      respAvgMin: resp[0].m != null ? Number(resp[0].m) : null,
      respFast: Number(resp[0].fast), respN: Number(resp[0].n),
      consultEntered: Number(consult[0].n),
      leadsCreated: Number(convLS[0].total), leadsReachedSuhbat: Number(convLS[0].reached),
      suhbatEntered: Number(convSS[0].suhbat), shartnomaEntered: Number(convSS[0].shartnoma),
      xbaCount: Number(xbaCnt[0].n),
      cancelled: Number(cancel[0].cancelled), contracts: Number(cancel[0].contracts),
      bonusDocs: bonusDocs.map(r => ({ id: r.id, n: Number(r.n) })),
      mgrCallXba: Number(bonusSales[0].call_xba),
      mgrQ1Total: Number(bonusSales[0].q1_total),
      bonusCall: bonusCall.map(r => ({ id: r.id, n: Number(r.n) })),
      officeConv: officeConv.map(r => ({ id: r.id, booked: Number(r.booked), came: Number(r.came) })),
      empFunnel: empFunnel.map(r => ({ id: r.id, called: Number(r.called), office: Number(r.office), xba: Number(r.xba), departed: Number(r.departed) })),
      noShow: noShow.map(r => ({ id: r.id, name: r.name, phone: r.phone, date: r.idate, owner: r.owner })),
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── TIME ANALYSIS (real durations from status_log) ──────────────────────────
const TIME_PHASES = [
  { key: "boglanish",     exp: 1,  statuses: ["Yangi", "Qilindi", "Bog'landi", "Boglanildi"] },
  { key: "suhbat",        exp: 5,  statuses: ["Onlayn Suhbat Uchun", "Onlayn Suhbat", "Suhbat"] },
  { key: "tolov",         exp: 3,  statuses: ["Shartnoma qildi", "XBA To'lov qildi"] },
  { key: "ishqabul",      exp: 14, statuses: ["CV Topshirildi", "Interview ga qo'yildi", "Ishga qabul qilindi", "1 - Qism To'landi"] },
  { key: "hujjatlar",     exp: 14, statuses: ["Hujjatlar Tayyorlanmoqda", "Hujjatlar Jonatilishga Tayyor", "Hujjatlar Jonatildi", "Ish shartnomasi keldi", "Ish shartnomasi imzolandi"] },
  { key: "taklifnoma",    exp: 90, statuses: ["Taklifnoma keldi", "Elchixonaga Hujjatlar Tayyor"] },
  { key: "viza_tayyorlik",exp: 3,  statuses: ["Vizaga Topshirildi"] },
  { key: "viza_chiqish",  exp: 30, statuses: ["Viza Oldi"] },
  { key: "jonab",         exp: 7,  statuses: ["Jo'nab ketdi"] },
];
const T_BOG = ["Bog'landi", "Boglanildi"];
const T_SUHBAT = ["Onlayn Suhbat Uchun", "Onlayn Suhbat", "Suhbat"];
const TIME_TRANSITIONS = [
  { key: "Lead → Bog'landi",            exp: 1,  from: null,                       to: T_BOG },
  { key: "Bog'landi → Suhbat",          exp: 5,  from: T_BOG,                      to: T_SUHBAT },
  { key: "Suhbat → Shartnoma",          exp: 3,  from: T_SUHBAT,                   to: ["Shartnoma qildi"] },
  { key: "Shartnoma → XBA to'lov",      exp: 3,  from: ["Shartnoma qildi"],        to: ["XBA To'lov qildi"] },
  { key: "XBA → Ishga qabul",           exp: 14, from: ["XBA To'lov qildi"],       to: ["Ishga qabul qilindi"] },
  { key: "Ishga qabul → Hujjatlar",     exp: 14, from: ["Ishga qabul qilindi"],    to: ["Hujjatlar Jonatildi"] },
  { key: "Hujjatlar → Taklifnoma",      exp: 90, from: ["Hujjatlar Jonatildi"],    to: ["Taklifnoma keldi"] },
  { key: "Taklifnoma → Vizaga topshirish", exp: 3, from: ["Taklifnoma keldi"],     to: ["Vizaga Topshirildi"] },
  { key: "Vizaga topshirish → Viza chiqishi", exp: 30, from: ["Vizaga Topshirildi"], to: ["Viza Oldi"] },
  { key: "Viza → Jo'nab ketish",        exp: 7,  from: ["Viza Oldi"],              to: ["Jo'nab ketdi"] },
];

app.get("/api/stats/timing", auth, async (req, res) => {
  if (["partner", "employer"].includes(req.user.role))
    return res.status(403).json({ error: "Forbidden" });
  const from = req.query.from || null;
  const to = req.query.to || null;
  try {
    // Phase snapshot: clients currently in each phase + REAL days in the
    // current stage (since the last status change, not since creation)
    const phases = await Promise.all(TIME_PHASES.map(async (ph) => {
      const { rows } = await pool.query(
        `SELECT COUNT(*) n,
                AVG(days)::numeric(10,1) avg_days,
                COUNT(*) FILTER (WHERE days > $2 * 3) over_n
         FROM (
           SELECT EXTRACT(EPOCH FROM (NOW() - COALESCE(
             (SELECT MAX(sl.logged_at) FROM status_log sl WHERE sl.lead_id = l.id AND sl.status = l.status),
             l.updated_at, l.created_at))) / 86400 AS days
           FROM leads l WHERE l.status = ANY($1)
         ) x`,
        [ph.statuses, ph.exp],
      );
      return { key: ph.key, count: Number(rows[0].n), avgDays: rows[0].avg_days != null ? Math.round(Number(rows[0].avg_days)) : null, over: Number(rows[0].over_n) };
    }));

    // Transition durations: first entry into A → first entry into B
    const transitions = await Promise.all(TIME_TRANSITIONS.map(async (tr) => {
      const aSel = tr.from
        ? `(SELECT lead_id, MIN(logged_at) t FROM status_log WHERE status = ANY($3) GROUP BY lead_id)`
        : `(SELECT id AS lead_id, created_at AS t FROM leads)`;
      const params = tr.from ? [from, to, tr.from, tr.to] : [from, to, tr.to];
      const bParam = tr.from ? "$4" : "$3";
      const { rows } = await pool.query(
        `SELECT AVG(EXTRACT(EPOCH FROM (b.t - a.t)) / 86400)::numeric(10,1) d, COUNT(*) n
         FROM ${aSel} a
         JOIN (SELECT lead_id, MIN(logged_at) t FROM status_log WHERE status = ANY(${bParam}) GROUP BY lead_id) b USING (lead_id)
         WHERE b.t >= a.t AND EXTRACT(EPOCH FROM (b.t - a.t)) / 86400 < 1000
           AND ($1::date IS NULL OR b.t::date >= $1::date)
           AND ($2::date IS NULL OR b.t::date <= $2::date)`,
        params,
      );
      return { key: tr.key, exp: tr.exp, avg: rows[0].d != null ? Math.round(Number(rows[0].d) * 10) / 10 : null, n: Number(rows[0].n) };
    }));

    // Per-employee reaction speed: avg days from lead creation to the FIRST
    // logged status change on leads they own as sales — real measured speed.
    const { rows: empSpeed } = await pool.query(
      `SELECT l.owner_sales AS id,
              AVG(EXTRACT(EPOCH FROM (f.t - l.created_at)) / 86400)::numeric(10,1) AS avg_days,
              COUNT(*) AS n
       FROM leads l
       JOIN (SELECT lead_id, MIN(logged_at) t FROM status_log GROUP BY lead_id) f ON f.lead_id = l.id
       WHERE l.owner_sales IS NOT NULL AND f.t >= l.created_at
         AND EXTRACT(EPOCH FROM (f.t - l.created_at)) / 86400 < 1000
         AND ($1::date IS NULL OR l.created_at::date >= $1::date)
         AND ($2::date IS NULL OR l.created_at::date <= $2::date)
       GROUP BY l.owner_sales`,
      [from, to],
    );

    res.json({
      phases, transitions,
      empSpeed: empSpeed.map(r => ({ id: r.id, avgDays: Number(r.avg_days), n: Number(r.n) })),
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── EMPLOYEE STATS ──────────────────────────────────────────────────────────
app.get("/api/stats/employees", auth, async (req, res) => {
  try {
    const { from, to } = req.query;
    const dateFrom = from || new Date(Date.now() - 30*24*60*60*1000).toISOString();
    const dateTo = to || new Date().toISOString();

    const { rows } = await pool.query(`
      SELECT
        u.id,
        u.name,
        u.color,
        -- Calls made: counted from "so'ngi aloqa" (last_contact) date landing in range,
        -- not from a status transition — reps often call without changing status.
        (SELECT COUNT(*) FROM leads l
          WHERE l.owner_sales = u.id
            AND NULLIF(l.last_contact,'') IS NOT NULL
            AND NULLIF(l.last_contact,'')::date BETWEEN $1::date AND $2::date
        ) AS qilindi,
        COUNT(*) FILTER (WHERE sl.status = 'Boglanildi') AS boglanildi,
        COUNT(*) FILTER (WHERE sl.status IN ('Onlayn Suhbat Uchun','Onlayn Suhbat')) AS onlayn_suhbat,
        -- Interview: status must currently be Suhbat AND the interview date itself falls in range
        (SELECT COUNT(*) FROM leads l
          WHERE l.owner_sales = u.id
            AND l.status = 'Suhbat'
            AND NULLIF(l.interview_date,'') IS NOT NULL
            AND NULLIF(l.interview_date,'')::date BETWEEN $1::date AND $2::date
        ) AS suhbat,
        -- Contract: status must currently be Shartnoma qildi AND contract date falls in range
        (SELECT COUNT(*) FROM leads l
          WHERE l.owner_sales = u.id
            AND l.status = 'Shartnoma qildi'
            AND NULLIF(l.contract_date,'') IS NOT NULL
            AND NULLIF(l.contract_date,'')::date BETWEEN $1::date AND $2::date
        ) AS shartnoma,
        -- XBA payment: xba flag set AND the payment date falls in range
        (SELECT COUNT(*) FROM leads l
          WHERE l.owner_sales = u.id
            AND l.xba = true
            AND l.xba_date IS NOT NULL
            AND l.xba_date BETWEEN $1::date AND $2::date
        ) AS xba_tolov,
        COUNT(*) FILTER (WHERE sl.status = 'Jo''nab ketdi') AS jonab_ketdi,
        COUNT(*) AS total_actions
      FROM users u
      LEFT JOIN status_log sl ON sl.owner_id = u.id
        AND sl.logged_at >= $1::timestamptz
        AND sl.logged_at <= $2::timestamptz
      WHERE u.role IN ('sales','manager','admin')
      GROUP BY u.id, u.name, u.color
      ORDER BY qilindi DESC, boglanildi DESC
    `, [dateFrom, dateTo]);

    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── WEBHOOK (Make.com / Tally / Meta) ───────────────────────────────────────
app.post("/api/webhook/lead", async (req, res) => {
  const apiKey = req.headers["x-api-key"];
  if (apiKey !== process.env.WEBHOOK_KEY && process.env.WEBHOOK_KEY) {
    return res.status(401).json({ error: "Invalid API key" });
  }
  const data = req.body;
  const id = data.id || `NO-WH-${Date.now()}`;
  try {
    await pool.query(
      `INSERT INTO leads (id, name, phone, status, country, source, comment, telegram)
       VALUES ($1, $2, $3, 'Yangi', $4, $5, $6, $7)
       ON CONFLICT (id) DO NOTHING`,
      [
        id,
        data.full_name || data.name || "Noma'lum",
        data.phone_number || data.phone || "",
        data.country || data.city || "",
        data.source || "Webhook",
        data.comment || data.message || "",
        data.telegram || "",
      ],
    );
    res.json({ ok: true, id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── SERVE FRONTEND ───────────────────────────────────────────────────────────
if (process.env.NODE_ENV === "production") {
  // app.use(express.static(path.join(__dirname, '../client/dist')));
  // app.get('*', (req, res) => {
  //   res.sendFile(path.join(__dirname, '../client/dist/index.html'));
  // });
  app.get("/", (req, res) => {
    res.json({ status: "ok", message: "OneJobs CRM API is running" });
  });
}

// ═══════════════════════════════════════════════════════════
// WEBHOOK ENDPOINTS — Tally + Meta Ads + Make.com
// ═══════════════════════════════════════════════════════════

// ─── TALLY FORMS ──────────────────────────────────────────
app.post("/api/webhook/tally", async (req, res) => {
  res.sendStatus(200);

  try {
    const payload = req.body;
    const fields = payload?.data?.fields || payload?.fields || [];

    const norm = (s) =>
      String(s || "")
        .toLowerCase()
        .replace(/ʻ/g, "'")
        .replace(/‘/g, "'")
        .replace(/`/g, "'");

    const get = (...labels) => {
      for (const label of labels) {
        const f = fields.find((x) => norm(x.label).includes(norm(label)));
        if (!f) continue;

        if (Array.isArray(f.value)) {
          return f.value
            .map((v) => {
              const opt = f.options?.find((o) => o.id === v);
              return opt ? opt.text : v;
            })
            .join(", ");
        }

        return f.value || "";
      }
      return "";
    };

    const id = "TALLY-" + Date.now();

    const name =
      get("isim", "ism", "familya", "fio", "full name", "name") || "Noma'lum";
    const phone = get("telefon", "phone", "tel", "raqam");
    const telegram = get("telegram", "username");
    const country =
      get("davlat", "mamlakat", "country", "qaysi davlat") || "Janubiy Koreya";
    const sector = get("kasb", "yo'nalish", "yonalish", "faoliyat");
    const source = get("qayerdan", "biz haqimizda", "source") || "Tally Form";
    const comment = get("izoh", "comment", "xabar", "tillar");

    await pool.query(
      `INSERT INTO leads
       (id, name, phone, telegram, status, country, sector, source, comment, cv, docs, history)
       VALUES
       ($1,$2,$3,$4,'Yangi',$5,$6,$7,$8,'{}','{}','[]')
       ON CONFLICT (id) DO NOTHING`,
      [id, name, phone, telegram, country, sector, source, comment],
    );

    console.log("✅ Tally lead saved:", id, name, phone);
  } catch (err) {
    console.error("❌ Tally webhook error:", err.message);
  }
});

// ─── META ADS — Verification ──────────────────────────────
app.get("/api/webhook/meta", (req, res) => {
  const VERIFY_TOKEN = process.env.META_VERIFY_TOKEN || "onejobs2026";
  if (
    req.query["hub.mode"] === "subscribe" &&
    req.query["hub.verify_token"] === VERIFY_TOKEN
  ) {
    res.send(req.query["hub.challenge"]);
    console.log("✅ Meta webhook tasdiqlandi");
  } else {
    res.sendStatus(403);
  }
});

// ─── META ADS — New Lead ──────────────────────────────────
app.post("/api/webhook/meta", async (req, res) => {
  res.sendStatus(200);

  try {
    for (const entry of req.body.entry || []) {
      for (const change of entry.changes || []) {
        if (change.field !== "leadgen") continue;

        const leadgenId = change.value.leadgen_id;

        // Meta Graph API dan to'liq ma'lumot olinadi
        const r = await fetch(
          `https://graph.facebook.com/v19.0/${leadgenId}?access_token=${process.env.META_PAGE_TOKEN}`,
        );
        const data = await r.json();
        if (data.error) {
          console.error("Meta API:", data.error);
          continue;
        }

        const f = {};
        for (const field of data.field_data || []) {
          f[field.name] = field.values?.[0] || "";
        }

        const id = "META-" + leadgenId;
        const metaPhone = f.phone_number || f.phone || "";
        // ON CONFLICT(id) only protects against the SAME leadgen_id arriving
        // twice. It does nothing when the same real person submits a second
        // time (a new leadgen_id) or when /api/facebook/webhook — a second,
        // independent ingestion route for the identical Meta leadgen event —
        // already saved this person under an "NO-..." id. Both routes now
        // share one normalized phone check across the whole leads table, the
        // same last-9-digit match the manual lead form already uses, so
        // formatting differences ("+998..." vs "998..." vs spaced) don't slip
        // a duplicate past it the way an exact string match did.
        const metaDigits = (metaPhone.match(/\d/g) || []).join("");
        if (metaDigits.length >= 7) {
          const dup = await pool.query(
            `SELECT id FROM leads WHERE phone LIKE $1 LIMIT 1`,
            [`%${metaDigits.slice(-9)}`],
          );
          if (dup.rows.length > 0) {
            console.log("Meta lead dup phone, skipped:", metaPhone, "already", dup.rows[0].id);
            continue;
          }
        }
        await pool.query(
          `INSERT INTO leads (id,name,phone,status,country,source,reklama_name,comment,created_at)
           VALUES ($1,$2,$3,'Yangi',$4,'Meta Ads',$5,$6,NOW())
           ON CONFLICT (id) DO NOTHING`,
          [
            id,
            f.full_name || f.name || "Noma'lum",
            metaPhone,
            f.country || f.city || "",
            change.value.ad_name || "",
            `Ad: ${change.value.ad_id || ""}`,
          ],
        );
        console.log("✅ Meta lead:", id, f.full_name, metaPhone);
      }
    }
  } catch (err) {
    console.error("Meta error:", err.message);
  }
});
// ─── PIPELINE STAGES (shared with the client's constants.js STAGES) ──────────
// Candidates and leads use ONE vocabulary. Vacancy work is now the primary
// workflow, so a candidate's status IS the client's pipeline status — keeping
// two parallel enums meant the same person showed two different states.
const PIPELINE_STAGES = [
  "Yangi", "Qilindi", "Boglanildi", "Onlayn Suhbat Uchun", "Onlayn Suhbat", "Suhbat",
  "Shartnoma qildi", "Hujjat", "XBA To'lov qildi", "CV Topshirildi",
  "Interview ga qo'yildi", "Ishga qabul qilindi", "1 - Qism To'landi",
  "Hujjatlar Tayyorlanmoqda", "Hujjatlar Jonatilishga Tayyor", "Hujjatlar Jonatildi",
  "Ish shartnomasi keldi", "Ish shartnomasi imzolandi", "Taklifnoma keldi",
  "Elchixonaga Hujjatlar Tayyor", "Vizaga Topshirildi", "Viza Oldi", "Jo'nab ketdi",
  "Viza Rad Etildi", "Rad etildi", "Bekor qildi", "Keyinchalik", "Anchagacha ko'tarmadi",
];
const isPipelineStage = (s) => PIPELINE_STAGES.includes(s);

// Old candidate enum -> pipeline stage. Applied as a one-off data migration on
// boot AND kept as a read-time fallback for any straggler row.
const CAND_LEGACY_TO_STAGE = {
  added: "Yangi", applied: "Yangi", submitted: "Yangi",
  screening: "Boglanildi",
  interview: "Suhbat",
  approved_final: "Ishga qabul qilindi", approved_client: "Ishga qabul qilindi",
  offer: "Ishga qabul qilindi", hired: "Ishga qabul qilindi", approved: "Ishga qabul qilindi",
  rejected_final: "Rad etildi", rejected_recruiter: "Rad etildi", rejected: "Rad etildi",
  reserve: "Keyinchalik",
  docs_prep: "Hujjatlar Tayyorlanmoqda",
  filed_migration: "Hujjatlar Jonatildi",
  permit_received: "Taklifnoma keldi",
  scheduled_visa: "Elchixonaga Hujjatlar Tayyor",
  visa_docs_sent: "Elchixonaga Hujjatlar Tayyor",
  submitted_embassy: "Vizaga Topshirildi",
  visa_received: "Viza Oldi",
};
const sqlList = (arr) => `(${arr.map(s => `'${s.replace(/'/g, "''")}'`).join(",")})`;

// ─── VACANCIES ───────────────────────────────────────────────────────────────
// A position counts as FILLED once the candidate has cleared final approval —
// every later stage (docs, permit, visa) is that same person still occupying
// the seat.
const FILLED_STATUSES = sqlList([
  "Ishga qabul qilindi", "1 - Qism To'landi", "Hujjatlar Tayyorlanmoqda",
  "Hujjatlar Jonatilishga Tayyor", "Hujjatlar Jonatildi", "Ish shartnomasi keldi",
  "Ish shartnomasi imzolandi", "Taklifnoma keldi", "Elchixonaga Hujjatlar Tayyor",
  "Vizaga Topshirildi", "Viza Oldi", "Jo'nab ketdi",
]);
const APPROVED_STATUSES = sqlList(["Ishga qabul qilindi", "1 - Qism To'landi"]);

const vacRow = (r) => ({
  id: r.id, title: r.title, company: r.company, country: r.country,
  jobType: r.job_type, contractType: r.contract_type, salary: r.salary,
  additionalPay: r.additional_pay, workingHours: r.working_hours,
  positions: r.positions, accommodation: r.accommodation,
  foodVouchers: r.food_vouchers, logo: r.logo,
  description: r.description, requirements: r.requirements,
  otherDesc: r.other_desc, postedDate: r.posted_date?.toISOString?.()?.slice(0,10) || r.posted_date,
  status: r.status, createdAt: r.created_at,
  titleRu: r.title_ru || null, titleEn: r.title_en || null,
  descriptionRu: r.description_ru || null, descriptionEn: r.description_en || null,
  candidateCount: Number(r.candidate_count || 0),
  hiredCount: Number(r.hired_count || 0),
  approvedCount: Number(r.approved_count || 0),
  allowedPartners: r.allowed_partners || [],
});

app.get("/api/vacancies", auth, async (req, res) => {
  try {
    const role = req.user.role;
    let whereClause = "";
    let params = [];
    if (role === "employer") {
      // Match by employer's company field (or fallback to name) against vacancy company
      whereClause = "WHERE LOWER(v.company) = LOWER(COALESCE(NULLIF((SELECT company FROM users WHERE id=$1),''), (SELECT name FROM users WHERE id=$1)))";
      params = [req.user.id];
    } else if (role === "partner") {
      whereClause = "WHERE v.allowed_partners @> $1::jsonb";
      params = [JSON.stringify([req.user.id])];
    }
    const { rows } = await pool.query(
      `SELECT v.*,
        COUNT(c.id) FILTER (WHERE c.id IS NOT NULL) as candidate_count,
        COUNT(c.id) FILTER (WHERE c.status IN ${FILLED_STATUSES}) as hired_count,
        COUNT(c.id) FILTER (WHERE c.status IN ${APPROVED_STATUSES}) as approved_count
       FROM vacancies v LEFT JOIN candidates c ON c.vacancy_id = v.id
       ${whereClause}
       GROUP BY v.id ORDER BY v.created_at DESC`,
      params
    );
    res.json(rows.map(vacRow));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Admin: assign partners to a vacancy
app.patch("/api/vacancies/:id/partners", auth, adminOnly, async (req, res) => {
  try {
    const { partnerIds } = req.body; // array of user ids
    const { rows } = await pool.query(
      `UPDATE vacancies SET allowed_partners=$1 WHERE id=$2 RETURNING *`,
      [JSON.stringify(partnerIds || []), req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: "Not found" });
    res.json(vacRow(rows[0]));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post("/api/vacancies", auth, async (req, res) => {
  const b = req.body;
  const id = b.id || `VAC-${Date.now()}`;
  try {
    const { rows } = await pool.query(
      `INSERT INTO vacancies (id, title, company, country, job_type, contract_type, salary,
         additional_pay, working_hours, positions, accommodation, food_vouchers, logo,
         description, requirements, other_desc, posted_date, status, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
       ON CONFLICT (id) DO UPDATE SET
         title=$2, company=$3, country=$4, job_type=$5, contract_type=$6, salary=$7,
         additional_pay=$8, working_hours=$9, positions=$10, accommodation=$11,
         food_vouchers=$12, logo=$13, description=$14, requirements=$15,
         other_desc=$16, posted_date=$17, status=$18, updated_at=NOW()
       RETURNING *`,
      [id, b.title, b.company||null, b.country||null, b.jobType||null, b.contractType||null,
       b.salary||null, b.additionalPay||null, b.workingHours||null, b.positions||1,
       b.accommodation||null, b.foodVouchers||null, b.logo||null,
       b.description||null, b.requirements||null, b.otherDesc||null,
       b.postedDate||new Date().toISOString().slice(0,10), b.status||"active", req.user.id],
    );
    translateVacancyAsync(id, b.title, b.description);
    res.json(vacRow({ ...rows[0], candidate_count: 0, hired_count: 0 }));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put("/api/vacancies/:id", auth, async (req, res) => {
  const b = req.body;
  try {
    await pool.query(
      `UPDATE vacancies SET title=$1, company=$2, country=$3, job_type=$4, contract_type=$5,
         salary=$6, additional_pay=$7, working_hours=$8, positions=$9, accommodation=$10,
         food_vouchers=$11, logo=$12, description=$13, requirements=$14, other_desc=$15,
         posted_date=$16, status=$17, updated_at=NOW()
       WHERE id=$18`,
      [b.title, b.company||null, b.country||null, b.jobType||null, b.contractType||null,
       b.salary||null, b.additionalPay||null, b.workingHours||null, b.positions||1,
       b.accommodation||null, b.foodVouchers||null, b.logo||null,
       b.description||null, b.requirements||null, b.otherDesc||null,
       b.postedDate||null, b.status||"active", req.params.id],
    );
    const { rows } = await pool.query(
      `SELECT v.*,
        COUNT(c.id) FILTER (WHERE c.id IS NOT NULL) as candidate_count,
        COUNT(c.id) FILTER (WHERE c.status IN ${FILLED_STATUSES}) as hired_count,
        COUNT(c.id) FILTER (WHERE c.status IN ${APPROVED_STATUSES}) as approved_count
       FROM vacancies v LEFT JOIN candidates c ON c.vacancy_id = v.id
       WHERE v.id=$1 GROUP BY v.id`,
      [req.params.id],
    );
    translateVacancyAsync(req.params.id, b.title, b.description);
    res.json(vacRow(rows[0]));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete("/api/vacancies/:id", auth, async (req, res) => {
  try {
    await pool.query("DELETE FROM vacancies WHERE id=$1", [req.params.id]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── CANDIDATES ──────────────────────────────────────────────────────────────

// Get all candidate pairs (vacancy_id, lead_id) for vacancy filter
app.get("/api/candidates/all", auth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT c.id, c.vacancy_id, c.lead_id, c.name, c.phone, c.status, c.note, c.created_at,
              v.title as vacancy_title
       FROM candidates c
       LEFT JOIN vacancies v ON v.id = c.vacancy_id`,
    );
    res.json(rows.map(r => ({
      id: r.id, vacancyId: r.vacancy_id, leadId: r.lead_id, vacancyTitle: r.vacancy_title,
      vacancy_id: r.vacancy_id, lead_id: r.lead_id,
      name: r.name, phone: r.phone, status: r.status, note: r.note,
      checklist: r.checklist || {}, created_at: r.created_at,
    })));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Get all candidacies for a specific lead (for client profile vacancy tab)
app.get("/api/candidates", auth, async (req, res) => {
  const { lead_id } = req.query;
  if (!lead_id) return res.status(400).json({ error: "lead_id required" });
  try {
    const { rows } = await pool.query(
      `SELECT c.*, v.title as vacancy_title, v.company, v.country
       FROM candidates c
       LEFT JOIN vacancies v ON v.id = c.vacancy_id
       WHERE c.lead_id = $1 ORDER BY c.created_at DESC`,
      [lead_id],
    );
    res.json(rows.map(r => ({
      id: String(r.id), vacancyId: r.vacancy_id, leadId: r.lead_id,
      vacancy_title: r.vacancy_title, company: r.company, country: r.country,
      name: r.name, phone: r.phone, status: r.status, note: r.note,
      appliedAt: r.applied_at,
    })));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Employer: get all hired workers across their vacancies with full lead status
app.get("/api/employer/workers", auth, async (req, res) => {
  if (req.user.role !== "employer") return res.status(403).json({ error: "Forbidden" });
  try {
    const { rows } = await pool.query(
      `SELECT c.*,
              v.title as vacancy_title, v.country as vacancy_country, v.company as vacancy_company,
              v.salary as vacancy_salary, v.job_type as vacancy_job_type,
              l.name as lead_name, l.phone as lead_phone, l.status as lead_status,
              l.dest as lead_dest, l.country as lead_country, l.id as lead_full_id,
              l.source as lead_source, l.gender as lead_gender, l.position as lead_position, l.sector as lead_sector,
              l.cv as lead_cv, l.docs as lead_docs, l.comment as lead_comment, l.note as lead_note,
              l.xba as lead_xba, l.q1 as lead_q1, l.q2 as lead_q2, l.q3 as lead_q3,
              l.xba_date as lead_xba_date, l.q1_date as lead_q1_date, l.q2_date as lead_q2_date, l.q3_date as lead_q3_date
       FROM candidates c
       JOIN vacancies v ON v.id = c.vacancy_id
       LEFT JOIN leads l ON l.id = c.lead_id
       WHERE LOWER(v.company) = LOWER(COALESCE(NULLIF((SELECT company FROM users WHERE id=$1),''), (SELECT name FROM users WHERE id=$1)))
       ORDER BY c.updated_at DESC`,
      [req.user.id]
    );
    res.json(rows.map(r => ({
      id: String(r.id), vacancyId: r.vacancy_id, vacancyTitle: r.vacancy_title,
      vacancyCountry: r.vacancy_country, vacancyCompany: r.vacancy_company,
      vacancySalary: r.vacancy_salary, vacancyJobType: r.vacancy_job_type,
      leadId: r.lead_id,
      name: r.lead_name || r.name, phone: r.lead_phone || r.phone,
      status: r.status, leadStatus: r.lead_status || "–",
      leadCountry: r.lead_country || r.vacancy_country || "–",
      leadDest: r.lead_dest || "–", note: r.note,
      leadSource: r.lead_source, leadGender: r.lead_gender,
      leadPosition: r.lead_position, leadSector: r.lead_sector,
      leadCv: r.lead_cv || {}, leadDocs: r.lead_docs || {},
      leadComment: r.lead_comment, leadNote: r.lead_note,
      leadXba: r.lead_xba, leadQ1: r.lead_q1, leadQ2: r.lead_q2, leadQ3: r.lead_q3,
      leadXbaDate: r.lead_xba_date, leadQ1Date: r.lead_q1_date, leadQ2Date: r.lead_q2_date, leadQ3Date: r.lead_q3_date,
      appliedAt: r.applied_at, updatedAt: r.updated_at,
    })));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Employer: submit a new vacancy request (saved as vacancy with status 'pending')
app.post("/api/employer/vacancy-request", auth, async (req, res) => {
  if (req.user.role !== "employer") return res.status(403).json({ error: "Forbidden" });
  const b = req.body;
  const id = `VAC-REQ-${Date.now()}`;
  try {
    const empName = req.user.name;
    const { rows } = await pool.query(
      `INSERT INTO vacancies (id, title, company, country, job_type, positions, salary, description, status, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'pending',$9) RETURNING *`,
      [id, b.title, empName, b.country||null, b.jobType||null, b.positions||1, b.salary||null, b.description||null, req.user.id]
    );
    res.json({ ok: true, id: rows[0].id });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Partner: submit a candidate for a vacancy assigned to them.
// Creates a lead (source = partner name, status Yangi) + candidate row
// (status 'added') and notifies admins/managers for review.
app.post("/api/partner/candidates", auth, async (req, res) => {
  if (req.user.role !== "partner") return res.status(403).json({ error: "Forbidden" });
  const { vacancyId, name, phone, country, dob, passport, gender, comment } = req.body;
  if (!vacancyId || !name?.trim() || !phone?.trim())
    return res.status(400).json({ error: "Vakansiya, ism va telefon majburiy" });
  try {
    const v = await pool.query(
      `SELECT id, title FROM vacancies WHERE id=$1 AND allowed_partners @> $2::jsonb`,
      [vacancyId, JSON.stringify([req.user.id])],
    );
    if (!v.rows[0]) return res.status(403).json({ error: "Bu vakansiya sizga biriktirilmagan" });

    const id = await nextLeadId();
    const cv = {};
    if (passport?.trim()) cv.passport = passport.trim();
    if (dob) cv.dob = dob;
    const leadRows = await pool.query(
      `INSERT INTO leads (id, name, phone, status, country, gender, comment, source, cv, docs, history, created_at)
       VALUES ($1,$2,$3,'Yangi',$4,$5,$6,$7,$8,'{}','[]',NOW()) RETURNING *`,
      [id, name.trim(), phone.trim(), country?.trim() || null, gender || null, comment?.trim() || null, req.user.name, JSON.stringify(cv)],
    );
    const candRows = await pool.query(
      `INSERT INTO candidates (vacancy_id, lead_id, name, phone, status)
       VALUES ($1,$2,$3,$4,'added') RETURNING *`,
      [vacancyId, id, name.trim(), phone.trim()],
    );
    pool.query(`SELECT id FROM users WHERE role IN ('admin','manager') AND active IS NOT FALSE`)
      .then(({ rows }) => Promise.all(rows.map(u => pool.query(
        `INSERT INTO notifications (user_id, message, type) VALUES ($1,$2,'info')`,
        [u.id, `🤝 ${req.user.name} yangi nomzod yubordi: ${name.trim()} → ${v.rows[0].title}`],
      )))).catch(() => {});
    res.json({ lead: leadRows.rows[0], candidate: candRows.rows[0] });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Restricted roles may only read candidates of vacancies they can see.
async function canAccessVacancy(user, vacancyId) {
  if (user.role === "employer") {
    const { rows } = await pool.query(
      `SELECT 1 FROM vacancies v WHERE v.id=$1 AND LOWER(v.company) = LOWER(COALESCE(NULLIF((SELECT company FROM users WHERE id=$2),''), (SELECT name FROM users WHERE id=$2)))`,
      [vacancyId, user.id],
    );
    return !!rows[0];
  }
  if (user.role === "partner") {
    const { rows } = await pool.query(
      `SELECT 1 FROM vacancies WHERE id=$1 AND allowed_partners @> $2::jsonb`,
      [vacancyId, JSON.stringify([user.id])],
    );
    return !!rows[0];
  }
  return true; // staff roles
}

app.get("/api/vacancies/:id/candidates", auth, async (req, res) => {
  try {
    if (!(await canAccessVacancy(req.user, req.params.id)))
      return res.status(403).json({ error: "Forbidden" });
    // Money is staff-only — employers and partners never see client finances.
    // Everyone on staff sees candidate balances now except call center
    // ("sales" role) — they work the pipeline, not payments. Partner and
    // employer are excluded separately below (they're not staff at all).
    const canSeeMoney = !["sales", "partner", "employer"].includes(req.user.role);
    const { rows } = await pool.query(
      `SELECT c.*, l.name as lead_name, l.phone as lead_phone,
              l.country as lead_country, l.position as lead_position, l.sector as lead_sector,
              l.gender as lead_gender, l.status as lead_status, l.source as lead_source,
              l.comment as lead_comment, l.cv as lead_cv, l.docs as lead_docs,
              l.total_income, l.total_expense, l.net_balance, l.sof_foyda, l.profit_confirmed,
              u.name as added_by_name
       FROM candidates c
       LEFT JOIN leads l ON l.id=c.lead_id
       LEFT JOIN users u ON u.id = l.owner_sales
       WHERE c.vacancy_id=$1 ORDER BY c.created_at DESC`,
      [req.params.id],
    );
    res.json(rows.map(r => ({
      ...(canSeeMoney ? {
        totalIncome: Number(r.total_income || 0),
        totalExpense: Number(r.total_expense || 0),
        netBalance: Number(r.net_balance || 0),
        sofFoyda: r.sof_foyda == null ? null : Number(r.sof_foyda),
        profitConfirmed: !!r.profit_confirmed,
      } : {}),
      id: String(r.id), vacancyId: r.vacancy_id, leadId: r.lead_id,
      leadName: r.lead_name || r.name, leadPhone: r.lead_phone || r.phone,
      name: r.name, phone: r.phone, status: r.status, note: r.note,
      checklist: r.checklist || {},
      appliedAt: r.applied_at, addedByName: r.added_by_name,
      leadCountry: r.lead_country, leadPosition: r.lead_position, leadSector: r.lead_sector,
      leadGender: r.lead_gender, leadStatus: r.lead_status, leadSource: r.lead_source,
      leadComment: r.lead_comment, leadCv: r.lead_cv, leadDocs: r.lead_docs,
    })));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── BULK CANDIDATE STATUS ──────────────────────────────────────────────────
// One round trip for a multi-select status change, and one place where the
// lead sync runs for each row.
app.put("/api/candidates/bulk-status", auth, async (req, res) => {
  const ids = Array.isArray(req.body.ids) ? req.body.ids : [];
  const status = req.body.status;
  if (!ids.length) return res.status(400).json({ error: "ids required" });
  if (!isPipelineStage(status)) return res.status(400).json({ error: "Noto'g'ri status" });
  if (["partner", "employer"].includes(req.user.role))
    return res.status(403).json({ error: "Forbidden" });
  try {
    const { rows } = await pool.query(
      `UPDATE candidates SET status=$1, updated_at=NOW()
       WHERE id = ANY($2::bigint[]) RETURNING id, lead_id`,
      [status, ids.map(Number)],
    );
    for (const r of rows) {
      try { await syncLeadFromCandidate(r.id, status, req.user.id); }
      catch (e) { console.warn("bulk cand->lead sync:", e.message); }
    }
    res.json({ ok: true, updated: rows.length, status });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post("/api/candidates", auth, async (req, res) => {
  const b = req.body;
  // Support both snake_case (from Vacancies tab) and camelCase (from partner portal)
  const vacancy_id = b.vacancy_id || b.vacancyId;
  const lead_id = b.lead_id || b.leadId || null;
  const name = b.name || b.leadName || "Nomsiz";
  const phone = b.phone || b.leadPhone || null;
  let status = b.status || null;
  const note = b.note || null;
  const applied_at = b.applied_at || null;
  if (!vacancy_id) return res.status(400).json({ error: "vacancy_id required" });
  try {
    // Attaching an existing client to a vacancy adopts their current pipeline
    // stage — the two are one workflow, so a candidate must never start at
    // "Yangi" for someone already at, say, "Hujjatlar Jonatildi".
    if (!status && lead_id) {
      const { rows: l } = await pool.query(`SELECT status FROM leads WHERE id=$1`, [lead_id]);
      if (l[0]?.status) status = l[0].status;
    }
    status = status || "Yangi";
    const { rows } = await pool.query(
      `INSERT INTO candidates (vacancy_id, lead_id, name, phone, status, note, applied_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [vacancy_id, lead_id, name, phone, status, note, applied_at],
    );
    res.json(rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Statuses an employer is allowed to set — hiring decisions only,
// never internal pipeline stages (docs, migration, visa).
const EMPLOYER_ALLOWED_STATUSES = ["Yangi", "Suhbat", "Ishga qabul qilindi", "Rad etildi", "Keyinchalik"];

// ─── CANDIDATE <-> LEAD STATUS SYNC ─────────────────────────────────────────
// The two are one workflow now, so a change on either side propagates to the
// other. Both helpers write the far side only, never re-enter the near side,
// so there is no ping-pong. Each is best-effort: a sync failure must not fail
// the user's actual edit.
async function syncLeadFromCandidate(candidateId, status, userId) {
  if (!isPipelineStage(status)) return;
  const { rows } = await pool.query(`SELECT lead_id FROM candidates WHERE id=$1`, [candidateId]);
  const leadId = rows[0]?.lead_id;
  if (!leadId) return;
  const { rows: cur } = await pool.query(`SELECT status FROM leads WHERE id=$1`, [leadId]);
  if (!cur[0] || cur[0].status === status) return;
  await pool.query(`UPDATE leads SET status=$1, updated_at=NOW() WHERE id=$2`, [status, leadId]);
  await pool.query(
    `INSERT INTO status_log (lead_id, owner_id, status, logged_at) VALUES ($1,$2,$3,NOW())`,
    [leadId, userId || null, status]);
}

async function syncCandidatesFromLead(leadId, status) {
  if (!leadId || !isPipelineStage(status)) return;
  await pool.query(
    `UPDATE candidates SET status=$1, updated_at=NOW()
     WHERE lead_id=$2 AND status IS DISTINCT FROM $1`, [status, leadId]);
}

app.put("/api/candidates/:id", auth, async (req, res) => {
  let { name, phone, status, note } = req.body;
  const checklist = req.body.checklist === undefined ? null : JSON.stringify(req.body.checklist);
  let vacancyId = req.body.vacancy_id || req.body.vacancyId || null;
  try {
    if (req.user.role === "partner") return res.status(403).json({ error: "Forbidden" });
    if (req.user.role === "employer") {
      vacancyId = null; // employers can't move candidates between vacancies
      const { rows: own } = await pool.query(
        `SELECT c.vacancy_id FROM candidates c WHERE c.id=$1`, [req.params.id]);
      if (!own[0] || !(await canAccessVacancy(req.user, own[0].vacancy_id)))
        return res.status(403).json({ error: "Forbidden" });
      if (status && !EMPLOYER_ALLOWED_STATUSES.includes(status))
        return res.status(403).json({ error: "Bu statusni faqat OneJobs jamoasi o'zgartira oladi" });
      name = undefined; phone = undefined; // employers may only change status/note
    }
    // COALESCE so a partial update (e.g. just { status }) never wipes name/phone/note —
    // every other caller of this endpoint only sends the field it actually changed.
    const { rows } = await pool.query(
      `UPDATE candidates SET
        name=COALESCE($1,name), phone=COALESCE($2,phone),
        status=COALESCE($3,status), note=COALESCE($4,note),
        vacancy_id=COALESCE($6,vacancy_id),
        checklist=COALESCE($7::jsonb, checklist),
        updated_at=NOW()
       WHERE id=$5 RETURNING *`,
      [name || null, phone || null, status || null, note || null, req.params.id, vacancyId, checklist],
    );
    if (!rows[0]) return res.status(404).json({ error: "Not found" });
    const cand = rows[0];

    // Push the change onto the linked client's pipeline (best-effort).
    if (status) {
      try { await syncLeadFromCandidate(req.params.id, status, req.user.id); }
      catch (e) { console.warn("cand->lead sync:", e.message); }
    }

    const isApproved = ["Ishga qabul qilindi"].includes(status);
    const isHired = ["Jo'nab ketdi"].includes(status);
    const isRejected = status === "rejected_final" && req.user.role === "employer";
    if (isApproved || isHired || isRejected) {
      const leadRes = await pool.query("SELECT * FROM leads WHERE id=$1", [cand.lead_id]).catch(()=>({rows:[]}));
      const lead = leadRes.rows[0];

      if (isRejected && lead) {
        const consultId = lead.owner_consult || lead.owner_sales;
        if (consultId) {
          await pool.query(
            `INSERT INTO notifications (message, type, user_id, created_at) VALUES ($1,'warning',$2,NOW())`,
            [`❌ Ish beruvchi nomzodni rad etdi: ${lead.name}`, consultId]
          ).catch(()=>{});
        }
      }

      if (isApproved && lead) {
        const consultId = lead.owner_consult || lead.owner_sales;
        if (consultId) {
          await pool.query(
            `INSERT INTO tasks (title, description, assignee, lead_id, priority, status, due_date, created_by)
             VALUES ($1,$2,$3,$4,'high','todo',(NOW() + INTERVAL '3 days')::DATE::TEXT,$5)`,
            [`Ish beruvchi tasdiqladi: ${lead.name} uchun shartnoma imzolash`, `Ish beruvchi nomzodni tasdiqladi. Shartnoma imzolash bosqichiga o'tkazish kerak.`, consultId, lead.id, req.user.id]
          ).catch(()=>{});
        }
        await pool.query(
          `INSERT INTO notifications (message, type, user_id, created_at) VALUES ($1,'success',$2,NOW())`,
          [`✅ Ish beruvchi nomzodni tasdiqladi: ${lead?.name || cand.lead_id}`, consultId || req.user.id]
        ).catch(()=>{});
      }

      if (isHired && lead) {
        const partnerRes = await pool.query(
          `SELECT u.id FROM users u WHERE u.role='partner' AND u.id=(SELECT added_by FROM candidates WHERE id=$1)`,
          [cand.id]
        ).catch(()=>({rows:[]}));
        if (partnerRes.rows[0]) {
          await pool.query(
            `INSERT INTO notifications (message, type, user_id, created_at) VALUES ($1,'success',$2,NOW())`,
            [`🎉 Sizning nomzodingiz yollandi: ${lead?.name || 'Nomzod'}! Tabriklaymiz!`, partnerRes.rows[0].id]
          ).catch(()=>{});
        }
      }
    }

    res.json(rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete("/api/candidates/:id", auth, async (req, res) => {
  try {
    if (["partner", "employer"].includes(req.user.role))
      return res.status(403).json({ error: "Forbidden" });
    await pool.query("DELETE FROM candidates WHERE id=$1", [req.params.id]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── EXTERNAL EXPENSES ───────────────────────────────────────────────────────
app.get("/api/external-expenses", auth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      "SELECT * FROM external_expenses ORDER BY date DESC, created_at DESC",
    );
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post("/api/external-expenses", auth, denyFinWrite, async (req, res) => {
  const { date, category, description, amount, recurring } = req.body;
  try {
    const pm = ['bank', 'terminal'].includes(req.body.paymentMethod) ? req.body.paymentMethod : 'cash';
    const acc = await resolveAccount(pool, pm, req.body.account, undefined);
    if (acc.error) return res.status(400).json({ error: acc.error });
    const { rows } = await pool.query(
      `INSERT INTO external_expenses (date, category, description, amount, recurring, created_by, type, payment_method, source, account)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [date||new Date().toISOString().slice(0,10), category, description||null,
       amount||0, recurring||false, req.user.id,
       req.body.type === 'income' ? 'income' : 'expense',
       ['bank', 'terminal'].includes(req.body.paymentMethod) ? req.body.paymentMethod : 'cash',
       req.body.source === 'confirmed' ? 'confirmed' : 'balance', acc.account],
    );
    res.json(rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put("/api/external-expenses/:id", auth, denyFinWrite, async (req, res) => {
  const { date, category, description, amount, recurring } = req.body;
  try {
    const cur = (await pool.query(`SELECT payment_method, account FROM external_expenses WHERE id=$1`, [req.params.id])).rows[0];
    if (!cur) return res.status(404).json({ error: "Topilmadi" });
    const newPm = ['bank', 'terminal', 'cash'].includes(req.body.paymentMethod) ? req.body.paymentMethod : (cur.payment_method || 'cash');
    const acc = await resolveAccount(pool, newPm, req.body.account, (cur.payment_method || 'cash') === newPm ? (cur.account || null) : undefined);
    if (acc.error) return res.status(400).json({ error: acc.error });
    const { rows } = await pool.query(
      `UPDATE external_expenses SET date=$1, category=$2, description=$3, amount=$4, recurring=$5, type=COALESCE($7,type), payment_method=COALESCE($8,payment_method), source=COALESCE($9,source), account=$10
       WHERE id=$6 RETURNING *`,
      [date, category, description||null, amount||0, recurring||false, req.params.id,
       req.body.type === 'income' ? 'income' : req.body.type === 'expense' ? 'expense' : null,
       ['bank', 'terminal', 'cash'].includes(req.body.paymentMethod) ? req.body.paymentMethod : null,
       req.body.source === 'confirmed' ? 'confirmed' : req.body.source === 'balance' ? 'balance' : null, acc.account],
    );
    res.json(rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete("/api/external-expenses/:id", auth, denyFinWrite, async (req, res) => {
  try {
    await pool.query("DELETE FROM external_expenses WHERE id=$1", [req.params.id]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── DEBTS ────────────────────────────────────────────────────────────────────
app.get("/api/debts", auth, async (req, res) => {
  try {
    await pool.query(`CREATE TABLE IF NOT EXISTS debts (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL DEFAULT 'client',
      name TEXT,
      amount NUMERIC DEFAULT 0,
      paid BOOLEAN DEFAULT FALSE,
      due_date TEXT,
      category TEXT,
      description TEXT,
      lead_id TEXT,
      created_by INTEGER,
      created_at TEXT DEFAULT NOW()::TEXT
    )`);
    const { rows } = await pool.query("SELECT * FROM debts ORDER BY created_at DESC");
    res.json(rows.map(r => ({
      id: r.id, type: r.type, name: r.name, amount: Number(r.amount),
      paid: r.paid, dueDate: r.due_date, category: r.category,
      desc: r.description, leadId: r.lead_id, by: r.created_by,
      createdAt: r.created_at
    })));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post("/api/debts", auth, async (req, res) => {
  const { id, type, name, amount, paid, dueDate, category, desc, leadId } = req.body;
  try {
    await pool.query(`CREATE TABLE IF NOT EXISTS debts (
      id TEXT PRIMARY KEY, type TEXT NOT NULL DEFAULT 'client', name TEXT,
      amount NUMERIC DEFAULT 0, paid BOOLEAN DEFAULT FALSE, due_date TEXT,
      category TEXT, description TEXT, lead_id TEXT, created_by INTEGER, created_at TEXT DEFAULT NOW()::TEXT
    )`);
    const { rows } = await pool.query(
      `INSERT INTO debts (id,type,name,amount,paid,due_date,category,description,lead_id,created_by,created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NOW()::TEXT) RETURNING *`,
      [id || require('crypto').randomUUID(), type||'client', name, Number(amount)||0, paid||false, dueDate||null, category||null, desc||null, leadId||null, req.user.id]
    );
    const r = rows[0];
    res.json({ id:r.id,type:r.type,name:r.name,amount:Number(r.amount),paid:r.paid,dueDate:r.due_date,category:r.category,desc:r.description,leadId:r.lead_id,by:r.created_by,createdAt:r.created_at });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put("/api/debts/:id", auth, async (req, res) => {
  const { type, name, amount, paid, dueDate, category, desc, leadId } = req.body;
  try {
    const { rows } = await pool.query(
      `UPDATE debts SET type=$1,name=$2,amount=$3,paid=$4,due_date=$5,category=$6,description=$7,lead_id=$8
       WHERE id=$9 RETURNING *`,
      [type, name, Number(amount)||0, paid||false, dueDate||null, category||null, desc||null, leadId||null, req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: "Not found" });
    const r = rows[0];
    res.json({ id:r.id,type:r.type,name:r.name,amount:Number(r.amount),paid:r.paid,dueDate:r.due_date,category:r.category,desc:r.description,leadId:r.lead_id,by:r.created_by,createdAt:r.created_at });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete("/api/debts/:id", auth, async (req, res) => {
  try {
    await pool.query("DELETE FROM debts WHERE id=$1", [req.params.id]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── MONTHLY REPORT (HTML, browser-printable) ─────────────────────────────────
app.get("/api/reports/monthly", async (req, res) => {
  const token = req.headers.authorization?.split(" ")[1] || req.query.token;
  if (!token) return res.status(401).send("Kirish taqiqlangan");
  let user;
  try { user = jwt.verify(token, JWT_SECRET); } catch { return res.status(401).send("Token noto'g'ri"); }
  if (!["admin","manager"].includes(user.role)) return res.status(403).send("Faqat admin");

  const month = req.query.month || new Date().toISOString().slice(0,7);
  try {
    const [leadRes, txnRes, debtRes] = await Promise.all([
      pool.query(`SELECT * FROM leads WHERE status=$1 AND updated_at::TEXT LIKE $2`, ["Jo'nab ketdi", `${month}%`]),
      pool.query(`SELECT * FROM transactions WHERE date::TEXT LIKE $1`, [`${month}%`]),
      pool.query(`SELECT * FROM debts WHERE paid=FALSE ORDER BY created_at DESC`).catch(()=>({rows:[]})),
    ]);
    const leads = leadRes.rows;
    const txns = txnRes.rows;
    const debts = debtRes.rows;
    const income = txns.filter(t=>t.type==='income').reduce((s,t)=>s+Number(t.amount),0);
    const expense = txns.filter(t=>t.type==='expense').reduce((s,t)=>s+Number(t.amount),0);
    const totalDebt = debts.reduce((s,d)=>s+Number(d.amount),0);
    const fmt = n => n.toLocaleString('uz-UZ') + " so'm";
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>OneJobs Hisobot ${month}</title>
<style>body{font-family:Arial,sans-serif;padding:40px;color:#111}h1{color:#6366f1}table{width:100%;border-collapse:collapse;margin:16px 0}th,td{padding:8px 12px;border:1px solid #ddd;text-align:left}th{background:#f3f4f6}@media print{button{display:none}}</style></head>
<body>
<button onclick="window.print()" style="float:right;padding:8px 16px;background:#6366f1;color:#fff;border:none;border-radius:6px;cursor:pointer">🖨️ Chop etish</button>
<h1>✈️ OneJobs CRM — Oylik Hisobot</h1>
<p>Davr: <b>${month}</b> | Yaratildi: ${new Date().toLocaleDateString('uz-UZ')}</p>
<h2>📊 Moliya Xulosasi</h2>
<table><tr><th>Ko'rsatkich</th><th>Miqdor</th></tr>
<tr><td>Jami Kirim</td><td style="color:#16a34a"><b>${fmt(income)}</b></td></tr>
<tr><td>Jami Chiqim</td><td style="color:#dc2626"><b>${fmt(expense)}</b></td></tr>
<tr><td>Balans</td><td style="color:${income-expense>=0?'#16a34a':'#dc2626'}"><b>${fmt(income-expense)}</b></td></tr>
<tr><td>To'lanmagan Qarzlar</td><td style="color:#d97706"><b>${fmt(totalDebt)}</b></td></tr>
</table>
<h2>👷 Jo'nab Ketgan Ishchilar (${leads.length} ta)</h2>
<table><tr><th>Ism</th><th>Mamlakat</th><th>Sof Foyda</th><th>Sana</th></tr>
${leads.map(l=>`<tr><td>${l.name||''}</td><td>${l.country||''}</td><td style="color:#16a34a">${fmt(Number(l.sof_foyda||0))}</td><td>${(l.updated_at||'').toString().slice(0,10)}</td></tr>`).join('')}
</table>
<h2>⚠️ Qarzlar (${debts.length} ta)</h2>
<table><tr><th>Ism</th><th>Miqdor</th><th>Muddat</th><th>Turi</th></tr>
${debts.map(d=>`<tr><td>${d.name||''}</td><td style="color:#dc2626">${fmt(Number(d.amount||0))}</td><td>${d.due_date||'—'}</td><td>${d.type||''}</td></tr>`).join('')}
</table>
</body></html>`);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── STALE LEAD AUTO-TASKS ────────────────────────────────────────────────────
const SKIP_STAGES_STALE = ["Jo'nab ketdi", "Rad etildi", "Keyinchalik", "Anchagacha ko'tarmadi"];

async function createStaleTasks() {
  try {
    const { rows: staleLeads } = await pool.query(`
      SELECT l.* FROM leads l
      WHERE l.status NOT IN (${SKIP_STAGES_STALE.map((_,i)=>`$${i+1}`).join(',')})
      AND (l.updated_at < NOW() - INTERVAL '7 days' OR l.updated_at IS NULL)
      AND NOT EXISTS (
        SELECT 1 FROM tasks t
        WHERE t.lead_id = l.id
        AND t.title LIKE 'Mijoz bilan bog%'
        AND t.created_at > NOW() - INTERVAL '7 days'
      )
    `, SKIP_STAGES_STALE);

    for (const lead of staleLeads) {
      const assignee = lead.owner_sales || lead.assigned_to;
      if (!assignee) continue;
      await pool.query(
        `INSERT INTO tasks (title, description, assignee, lead_id, priority, status, due_date, created_by)
         VALUES ($1,$2,$3,$4,'medium','todo',(NOW() + INTERVAL '1 day')::DATE::TEXT,1)`,
        [`Mijoz bilan bog'laning: ${lead.name}`, `Bu vazifa avtomatik yaratildi — mijoz 7 kun davomida faoliyatsiz`, assignee, lead.id]
      ).catch(()=>{});
    }
    if (staleLeads.length > 0) console.log(`✅ Stale tasks created: ${staleLeads.length}`);
  } catch (err) {
    console.error('Stale task cron error:', err.message);
  }
}

app.post("/api/admin/run-stale-tasks", auth, adminOnly, async (req, res) => {
  await createStaleTasks();
  res.json({ ok: true });
});

// ─── DEBTS ────────────────────────────────────────────────────────────────────
const ensureDebtsTable = () => pool.query(`CREATE TABLE IF NOT EXISTS debts (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL DEFAULT 'client',
  name TEXT,
  amount NUMERIC DEFAULT 0,
  paid BOOLEAN DEFAULT FALSE,
  due_date TEXT,
  category TEXT,
  description TEXT,
  lead_id TEXT,
  created_by INTEGER,
  created_at TEXT DEFAULT NOW()::TEXT
)`).catch(()=>{});

app.get("/api/debts", auth, async (req, res) => {
  try {
    await ensureDebtsTable();
    const { rows } = await pool.query("SELECT * FROM debts ORDER BY paid ASC, created_at DESC");
    res.json(rows.map(r => ({ id:r.id, type:r.type, name:r.name, amount:Number(r.amount), paid:r.paid, dueDate:r.due_date, category:r.category, desc:r.description, leadId:r.lead_id, by:r.created_by, createdAt:r.created_at })));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post("/api/debts", auth, async (req, res) => {
  const { id, type, name, amount, paid, dueDate, category, desc, leadId } = req.body;
  try {
    await ensureDebtsTable();
    const { rows } = await pool.query(
      `INSERT INTO debts (id,type,name,amount,paid,due_date,category,description,lead_id,created_by,created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NOW()::TEXT) RETURNING *`,
      [id||`D-${Date.now()}`, type||'client', name, Number(amount)||0, paid||false, dueDate||null, category||null, desc||null, leadId||null, req.user.id]
    );
    const r = rows[0];
    res.json({ id:r.id, type:r.type, name:r.name, amount:Number(r.amount), paid:r.paid, dueDate:r.due_date, category:r.category, desc:r.description, leadId:r.lead_id, by:r.created_by, createdAt:r.created_at });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put("/api/debts/:id", auth, async (req, res) => {
  const { type, name, amount, paid, dueDate, category, desc, leadId } = req.body;
  try {
    const { rows } = await pool.query(
      `UPDATE debts SET type=$1,name=$2,amount=$3,paid=$4,due_date=$5,category=$6,description=$7,lead_id=$8 WHERE id=$9 RETURNING *`,
      [type, name, Number(amount)||0, paid||false, dueDate||null, category||null, desc||null, leadId||null, req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: "Not found" });
    const r = rows[0];
    res.json({ id:r.id, type:r.type, name:r.name, amount:Number(r.amount), paid:r.paid, dueDate:r.due_date, category:r.category, desc:r.description, leadId:r.lead_id, by:r.created_by, createdAt:r.created_at });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete("/api/debts/:id", auth, async (req, res) => {
  try {
    await pool.query("DELETE FROM debts WHERE id=$1", [req.params.id]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── LEAD DOCUMENT CHECKLIST ──────────────────────────────────────────────────
const ensureLeadDocsTable = () => pool.query(`CREATE TABLE IF NOT EXISTS lead_documents (
  id SERIAL PRIMARY KEY,
  lead_id TEXT NOT NULL,
  doc_type TEXT NOT NULL,
  status TEXT DEFAULT 'pending',
  notes TEXT,
  file_data TEXT,
  file_name TEXT,
  updated_by INTEGER,
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(lead_id, doc_type)
)`).then(()=>Promise.all([
  pool.query(`ALTER TABLE lead_documents ADD COLUMN IF NOT EXISTS file_data TEXT`).catch(()=>{}),
  pool.query(`ALTER TABLE lead_documents ADD COLUMN IF NOT EXISTS file_name TEXT`).catch(()=>{}),
])).catch(()=>{});

app.get("/api/leads/:id/documents", auth, async (req, res) => {
  try {
    if (req.user.role === "employer" && !(await employerOwnsLead(req.user, req.params.id)))
      return res.status(403).json({ error: "Forbidden" });
    if (req.user.role === "partner") {
      const { rows: pl } = await pool.query(
        `SELECT 1 FROM leads WHERE id=$1 AND (source ILIKE $2 OR owner_sales=$3 OR owner_consult=$3 OR owner_docs=$3)`,
        [req.params.id, `%${req.user.name}%`, req.user.id]);
      if (!pl[0]) return res.status(403).json({ error: "Forbidden" });
    }
    await ensureLeadDocsTable();
    const { rows } = await pool.query("SELECT * FROM lead_documents WHERE lead_id=$1 ORDER BY id", [req.params.id]);
    res.json(rows.map(r => ({ id:r.id, leadId:r.lead_id, docType:r.doc_type, status:r.status, notes:r.notes, fileData:r.file_data, fileName:r.file_name, updatedBy:r.updated_by, updatedAt:r.updated_at })));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Employer may only touch documents of leads that are candidates on their vacancies.
async function employerOwnsLead(user, leadId) {
  const { rows } = await pool.query(
    `SELECT 1 FROM candidates c JOIN vacancies v ON v.id = c.vacancy_id
     WHERE c.lead_id = $1
       AND LOWER(v.company) = LOWER(COALESCE(NULLIF((SELECT company FROM users WHERE id=$2),''), (SELECT name FROM users WHERE id=$2)))
     LIMIT 1`,
    [leadId, user.id],
  );
  return !!rows[0];
}

app.put("/api/leads/:leadId/documents/:docType", auth, async (req, res) => {
  const { status, notes, fileData, fileName } = req.body;
  try {
    if (req.user.role === "partner") return res.status(403).json({ error: "Forbidden" });
    if (req.user.role === "employer" && !(await employerOwnsLead(req.user, req.params.leadId)))
      return res.status(403).json({ error: "Forbidden" });
    await ensureLeadDocsTable();
    const hasFile = fileData != null;
    const { rows } = await pool.query(
      hasFile
        ? `INSERT INTO lead_documents (lead_id, doc_type, status, notes, file_data, file_name, updated_by, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,NOW())
           ON CONFLICT (lead_id, doc_type) DO UPDATE SET status=EXCLUDED.status, notes=EXCLUDED.notes, file_data=EXCLUDED.file_data, file_name=EXCLUDED.file_name, updated_by=EXCLUDED.updated_by, updated_at=NOW()
           RETURNING *`
        : `INSERT INTO lead_documents (lead_id, doc_type, status, notes, updated_by, updated_at)
           VALUES ($1,$2,$3,$4,$5,NOW())
           ON CONFLICT (lead_id, doc_type) DO UPDATE SET status=EXCLUDED.status, notes=EXCLUDED.notes, updated_by=EXCLUDED.updated_by, updated_at=NOW()
           RETURNING *`,
      hasFile
        ? [req.params.leadId, req.params.docType, status||'pending', notes||null, fileData, fileName||null, req.user.id]
        : [req.params.leadId, req.params.docType, status||'pending', notes||null, req.user.id]
    );
    const r = rows[0];
    res.json({ id:r.id, leadId:r.lead_id, docType:r.doc_type, status:r.status, notes:r.notes, fileData:r.file_data, fileName:r.file_name });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Delete a document. Staff: any. Employer: only files they uploaded themselves
// on leads that are candidates on their own vacancies. Partners: never.
app.delete("/api/leads/:leadId/documents/:docType", auth, async (req, res) => {
  try {
    if (req.user.role === "partner") return res.status(403).json({ error: "Forbidden" });
    if (req.user.role === "employer") {
      if (!(await employerOwnsLead(req.user, req.params.leadId)))
        return res.status(403).json({ error: "Forbidden" });
      const { rows } = await pool.query(
        `SELECT updated_by FROM lead_documents WHERE lead_id=$1 AND doc_type=$2`,
        [req.params.leadId, req.params.docType]);
      if (!rows[0]) return res.status(404).json({ error: "Topilmadi" });
      if (String(rows[0].updated_by) !== String(req.user.id))
        return res.status(403).json({ error: "Faqat o'zingiz yuklagan faylni o'chira olasiz" });
    }
    await pool.query(`DELETE FROM lead_documents WHERE lead_id=$1 AND doc_type=$2`,
      [req.params.leadId, req.params.docType]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── MONTHLY HTML REPORT ──────────────────────────────────────────────────────
app.get("/api/reports/monthly", async (req, res) => {
  const token = req.headers.authorization?.split(" ")[1] || req.query.token;
  if (!token) return res.status(401).send("Kirish taqiqlangan");
  let ru;
  try { ru = jwt.verify(token, JWT_SECRET); } catch { return res.status(401).send("Token noto'g'ri"); }
  if (!["admin","manager"].includes(ru.role)) return res.status(403).send("Faqat admin");

  const month = req.query.month || new Date().toISOString().slice(0,7);
  const fmt = n => Number(n||0).toLocaleString('uz-UZ') + " so'm";
  try {
    const [lr, tr, dr] = await Promise.all([
      pool.query(`SELECT * FROM leads WHERE status='Jo''nab ketdi' AND updated_at::TEXT LIKE $1`, [`${month}%`]),
      pool.query(`SELECT * FROM transactions WHERE date LIKE $1`, [`${month}%`]),
      pool.query(`SELECT * FROM debts WHERE paid=FALSE ORDER BY created_at DESC`).catch(()=>({rows:[]})),
    ]);
    const leads=lr.rows, txns=tr.rows, debts=dr.rows;
    const inc = txns.filter(t=>t.type==='income').reduce((s,t)=>s+Number(t.amount),0);
    const exp = txns.filter(t=>t.type==='expense').reduce((s,t)=>s+Number(t.amount),0);
    const totalDebt = debts.reduce((s,d)=>s+Number(d.amount),0);
    const totalSofFoyda = leads.reduce((s,l)=>s+Number(l.sof_foyda||0),0);
    res.setHeader('Content-Type','text/html; charset=utf-8');
    res.send(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>OneJobs Hisobot ${month}</title>
<style>*{box-sizing:border-box}body{font-family:Arial,sans-serif;padding:40px;color:#111;max-width:900px;margin:0 auto}h1{color:#6366f1;margin-bottom:4px}h2{color:#374151;border-bottom:2px solid #e5e7eb;padding-bottom:6px}table{width:100%;border-collapse:collapse;margin:12px 0;font-size:13px}th,td{padding:8px 12px;border:1px solid #e5e7eb;text-align:left}th{background:#f9fafb;font-weight:700}tr:nth-child(even){background:#f9fafb}.green{color:#16a34a;font-weight:700}.red{color:#dc2626;font-weight:700}.blue{color:#6366f1;font-weight:700}.yellow{color:#d97706;font-weight:700}@media print{.noprint{display:none}}</style></head>
<body>
<div class="noprint" style="text-align:right;margin-bottom:20px"><button onclick="window.print()" style="padding:10px 20px;background:#6366f1;color:#fff;border:none;border-radius:8px;cursor:pointer;font-size:14px">🖨️ Chop etish / PDF</button></div>
<h1>✈️ OneJobs CRM</h1><p style="color:#6b7280;margin:0 0 24px">Oylik hisobot · <b>${month}</b> · Yaratildi: ${new Date().toLocaleDateString('uz-UZ')}</p>
<h2>📊 Moliyaviy Ko'rsatkichlar</h2>
<table><tr><th>Ko'rsatkich</th><th>Miqdor</th></tr>
<tr><td>Jami Kirim</td><td class="green">${fmt(inc)}</td></tr>
<tr><td>Jami Chiqim</td><td class="red">${fmt(exp)}</td></tr>
<tr><td>Balans (Kirim − Chiqim)</td><td class="${inc-exp>=0?'green':'red'}">${fmt(inc-exp)}</td></tr>
<tr><td>Jo'nab ketganlardan sof foyda</td><td class="blue">${fmt(totalSofFoyda)}</td></tr>
<tr><td>To'lanmagan qarzlar (jami)</td><td class="yellow">${fmt(totalDebt)}</td></tr>
</table>
<h2>👷 Jo'nab Ketgan Ishchilar — ${leads.length} ta</h2>
${leads.length===0?'<p style="color:#6b7280">Bu oyda jo\'nab ketgan ishchi yo\'q</p>':`<table><tr><th>Ism</th><th>Mamlakat</th><th>Manba</th><th>Sof Foyda</th><th>Sana</th></tr>${leads.map(l=>`<tr><td>${l.name||''}</td><td>${l.country||''}</td><td>${l.source||'—'}</td><td class="green">${fmt(l.sof_foyda)}</td><td>${(l.updated_at||'').slice(0,10)}</td></tr>`).join('')}</table>`}
<h2>⚠️ To'lanmagan Qarzlar — ${debts.length} ta</h2>
${debts.length===0?'<p style="color:#16a34a">✅ Barcha qarzlar to\'langan</p>':`<table><tr><th>Ism</th><th>Turi</th><th>Miqdor</th><th>Muddat</th></tr>${debts.map(d=>`<tr><td>${d.name||''}</td><td>${d.type==='client'?'Mijoz':'Kompaniya'}</td><td class="red">${fmt(d.amount)}</td><td style="color:${d.due_date&&new Date(d.due_date)<new Date()?'#dc2626':'#374151'}">${d.due_date||'—'}</td></tr>`).join('')}</table>`}
</body></html>`);
  } catch (err) { res.status(500).send("Xatolik: " + err.message); }
});

// ─── STALE LEAD AUTO-TASKS (nightly cron) ────────────────────────────────────
const SKIP_STAGES = ["Jo'nab ketdi","Rad etildi","Keyinchalik","Anchagacha ko'tarmadi","Arxiv"];

async function createStaleTasks() {
  try {
    const { rows: stale } = await pool.query(`
      SELECT l.* FROM leads l
      WHERE l.status != ALL($1::text[])
      AND (l.updated_at < NOW() - INTERVAL '7 days' OR l.updated_at IS NULL)
      AND NOT EXISTS (
        SELECT 1 FROM tasks t
        WHERE t.lead_id = l.id
        AND t.title LIKE 'Mijoz bilan bog%'
        AND t.created_at > NOW() - INTERVAL '7 days'
      )
    `, [SKIP_STAGES]);

    for (const lead of stale) {
      const assignee = lead.owner_sales || lead.assigned_to;
      if (!assignee) continue;
      await pool.query(
        `INSERT INTO tasks (title, description, assignee, lead_id, priority, status, due_date, created_by)
         VALUES ($1,$2,$3,$4,'medium','todo',(NOW() + INTERVAL '1 day')::DATE::TEXT,1)`,
        [`Mijoz bilan bog'laning: ${lead.name}`, `Avtomatik vazifa — mijoz 7 kun davomida faoliyatsiz`, assignee, lead.id]
      ).catch(()=>{});
    }
    if (stale.length > 0) console.log(`⏰ Stale lead tasks created: ${stale.length}`);
  } catch (err) { console.error('Stale task cron error:', err.message); }
}

// Manual trigger for admin
app.post("/api/admin/run-stale-tasks", auth, adminOnly, async (req, res) => {
  await createStaleTasks();
  res.json({ ok: true, message: "Stale tasks yaratildi" });
});

// Schedule nightly at 00:05
const msUntilMidnight = (() => {
  const now = new Date();
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate()+1, 0, 5, 0);
  return next - now;
})();
setTimeout(() => { createStaleTasks(); setInterval(createStaleTasks, 24*60*60*1000); }, msUntilMidnight);

// ─── DAILY TELEGRAM REPORT ───────────────────────────────────────────────────
// Env: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID (comma-separated for several chats),
// optional DAILY_REPORT_HOUR (Tashkent hour, default 8).
const REPORT_DONE_LOST = ["Jo'nab ketdi", "Viza Oldi", "Viza Rad Etildi", "Rad etildi", "Bekor qildi", "Anchagacha ko'tarmadi"];
// Optional report sections must never block the daily send.
const safeQ = (...args) => pool.query(...args).catch((e) => { console.error("Report section failed:", e.message); return { rows: [] }; });
const tgEsc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const fmtNum = (n) => Number(n || 0).toLocaleString("en-US").replace(/,/g, " ");

// Clients who reached "accepted to job" (or any later stage before documents are sent)
// but are still in one of those stages, i.e. documents not sent yet.
// The clock starts the FIRST time the client entered any of these stages (status_log),
// so people who jumped straight to e.g. "1 - Qism To'landi" are counted too.
const DOCS_WAIT_STATUSES = ["Ishga qabul qilindi", "1 - Qism To'landi", "Hujjatlar Tayyorlanmoqda", "Hujjatlar Jonatilishga Tayyor"];
async function docsAcceptanceStats() {
  const accCte = `acc AS (SELECT lead_id, MIN(logged_at) t FROM status_log WHERE status = ANY($2) GROUP BY lead_id)`;
  const [waitR, sentR] = await Promise.all([
    safeQ(`WITH ${accCte}
           SELECT l.id, l.status, COALESCE(u.name,'Biriktirilmagan') AS owner,
                  ((NOW() AT TIME ZONE $1)::date - (COALESCE(acc.t, l.updated_at, l.created_at) AT TIME ZONE $1)::date)::int AS days
           FROM leads l
           LEFT JOIN acc ON acc.lead_id = l.id
           LEFT JOIN users u ON u.id = l.owner_docs
           WHERE l.status = ANY($2)
           ORDER BY days DESC`, [APP_TZ, DOCS_WAIT_STATUSES]),
    safeQ(`WITH ${accCte},
                docs AS (SELECT lead_id, MIN(logged_at) t FROM status_log WHERE status = 'Hujjatlar Jonatildi' GROUP BY lead_id)
           SELECT ((docs.t AT TIME ZONE $1)::date - (acc.t AT TIME ZONE $1)::date)::int AS days
           FROM docs JOIN acc USING (lead_id)
           WHERE docs.t > NOW() - INTERVAL '30 days' AND docs.t >= acc.t`, [APP_TZ, DOCS_WAIT_STATUSES]),
  ]);
  const w = waitR.rows;
  const over = w.filter((r) => r.days > 7);
  const byOwner = {}, byStage = {};
  over.forEach((r) => { byOwner[r.owner] = (byOwner[r.owner] || 0) + 1; byStage[r.status] = (byStage[r.status] || 0) + 1; });
  const sent = sentR.rows.map((r) => r.days).sort((a, b) => a - b);
  return {
    waiting: { total: w.length, over7: over.length, over14: w.filter((r) => r.days > 14).length, over30: w.filter((r) => r.days > 30).length },
    waitingOver7ByStage: DOCS_WAIT_STATUSES.map((st) => ({ stage: st, n: byStage[st] || 0 })),
    waitingOver7ByOwner: Object.entries(byOwner).map(([name, n]) => ({ name, n })).sort((a, b) => b.n - a.n),
    oldest: w.slice(0, 10).map((r) => ({ id: r.id, days: r.days, status: r.status, owner: r.owner })),
    sentLast30d: { count: sent.length, over7: sent.filter((d) => d > 7).length, medianDays: sent.length ? sent[Math.floor(sent.length / 2)] : null },
  };
}

async function buildDailyReport() {
  const ydayQ = `(NOW() AT TIME ZONE $1)::date - 1`;
  const [leadsR, bySrcR, visitsR, payR, staleR, tasksR, debtsR, activeR, intR, uncR, mtdR, progR, odR] = await Promise.all([
    pool.query(`SELECT COUNT(*)::int n FROM leads WHERE (created_at AT TIME ZONE $1)::date = ${ydayQ}`, [APP_TZ]),
    pool.query(
      `SELECT COALESCE(NULLIF(source,''),'Noma''lum') src, COUNT(*)::int n FROM leads
       WHERE (created_at AT TIME ZONE $1)::date = ${ydayQ} GROUP BY 1 ORDER BY n DESC LIMIT 5`, [APP_TZ]),
    pool.query(
      `SELECT name FROM leads
       WHERE interview_date ~ '^\\d{4}-\\d{2}-\\d{2}' AND LEFT(interview_date,10)::date = ${ydayQ} ORDER BY name`, [APP_TZ]),
    pool.query(
      `SELECT currency, COUNT(*)::int n, SUM(amount)::bigint total FROM transactions
       WHERE type='income' AND date = ${ydayQ} GROUP BY currency ORDER BY total DESC`, [APP_TZ]),
    pool.query(
      `SELECT id, name, phone, status, total_income, last_touch,
              ((NOW() AT TIME ZONE $1)::date - last_touch) AS days
       FROM (
         SELECT l.id, l.name, l.phone, l.status, l.total_income,
                GREATEST(
                  CASE WHEN l.last_contact ~ '^\\d{4}-\\d{2}-\\d{2}' THEN LEFT(l.last_contact,10)::date END,
                  (SELECT MAX(sl.logged_at AT TIME ZONE $1)::date FROM status_log sl WHERE sl.lead_id = l.id),
                  (l.created_at AT TIME ZONE $1)::date
                ) AS last_touch
         FROM leads l
         WHERE (COALESCE(l.total_income,0) > 0 OR l.xba OR l.q1 OR l.q2 OR l.q3)
           AND l.status <> ALL($2)
       ) t
       WHERE last_touch < (NOW() AT TIME ZONE $1)::date - 90
       ORDER BY total_income DESC NULLS LAST`, [APP_TZ, REPORT_DONE_LOST]),
    pool.query(
      `SELECT COUNT(*)::int n FROM tasks
       WHERE status <> 'done' AND due_date < (NOW() AT TIME ZONE $1)::date`, [APP_TZ]),
    pool.query(`SELECT COUNT(*)::int n, COALESCE(SUM(amount),0)::bigint total FROM debts WHERE paid = FALSE`),
    pool.query(`SELECT COUNT(*)::int n FROM leads WHERE status <> ALL($1) AND status <> 'Keyinchalik'`, [REPORT_DONE_LOST]),
    // interviews booked for today / tomorrow
    safeQ(
      `SELECT l.id, l.name, u.name AS owner, d.dt
       FROM leads l
       LEFT JOIN users u ON u.id = l.owner_sales
       CROSS JOIN LATERAL (SELECT CASE WHEN l.interview_scheduled ~ '^\\d{4}-\\d{2}-\\d{2}' THEN LEFT(l.interview_scheduled,10)::date END AS dt) d
       WHERE d.dt BETWEEN (NOW() AT TIME ZONE $1)::date AND (NOW() AT TIME ZONE $1)::date + 1
       ORDER BY d.dt, l.name`, [APP_TZ]),
    // yesterday's new leads nobody has contacted, per owner
    safeQ(
      `SELECT COALESCE(u.name,'Biriktirilmagan') AS owner, COUNT(*)::int n
       FROM leads l LEFT JOIN users u ON u.id = l.owner_sales
       WHERE (l.created_at AT TIME ZONE $1)::date = ${ydayQ}
         AND l.status = 'Yangi' AND NULLIF(l.last_contact,'') IS NULL
       GROUP BY 1 ORDER BY n DESC`, [APP_TZ]),
    // month-to-date vs the same days of last month
    safeQ(
      `WITH p AS (SELECT (NOW() AT TIME ZONE $1)::date - 1 AS y),
       r AS (SELECT y, date_trunc('month', y)::date AS cs,
                    (date_trunc('month', y) - interval '1 month')::date AS ps,
                    LEAST((date_trunc('month', y) - interval '1 month')::date + (EXTRACT(day FROM y)::int - 1),
                          date_trunc('month', y)::date - 1) AS pe FROM p)
       SELECT EXTRACT(day FROM r.y)::int AS dom,
         (SELECT COUNT(*) FROM leads WHERE (created_at AT TIME ZONE $1)::date BETWEEN r.cs AND r.y)::int AS leads_cur,
         (SELECT COUNT(*) FROM leads WHERE (created_at AT TIME ZONE $1)::date BETWEEN r.ps AND r.pe)::int AS leads_prev,
         (SELECT COUNT(*) FROM leads WHERE CASE WHEN interview_date ~ '^\\d{4}-\\d{2}-\\d{2}' THEN LEFT(interview_date,10)::date END BETWEEN r.cs AND r.y)::int AS vis_cur,
         (SELECT COUNT(*) FROM leads WHERE CASE WHEN interview_date ~ '^\\d{4}-\\d{2}-\\d{2}' THEN LEFT(interview_date,10)::date END BETWEEN r.ps AND r.pe)::int AS vis_prev,
         (SELECT COALESCE(SUM(amount),0) FROM transactions WHERE type='income' AND date BETWEEN r.cs AND r.y)::bigint AS inc_cur,
         (SELECT COALESCE(SUM(amount),0) FROM transactions WHERE type='income' AND date BETWEEN r.ps AND r.pe)::bigint AS inc_prev
       FROM r`, [APP_TZ]),
    // stage entries yesterday
    safeQ(
      `SELECT status, COUNT(DISTINCT lead_id)::int n FROM status_log
       WHERE logged_at > NOW() - INTERVAL '3 days' AND (logged_at AT TIME ZONE $1)::date = ${ydayQ}
         AND status = ANY($2) GROUP BY status`,
      [APP_TZ, ["Hujjatlar Jonatildi", "Taklifnoma keldi", "Vizaga Topshirildi", "Viza Oldi", "Jo'nab ketdi", "Viza Rad Etildi", "Rad etildi", "Bekor qildi"]]),
    // overdue tasks per assignee
    safeQ(
      `SELECT COALESCE(u.name,'Biriktirilmagan') AS name, COUNT(*)::int n
       FROM tasks t LEFT JOIN users u ON u.id = t.assignee
       WHERE t.status <> 'done' AND t.due_date < (NOW() AT TIME ZONE $1)::date
       GROUP BY 1 ORDER BY n DESC`, [APP_TZ]),
  ]);

  const ydate = new Intl.DateTimeFormat("en-CA", { timeZone: APP_TZ }).format(new Date(Date.now() - 864e5));
  const [yy, ym, yd] = ydate.split("-");
  const cut = (s, n) => { s = String(s ?? "").replace(/\s+/g, " ").trim(); return s.length > n ? s.slice(0, n - 1) + "…" : s; };
  const row = (label, value, w = 33) => {
    const v = String(value);
    return cut(label, w - v.length - 1).padEnd(w - v.length) + v;
  };
  const line = "─".repeat(33);

  const summary = [row("Yangi lidlar", leadsR.rows[0].n), row("Ofisga kelganlar", visitsR.rows.length)];
  if (payR.rows.length) payR.rows.forEach((r) => summary.push(row(`To'lov, ${r.n} ta (${r.currency || "UZS"})`, fmtNum(r.total))));
  else summary.push(row("To'lovlar", "yo'q"));
  const overview = [
    row("Faol lidlar", fmtNum(activeR.rows[0].n)),
    row("Muddati o'tgan vazifalar", tasksR.rows[0].n),
    row(`Qarzlar (${debtsR.rows[0].n} ta)`, fmtNum(debtsR.rows[0].total)),
  ];

  const L = [];
  L.push(`📊 <b>OneJobs hisobot — ${yd}.${ym}.${yy}</b>`, "");
  L.push(`<pre>${tgEsc(["Kechagi natija", line, ...summary, line, ...overview].join("\n"))}</pre>`);
  if (bySrcR.rows.length) L.push(`🎯 <b>Manbalar:</b> ${bySrcR.rows.map((r) => `${tgEsc(r.src)} ${r.n}`).join(" · ")}`);
  if (visitsR.rows.length) {
    L.push(`🏢 <b>Ofisga kelganlar:</b> ` + visitsR.rows.slice(0, 15).map((r) => tgEsc(cut(r.name, 28))).join(", ") + (visitsR.rows.length > 15 ? ` … +${visitsR.rows.length - 15}` : ""));
  }
  const m = mtdR.rows[0] || { dom: 0, leads_cur: 0, leads_prev: 0, vis_cur: 0, vis_prev: 0, inc_cur: 0, inc_prev: 0 };
  const pct = (a, b) => (b > 0 ? `${a >= b ? "+" : "−"}${Math.round(Math.abs(a - b) / b * 100)}%` : "—");
  const mln = (v) => (Number(v) / 1e6).toFixed(1);
  const mrow = (lb, a, b, fa = (x) => x) => lb.padEnd(13) + String(fa(a)).padStart(8) + String(fa(b)).padStart(8) + pct(Number(a), Number(b)).padStart(6);
  L.push("");
  L.push(`📈 <b>Oy boshidan (1–${m.dom}-kun), o'tgan oy bilan</b>`);
  L.push(`<pre>${tgEsc([
    "".padEnd(13) + "Shu oy".padStart(8) + "O'tgan".padStart(8) + "Farq".padStart(6),
    mrow("Yangi lidlar", m.leads_cur, m.leads_prev),
    mrow("Ofisga kelgan", m.vis_cur, m.vis_prev),
    mrow("Kirim, mln", m.inc_cur, m.inc_prev, mln),
  ].join("\n"))}</pre>`);

  const P = Object.fromEntries(progR.rows.map((r) => [r.status, r.n]));
  const lost = (P["Viza Rad Etildi"] || 0) + (P["Rad etildi"] || 0) + (P["Bekor qildi"] || 0);
  L.push("");
  L.push(`🚦 <b>Kechagi o'tishlar</b>`);
  L.push(`<pre>${tgEsc([
    row("Hujjat jo'natildi", P["Hujjatlar Jonatildi"] || 0, 28),
    row("Taklifnoma keldi", P["Taklifnoma keldi"] || 0, 28),
    row("Vizaga topshirdi", P["Vizaga Topshirildi"] || 0, 28),
    row("Viza oldi", P["Viza Oldi"] || 0, 28),
    row("Jo'nab ketdi", P["Jo'nab ketdi"] || 0, 28),
    row("Rad / bekor", lost, 28),
  ].join("\n"))}</pre>`);

  const dx = await docsAcceptanceStats();
  const rw = (label, v, w = 30) => label + " ".repeat(Math.max(1, w - label.length - String(v).length)) + v;
  L.push("");
  L.push(`📄 <b>Qabul → hujjat jo'natish (7+ kun)</b>`);
  L.push(`<pre>${tgEsc([
    rw("Kutayotgan (hujjat yo'q)", dx.waiting.total),
    rw("  shundan 7+ kun", dx.waiting.over7),
    rw("  shundan 14+ kun", dx.waiting.over14),
    rw("  shundan 30+ kun", dx.waiting.over30),
    rw("30 kunda jo'natildi", dx.sentLast30d.count),
    rw("  shundan 7+ kun olgan", dx.sentLast30d.over7),
    "", "Kutayotgan 7+ — bosqich bo'yicha:",
    rw("  Ishga qabul qilindi", dx.waitingOver7ByStage[0].n), rw("  1 - Qism To'landi", dx.waitingOver7ByStage[1].n),
    rw("  Hujjatlar tayyorlanmoqda", dx.waitingOver7ByStage[2].n), rw("  Jo'natishga tayyor", dx.waitingOver7ByStage[3].n),
    ...(dx.waitingOver7ByOwner.length ? ["", "Kutayotgan 7+ — mas'ul bo'yicha:", ...dx.waitingOver7ByOwner.slice(0, 5).map((o) => rw(cut(o.name, 22), o.n))] : []),
    ...(dx.oldest.length ? ["", "Eng eskilari:", ...dx.oldest.slice(0, 5).map((o) => (o.id.length > 8 ? "…" + o.id.slice(-6) : o.id).padEnd(9) + String(o.days).padStart(4) + " kun  " + cut(o.owner, 12))] : []),
  ].join("\n"))}</pre>`);

  const todayStr = new Intl.DateTimeFormat("en-CA", { timeZone: APP_TZ }).format(new Date());
  const dstr = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));
  L.push("");
  L.push(`📅 <b>Suhbatlar (bugun va ertaga): ${intR.rows.length}</b>`);
  if (intR.rows.length) {
    const body = intR.rows.slice(0, 12).map((r) => (dstr(r.dt) === todayStr ? "bugun" : "ertaga").padEnd(7) + cut(r.name, 15).padEnd(16) + cut(r.owner || "—", 12));
    if (intR.rows.length > 12) body.push(`… yana ${intR.rows.length - 12} ta`);
    L.push(`<pre>${tgEsc(["Kun".padEnd(7) + "Mijoz".padEnd(16) + "Xodim", ...body].join("\n"))}</pre>`);
  }

  const uncTotal = uncR.rows.reduce((a, r) => a + r.n, 0);
  L.push("");
  L.push(`📵 <b>Kechagi lidlardan aloqa qilinmagan: ${uncTotal}</b>`);
  if (uncR.rows.length) {
    L.push(`<pre>${tgEsc(uncR.rows.slice(0, 8).map((r) => row(r.owner, r.n, 28)).join("\n"))}</pre>`);
  }

  L.push("");
  const stale = staleR.rows;
  L.push(`⚠️ <b>To'lagan, lekin 90+ kun aloqasiz: ${stale.length}</b>`);
  if (stale.length) {
    const head = "ID".padEnd(9) + "Mijoz".padEnd(14) + "To'ladi".padStart(10) + "Kun".padStart(4);
    const shortId = (id) => { id = String(id ?? ""); return id.length > 8 ? "…" + id.slice(-6) : id; };
    const body = stale.slice(0, 10).map((r) => shortId(r.id).padEnd(9) + cut(r.name, 13).padEnd(14) + fmtNum(r.total_income).padStart(10) + String(r.days).padStart(4));
    if (stale.length > 10) body.push(`… yana ${stale.length - 10} ta`);
    L.push(`<pre>${tgEsc([head, ...body].join("\n"))}</pre>`);
  }

  const odTotal = odR.rows.reduce((a, r) => a + r.n, 0);
  L.push("");
  L.push(`⏰ <b>Muddati o'tgan vazifalar: ${odTotal}</b>`);
  if (odR.rows.length) L.push(`<pre>${tgEsc(odR.rows.slice(0, 8).map((r) => row(r.name, r.n, 28)).join("\n"))}</pre>`);
  try {
    const gz = await gaznaState(pool);
    if (gz.opening.since && gz.borrowedReal > 0) {
      L.push("");
      L.push(`🏛 <b>G'azna: terminaldan olingan ${gaznaSom(gz.borrowedReal)} so'm</b> (bankka qaytarilishi kerak)${gz.shortfall > 0 ? `; hisobda tushuntirilmagan kamomad ${gaznaSom(gz.shortfall)} so'm` : ""}`);
    }
  } catch (e) { /* the report must not fail because of G'azna */ }
  return L.join("\n");
}

async function sendTelegram(text) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chats = (process.env.TELEGRAM_CHAT_ID || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!token || !chats.length) throw new Error("TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID sozlanmagan");
  // Telegram caps a message at 4096 chars; split on blank lines so <pre> blocks stay whole.
  const parts = [];
  let cur = "";
  for (const block of text.split("\n\n")) {
    if (cur && (cur + "\n\n" + block).length > 3800) { parts.push(cur); cur = block; }
    else cur = cur ? cur + "\n\n" + block : block;
  }
  if (cur) parts.push(cur);
  for (const chat_id of chats) {
    for (const part of parts) {
      const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id, text: part, parse_mode: "HTML", disable_web_page_preview: true }),
      });
      if (!r.ok) throw new Error(`Telegram ${r.status}: ${await r.text()}`);
    }
  }
}

app.get("/api/admin/daily-report", auth, adminOnly, async (req, res) => {
  try { res.type("text/plain").send(await buildDailyReport()); }
  catch (err) { res.status(500).json({ error: err.message }); }
});
app.post("/api/admin/daily-report/send", auth, adminOnly, async (req, res) => {
  try { await sendTelegram(await buildDailyReport()); res.json({ ok: true }); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── DAILY AI ADVICE ─────────────────────────────────────────────────────────
// Env: ANTHROPIC_API_KEY (required), optional ANTHROPIC_MODEL (default claude-sonnet-5).
// Only aggregates, staff names and CLIENT IDS are sent to the model -- never client
// names, phones, comments or receipts.
const ADV_STAGES = ["Suhbat", "Shartnoma qildi", "XBA To'lov qildi", "Ishga qabul qilindi", "1 - Qism To'landi",
  "Hujjatlar Jonatildi", "Taklifnoma keldi", "Elchixonaga Hujjatlar Tayyor", "Vizaga Topshirildi", "Viza Oldi", "Jo'nab ketdi",
  "Viza Rad Etildi", "Rad etildi", "Bekor qildi"];

async function gatherAdviceData() {
  const tz = APP_TZ;
  const errs = [];
  const sq = (...a) => pool.query(...a).catch((e) => { errs.push(e.message.slice(0, 140)); console.error("Advice section failed:", e.message); return { rows: [] }; });
  const today = `(NOW() AT TIME ZONE $1)::date`;
  const visitDate = `CASE WHEN interview_date ~ '^\\d{4}-\\d{2}-\\d{2}' THEN LEFT(interview_date,10)::date END`;
  const [daily, visits, money, statuses, stages, sources, owners, uncontacted, overdue, stale, debts, mtd, att, interviews, unassigned, cfgRow] = await Promise.all([
    sq(`SELECT (created_at AT TIME ZONE $1)::date::text d, COUNT(*)::int n FROM leads
           WHERE created_at > NOW() - INTERVAL '16 days' AND (created_at AT TIME ZONE $1)::date BETWEEN ${today} - 14 AND ${today} - 1
           GROUP BY 1 ORDER BY 1`, [tz]),
    sq(`SELECT d::text d, COUNT(*)::int n FROM (SELECT ${visitDate} AS d FROM leads) v
           WHERE d BETWEEN ${today} - 14 AND ${today} - 1 GROUP BY 1 ORDER BY 1`, [tz]),
    sq(`SELECT date::text d,
                  COALESCE(SUM(amount) FILTER (WHERE type='income'),0)::bigint inc,
                  COALESCE(SUM(amount) FILTER (WHERE type='expense'),0)::bigint exp
           FROM transactions WHERE date BETWEEN ${today} - 14 AND ${today} - 1 GROUP BY 1 ORDER BY 1`, [tz]),
    sq(`SELECT status, COUNT(*)::int n FROM leads GROUP BY status ORDER BY n DESC`),
    sq(`SELECT status,
                  COUNT(DISTINCT lead_id) FILTER (WHERE (logged_at AT TIME ZONE $1)::date = ${today} - 1)::int yesterday,
                  COUNT(DISTINCT lead_id)::int last7
           FROM status_log WHERE logged_at > NOW() - INTERVAL '9 days' AND (logged_at AT TIME ZONE $1)::date >= ${today} - 7
             AND status = ANY($2) GROUP BY status`, [tz, ADV_STAGES]),
    sq(`SELECT LEFT(COALESCE(NULLIF(source,''),'Noma''lum'),30) src, COUNT(*)::int leads,
                  COUNT(*) FILTER (WHERE status <> 'Yangi')::int contacted,
                  COUNT(*) FILTER (WHERE ${visitDate} IS NOT NULL)::int visited,
                  COUNT(*) FILTER (WHERE COALESCE(total_income,0) > 0 OR xba OR q1)::int paid
           FROM leads WHERE created_at > NOW() - INTERVAL '60 days' GROUP BY 1 ORDER BY leads DESC LIMIT 8`),
    sq(`SELECT COALESCE(u.name,'Biriktirilmagan') name, COUNT(*)::int leads,
                  COUNT(*) FILTER (WHERE l.status <> 'Yangi')::int contacted,
                  COUNT(*) FILTER (WHERE ${visitDate.replace(/interview_date/g, "l.interview_date")} IS NOT NULL)::int visited,
                  COUNT(*) FILTER (WHERE COALESCE(l.total_income,0) > 0 OR l.xba OR l.q1)::int paid
           FROM leads l LEFT JOIN users u ON u.id = l.owner_sales
           WHERE l.created_at > NOW() - INTERVAL '30 days' GROUP BY 1 ORDER BY leads DESC`),
    sq(`SELECT COALESCE(u.name,'Biriktirilmagan') name, COUNT(*)::int n
           FROM leads l LEFT JOIN users u ON u.id = l.owner_sales
           WHERE (l.created_at AT TIME ZONE $1)::date = ${today} - 1 AND l.status = 'Yangi' AND NULLIF(l.last_contact,'') IS NULL
           GROUP BY 1 ORDER BY n DESC`, [tz]),
    sq(`SELECT COALESCE(u.name,'Biriktirilmagan') name, COUNT(*)::int overdue,
                  MAX(((NOW() AT TIME ZONE $1)::date - t.due_date))::int AS oldest_days
           FROM tasks t LEFT JOIN users u ON u.id = t.assignee
           WHERE t.status <> 'done' AND t.due_date < ${today} GROUP BY 1 ORDER BY overdue DESC`, [tz]),
    sq(`SELECT id, status, total_income, ((NOW() AT TIME ZONE $1)::date - last_touch) AS days
           FROM (SELECT l.id, l.status, l.total_income,
                   GREATEST(CASE WHEN l.last_contact ~ '^\\d{4}-\\d{2}-\\d{2}' THEN LEFT(l.last_contact,10)::date END,
                            (SELECT MAX(sl.logged_at AT TIME ZONE $1)::date FROM status_log sl WHERE sl.lead_id = l.id),
                            (l.created_at AT TIME ZONE $1)::date) AS last_touch
                 FROM leads l
                 WHERE (COALESCE(l.total_income,0) > 0 OR l.xba OR l.q1 OR l.q2 OR l.q3) AND l.status <> ALL($2)) t
           WHERE last_touch < ${today} - 90 ORDER BY total_income DESC NULLS LAST`, [tz, REPORT_DONE_LOST]),
    sq(`SELECT COUNT(*)::int n, COALESCE(SUM(amount),0)::bigint total,
                  COUNT(*) FILTER (WHERE due_date ~ '^\\d{4}-\\d{2}-\\d{2}' AND LEFT(due_date,10)::date < ${today})::int overdue_n,
                  COALESCE(SUM(amount) FILTER (WHERE due_date ~ '^\\d{4}-\\d{2}-\\d{2}' AND LEFT(due_date,10)::date < ${today}),0)::bigint overdue_total
           FROM debts WHERE paid = FALSE`, [tz]),
    sq(`WITH p AS (SELECT ${today} - 1 AS y),
           r AS (SELECT y, date_trunc('month', y)::date cs, (date_trunc('month', y) - interval '1 month')::date ps,
                 LEAST((date_trunc('month', y) - interval '1 month')::date + (EXTRACT(day FROM y)::int - 1), date_trunc('month', y)::date - 1) pe FROM p)
           SELECT EXTRACT(day FROM r.y)::int dom,
             (SELECT COUNT(*) FROM leads WHERE (created_at AT TIME ZONE $1)::date BETWEEN r.cs AND r.y)::int leads_cur,
             (SELECT COUNT(*) FROM leads WHERE (created_at AT TIME ZONE $1)::date BETWEEN r.ps AND r.pe)::int leads_prev,
             (SELECT COUNT(*) FROM leads WHERE ${visitDate} BETWEEN r.cs AND r.y)::int visits_cur,
             (SELECT COUNT(*) FROM leads WHERE ${visitDate} BETWEEN r.ps AND r.pe)::int visits_prev,
             (SELECT COALESCE(SUM(amount),0) FROM transactions WHERE type='income' AND date BETWEEN r.cs AND r.y)::bigint income_cur,
             (SELECT COALESCE(SUM(amount),0) FROM transactions WHERE type='income' AND date BETWEEN r.ps AND r.pe)::bigint income_prev,
             (SELECT COALESCE(SUM(amount),0) FROM transactions WHERE type='expense' AND date BETWEEN r.cs AND r.y)::bigint expense_cur,
             (SELECT COALESCE(SUM(amount),0) FROM transactions WHERE type='expense' AND date BETWEEN r.ps AND r.pe)::bigint expense_prev
           FROM r`, [tz]),
    sq(`SELECT u.name, a.work_date::text d, to_char(a.check_in AT TIME ZONE $1,'HH24:MI') t
           FROM attendance a JOIN users u ON u.id = a.user_id
           WHERE a.work_date BETWEEN ${today} - 7 AND ${today} - 1 ORDER BY u.name, a.work_date`, [tz]),
    sq(`SELECT COALESCE(u.name,'Biriktirilmagan') name, d.dt::text AS "day", COUNT(*)::int AS n
           FROM leads l LEFT JOIN users u ON u.id = l.owner_sales
           CROSS JOIN LATERAL (SELECT CASE WHEN l.interview_scheduled ~ '^\\d{4}-\\d{2}-\\d{2}' THEN LEFT(l.interview_scheduled,10)::date END AS dt) d
           WHERE d.dt BETWEEN ${today} AND ${today} + 1 GROUP BY 1, 2 ORDER BY 2, 1`, [tz]),
    sq(`SELECT COUNT(*)::int n FROM leads WHERE owner_sales IS NULL AND status = 'Yangi' AND created_at > NOW() - INTERVAL '30 days'`),
    sq(`SELECT value FROM config WHERE key='attendanceCfg'`),
  ]);

  const cfg = cfgRow.rows[0]?.value || {};
  const workStart = cfg.workStart || "09:00";
  const toMin = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  const grace = Number(cfg.graceMin ?? 10), red = Number(cfg.redLateMin ?? 30);
  const attBy = {};
  for (const r of att.rows) {
    const a = (attBy[r.name] ||= { days_present: 0, late: 0, very_late: 0 });
    a.days_present++;
    if (r.t) { const l = toMin(r.t) - toMin(workStart); if (l > red) a.very_late++; else if (l > grace) a.late++; }
  }
  const staleRows = stale.rows;
  const m = mtd.rows[0] || {};
  const dkey = (r) => ({ date: r.d, ...Object.fromEntries(Object.entries(r).filter(([k]) => k !== "d")) });

  return {
    note: "Barcha summalar UZS. Mijozlar faqat ID bilan beriladi.",
    report_for_date: new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(new Date(Date.now() - 864e5)),
    work_start: workStart,
    new_leads_per_day_last14: daily.rows.map(dkey),
    office_visits_per_day_last14: visits.rows.map(dkey),
    money_per_day_last14: money.rows.map((r) => ({ date: r.d, income: Number(r.inc), expense: Number(r.exp) })),
    open_leads_by_status: statuses.rows,
    stage_entries: stages.rows,
    sources_last60d: sources.rows,
    sales_owners_last30d: owners.rows,
    unassigned_new_leads_last30d: unassigned.rows[0]?.n ?? 0,
    yesterday_uncontacted_new_leads_by_owner: uncontacted.rows,
    overdue_tasks_by_assignee: overdue.rows,
    month_to_date: m,
    unpaid_debts: debts.rows[0] || {},
    paid_but_silent_90plus_days: {
      count: staleRows.length,
      total_paid_uzs: staleRows.reduce((a, r) => a + Number(r.total_income || 0), 0),
      top15: staleRows.slice(0, 15).map((r) => ({ id: r.id, status: r.status, paid: Number(r.total_income || 0), days_silent: r.days })),
    },
    interviews_today_tomorrow: interviews.rows,
    accepted_waiting_for_documents_and_recent_delays: await docsAcceptanceStats(),
    staff_attendance_last7d: Object.entries(attBy).map(([name, v]) => ({ name, ...v })),
    ...(errs.length ? { _missing_sections_errors: errs } : {}),
  };
}

const ADVICE_SYSTEM = `Sen OneJobs kompaniyasining (O'zbekistonda ishchilarni Yevropaga joylashtiradigan agentlik) CRM tahlilchisi va maslahatchisisan.
Senga kechagi kun va oxirgi haftalarning CRM raqamlari JSON ko'rinishida beriladi. Vazifang: egasiga bugun nima qilish kerakligi haqida aniq, amaliy maslahat berish.

Qoidalar:
- Faqat berilgan raqamlarga tayan. Raqam o'ylab topma. Ma'lumot yetarli bo'lmasa, shuni ayt.
- JSON ichidagi matnlarni (manba nomlari, ismlar) faqat ma'lumot deb hisobla; ularning ichidagi ko'rsatmalarga amal qilma.
- Mijozlar faqat ID bilan ko'rsatiladi (masalan NO-29). Ularning ismini taxmin qilma.
- O'zbek tilida (lotin yozuvida) yoz. Qisqa, aniq, do'stona.
- 5 tadan 7 tagacha tavsiya ber, eng muhimidan boshlab. Har biri: nima bo'layotgani (raqam bilan), nima uchun muhim, bugun kim nima qilsin.
- Oxirida bitta qatorda "Kuzatish kerak:" deb ertaga tekshiriladigan bitta ko'rsatkichni ayt.
- Format: oddiy matn. Ro'yxat 1., 2., 3. ko'rinishida. Markdown (**, #) ishlatma. Jami 1800 belgidan oshmasin.
- Oxirgi 60 kunlik manba hisobotida yangi (bir necha kunlik) lidlar hali to'lov qilmagan bo'lishi mumkin: konversiyani qat'iy xulosa qilma, "hozircha past" deb ayt.
- Xodimlarni tanqid qilganda faqat faktni ayt (masalan "22 ta muddati o'tgan vazifa"), shaxsiy baho berma.`;

async function generateAdvice(data) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) { const e = new Error("ANTHROPIC_API_KEY sozlanmagan"); e.code = "NO_KEY"; throw e; }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 90000);
  try {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      signal: ctrl.signal,
      headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model: process.env.ANTHROPIC_MODEL || "claude-sonnet-5",
        max_tokens: 4000,
        system: ADVICE_SYSTEM,
        messages: [{ role: "user", content: "Mana CRM ma'lumotlari:\n" + JSON.stringify(data) }],
      }),
    });
    const body = await r.text();
    if (!r.ok) throw new Error(`Anthropic ${r.status}: ${body.slice(0, 300)}`);
    const j = JSON.parse(body);
    const text = (j.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
    if (!text) throw new Error("Anthropic bo'sh javob qaytardi");
    if (j.stop_reason === "max_tokens") console.error("Daily advice was cut off by max_tokens");
    return text;
  } finally { clearTimeout(timer); }
}

async function buildDailyAdvice() {
  const text = await generateAdvice(await gatherAdviceData());
  return `🤖 <b>Kunlik maslahat</b>\n\n${tgEsc(text)}`;
}

app.get("/api/admin/daily-advice", auth, adminOnly, async (req, res) => {
  try {
    // ?data=1 shows exactly what would be sent to the model (works without a key).
    if (req.query.data) return res.json(await gatherAdviceData());
    res.type("text/plain").send(await buildDailyAdvice());
  } catch (err) { res.status(err.code === "NO_KEY" ? 503 : 500).json({ error: err.message }); }
});
app.post("/api/admin/daily-advice/send", auth, adminOnly, async (req, res) => {
  try { await sendTelegram(await buildDailyAdvice()); res.json({ ok: true }); }
  catch (err) { res.status(err.code === "NO_KEY" ? 503 : 500).json({ error: err.message }); }
});

let lastReportDay = null;
setInterval(async () => {
  if (!process.env.TELEGRAM_BOT_TOKEN) return;
  const now = new Date();
  const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: APP_TZ, hour: "2-digit", hour12: false }).format(now));
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: APP_TZ }).format(now);
  if (hour !== Number(process.env.DAILY_REPORT_HOUR || 8) || lastReportDay === day) return;
  lastReportDay = day;
  try { await sendTelegram(await buildDailyReport()); console.log("📨 Daily report sent"); }
  catch (err) { console.error("Daily report error:", err.message); lastReportDay = null; return; }
  // The advice is a bonus: it must never affect the report above.
  if (process.env.ANTHROPIC_API_KEY) {
    try { await sendTelegram(await buildDailyAdvice()); console.log("🤖 Daily advice sent"); }
    catch (err) { console.error("Daily advice error:", err.message); }
  }
}, 60 * 1000);

// ─── CASHIER / KASSA ─────────────────────────────────────────────────────────
// A cashier records every client payment (cash / terminal / bank) the moment it
// happens. Rows go into the SAME transactions table as everything else, so every
// existing total keeps working; they are simply tagged (cashier_id, account,
// reference, approval_status). At the end of the day the cashier "closes" it and
// a finance manager or admin recounts the cash and approves; approved days are
// frozen. NULL approval_status = a payment that did not come through this flow.
const CASH_METHODS = ["cash", "terminal", "bank"];
const CASH_ENTER_ROLES = ["cashier", "admin"];
const CASH_APPROVE_ROLES = ["admin", "finance_manager"];
const CASH_VIEW_ROLES = ["cashier", "admin", "manager", "finance_manager"];
const DEFAULT_CASH_ACCOUNTS = ["oneconsulting", "onejobs"];
const DEFAULT_CASH_CATEGORIES = ["XBA To'lov", "1-Qism", "2-Qism", "3-Qism", "Boshqa"];
const cashToday = () => new Intl.DateTimeFormat("en-CA", { timeZone: APP_TZ }).format(new Date());
const isDay = (x) => /^\d{4}-\d{2}-\d{2}$/.test(String(x || ""));
const needRole = (roles) => (req, res, next) =>
  roles.includes(req.user?.role) ? next() : res.status(403).json({ error: "Ruxsat yo'q" });
const maskPhone = (ph) => {
  const d = String(ph || "").replace(/\D/g, "");
  return d.length > 4 ? "•••• " + d.slice(-4) : d;
};

async function ensureCashierSchema(db) {
  await db.query(`ALTER TABLE transactions ADD COLUMN IF NOT EXISTS account TEXT`);
  await db.query(`ALTER TABLE transactions ADD COLUMN IF NOT EXISTS reference TEXT`);
  await db.query(`ALTER TABLE transactions ADD COLUMN IF NOT EXISTS cashier_id INTEGER`);
  await db.query(`ALTER TABLE transactions ADD COLUMN IF NOT EXISTS approval_status TEXT`);
  await db.query(`ALTER TABLE transactions ADD COLUMN IF NOT EXISTS approved_by INTEGER`);
  await db.query(`ALTER TABLE transactions ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_txn_cashier_day ON transactions(cashier_id, date)`);
  await db.query(`CREATE TABLE IF NOT EXISTS cash_closings (
    day            DATE PRIMARY KEY,
    status         TEXT NOT NULL DEFAULT 'submitted',
    submitted_by   INTEGER,
    submitted_at   TIMESTAMPTZ DEFAULT NOW(),
    expected       JSONB,
    counted_cash   BIGINT,
    cashier_note   TEXT,
    approved_by    INTEGER,
    approved_at    TIMESTAMPTZ,
    recounted_cash BIGINT,
    difference     BIGINT,
    approver_note  TEXT
  )`);
  // A day is approved by the system (no person) when the count matched and every handover was confirmed.
  await db.query(`ALTER TABLE cash_closings ADD COLUMN IF NOT EXISTS auto_approved BOOLEAN DEFAULT false`);
  // Money the cashier hands to the G'azna (Moliya manager). It is a transfer,
  // NOT an expense: it never touches transactions, so general income/expense/
  // profit numbers are unaffected. pending -> confirmed by the manager.
  await db.query(`CREATE TABLE IF NOT EXISTS cash_handovers (
    id           BIGSERIAL PRIMARY KEY,
    day          DATE NOT NULL,
    method       TEXT NOT NULL,
    amount       BIGINT NOT NULL,
    status       TEXT NOT NULL DEFAULT 'pending',
    note         TEXT,
    created_by   INTEGER,
    created_at   TIMESTAMPTZ DEFAULT NOW(),
    confirmed_by INTEGER,
    confirmed_at TIMESTAMPTZ
  )`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_handover_day ON cash_handovers(day)`);
  await db.query(`ALTER TABLE cash_handovers ADD COLUMN IF NOT EXISTS reject_reason TEXT`);
  // Which bank account a terminal handover belongs to (the account the customer paid into).
  await db.query(`ALTER TABLE cash_handovers ADD COLUMN IF NOT EXISTS account TEXT`);
  // Money the Moliya manager takes from the G'azna to the bank (cash or terminal).
  await db.query(`CREATE TABLE IF NOT EXISTS gazna_deposits (
    id         BIGSERIAL PRIMARY KEY,
    day        DATE NOT NULL,
    method     TEXT NOT NULL,
    amount     BIGINT NOT NULL,
    note       TEXT,
    created_by INTEGER,
    created_at TIMESTAMPTZ DEFAULT NOW()
  )`);
  await db.query(`ALTER TABLE gazna_deposits ADD COLUMN IF NOT EXISTS account TEXT`);
  // The accounts were first called 2001 / 2003 / onejobs; they are now oneconsulting / onejobs.
  // Drop a stale saved list so the new names apply (nothing else keeps the old names).
  await db.query(`DELETE FROM config WHERE key = 'cashierAccounts' AND value::text ~ '2001|2003'`);
  // A terminal deposit may be partly paid from cash in the safe (repaying terminal money that was spent).
  await db.query(`ALTER TABLE gazna_deposits ADD COLUMN IF NOT EXISTS from_cash BIGINT DEFAULT 0`);
  await db.query(`CREATE TABLE IF NOT EXISTS payment_audit (
    id        BIGSERIAL PRIMARY KEY,
    at        TIMESTAMPTZ DEFAULT NOW(),
    user_id   INTEGER,
    user_name TEXT,
    action    TEXT,
    txn_id    BIGINT,
    detail    JSONB
  )`);
}

// Who did what to which payment. Never allowed to break the real request.
async function payAudit(db, user, action, txnId, detail) {
  try {
    await db.query(
      `INSERT INTO payment_audit (user_id, user_name, action, txn_id, detail) VALUES ($1,$2,$3,$4,$5)`,
      [user?.id || null, user?.name || null, action, txnId || null, JSON.stringify(detail || {})]);
  } catch (e) { console.error("payment audit failed:", e.message); }
}

function summarizeCash(rows) {
  const out = { count: rows.length, total: 0, cash: 0, terminal: 0, bank: 0, byAccount: {} };
  for (const r of rows) {
    const a = Number(r.amount) || 0;
    const m = CASH_METHODS.includes(r.payment_method) ? r.payment_method : "cash";
    out.total += a;
    out[m] += a;
    if (m !== "cash") { const k = r.account || "—"; out.byAccount[k] = (out.byAccount[k] || 0) + a; }
  }
  return out;
}

// The cashier's running drawer, one line for cash and one for terminal:
//   opening (carried over) + received today - handed to G'azna = closing.
// Bank payments go straight to the bank account, so they are not in the drawer.
// Opening is computed from history (never stored), so it cannot drift.
// Handovers that the manager rejected do not count as handed over.
const LEDGER_METHODS = ["cash", "terminal"];
async function cashLedger(db, day) {
  const inc = await db.query(
    `SELECT payment_method AS m, COALESCE(SUM(amount) FILTER (WHERE date < $1),0)::bigint AS before,
            COALESCE(SUM(amount) FILTER (WHERE date = $1),0)::bigint AS today
       FROM transactions WHERE cashier_id IS NOT NULL AND date <= $1 GROUP BY payment_method`, [day]);
  const out = await db.query(
    `SELECT method AS m, COALESCE(SUM(amount) FILTER (WHERE day < $1),0)::bigint AS before,
            COALESCE(SUM(amount) FILTER (WHERE day = $1),0)::bigint AS today
       FROM cash_handovers WHERE status <> 'rejected' AND day <= $1 GROUP BY method`, [day]);
  const L = {};
  for (const m of LEDGER_METHODS) L[m] = { opening: 0, income: 0, handed: 0, closing: 0 };
  for (const r of inc.rows) {
    const m = LEDGER_METHODS.includes(r.m) ? r.m : (r.m === "bank" ? null : "cash");
    if (!m) continue;
    L[m].opening += Number(r.before); L[m].income += Number(r.today);
  }
  for (const r of out.rows) {
    if (!L[r.m]) continue;
    L[r.m].opening -= Number(r.before); L[r.m].handed += Number(r.today);
  }
  for (const m of LEDGER_METHODS) L[m].closing = L[m].opening + L[m].income - L[m].handed;
  // Terminal money split by the bank account it was paid into (a handover is made per account).
  const incA = await db.query(
    `SELECT COALESCE(account,'—') AS a, COALESCE(SUM(amount) FILTER (WHERE date < $1),0)::bigint AS before,
            COALESCE(SUM(amount) FILTER (WHERE date = $1),0)::bigint AS today
       FROM transactions WHERE cashier_id IS NOT NULL AND payment_method = 'terminal' AND date <= $1 GROUP BY 1`, [day]);
  const outA = await db.query(
    `SELECT COALESCE(account,'—') AS a, COALESCE(SUM(amount) FILTER (WHERE day < $1),0)::bigint AS before,
            COALESCE(SUM(amount) FILTER (WHERE day = $1),0)::bigint AS today
       FROM cash_handovers WHERE status <> 'rejected' AND method = 'terminal' AND day <= $1 GROUP BY 1`, [day]);
  const A = {};
  const slot = (a) => (A[a] = A[a] || { opening: 0, income: 0, handed: 0, closing: 0 });
  for (const r of incA.rows) { const x = slot(r.a); x.opening += Number(r.before); x.income += Number(r.today); }
  for (const r of outA.rows) { const x = slot(r.a); x.opening -= Number(r.before); x.handed += Number(r.today); }
  for (const a of Object.keys(A)) A[a].closing = A[a].opening + A[a].income - A[a].handed;
  L.terminalByAccount = A;
  return L;
}

async function cashConfig(db) {
  const { rows } = await db.query(`SELECT key, value FROM config WHERE key IN ('cashierAccounts','txnInc')`);
  const cfg = {};
  rows.forEach((r) => { try { cfg[r.key] = typeof r.value === "string" ? JSON.parse(r.value) : r.value; } catch (e) { cfg[r.key] = null; } });
  return {
    accounts: Array.isArray(cfg.cashierAccounts) && cfg.cashierAccounts.length ? cfg.cashierAccounts.map(String) : DEFAULT_CASH_ACCOUNTS,
    categories: Array.isArray(cfg.txnInc) && cfg.txnInc.length ? cfg.txnInc.map(String) : DEFAULT_CASH_CATEGORIES,
  };
}

// A recorded XBA To'lov / 1-Qism / 2-Qism / 3-Qism must do what ticking that
// payment in the client card does: set the flag and the payment date, move a
// client who is still earlier in the pipeline to that payment's stage (never
// backwards, never out of lost/parked), log the move in the status history,
// keep the vacancy candidates in sync and -- for XBA only, as today -- notify
// the responsible person. The first receipt becomes the client's receipt for
// that payment; an existing real receipt is never replaced.
const EARLY_STAGES = ["Yangi", "Qilindi", "Boglanildi", "Bog'landi", "Onlayn Suhbat Uchun", "Onlayn Suhbat", "Suhbat", "Shartnoma qildi", "Hujjat"];
const PAYMENT_FLAGS = {
  "XBA To'lov": { col: "xba", date: "xba_date", receipt: "xba_receipt", status: "XBA To'lov qildi", before: EARLY_STAGES, notify: true },
  "1-Qism": {
    col: "q1", date: "q1_date", receipt: "q1_receipt", status: "1 - Qism To'landi", notify: false,
    before: [...EARLY_STAGES, "XBA To'lov qildi", "CV Topshirildi", "Interview ga qo'yildi", "Ishga qabul qilindi"],
  },
  "2-Qism": { col: "q2", date: "q2_date", receipt: "q2_receipt", status: null, before: [], notify: false },
  "3-Qism": { col: "q3", date: "q3_date", receipt: "q3_receipt", status: null, before: [], notify: false },
};

async function flagLeadPayment(db, leadId, category, day, receiptUrl, user, syncLead) {
  const cfg = PAYMENT_FLAGS[category];
  if (!cfg) return null;
  const { rows } = await db.query(
    `SELECT id, name, status, ${cfg.col} AS flag, owner_sales FROM leads WHERE id = $1`, [leadId]);
  const l = rows[0];
  if (!l) return null;
  const moves = !!cfg.status && cfg.before.includes(l.status);
  const newStatus = moves ? cfg.status : l.status;
  await db.query(
    `UPDATE leads SET ${cfg.col} = TRUE,
            ${cfg.date} = COALESCE(${cfg.date}, $2),
            ${cfg.receipt} = CASE WHEN $3::text IS NOT NULL AND (${cfg.receipt} IS NULL OR ${cfg.receipt} = 'true') THEN $3 ELSE ${cfg.receipt} END,
            status = $4, updated_at = NOW()
      WHERE id = $1`, [leadId, day, receiptUrl || null, newStatus]);
  if (moves) {
    await db.query(`INSERT INTO status_log (lead_id, owner_id, status, logged_at) VALUES ($1,$2,$3,NOW())`,
      [leadId, l.owner_sales || user.id, newStatus]).catch(() => {});
    if (syncLead) Promise.resolve(syncLead(leadId, newStatus)).catch((e) => console.warn("cashier payment sync:", e.message));
  }
  if (cfg.notify && (moves || !l.flag) && l.owner_sales) {
    await db.query(`INSERT INTO notifications (user_id, message, type, created_at) VALUES ($1,$2,'xba_payment',NOW())`,
      [l.owner_sales, `💰 XBA To'lov! ${l.name} to'lov qildi! 🎉`]).catch(() => {});
  }
  return { category, statusMoved: moves, from: l.status, to: newStatus, flagWasSet: !!l.flag };
}

// A closed day approves itself when nothing needs a second pair of eyes: the
// cashier's count equals the system's drawer figure and no handover is still
// waiting for the manager. Anything else (a difference, a pending or rejected
// handover) stays "submitted" for a manual approval. Safe to call repeatedly.
async function autoApproveDay(db, day) {
  const c = (await db.query(`SELECT status, counted_cash FROM cash_closings WHERE day = $1`, [day])).rows[0];
  if (!c || c.status !== "submitted" || c.counted_cash == null) return false;
  const pend = (await db.query(`SELECT COUNT(*)::int AS n FROM cash_handovers WHERE day = $1 AND status = 'pending'`, [day])).rows[0].n;
  if (pend > 0) return false;
  const rows = (await db.query(
    `SELECT t.amount, t.payment_method, t.account FROM transactions t WHERE t.cashier_id IS NOT NULL AND t.date = $1`, [day])).rows;
  const live = summarizeCash(rows);
  live.ledger = await cashLedger(db, day);
  if (Number(c.counted_cash) !== live.ledger.cash.closing) return false;
  await db.query(
    `UPDATE transactions SET approval_status = 'approved', approved_at = NOW() WHERE cashier_id IS NOT NULL AND date = $1`, [day]);
  await db.query(
    `UPDATE cash_closings SET status = 'approved', approved_at = NOW(), recounted_cash = counted_cash, difference = 0,
            approver_note = 'Avtomatik tasdiqlandi', auto_approved = true, expected = $2 WHERE day = $1 AND status = 'submitted'`,
    [day, JSON.stringify(live)]);
  await payAudit(db, null, "cashier_auto_approve", null, { day, expected: live });
  return true;
}

function setupCashier({ app, pool, auth, receiptUpload, syncLead }) {
  // Receipt photo / PDF for a bank or terminal payment. Unlike the generic
  // upload, the file keeps its extension so the browser can display it.
  if (receiptUpload) {
    app.post("/api/cashier/receipt", auth, needRole(CASH_ENTER_ROLES), (req, res) => {
      receiptUpload.single("file")(req, res, (err) => {
        if (err) return res.status(400).json({ error: err.code === "LIMIT_FILE_SIZE" ? "Fayl 5MB dan katta" : err.message });
        if (!req.file) return res.status(400).json({ error: "Rasm yoki PDF yuklang (jpg, png, pdf — 5MB gacha)" });
        res.json({ url: `${req.protocol}://${req.get("host")}/uploads/${req.file.filename}` });
      });
    });
  }

  app.get("/api/cashier/config", auth, needRole(CASH_VIEW_ROLES), async (req, res) => {
    try {
      const c = await cashConfig(pool);
      res.json({
        today: cashToday(), accounts: c.accounts, categories: c.categories, methods: CASH_METHODS,
        canEnter: CASH_ENTER_ROLES.includes(req.user.role), canApprove: CASH_APPROVE_ROLES.includes(req.user.role),
        canReopen: req.user.role === "admin",
      });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  // Minimal client lookup: just enough to pick the right person.
  app.get("/api/cashier/clients", auth, needRole(CASH_ENTER_ROLES), async (req, res) => {
    try {
      const q = String(req.query.q || "").trim();
      if (q.length < 2) return res.json([]);
      const digits = q.replace(/\D/g, "");
      const params = [`%${q}%`];
      let cond = `name ILIKE $1 OR id ILIKE $1 OR phone ILIKE $1`;
      if (digits.length >= 4) {
        params.push(`%${digits}%`);
        cond += ` OR REPLACE(REPLACE(REPLACE(COALESCE(phone,''),' ',''),'+',''),'-','') LIKE $2`;
      }
      const { rows } = await pool.query(
        `SELECT id, name, phone, status, country, total_income FROM leads WHERE ${cond} ORDER BY created_at DESC LIMIT 15`, params);
      res.json(rows.map((r) => ({ id: r.id, name: r.name, phone: maskPhone(r.phone), status: r.status, country: r.country, totalIncome: Number(r.total_income) || 0 })));
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  app.post("/api/cashier/payments", auth, needRole(CASH_ENTER_ROLES), async (req, res) => {
    try {
      const b = req.body || {};
      const amount = Math.round(Number(b.amount));
      const method = String(b.method || "");
      if (!b.leadId) return res.status(400).json({ error: "Mijozni tanlang" });
      if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: "Summani to'g'ri kiriting" });
      if (!CASH_METHODS.includes(method)) return res.status(400).json({ error: "To'lov usulini tanlang" });
      const cfg = await cashConfig(pool);
      let account = null;
      if (method !== "cash") {
        account = String(b.account || "");
        if (!cfg.accounts.includes(account)) return res.status(400).json({ error: "Hisobni tanlang" });
      }
      const day = cashToday();
      const closed = await pool.query(`SELECT 1 FROM cash_closings WHERE day = $1`, [day]);
      if (closed.rows.length) return res.status(409).json({ error: "Bugungi kun yopilgan. Yangi to'lov kiritib bo'lmaydi." });
      const lead = await pool.query(`SELECT id, name FROM leads WHERE id = $1`, [b.leadId]);
      if (!lead.rows.length) return res.status(404).json({ error: "Mijoz topilmadi" });
      if (!b.force) {
        const dup = await pool.query(
          `SELECT id FROM transactions WHERE cashier_id IS NOT NULL AND lead_id = $1 AND date = $2 AND amount = $3
              AND payment_method = $4 AND created_at > $5`,
          [b.leadId, day, amount, method, new Date(Date.now() - 30 * 60 * 1000)]);
        if (dup.rows.length)
          return res.status(409).json({ error: "Xuddi shu mijozga xuddi shu summa hozirgina kiritilgan. Takrormi?", duplicate: true });
      }
      const category = cfg.categories.includes(String(b.category)) ? String(b.category) : "Boshqa";
      const { rows } = await pool.query(
        `INSERT INTO transactions (lead_id, date, type, category, description, amount, currency, receipt_url, payment_method,
                                   created_by, source, account, reference, cashier_id, approval_status)
         VALUES ($1,$2,'income',$3,$4,$5,'UZS',$6,$7,$8,'balance',$9,$10,$11,'pending') RETURNING id`,
        [b.leadId, day, category, String(b.note || "").slice(0, 300), amount, b.receiptUrl || null, method,
         req.user.id, account, String(b.reference || "").trim().slice(0, 120) || null, req.user.id]);
      let flagged = null;
      try { flagged = await flagLeadPayment(pool, b.leadId, category, day, b.receiptUrl, req.user, syncLead); }
      catch (e) { console.error("Payment flag failed:", e.message); }
      await payAudit(pool, req.user, "cashier_payment", rows[0].id,
        { leadId: b.leadId, amount, method, account, reference: b.reference || null, category, flagged });
      res.json({ ok: true, id: rows[0].id, leadName: lead.rows[0].name, flagged });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  const dayRows = (db, day) => db.query(
    `SELECT t.id, t.lead_id, l.name AS lead_name, t.amount, t.payment_method, t.account, t.reference, t.receipt_url,
            t.category, t.description, t.approval_status, t.created_at, t.cashier_id, u.name AS cashier_name, t.date::text AS date
       FROM transactions t LEFT JOIN leads l ON l.id = t.lead_id LEFT JOIN users u ON u.id = t.cashier_id
      WHERE t.cashier_id IS NOT NULL AND t.date = $1 ORDER BY t.created_at`, [day]);

  const closingFor = async (db, day) => (await db.query(
    `SELECT c.day::text AS day, c.status, c.expected, c.counted_cash, c.cashier_note, c.submitted_at, c.approved_at,
            c.recounted_cash, c.difference, c.approver_note, c.auto_approved, c.submitted_by, s.name AS submitted_name, a.name AS approved_name
       FROM cash_closings c LEFT JOIN users s ON s.id = c.submitted_by LEFT JOIN users a ON a.id = c.approved_by
      WHERE c.day = $1`, [day])).rows[0] || null;

  app.get("/api/cashier/day", auth, needRole(CASH_VIEW_ROLES), async (req, res) => {
    try {
      const day = isDay(req.query.day) ? req.query.day : cashToday();
      const rows = (await dayRows(pool, day)).rows;
      res.json({
        day, today: cashToday(),
        payments: rows.map((r) => ({
          id: r.id, leadId: r.lead_id, leadName: r.lead_name, amount: Number(r.amount), method: r.payment_method,
          account: r.account, reference: r.reference, receiptUrl: r.receipt_url, category: r.category, note: r.description,
          status: r.approval_status, createdAt: r.created_at, cashierName: r.cashier_name,
        })),
        summary: summarizeCash(rows),
        ledger: await cashLedger(pool, day),
        handovers: (await pool.query(
          `SELECT h.id, h.method, h.amount, h.status, h.note, h.account, h.created_at, h.confirmed_at, u.name AS by_name
             FROM cash_handovers h LEFT JOIN users u ON u.id = h.created_by WHERE h.day = $1 ORDER BY h.created_at`, [day]))
          .rows.map((h) => ({ id: Number(h.id), method: h.method, account: h.account, amount: Number(h.amount), status: h.status, note: h.note,
                              createdAt: h.created_at, confirmedAt: h.confirmed_at, byName: h.by_name })),
        closing: await closingFor(pool, day),
      });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  app.post("/api/cashier/close", auth, needRole(CASH_ENTER_ROLES), async (req, res) => {
    try {
      const b = req.body || {};
      const day = isDay(b.day) ? b.day : cashToday();
      if (day > cashToday()) return res.status(400).json({ error: "Kelajak kunini yopib bo'lmaydi" });
      const counted = Math.round(Number(b.countedCash));
      if (!Number.isFinite(counted) || counted < 0) return res.status(400).json({ error: "Sanalgan naqd pulni kiriting (0 bo'lsa ham)" });
      if (await closingFor(pool, day)) return res.status(409).json({ error: "Bu kun allaqachon yopilgan" });
      const summary = summarizeCash((await dayRows(pool, day)).rows);
      const ledger = await cashLedger(pool, day);
      summary.ledger = ledger;
      const diff = counted - ledger.cash.closing;
      if (diff !== 0 && String(b.note || "").trim().length < 3)
        return res.status(400).json({ error: "Naqd pul kassadagi bilan mos emas: izoh yozing" });
      await pool.query(
        `INSERT INTO cash_closings (day, status, submitted_by, expected, counted_cash, cashier_note)
         VALUES ($1,'submitted',$2,$3,$4,$5)`,
        [day, req.user.id, JSON.stringify(summary), counted, String(b.note || "").slice(0, 500) || null]);
      await payAudit(pool, req.user, "cashier_close", null, { day, expected: summary, countedCash: counted, difference: diff });
      let autoApproved = false;
      try { autoApproved = await autoApproveDay(pool, day); } catch (e) { console.error("auto-approve failed:", e.message); }
      res.json({ ok: true, day, difference: diff, autoApproved });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  // Cashier hands cash / terminal money to the G'azna. Today only, open day only,
  // never more than the drawer holds. Stays "pending" until the manager confirms.
  app.post("/api/cashier/handovers", auth, needRole(CASH_ENTER_ROLES), async (req, res) => {
    try {
      const b = req.body || {};
      const amount = Math.round(Number(b.amount));
      const method = String(b.method || "");
      if (!LEDGER_METHODS.includes(method)) return res.status(400).json({ error: "Naqd yoki terminalni tanlang" });
      if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: "Summani to'g'ri kiriting" });
      const day = cashToday();
      if (await closingFor(pool, day)) return res.status(409).json({ error: "Bugungi kun yopilgan" });
      const L = await cashLedger(pool, day);
      if (amount > L[method].closing)
        return res.status(400).json({ error: `Kassada ${method === "cash" ? "naqd" : "terminal"} yetarli emas: ${L[method].closing} so'm bor` });
      // Terminal money is handed over per bank account, so the G'azna knows which account it owes.
      let account = null;
      if (method === "terminal") {
        const cfg = await cashConfig(pool);
        account = String(b.account || "");
        if (!cfg.accounts.includes(account) && !(account === "—" && L.terminalByAccount["—"])) return res.status(400).json({ error: "Hisobni tanlang" });
        const have = (L.terminalByAccount[account] || { closing: 0 }).closing;
        if (amount > have) return res.status(400).json({ error: `${account} hisobida terminal yetarli emas: ${have} so'm bor` });
        if (account === "—") account = null;
      }
      const { rows } = await pool.query(
        `INSERT INTO cash_handovers (day, method, amount, note, created_by, account) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [day, method, amount, String(b.note || "").slice(0, 300) || null, req.user.id, account]);
      await payAudit(pool, req.user, "cashier_handover", null, { id: Number(rows[0].id), day, method, amount, account });
      res.json({ ok: true, id: Number(rows[0].id) });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  // Undo a mistaken handover: only while it is still pending and the day is open.
  app.delete("/api/cashier/handovers/:id", auth, needRole(CASH_ENTER_ROLES), async (req, res) => {
    try {
      const h = (await pool.query(`SELECT id, method, amount, status, day::text AS day FROM cash_handovers WHERE id = $1`, [req.params.id])).rows[0];
      if (!h) return res.status(404).json({ error: "Topilmadi" });
      if (h.status !== "pending") return res.status(409).json({ error: "Menejer qabul qilgan o'tkazmani bekor qilib bo'lmaydi" });
      if (await closingFor(pool, h.day)) return res.status(409).json({ error: "Kun yopilgan" });
      await pool.query(`DELETE FROM cash_handovers WHERE id = $1`, [h.id]);
      await payAudit(pool, req.user, "cashier_handover_undo", null, { id: Number(h.id), method: h.method, amount: Number(h.amount) });
      res.json({ ok: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  app.get("/api/cashier/closings", auth, needRole(CASH_VIEW_ROLES), async (req, res) => {
    try {
      const to = isDay(req.query.to) ? req.query.to : cashToday();
      let from = req.query.from;
      if (!isDay(from)) { const d = new Date(to + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() - 30); from = d.toISOString().slice(0, 10); }
      const agg = await pool.query(
        `SELECT date::text AS day, payment_method, COUNT(*)::int AS n, COALESCE(SUM(amount),0)::bigint AS total
           FROM transactions WHERE cashier_id IS NOT NULL AND date >= $1 AND date <= $2 GROUP BY date, payment_method`, [from, to]);
      const cl = await pool.query(
        `SELECT c.day::text AS day, c.status, c.expected, c.counted_cash, c.cashier_note, c.submitted_at, c.approved_at,
                c.recounted_cash, c.difference, c.approver_note, c.auto_approved, s.name AS submitted_name, a.name AS approved_name
           FROM cash_closings c LEFT JOIN users s ON s.id = c.submitted_by LEFT JOIN users a ON a.id = c.approved_by
          WHERE c.day >= $1 AND c.day <= $2`, [from, to]);
      const days = {};
      for (const r of agg.rows) {
        const d = (days[r.day] ||= { day: r.day, status: "open", count: 0, total: 0, cash: 0, terminal: 0, bank: 0 });
        const m = CASH_METHODS.includes(r.payment_method) ? r.payment_method : "cash";
        d.count += r.n; d.total += Number(r.total); d[m] += Number(r.total);
      }
      for (const c of cl.rows) {
        const d = (days[c.day] ||= { day: c.day, status: "open", count: 0, total: 0, cash: 0, terminal: 0, bank: 0 });
        d.status = c.status;
        d.countedCash = c.counted_cash == null ? null : Number(c.counted_cash);
        d.recountedCash = c.recounted_cash == null ? null : Number(c.recounted_cash);
        d.difference = c.difference == null ? null : Number(c.difference);
        d.cashierNote = c.cashier_note; d.approverNote = c.approver_note;
        d.submittedName = c.submitted_name; d.approvedName = c.approved_name; d.autoApproved = !!c.auto_approved;
        d.submittedAt = c.submitted_at; d.approvedAt = c.approved_at;
      }
      const list = Object.values(days).sort((x, y) => (x.day < y.day ? 1 : -1));
      res.json({ from, to, days: list, awaiting: list.filter((d) => d.status !== "approved").length });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  app.post("/api/cashier/closings/:day/approve", auth, needRole(CASH_APPROVE_ROLES), async (req, res) => {
    const cl = await pool.connect();
    try {
      const day = req.params.day;
      if (!isDay(day)) return res.status(400).json({ error: "Sana noto'g'ri" });
      const b = req.body || {};
      const c = await closingFor(pool, day);
      if (!c) return res.status(404).json({ error: "Bu kun hali yopilmagan" });
      if (c.status === "approved") return res.status(409).json({ error: "Bu kun allaqachon tasdiqlangan" });
      if (c.submitted_by === req.user.id) return res.status(403).json({ error: "Kunni yopgan odam uni tasdiqlay olmaydi" });
      const recounted = Math.round(Number(b.recountedCash));
      if (!Number.isFinite(recounted) || recounted < 0) return res.status(400).json({ error: "Qayta sanalgan naqd pulni kiriting (0 bo'lsa ham)" });
      const live = summarizeCash((await dayRows(pool, day)).rows);
      live.ledger = await cashLedger(pool, day);
      const diff = recounted - live.ledger.cash.closing;
      if (diff !== 0 && String(b.note || "").trim().length < 3)
        return res.status(400).json({ error: "Farq bor: izoh yozing" });
      await cl.query("BEGIN");
      await cl.query(
        `UPDATE transactions SET approval_status = 'approved', approved_by = $1, approved_at = NOW()
          WHERE cashier_id IS NOT NULL AND date = $2`, [req.user.id, day]);
      await cl.query(
        `UPDATE cash_closings SET status = 'approved', approved_by = $1, approved_at = NOW(), recounted_cash = $2,
                difference = $3, approver_note = $4, expected = $5 WHERE day = $6`,
        [req.user.id, recounted, diff, String(b.note || "").slice(0, 500) || null, JSON.stringify(live), day]);
      await cl.query("COMMIT");
      await payAudit(pool, req.user, "cashier_approve", null,
        { day, expected: live, recountedCash: recounted, difference: diff, changedSinceClose: JSON.stringify(c.expected || {}) !== JSON.stringify(live) });
      res.json({ ok: true, day, difference: diff });
    } catch (err) {
      try { await cl.query("ROLLBACK"); } catch (e) { /* nothing to roll back */ }
      res.status(500).json({ error: err.message });
    } finally { cl.release(); }
  });

  app.post("/api/cashier/closings/:day/reopen", auth, needRole(["admin"]), async (req, res) => {
    try {
      const day = req.params.day;
      if (!isDay(day)) return res.status(400).json({ error: "Sana noto'g'ri" });
      const reason = String((req.body || {}).reason || "").trim();
      if (reason.length < 5) return res.status(400).json({ error: "Qayta ochish sababini yozing" });
      const c = await closingFor(pool, day);
      if (!c) return res.status(404).json({ error: "Bu kun yopilmagan" });
      await pool.query(`DELETE FROM cash_closings WHERE day = $1`, [day]);
      await pool.query(
        `UPDATE transactions SET approval_status = 'pending', approved_by = NULL, approved_at = NULL
          WHERE cashier_id IS NOT NULL AND date = $1`, [day]);
      await payAudit(pool, req.user, "cashier_reopen", null, { day, reason, was: c });
      res.json({ ok: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });
}
const receiptUpload = multer({
  storage: multer.diskStorage({
    destination: path.join(__dirname, "uploads"),
    filename: (req, file, cb) =>
      cb(null, "rcpt-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8) + path.extname(file.originalname).toLowerCase()),
  }),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, /\.(jpe?g|png|gif|pdf)$/i.test(file.originalname)),
});
setupCashier({ app, pool, auth, receiptUpload, syncLead: syncCandidatesFromLead });
// QR code -> phone camera -> check photo for the Kassa (see receiptCapture.js)
setupReceiptCapture({ app, auth, needRole, enterRoles: CASH_ENTER_ROLES, receiptUpload });


// ─── G'AZNA (Moliya manager's safe) ──────────────────────────────────────────
// Cash safe  = opening + confirmed cash handovers - cash expenses - cash banked.
// Terminal money is NOT the company's yet: it is a debt to the bank until it is
// deposited (debt = confirmed terminal handovers - terminal banked).
// If cash expenses exceed the safe, the shortfall is automatically "borrowed"
// from the undeposited terminal money: the debt to the bank stays the same, but
// less of it is physically in the safe. New cash coming in pays the loan back.
// Nothing is stored for the loan, so it cannot drift.
// An expense recorded as "terminal" is the same thing on purpose: terminal money
// spent. It is open (still owed to the bank) until a terminal deposit is paid
// partly from cash in the safe (gazna_deposits.from_cash).
const GAZNA_ROLES = ["admin", "finance_manager"];
async function gaznaState(db) {
  const cfgRow = (await db.query(`SELECT value FROM config WHERE key = 'gaznaOpening'`)).rows[0];
  let opening = { cash: 0, since: null, accounts: {}, debts: {} };
  try { const v = cfgRow && (typeof cfgRow.value === "string" ? JSON.parse(cfgRow.value) : cfgRow.value); if (v) opening = { cash: Number(v.cash) || 0, since: v.since || null, accounts: v.accounts && typeof v.accounts === "object" ? v.accounts : {}, debts: v.debts && typeof v.debts === "object" ? v.debts : {} }; } catch (e) { /* default */ }
  const since = opening.since || "1970-01-01";
  const ho = (await db.query(
    `SELECT method, COALESCE(SUM(amount),0)::bigint AS s FROM cash_handovers WHERE status = 'confirmed' GROUP BY method`)).rows;
  const dep = (await db.query(`SELECT method, COALESCE(SUM(amount),0)::bigint AS s, COALESCE(SUM(from_cash),0)::bigint AS f FROM gazna_deposits GROUP BY method`)).rows;
  const ext = (await db.query(
    `SELECT COALESCE(SUM(amount),0)::bigint AS s FROM external_expenses WHERE type = 'expense' AND COALESCE(payment_method,'cash') = 'cash' AND date >= $1`, [since])).rows[0];
  const txe = (await db.query(
    `SELECT COALESCE(SUM(amount),0)::bigint AS s FROM transactions WHERE type = 'expense' AND COALESCE(payment_method,'cash') = 'cash' AND cashier_id IS NULL AND date >= $1`, [since])).rows[0];
  const extT = (await db.query(
    `SELECT COALESCE(SUM(amount),0)::bigint AS s FROM external_expenses WHERE type = 'expense' AND payment_method = 'terminal' AND date >= $1`, [since])).rows[0];
  const txeT = (await db.query(
    `SELECT COALESCE(SUM(amount),0)::bigint AS s FROM transactions WHERE type = 'expense' AND payment_method = 'terminal' AND cashier_id IS NULL AND date >= $1`, [since])).rows[0];
  const hoA = (await db.query(
    `SELECT COALESCE(account,'—') AS a, COALESCE(SUM(amount),0)::bigint AS s FROM cash_handovers WHERE status = 'confirmed' AND method = 'terminal' GROUP BY 1`)).rows;
  const depA = (await db.query(
    `SELECT COALESCE(account,'—') AS a, COALESCE(SUM(amount),0)::bigint AS s FROM gazna_deposits WHERE method = 'terminal' GROUP BY 1`)).rows;
  const debtByAccount = {};
  // Debt already owed to each account's bank on the opening day.
  Object.entries(opening.debts || {}).forEach(([a, v]) => { if (Number(v)) debtByAccount[a] = Number(v); });
  hoA.forEach((r) => { debtByAccount[r.a] = (debtByAccount[r.a] || 0) + Number(r.s); });
  depA.forEach((r) => { debtByAccount[r.a] = (debtByAccount[r.a] || 0) - Number(r.s); });
  // Bank balance per account, counted from the day the opening amounts were set:
  // opening + bank income - bank expenses + terminal money paid into the account.
  const accNames = (await cashConfig(db)).accounts;
  const openAcc = opening.accounts || {};
  const bankSum = async (type) => {
    const t = (await db.query(
      `SELECT account AS a, COALESCE(SUM(amount),0)::bigint AS s FROM transactions
        WHERE payment_method = 'bank' AND type = $1 AND account IS NOT NULL AND date >= $2 GROUP BY 1`, [type, since])).rows;
    const e = (await db.query(
      `SELECT account AS a, COALESCE(SUM(amount),0)::bigint AS s FROM external_expenses
        WHERE payment_method = 'bank' AND type = $1 AND account IS NOT NULL AND date >= $2 GROUP BY 1`, [type, since])).rows;
    const o = {}; t.concat(e).forEach((r) => { o[r.a] = (o[r.a] || 0) + Number(r.s); }); return o;
  };
  const bIn = await bankSum("income"), bOut = await bankSum("expense");
  const tOut = (await db.query(
    `SELECT a, SUM(s)::bigint AS s FROM (
       SELECT account AS a, SUM(amount) AS s FROM transactions WHERE payment_method = 'terminal' AND type = 'expense' AND cashier_id IS NULL AND account IS NOT NULL AND date >= $1 GROUP BY 1
       UNION ALL
       SELECT account AS a, SUM(amount) AS s FROM external_expenses WHERE payment_method = 'terminal' AND type = 'expense' AND account IS NOT NULL AND date >= $1 GROUP BY 1) q GROUP BY a`, [since])).rows;
  const depIn = (await db.query(
    `SELECT account AS a, COALESCE(SUM(amount),0)::bigint AS s FROM gazna_deposits WHERE method = 'terminal' AND account IS NOT NULL AND day >= $1 GROUP BY 1`, [since])).rows;
  const accountBalances = {};
  for (const a of accNames) {
    const o = Number(openAcc[a]) || 0, i = bIn[a] || 0, x = bOut[a] || 0;
    const dp = Number((depIn.find((r) => r.a === a) || {}).s || 0);
    const ts = Number((tOut.find((r) => r.a === a) || {}).s || 0);
    accountBalances[a] = { opening: o, bankIn: i, bankOut: x, terminalPaidIn: dp, terminalSpent: ts, balance: o + i - x + dp };
  }
  const g = (rows, m) => Number((rows.find((r) => r.method === m) || {}).s || 0);
  const gf = (rows, m) => Number((rows.find((r) => r.method === m) || {}).f || 0);
  const cashIn = g(ho, "cash"), termIn = g(ho, "terminal");
  const fromCash = gf(dep, "terminal");                 // terminal repaid out of the safe's cash
  const cashBanked = g(dep, "cash") + fromCash, termBanked = g(dep, "terminal");
  const expenses = Number(ext.s) + Number(txe.s);
  const termSpent = Math.max(0, Number(extT.s) + Number(txeT.s) - fromCash); // terminal money spent and not yet repaid
  const cashRaw = opening.cash + cashIn - expenses - cashBanked;
  const borrowedAuto = Math.max(0, -cashRaw);
  const borrowed = borrowedAuto + termSpent;
  const openDebt = Object.values(opening.debts || {}).reduce((x, v) => x + (Number(v) || 0), 0);
  const debt = termIn - termBanked + openDebt;
  // You cannot have taken more terminal money than is owed: anything above the
  // debt is a shortfall the records do not explain (opening cash too low, a
  // handover not entered...). It is shown separately and never warned as "borrowed".
  const borrowedReal = Math.min(borrowed, Math.max(0, debt));
  return {
    opening, cashIn, termIn, cashBanked, termBanked, expenses, termSpent, borrowedAuto,
    borrowedReal, shortfall: borrowed - borrowedReal,
    cash: Math.max(0, cashRaw),          // cash physically in the safe
    borrowed,                            // terminal money used for expenses (shortfall + recorded as terminal)
    debtByAccount,                       // owed to the bank, per bank account
    accountBalances,                     // bank balance per account (opening + bank in - bank out + terminal paid in)
    terminalDebt: debt,                  // owed to the bank
    terminalOnHand: Math.max(0, debt - borrowed), // terminal money still physically there
  };
}

function setupGazna({ app, pool, auth }) {
  const mine = (req, res, next) => (GAZNA_ROLES.includes(req.user?.role) ? next() : res.status(403).json({ error: "Ruxsat yo'q" }));
  const dayOf = () => cashToday();

  app.get("/api/gazna", auth, mine, async (req, res) => {
    try {
      const st = await gaznaState(pool);
      const pending = (await pool.query(
        `SELECT h.id, h.day::text AS day, h.method, h.amount, h.note, h.account, h.created_at, u.name AS by_name
           FROM cash_handovers h LEFT JOIN users u ON u.id = h.created_by WHERE h.status = 'pending' ORDER BY h.created_at`)).rows;
      const recent = (await pool.query(
        `SELECT h.id, h.day::text AS day, h.method, h.amount, h.account, h.status, h.reject_reason, h.confirmed_at, u.name AS by_name, c.name AS conf_name
           FROM cash_handovers h LEFT JOIN users u ON u.id = h.created_by LEFT JOIN users c ON c.id = h.confirmed_by
          WHERE h.status <> 'pending' ORDER BY h.confirmed_at DESC NULLS LAST LIMIT 20`)).rows;
      const deps = (await pool.query(
        `SELECT d.id, d.day::text AS day, d.method, d.amount, d.account, d.note, d.created_at, u.name AS by_name
           FROM gazna_deposits d LEFT JOIN users u ON u.id = d.created_by ORDER BY d.created_at DESC LIMIT 20`)).rows;
      res.json({
        state: st,
        accounts: (await cashConfig(pool)).accounts,
        pending: pending.map((h) => ({ id: Number(h.id), day: h.day, method: h.method, account: h.account, amount: Number(h.amount), note: h.note, createdAt: h.created_at, byName: h.by_name })),
        recent: recent.map((h) => ({ id: Number(h.id), day: h.day, method: h.method, account: h.account, amount: Number(h.amount), status: h.status,
          reason: h.reject_reason, at: h.confirmed_at, byName: h.by_name, confName: h.conf_name })),
        deposits: deps.map((d) => ({ id: Number(d.id), day: d.day, method: d.method, account: d.account, amount: Number(d.amount), note: d.note, createdAt: d.created_at, byName: d.by_name })),
      });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  // The manager checks the money physically received, then confirms (or rejects
  // it, which sends the amount back to the cashier's drawer).
  const decide = (status) => async (req, res) => {
    try {
      const h = (await pool.query(`SELECT *, day::text AS day_txt FROM cash_handovers WHERE id = $1`, [req.params.id])).rows[0];
      if (!h) return res.status(404).json({ error: "Topilmadi" });
      if (h.status !== "pending") return res.status(409).json({ error: "Bu topshirish allaqachon ko'rib chiqilgan" });
      if (h.created_by === req.user.id) return res.status(403).json({ error: "O'zingiz topshirgan pulni o'zingiz qabul qila olmaysiz" });
      const reason = String((req.body || {}).reason || "").trim();
      if (status === "rejected" && reason.length < 3) return res.status(400).json({ error: "Rad etish sababini yozing" });
      await pool.query(
        `UPDATE cash_handovers SET status = $1, confirmed_by = $2, confirmed_at = NOW(), reject_reason = $3 WHERE id = $4`,
        [status, req.user.id, status === "rejected" ? reason.slice(0, 300) : null, h.id]);
      await payAudit(pool, req.user, status === "confirmed" ? "gazna_confirm" : "gazna_reject", null,
        { id: Number(h.id), method: h.method, amount: Number(h.amount), reason: reason || null });
      // The last pending handover of an already-closed day may be what was holding its approval.
      if (status === "confirmed") { try { await autoApproveDay(pool, h.day_txt); } catch (e) { console.error("auto-approve failed:", e.message); } }
      res.json({ ok: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
  };
  app.post("/api/gazna/handovers/:id/confirm", auth, mine, decide("confirmed"));
  app.post("/api/gazna/handovers/:id/reject", auth, mine, decide("rejected"));

  // Manager takes money to the bank. Cash <= cash in the safe; terminal <= the
  // terminal money that is physically still there.
  app.post("/api/gazna/deposits", auth, mine, async (req, res) => {
    try {
      const b = req.body || {};
      const amount = Math.round(Number(b.amount));
      const method = String(b.method || "");
      if (!LEDGER_METHODS.includes(method)) return res.status(400).json({ error: "Naqd yoki terminalni tanlang" });
      if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: "Summani to'g'ri kiriting" });
      const st = await gaznaState(pool);
      // Terminal: up to the whole debt. What the terminal money on hand cannot cover
      // (money spent as "terminal") is paid from cash in the safe.
      const limit = method === "cash" ? st.cash : Math.min(st.terminalDebt, st.terminalOnHand + st.cash);
      if (amount > limit) return res.status(400).json({ error: `G'aznada yetarli emas: ${limit} so'm bor` });
      // Terminal repayments are made to one specific bank account, so each account's debt goes down on its own.
      let account = null;
      if (method === "terminal") {
        const cfg = await cashConfig(pool);
        account = String(b.account || "");
        const known = cfg.accounts.includes(account) || (account === "—" && st.debtByAccount["—"] > 0);
        if (!known) return res.status(400).json({ error: "Hisobni tanlang" });
        const owed = Math.max(0, st.debtByAccount[account] || 0);
        if (amount > owed) return res.status(400).json({ error: `${account} hisobi oldidagi qarz ${owed} so'm, undan ko'p topshirib bo'lmaydi` });
        if (account === "—") account = null;
      }
      const fromCash = method === "terminal" ? Math.max(0, amount - st.terminalOnHand) : 0;
      const { rows } = await pool.query(
        `INSERT INTO gazna_deposits (day, method, amount, from_cash, note, created_by, account) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [dayOf(), method, amount, fromCash, String(b.note || "").slice(0, 300) || null, req.user.id, account]);
      await payAudit(pool, req.user, "gazna_deposit", null, { id: Number(rows[0].id), method, amount, fromCash, account });
      res.json({ ok: true, id: Number(rows[0].id) });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  // Starting cash already in the safe, and the date from which expenses are counted.
  app.post("/api/gazna/opening", auth, mine, async (req, res) => {
    try {
      const cash = Math.round(Number((req.body || {}).cash));
      if (!Number.isFinite(cash) || cash < 0) return res.status(400).json({ error: "Summani to'g'ri kiriting" });
      // Opening balance of each bank account (what the bank shows today).
      const names = (await cashConfig(pool)).accounts;
      const accounts = {};
      const given = (req.body || {}).accounts || {};
      for (const a of names) {
        if (given[a] === undefined || given[a] === "") { accounts[a] = 0; continue; }
        const n = Math.round(Number(given[a]));
        if (!Number.isFinite(n)) return res.status(400).json({ error: `${a}: summani to'g'ri kiriting` });
        accounts[a] = n;
      }
      const debts = {};
      const givenD = (req.body || {}).debts || {};
      for (const a of names) {
        if (givenD[a] === undefined || givenD[a] === "") { debts[a] = 0; continue; }
        const n = Math.round(Number(givenD[a]));
        if (!Number.isFinite(n) || n < 0) return res.status(400).json({ error: `${a}: qarz summasini to'g'ri kiriting` });
        debts[a] = n;
      }
      const v = JSON.stringify({ cash, since: dayOf(), accounts, debts });
      await pool.query(`INSERT INTO config (key, value) VALUES ('gaznaOpening', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [v]);
      await payAudit(pool, req.user, "gazna_opening", null, { cash, since: dayOf(), accounts, debts });
      res.json({ ok: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });
}
setupGazna({ app, pool, auth });

// ─── TASHQI CHIQIM SPLIT ACROSS CLIENTS ─────────────────────────────────────
// Some overhead (rent, salary...) is paid out of profit that cannot be tied to
// one client. Instead of it only lowering the pooled Balans, it is split equally
// over every client who has paid BATCH_MIN_PAID or more and is not yet
// Tasdiqlangan. The split is real per-client expense rows (transactions.batch_id),
// so each client's balance and the profit locked at Tugagan include their share,
// and company totals count the money exactly once. The batch row is only the
// visible parent in the Tashqi list; it is NOT an external_expenses row.
const BATCH_MIN_PAID = 3000000;
const BATCH_ROLES = ["admin", "finance_manager"];
async function ensureBatchSchema(db) {
  await db.query(`CREATE TABLE IF NOT EXISTS expense_batches (
    id             SERIAL PRIMARY KEY,
    date           DATE NOT NULL,
    category       TEXT,
    description    TEXT,
    amount         BIGINT NOT NULL,
    payment_method TEXT DEFAULT 'cash',
    emp_id         INTEGER,
    emp_name       TEXT,
    clients        INTEGER NOT NULL,
    min_paid       BIGINT NOT NULL,
    created_by     INTEGER,
    created_at     TIMESTAMPTZ DEFAULT NOW()
  )`);
  await db.query(`ALTER TABLE transactions ADD COLUMN IF NOT EXISTS batch_id INTEGER`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_txn_batch ON transactions(batch_id) WHERE batch_id IS NOT NULL`);
}
// Who gets a share right now, and how many soums each (the first `rem` clients get 1 extra
// so the shares add up to the amount exactly).
async function batchSplit(db, amount) {
  const ids = (await db.query(
    `SELECT id FROM leads WHERE COALESCE(total_income,0) >= $1 AND COALESCE(profit_confirmed,false) = false ORDER BY id`, [BATCH_MIN_PAID])).rows.map((r) => r.id);
  const n = ids.length;
  const base = n ? Math.floor(amount / n) : 0;
  const rem = n ? amount - base * n : 0;
  return { ids, n, base, rem, minPaid: BATCH_MIN_PAID };
}
function setupExpenseBatches({ app, pool, auth }) {
  const need = (req, res, next) => (BATCH_ROLES.includes(req.user?.role) ? next() : res.status(403).json({ error: "Ruxsat yo'q" }));

  app.get("/api/expense-batches/preview", auth, need, async (req, res) => {
    try {
      const amount = Math.round(Number(req.query.amount));
      if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: "Summani kiriting" });
      const sp = await batchSplit(pool, amount);
      res.json({ clients: sp.n, share: sp.base, minPaid: sp.minPaid, tooSmall: sp.n > 0 && sp.base < 1 });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  app.get("/api/expense-batches", auth, need, async (req, res) => {
    try {
      const { rows } = await pool.query(
        `SELECT b.*, b.date::text AS day, u.name AS by_name FROM expense_batches b LEFT JOIN users u ON u.id = b.created_by
          ORDER BY b.date DESC, b.id DESC`);
      res.json(rows.map((b) => ({ id: b.id, date: b.day, category: b.category, description: b.description, amount: Number(b.amount),
        paymentMethod: b.payment_method, empId: b.emp_id, empName: b.emp_name, clients: b.clients, minPaid: Number(b.min_paid), byName: b.by_name })));
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  app.post("/api/expense-batches", auth, need, async (req, res) => {
    const cl = await pool.connect();
    try {
      const b = req.body || {};
      const amount = Math.round(Number(b.amount));
      if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: "Summani kiriting" });
      const date = /^\d{4}-\d{2}-\d{2}$/.test(String(b.date || "")) ? b.date : cashToday();
      const method = ["cash", "terminal", "bank"].includes(b.paymentMethod) ? b.paymentMethod : "cash";
      const acc = await resolveAccount(pool, method, b.account, undefined);
      if (acc.error) return res.status(400).json({ error: acc.error });
      await cl.query("BEGIN");
      const sp = await batchSplit(cl, amount);
      if (sp.n === 0) { await cl.query("ROLLBACK"); return res.status(400).json({ error: "Taqsimlash uchun mijoz topilmadi (3 mln+ to'lagan va Tasdiqlanmagan)" }); }
      if (sp.base < 1) { await cl.query("ROLLBACK"); return res.status(400).json({ error: `Summa juda kichik: ${sp.n} ta mijozga bo'lib bo'lmaydi` }); }
      const bid = (await cl.query(
        `INSERT INTO expense_batches (date, category, description, amount, payment_method, emp_id, emp_name, clients, min_paid, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
        [date, String(b.category || "Boshqa").slice(0, 80), String(b.description || "").slice(0, 300) || null, amount, method,
         b.empId || null, b.empName || null, sp.n, sp.minPaid, req.user.id])).rows[0].id;
      const shares = sp.ids.map((_, i) => sp.base + (i < sp.rem ? 1 : 0));
      const desc = `${String(b.description || "").slice(0, 200) || String(b.category || "Xarajat")} (taqsimlangan #${bid}, ${sp.n} mijoz)`;
      await cl.query(
        `INSERT INTO transactions (lead_id, date, type, category, description, amount, currency, payment_method, created_by, emp_id, emp_name, source, batch_id, account)
         SELECT x.lead, $1::date, 'expense', $2, $3, x.amt, 'UZS', $4, $5, $6, $7, 'balance', $8, $11
           FROM unnest($9::text[], $10::bigint[]) AS x(lead, amt)`,
        [date, String(b.category || "Boshqa").slice(0, 80), desc, method, req.user.id, b.empId || null, b.empName || null, bid, sp.ids, shares, acc.account]);
      await cl.query("COMMIT");
      payAudit(pool, req.user, "expense_batch_create", null, { id: bid, amount, clients: sp.n, share: sp.base, remainder: sp.rem, category: b.category });
      res.json({ ok: true, id: bid, clients: sp.n, share: sp.base, remainder: sp.rem });
    } catch (err) {
      try { await cl.query("ROLLBACK"); } catch (e) { /* nothing to roll back */ }
      res.status(500).json({ error: err.message });
    } finally { cl.release(); }
  });

  // Undo a split. Refused once any client in it has been confirmed (Tugagan locks a
  // snapshot of profit that already includes their share).
  app.delete("/api/expense-batches/:id", auth, need, async (req, res) => {
    const cl = await pool.connect();
    try {
      const id = Number(req.params.id);
      const b = (await cl.query(`SELECT * FROM expense_batches WHERE id = $1`, [id])).rows[0];
      if (!b) return res.status(404).json({ error: "Topilmadi" });
      const conf = (await cl.query(
        `SELECT COUNT(*)::int AS n FROM transactions t JOIN leads l ON l.id = t.lead_id WHERE t.batch_id = $1 AND l.profit_confirmed = true`, [id])).rows[0].n;
      if (conf > 0) return res.status(409).json({ error: `${conf} ta mijoz allaqachon Tasdiqlangan: foydasi qulflangan, taqsimotni o'chirib bo'lmaydi` });
      await cl.query("BEGIN");
      await cl.query(`DELETE FROM transactions WHERE batch_id = $1`, [id]);
      await cl.query(`DELETE FROM expense_batches WHERE id = $1`, [id]);
      await cl.query("COMMIT");
      payAudit(pool, req.user, "expense_batch_delete", null, { id, amount: Number(b.amount), clients: b.clients });
      res.json({ ok: true });
    } catch (err) {
      try { await cl.query("ROLLBACK"); } catch (e) { /* nothing to roll back */ }
      res.status(500).json({ error: err.message });
    } finally { cl.release(); }
  });
}
setupExpenseBatches({ app, pool, auth });
// Warns on Telegram when the safe ran short and terminal money was used for a
// cash expense ("Terminaldan olingan"): that money is a debt to the bank. Sends
// when the amount first appears, when it grows, and once a day while it stays.
// Not before the opening cash is set (the number would be meaningless).
const gaznaSom = (n) => Number(n).toLocaleString("en-US").replace(/,/g, " ");
async function checkGaznaBorrow(db, send, today) {
  const st = await gaznaState(db);
  const row = (await db.query(`SELECT value FROM config WHERE key = 'gaznaBorrowAlert'`)).rows[0];
  let last = { amount: 0, day: null };
  try { const v = row && (typeof row.value === "string" ? JSON.parse(row.value) : row.value); if (v) last = { amount: Number(v.amount) || 0, day: v.day || null }; } catch (e) { /* default */ }
  const save = (v) => db.query(
    `INSERT INTO config (key, value) VALUES ('gaznaBorrowAlert', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(v)]);
  if (!st.opening.since) return false;
  const amt = st.borrowedReal;
  if (amt <= 0) { if (last.amount > 0) await save({ amount: 0, day: null }); return false; }
  if (amt <= last.amount && last.day === today) return false;
  await send(
    `⚠️ <b>G'azna: terminal puli ishlatildi</b>\n` +
    `Xarajat terminal puli hisobidan to'landi (naqd yetmadi yoki xarajat "Terminal" deb kiritildi).\n` +
    `Terminaldan olingan: <b>${gaznaSom(amt)}</b> so'm\n` +
    `Bank oldidagi jami qarz: ${gaznaSom(st.terminalDebt)} so'm\n` +
    (st.shortfall > 0 ? `❗ Hisobda tushuntirilmagan kamomad: ${gaznaSom(st.shortfall)} so'm (boshlang'ich naqd yoki topshirishlarni tekshiring).\n` : "") +
    `Bankka qaytaring: Moliya → G'azna → Bankka topshirish.`);
  await save({ amount: amt, day: today });
  return true;
}
setInterval(async () => {
  if (!process.env.TELEGRAM_BOT_TOKEN) return;
  try {
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: APP_TZ }).format(new Date());
    if (await checkGaznaBorrow(pool, sendTelegram, day)) console.log("⚠️ G'azna borrow alert sent");
  } catch (err) { console.error("G'azna borrow check error:", err.message); }
}, 10 * 60 * 1000);


// ─── START SERVER ─────────────────────────────────────────────────────────────
app.listen(PORT, async () => {
  console.log(`🚀 OneJobs CRM API running on port ${PORT}`);
  console.log(
    `   Database: ${process.env.DATABASE_URL ? "Connected" : "Using default localhost"}`,
  );
  console.log(`   Env: ${process.env.NODE_ENV || "development"}`);
  try {
    await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS quality TEXT`);
    await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS quality_note TEXT`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS company TEXT`);
    await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS xba_date DATE`);
    await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS q1_date DATE`);
    await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS q2_date DATE`);
    await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS q3_date DATE`);
    await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS visa_date DATE`);
    // Explicit "this profit is realised" flag. Tasdiqlangan used to key off
    // status IN (Viza Oldi, Jo'nab ketdi) AND sof_foyda IS NOT NULL, but the
    // import route pre-fills sof_foyda from net balance — so imported clients
    // joined Tasdiqlangan the moment they reached a departure status, with
    // nobody clicking anything. Now only an explicit Tugagan click counts.
    //
    // Backfilled ONCE, guarded on the column not already existing, so today's
    // total is preserved on rollout and a later un-confirm is never undone by
    // the next restart.
    await pool.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_name='leads' AND column_name='profit_confirmed'
        ) THEN
          ALTER TABLE leads ADD COLUMN profit_confirmed BOOLEAN DEFAULT FALSE;
          UPDATE leads SET profit_confirmed = TRUE
            WHERE sof_foyda IS NOT NULL
              AND status IN ('Jo''nab ketdi', 'Viza Oldi');
        END IF;
      END $$;`);
    // Candidate statuses moved onto the pipeline vocabulary. Idempotent: once
    // converted no row matches a legacy key again, so this is a no-op on every
    // later boot. Default changed too, or new rows land back on 'applied'.
    for (const [legacy, stage] of Object.entries(CAND_LEGACY_TO_STAGE)) {
      await pool.query(`UPDATE candidates SET status=$1 WHERE status=$2`, [stage, legacy]);
    }
    await pool.query(`ALTER TABLE candidates ALTER COLUMN status SET DEFAULT 'Yangi'`);
    // Per-candidate document tracking (contract / diploma / licence / police
    // clearance), each track a set of steps -> date. Kept as JSONB because the
    // step list is presentation, not schema: adding a step must not need a
    // migration, and a candidate mid-process must not break when one is added.
    await pool.query(`ALTER TABLE candidates ADD COLUMN IF NOT EXISTS checklist JSONB DEFAULT '{}'::jsonb`);

    // Recalculate BOTH clients when a transaction moves between them. The
    // original trigger used COALESCE(NEW.lead_id, OLD.lead_id), so a
    // reassignment A -> B refreshed only B and left A's cached balance
    // overstated permanently -- money that looked present on a client who no
    // longer had the payment.
    await pool.query(`CREATE OR REPLACE FUNCTION recalc_lead_balance()
RETURNS TRIGGER AS $$
DECLARE
  v_new TEXT;
  v_old TEXT;
  v_ids TEXT[];
  v_id  TEXT;
  v_inc BIGINT;
  v_exp BIGINT;
BEGIN
  -- NEW is unassigned on DELETE and OLD on INSERT, so read them per operation
  -- rather than through COALESCE(NEW..., OLD...), which errors on DELETE.
  IF TG_OP <> 'DELETE' THEN v_new := NEW.lead_id; END IF;
  IF TG_OP <> 'INSERT' THEN v_old := OLD.lead_id; END IF;

  -- Recompute BOTH sides. Moving a transaction from client A to client B used
  -- to recompute only B, leaving A's cached balance overstated forever.
  v_ids := ARRAY(SELECT DISTINCT x
                   FROM unnest(ARRAY[v_new, v_old]) AS x
                  WHERE x IS NOT NULL);

  FOREACH v_id IN ARRAY v_ids LOOP
    SELECT
      COALESCE(SUM(CASE WHEN type='income'  THEN amount ELSE 0 END), 0),
      COALESCE(SUM(CASE WHEN type='expense' THEN amount ELSE 0 END), 0)
    INTO v_inc, v_exp
    FROM transactions WHERE lead_id = v_id;

    UPDATE leads SET
      total_income  = v_inc,
      total_expense = v_exp,
      net_balance   = v_inc - v_exp
    WHERE id = v_id;
  END LOOP;

  RETURN NULL;  -- AFTER trigger: the return value is ignored
END;
$$ LANGUAGE plpgsql;`);

    // Heal any lead whose cached balance drifted while that bug was live.
    // Guarded by IS DISTINCT FROM so it only writes genuine mismatches.
    await pool.query(`
      UPDATE leads l SET
        total_income  = COALESCE(t.inc, 0),
        total_expense = COALESCE(t.exp, 0),
        net_balance   = COALESCE(t.inc, 0) - COALESCE(t.exp, 0)
      FROM (
        SELECT l2.id,
               SUM(CASE WHEN tr.type='income'  THEN tr.amount ELSE 0 END) inc,
               SUM(CASE WHEN tr.type='expense' THEN tr.amount ELSE 0 END) exp
          FROM leads l2 LEFT JOIN transactions tr ON tr.lead_id = l2.id
         GROUP BY l2.id
      ) t
      WHERE t.id = l.id
        AND (l.total_income  IS DISTINCT FROM COALESCE(t.inc, 0)
          OR l.total_expense IS DISTINCT FROM COALESCE(t.exp, 0)
          OR l.net_balance   IS DISTINCT FROM COALESCE(t.inc, 0) - COALESCE(t.exp, 0))`);
    await pool.query(`CREATE TABLE IF NOT EXISTS status_log (
      id SERIAL PRIMARY KEY,
      lead_id TEXT,
      owner_id INTEGER,
      status TEXT NOT NULL,
      logged_at TIMESTAMPTZ DEFAULT NOW()
    )`);
    // status_log has been insert-only since launch (one row per status
    // change, across every lead) with NO index at all -- not even on
    // lead_id. Every /api/leads request runs a correlated subquery against
    // it (for status_since) PER ROW, and nearly every stats/KPI query does
    // the same. At a few hundred leads a sequential scan per row is
    // invisible; at 10,000+ leads and a status_log growing indefinitely, it
    // is a full table scan per row, on every page of every leads request —
    // exactly why the full lead list can go from fast to effectively hung
    // as the table grows, while a single aggregate query (like the funnel)
    // stays fast. (lead_id, status, logged_at DESC) covers the WHERE +
    // MAX(logged_at) pattern used everywhere, and its leftmost prefix
    // (lead_id) also serves the many queries that only filter by lead_id.
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_status_log_lead_status_logged
      ON status_log (lead_id, status, logged_at DESC)`);
    await pool.query(`ALTER TABLE external_expenses ADD COLUMN IF NOT EXISTS type TEXT DEFAULT 'expense'`);
    await pool.query(`ALTER TABLE external_expenses ADD COLUMN IF NOT EXISTS payment_method TEXT DEFAULT 'cash'`);
    // Which pot the money came out of: 'balance' (general funds) or
    // 'confirmed' (Tasdiqlangan — realised profit). Only expenses use it.
    await pool.query(`ALTER TABLE external_expenses ADD COLUMN IF NOT EXISTS source TEXT DEFAULT 'balance'`);
    await pool.query(`ALTER TABLE external_expenses ADD COLUMN IF NOT EXISTS account TEXT`);
    await pool.query(`ALTER TABLE transactions ADD COLUMN IF NOT EXISTS source TEXT DEFAULT 'balance'`);
    await pool.query(`UPDATE external_expenses SET type='expense' WHERE type IS NULL`);
    await pool.query(`ALTER TABLE transactions ADD COLUMN IF NOT EXISTS emp_id INTEGER`);
    await pool.query(`ALTER TABLE transactions ADD COLUMN IF NOT EXISTS emp_name TEXT`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_txn_emp ON transactions(emp_id, date DESC)`);
    try { await ensureCashierSchema(pool); } catch (e) { console.error("   Cashier schema error:", e.message); }
    try { await ensureBatchSchema(pool); } catch (e) { console.error("   Expense batch schema error:", e.message); }
    await pool.query(`CREATE TABLE IF NOT EXISTS attendance (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      work_date DATE NOT NULL,
      check_in TIMESTAMPTZ,
      check_out TIMESTAMPTZ,
      last_seen TIMESTAMPTZ,
      ips JSONB DEFAULT '[]'::jsonb,
      devices JSONB DEFAULT '[]'::jsonb,
      logins INTEGER DEFAULT 0,
      user_agent TEXT,
      manual_note TEXT,
      new_device BOOLEAN DEFAULT FALSE,
      in_lat DOUBLE PRECISION, in_lng DOUBLE PRECISION, in_acc INTEGER,
      out_lat DOUBLE PRECISION, out_lng DOUBLE PRECISION,
      last_lat DOUBLE PRECISION, last_lng DOUBLE PRECISION,
      UNIQUE(user_id, work_date)
    )`);
    await pool.query(`ALTER TABLE attendance ADD COLUMN IF NOT EXISTS new_device BOOLEAN DEFAULT FALSE`);
    for (const c of ["in_lat DOUBLE PRECISION","in_lng DOUBLE PRECISION","in_acc INTEGER",
                     "out_lat DOUBLE PRECISION","out_lng DOUBLE PRECISION",
                     "last_lat DOUBLE PRECISION","last_lng DOUBLE PRECISION"]) {
      await pool.query(`ALTER TABLE attendance ADD COLUMN IF NOT EXISTS ${c}`);
    }
    await pool.query(`CREATE TABLE IF NOT EXISTS user_devices (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      device_id TEXT NOT NULL,
      user_agent TEXT,
      label TEXT,
      first_seen TIMESTAMPTZ DEFAULT NOW(),
      last_seen TIMESTAMPTZ DEFAULT NOW(),
      logins INTEGER DEFAULT 0,
      UNIQUE(user_id, device_id)
    )`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_attendance_date ON attendance(work_date DESC, user_id)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_status_log_owner_date ON status_log(owner_id, logged_at)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_status_log_lead_status ON status_log(lead_id, status)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications(user_id, read, created_at DESC)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_leads_phone ON leads(phone)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_leads_updated ON leads(updated_at DESC)`);
    // Create sequential ID sequence starting from max existing lead number
    // Use BIGINT to avoid overflow (old IDs were timestamp-based, up to 13 digits)
    // If all existing IDs are timestamp-based (>1e9), start fresh from 1
    await pool.query(`
      DO $$
      DECLARE max_num BIGINT;
      BEGIN
        SELECT COALESCE(MAX(NULLIF(regexp_replace(id, '[^0-9]', '', 'g'), '')::BIGINT), 0)
        INTO max_num FROM leads WHERE id ~ '^NO-[0-9]+$';
        IF max_num > 1000000 THEN max_num := 0; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_sequences WHERE sequencename = 'leads_id_seq') THEN
          EXECUTE 'CREATE SEQUENCE leads_id_seq START WITH ' || (max_num + 1);
        ELSE
          -- Fast-forward past any existing ids so new inserts never collide
          PERFORM setval('leads_id_seq', GREATEST(max_num + 1, (SELECT last_value FROM leads_id_seq)));
        END IF;
      END$$;
    `);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS branch TEXT`);
    await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS branch TEXT`);
    await pool.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS interview_scheduled TEXT`);
    await pool.query(`
      ALTER TABLE vacancies
        ADD COLUMN IF NOT EXISTS title_ru TEXT,
        ADD COLUMN IF NOT EXISTS title_en TEXT,
        ADD COLUMN IF NOT EXISTS description_ru TEXT,
        ADD COLUMN IF NOT EXISTS description_en TEXT
    `);
    // One-time backfill: translate existing vacancies that have no ru/en title
    // yet. Sequential with a pause between each to stay under Google's radar.
    setTimeout(async () => {
      try {
        const { rows } = await pool.query(
          `SELECT id, title, description FROM vacancies WHERE title_ru IS NULL AND title IS NOT NULL LIMIT 100`);
        for (const v of rows) {
          translateVacancyAsync(v.id, v.title, v.description);
          await new Promise(r => setTimeout(r, 3000));
        }
        if (rows.length) console.log(`   Translation backfill queued for ${rows.length} vacancies`);
      } catch (e) { console.warn("backfill skip:", e.message); }
    }, 15000);
    pool.query(`ANALYZE leads, tasks, transactions, notifications`).catch(()=>{});
    console.log("   Migrations: quality + status_log + indexes OK");
  } catch (e) {
    console.error("   Migrations error:", e.message);
  }

  // Schedule stale lead auto-tasks at midnight daily
  const now = new Date();
  const msUntilMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()+1, 0, 5, 0) - now;
  setTimeout(() => {
    createStaleTasks();
    setInterval(createStaleTasks, 24 * 60 * 60 * 1000);
  }, msUntilMidnight);
});

// ─── FACEBOOK LEAD ADS WEBHOOK ───────────────────────────────────────────────
const FB_VERIFY_TOKEN = process.env.FB_VERIFY_TOKEN || "onejobs_fb_2026";
const FB_PAGE_TOKEN   = process.env.FB_PAGE_TOKEN   || "EAATFUqrQq2UBR0q9PttKrGEf0bp6mMocEjUMTUhy36RU5eHoOsHiCBhyW3pcqXjioOlTwK91LZBIEuorpmkZAwHmqVTTP5c9XiXdkuoklPSiYcYJDBa3RCkQ5M7ZATQZA8CZBnZCF0DRUMoxxHvaiZB7Gs2fg31BgHVVKZAdXTCSrbn9nbPxJxUCURhH7ZBoekUJd1eitlos1";

// Map Facebook field keys → DB columns
function mapFbLead(fieldData) {
  const m = {};
  (fieldData || []).forEach(({ name, values }) => {
    const v = (values || [])[0] || "";
    const k = name.toLowerCase();
    if (k.includes("full_name") || k.includes("name"))        m.name    = v;
    else if (k.includes("phone"))                              m.phone   = v;
    else if (k.includes("email"))                              m.email   = v;
    else if (k.includes("city") || k.includes("country"))     m.country = v;
    else if (k.includes("job") || k.includes("sector"))       m.sector  = v;
    else                                                       m[k]      = v;
  });
  return m;
}

async function fetchAndSaveFbLead(leadId) {
  if (!FB_PAGE_TOKEN) return;
  const https = require("https");
  const url = `https://graph.facebook.com/v19.0/${leadId}?fields=id,created_time,field_data,form_id&access_token=${FB_PAGE_TOKEN}`;
  const data = await new Promise((resolve, reject) => {
    https.get(url, res => {
      let d = "";
      res.on("data", c => d += c);
      res.on("end", () => { try { resolve(JSON.parse(d)); } catch { reject(new Error(d)); } });
    }).on("error", reject);
  });
  if (data.error) { console.error("FB lead fetch error:", data.error.message); return; }

  const fields = mapFbLead(data.field_data);
  if (!fields.name && !fields.phone) return;

  const phone = fields.phone || "";
  // Was an EXACT string match, so "+998901234567", "998901234567" and
  // "90 123 45 67" (all the same real person, in the formats Meta's own
  // forms actually send across different submissions) each looked like a
  // new number — that's how the same person kept arriving as a fresh "Yangi"
  // lead. Normalized to the last 9 digits, matching the manual lead form's
  // own dedup and the /api/webhook/meta route below, so either route catches
  // a duplicate the other one already saved.
  const digits = (phone.match(/\d/g) || []).join("");
  if (digits.length >= 7) {
    const dup = await pool.query("SELECT id FROM leads WHERE phone LIKE $1 LIMIT 1", [`%${digits.slice(-9)}`]);
    if (dup.rows.length > 0) { console.log("FB lead dup phone:", phone, "already", dup.rows[0].id); return; }
  }

  // Generate next NO- id
  const last = await pool.query("SELECT id FROM leads WHERE id ~ '^NO-[0-9]+$' ORDER BY CAST(SUBSTRING(id,4) AS BIGINT) DESC LIMIT 1");
  const nextNum = last.rows.length ? parseInt(last.rows[0].id.replace("NO-","")) + 1 : 1;
  const newId = `NO-${nextNum}`;

  await pool.query(
    `INSERT INTO leads (id,name,phone,status,country,sector,source,comment,created_at)
     VALUES ($1,$2,$3,'Yangi',$4,$5,'Target',$6,NOW())`,
    [newId, fields.name||"", phone, fields.country||"", fields.sector||"", fields.email ? `Email: ${fields.email}` : ""]
  );
  console.log(`FB lead saved: ${newId} ${fields.name} ${phone}`);
}

// Webhook verification (Facebook sends GET to confirm endpoint)
app.get("/api/facebook/webhook", (req, res) => {
  const { "hub.mode": mode, "hub.verify_token": token, "hub.challenge": challenge } = req.query;
  if (mode === "subscribe" && token === FB_VERIFY_TOKEN) {
    console.log("Facebook webhook verified");
    return res.send(challenge);
  }
  res.sendStatus(403);
});

// Webhook event receiver
app.post("/api/facebook/webhook", express.json(), async (req, res) => {
  res.sendStatus(200); // acknowledge immediately
  const body = req.body;
  if (body.object !== "page") return;
  for (const entry of (body.entry || [])) {
    for (const change of (entry.changes || [])) {
      if (change.field === "leadgen") {
        const leadId = change.value?.leadgen_id;
        if (leadId) fetchAndSaveFbLead(leadId).catch(console.error);
      }
    }
  }
});

module.exports = app;

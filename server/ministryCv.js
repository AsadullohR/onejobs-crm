/**
 * Ministry ("Vazirlik") fields kept inside leads.cv, and the safe PATCH endpoint
 * that updates only those keys. Kept in its own file so it can be tested without
 * starting the whole server. The client has a matching validator in
 * client/src/ministryCv.js -- keep the two in step (a test compares them).
 */

// Keys PATCH /api/leads/:id/cv may touch. Anything else in the body is ignored.
const CV_KEYS = [
  "passportNo", "birthdate", "jshshir", "departureDate",
  "platformAppId", "workContractNo", "workContractSigned", "workContractEnd",
];

const DATE_KEYS = ["birthdate", "departureDate", "workContractSigned", "workContractEnd"];
const DATE_LABEL = {
  birthdate: "Tug'ilgan sana",
  departureDate: "Jo'nash sanasi",
  workContractSigned: "Ish shartnomasi imzolangan sana",
  workContractEnd: "Ish shartnomasi tugash sanasi",
};

function isRealDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/**
 * Validates (and normalises) a patch. Empty string clears a field.
 * Returns { ok: true, patch } with only whitelisted, cleaned keys, or
 * { ok: false, field, error } for the first invalid one.
 */
function validateCvPatch(body) {
  const patch = {};
  const src = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  for (const key of CV_KEYS) {
    if (!(key in src)) continue;
    const raw = src[key];
    if (raw === null || raw === undefined) { patch[key] = ""; continue; }
    if (typeof raw !== "string" && typeof raw !== "number") {
      return { ok: false, field: key, error: `${key}: noto'g'ri qiymat` };
    }
    let v = String(raw).trim();
    if (key === "passportNo") v = v.replace(/\s+/g, "").toUpperCase();
    if (v === "") { patch[key] = ""; continue; }
    if (key === "passportNo" && !/^[A-Z]{2}\d{7}$/.test(v))
      return { ok: false, field: key, error: "Pasport raqami noto'g'ri: 2 ta lotin harfi va 7 ta raqam bo'lishi kerak (masalan AB1234567)" };
    if (key === "jshshir" && !/^\d{14}$/.test(v))
      return { ok: false, field: key, error: "JSHSHIR aniq 14 ta raqamdan iborat bo'lishi kerak" };
    if (key === "platformAppId" && !/^\d+$/.test(v))
      return { ok: false, field: key, error: "Vazirlik ariza raqami faqat raqamlardan iborat bo'lishi kerak" };
    if (DATE_KEYS.includes(key) && !isRealDate(v))
      return { ok: false, field: key, error: `${DATE_LABEL[key]} noto'g'ri (YYYY-MM-DD, haqiqiy sana bo'lishi kerak)` };
    if (key === "workContractNo" && v.length > 100)
      return { ok: false, field: key, error: "Ish shartnomasi raqami juda uzun (100 belgigacha)" };
    patch[key] = v;
  }
  return { ok: true, patch };
}

// Roles that never edit leads. Everyone else who is logged in may (this includes the
// migration agent's service user, whatever role it was given).
const CV_PATCH_DENIED_ROLES = ["partner", "employer", "cashier"];

/**
 * Express handler for PATCH /api/leads/:id/cv. `pool` needs connect()/query() like pg.
 * Merges only the sent whitelisted keys into leads.cv (jsonb ||), touches no other
 * column except updated_at and the lead's notes history, and records field NAMES only.
 */
function makeCvPatchHandler(pool) {
  return async (req, res) => {
    if (CV_PATCH_DENIED_ROLES.includes(req.user?.role)) return res.status(403).json({ error: "Ruxsat yo'q" });
    const v = validateCvPatch(req.body);
    if (!v.ok) return res.status(400).json({ error: v.error, field: v.field });
    const keys = Object.keys(v.patch);
    const cl = await pool.connect();
    try {
      await cl.query("BEGIN");
      const cur = (await cl.query(`SELECT cv FROM leads WHERE id = $1 FOR UPDATE`, [req.params.id])).rows[0];
      if (!cur) { await cl.query("ROLLBACK"); return res.status(404).json({ error: "Lead topilmadi" }); }
      const old = (cur.cv && typeof cur.cv === "object") ? cur.cv : {};
      const changed = keys.filter((k) => String(old[k] ?? "") !== v.patch[k]);
      if (changed.length) {
        const only = {}; changed.forEach((k) => { only[k] = v.patch[k]; });
        const note = [{ text: `Vazirlik ma'lumotlari yangilandi: ${changed.join(", ")}`, by: req.user.id, at: new Date().toISOString() }];
        await cl.query(
          `UPDATE leads SET cv = COALESCE(cv, '{}'::jsonb) || $2::jsonb,
                            history = COALESCE(history, '[]'::jsonb) || $3::jsonb,
                            updated_at = NOW()
            WHERE id = $1`,
          [req.params.id, JSON.stringify(only), JSON.stringify(note)]);
      }
      await cl.query("COMMIT");
      res.json({ ok: true, changed });
    } catch (err) {
      try { await cl.query("ROLLBACK"); } catch (e) { /* nothing to roll back */ }
      res.status(500).json({ error: err.message });
    } finally { cl.release(); }
  };
}

module.exports = { CV_KEYS, DATE_KEYS, validateCvPatch, makeCvPatchHandler, isRealDate, CV_PATCH_DENIED_ROLES };

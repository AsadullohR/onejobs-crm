// Ministry ("Vazirlik") fields stored in leads.cv. The Ma'lumot tab and the CV tab both
// read and write the SAME form.cv object through setCvValue, so `birthdate` can never
// differ between them. validateMinistryCv mirrors server/ministryCv.js (a test compares them).

export const MINISTRY_DATE_KEYS = ["birthdate", "departureDate", "workContractSigned", "workContractEnd"];

// Fields of the "🛂 Vazirlik uchun ma'lumotlar" section, in display order.
export const MINISTRY_FIELDS = [
  { key: "passportNo", label: "Pasport / ID raqami", type: "text" },
  { key: "jshshir", label: "JSHSHIR (individual raqam)", type: "numeric" },
  { key: "birthdate", label: "Tug'ilgan sana", type: "date" },
  { key: "departureDate", label: "Jo'nash sanasi", type: "date" },
  { key: "platformAppId", label: "Vazirlik ariza raqami", type: "numeric" },
  { key: "workContractNo", label: "Ish shartnomasi raqami", type: "text" },
  { key: "workContractSigned", label: "Ish shartnomasi imzolangan sana", type: "date" },
  { key: "workContractEnd", label: "Ish shartnomasi tugash sanasi", type: "date" },
];

export function isRealDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

// Old CV values may be typed by hand ("12.03.1995"). Show them in a date input as
// YYYY-MM-DD when they are unambiguous; anything else is shown as empty (and kept as is
// until someone picks a date).
export function toIsoDate(v) {
  const s = String(v ?? "").trim();
  if (!s) return "";
  if (isRealDate(s)) return s;
  const m = s.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/);
  if (m) {
    const iso = `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
    if (isRealDate(iso)) return iso;
  }
  return "";
}

// The one place a cv key is written -- used by every tab.
export function setCvValue(form, key, value) {
  return { ...form, cv: { ...(form.cv || {}), [key]: value } };
}
export function getCvValue(form, key) {
  return (form.cv || {})[key] || "";
}

// Cleans what the user typed before saving: passport upper-case without spaces, readable
// hand-typed dates turned into YYYY-MM-DD. Unreadable values are left for validation.
export function normalizeMinistryCv(cv) {
  const out = { ...(cv || {}) };
  if (typeof out.passportNo === "string") out.passportNo = out.passportNo.replace(/\s+/g, "").toUpperCase();
  for (const k of MINISTRY_DATE_KEYS) {
    if (typeof out[k] === "string" && out[k].trim()) { const iso = toIsoDate(out[k]); if (iso) out[k] = iso; }
  }
  return out;
}

// Returns null when fine, or { field, message } for the first problem. Fields that were
// not changed since the lead was loaded (`original`) are skipped, so an old lead with a
// badly typed value can still be saved for other reasons.
export function validateMinistryCv(cv, original) {
  const c = cv || {};
  const o = original || null;
  const same = (k) => o !== null && String(o[k] ?? "") === String(c[k] ?? "");
  const get = (k) => (same(k) ? "" : String(c[k] ?? "").trim());
  const passport = get("passportNo").replace(/\s+/g, "").toUpperCase();
  if (passport && !/^[A-Z]{2}\d{7}$/.test(passport))
    return { field: "passportNo", message: "Pasport raqami noto'g'ri: 2 ta lotin harfi va 7 ta raqam bo'lishi kerak (masalan AB1234567)" };
  if (get("jshshir") && !/^\d{14}$/.test(get("jshshir")))
    return { field: "jshshir", message: "JSHSHIR aniq 14 ta raqamdan iborat bo'lishi kerak" };
  if (get("platformAppId") && !/^\d+$/.test(get("platformAppId")))
    return { field: "platformAppId", message: "Vazirlik ariza raqami faqat raqamlardan iborat bo'lishi kerak" };
  for (const f of MINISTRY_FIELDS) {
    if (f.type !== "date") continue;
    const v = get(f.key);
    // An old hand-typed date that we can read is fine; an unreadable one must be fixed.
    if (v && !isRealDate(v) && !toIsoDate(v)) return { field: f.key, message: `${f.label} noto'g'ri (haqiqiy sana tanlang)` };
  }
  if (get("workContractNo").length > 100) return { field: "workContractNo", message: "Ish shartnomasi raqami juda uzun (100 belgigacha)" };
  return null;
}

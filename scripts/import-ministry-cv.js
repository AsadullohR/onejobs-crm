#!/usr/bin/env node
/**
 * One-time import of passport number / birth date / JSHSHIR read from passport scans.
 *
 *   node scripts/import-ministry-cv.js --csv <file.csv> --dry-run
 *   node scripts/import-ministry-cv.js --csv <file.csv>
 *
 * CSV columns: lead_id,passportNo,birthdate,jshshir,name_on_passport,crm_name
 * (a blank cell means "nothing to add"; the two name columns are ignored).
 *
 * It only FILLS EMPTY fields, through PATCH /api/leads/:id/cv. A lead that already has a
 * different value is listed as a conflict and left alone. Personal data is never printed:
 * the output has lead ids and counts only. Keep the CSV outside the repository.
 *
 * Login (never printed): ONEJOBS_TOKEN, or ONEJOBS_USER + ONEJOBS_PASS.
 * Server: --api <url> or ONEJOBS_API (default https://onejobs-crm.duckdns.org).
 */
const fs = require("fs");
const { validateCvPatch } = require("../server/ministryCv");

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const DRY = flag("--dry-run");
const API = (opt("--api", process.env.ONEJOBS_API || "https://onejobs-crm.duckdns.org")).replace(/\/$/, "");
const CSV = opt("--csv", "");
const FIELDS = ["passportNo", "birthdate", "jshshir"];

function parseCsv(text) {
  const rows = []; let row = [], cell = "", q = false;
  text = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
    else if (c === '"') q = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") { if (c === "\r" && text[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; }
    else cell += c;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((x) => x.trim() !== ""));
}

// Same value in different spellings must not count as a conflict.
const norm = (field, v) => {
  const s = String(v ?? "").trim();
  if (field === "passportNo") return s.replace(/\s+/g, "").toUpperCase();
  if (field === "birthdate") {
    const m = s.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/);
    return m ? `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}` : s;
  }
  return s;
};

async function call(method, path, token, body) {
  const r = await fetch(API + path, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null; try { json = await r.json(); } catch (e) { /* empty body */ }
  return { status: r.status, json };
}

async function login() {
  if (process.env.ONEJOBS_TOKEN) return process.env.ONEJOBS_TOKEN;
  const u = process.env.ONEJOBS_USER, p = process.env.ONEJOBS_PASS;
  if (!u || !p) throw new Error("Set ONEJOBS_TOKEN, or ONEJOBS_USER and ONEJOBS_PASS");
  const r = await call("POST", "/api/auth/login", null, { username: u, password: p });
  if (r.status !== 200 || !r.json?.token) throw new Error(`Login failed (HTTP ${r.status})`);
  return r.json.token;
}

async function main() {
  if (!CSV) throw new Error("Usage: --csv <file> [--dry-run] [--api <url>]");
  const table = parseCsv(fs.readFileSync(CSV, "utf8"));
  const head = table.shift().map((h) => h.trim());
  const col = (n) => head.indexOf(n);
  if (col("lead_id") < 0) throw new Error("CSV has no lead_id column");
  const token = await login();

  const out = { rows: table.length, leadsToFill: 0, fieldsToFill: 0, alreadySame: 0,
    conflicts: [], unknown: [], rejected: [], failed: [], filledLeads: 0, filledFields: 0 };

  for (const r of table) {
    const id = (r[col("lead_id")] || "").trim();
    if (!id) continue;
    const want = {};
    for (const f of FIELDS) { const i = col(f); const v = i >= 0 ? String(r[i] || "").trim() : ""; if (v) want[f] = v; }
    if (!Object.keys(want).length) continue;

    const got = await call("GET", `/api/leads/${encodeURIComponent(id)}`, token);
    if (got.status === 404) { out.unknown.push(id); continue; }
    if (got.status !== 200) { out.failed.push(id); continue; }
    let cv = got.json?.cv || {};
    if (typeof cv === "string") { try { cv = JSON.parse(cv); } catch (e) { cv = {}; } }

    const fill = {}; let conflict = false;
    for (const f of Object.keys(want)) {
      const have = String(cv[f] ?? "").trim();
      if (!have) fill[f] = want[f];
      else if (norm(f, have) === norm(f, want[f])) out.alreadySame++;
      else conflict = true;
    }
    // A different value already stored may mean the scan belongs to someone else, so the
    // whole lead is left alone rather than half-filled.
    if (conflict) { out.conflicts.push(id); continue; }
    const n = Object.keys(fill).length;
    if (!n) continue;
    const check = validateCvPatch(fill);            // same rules as the endpoint, so a dry run is honest
    if (!check.ok) { out.rejected.push(`${id}(${check.field})`); continue; }
    out.leadsToFill++; out.fieldsToFill += n;
    if (DRY) continue;
    const p = await call("PATCH", `/api/leads/${encodeURIComponent(id)}/cv`, token, fill);
    if (p.status === 200) { out.filledLeads++; out.filledFields += n; }
    else if (p.status === 400) out.rejected.push(`${id}(${p.json?.field || "?"})`);   // field NAME only
    else out.failed.push(id);
  }

  const list = (a) => (a.length ? a.join(", ") : "-");
  console.log(DRY ? "DRY RUN - nothing was written" : "IMPORT DONE");
  console.log(`CSV rows: ${out.rows}`);
  console.log(`${DRY ? "Would fill" : "Filled"}: ${DRY ? out.leadsToFill : out.filledLeads} leads / ${DRY ? out.fieldsToFill : out.filledFields} fields`);
  console.log(`Already identical (skipped): ${out.alreadySame} fields`);
  console.log(`Conflicts (${out.conflicts.length}, left untouched): ${list(out.conflicts)}`);
  console.log(`Unknown lead id (${out.unknown.length}): ${list(out.unknown)}`);
  if (out.rejected.length) console.log(`Rejected by validation (${out.rejected.length}): ${list(out.rejected)}`);
  if (out.failed.length) console.log(`Failed (${out.failed.length}): ${list(out.failed)}`);
}

main().catch((e) => { console.error("Error:", e.message); process.exit(1); });

// Run with:  node --test server/test/
// Covers PATCH /api/leads/:id/cv (merge, whitelist, validation, permissions, history)
// and the shared `birthdate` field between the Ma'lumot and CV tabs.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const express = require("express");
const { makeCvPatchHandler, validateCvPatch } = require("../ministryCv");

// ── a tiny in-memory stand-in for the three statements the handler runs ──
function fakePool(leads) {
  return {
    async connect() {
      return {
        release() {},
        async query(sql, params) {
          if (/^(BEGIN|COMMIT|ROLLBACK)/.test(sql)) return { rows: [] };
          if (/^SELECT cv FROM leads/.test(sql)) {
            const l = leads[params[0]];
            return { rows: l ? [{ cv: l.cv }] : [] };
          }
          if (/^UPDATE leads SET cv/.test(sql)) {
            const l = leads[params[0]];
            l.cv = { ...(l.cv || {}), ...JSON.parse(params[1]) };         // jsonb ||
            l.history = [...(l.history || []), ...JSON.parse(params[2])];  // jsonb ||
            l.updated_at = "touched";
            return { rows: [] };
          }
          throw new Error("unexpected SQL: " + sql);
        },
      };
    },
  };
}

async function withServer(leads, role, fn) {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.user = { id: 7, role }; next(); });
  app.patch("/api/leads/:id/cv", makeCvPatchHandler(fakePool(leads)));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const patch = (id, body) => fetch(`${base}/api/leads/${id}/cv`, {
      method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    }).then(async (r) => ({ status: r.status, body: await r.json() }));
    return await fn(patch);
  } finally { server.close(); }
}

const lead = () => ({
  "NO-1": { name: "Ali Valiyev", status: "Yangi", phone: "+998900000000", comment: "keep", history: [], updated_at: null,
            cv: { name: "Ali", address: "Toshkent", passportNo: "AA1111111" } },
});

test("merges only the sent keys into the existing cv", async () => {
  const leads = lead();
  await withServer(leads, "admin", async (patch) => {
    const r = await patch("NO-1", { birthdate: "1990-02-03", jshshir: "12345678901234" });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.changed.sort(), ["birthdate", "jshshir"]);
  });
  assert.deepEqual(leads["NO-1"].cv, {
    name: "Ali", address: "Toshkent", passportNo: "AA1111111", birthdate: "1990-02-03", jshshir: "12345678901234",
  });
});

test("ignores keys that are not on the whitelist and never touches other columns", async () => {
  const leads = lead();
  await withServer(leads, "admin", async (patch) => {
    const r = await patch("NO-1", { birthdate: "1990-02-03", status: "Hack", name: "Hacked", address: "x", comment: "x", phone: "1" });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.changed, ["birthdate"]);
  });
  const l = leads["NO-1"];
  assert.equal(l.status, "Yangi"); assert.equal(l.name, "Ali Valiyev"); assert.equal(l.phone, "+998900000000"); assert.equal(l.comment, "keep");
  assert.equal(l.cv.address, "Toshkent"); assert.equal(l.cv.name, "Ali"); assert.equal(l.cv.status, undefined);
});

test("validation returns 400 with the field name", async () => {
  const bad = [
    ["passportNo", "A1234567"], ["passportNo", "ABC123456"], ["passportNo", "AB12345678"],
    ["jshshir", "1234567890123"], ["jshshir", "123456789012345"], ["jshshir", "1234567890123a"],
    ["birthdate", "1990-02-30"], ["birthdate", "03.02.1990"], ["departureDate", "2026-13-01"],
    ["workContractSigned", "nope"], ["workContractEnd", "2026-00-10"],
    ["platformAppId", "39a0750"], ["platformAppId", "-5"],
  ];
  const leads = lead();
  await withServer(leads, "admin", async (patch) => {
    for (const [field, value] of bad) {
      const r = await patch("NO-1", { [field]: value });
      assert.equal(r.status, 400, `${field}=${value}`);
      assert.equal(r.body.field, field);
      assert.ok(r.body.error);
    }
  });
  assert.deepEqual(leads["NO-1"].cv, { name: "Ali", address: "Toshkent", passportNo: "AA1111111" }); // nothing saved
});

test("one bad field rejects the whole request (no partial write)", async () => {
  const leads = lead();
  await withServer(leads, "admin", async (patch) => {
    const r = await patch("NO-1", { birthdate: "1990-02-03", jshshir: "short" });
    assert.equal(r.status, 400);
  });
  assert.equal(leads["NO-1"].cv.birthdate, undefined);
});

test("passport is upper-cased and de-spaced; digits-only ids are kept; empty clears", async () => {
  const leads = lead();
  await withServer(leads, "admin", async (patch) => {
    assert.equal((await patch("NO-1", { passportNo: " ab 1234567 ", platformAppId: "3960750", workContractNo: "№ 12/A" })).status, 200);
    assert.equal((await patch("NO-1", { workContractNo: "" })).status, 200);
  });
  assert.equal(leads["NO-1"].cv.passportNo, "AB1234567");
  assert.equal(leads["NO-1"].cv.platformAppId, "3960750");
  assert.equal(leads["NO-1"].cv.workContractNo, "");
});

test("history records field names only, never values; no change means no history", async () => {
  const leads = lead();
  await withServer(leads, "admin", async (patch) => {
    await patch("NO-1", { passportNo: "XY7654321", birthdate: "1991-05-06" });
    await patch("NO-1", { passportNo: "XY7654321" }); // same value again
  });
  const h = leads["NO-1"].history;
  assert.equal(h.length, 1);
  assert.match(h[0].text, /^Vazirlik ma'lumotlari yangilandi: /);
  assert.match(h[0].text, /passportNo/); assert.match(h[0].text, /birthdate/);
  assert.doesNotMatch(h[0].text, /XY7654321|1991/);
  assert.equal(h[0].by, 7);
});

test("unknown lead is 404", async () => {
  await withServer(lead(), "admin", async (patch) => {
    assert.equal((await patch("NO-999", { birthdate: "1990-02-03" })).status, 404);
  });
});

test("permissions: staff and a service user may patch; partner, employer, cashier may not", async () => {
  for (const role of ["admin", "manager", "finance_manager", "sales", "docs", "hujjatchi", "service"]) {
    await withServer(lead(), role, async (patch) => {
      assert.equal((await patch("NO-1", { birthdate: "1990-02-03" })).status, 200, role);
    });
  }
  for (const role of ["partner", "employer", "cashier"]) {
    const leads = lead();
    await withServer(leads, role, async (patch) => {
      assert.equal((await patch("NO-1", { birthdate: "1990-02-03" })).status, 403, role);
    });
    assert.equal(leads["NO-1"].cv.birthdate, undefined);
  }
});

// ── client side: the same rules, and one shared birthdate ──
const clientModule = () => import(pathToFileURL(path.join(__dirname, "../../client/src/ministryCv.mjs")).href);

test("client validator agrees with the server on every case", async () => {
  const c = await clientModule();
  const cases = [
    { passportNo: "AB1234567" }, { passportNo: "ab 1234567" }, { passportNo: "A1234567" }, { passportNo: "AB12345678" },
    { jshshir: "12345678901234" }, { jshshir: "123" }, { jshshir: "1234567890123x" },
    { birthdate: "1990-02-03" }, { birthdate: "1990-02-30" }, { workContractEnd: "2026-12-31" }, { workContractSigned: "2026-31-12" },
    { platformAppId: "3960750" }, { platformAppId: "39x" }, { passportNo: "" }, {},
  ];
  for (const cv of cases) {
    const server = validateCvPatch(cv);
    const client = c.validateMinistryCv(cv);
    assert.equal(client === null, server.ok, JSON.stringify(cv));
    if (!server.ok) assert.equal(client.field, server.field, JSON.stringify(cv));
  }
});

test("birthdate is one key shared by the Ma'lumot tab and the CV tab", async () => {
  const c = await clientModule();
  assert.equal(c.MINISTRY_FIELDS.filter((f) => f.key === "birthdate").length, 1);
  assert.equal(c.MINISTRY_FIELDS.find((f) => f.key === "birthdate").type, "date");
  // Edit it in the Ma'lumot tab ...
  let form = { name: "Ali", cv: { surname: "Valiyev" } };
  form = c.setCvValue(form, "birthdate", "1990-02-03");
  // ... the CV tab reads the very same key ...
  assert.equal(c.getCvValue(form, "birthdate"), "1990-02-03");
  // ... and editing it in the CV tab changes what the Ma'lumot tab shows.
  form = c.setCvValue(form, "birthdate", "1991-04-05");
  assert.equal(c.getCvValue(form, "birthdate"), "1991-04-05");
  assert.equal(form.cv.surname, "Valiyev"); // other cv keys untouched
});

test("client: old hand-typed dates are shown as ISO, saved as ISO; unchanged old values never block a save", async () => {
  const c = await clientModule();
  assert.equal(c.toIsoDate("12.03.1995"), "1995-03-12");
  assert.equal(c.toIsoDate("1995-03-12"), "1995-03-12");
  assert.equal(c.toIsoDate("31.02.1995"), "");
  assert.equal(c.normalizeMinistryCv({ birthdate: "5.3.1995", passportNo: " ab 1234567" }).birthdate, "1995-03-05");
  assert.equal(c.normalizeMinistryCv({ passportNo: " ab 1234567" }).passportNo, "AB1234567");
  const old = { birthdate: "somewhere in 1990", passportNo: "bad" };
  assert.equal(c.validateMinistryCv(old, old), null);                                   // untouched -> allowed
  assert.equal(c.validateMinistryCv({ ...old, passportNo: "still bad" }, old).field, "passportNo"); // edited -> checked
});

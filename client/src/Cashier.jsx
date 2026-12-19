import { useState, useEffect, useCallback } from "react";
import QRCode from "qrcode";
import { useT } from "./theme.js";
import { inp, fmtMs, MoneyInput } from "./helpers.jsx";
import { cashierAPI, gaznaAPI } from "./api.js";

// ─── KASSA (cashier) ──────────────────────────────────────────────────────────
// CashierApp: the whole app for the "cashier" role (nothing else is reachable).
// KassaTab:   the finance manager / admin view inside Moliya (history + approve).
// Payments live in the normal transactions table; this screen only tags them.

const METHODS = {
  cash:     { label: "Naqd",     icon: "💵", c: "#059669" },
  terminal: { label: "Terminal", icon: "💳", c: "#7c3aed" },
  bank:     { label: "Bank",     icon: "🏦", c: "#2563eb" },
};
const DAY_STATUS = {
  open:      { label: "Ochiq",               c: "#64748b" },
  submitted: { label: "Tasdiqlash kutmoqda", c: "#d97706" },
  approved:  { label: "Tasdiqlangan",        c: "#16a34a" },
};
const fmtDay = (d) => (d ? String(d).slice(0, 10).split("-").reverse().join(".") : "");
const fmtTime = (iso) => {
  try { return new Date(iso).toLocaleTimeString("en-GB", { timeZone: "Asia/Tashkent", hour: "2-digit", minute: "2-digit" }); }
  catch { return ""; }
};
const signed = (n) => (n > 0 ? "+" : n < 0 ? "−" : "") + fmtMs(Math.abs(n));

function Chip({ c, children, title }) {
  return (
    <span title={title} style={{ fontSize: 10, fontWeight: 700, color: c, background: `${c}1f`, border: `1px solid ${c}44`,
      borderRadius: 6, padding: "2px 8px", whiteSpace: "nowrap" }}>{children}</span>
  );
}

function Seg({ options, value, onChange }) {
  const T = useT();
  return (
    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
      {options.map((o) => {
        const on = value === o.k;
        const c = o.c || T.accent;
        return (
          <button key={o.k} type="button" onClick={() => onChange(o.k)}
            style={{ flex: o.grow ? 1 : "0 0 auto", minHeight: 40, padding: "6px 14px", borderRadius: 9, fontSize: 12, fontWeight: 700, cursor: "pointer",
              fontFamily: "inherit", border: `1px solid ${on ? c : T.border}`, background: on ? `${c}1f` : "transparent", color: on ? c : T.muted }}>
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

const Label = ({ children }) => {
  const T = useT();
  return <div style={{ fontSize: 10, fontWeight: 700, color: T.muted, textTransform: "uppercase", letterSpacing: "0.05em", margin: "12px 0 5px" }}>{children}</div>;
};

// ─── Add a payment ───────────────────────────────────────────────────────────
function PaymentForm({ cfg, onSaved }) {
  const T = useT();
  const inpS = inp(T);
  const [q, setQ] = useState("");
  const [results, setResults] = useState([]);
  const [client, setClient] = useState(null);
  const [amount, setAmount] = useState("");
  const [category, setCategory] = useState(cfg.categories[0] || "Boshqa");
  const [method, setMethod] = useState("cash");
  const [account, setAccount] = useState("");
  const [reference, setReference] = useState("");
  const [note, setNote] = useState("");
  const [receipt, setReceipt] = useState("");
  const [uploading, setUploading] = useState(false);
  const [phoneOpen, setPhoneOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");
  const [okMsg, setOkMsg] = useState("");

  useEffect(() => {
    if (client || q.trim().length < 2) { setResults([]); return undefined; }
    const t = setTimeout(() => { cashierAPI.clients(q.trim()).then(setResults).catch(() => setResults([])); }, 300);
    return () => clearTimeout(t);
  }, [q, client]);

  const onFile = async (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    setUploading(true); setErr("");
    try { const r = await cashierAPI.uploadReceipt(f); setReceipt(r.url); }
    catch (ex) { setErr(ex.message); }
    setUploading(false);
  };

  const save = async (force) => {
    setErr(""); setOkMsg("");
    const amt = Number(amount);
    if (!client) return setErr("Mijozni tanlang");
    if (!amt || amt <= 0) return setErr("Summani kiriting");
    if (method !== "cash") {
      if (!account) return setErr("Hisobni tanlang");
    }
    setSaving(true);
    try {
      await cashierAPI.add({
        leadId: client.id, amount: amt, method, category, note,
        ...(method !== "cash" ? { account, reference: reference.trim(), receiptUrl: receipt || undefined } : {}),
        ...(force ? { force: true } : {}),
      });
      setOkMsg(`✓ Saqlandi: ${client.name} — ${fmtMs(amt)} so'm`);
      setClient(null); setQ(""); setAmount(""); setReference(""); setNote(""); setReceipt("");
      onSaved && onSaved();
    } catch (ex) {
      if (ex.duplicate && window.confirm(ex.message)) { setSaving(false); return save(true); }
      setErr(ex.message);
    }
    setSaving(false);
  };

  const card = { background: T.card, border: `1px solid ${T.border}`, borderRadius: 14, padding: "14px 16px", marginBottom: 14 };

  return (
    <div style={card}>
      <div style={{ fontSize: 13, fontWeight: 800, color: T.text }}>➕ Yangi to'lov</div>

      <Label>Mijoz</Label>
      {client ? (
        <div style={{ display: "flex", alignItems: "center", gap: 10, background: T.card2, borderRadius: 10, padding: "10px 12px" }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 13, fontWeight: 800, color: T.text }}>{client.name}</div>
            <div style={{ fontSize: 10, color: T.muted }}>{client.id} · {client.phone}{client.country ? " · " + client.country : ""} · {client.status}</div>
          </div>
          <button type="button" onClick={() => { setClient(null); setQ(""); }}
            style={{ border: `1px solid ${T.border}`, background: "transparent", color: T.muted, borderRadius: 8, padding: "6px 10px", fontSize: 11, cursor: "pointer", fontFamily: "inherit" }}>O'zgartirish</button>
        </div>
      ) : (
        <>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Ism, ID yoki telefon (kamida 2 belgi)…"
            style={{ ...inpS, height: 44, fontSize: 14 }} autoFocus />
          {results.length > 0 && (
            <div style={{ border: `1px solid ${T.border}`, borderRadius: 10, marginTop: 6, overflow: "hidden" }}>
              {results.map((r) => (
                <button key={r.id} type="button" onClick={() => setClient(r)}
                  style={{ display: "flex", width: "100%", textAlign: "left", gap: 10, alignItems: "center", padding: "10px 12px", border: "none",
                    borderBottom: `1px solid ${T.border}`, background: T.card, cursor: "pointer", fontFamily: "inherit" }}>
                  <span style={{ flex: 1, minWidth: 0 }}>
                    <span style={{ display: "block", fontSize: 13, fontWeight: 700, color: T.text }}>{r.name}</span>
                    <span style={{ display: "block", fontSize: 10, color: T.muted }}>{r.id} · {r.phone} · {r.status}</span>
                  </span>
                  <span style={{ fontSize: 10, color: T.muted, whiteSpace: "nowrap" }}>jami: {fmtMs(r.totalIncome)}</span>
                </button>
              ))}
            </div>
          )}
        </>
      )}

      <Label>Summa (so'm)</Label>
      <MoneyInput value={amount} onChange={setAmount} placeholder="0"
        style={{ ...inpS, height: 48, fontSize: 20, fontWeight: 800, textAlign: "right" }} />

      <Label>To'lov turi</Label>
      <Seg value={category} onChange={setCategory} options={cfg.categories.map((c) => ({ k: c, label: c }))} />

      <Label>To'lov usuli</Label>
      <Seg value={method} onChange={(m) => { setMethod(m); if (m === "cash") { setAccount(""); } }}
        options={cfg.methods.map((m) => ({ k: m, label: `${METHODS[m].icon} ${METHODS[m].label}`, c: METHODS[m].c, grow: true }))} />

      {method !== "cash" && (
        <>
          <Label>Hisob</Label>
          <Seg value={account} onChange={setAccount} options={cfg.accounts.map((a) => ({ k: a, label: a }))} />
          <Label>Chek / hujjat raqami (ixtiyoriy)</Label>
          <input value={reference} onChange={(e) => setReference(e.target.value)} placeholder="Terminal cheki yoki bank hujjati raqami"
            style={{ ...inpS, height: 42 }} />
          <Label>Chek rasmi (ixtiyoriy)</Label>
          {receipt && /\.(jpe?g|png|gif)$/i.test(receipt) && (
            <div style={{ margin: "6px 0" }}><img src={receipt} alt="Chek" style={{ maxHeight: 140, borderRadius: 8, border: `1px solid ${T.border}` }} /></div>
          )}
          {phoneOpen
            ? <PhoneCapture onDone={(u) => { setReceipt(u); setPhoneOpen(false); }} onCancel={() => setPhoneOpen(false)} />
            : <button type="button" onClick={() => setPhoneOpen(true)}
                style={{ display: "block", width: "100%", height: 42, borderRadius: 10, border: `1px solid ${T.border}`, background: T.card2, color: T.text, fontSize: 13, fontWeight: 700, cursor: "pointer", fontFamily: "inherit", marginBottom: 6 }}>
                📱 {receipt ? "Qayta olish (telefon bilan)" : "Telefon bilan chek rasmini olish (QR)"}
              </button>}
          <div style={{ fontSize: 10, color: T.muted, margin: "2px 0" }}>yoki fayldan:</div>
          <input type="file" accept="image/*,application/pdf" capture="environment" onChange={onFile} style={{ fontSize: 12, color: T.text }} />
          {uploading && <span style={{ fontSize: 11, color: T.muted }}> yuklanmoqda…</span>}
          {receipt && <span style={{ fontSize: 11, color: "#16a34a" }}> ✓ yuklandi</span>}
        </>
      )}

      <Label>Izoh (ixtiyoriy)</Label>
      <input value={note} onChange={(e) => setNote(e.target.value)} style={{ ...inpS, height: 40 }} />

      {err && <div style={{ marginTop: 10, color: T.red, fontSize: 12, fontWeight: 600 }}>⚠️ {err}</div>}
      {okMsg && <div style={{ marginTop: 10, color: "#16a34a", fontSize: 12, fontWeight: 700 }}>{okMsg}</div>}
      <button type="button" disabled={saving || uploading} onClick={() => save(false)}
        style={{ marginTop: 14, width: "100%", height: 48, borderRadius: 11, border: "none", background: T.accent, color: "#fff", fontSize: 14,
          fontWeight: 800, cursor: saving ? "wait" : "pointer", opacity: saving || uploading ? 0.6 : 1, fontFamily: "inherit" }}>
        {saving ? "Saqlanmoqda…" : "💾 Saqlash"}
      </button>
    </div>
  );
}

// Phone-camera check photo: shows a one-time QR code; the phone that scans it takes the photo and the
// computer picks it up here (polling). The file is stored like any other receipt, so onDone just gets its URL.
function PhoneCapture({ onDone, onCancel }) {
  const T = useT();
  const [qr, setQr] = useState("");
  const [msg, setMsg] = useState("");
  const [round, setRound] = useState(0);
  useEffect(() => {
    let dead = false, timer = null;
    setQr(""); setMsg("");
    (async () => {
      try {
        const s = await cashierAPI.receiptSession();
        const img = await QRCode.toDataURL(s.url, { width: 220, margin: 1 });
        if (dead) return;
        setQr(img);
        const started = Date.now();
        const tick = async () => {
          if (dead) return;
          try {
            const st = await cashierAPI.receiptSessionStatus(s.token);
            if (st.status === "done") { onDone(st.url); return; }
          } catch (e) { if (!dead) { setMsg("Havola eskirdi — yangisini oching"); return; } }
          if (Date.now() - started > (s.expiresInSec || 600) * 1000) { setMsg("Vaqt tugadi — yangi QR kod oching"); return; }
          timer = setTimeout(tick, 2000);
        };
        timer = setTimeout(tick, 2000);
      } catch (e) { if (!dead) setMsg(e.message || "QR kod yaratib bo'lmadi"); }
    })();
    return () => { dead = true; if (timer) clearTimeout(timer); };
  }, [round]);
  return (
    <div style={{ border: `1px solid ${T.border}`, borderRadius: 12, padding: 12, marginTop: 6, textAlign: "center", background: T.card2 }}>
      <div style={{ fontSize: 12, color: T.text, fontWeight: 700, marginBottom: 6 }}>📱 Telefon kamerasi bilan skanerlang</div>
      {qr ? <img src={qr} alt="QR" width={200} height={200} style={{ background: "#fff", borderRadius: 8, padding: 6 }} /> : <div style={{ height: 200, color: T.muted, fontSize: 12, paddingTop: 80 }}>{msg || "Tayyorlanmoqda…"}</div>}
      <div style={{ fontSize: 11, color: msg && qr ? T.red : T.muted, margin: "6px 0" }}>{msg && qr ? msg : "Rasm olingach, bu yerda o'zi paydo bo'ladi (10 daqiqa ichida)."}</div>
      <div style={{ display: "flex", gap: 8, justifyContent: "center" }}>
        <button type="button" onClick={() => setRound((r) => r + 1)} style={{ border: `1px solid ${T.border}`, background: "transparent", color: T.text, borderRadius: 8, padding: "6px 10px", fontSize: 11, cursor: "pointer", fontFamily: "inherit" }}>Yangi QR</button>
        <button type="button" onClick={onCancel} style={{ border: `1px solid ${T.border}`, background: "transparent", color: T.muted, borderRadius: 8, padding: "6px 10px", fontSize: 11, cursor: "pointer", fontFamily: "inherit" }}>Yopish</button>
      </div>
    </div>
  );
}

// ─── Totals + list ───────────────────────────────────────────────────────────
function TotalsBar({ summary }) {
  const T = useT();
  const items = [
    ["JAMI", summary.total, T.text, `${summary.count} ta`],
    ["💵 NAQD", summary.cash, METHODS.cash.c],
    ["💳 TERMINAL", summary.terminal, METHODS.terminal.c],
    ["🏦 BANK", summary.bank, METHODS.bank.c],
  ];
  return (
    <div style={{ marginBottom: 14 }}>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(130px,1fr))", gap: 8 }}>
        {items.map(([lb, v, c, sub]) => (
          <div key={lb} style={{ background: T.card, border: `1px solid ${T.border}`, borderRadius: 12, padding: "10px 12px" }}>
            <div style={{ fontSize: 9, fontWeight: 700, color: T.muted, letterSpacing: "0.06em" }}>{lb}</div>
            <div style={{ fontSize: 17, fontWeight: 900, color: c }}>{fmtMs(v)}</div>
            {sub && <div style={{ fontSize: 9, color: T.muted }}>{sub}</div>}
          </div>
        ))}
      </div>
      {Object.keys(summary.byAccount || {}).length > 0 && (
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 8 }}>
          {Object.entries(summary.byAccount).map(([a, v]) => <Chip key={a} c="#64748b">Hisob {a}: {fmtMs(v)}</Chip>)}
        </div>
      )}
    </div>
  );
}

function DayTable({ payments }) {
  const T = useT();
  const th = { textAlign: "left", fontSize: 9, fontWeight: 700, color: T.muted, textTransform: "uppercase", padding: "8px 10px", whiteSpace: "nowrap", borderBottom: `1px solid ${T.border}` };
  const td = { fontSize: 12, padding: "8px 10px", color: T.text, borderBottom: `1px solid ${T.border}`, verticalAlign: "top" };
  if (!payments.length) return <div style={{ textAlign: "center", color: T.muted, fontSize: 12, padding: 24 }}>Bu kunda to'lov yo'q</div>;
  return (
    <div style={{ background: T.card, border: `1px solid ${T.border}`, borderRadius: 12, overflowX: "auto", marginBottom: 14 }}>
      <table style={{ width: "100%", borderCollapse: "collapse", minWidth: 640 }}>
        <thead><tr>{["Vaqt", "Kim to'ladi", "Summa", "Usul", "Hisob / chek", "Tur", "Holat", "Kassir"].map((h) => <th key={h} style={th}>{h}</th>)}</tr></thead>
        <tbody>
          {payments.map((p) => {
            const m = METHODS[p.method] || METHODS.cash;
            return (
              <tr key={p.id}>
                <td style={{ ...td, whiteSpace: "nowrap", color: T.muted }}>{fmtTime(p.createdAt)}</td>
                <td style={td}>{p.leadName || p.leadId}<div style={{ fontSize: 10, color: T.muted }}>{p.leadId}</div></td>
                <td style={{ ...td, fontWeight: 800, color: "#16a34a", whiteSpace: "nowrap", textAlign: "right" }}>{fmtMs(p.amount)}</td>
                <td style={td}><Chip c={m.c}>{m.icon} {m.label}</Chip></td>
                <td style={td}>
                  {p.account ? <span style={{ fontWeight: 700 }}>{p.account}</span> : "—"}
                  {p.reference && <div style={{ fontSize: 10, color: T.muted }}>{p.reference}</div>}
                  {p.receiptUrl && <a href={/^https?:/.test(p.receiptUrl) ? p.receiptUrl : `${import.meta.env.VITE_API_URL || ""}${p.receiptUrl}`} target="_blank" rel="noreferrer" style={{ fontSize: 10, color: T.accent }}>📎 chek</a>}
                </td>
                <td style={{ ...td, color: T.muted }}>{p.category}</td>
                <td style={td}>{p.status === "approved" ? <Chip c="#16a34a">Tasdiqlangan</Chip> : <Chip c="#d97706">Kutmoqda</Chip>}</td>
                <td style={{ ...td, color: T.muted }}>{p.cashierName}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

// ─── Closing the day / approving it ──────────────────────────────────────────
function CloseBox({ day, summary, onDone }) {
  const T = useT();
  const inpS = inp(T);
  const [counted, setCounted] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const has = counted !== "";
  const diff = has ? Number(counted) - summary.cash : 0;
  const submit = async () => {
    setErr("");
    if (!has) return setErr("Sanalgan naqd pulni kiriting (0 bo'lsa ham)");
    if (diff !== 0 && note.trim().length < 3) return setErr("Naqd pul kassadagi bilan mos emas: izoh yozing");
    if (!window.confirm(`${fmtDay(day)} kunini yopasizmi?\nYopilgandan keyin yangi to'lov kiritib bo'lmaydi.`)) return;
    setBusy(true);
    try { await cashierAPI.close({ day, countedCash: Number(counted), note }); onDone && onDone(); }
    catch (ex) { setErr(ex.message); }
    setBusy(false);
  };
  return (
    <div style={{ background: T.card, border: `1px solid ${T.border}`, borderRadius: 14, padding: "14px 16px", marginBottom: 14 }}>
      <div style={{ fontSize: 13, fontWeight: 800, color: T.text }}>🔒 Kunni yopish</div>
      <div style={{ fontSize: 11, color: T.muted, marginTop: 4 }}>Kassadagi naqd pulni sanang. Tizim bo'yicha naqd: <b style={{ color: METHODS.cash.c }}>{fmtMs(summary.cash)}</b> so'm</div>
      <Label>Sanalgan naqd pul</Label>
      <MoneyInput value={counted} onChange={setCounted} placeholder="0" style={{ ...inpS, height: 46, fontSize: 18, fontWeight: 800, textAlign: "right" }} />
      {has && <div style={{ marginTop: 6, fontSize: 12, fontWeight: 700, color: diff === 0 ? "#16a34a" : T.red }}>{diff === 0 ? "✓ Mos keladi" : `Farq: ${signed(diff)} so'm`}</div>}
      {has && diff !== 0 && (<><Label>Izoh (farq sababi)</Label><input value={note} onChange={(e) => setNote(e.target.value)} style={{ ...inpS, height: 40 }} /></>)}
      {err && <div style={{ marginTop: 8, color: T.red, fontSize: 12, fontWeight: 600 }}>⚠️ {err}</div>}
      <button type="button" disabled={busy} onClick={submit}
        style={{ marginTop: 12, width: "100%", height: 46, borderRadius: 11, border: "none", background: "#d97706", color: "#fff", fontSize: 14, fontWeight: 800, cursor: "pointer", opacity: busy ? 0.6 : 1, fontFamily: "inherit" }}>
        Kunni yopish va tasdiqlashga yuborish
      </button>
    </div>
  );
}

function ClosingPanel({ day, closing, summary, cfg, onDone }) {
  const T = useT();
  const inpS = inp(T);
  const [recount, setRecount] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const has = recount !== "";
  const diff = has ? Number(recount) - summary.cash : 0;
  const card = { background: T.card, border: `1px solid ${T.border}`, borderRadius: 14, padding: "14px 16px", marginBottom: 14 };
  const row = (k, v) => <div style={{ fontSize: 12, color: T.text, marginTop: 4 }}><span style={{ color: T.muted }}>{k}: </span>{v}</div>;

  const approve = async () => {
    setErr("");
    if (!has) return setErr("Qayta sanalgan naqd pulni kiriting (0 bo'lsa ham)");
    if (diff !== 0 && note.trim().length < 3) return setErr("Farq bor: izoh yozing");
    if (!window.confirm(`${fmtDay(day)} kunini tasdiqlaysizmi? Tasdiqlangandan keyin to'lovlarni o'zgartirib bo'lmaydi.`)) return;
    setBusy(true);
    try { await cashierAPI.approve(day, { recountedCash: Number(recount), note }); onDone && onDone(); }
    catch (ex) { setErr(ex.message); }
    setBusy(false);
  };
  const reopen = async () => {
    const reason = window.prompt("Kunni qayta ochish sababi (kamida 5 belgi):");
    if (!reason) return;
    try { await cashierAPI.reopen(day, { reason }); onDone && onDone(); } catch (ex) { alert(ex.message); }
  };

  return (
    <div style={card}>
      <div style={{ fontSize: 13, fontWeight: 800, color: T.text }}>🧾 Kassa yopilishi</div>
      {row("Yopgan", `${closing.submitted_name || "—"}, ${fmtTime(closing.submitted_at)}`)}
      {row("Kassir sanagan naqd", `${fmtMs(closing.counted_cash)} so'm`)}
      {closing.cashier_note && row("Kassir izohi", closing.cashier_note)}

      {closing.status === "approved" ? (
        <>
          <div style={{ borderTop: `1px solid ${T.border}`, margin: "10px 0" }} />
          {row("Tasdiqladi", closing.auto_approved ? `Avtomatik (hisob mos keldi), ${fmtTime(closing.approved_at)}` : `${closing.approved_name || "—"}, ${fmtTime(closing.approved_at)}`)}
          {row("Qayta sanalgan naqd", `${fmtMs(closing.recounted_cash)} so'm`)}
          {row("Farq", <b style={{ color: Number(closing.difference) === 0 ? "#16a34a" : T.red }}>{Number(closing.difference) === 0 ? "yo'q ✓" : `${signed(Number(closing.difference))} so'm`}</b>)}
          {closing.approver_note && row("Izoh", closing.approver_note)}
          {cfg.canReopen && (
            <button type="button" onClick={reopen}
              style={{ marginTop: 12, border: `1px solid ${T.border}`, background: "transparent", color: T.muted, borderRadius: 9, padding: "8px 14px", fontSize: 12, cursor: "pointer", fontFamily: "inherit" }}>↩ Kunni qayta ochish (admin)</button>
          )}
        </>
      ) : cfg.canApprove ? (
        <>
          <div style={{ borderTop: `1px solid ${T.border}`, margin: "10px 0" }} />
          <div style={{ fontSize: 11, color: T.muted }}>Naqd pulni qayta sanang. Tizim bo'yicha naqd: <b style={{ color: METHODS.cash.c }}>{fmtMs(summary.cash)}</b> so'm. Terminal va bank to'lovlarini chek/hisob bilan solishtiring.</div>
          <Label>Qayta sanalgan naqd pul</Label>
          <MoneyInput value={recount} onChange={setRecount} placeholder="0" style={{ ...inpS, height: 46, fontSize: 18, fontWeight: 800, textAlign: "right" }} />
          {has && <div style={{ marginTop: 6, fontSize: 12, fontWeight: 700, color: diff === 0 ? "#16a34a" : T.red }}>{diff === 0 ? "✓ Mos keladi" : `Farq: ${signed(diff)} so'm`}</div>}
          {has && diff !== 0 && (<><Label>Izoh (farq sababi)</Label><input value={note} onChange={(e) => setNote(e.target.value)} style={{ ...inpS, height: 40 }} /></>)}
          {err && <div style={{ marginTop: 8, color: T.red, fontSize: 12, fontWeight: 600 }}>⚠️ {err}</div>}
          <button type="button" disabled={busy} onClick={approve}
            style={{ marginTop: 12, width: "100%", height: 46, borderRadius: 11, border: "none", background: "#16a34a", color: "#fff", fontSize: 14, fontWeight: 800, cursor: "pointer", opacity: busy ? 0.6 : 1, fontFamily: "inherit" }}>
            ✅ Tasdiqlash
          </button>
        </>
      ) : (
        <div style={{ marginTop: 10 }}><Chip c="#d97706">Moliya menejer yoki admin tasdiqlashini kutmoqda</Chip></div>
      )}
    </div>
  );
}

// ─── Drawer ledger: opening + received - handed to G'azna = closing ──────────
function LedgerBox({ data, canEnter, isToday, onChanged, accounts = [] }) {
  const T = useT();
  const inpS = inp(T);
  const [method, setMethod] = useState("cash");
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const L = data.ledger;
  const [hAccount, setHAccount] = useState("");
  if (!L) return null;
  const byAcc = L.terminalByAccount || {};
  const accKeys = [...accounts, ...Object.keys(byAcc).filter((a) => !accounts.includes(a))];
  const open = canEnter && isToday && !data.closing;
  const card = { background: T.card, border: `1px solid ${T.border}`, borderRadius: 14, padding: "14px 16px", marginBottom: 14 };
  const th = { fontSize: 9, fontWeight: 700, color: T.muted, textTransform: "uppercase", padding: "6px 8px", textAlign: "right" };
  const td = { fontSize: 13, padding: "8px", textAlign: "right", color: T.text, borderTop: `1px solid ${T.border}` };
  const give = async () => {
    setErr("");
    const amt = Number(amount);
    if (!amt || amt <= 0) return setErr("Summani kiriting");
    if (amt > L[method].closing) return setErr(`Kassada yetarli emas: ${fmtMs(L[method].closing)} so'm bor`);
    if (method === "terminal") {
      if (!hAccount) return setErr("Qaysi hisobdagi terminal pulini topshiryapsiz? Hisobni tanlang");
      const have = (byAcc[hAccount] || { closing: 0 }).closing;
      if (amt > have) return setErr(`${hAccount} hisobida yetarli emas: ${fmtMs(have)} so'm bor`);
    }
    if (!window.confirm(`${fmtMs(amt)} so'm ${method === "cash" ? "naqd" : `terminal (${hAccount})`} G'aznaga topshirilsinmi?`)) return;
    setBusy(true);
    try { await cashierAPI.handover({ method, amount: amt, note, ...(method === "terminal" ? { account: hAccount } : {}) }); setAmount(""); setNote(""); onChanged && onChanged(); }
    catch (ex) { setErr(ex.message); }
    setBusy(false);
  };
  const undo = async (id) => {
    if (!window.confirm("Bu topshirishni bekor qilasizmi?")) return;
    try { await cashierAPI.undoHandover(id); onChanged && onChanged(); } catch (ex) { alert(ex.message); }
  };
  return (
    <div style={card}>
      <div style={{ fontSize: 13, fontWeight: 800, color: T.text }}>🧮 Kassa hisobi</div>
      <div style={{ overflowX: "auto" }}>
        <table style={{ width: "100%", borderCollapse: "collapse", minWidth: 420 }}>
          <thead><tr><th style={{ ...th, textAlign: "left" }}></th>{["Kun boshi", "Kirim", "G'aznaga", "Kun oxiri"].map((h) => <th key={h} style={th}>{h}</th>)}</tr></thead>
          <tbody>
            {["cash", "terminal"].map((m) => (
              <tr key={m}>
                <td style={{ ...td, textAlign: "left", fontWeight: 800, color: METHODS[m].c }}>{METHODS[m].icon} {METHODS[m].label}</td>
                <td style={td}>{fmtMs(L[m].opening)}</td>
                <td style={{ ...td, color: "#16a34a" }}>+{fmtMs(L[m].income)}</td>
                <td style={{ ...td, color: "#d97706" }}>−{fmtMs(L[m].handed)}</td>
                <td style={{ ...td, fontWeight: 900 }}>{fmtMs(L[m].closing)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {Object.keys(byAcc).length > 0 && (
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 8 }}>
          {Object.entries(byAcc).map(([a, v]) => <span key={a} style={{ fontSize: 11, fontWeight: 700, color: METHODS.terminal.c }}>💳 {a}: {fmtMs(v.closing)}</span>)}
        </div>
      )}
      <div style={{ fontSize: 10, color: T.muted, marginTop: 6 }}>Bank to'lovlari to'g'ridan-to'g'ri bankka tushadi, kassaga kirmaydi. G'aznaga topshirish xarajat emas.</div>

      {(data.handovers || []).length > 0 && (
        <div style={{ marginTop: 10 }}>
          {data.handovers.map((h) => (
            <div key={h.id} style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 12, padding: "5px 0", borderTop: `1px solid ${T.border}`, color: T.text }}>
              <span style={{ color: T.muted, width: 44 }}>{fmtTime(h.createdAt)}</span>
              <span style={{ flex: 1 }}>{METHODS[h.method].icon} {fmtMs(h.amount)} so'm → G'azna{h.note ? ` · ${h.note}` : ""}</span>
              <Chip c={h.status === "confirmed" ? "#16a34a" : h.status === "rejected" ? "#dc2626" : "#d97706"}>
                {h.status === "confirmed" ? "Qabul qilindi" : h.status === "rejected" ? "Rad etildi" : "Kutmoqda"}</Chip>
              {open && h.status === "pending" && <button type="button" onClick={() => undo(h.id)}
                style={{ border: `1px solid ${T.border}`, background: "transparent", color: T.muted, borderRadius: 7, padding: "3px 8px", fontSize: 11, cursor: "pointer", fontFamily: "inherit" }}>Bekor</button>}
            </div>
          ))}
        </div>
      )}

      {open && (
        <>
          <Label>G'aznaga topshirish</Label>
          <Seg value={method} onChange={setMethod} options={["cash", "terminal"].map((m) => ({ k: m, label: `${METHODS[m].icon} ${METHODS[m].label}`, c: METHODS[m].c, grow: true }))} />
          {method === "terminal" && (
            <>
              <Label>Qaysi hisobdagi terminal puli</Label>
              <Seg value={hAccount} onChange={setHAccount} options={accKeys.map((a) => ({ k: a, label: `${a} · ${fmtMs((byAcc[a] || { closing: 0 }).closing)}` }))} />
            </>
          )}
          <div style={{ height: 8 }} />
          <MoneyInput value={amount} onChange={setAmount} placeholder="0" style={{ ...inpS, height: 44, fontSize: 18, fontWeight: 800, textAlign: "right" }} />
          <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Izoh (ixtiyoriy)" style={{ ...inpS, height: 38, marginTop: 8 }} />
          {err && <div style={{ marginTop: 8, color: T.red, fontSize: 12, fontWeight: 600 }}>⚠️ {err}</div>}
          <button type="button" disabled={busy} onClick={give}
            style={{ marginTop: 10, width: "100%", height: 44, borderRadius: 11, border: "none", background: "#7c3aed", color: "#fff", fontSize: 14, fontWeight: 800, cursor: "pointer", opacity: busy ? 0.6 : 1, fontFamily: "inherit" }}>
            📤 G'aznaga topshirish
          </button>
        </>
      )}
    </div>
  );
}

// ─── One day ──
function DayView({ day, cfg, onChanged }) {
  const T = useT();
  const [data, setData] = useState(null);
  const [err, setErr] = useState("");
  const load = useCallback(() => {
    setErr("");
    return cashierAPI.day(day).then(setData).catch((e) => setErr(e.message));
  }, [day]);
  useEffect(() => { setData(null); load(); }, [load]);
  const changed = () => { load(); onChanged && onChanged(); };

  if (err) return <div style={{ color: T.red, fontSize: 12, padding: 12 }}>⚠️ {err}</div>;
  if (!data) return <div style={{ color: T.muted, fontSize: 12, padding: 12 }}>Yuklanmoqda…</div>;
  const status = data.closing ? data.closing.status : "open";
  const isToday = data.day === data.today;
  return (
    <div>
      <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 12, flexWrap: "wrap" }}>
        <div style={{ fontSize: 16, fontWeight: 900, color: T.text }}>{fmtDay(data.day)}{isToday ? " · bugun" : ""}</div>
        <Chip c={DAY_STATUS[status].c}>{DAY_STATUS[status].label}</Chip>
      </div>
      {cfg.canEnter && isToday && !data.closing && <PaymentForm cfg={cfg} onSaved={changed} />}
      <TotalsBar summary={data.summary} />
      <LedgerBox data={data} canEnter={cfg.canEnter} isToday={isToday} onChanged={changed} accounts={cfg.accounts || []} />
      <DayTable payments={data.payments} />
      {cfg.canEnter && !data.closing && data.payments.length > 0 && <CloseBox day={data.day} summary={{ ...data.summary, cash: data.ledger ? data.ledger.cash.closing : data.summary.cash }} onDone={changed} />}
      {data.closing && <ClosingPanel day={data.day} closing={data.closing} summary={{ ...data.summary, cash: data.ledger ? data.ledger.cash.closing : data.summary.cash }} cfg={cfg} onDone={changed} />}
    </div>
  );
}

// ─── History list ────────────────────────────────────────────────────────────
function HistoryList({ selected, onSelect, refreshKey }) {
  const T = useT();
  const [data, setData] = useState(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    cashierAPI.closings().then((d) => { setData(d); setErr(""); }).catch((e) => setErr(e.message));
  }, [refreshKey]);
  if (err) return <div style={{ color: T.red, fontSize: 12 }}>⚠️ {err}</div>;
  if (!data) return <div style={{ color: T.muted, fontSize: 12 }}>Yuklanmoqda…</div>;
  if (!data.days.length) return <div style={{ color: T.muted, fontSize: 12, padding: 16, textAlign: "center" }}>Hali kassa yozuvlari yo'q</div>;
  return (
    <div style={{ background: T.card, border: `1px solid ${T.border}`, borderRadius: 12, overflow: "hidden", marginBottom: 14 }}>
      {data.days.map((d) => {
        const st = DAY_STATUS[d.status] || DAY_STATUS.open;
        const on = selected === d.day;
        return (
          <button key={d.day} type="button" onClick={() => onSelect(d.day)}
            style={{ display: "flex", width: "100%", gap: 10, alignItems: "center", textAlign: "left", padding: "10px 12px", border: "none",
              borderBottom: `1px solid ${T.border}`, background: on ? `${T.accent}14` : "transparent", cursor: "pointer", fontFamily: "inherit" }}>
            <span style={{ width: 78, fontSize: 13, fontWeight: 800, color: T.text }}>{fmtDay(d.day).slice(0, 5)}</span>
            <span style={{ flex: 1, minWidth: 0 }}>
              <span style={{ display: "block", fontSize: 12, fontWeight: 700, color: T.text }}>{fmtMs(d.total)} so'm <span style={{ color: T.muted, fontWeight: 400 }}>· {d.count} ta</span></span>
              <span style={{ display: "block", fontSize: 10, color: T.muted }}>
                💵 {fmtMs(d.cash)} · 💳 {fmtMs(d.terminal)} · 🏦 {fmtMs(d.bank)}
                {d.difference != null && Number(d.difference) !== 0 && <b style={{ color: T.red }}> · farq {signed(Number(d.difference))}</b>}
              </span>
            </span>
            <Chip c={st.c}>{st.label}</Chip>
          </button>
        );
      })}
    </div>
  );
}

function useCfg() {
  const [cfg, setCfg] = useState(null);
  const [err, setErr] = useState("");
  useEffect(() => { cashierAPI.config().then(setCfg).catch((e) => setErr(e.message)); }, []);
  return { cfg, err };
}

// ─── Finance manager / admin view (inside Moliya) ────────────────────────────
function KassaTab() {
  const T = useT();
  const { cfg, err } = useCfg();
  const [selected, setSelected] = useState(null);
  const [key, setKey] = useState(0);
  useEffect(() => {
    if (!cfg || selected) return;
    cashierAPI.closings().then((d) => {
      const waiting = d.days.find((x) => x.status === "submitted") || d.days.find((x) => x.status === "open");
      setSelected(waiting ? waiting.day : cfg.today);
    }).catch(() => setSelected(cfg.today));
  }, [cfg, selected]);
  if (err) return <div style={{ color: T.red, fontSize: 12 }}>⚠️ {err}</div>;
  if (!cfg || !selected) return <div style={{ color: T.muted, fontSize: 12 }}>Yuklanmoqda…</div>;
  return (
    <div style={{ maxWidth: 900, margin: "0 auto" }}>
      <div style={{ fontSize: 15, fontWeight: 900, color: T.text, marginBottom: 4 }}>🧾 Kassa tarixi</div>
      <div style={{ fontSize: 11, color: T.muted, marginBottom: 12 }}>
        Har kuni kassir yopadi, moliya menejer yoki admin naqd pulni qayta sanab tasdiqlaydi. Tasdiqlangan kunni o'zgartirib bo'lmaydi.
      </div>
      <HistoryList selected={selected} onSelect={setSelected} refreshKey={key} />
      <DayView day={selected} cfg={cfg} onChanged={() => setKey((k) => k + 1)} />
    </div>
  );
}

// ─── G'AZNA (Moliya manager's safe) ──────────────────────────────────────────
function GaznaTab() {
  const T = useT();
  const inpS = inp(T);
  const [d, setD] = useState(null);
  const [err, setErr] = useState("");
  const [dAccount, setDAccount] = useState("");
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [open, setOpen] = useState("");
  const [openAcc, setOpenAcc] = useState({});
  const [openDebt, setOpenDebt] = useState({});
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => gaznaAPI.get().then((x) => { setD(x); setErr(""); }).catch((e) => setErr(e.message)), []);
  useEffect(() => { load(); }, [load]);
  if (err && !d) return <div style={{ color: T.red, fontSize: 12 }}>⚠️ {err}</div>;
  if (!d) return <div style={{ color: T.muted, fontSize: 12 }}>Yuklanmoqda…</div>;
  const s = d.state;
  const card = { background: T.card, border: `1px solid ${T.border}`, borderRadius: 14, padding: "14px 16px", marginBottom: 14 };
  const run = async (fn) => { setBusy(true); setErr(""); try { await fn(); await load(); } catch (ex) { setErr(ex.message); } setBusy(false); };
  const confirm = (h) => window.confirm(`${fmtMs(h.amount)} so'm ${h.method === "cash" ? "naqd" : "terminal"} pulni qabul qildingizmi? Pulni sanab ko'ring.`) && run(() => gaznaAPI.confirm(h.id));
  const reject = (h) => { const r = window.prompt("Rad etish sababi:"); if (r) run(() => gaznaAPI.reject(h.id, r)); };
  const deposit = () => {
    const amt = Number(amount);
    if (!amt || amt <= 0) return setErr("Summani kiriting");
    if (!dAccount) return setErr("Qaysi hisobga topshirilganini tanlang");
    if (!window.confirm(`${fmtMs(amt)} so'm terminal puli ${dAccount} hisobiga topshirildimi?`)) return;
    run(async () => { await gaznaAPI.deposit({ method: "terminal", account: dAccount, amount: amt, note }); setAmount(""); setNote(""); });
  };
  const box = (lb, v, c, sub) => (
    <div style={{ background: T.card, border: `1px solid ${T.border}`, borderRadius: 12, padding: "10px 12px" }}>
      <div style={{ fontSize: 9, fontWeight: 700, color: T.muted, letterSpacing: "0.06em" }}>{lb}</div>
      <div style={{ fontSize: 18, fontWeight: 900, color: c }}>{fmtMs(v)}</div>
      {sub && <div style={{ fontSize: 9, color: T.muted }}>{sub}</div>}
    </div>
  );
  const log = [
    ...d.deposits.map((x) => ({ at: x.createdAt, t: `🏦 Bankka${x.account ? ` (${x.account})` : ""}: ${METHODS[x.method].icon} ${fmtMs(x.amount)} so'm`, w: x.byName })),
    ...d.recent.map((x) => ({ at: x.at, t: `${x.status === "confirmed" ? "✅ Qabul" : "✖ Rad"}: ${METHODS[x.method].icon} ${fmtMs(x.amount)} so'm (${x.byName || "—"})${x.account ? ` · ${x.account}` : ""}${x.reason ? " — " + x.reason : ""}`, w: x.confName })),
  ].sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, 25);
  return (
    <div style={{ maxWidth: 900, margin: "0 auto" }}>
      <div style={{ fontSize: 15, fontWeight: 900, color: T.text, marginBottom: 4 }}>🏛 G'azna</div>
      <div style={{ fontSize: 11, color: T.muted, marginBottom: 12 }}>Kassir topshirgan pul shu yerda qabul qilinadi. Terminal puli bankka topshirilmaguncha bank oldidagi qarz hisoblanadi.</div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(150px,1fr))", gap: 8, marginBottom: 14 }}>
        {box("💵 NAQD (G'aznada)", s.cash, METHODS.cash.c, `jami kirim ${fmtMs(s.cashIn)} · xarajat ${fmtMs(s.expenses)}`)}
        {box("💳 TERMINAL (bank oldidagi qarz)", s.terminalDebt, METHODS.terminal.c, `shundan hozir G'aznada: ${fmtMs(s.terminalOnHand)}`)}
        {Object.entries(s.accountBalances || {}).map(([a, v]) => box(`🏦 ${a} (bank hisobi)`, v.balance, v.balance < 0 ? T.red : "#2563eb",
          `boshida ${fmtMs(v.opening)} · bank kirim +${fmtMs(v.bankIn)} · bank chiqim −${fmtMs(v.bankOut)}${v.terminalPaidIn ? ` · terminaldan +${fmtMs(v.terminalPaidIn)}` : ""}${v.terminalSpent ? ` · terminal xarajat ${fmtMs(v.terminalSpent)}` : ""}`))}
        {Object.entries(s.debtByAccount || {}).filter(([, v]) => v !== 0).map(([a, v]) => box(`🏦 ${a} oldidagi qarz`, v, METHODS.terminal.c, "bankka topshirilishi kerak"))}
        {s.borrowedReal > 0 && box("↔ Terminaldan olingan", s.borrowedReal, "#d97706", "xarajat uchun ishlatilgan, bankka qaytariladi")}
        {s.shortfall > 0 && box("❗ Hisobda tushuntirilmagan kamomad", s.shortfall, T.red, "boshlang'ich naqdni yoki topshirishlarni tekshiring")}
      </div>
      {err && <div style={{ color: T.red, fontSize: 12, fontWeight: 600, marginBottom: 10 }}>⚠️ {err}</div>}

      <div style={card}>
        <div style={{ fontSize: 13, fontWeight: 800, color: T.text }}>📥 Kassirdan qabul qilish</div>
        {d.pending.length === 0 && <div style={{ fontSize: 12, color: T.muted, marginTop: 8 }}>Kutayotgan topshirish yo'q</div>}
        {d.pending.map((h) => (
          <div key={h.id} style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", padding: "8px 0", borderTop: `1px solid ${T.border}`, marginTop: 8 }}>
            <div style={{ flex: 1, minWidth: 160 }}>
              <div style={{ fontSize: 14, fontWeight: 800, color: METHODS[h.method].c }}>{METHODS[h.method].icon} {fmtMs(h.amount)} so'm{h.account ? ` · ${h.account}` : ""}</div>
              <div style={{ fontSize: 10, color: T.muted }}>{h.byName} · {fmtDay(h.day)} {fmtTime(h.createdAt)}{h.note ? ` · ${h.note}` : ""}</div>
            </div>
            <button type="button" disabled={busy} onClick={() => confirm(h)} style={{ border: "none", background: "#16a34a", color: "#fff", borderRadius: 9, padding: "9px 14px", fontSize: 12, fontWeight: 800, cursor: "pointer", fontFamily: "inherit" }}>✅ Qabul qildim</button>
            <button type="button" disabled={busy} onClick={() => reject(h)} style={{ border: `1px solid ${T.border}`, background: "transparent", color: T.red, borderRadius: 9, padding: "9px 12px", fontSize: 12, cursor: "pointer", fontFamily: "inherit" }}>Rad etish</button>
          </div>
        ))}
      </div>

      <div style={card}>
        <div style={{ fontSize: 13, fontWeight: 800, color: T.text }}>🏦 Bankka topshirish (terminal)</div>
        <div style={{ fontSize: 11, color: T.muted, marginTop: 4 }}>Terminal puli bankka topshirilganda shu yerga yozing. Qarz: {fmtMs(s.terminalDebt)} so'm</div>
        <Label>Qaysi hisobga</Label>
        <Seg value={dAccount} onChange={setDAccount} options={(d.accounts || []).map((a) => ({ k: a, label: `${a} · qarz ${fmtMs(Math.max(0, (s.debtByAccount || {})[a] || 0))}`, grow: true }))} />
        <div style={{ height: 8 }} />
        <MoneyInput value={amount} onChange={setAmount} placeholder="0" style={{ ...inpS, height: 44, fontSize: 18, fontWeight: 800, textAlign: "right" }} />
        <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Izoh (ixtiyoriy)" style={{ ...inpS, height: 38, marginTop: 8 }} />
        <button type="button" disabled={busy} onClick={deposit} style={{ marginTop: 10, width: "100%", height: 44, borderRadius: 11, border: "none", background: "#2563eb", color: "#fff", fontSize: 14, fontWeight: 800, cursor: "pointer", fontFamily: "inherit" }}>🏦 Bankka topshirildi</button>
      </div>

      <div style={card}>
        <div style={{ fontSize: 13, fontWeight: 800, color: T.text }}>🕘 Oxirgi harakatlar</div>
        {log.map((x, i) => <div key={i} style={{ fontSize: 12, color: T.text, padding: "5px 0", borderTop: `1px solid ${T.border}` }}>{x.t}<span style={{ color: T.muted, fontSize: 10 }}> · {x.w || ""} {fmtDay(x.at)} {fmtTime(x.at)}</span></div>)}
      </div>

      <div style={card}>
        <div style={{ fontSize: 12, fontWeight: 800, color: T.text }}>⚙️ Boshlang'ich qoldiqlar (bir marta)</div>
        <div style={{ fontSize: 11, color: T.muted, marginTop: 4 }}>Seyfdagi naqd: {fmtMs(s.opening.cash)} so'm{s.opening.since ? ` (${fmtDay(s.opening.since)} dan)` : ""}. Har bir bank hisobidagi bugungi qoldiqni (bank ko'rsatgan summa) yozing: hisob qoldig'i shu kundan boshlab hisoblanadi.</div>
        <Label>💵 Seyfdagi naqd</Label>
        <MoneyInput value={open} onChange={setOpen} placeholder={String(s.opening.cash || 0)} style={{ ...inpS, height: 40 }} />
        {(d.accounts || []).map((a) => (
          <div key={a}>
            <Label>🏦 {a} — bankdagi qoldiq</Label>
            <MoneyInput value={openAcc[a] ?? ""} onChange={(v) => setOpenAcc((p) => ({ ...p, [a]: v }))} placeholder={String((s.opening.accounts || {})[a] || 0)} style={{ ...inpS, height: 40 }} />
            <Label>💳 {a} — bank oldidagi hozirgi qarz (terminal)</Label>
            <MoneyInput value={openDebt[a] ?? ""} onChange={(v) => setOpenDebt((p) => ({ ...p, [a]: v }))} placeholder={String((s.opening.debts || {})[a] || 0)} style={{ ...inpS, height: 40 }} />
          </div>
        ))}
        <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
          <button type="button" disabled={busy} onClick={() => window.confirm("Boshlang'ich qoldiqlarni o'zgartirasizmi? Xarajatlar va bank qoldig'i bugundan boshlab hisoblanadi. Bo'sh qoldirilgan maydon 0 bo'ladi.") && run(() => gaznaAPI.opening(Number(open || 0), Object.fromEntries((d.accounts || []).map((a) => [a, Number(openAcc[a] || 0)])), Object.fromEntries((d.accounts || []).map((a) => [a, Number(openDebt[a] || 0)]))))}
            style={{ border: `1px solid ${T.border}`, background: "transparent", color: T.text, borderRadius: 9, padding: "0 14px", fontSize: 12, cursor: "pointer", fontFamily: "inherit" }}>Saqlash</button>
        </div>
      </div>
    </div>
  );
}

// ─── The cashier's own app ───────────────────────────────────────────────────
function CashierApp({ user, onLogout }) {
  const T = useT();
  const { cfg, err } = useCfg();
  const [tab, setTab] = useState("today");
  const [selected, setSelected] = useState(null);
  const [key, setKey] = useState(0);
  const tabBtn = (k, lb) => (
    <button key={k} type="button" onClick={() => setTab(k)}
      style={{ flex: 1, height: 42, border: "none", borderBottom: `3px solid ${tab === k ? T.accent : "transparent"}`, background: "transparent",
        color: tab === k ? T.accent : T.muted, fontSize: 13, fontWeight: 800, cursor: "pointer", fontFamily: "inherit" }}>{lb}</button>
  );
  return (
    <div style={{ minHeight: "100vh", background: T.bg, color: T.text, fontFamily: "'Inter',system-ui,sans-serif" }}>
      <div style={{ background: T.card, borderBottom: `1px solid ${T.border}`, padding: "10px 16px", display: "flex", alignItems: "center", gap: 10, position: "sticky", top: 0, zIndex: 10 }}>
        <div style={{ flex: 1 }}>
          <div style={{ fontSize: 15, fontWeight: 900 }}>🧾 Kassa</div>
          <div style={{ fontSize: 11, color: T.muted }}>{user.name}</div>
        </div>
        <button type="button" onClick={() => { if (window.confirm("Tizimdan chiqasizmi?")) onLogout(); }}
          style={{ border: `1px solid ${T.border}`, background: "transparent", color: T.muted, borderRadius: 9, padding: "8px 12px", fontSize: 12, cursor: "pointer", fontFamily: "inherit" }}>Chiqish</button>
      </div>
      <div style={{ display: "flex", background: T.card, borderBottom: `1px solid ${T.border}` }}>{tabBtn("today", "Bugun")}{tabBtn("history", "Tarix")}</div>
      <div style={{ maxWidth: 820, margin: "0 auto", padding: "16px 14px 60px" }}>
        {err && <div style={{ color: T.red, fontSize: 12 }}>⚠️ {err}</div>}
        {!cfg && !err && <div style={{ color: T.muted, fontSize: 12 }}>Yuklanmoqda…</div>}
        {cfg && tab === "today" && <DayView day={cfg.today} cfg={cfg} onChanged={() => setKey((k) => k + 1)} />}
        {cfg && tab === "history" && (
          <>
            <HistoryList selected={selected} onSelect={setSelected} refreshKey={key} />
            {selected && <DayView day={selected} cfg={cfg} onChanged={() => setKey((k) => k + 1)} />}
          </>
        )}
      </div>
    </div>
  );
}

export { CashierApp, KassaTab, GaznaTab };

import { useState, useEffect, useMemo } from "react";
import { useT } from "./theme.js";
import { DONE, isPayrollTxn, calcTasdiqlangan, FIN_WRITE_ROLES } from "./constants.js";
import { uid, fmtMs, fmtD, inp, I, MoneyInput, AccountPick } from "./helpers.jsx";
import { Finance } from "./Finance.jsx";
import { batchAPI } from "./api.js";
import { SalaryPage } from "./SalaryPage.jsx";
import { DebtsPage } from "./DebtsPage.jsx";
import { AllTransactions } from "./AllTransactions.jsx";
import { KassaTab, GaznaTab } from "./Cashier.jsx";
import { extExpAPI } from "./api.js";

// ─── EXTERNAL EXPENSES TAB ────────────────────────────────────────────────────
const EXT_CATS = ["Ofis ijara", "Kommunal", "Marketing", "Reklama", "Transport", "Jihozlar", "Soliq", "Boshqa"];
// Income that isn't tied to a client (consulting, referral fees, rent received…)
const EXT_INC_CATS = ["Qo'shimcha xizmat", "Konsalting", "Hamkorlik", "Qaytarilgan mablag'", "Investitsiya", "Boshqa"];

function ExternalExpenses({ user, addNotif, items = [], setItems }) {
  const T = useT();
  const inpS = inp(T);
  const [loading, setLoading] = useState(true);
  // "Boshqa" rather than a specific category (was "Ofis ijara") -- a saved
  // entry with the dropdown untouched should read as uncategorized, not as
  // office rent.
  const [form, setForm] = useState({ date: new Date().toISOString().slice(0,10), category: "Boshqa", description: "", amount: "", recurring: false, type: "expense", paymentMethod: "cash", account: "", source: "balance", split: true });
  const [batches, setBatches] = useState([]);
  const [editId, setEditId] = useState(null);
  const [editVal, setEditVal] = useState({});
  const [filterCat, setFilterCat] = useState("all");
  const [filterMonth, setFilterMonth] = useState(new Date().toISOString().slice(0,7));
  const f = (k, v) => setForm(p => ({ ...p, [k]: v }));

  const viewOnly = !FIN_WRITE_ROLES.includes(user?.role);
  const canSplit = ["admin", "finance_manager"].includes(user?.role);
  useEffect(() => { if (canSplit) batchAPI.getAll().then(r => setBatches(r || [])).catch(() => {}); }, [canSplit]);

  useEffect(() => {
    extExpAPI.getAll()
      .then(r => { setItems?.(r || []); setLoading(false); })
      .catch(() => setLoading(false));
  }, [setItems]);

  const filtered = useMemo(() => items.filter(i => {
    const monthMatch = filterMonth ? i.date?.startsWith(filterMonth) : true;
    const catMatch = filterCat === "all" || i.category === filterCat;
    return monthMatch && catMatch;
  }), [items, filterMonth, filterCat]);

  const isInc = i => i.type === "income";
  const filteredBatches = useMemo(() => batches.filter(b =>
    (filterMonth ? b.date?.startsWith(filterMonth) : true) && (filterCat === "all" || b.category === filterCat)), [batches, filterMonth, filterCat]);
  const batchTotal = filteredBatches.reduce((s, b) => s + Number(b.amount), 0);
  const total    = filtered.filter(i => !isInc(i)).reduce((s, i) => s + Number(i.amount), 0) + batchTotal;
  const totalInc = filtered.filter(isInc).reduce((s, i) => s + Number(i.amount), 0);
  const allTotal = items.filter(i => !isInc(i)).reduce((s, i) => s + Number(i.amount), 0) + batches.reduce((s, b) => s + Number(b.amount), 0);

  const add = async () => {
    // Was a silent return — indistinguishable from a broken save.
    if (!form.amount || Number(form.amount) <= 0) {
      alert("Miqdorni kiriting (0 dan katta).");
      return;
    }
    if ((form.paymentMethod === "bank" || form.paymentMethod === "terminal") && !form.account) {
      alert("Bank hisobini tanlang (oneconsulting / onejobs).");
      return;
    }
    // Balansdan expense with the box ticked: split it equally over clients who paid 3 mln+ and are not Tasdiqlangan.
    if (canSplit && form.type === "expense" && form.source === "balance" && form.split) {
      try {
        const amount = Number(form.amount);
        const pv = await batchAPI.preview(amount);
        if (!pv.clients) { alert("Taqsimlash uchun mijoz topilmadi (3 mln+ to'lagan va Tasdiqlanmagan). Belgini olib tashlang."); return; }
        if (pv.tooSmall) { alert(`Summa juda kichik: ${pv.clients} ta mijozga bo'lib bo'lmaydi.`); return; }
        if (!confirm(`Bu xarajat ${pv.clients} ta mijozga teng bo'linadi (har biriga ≈ ${fmtMs(pv.share)} so'm).\nMijozlar: ${fmtMs(pv.minPaid)} so'mdan ko'p to'lagan va hali Tasdiqlanmagan.\nDavom etasizmi?`)) return;
        const r = await batchAPI.create({ ...form, amount });
        setBatches(await batchAPI.getAll());
        addNotif(`💸 Xarajat ${r.clients} ta mijozga taqsimlandi: ${form.category}`);
        setForm(p => ({ ...p, description: "", amount: "", recurring: false }));
        setTimeout(() => (window._crmRefresh ? window._crmRefresh() : window.location.reload()), 800);   // refresh client balances and transactions
      } catch (e) { alert(e.message); }
      return;
    }
    try {
      const saved = await extExpAPI.create({ ...form, amount: Number(form.amount) });
      setItems?.(p => [saved, ...p]);
      setForm(p => ({ ...p, description: "", amount: "", recurring: false }));
      addNotif(`${form.type === "income" ? "💰 Kirim" : "💸 Xarajat"} qo'shildi: ${saved.category}`);
    } catch (e) { alert(e.message); }
  };

  const del = async (id) => {
    if (!confirm("O'chirilsinmi?")) return;
    try {
      await extExpAPI.delete(id);
      setItems?.(p => p.filter(i => i.id !== id));
    } catch (e) { alert("O'chirishda xatolik: " + e.message); }
  };

  const saveEdit = async (id) => {
    try {
      const cur = items.find(i => i.id === id) || {};
      const saved = await extExpAPI.update(id, {
        ...cur, ...editVal,
        amount: Number(editVal.amount ?? cur.amount) || 0,
        paymentMethod: editVal.paymentMethod ?? cur.paymentMethod ?? cur.payment_method ?? "cash",
        account: editVal.account ?? cur.account ?? "",
        source: editVal.source ?? cur.source ?? "balance",
        type: editVal.type ?? cur.type ?? "expense",
      });
      setItems?.(p => p.map(i => i.id === id ? saved : i));
      setEditId(null); setEditVal({});
    } catch (e) { alert("Saqlashda xatolik: " + e.message); }
  };

  if (loading) return <div style={{ color: T.muted, padding: 40, textAlign: "center" }}>Yuklanmoqda...</div>;

  return (
    <div style={{ maxWidth: 860, margin: "0 auto" }}>
      {/* KPI */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(4,1fr)", gap: 10, marginBottom: 20 }}>
        {[
          ["💸", "BU OY CHIQIM", fmtMs(total) + " so'm", T.red],
          ["💰", "BU OY KIRIM", fmtMs(totalInc) + " so'm", T.green],
          ["⚖️", "BU OY FARQ", fmtMs(totalInc - total) + " so'm", (totalInc - total) >= 0 ? T.green : T.red],
          ["📅", "CHIQIM (BARCHA VAQT)", fmtMs(allTotal) + " so'm", T.red],
        ].map(([ic, lb, val, c]) => (
          <div key={lb} style={{ background: T.card, border: `1px solid ${T.border}`, borderRadius: 12, padding: "14px 16px" }}>
            <div style={{ fontSize: 8, fontWeight: 700, color: T.muted, textTransform: "uppercase", letterSpacing: "0.08em", marginBottom: 6 }}>{ic} {lb}</div>
            <div style={{ fontSize: 20, fontWeight: 900, color: c }}>{val}</div>
          </div>
        ))}
      </div>

      {/* Filters */}
      <div style={{ display: "flex", gap: 8, marginBottom: 14, flexWrap: "wrap" }}>
        <input type="month" value={filterMonth} onChange={e => setFilterMonth(e.target.value)}
          style={{ ...inpS, width: "auto", fontSize: 11, padding: "5px 10px" }} />
        <select value={filterCat} onChange={e => setFilterCat(e.target.value)}
          style={{ ...inpS, width: "auto", fontSize: 11, padding: "5px 10px" }}>
          <option value="all">Barcha kategoriyalar</option>
          {EXT_CATS.map(c => <option key={c} value={c}>{c}</option>)}
        </select>
      </div>

      {/* Add form */}
      {!viewOnly && <div style={{ background: T.card, border: `1px solid ${T.border}`, borderRadius: 12, padding: 16, marginBottom: 16 }}>
        <div style={{ fontSize: 11, fontWeight: 700, color: T.muted, marginBottom: 12 }}>
          + Yangi {form.type === "income" ? "kirim" : "xarajat"}
        </div>
        <div style={{ display: "flex", gap: 6, marginBottom: 10 }}>
          {[["expense", "💸 Chiqim", T.red], ["income", "💰 Kirim", T.green]].map(([k, lb, c]) => (
            <button key={k}
              onClick={() => setForm(p => ({ ...p, type: k, category: "Boshqa" }))}
              style={{ padding: "5px 14px", borderRadius: 7, fontSize: 11, fontWeight: 700, cursor: "pointer",
                border: `1px solid ${form.type === k ? c : T.border}`,
                background: form.type === k ? `${c}18` : "transparent",
                color: form.type === k ? c : T.muted, fontFamily: "inherit" }}>
              {lb}
            </button>
          ))}
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <input type="date" value={form.date} onChange={e => f("date", e.target.value)}
            style={{ ...inpS, flex: "0 0 auto", fontSize: 11 }} />
          <select value={form.category} onChange={e => f("category", e.target.value)}
            style={{ ...inpS, flex: "1 1 140px", fontSize: 11 }}>
            {(form.type === "income" ? EXT_INC_CATS : EXT_CATS).map(c => <option key={c} value={c}>{c}</option>)}
          </select>
          <input placeholder="Izoh (ixtiyoriy)" value={form.description} onChange={e => f("description", e.target.value)}
            style={{ ...inpS, flex: "2 1 200px", fontSize: 11 }}
            onKeyDown={e => e.key === "Enter" && add()} />
          <MoneyInput placeholder="Miqdor (so'm)" value={form.amount} onChange={v => f("amount", v)}
            style={{ ...inpS, flex: "0 0 160px", fontSize: 11, textAlign: "right" }}
            onKeyDown={e => e.key === "Enter" && add()} />
          <select value={form.source} onChange={e => f("source", e.target.value)}
            title={form.type === "income" ? "Qaysi hisobga tushadi" : "Qaysi hisobdan chiqadi"}
            style={{ ...inpS, width: 130, fontSize: 10, flexShrink: 0 }}>
            <option value="balance">{form.type === "income" ? "⚖️ Balansga" : "⚖️ Balansdan"}</option>
            <option value="confirmed">{form.type === "income" ? "💰 Tasdiqlanganga" : "💰 Tasdiqlangandan"}</option>
          </select>
          <div style={{ display: "flex", gap: 4, flexShrink: 0 }}>
            {[["cash", "💵 Naqd"], ["terminal", "💳 Terminal"], ["bank", "🏦 Bank"]].map(([k, lb]) => (
              <button key={k} onClick={() => f("paymentMethod", k)}
                style={{ padding: "5px 10px", borderRadius: 6, fontSize: 10, fontWeight: 700, cursor: "pointer", fontFamily: "inherit",
                  border: `1px solid ${form.paymentMethod === k ? T.accent : T.border}`,
                  background: form.paymentMethod === k ? `${T.accent}18` : "transparent",
                  color: form.paymentMethod === k ? T.accent : T.muted }}>{lb}</button>
            ))}
          </div>
          <AccountPick method={form.paymentMethod} value={form.account} onChange={v => f("account", v)} T={T} compact />
          {canSplit && form.type === "expense" && form.source === "balance" && (
            <label title="3 mln+ to'lagan va hali Tasdiqlanmagan barcha mijozlarga teng bo'linadi" style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 11, color: T.accent, cursor: "pointer", fontWeight: 700 }}>
              <input type="checkbox" checked={!!form.split} onChange={e => f("split", e.target.checked)} />
              Mijozlarga taqsimlash
            </label>
          )}
          <label style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 11, color: T.muted, cursor: "pointer" }}>
            <input type="checkbox" checked={form.recurring} onChange={e => f("recurring", e.target.checked)} />
            Oylik
          </label>
          <button onClick={add}
            style={{ padding: "6px 18px", borderRadius: 7, background: T.accent, color: "#fff", border: "none", cursor: "pointer", fontSize: 11, fontWeight: 700, flexShrink: 0 }}>
            + Qo'shish
          </button>
        </div>
      </div>}

      {filteredBatches.length > 0 && (
        <div style={{ background: T.card, border: `1px solid ${T.border}`, borderRadius: 12, overflow: "hidden", marginBottom: 16 }}>
          <div style={{ fontSize: 10, fontWeight: 800, color: T.muted, padding: "10px 16px", borderBottom: `1px solid ${T.border}` }}>
            📊 MIJOZLARGA TAQSIMLANGAN XARAJATLAR
          </div>
          {filteredBatches.map(b => (
            <div key={b.id} style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 16px", borderBottom: `1px solid ${T.border}` }}>
              <span style={{ fontSize: 10, color: T.muted, minWidth: 80 }}>{b.date}</span>
              <span style={{ fontSize: 8, fontWeight: 800, minWidth: 46, textAlign: "center", color: T.red, background: `${T.red}18`, border: `1px solid ${T.red}44`, borderRadius: 4, padding: "2px 5px" }}>CHIQIM</span>
              <span style={{ fontSize: 11, fontWeight: 700, color: T.accent, minWidth: 110 }}>{b.category}</span>
              <span style={{ fontSize: 11, color: T.muted, flex: 1 }}>{b.description || "—"}</span>
              <span style={{ fontSize: 9, background: `${T.accent}22`, color: T.accent, borderRadius: 10, padding: "1px 7px", fontWeight: 700, whiteSpace: "nowrap" }}>
                {b.clients} mijoz × ≈{fmtMs(Math.floor(b.amount / Math.max(1, b.clients)))}
              </span>
              <span style={{ fontSize: 13, fontWeight: 800, minWidth: 120, textAlign: "right", color: T.red }}>-{fmtMs(b.amount)} so'm</span>
              <button hidden={viewOnly} onClick={async () => {
                  if (!confirm("Taqsimot o'chirilsinmi? Barcha mijozlardan shu xarajat olib tashlanadi.")) return;
                  try { await batchAPI.delete(b.id); setBatches(p => p.filter(x => x.id !== b.id)); setTimeout(() => (window._crmRefresh ? window._crmRefresh() : window.location.reload()), 500); }
                  catch (e) { alert(e.message); }
                }}
                style={{ padding: "4px 10px", borderRadius: 6, background: `${T.red}15`, color: T.red, border: `1px solid ${T.red}33`, cursor: "pointer", fontSize: 10 }}>🗑</button>
            </div>
          ))}
        </div>
      )}

      {/* List */}
      <div style={{ background: T.card, border: `1px solid ${T.border}`, borderRadius: 12, overflow: "hidden" }}>
        {filtered.length === 0
          ? <div style={{ color: T.muted, textAlign: "center", padding: 40, fontSize: 12 }}>Yozuv yo'q</div>
          : filtered.map(item => (
            <div key={item.id} style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 16px", borderBottom: `1px solid ${T.border}` }}>
              {editId === item.id ? (
                <>
                  <input type="date" value={editVal.date ?? item.date} onChange={e => setEditVal(p => ({ ...p, date: e.target.value }))}
                    style={{ ...inpS, width: 130, fontSize: 11 }} />
                  <select value={editVal.category ?? item.category} onChange={e => setEditVal(p => ({ ...p, category: e.target.value }))}
                    style={{ ...inpS, flex: 1, fontSize: 11 }}>
                    {((editVal.type ?? item.type) === "income" ? EXT_INC_CATS : EXT_CATS)
                      .map(c => <option key={c} value={c}>{c}</option>)}
                  </select>
                  <input value={editVal.description ?? item.description ?? ""} onChange={e => setEditVal(p => ({ ...p, description: e.target.value }))}
                    style={{ ...inpS, flex: 2, fontSize: 11 }} />
                  <MoneyInput value={editVal.amount ?? item.amount} onChange={v => setEditVal(p => ({ ...p, amount: v }))}
                    style={{ ...inpS, width: 130, fontSize: 11, textAlign: "right" }} />
                  <select value={editVal.paymentMethod ?? item.paymentMethod ?? item.payment_method ?? "cash"}
                    onChange={e => setEditVal(p => ({ ...p, paymentMethod: e.target.value }))}
                    title="To'lov usuli" style={{ ...inpS, width: 96, fontSize: 10, flexShrink: 0 }}>
                    <option value="cash">💵 Naqd</option>
                    <option value="terminal">💳 Terminal</option>
                    <option value="bank">🏦 Bank</option>
                  </select>
                  <AccountPick method={editVal.paymentMethod ?? item.paymentMethod ?? item.payment_method ?? "cash"} value={editVal.account ?? item.account ?? ""} onChange={v => setEditVal(p => ({ ...p, account: v }))} T={T} compact />
                  <select value={editVal.source ?? item.source ?? "balance"}
                    onChange={e => setEditVal(p => ({ ...p, source: e.target.value }))}
                    title="Qaysi hisob" style={{ ...inpS, width: 112, fontSize: 10, flexShrink: 0 }}>
                    <option value="balance">⚖️ Balans</option>
                    <option value="confirmed">💰 Tasdiq.</option>
                  </select>
                  <button onClick={() => saveEdit(item.id)} style={{ padding: "4px 11px", borderRadius: 5, background: T.accent, color: "#fff", border: "none", cursor: "pointer", fontSize: 10, fontWeight: 700 }}>✓</button>
                  <button onClick={() => { setEditId(null); setEditVal({}); }} style={{ padding: "4px 9px", borderRadius: 5, background: T.card2, color: T.muted, border: `1px solid ${T.border}`, cursor: "pointer", fontSize: 10 }}>✕</button>
                </>
              ) : (
                <>
                  <span style={{ fontSize: 10, color: T.muted, minWidth: 80 }}>{item.date}</span>
                  <span style={{ fontSize: 8, fontWeight: 800, minWidth: 46, textAlign: "center",
                    color: isInc(item) ? T.green : T.red,
                    background: `${isInc(item) ? T.green : T.red}18`,
                    border: `1px solid ${isInc(item) ? T.green : T.red}44`,
                    borderRadius: 4, padding: "2px 5px" }}>{isInc(item) ? "KIRIM" : "CHIQIM"}</span>
                  <span style={{ fontSize: 11, fontWeight: 700, color: T.accent, minWidth: 110 }}>{item.category}</span>
                  <span style={{ fontSize: 11, color: T.muted, flex: 1 }}>{item.description || "—"}</span>
                  <span style={{ fontSize: 9, color: T.muted, background: T.card2, border: `1px solid ${T.border}`,
                    borderRadius: 4, padding: "1px 6px", whiteSpace: "nowrap" }}>
                    {/* Show "?" when the field is absent entirely (server not yet
                        carrying payment_method) rather than silently claiming cash. */}
                    {(() => {
                      const m = item.paymentMethod || item.payment_method;
                      return m === "bank" ? "🏦 Bank" : m === "cash" ? "💵 Naqd" : m === "terminal" ? "💳 Terminal" : "❔ —";
                    })()}
                  </span>
                  {item.source === "confirmed" && (
                    <span title={isInc(item) ? "Tasdiqlangan foydaga qo'shilgan" : "Tasdiqlangan foydadan to'langan"}
                      style={{ fontSize: 9, background: `${T.yellow}22`, color: T.yellow, borderRadius: 4,
                        padding: "1px 6px", fontWeight: 700, whiteSpace: "nowrap" }}>💰 Tasdiq.</span>
                  )}
                  {item.recurring && <span style={{ fontSize: 9, background: `${T.accent}22`, color: T.accent, borderRadius: 10, padding: "1px 7px", fontWeight: 700 }}>oylik</span>}
                  <span style={{ fontSize: 13, fontWeight: 800, minWidth: 120, textAlign: "right",
                    color: isInc(item) ? T.green : T.red }}>
                    {isInc(item) ? "+" : "-"}{fmtMs(item.amount)} so'm
                  </span>
                  <button hidden={viewOnly} onClick={() => { setEditId(item.id); setEditVal({ date: item.date, category: item.category, description: item.description, amount: item.amount, type: item.type || 'expense', paymentMethod: item.paymentMethod || item.payment_method || 'cash' }); }}
                    style={{ padding: "4px 10px", borderRadius: 6, background: `${T.accent}15`, color: T.accent, border: `1px solid ${T.accent}33`, cursor: "pointer", fontSize: 10 }}>✏️</button>
                  <button hidden={viewOnly} onClick={() => del(item.id)}
                    style={{ padding: "4px 10px", borderRadius: 6, background: `${T.red}15`, color: T.red, border: `1px solid ${T.red}33`, cursor: "pointer", fontSize: 10 }}>🗑</button>
                </>
              )}
            </div>
          ))}
        {filtered.length > 0 && (
          <div style={{ display: "flex", justifyContent: "flex-end", padding: "10px 16px", borderTop: `1px solid ${T.border}` }}>
            <span style={{ fontSize: 11, color: T.muted, marginRight: 10 }}>Jami:</span>
            <span style={{ fontSize: 13, fontWeight: 800, color: T.green, marginRight: 12 }}>+{fmtMs(totalInc)}</span>
            <span style={{ fontSize: 13, fontWeight: 800, color: T.red, marginRight: 12 }}>-{fmtMs(total)}</span>
            <span style={{ fontSize: 16, fontWeight: 900, color: (totalInc-total) >= 0 ? T.green : T.red }}>
              {fmtMs(totalInc - total)} so'm
            </span>
          </div>
        )}
      </div>
    </div>
  );
}

// ─── RECENT PAYERS ───────────────────────────────────────────────────────────
function RecentPayers({ filtTxns, leads, T }) {
  const [showAll, setShowAll] = useState(false);

  const payers = useMemo(() => {
    // Group income txns by leadId
    const byLead = {};
    filtTxns.filter(t => t.type === "income" && t.leadId).forEach(t => {
      if (!byLead[t.leadId]) byLead[t.leadId] = { totalInc: 0, lastDate: "", txnCount: 0 };
      byLead[t.leadId].totalInc += t.amount;
      byLead[t.leadId].txnCount += 1;
      if (!byLead[t.leadId].lastDate || t.date > byLead[t.leadId].lastDate) byLead[t.leadId].lastDate = t.date;
    });
    // Also sum expenses per lead
    const expByLead = {};
    filtTxns.filter(t => t.type === "expense" && t.leadId).forEach(t => {
      expByLead[t.leadId] = (expByLead[t.leadId] || 0) + t.amount;
    });
    return Object.entries(byLead)
      .map(([id, data]) => {
        const lead = leads.find(l => l.id === id);
        return { id, name: lead?.name || id, status: lead?.status || "—", totalInc: data.totalInc, totalExp: expByLead[id] || 0, lastDate: data.lastDate, txnCount: data.txnCount };
      })
      .sort((a, b) => b.lastDate.localeCompare(a.lastDate));
  }, [filtTxns, leads]);

  const visible = showAll ? payers : payers.slice(0, 10);

  if (payers.length === 0) return null;

  return (
    <div style={{ background: T.card, border: `1px solid ${T.border}`, borderRadius: 14, overflow: "hidden" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "16px 20px", borderBottom: `1px solid ${T.border}` }}>
        <div style={{ fontSize: 12, fontWeight: 800, color: T.text }}>💳 To'lov qilgan mijozlar <span style={{ fontSize: 10, color: T.muted, fontWeight: 400 }}>({payers.length} ta)</span></div>
        {payers.length > 10 && (
          <button onClick={() => setShowAll(s => !s)} style={{ fontSize: 10, color: T.accent, background: "none", border: "none", cursor: "pointer", fontWeight: 700 }}>
            {showAll ? "Kamroq ko'rish" : `Barchasini ko'rish (${payers.length})`}
          </button>
        )}
      </div>
      {/* Header */}
      <div style={{ display: "grid", gridTemplateColumns: "1fr 90px 90px 90px 90px 80px", gap: 0, padding: "7px 20px", background: T.card2, fontSize: 9, fontWeight: 700, color: T.muted, textTransform: "uppercase" }}>
        <span>Mijoz</span>
        <span style={{ textAlign: "right" }}>Kirim</span>
        <span style={{ textAlign: "right" }}>Chiqim</span>
        <span style={{ textAlign: "right" }}>Balans</span>
        <span style={{ textAlign: "right" }}>Oxirgi to'lov</span>
        <span style={{ textAlign: "center" }}>To'lovlar</span>
      </div>
      {visible.map((p, i) => {
        const net = p.totalInc - p.totalExp;
        return (
          <div key={p.id} style={{ display: "grid", gridTemplateColumns: "1fr 90px 90px 90px 90px 80px", gap: 0, padding: "10px 20px", borderTop: `1px solid ${T.border}`, background: i % 2 === 0 ? "transparent" : `${T.border}30`, alignItems: "center" }}>
            <div>
              <div style={{ fontSize: 11, fontWeight: 700, color: T.text }}>{p.name}</div>
              <div style={{ fontSize: 9, color: T.muted }}>{p.id} · {p.status}</div>
            </div>
            <div style={{ fontSize: 11, fontWeight: 700, color: T.green, textAlign: "right" }}>{fmtMs(p.totalInc)}</div>
            <div style={{ fontSize: 11, color: T.red, textAlign: "right" }}>{p.totalExp > 0 ? `-${fmtMs(p.totalExp)}` : "—"}</div>
            <div style={{ fontSize: 11, fontWeight: 800, color: net >= 0 ? T.green : T.red, textAlign: "right" }}>{net >= 0 ? "+" : ""}{fmtMs(net)}</div>
            <div style={{ fontSize: 10, color: T.muted, textAlign: "right" }}>{p.lastDate}</div>
            <div style={{ fontSize: 10, color: T.muted, textAlign: "center" }}>{p.txnCount} ta</div>
          </div>
        );
      })}
      {/* Total row */}
      <div style={{ display: "grid", gridTemplateColumns: "1fr 90px 90px 90px 90px 80px", gap: 0, padding: "10px 20px", borderTop: `2px solid ${T.border}`, background: T.card2 }}>
        <div style={{ fontSize: 10, fontWeight: 700, color: T.muted }}>JAMI ({payers.length} mijoz)</div>
        <div style={{ fontSize: 11, fontWeight: 800, color: T.green, textAlign: "right" }}>{fmtMs(payers.reduce((s, p) => s + p.totalInc, 0))}</div>
        <div style={{ fontSize: 11, fontWeight: 800, color: T.red, textAlign: "right" }}>-{fmtMs(payers.reduce((s, p) => s + p.totalExp, 0))}</div>
        <div style={{ fontSize: 11, fontWeight: 800, color: T.text, textAlign: "right" }}>{fmtMs(payers.reduce((s, p) => s + p.totalInc - p.totalExp, 0))}</div>
        <div />
        <div style={{ fontSize: 10, color: T.muted, textAlign: "center" }}>{payers.reduce((s,p)=>s+p.txnCount,0)} ta</div>
      </div>
    </div>
  );
}

// ─── DASHBOARD TAB ────────────────────────────────────────────────────────────
function FinanceDashboard({ txns, leads, extExps }) {
  const T = useT();
  const [range, setRange] = useState("month");
  const [customFrom, setCustomFrom] = useState("");
  const [customTo, setCustomTo] = useState("");
  const inpS = inp(T);

  const inRange = (dateStr) => {
    if (!dateStr) return false;
    const d = new Date(dateStr);
    const now = new Date();
    if (range === "week") { const s = new Date(now - 7 * 864e5); return d >= s; }
    if (range === "month") { return d >= new Date(now.getFullYear(), now.getMonth(), 1); }
    if (range === "quarter") { const q = Math.floor(now.getMonth() / 3); return d >= new Date(now.getFullYear(), q * 3, 1); }
    if (range === "year") { return d.getFullYear() === now.getFullYear(); }
    if (range === "custom" && customFrom && customTo) { return d >= new Date(customFrom) && d <= new Date(customTo + "T23:59:59"); }
    return true;
  };

  const filtTxns = txns.filter(t => inRange(t.date));
  const filtExt  = extExps.filter(e => inRange(e.date));

  const txnIncome = filtTxns.filter(t => t.type === "income").reduce((s, t) => s + Number(t.amount||0), 0);
  // Same payroll rule as the Salary page (shared helper), so "Maosh" here and
  // "Xodim Xarajatlari" there always report the same figure. The two filters
  // stay complementary, so no expense is dropped or double-counted.
  const salaries = filtTxns.filter(isPayrollTxn).reduce((s, t) => s + Number(t.amount||0), 0);
  const clientExp = filtTxns.filter(t => t.type === "expense" && !isPayrollTxn(t)).reduce((s, t) => s + Number(t.amount||0), 0);
  // External rows carry a type: income adds to revenue, expense to costs.
  const extTotal   = filtExt.filter(e => e.type !== "income").reduce((s, e) => s + Number(e.amount), 0);
  const extIncome  = filtExt.filter(e => e.type === "income").reduce((s, e) => s + Number(e.amount), 0);
  const income    = txnIncome + extIncome;
  const totalExp  = salaries + clientExp + extTotal;
  const profit    = income - totalExp;
  // Confirmed profit comes from the shared calculator so this card, the topbar
  // and Finance always agree. Only an explicit Tugagan click counts — reaching
  // a departure status no longer confirms anything on its own.
  const outstanding = calcTasdiqlangan(leads, txns, extExps);

  const RANGES = [
    { k: "week",    l: "Hafta" },
    { k: "month",   l: "Oy" },
    { k: "quarter", l: "Kvartal" },
    { k: "year",    l: "Yil" },
    { k: "custom",  l: "Sana" },
  ];

  // Cash/bank must span BOTH ledgers — client transactions and external rows —
  // otherwise rent paid from the bank never leaves the bank balance.
  const pm = r => { const m = r.paymentMethod || r.payment_method; return m === "bank" ? "bank" : m === "terminal" ? "terminal" : "cash"; };
  const sumTxn = (type, method) => filtTxns
    .filter(t => t.type === type && pm(t) === method)
    .reduce((s, t) => s + Number(t.amount || 0), 0);
  const sumExt = (type, method) => filtExt
    .filter(e => (e.type === "income" ? "income" : "expense") === type && pm(e) === method)
    .reduce((s, e) => s + Number(e.amount || 0), 0);
  const cashIncome = sumTxn("income", "cash") + sumExt("income", "cash");
  const bankIncome = sumTxn("income", "bank") + sumExt("income", "bank");
  const cashExp    = sumTxn("expense", "cash") + sumExt("expense", "cash");
  const bankExp    = sumTxn("expense", "bank") + sumExt("expense", "bank");
  const cashBalance = cashIncome - cashExp;
  const bankBalance = bankIncome - bankExp;
  const terminalIncome = sumTxn("income", "terminal");
  // Cashier payments waiting for the day to be approved: already in the totals
  // above, shown separately so nobody mistakes them for verified money.
  const pendingRows = filtTxns.filter(t => t.approval === "pending");
  const pendingSum = pendingRows.reduce((s, t) => s + Number(t.amount || 0), 0);

  const cards = [
    { ic: "📥", lb: "OLINGAN TO'LOVLAR",     val: fmtMs(income) + " so'm",      c: T.green,  sub: "Mijozlar + tashqi kirim" },
    { ic: "💰", lb: "UMUMIY TASDIQLANGAN FOYDA", val: fmtMs(outstanding) + " so'm", c: T.yellow, sub: "Barcha vaqt: Jo'nab ketdi holatidagi sof foyda (filtrga bog'liq emas)" },
    { ic: "⚖️", lb: "JORIY BALANS HISOBI",   val: fmtMs(profit) + " so'm",      c: profit >= 0 ? T.green : T.red, sub: "Kirim − Barcha xarajatlar (joriy P&L)" },
    { ic: "📤", lb: "XARAJAT JAMI",          val: fmtMs(totalExp) + " so'm",    c: T.red,    sub: `Maosh ${fmtMs(salaries)} · Mijoz ${fmtMs(clientExp)} · Tashqi ${fmtMs(extTotal)}` },
    { ic: "👷", lb: "MAOSH XARAJATI",        val: fmtMs(salaries) + " so'm",    c: T.red,    sub: "Xodimlar maoshi va bonuslari" },
    { ic: "🏢", lb: "TASHQI XARAJAT",        val: fmtMs(extTotal) + " so'm",    c: T.red,    sub: "Ijara, kommunal, marketing..." },
    { ic: "💵", lb: "NAQD PUL BALANSI",      val: fmtMs(cashBalance) + " so'm", c: cashBalance>=0?T.green:T.red, sub: `Kirim: ${fmtMs(cashIncome)} · Chiqim: ${fmtMs(cashExp)}` },
    { ic: "🏦", lb: "BANK BALANSI",          val: fmtMs(bankBalance) + " so'm", c: bankBalance>=0?T.green:T.red, sub: `Kirim: ${fmtMs(bankIncome)} · Chiqim: ${fmtMs(bankExp)}` },
    ...(terminalIncome > 0 ? [{ ic: "💳", lb: "TERMINAL KIRIM", val: fmtMs(terminalIncome) + " so'm", c: T.green, sub: "Terminal orqali olingan to'lovlar" }] : []),
    ...(pendingRows.length > 0 ? [{ ic: "🧾", lb: "KASSA: TASDIQLANMAGAN", val: fmtMs(pendingSum) + " so'm", c: T.yellow, sub: `${pendingRows.length} ta to'lov — Kassa bo'limida tasdiqlanadi (jamilarga kiritilgan)` }] : []),
  ];

  return (
    <div style={{ maxWidth: 960, margin: "0 auto" }}>
      {/* Range picker */}
      <div style={{ display: "flex", gap: 6, marginBottom: 20, flexWrap: "wrap", alignItems: "center" }}>
        {RANGES.map(r => (
          <button key={r.k} onClick={() => setRange(r.k)}
            style={{ padding: "6px 14px", borderRadius: 20, fontSize: 11, fontWeight: 700, cursor: "pointer",
              background: range === r.k ? T.accent : T.card, color: range === r.k ? "#fff" : T.muted,
              border: `1px solid ${range === r.k ? T.accent : T.border}` }}>
            {r.l}
          </button>
        ))}
        {range === "custom" && (
          <>
            <input type="date" value={customFrom} onChange={e => setCustomFrom(e.target.value)} style={{ ...inpS, width: "auto", fontSize: 11 }} />
            <span style={{ color: T.muted, fontSize: 11 }}>—</span>
            <input type="date" value={customTo} onChange={e => setCustomTo(e.target.value)} style={{ ...inpS, width: "auto", fontSize: 11 }} />
          </>
        )}
      </div>

      {/* KPI grid */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: 12, marginBottom: 24 }}>
        {cards.map(({ ic, lb, val, c, sub }) => (
          <div key={lb} style={{ background: T.card, border: `1px solid ${T.border}`, borderRadius: 14, padding: "18px 20px" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 8 }}>
              <span style={{ fontSize: 8, fontWeight: 700, color: T.muted, textTransform: "uppercase", letterSpacing: "0.08em", lineHeight: 1.5 }}>{lb}</span>
              <span style={{ fontSize: 20, opacity: 0.5 }}>{ic}</span>
            </div>
            <div style={{ fontSize: 22, fontWeight: 900, color: c, lineHeight: 1, marginBottom: 6 }}>{val}</div>
            <div style={{ fontSize: 9, color: T.muted }}>{sub}</div>
          </div>
        ))}
      </div>

      {/* Charts row */}
      <div style={{ display: "grid", gridTemplateColumns: "1fr 300px", gap: 12, marginBottom: 16 }}>
        {/* Bar chart — last 6 months income vs expenses */}
        <BarChart txns={txns} extExps={extExps} T={T} />
        {/* Donut chart — expense breakdown */}
        <DonutChart salaries={salaries} clientExp={clientExp} extTotal={extTotal} T={T} />
      </div>

      {/* Expense breakdown bars */}
      <div style={{ background: T.card, border: `1px solid ${T.border}`, borderRadius: 14, padding: 20, marginBottom: 16 }}>
        <div style={{ fontSize: 12, fontWeight: 800, color: T.text, marginBottom: 14 }}>Xarajat taqsimoti</div>
        {totalExp === 0
          ? <div style={{ color: T.muted, fontSize: 11 }}>Bu davrda xarajat yo'q</div>
          : [
              { lb: "Maosh va bonus", val: salaries, c: "#ef4444" },
              { lb: "Mijoz xarajatlari", val: clientExp, c: "#f59e0b" },
              { lb: "Tashqi xarajatlar", val: extTotal, c: "#8b5cf6" },
            ].map(({ lb, val, c }) => {
              const pct = totalExp > 0 ? Math.round((val / totalExp) * 100) : 0;
              return (
                <div key={lb} style={{ marginBottom: 12 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 4 }}>
                    <span style={{ fontSize: 11, color: T.text }}>{lb}</span>
                    <span style={{ fontSize: 11, fontWeight: 700, color: c }}>{fmtMs(val)} so'm ({pct}%)</span>
                  </div>
                  <div style={{ height: 6, background: T.card2, borderRadius: 3, overflow: "hidden" }}>
                    <div style={{ height: "100%", width: `${pct}%`, background: c, borderRadius: 3, transition: "width 0.4s" }} />
                  </div>
                </div>
              );
            })}
      </div>

      {/* Recent paid customers */}
      <RecentPayers filtTxns={filtTxns} leads={leads} T={T} />
    </div>
  );
}

// ─── BAR CHART: last 6 months income vs total expenses ───────────────────────
function BarChart({ txns, extExps, T }) {
  const months = useMemo(() => {
    const now = new Date();
    return Array.from({ length: 6 }, (_, i) => {
      const d = new Date(now.getFullYear(), now.getMonth() - 5 + i, 1);
      return { key: `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}`, label: d.toLocaleString("uz", { month: "short" }) };
    });
  }, []);

  const data = useMemo(() => months.map(({ key }) => {
    const inc = txns.filter(t => t.type==="income" && t.date?.startsWith(key)).reduce((s,t)=>s+Number(t.amount||0),0)
      + extExps.filter(e => e.date?.startsWith(key) && e.type === "income").reduce((s,e)=>s+Number(e.amount||0),0);
    const sal = txns.filter(t => isPayrollTxn(t) && t.date?.startsWith(key)).reduce((s,t)=>s+Number(t.amount||0),0);
    const cl  = txns.filter(t => t.type==="expense" && !isPayrollTxn(t) && t.date?.startsWith(key)).reduce((s,t)=>s+Number(t.amount||0),0);
    const ext = extExps.filter(e => e.date?.startsWith(key) && e.type !== "income").reduce((s,e)=>s+Number(e.amount),0);
    return { inc, exp: sal+cl+ext };
  }), [txns, extExps, months]);

  const maxVal = Math.max(...data.flatMap(d => [d.inc, d.exp]), 1);
  const W=480, H=160, PL=8, PR=8, PT=16, PB=30, bw=26, gap=16;
  const grpW = bw*2+4;
  const totalW = months.length*(grpW+gap)-gap;
  const startX = PL + (W-PL-PR-totalW)/2;

  return (
    <div style={{ background: T.card, border: `1px solid ${T.border}`, borderRadius: 14, padding: 20 }}>
      <div style={{ fontSize: 12, fontWeight: 800, color: T.text, marginBottom: 4 }}>Oylik Kirim / Chiqim</div>
      <div style={{ display: "flex", gap: 12, marginBottom: 10, fontSize: 9, color: T.muted }}>
        <span><span style={{ display:"inline-block", width:8, height:8, borderRadius:2, background:"#22c55e", marginRight:4 }}/>Kirim</span>
        <span><span style={{ display:"inline-block", width:8, height:8, borderRadius:2, background:"#ef4444", marginRight:4 }}/>Chiqim</span>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} style={{ width:"100%", height:"auto", overflow:"visible" }}>
        {/* Grid lines */}
        {[0,0.25,0.5,0.75,1].map(f => {
          const y = PT + (H-PT-PB)*(1-f);
          return <line key={f} x1={PL} x2={W-PR} y1={y} y2={y} stroke={T.border} strokeWidth="0.5" />;
        })}
        {data.map((d, i) => {
          const gx = startX + i*(grpW+gap);
          const chartH = H-PT-PB;
          const incH = maxVal > 0 ? (d.inc/maxVal)*chartH : 0;
          const expH = maxVal > 0 ? (d.exp/maxVal)*chartH : 0;
          return (
            <g key={i}>
              {/* Income bar */}
              <rect x={gx} y={PT+chartH-incH} width={bw} height={incH} rx={3} fill="#22c55e" opacity="0.85" />
              {/* Expense bar */}
              <rect x={gx+bw+4} y={PT+chartH-expH} width={bw} height={expH} rx={3} fill="#ef4444" opacity="0.85" />
              {/* Month label */}
              <text x={gx+grpW/2} y={H-4} textAnchor="middle" fontSize="8" fill={T.muted}>{months[i].label}</text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

// ─── DONUT CHART: expense category breakdown ──────────────────────────────────
function DonutChart({ salaries, clientExp, extTotal, T }) {
  const total = salaries + clientExp + extTotal;
  const segs = [
    { lb: "Maosh", val: salaries, c: "#ef4444" },
    { lb: "Mijoz", val: clientExp, c: "#f59e0b" },
    { lb: "Tashqi", val: extTotal, c: "#8b5cf6" },
  ];
  const R=60, r=36, cx=80, cy=80;

  const paths = useMemo(() => {
    if (total === 0) return [];
    let angle = -Math.PI/2;
    return segs.map(s => {
      const sweep = (s.val/total)*2*Math.PI;
      const x1=cx+R*Math.cos(angle), y1=cy+R*Math.sin(angle);
      angle += sweep;
      const x2=cx+R*Math.cos(angle), y2=cy+R*Math.sin(angle);
      const xi=cx+r*Math.cos(angle-sweep), yi=cy+r*Math.sin(angle-sweep);
      const xj=cx+r*Math.cos(angle), yj=cy+r*Math.sin(angle);
      const lg = sweep > Math.PI ? 1 : 0;
      return { d: `M ${x1} ${y1} A ${R} ${R} 0 ${lg} 1 ${x2} ${y2} L ${xj} ${yj} A ${r} ${r} 0 ${lg} 0 ${xi} ${yi} Z`, c: s.c, val: s.val, lb: s.lb };
    });
  }, [salaries, clientExp, extTotal]);

  return (
    <div style={{ background: T.card, border: `1px solid ${T.border}`, borderRadius: 14, padding: 20 }}>
      <div style={{ fontSize: 12, fontWeight: 800, color: T.text, marginBottom: 8 }}>Xarajat Ulushi</div>
      {total === 0
        ? <div style={{ color: T.muted, fontSize: 11, padding: "20px 0" }}>Ma'lumot yo'q</div>
        : <>
            <svg viewBox="0 0 160 160" style={{ width: "100%", maxWidth: 160, display: "block", margin: "0 auto" }}>
              {paths.map((p,i) => <path key={i} d={p.d} fill={p.c} opacity="0.9" />)}
              <text x={cx} y={cy-6} textAnchor="middle" fontSize="9" fill={T.muted}>Jami</text>
              <text x={cx} y={cy+8} textAnchor="middle" fontSize="11" fontWeight="bold" fill={T.text}>{Math.round(total/1e6)}M</text>
            </svg>
            <div style={{ marginTop: 10 }}>
              {segs.map(s => {
                const pct = total > 0 ? Math.round((s.val/total)*100) : 0;
                return (
                  <div key={s.lb} style={{ display:"flex", alignItems:"center", gap:6, marginBottom:5, fontSize:10 }}>
                    <span style={{ width:8, height:8, borderRadius:2, background:s.c, flexShrink:0, display:"inline-block" }}/>
                    <span style={{ color:T.muted, flex:1 }}>{s.lb}</span>
                    <span style={{ color:T.text, fontWeight:700 }}>{pct}%</span>
                  </div>
                );
              })}
            </div>
          </>
      }
    </div>
  );
}

// ─── KPI PAYMENT REPORT ───────────────────────────────────────────────────────
const KPI_CATS = ["XBA To'lov", "1-Qism", "2-Qism", "3-Qism"];
const KPI_COLORS = { "XBA To'lov": "#f59e0b", "1-Qism": "#3b82f6", "2-Qism": "#8b5cf6", "3-Qism": "#10b981" };

function KpiReport({ txns, team, leads }) {
  const T = useT();
  const inpS = inp(T);
  const today = new Date().toISOString().slice(0, 10);
  const firstOfMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1).toISOString().slice(0, 10);
  const [dateFrom, setDateFrom] = useState(firstOfMonth);
  const [dateTo, setDateTo] = useState(today);
  const [selMember, setSelMember] = useState("all");

  const QUICK = [
    { l: "Bu oy", from: firstOfMonth, to: today },
    { l: "O'tgan oy", from: (() => { const d = new Date(); d.setMonth(d.getMonth()-1); return new Date(d.getFullYear(),d.getMonth(),1).toISOString().slice(0,10); })(), to: (() => { const d = new Date(); return new Date(d.getFullYear(),d.getMonth(),0).toISOString().slice(0,10); })() },
    { l: "Bu yil", from: `${new Date().getFullYear()}-01-01`, to: today },
  ];

  const filtered = useMemo(() => txns.filter(t => {
    if (t.type !== "income") return false;
    if (!KPI_CATS.includes(t.cat)) return false;
    if (dateFrom && t.date < dateFrom) return false;
    if (dateTo && t.date > dateTo) return false;
    return true;
  }), [txns, dateFrom, dateTo]);

  const members = useMemo(() => {
    const byId = {};
    filtered.forEach(t => {
      const id = t.by || t.addedBy || 0;
      if (!byId[id]) {
        const m = team.find(tm => tm.id === id);
        byId[id] = { id, name: m?.name || `ID:${id}`, av: m?.av || "?", color: m?.color || "#6b7280", cats: {}, total: 0, count: 0, txns: [] };
      }
      byId[id].cats[t.cat] = (byId[id].cats[t.cat] || 0) + t.amount;
      byId[id].total += t.amount;
      byId[id].count++;
      byId[id].txns.push(t);
    });
    return Object.values(byId).sort((a, b) => b.total - a.total);
  }, [filtered, team]);

  const grandTotal = filtered.reduce((s, t) => s + t.amount, 0);
  const catTotals = useMemo(() => {
    const out = {};
    KPI_CATS.forEach(c => { out[c] = filtered.filter(t => t.cat === c).reduce((s, t) => s + t.amount, 0); });
    return out;
  }, [filtered]);

  const showMember = selMember === "all" ? members : members.filter(m => String(m.id) === selMember);

  return (
    <div style={{ maxWidth: 960, margin: "0 auto" }}>
      {/* Date controls */}
      <div style={{ display: "flex", gap: 8, marginBottom: 18, flexWrap: "wrap", alignItems: "center" }}>
        {QUICK.map(q => (
          <button key={q.l} onClick={() => { setDateFrom(q.from); setDateTo(q.to); }}
            style={{ padding: "6px 14px", borderRadius: 20, fontSize: 11, fontWeight: 700, cursor: "pointer", border: `1px solid ${T.border}`,
              background: dateFrom === q.from && dateTo === q.to ? T.accent : T.card,
              color: dateFrom === q.from && dateTo === q.to ? "#fff" : T.muted }}>
            {q.l}
          </button>
        ))}
        <input type="date" value={dateFrom} onChange={e => setDateFrom(e.target.value)} style={{ ...inpS, width: "auto", fontSize: 11 }} />
        <span style={{ color: T.muted }}>—</span>
        <input type="date" value={dateTo} onChange={e => setDateTo(e.target.value)} style={{ ...inpS, width: "auto", fontSize: 11 }} />
        <select value={selMember} onChange={e => setSelMember(e.target.value)} style={{ ...inpS, width: "auto", fontSize: 11, marginLeft: 8 }}>
          <option value="all">Barcha xodimlar</option>
          {team.filter(m => m.active !== false && !["partner","employer"].includes(m.role)).map(m => <option key={m.id} value={String(m.id)}>{m.name}</option>)}
        </select>
      </div>

      {/* Summary cards */}
      <div style={{ display: "grid", gridTemplateColumns: `repeat(${KPI_CATS.length + 1}, 1fr)`, gap: 10, marginBottom: 22 }}>
        <div style={{ background: T.card, border: `1px solid ${T.border}`, borderRadius: 12, padding: "14px 16px", borderTop: `3px solid ${T.accent}` }}>
          <div style={{ fontSize: 9, fontWeight: 700, color: T.muted, textTransform: "uppercase", marginBottom: 6 }}>💰 JAMI TO'LOVLAR</div>
          <div style={{ fontSize: 22, fontWeight: 900, color: T.accent }}>{fmtMs(grandTotal)}</div>
          <div style={{ fontSize: 10, color: T.muted, marginTop: 4 }}>{filtered.length} ta tranzaksiya</div>
        </div>
        {KPI_CATS.map(cat => (
          <div key={cat} style={{ background: T.card, border: `1px solid ${T.border}`, borderRadius: 12, padding: "14px 16px", borderTop: `3px solid ${KPI_COLORS[cat]}` }}>
            <div style={{ fontSize: 9, fontWeight: 700, color: T.muted, textTransform: "uppercase", marginBottom: 6 }}>{cat}</div>
            <div style={{ fontSize: 18, fontWeight: 900, color: KPI_COLORS[cat] }}>{fmtMs(catTotals[cat] || 0)}</div>
            <div style={{ fontSize: 10, color: T.muted, marginTop: 4 }}>{filtered.filter(t => t.cat === cat).length} ta</div>
          </div>
        ))}
      </div>

      {/* Per-employee table */}
      {showMember.length === 0 ? (
        <div style={{ textAlign: "center", padding: "40px 0", color: T.muted, fontSize: 13 }}>Bu davrda to'lovlar topilmadi</div>
      ) : showMember.map(m => {
        const leadMap = {};
        m.txns.forEach(t => {
          if (!t.leadId) return;
          if (!leadMap[t.leadId]) {
            const lead = leads.find(l => l.id === t.leadId);
            leadMap[t.leadId] = { leadId: t.leadId, name: lead?.name || t.leadId, txns: [] };
          }
          leadMap[t.leadId].txns.push(t);
        });
        const clientRows = Object.values(leadMap).sort((a, b) =>
          b.txns.reduce((s, t) => s + t.amount, 0) - a.txns.reduce((s, t) => s + t.amount, 0)
        );

        return (
          <div key={m.id} style={{ background: T.card, border: `1px solid ${T.border}`, borderRadius: 14, marginBottom: 16, overflow: "hidden" }}>
            {/* Employee header */}
            <div style={{ display: "flex", alignItems: "center", gap: 12, padding: "14px 18px", background: T.card2, borderBottom: `1px solid ${T.border}` }}>
              <div style={{ width: 36, height: 36, borderRadius: "50%", background: m.color, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 13, fontWeight: 800, color: "#fff", flexShrink: 0 }}>{m.av}</div>
              <div style={{ flex: 1 }}>
                <div style={{ fontSize: 14, fontWeight: 800, color: T.text }}>{m.name}</div>
                <div style={{ fontSize: 10, color: T.muted }}>{m.count} ta to'lov · {clientRows.length} ta mijoz</div>
              </div>
              <div style={{ textAlign: "right" }}>
                <div style={{ fontSize: 18, fontWeight: 900, color: T.green }}>{fmtMs(m.total)} so'm</div>
                <div style={{ display: "flex", gap: 6, marginTop: 4, justifyContent: "flex-end", flexWrap: "wrap" }}>
                  {KPI_CATS.filter(c => m.cats[c]).map(c => (
                    <span key={c} style={{ fontSize: 9, fontWeight: 700, padding: "2px 8px", borderRadius: 10, background: `${KPI_COLORS[c]}22`, color: KPI_COLORS[c], border: `1px solid ${KPI_COLORS[c]}44` }}>
                      {c}: {fmtMs(m.cats[c])}
                    </span>
                  ))}
                </div>
              </div>
            </div>

            {/* Client breakdown */}
            <table style={{ width: "100%", borderCollapse: "collapse" }}>
              <thead>
                <tr style={{ background: T.card2 }}>
                  {["Mijoz", "Sana", "Kategoriya", "Summa", "Izoh"].map(h => (
                    <th key={h} style={{ padding: "8px 14px", textAlign: "left", fontSize: 10, fontWeight: 700, color: T.muted, borderBottom: `1px solid ${T.border}` }}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {m.txns.sort((a, b) => b.date?.localeCompare(a.date)).map((t, i) => {
                  const lead = leads.find(l => l.id === t.leadId);
                  return (
                    <tr key={t.id || i} style={{ borderBottom: `1px solid ${T.border}`, background: i % 2 === 0 ? T.card : T.card2 }}>
                      <td style={{ padding: "9px 14px", fontSize: 11, fontWeight: 600, color: T.text }}>{lead?.name || t.leadId || "–"}</td>
                      <td style={{ padding: "9px 14px", fontSize: 11, color: T.muted }}>{t.date || "–"}</td>
                      <td style={{ padding: "9px 14px" }}>
                        <span style={{ fontSize: 10, fontWeight: 700, padding: "2px 8px", borderRadius: 8, background: `${KPI_COLORS[t.cat] || "#6b7280"}22`, color: KPI_COLORS[t.cat] || T.muted, border: `1px solid ${KPI_COLORS[t.cat] || T.border}44` }}>{t.cat}</span>
                      </td>
                      <td style={{ padding: "9px 14px", fontSize: 12, fontWeight: 800, color: T.green }}>{fmtMs(t.amount)} so'm</td>
                      <td style={{ padding: "9px 14px", fontSize: 10, color: T.muted }}>{t.desc || "–"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        );
      })}
    </div>
  );
}

// ─── FINANCE HUB ─────────────────────────────────────────────────────────────
function FinanceHub({ leads, setLeads, team, user, txns, setTxns, config, addNotif, debts, setDebts, roles, extExps=[], setExtExps }) {
  const T = useT();
  const [tab, setTab] = useState("dashboard");
  const canSalary = roles[user?.role]?.canSalary;
  const TABS = [
    { k: "dashboard", l: "📊 Dashboard" },
    { k: "all",       l: "📒 Barcha operatsiyalar" },
    { k: "kassa",     l: "🧾 Kassa" },
    ...(["admin", "finance_manager"].includes(user?.role) ? [{ k: "gazna", l: "🏛 G'azna" }] : []),
    { k: "clients",   l: "💼 Mijozlar Moliyasi" },
    { k: "kpi",       l: "🏆 KPI To'lovlar" },
    ...(canSalary ? [{ k: "salary", l: "👷 Xodim Xarajatlari" }] : []),
    { k: "external",  l: "🏢 Tashqi Kirim/Chiqim" },
    { k: "debts",     l: "⚠️ Qarzlar" },
  ];

  const tabStyle = (k) => ({
    padding: "9px 18px", borderRadius: "8px 8px 0 0", fontSize: 12, fontWeight: 700,
    cursor: "pointer", border: `1px solid ${T.border}`, borderBottom: "none",
    background: tab === k ? T.bg : T.card2,
    color: tab === k ? T.accent : T.muted,
    borderColor: tab === k ? T.border : "transparent",
    marginRight: 3,
  });

  return (
    <div style={{ height: "100%", display: "flex", flexDirection: "column" }}>
      {/* Tab bar */}
      <div style={{ display: "flex", padding: "12px 18px 0", background: T.card, borderBottom: `1px solid ${T.border}`, flexShrink: 0 }}>
        {TABS.map(t => (
          <button key={t.k} onClick={() => setTab(t.k)} style={tabStyle(t.k)}>{t.l}</button>
        ))}
      </div>

      {/* Tab content */}
      <div style={{ flex: 1, overflow: "auto", padding: "20px 18px" }}>
        {tab === "dashboard" && (
          <FinanceDashboard txns={txns} leads={leads} extExps={extExps} />
        )}
        {tab === "all" && (
          <AllTransactions txns={txns} extExps={extExps} leads={leads} />
        )}
        {tab === "kassa" && <KassaTab />}
        {tab === "gazna" && <GaznaTab />}
        {tab === "clients" && (
          <Finance leads={leads} setLeads={setLeads} team={team} user={user}
            txns={txns} setTxns={setTxns} config={config} addNotif={addNotif}
            debts={debts} setDebts={setDebts} extExps={extExps} />
        )}
        {tab === "kpi" && (
          <KpiReport txns={txns} team={team} leads={leads} />
        )}
        {tab === "salary" && (
          <SalaryPage team={team} txns={txns} setTxns={setTxns} user={user} />
        )}
        {tab === "external" && (
          <ExternalExpenses user={user} addNotif={addNotif} items={extExps} setItems={setExtExps} />
        )}
        {tab === "debts" && (
          <DebtsPage debts={debts} setDebts={setDebts} user={user} leads={leads} />
        )}
      </div>
    </div>
  );
}

export { FinanceHub };

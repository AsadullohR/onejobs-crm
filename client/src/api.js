const API = import.meta.env.VITE_API_URL || "http://localhost:3001";

let _token = localStorage.getItem("onejobs_token");

export const setToken = (t) => {
  _token = t;
  localStorage.setItem("onejobs_token", t);
};

export const clearToken = () => {
  _token = null;
  localStorage.removeItem("onejobs_token");
};

export const getToken = () => _token;

// Stable per-browser id. Unlike IP (one office router = one IP for everyone)
// and the user-agent hash (identical office PCs collide), this distinguishes
// individual machines, so logging in from a colleague's computer is visible.
function deviceId() {
  try {
    let d = localStorage.getItem("oj_device_id");
    if (!d) {
      d = (crypto.randomUUID?.() || String(Math.random()).slice(2) + Date.now().toString(36)).replace(/-/g, "").slice(0, 20);
      localStorage.setItem("oj_device_id", d);
    }
    return d;
  } catch { return ""; }
}

async function req(method, path, body) {
  const token = _token || localStorage.getItem("onejobs_token");

  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      "X-Device-Id": deviceId(),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { error: text };
  }

  if (!res.ok) {
    console.error("API ERROR:", res.status, data);
    // Expired/invalid session: clear it and bounce to login instead of
    // showing a confusing "token error" on whatever the user was doing.
    if (res.status === 401 && path !== "/api/auth/login") {
      clearToken();
      alert("Sessiya muddati tugadi. Iltimos, qaytadan kiring.");
      window.location.reload();
    }
    const err = new Error(data.error || `HTTP ${res.status}`);
    err.status = res.status;
    if (data.duplicates) err.duplicates = data.duplicates;
    if (data.duplicate) err.duplicate = true;
    throw err;
  }

  return data;
}

export const authAPI = {
  login: (username, password) =>
    req("POST", "/api/auth/login", { username, password }),
};

export const leadsAPI = {
  getAll: (params = {}) => {
    const q = new URLSearchParams(params).toString();
    return req("GET", `/api/leads${q ? "?" + q : ""}`);
  },
  // Every finance total is computed client-side from this list, so a partial
  // fetch silently understates them. A fixed limit had already been outgrown:
  // the server orders by created_at DESC, so the OLDEST leads fell outside the
  // window -- exactly the departed clients whose profit is confirmed.
  // Keep paging until we actually hold every row.
  getAllPaged: async (limit = 2000) => {
    const first = await req("GET", `/api/leads?limit=${limit}&page=1`);
    const total = Number(first.total || (first.leads || []).length);
    const seen = new Set();
    const leads = [];
    // Deduplicate by id. OFFSET paging can only be exact when the server's sort
    // is total, and a duplicate here renders the same person twice in the
    // pipeline. The server now orders by (created_at, id); this is the belt to
    // that braces, and it also stops one bad page from corrupting the list.
    const take = rows => {
      let added = 0;
      for (const l of rows || []) {
        if (!l || seen.has(l.id)) continue;
        seen.add(l.id);
        leads.push(l);
        added++;
      }
      return added;
    };
    take(first.leads);
    // Bound the loop by pages rather than by rows: if a page returns only
    // duplicates, `leads.length` stops growing and a row-based condition would
    // spin forever.
    // The remaining pages are independent of each other, so fetch them all at
    // once instead of one after another (16k leads = 9 pages: ~10 s in a row,
    // ~2 s together). One extra page covers leads added while we load. Results
    // are merged in page order so the list order is unchanged.
    const lastPage = Math.ceil(total / limit) + 1;
    const pageNos = [];
    for (let page = 2; page <= lastPage; page++) pageNos.push(page);
    const rest = await Promise.all(pageNos.map(page => req("GET", `/api/leads?limit=${limit}&page=${page}`)));
    for (const next of rest) take(next.leads);
    return { ...first, leads, total };
  },
  get: (id) => req("GET", `/api/leads/${id}`),
  getNew: (since) => req("GET", `/api/leads/new?since=${encodeURIComponent(since)}`),
  statusLog: (id) => req("GET", `/api/leads/${id}/status-log`),
  save: (lead) => req("POST", "/api/leads", lead),
  updateProfileFields: (id, patch) => req("PUT", `/api/leads/${id}/profile-fields`, patch),
  setStatus: (id, status) => req("PUT", `/api/leads/${id}/status`, { status }),
  delete: (id) => req("DELETE", `/api/leads/${id}`),
  bulkImport: (leads) => req("POST", "/api/leads/bulk", { leads }),
};

export const cashierAPI = {
  config: () => req("GET", "/api/cashier/config"),
  clients: (q) => req("GET", `/api/cashier/clients?q=${encodeURIComponent(q)}`),
  day: (day) => req("GET", `/api/cashier/day${day ? "?day=" + day : ""}`),
  add: (body) => req("POST", "/api/cashier/payments", body),
  close: (body) => req("POST", "/api/cashier/close", body),
  handover: (body) => req("POST", "/api/cashier/handovers", body),
  undoHandover: (id) => req("DELETE", `/api/cashier/handovers/${id}`),
  closings: (from, to) => req("GET", `/api/cashier/closings?from=${from || ""}&to=${to || ""}`),
  approve: (day, body) => req("POST", `/api/cashier/closings/${day}/approve`, body),
  reopen: (day, body) => req("POST", `/api/cashier/closings/${day}/reopen`, body),
  receiptSession: () => req("POST", "/api/cashier/receipt-session"),
  receiptSessionStatus: (token) => req("GET", `/api/cashier/receipt-session/${token}`),
  uploadReceipt: async (file) => {
    const token = _token || localStorage.getItem("onejobs_token");
    const fd = new FormData();
    fd.append("file", file);
    const res = await fetch(`${API}/api/cashier/receipt`, {
      method: "POST", headers: token ? { Authorization: `Bearer ${token}` } : {}, body: fd,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  },
};

export const gaznaAPI = {
  get: () => req("GET", "/api/gazna"),
  confirm: (id) => req("POST", `/api/gazna/handovers/${id}/confirm`, {}),
  reject: (id, reason) => req("POST", `/api/gazna/handovers/${id}/reject`, { reason }),
  deposit: (body) => req("POST", "/api/gazna/deposits", body),
  opening: (cash, accounts, debts) => req("POST", "/api/gazna/opening", { cash, accounts, debts }),
};

export const txnAPI = {
  getAll: (params = {}) => {
    const q = new URLSearchParams(params).toString();
    return req("GET", `/api/transactions${q ? "?" + q : ""}`);
  },
  create: (txn) => req("POST", "/api/transactions", txn),
  update: (id, txn) => req("PUT", `/api/transactions/${id}`, txn),
  delete: (id) => req("DELETE", `/api/transactions/${id}`),
};

export const tasksAPI = {
  getAll: () => req("GET", "/api/tasks"),
  create: (task) => req("POST", "/api/tasks", task),
  update: (id, task) => req("PUT", `/api/tasks/${id}`, task),
  delete: (id) => req("DELETE", `/api/tasks/${id}`),
};

export const usersAPI = {
  getAll: () => req("GET", "/api/users"),
  save: (user) => req("POST", "/api/users", user),
  update: (id, user) => req("PUT", `/api/users/${id}`, user),
  delete: (id) => req("DELETE", `/api/users/${id}`),
};

// Best-effort browser geolocation. Never rejects — a denied permission or a
// timeout resolves to null so attendance still records (flagged "no_location")
// instead of the whole check-in failing.
export function getLocation() {
  return new Promise((resolve) => {
    if (!navigator.geolocation) return resolve(null);
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    setTimeout(() => finish(null), 12000);
    navigator.geolocation.getCurrentPosition(
      (p) => finish({ lat: p.coords.latitude, lng: p.coords.longitude, acc: Math.round(p.coords.accuracy || 0) }),
      () => finish(null),
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 30000 },
    );
  });
}

export const attendanceAPI = {
  list: (from, to) => {
    const p = new URLSearchParams();
    if (from) p.set("from", from);
    if (to) p.set("to", to);
    const q = p.toString();
    return req("GET", `/api/attendance${q ? "?" + q : ""}`);
  },
  ping: (loc) => req("POST", "/api/attendance/ping", loc || {}),
  checkout: (loc) => req("POST", "/api/attendance/checkout", loc || {}),
  devices: () => req("GET", "/api/attendance/devices"),
};

export const configAPI = {
  getAll: () => req("GET", "/api/config"),
  set: (key, value) => req("PUT", `/api/config/${key}`, { value }),
};

export const statsAPI = {
  get: () => req("GET", "/api/stats"),
  timing: (from, to) => {
    const p = new URLSearchParams();
    if (from) p.set("from", from);
    if (to) p.set("to", to);
    const q = p.toString();
    return req("GET", `/api/stats/timing${q ? "?" + q : ""}`);
  },
  docsSent: (from, to, status) => {
    const p = new URLSearchParams();
    if (from) p.set("from", from);
    if (to) p.set("to", to);
    if (status) p.set("status", status);
    const q = p.toString();
    return req("GET", `/api/stats/docs-sent${q ? "?" + q : ""}`);
  },
  kpi: (from, to) => {
    const p = new URLSearchParams();
    if (from) p.set("from", from);
    if (to) p.set("to", to);
    const q = p.toString();
    return req("GET", `/api/stats/kpi${q ? "?" + q : ""}`);
  },
  funnel: (from, to) => {
    const p = new URLSearchParams();
    if (from) p.set("from", from);
    if (to) p.set("to", to);
    const q = p.toString();
    return req("GET", `/api/stats/funnel${q ? "?" + q : ""}`);
  },
  employees: (from, to) => {
    const p = new URLSearchParams();
    if (from) p.set("from", from);
    if (to) p.set("to", to);
    const q = p.toString();
    return req("GET", `/api/stats/employees${q ? "?" + q : ""}`);
  },
};

export const vacanciesAPI = {
  getAll: () => req("GET", "/api/vacancies"),
  create: (v) => req("POST", "/api/vacancies", v),
  update: (id, v) => req("PUT", `/api/vacancies/${id}`, v),
  delete: (id) => req("DELETE", `/api/vacancies/${id}`),
  getCandidates: (id) => req("GET", `/api/vacancies/${id}/candidates`),
  setPartners: (id, partnerIds) => req("PATCH", `/api/vacancies/${id}/partners`, { partnerIds }),
};

export const candidatesAPI = {
  create: (c) => req("POST", "/api/candidates", c),
  update: (id, c) => req("PUT", `/api/candidates/${id}`, c),
  bulkStatus: (ids, status) => req("PUT", "/api/candidates/bulk-status", { ids, status }),
  delete: (id) => req("DELETE", `/api/candidates/${id}`),
  getByLead: (leadId) => req("GET", `/api/candidates?lead_id=${leadId}`),
  getAll: () => req("GET", "/api/candidates/all"),
};

export const partnerAPI = {
  addCandidate: (data) => req("POST", "/api/partner/candidates", data),
};

export const employerAPI = {
  getWorkers: () => req("GET", "/api/employer/workers"),
  requestVacancy: (v) => req("POST", "/api/employer/vacancy-request", v),
};

export const notifAPI = {
  getAll: () => req("GET", "/api/notifications"),
  create: (message, type) => req("POST", "/api/notifications", { message, type }),
  sendTo: (message, type, userIds) => req("POST", "/api/notifications/send", { message, type, userIds }),
  markRead: (id) => req("PUT", `/api/notifications/${id}/read`, {}),
  markAllRead: () => req("PUT", "/api/notifications/read-all", {}),
  delete: (id) => req("DELETE", `/api/notifications/${id}`),
  clearRead: () => req("DELETE", "/api/notifications"),
};

export const batchAPI = {
  getAll: () => req("GET", "/api/expense-batches"),
  preview: (amount) => req("GET", `/api/expense-batches/preview?amount=${encodeURIComponent(amount)}`),
  create: (b) => req("POST", "/api/expense-batches", b),
  delete: (id) => req("DELETE", `/api/expense-batches/${id}`),
};

export const extExpAPI = {
  getAll: () => req("GET", "/api/external-expenses"),
  create: (e) => req("POST", "/api/external-expenses", e),
  update: (id, e) => req("PUT", `/api/external-expenses/${id}`, e),
  delete: (id) => req("DELETE", `/api/external-expenses/${id}`),
};

export const debtsAPI = {
  getAll: () => req("GET", "/api/debts"),
  create: (d) => req("POST", "/api/debts", d),
  update: (id, d) => req("PUT", `/api/debts/${id}`, d),
  delete: (id) => req("DELETE", `/api/debts/${id}`),
};

export const leadDocsAPI = {
  getByLead: (leadId) => req("GET", `/api/leads/${leadId}/documents`),
  upsert: (leadId, docType, data) => req("PUT", `/api/leads/${leadId}/documents/${docType}`, data),
  delete: (leadId, docType) => req("DELETE", `/api/leads/${leadId}/documents/${encodeURIComponent(docType)}`),
};

export const reportsAPI = {
  openMonthly: (month) => {
    const token = _token || localStorage.getItem("onejobs_token");
    const m = month || new Date().toISOString().slice(0,7);
    window.open(`${API}/api/reports/monthly?month=${m}&token=${token}`, '_blank');
  },
};

export const importAPI = {
  bulkLeads: (leads, ownerSalesId, skipDuplicates = true) =>
    req("POST", "/api/leads/bulk", { leads, ownerSalesId, skipDuplicates }),
  bulkFbLeads: (leads, ownerSalesId) =>
    req("POST", "/api/leads/bulk", { leads, ownerSalesId, checkByPhone: true }),
  checkDuplicate: (name, clientNo) =>
    req("POST", "/api/leads/check-duplicate", { name, clientNo }),
  clearLeadFinance: (leadId) =>
    req("DELETE", `/api/transactions/lead/${leadId}`),
};

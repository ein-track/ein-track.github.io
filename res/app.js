// 1. Tempelkan URL /exec Google Apps Script Anda di sini
const API_URL = "https://script.google.com/macros/s/AKfycbyWHgkbFWxGLm9tnVrpCJPHGgoJt8AGlPuQ1iDWLsmaZ0o-Pu6X6FGnqL5JAmTmZw/exec";

// 2. Tempelkan Google OAuth 2.0 Web Client ID Anda di sini
const GOOGLE_CLIENT_ID = "503622156900-croba059bg083vs923bokhi2o04dvt2q.apps.googleusercontent.com";

const AUTH_SESSION_KEY = "gas_tracker_google_session_v6";

let allCylinders = [];
let archivedCylinders = [];
let lpgData = {
  stock: { gudang_isian: 0, gudang_kosong: 0, dipinjam_relasi: 0, titipan_pinjam_luar: 0, total_aset: 0 },
  loans: [],
  consignments: []
};
let pendingDeliveries = [];
let completeInList = [];
let salesTxMode = "serial"; // "serial" | "lpg"
let salesStageMode = "pending"; // "pending" | "instant"
let purchaseTxMode = "serial"; // "serial" | "lpg"
let pendingAuthAction = null;
let toastTimer = null;

// State Transaksi Sementara
let salesOutList = [];
let salesInList = [];
let purchaseItemList = [];
let pendingUnregContext = null;

function getApiUrl() {
  return API_URL.trim();
}

function getGoogleClientId() {
  return GOOGLE_CLIENT_ID.trim();
}

function getTodayIso() {
  const now = new Date();
  const offsetMs = now.getTimezoneOffset() * 60000;
  return new Date(now.getTime() - offsetMs).toISOString().slice(0, 10);
}

function normalizeDateToIso(rawVal, fallbackVal = "") {
  const tryParse = (val) => {
    const s = String(val || "").trim();
    if (!s) return "";
    // 1. YYYY-MM-DD or YYYY/MM/DD (with optional time suffix)
    let m = s.match(/^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})/);
    if (m) {
      return `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
    }
    // 2. DD/MM/YYYY or DD-MM-YYYY (Indonesian / European format)
    m = s.match(/^(\d{1,2})[-\/](\d{1,2})[-\/](\d{4})/);
    if (m) {
      return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
    }
    // 3. Fallback Date.parse
    const parsed = new Date(s);
    if (!isNaN(parsed.getTime())) {
      const offsetMs = parsed.getTimezoneOffset() * 60000;
      return new Date(parsed.getTime() - offsetMs).toISOString().slice(0, 10);
    }
    return "";
  };
  return tryParse(rawVal) || tryParse(fallbackVal) || "";
}

function getTxChronoKey(row) {
  const txIdDigits = String(row.tx_id || "").replace(/\D/g, "");
  if (txIdDigits.length >= 14) return txIdDigits.slice(0, 14);
  const w = String(row.waktu_input || "").trim();
  if (w) return w;
  return String(row.tx_id || "");
}

function isWarehouseLocation(loc) {
  const v = String(loc || "").trim().toLowerCase();
  return v === "di gudang" || v === "in warehouse";
}

function normalizeOwnership(val) {
  const upper = String(val || "").trim().toUpperCase();
  return upper === "MILIK RELASI" ? "MILIK RELASI" : "ASET";
}

function normalizeCapacityOption(val) {
  const raw = String(val || "").trim();
  if (!raw) return "";
  const compact = raw.toLowerCase().replace(/\s+/g, "").replace(/m³/g, "m3");
  const map = {
    "1m3": "1m3",
    "1.5m3": "1.5m3",
    "6m3": "6m3",
    "7m3": "7m3",
    "10m3": "10m3",
    "40l": "40L"
  };
  return map[compact] || raw;
}

function getPurityBadgeHtml(purity) {
  const p = String(purity || "").trim();
  if (!p) return "";
  const slug = p.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  return `<span class="purity-badge purity-${esc(slug)}">${esc(p)}</span>`;
}

function getOwnershipBadgeHtml(val) {
  const own = normalizeOwnership(val);
  const cls = own === "MILIK RELASI" ? "own-relasi" : "own-aset";
  return `<span class="own-badge ${cls}">${esc(own)}</span>`;
}

function getAuthSession() {
  try {
    const raw = sessionStorage.getItem(AUTH_SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !parsed.id_token || !parsed.email) return null;
    if (parsed.exp && Date.now() >= Number(parsed.exp) * 1000) {
      sessionStorage.removeItem(AUTH_SESSION_KEY);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function isAuthorized() {
  return Boolean(getAuthSession());
}

function decodeJwtPayload(token) {
  const parts = String(token || "").split(".");
  if (parts.length < 2) throw new Error("Token kredensial Google tidak valid.");
  const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  return JSON.parse(atob(padded));
}

function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function showToast(msg) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 3600);
}

function updateStatusBadges(syncOk = true) {
  const syncPill = document.getElementById("syncPill");
  if (!getApiUrl()) {
    syncPill.textContent = "URL API Belum Diatur";
    syncPill.className = "pill sync-error";
  } else if (syncOk) {
    syncPill.textContent = "Data Tersinkronisasi";
    syncPill.className = "pill sync-cloud";
  } else {
    syncPill.textContent = "Gagal Sinkronisasi";
    syncPill.className = "pill sync-error";
  }

  const session = getAuthSession();
  const loggedIn = Boolean(session);
  const authPill = document.getElementById("authPill");
  const authToggleBtn = document.getElementById("authToggleBtn");
  const readonlyBanner = document.getElementById("readonlyBanner");

  document.querySelectorAll(".auth-only").forEach(el => {
    if (!loggedIn) {
      el.style.display = "none";
    } else {
      el.style.display = el.classList.contains("action-bar") ? "flex" : "inline-flex";
    }
  });

  if (session) {
    authPill.textContent = `Masuk: ${session.email}`;
    authPill.className = "pill auth-unlocked";
    authToggleBtn.textContent = "Keluar";
    authToggleBtn.className = "btn btn-dark-outline";
    readonlyBanner.classList.add("hidden");
  } else {
    authPill.textContent = "Mode Lihat Saja";
    authPill.className = "pill auth-locked";
    authToggleBtn.textContent = "Masuk dengan Google";
    authToggleBtn.className = "btn btn-success";
    readonlyBanner.classList.remove("hidden");
  }
}

/* Sembunyikan & kosongkan kolom Relasi/Stasiun saat lokasi Di Gudang */
function syncClientStationFieldVisibility() {
  const loc = document.getElementById("location").value;
  const locationGroup = document.getElementById("locationGroup");
  const clientGroup = document.getElementById("clientStationGroup");
  const clientLabel = document.getElementById("clientStationLabel");
  const clientInput = document.getElementById("client_or_station");

  if (isWarehouseLocation(loc)) {
    clientInput.value = "";
    clientGroup.style.display = "none";
    locationGroup.classList.add("full");
  } else {
    clientGroup.style.display = "flex";
    locationGroup.classList.remove("full");
    if (loc === "Di Relasi" || loc === "Di Pelanggan") {
      clientLabel.textContent = "Nama Relasi";
      clientInput.placeholder = "cth. PT OJI";
    } else if (loc === "Di Pengisian" || loc === "Di Stasiun Pengisian") {
      clientLabel.textContent = "Nama Pengisian";
      clientInput.placeholder = "cth. Pengisian Samator";
    } else {
      clientLabel.textContent = "Nama Relasi / Pengisian / Rak";
      clientInput.placeholder = "cth. PT OJI / Pengisian Samator";
    }
  }
}

/* Riwayat 3 Pengeditan Terakhir */
function parseEditHistory(raw) {
  if (Array.isArray(raw)) return raw.slice(0, 3);
  try {
    const parsed = JSON.parse(raw || "[]");
    return Array.isArray(parsed) ? parsed.slice(0, 3) : [];
  } catch {
    return [];
  }
}

function openHistoryModal(item) {
  document.getElementById("historyModalTitle").textContent = `Riwayat: ${item.cylinder_number}`;
  const listEl = document.getElementById("historyList");
  const entries = parseEditHistory(item.edit_history);

  if (!entries.length) {
    const fallback = item.updated_at
      ? `<div class="history-item">
           <div class="history-item-head">
             <strong>${esc(item.updated_by || "-")}</strong>
             <span>${esc(item.updated_at)}</span>
           </div>
           <div class="history-item-summary">Pembaruan terakhir tercatat (detail perubahan sebelumnya belum tersedia).</div>
         </div>`
      : `<div class="history-empty">Belum ada riwayat pengeditan tercatat untuk tabung ini.</div>`;
    listEl.innerHTML = fallback;
  } else {
    listEl.innerHTML = entries.map((entry, idx) => `
      <div class="history-item">
        <div class="history-item-head">
          <strong>#${idx + 1} • ${esc(entry.by || "-")}</strong>
          <span>${esc(entry.at || "-")}</span>
        </div>
        <div class="history-item-summary">${esc(entry.summary || "-")}</div>
      </div>
    `).join("");
  }

  document.getElementById("historyModal").classList.add("open");
}

/* Modal Google Identity Services Sign-In */
function renderGoogleSignInButton() {
  const container = document.getElementById("googleBtnContainer");
  const warningEl = document.getElementById("clientIdMissingNote");
  const errEl = document.getElementById("authError");
  const clientId = getGoogleClientId();

  container.innerHTML = "";
  if (!clientId) {
    warningEl.style.display = "block";
    return;
  }
  warningEl.style.display = "none";

  if (!window.google || !window.google.accounts || !window.google.accounts.id) {
    errEl.textContent = "Pustaka Google Sign-In sedang dimuat atau terblokir. Tunggu 2 detik dan coba lagi.";
    errEl.style.display = "block";
    return;
  }

  window.google.accounts.id.initialize({
    client_id: clientId,
    callback: handleGoogleCredentialResponse
  });

  window.google.accounts.id.renderButton(container, {
    theme: "outline",
    size: "large",
    text: "signin_with",
    shape: "rectangular",
    locale: "id",
    width: 280
  });
}

async function handleGoogleCredentialResponse(response) {
  const errEl = document.getElementById("authError");
  errEl.style.display = "none";
  errEl.textContent = "";

  try {
    const idToken = response && response.credential;
    if (!idToken) throw new Error("Tidak ada kredensial yang dikembalikan dari Google.");

    const apiUrl = getApiUrl();
    if (!apiUrl) {
      errEl.textContent = "API_URL belum diatur di dalam res/app.js.";
      errEl.style.display = "block";
      return;
    }

    const claims = decodeJwtPayload(idToken);
    const email = String(claims.email || "").trim().toLowerCase();

    showToast("Memverifikasi izin akun Google...");
    const res = await fetch(apiUrl, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ action: "verify_token", id_token: idToken })
    });
    const data = await res.json();
    if (!data.ok) {
      errEl.textContent = data.error || "Akun Google Anda tidak memiliki izin untuk mengedit.";
      errEl.style.display = "block";
      return;
    }

    sessionStorage.setItem(AUTH_SESSION_KEY, JSON.stringify({
      id_token: idToken,
      email: email,
      name: claims.name || email,
      exp: claims.exp || 0
    }));

    document.getElementById("authModal").classList.remove("open");
    updateStatusBadges(true);
    renderView();
    showToast(`Berhasil masuk sebagai ${email}`);

    if (pendingAuthAction) {
      const fn = pendingAuthAction;
      pendingAuthAction = null;
      fn();
    }
  } catch (err) {
    errEl.textContent = "Verifikasi masuk gagal: " + err.message;
    errEl.style.display = "block";
  }
}

function openAuthPopup(callback) {
  pendingAuthAction = typeof callback === "function" ? callback : null;
  const errEl = document.getElementById("authError");
  errEl.style.display = "none";
  errEl.textContent = "";
  document.getElementById("authModal").classList.add("open");
  renderGoogleSignInButton();
}

function requireAuth(callback) {
  if (isAuthorized()) {
    callback();
  } else {
    openAuthPopup(callback);
  }
}

function signOutSession() {
  sessionStorage.removeItem(AUTH_SESSION_KEY);
  document.getElementById("formModal").classList.remove("open");
  document.getElementById("salesModal").classList.remove("open");
  document.getElementById("purchaseModal").classList.remove("open");
  document.getElementById("logsModal").classList.remove("open");
  const rptModal = document.getElementById("reportPrintModal");
  if (rptModal) rptModal.classList.remove("open");
  if (window.google && window.google.accounts && window.google.accounts.id) {
    window.google.accounts.id.disableAutoSelect();
  }
  updateStatusBadges(true);
  renderView();
  showToast("Keluar: Beralih kembali ke Mode Lihat Saja.");
}

/* Helper API Google Apps Script */
async function postToSheet(payload) {
  const apiUrl = getApiUrl();
  if (!apiUrl) throw new Error("API_URL belum dikonfigurasi di res/app.js.");
  const session = getAuthSession();
  const res = await fetch(apiUrl, {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify({
      ...payload,
      id_token: session ? session.id_token : ""
    })
  });
  return await res.json();
}

const DATA_CACHE_KEY = "ein_cyl_tracker_cache_v1_" + location.pathname;

function hydrateDataFromCache() {
  try {
    const raw = localStorage.getItem(DATA_CACHE_KEY);
    if (!raw) return false;
    const cached = JSON.parse(raw);
    if (cached && Array.isArray(cached.cylinders)) {
      allCylinders = cached.cylinders;
      archivedCylinders = Array.isArray(cached.archived_cylinders) ? cached.archived_cylinders : [];
      if (cached.lpg) {
        lpgData = {
          stock: cached.lpg.stock || lpgData.stock,
          loans: Array.isArray(cached.lpg.loans) ? cached.lpg.loans : [],
          consignments: Array.isArray(cached.lpg.consignments) ? cached.lpg.consignments : []
        };
      }
      pendingDeliveries = Array.isArray(cached.pending_deliveries) ? cached.pending_deliveries : [];
      renderView();
      return true;
    }
  } catch (e) {}
  return false;
}

function saveDataToCache(payload) {
  try {
    localStorage.setItem(DATA_CACHE_KEY, JSON.stringify({
      cylinders: payload.cylinders || [],
      archived_cylinders: payload.archived_cylinders || [],
      lpg: payload.lpg || null,
      pending_deliveries: payload.pending_deliveries || [],
      ts: Date.now()
    }));
  } catch (e) {}
}

async function refreshData() {
  const apiUrl = getApiUrl();
  const refreshBtn = document.getElementById("refreshBtn");

  if (!apiUrl) {
    updateStatusBadges(false);
    renderView();
    showToast("Atur API_URL di dalam res/app.js untuk memuat data Google Sheet.");
    return;
  }

  // Render cached snapshot immediately on first paint while revalidating in background
  if (allCylinders.length === 0) {
    hydrateDataFromCache();
  }

  refreshBtn.disabled = true;
  refreshBtn.textContent = "Menyinkronkan...";
  try {
    const res = await fetch(apiUrl);
    const data = await res.json();
    if (Array.isArray(data)) {
      allCylinders = data;
      saveDataToCache({ cylinders: data });
      updateStatusBadges(true);
      renderView();
    } else if (data && Array.isArray(data.cylinders)) {
      allCylinders = data.cylinders;
      archivedCylinders = Array.isArray(data.archived_cylinders) ? data.archived_cylinders : [];
      if (data.lpg) {
        lpgData = {
          stock: data.lpg.stock || lpgData.stock,
          loans: Array.isArray(data.lpg.loans) ? data.lpg.loans : [],
          consignments: Array.isArray(data.lpg.consignments) ? data.lpg.consignments : []
        };
      }
      pendingDeliveries = Array.isArray(data.pending_deliveries) ? data.pending_deliveries : [];
      saveDataToCache(data);
      updateStatusBadges(true);
      renderView();
    } else if (data && data.error) {
      updateStatusBadges(false);
      showToast("Kesalahan API Sheet: " + data.error);
    }
  } catch (err) {
    updateStatusBadges(false);
    showToast("Gagal menghubungi API Google Sheet: " + err.message);
  } finally {
    refreshBtn.disabled = false;
    refreshBtn.textContent = "Segarkan";
  }
}

function renderView() {
  const loggedIn = isAuthorized();

  document.getElementById("statTotal").textContent = allCylinders.length;
  document.getElementById("statWarehouse").textContent = allCylinders.filter(
    c => isWarehouseLocation(c.location)
  ).length;
  document.getElementById("statClients").textContent = allCylinders.filter(
    c => c.location === "Di Relasi" || c.location === "Di Pelanggan"
  ).length;
  document.getElementById("statRefill").textContent = allCylinders.filter(
    c => c.location === "Di Pengisian" || c.location === "Di Stasiun Pengisian"
  ).length;

  const stLpg = lpgData.stock || {};
  const lpgFilled = Number(stLpg.gudang_isian) || 0;
  const lpgEmpty = Number(stLpg.gudang_kosong) || 0;
  const lpgLoan = Number(stLpg.dipinjam_relasi) || 0;
  const lpgConsign = Number(stLpg.titipan_pinjam_luar) || 0;
  const lpgNetAset = Math.max(0, (lpgFilled + lpgEmpty + lpgLoan) - lpgConsign);

  document.getElementById("lpgStatFilled").textContent = lpgFilled;
  document.getElementById("lpgStatEmpty").textContent = lpgEmpty;
  document.getElementById("lpgStatLoan").textContent = lpgLoan;
  if (document.getElementById("lpgStatConsign")) {
    document.getElementById("lpgStatConsign").textContent = lpgConsign;
  }
  document.getElementById("lpgStatTotal").textContent = lpgNetAset;
  document.getElementById("lpgLoanClientCount").textContent = (lpgData.loans || []).length;
  if (document.getElementById("lpgConsignCount")) {
    document.getElementById("lpgConsignCount").textContent = (lpgData.consignments || []).length;
  }

  const pendingStrip = document.getElementById("pendingDeliveryStrip");
  if (pendingStrip) {
    if (pendingDeliveries.length > 0) {
      pendingStrip.style.display = "flex";
      document.getElementById("pendingCountBadge").textContent = pendingDeliveries.length;
      const refillOutCount = pendingDeliveries.filter(p => p.source_type === "refill_out").length;
      const refillRetCount = pendingDeliveries.filter(p => p.source_type === "refill_return").length;
      const delivPendCount = pendingDeliveries.length - refillOutCount - refillRetCount;
      const parts = [];
      if (delivPendCount > 0) parts.push(`<strong>${delivPendCount}</strong> pengiriman relasi`);
      if (refillOutCount > 0) parts.push(`<strong>${refillOutCount}</strong> kirim refill`);
      if (refillRetCount > 0) parts.push(`<strong>${refillRetCount}</strong> terima refill di jalan`);
      document.getElementById("pendingSummaryText").innerHTML =
        `Ada ${parts.join(", ")} berjalan menunggu konfirmasi selesai atau pembatalan.`;
    } else {
      pendingStrip.style.display = "none";
    }
  }

  const q = document.getElementById("searchInput").value.trim().toLowerCase();
  const ownFilter = document.getElementById("ownershipFilter").value;
  const loc = document.getElementById("locationFilter").value;
  const gas = document.getElementById("gasFilter").value;
  const purityFltr = document.getElementById("purityFilter") ? document.getElementById("purityFilter").value : "";
  const st = document.getElementById("statusFilter").value;
  const includeArchive = Boolean(document.getElementById("includeArchiveToggle")?.checked);

  const archiveCountPill = document.getElementById("archiveCountPill");
  if (archiveCountPill) archiveCountPill.textContent = archivedCylinders.length;

  const sourcePool = includeArchive
    ? [
        ...allCylinders.map(c => ({ ...c, _isArchived: false })),
        ...archivedCylinders.map(c => ({ ...c, _isArchived: true }))
      ]
    : allCylinders.map(c => ({ ...c, _isArchived: false }));

  const filtered = sourcePool
    .filter(item => {
      const itemOwn = normalizeOwnership(item.ownership);
      if (ownFilter && itemOwn !== ownFilter) return false;
      if (loc && item.location !== loc) return false;
      if (gas && item.gas_type !== gas) return false;
      if (purityFltr && String(item.purity || "").trim() !== purityFltr) return false;
      if (st && item.status !== st) return false;
      if (q) {
        const hay = [
          item.cylinder_number,
          itemOwn,
          item.gas_type,
          item.capacity,
          item.purity,
          item.location,
          isWarehouseLocation(item.location) ? "" : item.client_or_station,
          item.status,
          item.notes,
          item.sold_to_relasi,
          item.archive_notes,
          item._isArchived ? "arsip archived jual putus" : "",
          item.updated_by
        ].join(" ").toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    })
    .sort((a, b) => (b.updated_at || "").localeCompare(a.updated_at || "") || Number(b.id) - Number(a.id));

  const tbody = document.getElementById("cylinderTableBody");
  const mobileList = document.getElementById("mobileCardList");
  const emptyState = document.getElementById("emptyState");

  const filledCount = filtered.filter(c => String(c.status || "").trim().toLowerCase() === "isian").length;
  const emptyCount = filtered.filter(c => String(c.status || "").trim().toLowerCase() === "kosongan").length;
  const asetCount = filtered.filter(c => normalizeOwnership(c.ownership) === "ASET").length;
  const relasiCount = filtered.filter(c => normalizeOwnership(c.ownership) === "MILIK RELASI").length;

  const getStatusBadgeHtml = (status) => {
    const val = String(status || "").trim();
    const lower = val.toLowerCase();
    if (lower === "isian") {
      return `<span class="badge status-isian">${esc(val)}</span>`;
    }
    if (lower === "kosongan") {
      return `<span class="badge status-kosongan">${esc(val)}</span>`;
    }
    return `<span class="status-tag">${esc(val || "-")}</span>`;
  };

  document.getElementById("filteredTotalCount").textContent = filtered.length;
  document.getElementById("allTotalCount").textContent = allCylinders.length;
  document.getElementById("filteredFilledCount").textContent = filledCount;
  document.getElementById("filteredEmptyCount").textContent = emptyCount;
  document.getElementById("filteredAsetCount").textContent = asetCount;
  document.getElementById("filteredRelasiCount").textContent = relasiCount;

  if (!filtered.length) {
    tbody.innerHTML = "";
    mobileList.innerHTML = "";
    emptyState.style.display = "block";
    return;
  }
  emptyState.style.display = "none";

  tbody.innerHTML = filtered.map(item => {
    const isArch = Boolean(item._isArchived);
    const locLabel = isArch ? "Diarsipkan (Jual Putus)" : (item.location || "Di Gudang");
    const locClass = isArch ? "loc-Diarsipkan" : ("loc-" + String(locLabel).replace(/\s+/g, "-"));
    const combinedNote = isArch
      ? [item.sold_to_relasi ? `Pembeli: ${item.sold_to_relasi}` : "", item.archive_notes, item.notes].filter(Boolean).join(" • ")
      : item.notes;
    const noteHtml = combinedNote ? `<div class="note-subtext">${esc(combinedNote)}</div>` : "";
    const editorName = item.updated_by ? esc(item.updated_by) : "-";
    const updatedTime = item.updated_at ? `<div class="audit-time">${esc(item.updated_at)}</div>` : "";
    const clientDisplay = isArch
      ? esc(item.sold_to_relasi || item.client_or_station || "-")
      : (isWarehouseLocation(item.location) ? "-" : esc(item.client_or_station || "-"));

    const actionBtns = isArch
      ? (loggedIn
          ? `<button class="btn btn-outline btn-sm" type="button" data-arch-history-num="${esc(item.cylinder_number)}">Riwayat</button>
             <button class="btn btn-archive btn-sm" type="button" data-restore-num="${esc(item.cylinder_number)}" title="Pulihkan sebagai Milik Relasi">Pulihkan</button>`
          : `<button class="btn btn-outline btn-sm" type="button" data-arch-history-num="${esc(item.cylinder_number)}">Riwayat</button>`)
      : `<button class="btn btn-outline btn-sm" type="button" data-history-id="${esc(item.id)}">Riwayat</button>
         ${loggedIn
            ? `<button class="btn btn-outline btn-sm" type="button" data-edit-id="${esc(item.id)}">Edit</button>
               <button class="btn btn-archive btn-sm" type="button" data-archive-id="${esc(item.id)}">Arsipkan</button>
               <button class="btn btn-danger btn-sm" type="button" data-delete-id="${esc(item.id)}">Hapus</button>`
            : ""}`;

    return `
      <tr class="${isArch ? "row-archived" : ""}">
        <td>
          <div class="cyl-cell-wrap">
            <span class="cyl-code">${esc(item.cylinder_number)}</span>
            ${getOwnershipBadgeHtml(item.ownership)}
          </div>
        </td>
        <td>
          <div class="flex items-center flex-wrap gap-1.5">
            <strong>${esc(item.gas_type)}</strong>
            ${getPurityBadgeHtml(item.purity)}
          </div>
          ${noteHtml}
        </td>
        <td>${esc(normalizeCapacityOption(item.capacity) || "-")}</td>
        <td><span class="badge ${esc(locClass)}">${esc(locLabel)}</span></td>
        <td>${clientDisplay}</td>
        <td>${getStatusBadgeHtml(item.status)}</td>
        <td>${esc(item.last_inspection || "-")}</td>
        <td class="audit-cell">${editorName}${updatedTime}</td>
        <td>
          <div class="actions grid grid-cols-2 gap-1 w-[138px]">
            ${actionBtns}
          </div>
        </td>
      </tr>
    `;
  }).join("");

  mobileList.innerHTML = filtered.map(item => {
    const isArch = Boolean(item._isArchived);
    const locLabel = isArch ? "Diarsipkan (Jual Putus)" : (item.location || "Di Gudang");
    const locClass = isArch ? "loc-Diarsipkan" : ("loc-" + String(locLabel).replace(/\s+/g, "-"));
    const clientDisplay = isArch
      ? esc(item.sold_to_relasi || item.client_or_station || "-")
      : (isWarehouseLocation(item.location) ? "-" : esc(item.client_or_station || "-"));
    const combinedNote = isArch
      ? [item.sold_to_relasi ? `Pembeli: ${item.sold_to_relasi}` : "", item.archive_notes, item.notes].filter(Boolean).join(" • ")
      : item.notes;
    const noteHtml = combinedNote
      ? `<div class="meta-item full"><span class="meta-label">Catatan</span>${esc(combinedNote)}</div>`
      : "";

    const cardBtns = isArch
      ? `<button class="btn btn-outline btn-sm" type="button" data-arch-history-num="${esc(item.cylinder_number)}">Riwayat</button>
         ${loggedIn ? `<button class="btn btn-archive btn-sm" type="button" data-restore-num="${esc(item.cylinder_number)}">Pulihkan (Milik Relasi)</button>` : ""}`
      : `<button class="btn btn-outline btn-sm" type="button" data-history-id="${esc(item.id)}">Riwayat</button>
         ${loggedIn
            ? `<button class="btn btn-outline btn-sm" type="button" data-edit-id="${esc(item.id)}">Edit</button>
               <button class="btn btn-archive btn-sm" type="button" data-archive-id="${esc(item.id)}">Arsipkan</button>
               <button class="btn btn-danger btn-sm" type="button" data-delete-id="${esc(item.id)}">Hapus</button>`
            : ""}`;

    return `
      <div class="cyl-card ${isArch ? "cyl-card-archived" : ""}">
        <div class="cyl-card-top">
          <div class="cyl-cell-wrap">
            <span class="cyl-code">${esc(item.cylinder_number)}</span>
            ${getOwnershipBadgeHtml(item.ownership)}
          </div>
          <span class="badge ${esc(locClass)}">${esc(locLabel)}</span>
        </div>
        <div class="cyl-card-title flex items-center flex-wrap gap-1.5">
          <span>${esc(item.gas_type)}</span>
          ${getStatusBadgeHtml(item.status)}
          ${getPurityBadgeHtml(item.purity)}
        </div>
        <div class="cyl-card-meta">
          <div class="meta-item">
            <span class="meta-label">Ukuran</span>
            <strong>${esc(normalizeCapacityOption(item.capacity) || "-")}</strong>
          </div>
          <div class="meta-item">
            <span class="meta-label">Tgl Pengiriman</span>
            ${esc(item.last_inspection || "-")}
          </div>
          <div class="meta-item full">
            <span class="meta-label">${isArch ? "Pembeli (Jual Putus)" : "Relasi / Stasiun / Rak"}</span>
            ${clientDisplay}
          </div>
          ${noteHtml}
        </div>
        <div class="cyl-card-actions">
          ${cardBtns}
        </div>
      </div>
    `;
  }).join("");
}

/* =========================================================
   FITUR TRANSAKSI PENJUALAN & PEMBELIAN + KONFIRMASI TABUNG BARU
   ========================================================= */

function extractCylNumFromInput(rawVal) {
  const trimmed = String(rawVal || "").trim();
  if (!trimmed) return "";
  // Jika pengguna memilih dari datalist yang berformat "TBG-001 | Oxygen (O2) - Di Gudang"
  return trimmed.split("|")[0].trim();
}

function populateTransactionDatalists() {
  // Datalist Relasi & Stasiun dari data existing
  const clients = Array.from(new Set([
    ...allCylinders
      .filter(c => c.location === "Di Relasi" || c.location === "Di Pelanggan")
      .map(c => String(c.client_or_station || "").trim()),
    ...(lpgData.loans || []).map(l => String(l.nama_relasi || "").trim())
  ].filter(Boolean))).sort();

  const stations = Array.from(new Set(
    allCylinders
      .filter(c => c.location === "Di Pengisian" || c.location === "Di Stasiun Pengisian")
      .map(c => String(c.client_or_station || "").trim())
      .filter(Boolean)
  )).sort();

  document.getElementById("clientDatalist").innerHTML = clients.map(c => `<option value="${esc(c)}"></option>`).join("");
  document.getElementById("stationDatalist").innerHTML = stations.map(s => `<option value="${esc(s)}"></option>`).join("");

  // Datalist Tabung Keluar (prioritas Isian di Gudang)
  const outCandidates = allCylinders.filter(
    c => isWarehouseLocation(c.location) && String(c.status || "").toLowerCase() === "isian"
  );
  document.getElementById("salesOutDatalist").innerHTML = outCandidates.map(c => {
    const spec = [normalizeCapacityOption(c.capacity), c.purity].filter(Boolean).join(" • ") || "-";
    return `<option value="${esc(c.cylinder_number)} | ${esc(c.gas_type)} (${esc(spec)})"></option>`;
  }).join("");

  // Datalist Tabung Masuk Kosongan (prioritas yang sedang di Relasi)
  const clientFilter = (document.getElementById("salesClient")?.value || "").trim().toLowerCase();
  const allInClient = allCylinders.filter(
    c => c.location === "Di Relasi" || c.location === "Di Pelanggan"
  );
  const inCandidates = clientFilter
    ? allInClient.filter(c => String(c.client_or_station || "").trim().toLowerCase() === clientFilter)
    : allInClient;
  const activeInOpts = inCandidates.map(c => {
    const spec = [normalizeCapacityOption(c.capacity), c.purity].filter(Boolean).join(" • ");
    return `<option value="${esc(c.cylinder_number)} | ${esc(c.gas_type)}${spec ? " (" + esc(spec) + ")" : ""} • ${esc(c.client_or_station || "-")}"></option>`;
  });
  const archivedInOpts = archivedCylinders.map(c => {
    const spec = [normalizeCapacityOption(c.capacity), c.purity].filter(Boolean).join(" • ");
    return `<option value="${esc(c.cylinder_number)} | ${esc(c.gas_type)}${spec ? " (" + esc(spec) + ")" : ""} [ARSIP • MILIK RELASI]"></option>`;
  });
  document.getElementById("salesInDatalist").innerHTML = [...activeInOpts, ...archivedInOpts].join("");

  renderSalesClientEmptyPool();

  // Datalist Pembelian / Refill berdasarkan jenis transaksi
  const pType = document.getElementById("purchaseType").value;
  const supplierFilter = (document.getElementById("purchaseSupplier")?.value || "").trim().toLowerCase();
  let pCandidates = [];
  if (pType === "Kirim Refill") {
    pCandidates = allCylinders.filter(c => isWarehouseLocation(c.location) && String(c.status || "").toLowerCase() === "kosongan");
  } else if (pType === "Terima Refill" || pType === "Terima Refill Langsung Relasi") {
    const allInRefill = allCylinders.filter(c => c.location === "Di Pengisian" || c.location === "Di Stasiun Pengisian");
    pCandidates = supplierFilter
      ? allInRefill.filter(c => String(c.client_or_station || "").trim().toLowerCase() === supplierFilter)
      : allInRefill;
  }
  document.getElementById("purchaseDatalist").innerHTML = pCandidates.map(c => {
    const spec = [normalizeCapacityOption(c.capacity), c.purity].filter(Boolean).join(" • ");
    const stName = String(c.client_or_station || "").trim();
    return `<option value="${esc(c.cylinder_number)} | ${esc(c.gas_type)}${spec ? " (" + esc(spec) + ")" : ""}${stName ? " • " + esc(stName) : ""}"></option>`;
  }).join("");

  renderPurchaseRefillStationPool();
  renderSalesClientEmptyPool();
}

function renderPurchaseRefillStationPool() {
  const pillsWrap = document.getElementById("purchaseStationQuickPills");
  const poolBox = document.getElementById("purchaseStationPoolBox");
  if (!pillsWrap || !poolBox) return;

  const pType = document.getElementById("purchaseType")?.value || "";
  const isReceiveRefill = purchaseTxMode === "serial" && (pType === "Terima Refill" || pType === "Terima Refill Langsung Relasi");

  if (!isReceiveRefill) {
    pillsWrap.style.display = "none";
    pillsWrap.innerHTML = "";
    poolBox.style.display = "none";
    poolBox.innerHTML = "";
    return;
  }

  const inRefillCylinders = allCylinders.filter(
    c => c.location === "Di Pengisian" || c.location === "Di Stasiun Pengisian"
  );

  // Kelompokkan tabung berdasarkan nama tempat pengisian
  const stationMap = new Map();
  inRefillCylinders.forEach(c => {
    const rawName = String(c.client_or_station || "").trim() || "(Tanpa Nama Pengisian)";
    const key = rawName.toLowerCase();
    if (!stationMap.has(key)) {
      stationMap.set(key, { name: rawName, items: [] });
    }
    stationMap.get(key).items.push(c);
  });

  const stationGroups = Array.from(stationMap.values()).sort((a, b) => a.name.localeCompare(b.name));
  const currentSupplierRaw = (document.getElementById("purchaseSupplier")?.value || "").trim();
  const currentSupplierKey = currentSupplierRaw.toLowerCase();

  if (stationGroups.length > 0) {
    pillsWrap.style.display = "flex";
    pillsWrap.innerHTML = stationGroups.map(g => {
      const isSelected = currentSupplierKey && g.name.toLowerCase() === currentSupplierKey;
      const isUnnamed = g.name === "(Tanpa Nama Pengisian)";
      return `<button type="button" class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-semibold border transition-all cursor-pointer ${
        isSelected
          ? "bg-amber-600 text-white border-amber-600 shadow-2xs"
          : "bg-white text-slate-700 border-slate-200 hover:border-amber-400 hover:bg-amber-50/70"
      }" data-pick-station="${isUnnamed ? "" : esc(g.name)}">
        <span>${esc(g.name)}</span>
        <span class="px-1.5 py-0.2 rounded-full text-[10px] ${isSelected ? "bg-white/25 text-white" : "bg-slate-100 text-slate-600"}">${g.items.length}</span>
      </button>`;
    }).join("");
  } else {
    pillsWrap.style.display = "none";
    pillsWrap.innerHTML = "";
  }

  // Filter daftar tabung sesuai tempat pengisian yang dipilih (jika sudah diisi), atau tampilkan semua yang Di Pengisian
  const exactGroup = currentSupplierKey ? stationMap.get(currentSupplierKey) : null;
  const partialMatches = (!exactGroup && currentSupplierKey)
    ? inRefillCylinders.filter(c => String(c.client_or_station || "").toLowerCase().includes(currentSupplierKey))
    : null;

  const visibleCylinders = exactGroup
    ? exactGroup.items
    : (partialMatches !== null ? partialMatches : inRefillCylinders);

  poolBox.style.display = "block";

  if (!inRefillCylinders.length) {
    poolBox.innerHTML = `<div class="text-xs text-slate-500">Saat ini tidak ada tabung berstatus <strong>Di Pengisian</strong> di sistem.</div>`;
    return;
  }

  if (!visibleCylinders.length) {
    poolBox.innerHTML = `<div class="flex items-center justify-between gap-2 text-xs text-slate-600">
      <span>Tidak ada tabung <strong>Di Pengisian</strong> pada <strong>${esc(currentSupplierRaw)}</strong>.</span>
      <button type="button" class="text-amber-700 font-semibold underline cursor-pointer shrink-0" data-clear-station="true">Tampilkan Semua (${inRefillCylinders.length})</button>
    </div>`;
    return;
  }

  const selectedSet = new Set(purchaseItemList.map(i => i.cylinder_number.toLowerCase()));
  const unselectedCount = visibleCylinders.filter(c => !selectedSet.has(c.cylinder_number.toLowerCase())).length;

  const headerTitle = exactGroup
    ? `Tabung di ${esc(exactGroup.name)} (${visibleCylinders.length})`
    : (currentSupplierKey
        ? `Tabung cocok "${esc(currentSupplierRaw)}" (${visibleCylinders.length})`
        : `Semua Tabung Sedang Di Pengisian (${visibleCylinders.length})`);

  const cardsHtml = visibleCylinders.map(c => {
    const isChecked = selectedSet.has(c.cylinder_number.toLowerCase());
    const spec = [normalizeCapacityOption(c.capacity), c.purity].filter(Boolean).join(" • ");
    const stLabel = String(c.client_or_station || "").trim();
    return `<button type="button" class="text-left inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border text-xs transition-all cursor-pointer ${
      isChecked
        ? "bg-emerald-600 text-white border-emerald-600 shadow-2xs"
        : "bg-white text-slate-800 border-slate-200/90 hover:border-amber-400 hover:bg-amber-50/50"
    }" data-toggle-refill-cyl="${esc(c.cylinder_number)}">
      <span class="font-mono font-bold">${isChecked ? "✓ " : "+ "}${esc(c.cylinder_number)}</span>
      <span class="${isChecked ? "text-emerald-100" : "text-slate-500"} text-[11px]">${esc(c.gas_type)}${spec ? " (" + esc(spec) + ")" : ""}${!exactGroup && stLabel ? " • " + esc(stLabel) : ""}</span>
    </button>`;
  }).join("");

  poolBox.innerHTML = `
    <div class="flex items-center justify-between gap-2 mb-2 flex-wrap">
      <div class="text-xs font-semibold text-amber-950">${headerTitle} <span class="font-normal text-amber-800/80">— klik untuk pilih/batal</span></div>
      ${unselectedCount > 0
        ? `<button type="button" class="px-2.5 py-1 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-[11px] font-semibold transition-colors cursor-pointer" data-select-all-refill="true">Pilih Semua (${unselectedCount})</button>`
        : `<span class="text-[11px] font-semibold text-emerald-700">✓ Semua terpilih</span>`}
    </div>
    <div class="flex flex-wrap gap-1.5 max-h-40 overflow-y-auto pr-0.5">${cardsHtml}</div>
  `;
}

function renderTxChips(list, containerId, qtyId, listKey) {
  document.getElementById(qtyId).textContent = list.length;
  const el = document.getElementById(containerId);
  if (!list.length) {
    el.innerHTML = "";
    return;
  }
  el.innerHTML = list.map((item, idx) => {
    const chipSpec = [item.gas_type, normalizeCapacityOption(item.capacity), item.purity].filter(Boolean).join(" • ");
    return `
    <span class="tx-chip ${item.isNew ? "tx-chip-new" : ""}">
      <strong>${esc(item.cylinder_number)}</strong>
      <span>(${esc(chipSpec)})</span>
      ${item.isNew ? `<span class="tx-chip-badge">BARU • ${esc(item.ownership)}</span>` : ""}
      <button type="button" class="tx-chip-remove" data-remove-list="${listKey}" data-remove-idx="${idx}" title="Hapus">&times;</button>
    </span>
  `;
  }).join("");
}

function renderSalesClientEmptyPool() {
  const pillsWrap = document.getElementById("salesClientQuickPills");
  const poolBox = document.getElementById("salesClientPoolBox");
  if (!pillsWrap || !poolBox) return;

  const isSerialSales = typeof salesTxMode === "undefined" || salesTxMode === "serial";
  const inClientCylinders = allCylinders.filter(
    c => c.location === "Di Relasi" || c.location === "Di Pelanggan"
  );

  // Kelompokkan tabung berdasarkan nama relasi
  const clientMap = new Map();
  inClientCylinders.forEach(c => {
    const rawName = String(c.client_or_station || "").trim() || "(Tanpa Nama Relasi)";
    const key = rawName.toLowerCase();
    if (!clientMap.has(key)) {
      clientMap.set(key, { name: rawName, items: [] });
    }
    clientMap.get(key).items.push(c);
  });

  const clientGroups = Array.from(clientMap.values()).sort((a, b) => a.name.localeCompare(b.name));
  const currentClientRaw = (document.getElementById("salesClient")?.value || "").trim();
  const currentClientKey = currentClientRaw.toLowerCase();

  if (clientGroups.length > 0 && isSerialSales) {
    pillsWrap.style.display = "flex";
    pillsWrap.innerHTML = clientGroups.map(g => {
      const isSelected = currentClientKey && g.name.toLowerCase() === currentClientKey;
      const isUnnamed = g.name === "(Tanpa Nama Relasi)";
      return `<button type="button" class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-semibold border transition-all cursor-pointer ${
        isSelected
          ? "bg-sky-600 text-white border-sky-600 shadow-2xs"
          : "bg-white text-slate-700 border-slate-200 hover:border-sky-400 hover:bg-sky-50/70"
      }" data-pick-sales-client="${isUnnamed ? "" : esc(g.name)}">
        <span>${esc(g.name)}</span>
        <span class="px-1.5 py-0.2 rounded-full text-[10px] ${isSelected ? "bg-white/25 text-white" : "bg-slate-100 text-slate-600"}">${g.items.length}</span>
      </button>`;
    }).join("");
  } else {
    pillsWrap.style.display = "none";
    pillsWrap.innerHTML = "";
  }

  if (!isSerialSales) {
    poolBox.style.display = "none";
    poolBox.innerHTML = "";
    return;
  }

  // Filter daftar tabung sesuai relasi yang dipilih (jika sudah diisi), atau tampilkan semua yang Di Relasi
  const exactGroup = currentClientKey ? clientMap.get(currentClientKey) : null;
  const partialMatches = (!exactGroup && currentClientKey)
    ? inClientCylinders.filter(c => String(c.client_or_station || "").toLowerCase().includes(currentClientKey))
    : null;

  const visibleCylinders = exactGroup
    ? exactGroup.items
    : (partialMatches !== null ? partialMatches : inClientCylinders);

  poolBox.style.display = "block";

  if (!inClientCylinders.length) {
    poolBox.innerHTML = `<div class="text-xs text-slate-500">Saat ini tidak ada tabung berstatus <strong>Di Relasi</strong> di sistem.</div>`;
    return;
  }

  if (!visibleCylinders.length) {
    poolBox.innerHTML = `<div class="flex items-center justify-between gap-2 text-xs text-slate-600">
      <span>Tidak ada tabung <strong>Di Relasi</strong> pada <strong>${esc(currentClientRaw)}</strong>.</span>
      <button type="button" class="text-emerald-700 font-semibold underline cursor-pointer shrink-0" data-clear-sales-client="true">Tampilkan Semua (${inClientCylinders.length})</button>
    </div>`;
    return;
  }

  const selectedSet = new Set(salesInList.map(i => i.cylinder_number.toLowerCase()));
  const unselectedCount = visibleCylinders.filter(c => !selectedSet.has(c.cylinder_number.toLowerCase())).length;

  const headerTitle = exactGroup
    ? `Tabung di ${esc(exactGroup.name)} (${visibleCylinders.length})`
    : (currentClientKey
        ? `Tabung cocok "${esc(currentClientRaw)}" (${visibleCylinders.length})`
        : `Semua Tabung Sedang Di Relasi (${visibleCylinders.length})`);

  const cardsHtml = visibleCylinders.map(c => {
    const isChecked = selectedSet.has(c.cylinder_number.toLowerCase());
    const spec = [normalizeCapacityOption(c.capacity), c.purity].filter(Boolean).join(" • ");
    const clLabel = String(c.client_or_station || "").trim();
    return `<button type="button" class="text-left inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border text-xs transition-all cursor-pointer ${
      isChecked
        ? "bg-emerald-600 text-white border-emerald-600 shadow-2xs"
        : "bg-white text-slate-800 border-slate-200/90 hover:border-emerald-400 hover:bg-emerald-50/50"
    }" data-toggle-sales-in-cyl="${esc(c.cylinder_number)}">
      <span class="font-mono font-bold">${isChecked ? "✓ " : "+ "}${esc(c.cylinder_number)}</span>
      <span class="${isChecked ? "text-emerald-100" : "text-slate-500"} text-[11px]">${esc(c.gas_type)}${spec ? " (" + esc(spec) + ")" : ""}${!exactGroup && clLabel ? " • " + esc(clLabel) : ""}</span>
    </button>`;
  }).join("");

  poolBox.innerHTML = `
    <div class="flex items-center justify-between gap-2 mb-2 flex-wrap">
      <div class="text-xs font-semibold text-emerald-950">${headerTitle} <span class="font-normal text-emerald-800/80">— klik untuk pilih/batal</span></div>
      ${unselectedCount > 0
        ? `<button type="button" class="px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-semibold transition-colors cursor-pointer" data-select-all-sales-in="true">Pilih Semua (${unselectedCount})</button>`
        : `<span class="text-[11px] font-semibold text-emerald-700">✓ Semua terpilih</span>`}
    </div>
    <div class="flex flex-wrap gap-1.5 max-h-40 overflow-y-auto pr-0.5">${cardsHtml}</div>
  `;
}

function renderAllTxChipLists() {
  renderTxChips(salesOutList, "salesOutChips", "salesOutQty", "salesOut");
  renderTxChips(salesInList, "salesInChips", "salesInQty", "salesIn");
  renderTxChips(purchaseItemList, "purchaseChips", "purchaseQty", "purchase");
  if (document.getElementById("completeInChips")) {
    renderTxChips(completeInList, "completeInChips", "completeInQty", "completeIn");
  }
  if (typeof validateSalesSubmitState === "function") validateSalesSubmitState();
  renderPurchaseRefillStationPool();
}

function openUnregisteredConfirmModal(cylNum, targetListKey) {
  pendingUnregContext = { cylinder_number: cylNum, targetListKey: targetListKey };
  document.getElementById("unregCylLabel").textContent = cylNum;
  document.getElementById("unregOwnership").value = "ASET";
  document.getElementById("unregGasType").value = "Oxygen (O2)";
  document.getElementById("unregCapacity").value = "";
  if (document.getElementById("unregPurity")) document.getElementById("unregPurity").value = "";
  if (document.getElementById("unregNotes")) document.getElementById("unregNotes").value = "";
  document.getElementById("unregisteredModal").classList.add("open");
}

function addCylinderToTxList(rawInput, targetListKey) {
  const cylNum = extractCylNumFromInput(rawInput);
  if (!cylNum) return false;

  const targetList = targetListKey === "salesOut"
    ? salesOutList
    : (targetListKey === "salesIn"
      ? salesInList
      : (targetListKey === "completeIn" ? completeInList : purchaseItemList));

  if (targetList.some(i => i.cylinder_number.toLowerCase() === cylNum.toLowerCase())) {
    showToast(`Tabung ${cylNum} sudah ada dalam daftar.`);
    return true;
  }

  // Cegah nomor tabung yang sama masuk ke Keluar sekaligus Masuk di transaksi penjualan yang sama
  if (targetListKey === "salesOut" && salesInList.some(i => i.cylinder_number.toLowerCase() === cylNum.toLowerCase())) {
    showToast(`Tabung ${cylNum} sudah tercatat di daftar Tabung Masuk.`);
    return true;
  }
  if (targetListKey === "salesIn" && salesOutList.some(i => i.cylinder_number.toLowerCase() === cylNum.toLowerCase())) {
    showToast(`Tabung ${cylNum} sudah tercatat di daftar Tabung Keluar.`);
    return true;
  }

  const existingCyl = allCylinders.find(c => c.cylinder_number.toLowerCase() === cylNum.toLowerCase());
  if (existingCyl) {
    targetList.push({
      cylinder_number: existingCyl.cylinder_number,
      ownership: normalizeOwnership(existingCyl.ownership),
      gas_type: existingCyl.gas_type,
      capacity: normalizeCapacityOption(existingCyl.capacity) || "",
      purity: existingCyl.purity || "",
      isNew: false
    });
    renderAllTxChipLists();
    return true;
  }

  const archivedCyl = archivedCylinders.find(c => c.cylinder_number.toLowerCase() === cylNum.toLowerCase());
  if (archivedCyl) {
    targetList.push({
      cylinder_number: archivedCyl.cylinder_number,
      ownership: "MILIK RELASI",
      gas_type: archivedCyl.gas_type || "Oxygen (O2)",
      capacity: normalizeCapacityOption(archivedCyl.capacity) || "",
      purity: archivedCyl.purity || "",
      isNew: false,
      fromArchive: true
    });
    renderAllTxChipLists();
    showToast(`Tabung arsip ${archivedCyl.cylinder_number} dikenali dan otomatis masuk sebagai MILIK RELASI.`);
    return true;
  }

  // Nomor tabung belum terdaftar -> buka popup konfirmasi penambahan tabung
  openUnregisteredConfirmModal(cylNum, targetListKey);
  return true;
}

document.getElementById("unregCancelBtn").addEventListener("click", () => {
  document.getElementById("unregisteredModal").classList.remove("open");
  pendingUnregContext = null;
});

document.getElementById("unregConfirmBtn").addEventListener("click", () => {
  if (!pendingUnregContext) return;
  const { cylinder_number, targetListKey } = pendingUnregContext;
  const targetList = targetListKey === "salesOut"
    ? salesOutList
    : (targetListKey === "salesIn"
      ? salesInList
      : (targetListKey === "completeIn" ? completeInList : purchaseItemList));

  targetList.push({
    cylinder_number: cylinder_number,
    ownership: normalizeOwnership(document.getElementById("unregOwnership").value),
    gas_type: document.getElementById("unregGasType").value,
    capacity: document.getElementById("unregCapacity").value.trim(),
    purity: document.getElementById("unregPurity") ? document.getElementById("unregPurity").value.trim() : "",
    notes: document.getElementById("unregNotes") ? document.getElementById("unregNotes").value.trim() : "",
    isNew: true
  });

  document.getElementById("unregisteredModal").classList.remove("open");
  pendingUnregContext = null;
  renderAllTxChipLists();
  showToast(`Tabung baru ${cylinder_number} siap ditambahkan saat transaksi disimpan.`);
});

// Delegasi hapus chip tabung
document.addEventListener("click", (e) => {
  const listKey = e.target.getAttribute("data-remove-list");
  if (!listKey) return;
  const idx = Number(e.target.getAttribute("data-remove-idx"));
  if (listKey === "salesOut") salesOutList.splice(idx, 1);
  else if (listKey === "salesIn") salesInList.splice(idx, 1);
  else if (listKey === "completeIn") completeInList.splice(idx, 1);
  else if (listKey === "purchase") purchaseItemList.splice(idx, 1);
  renderAllTxChipLists();
});

function setSalesTxMode(mode) {
  salesTxMode = mode;
  const isLpg = mode === "lpg";
  document.getElementById("salesSerialPane").style.display = isLpg ? "none" : "block";
  document.getElementById("salesLpgPane").style.display = isLpg ? "block" : "none";
  document.getElementById("salesModeSerialBtn").className = isLpg ? "btn btn-outline btn-sm" : "btn btn-primary btn-sm";
  document.getElementById("salesModeLpgBtn").className = isLpg ? "btn btn-primary btn-sm" : "btn btn-outline btn-sm";
  if (isLpg) {
    document.getElementById("salesLpgAvailPill").textContent = Number(lpgData.stock.gudang_isian) || 0;
    updateSalesLpgLoanPreview();
  }
}

function updateSalesLpgLoanPreview() {
  const outQty = Math.max(0, parseInt(document.getElementById("salesLpgOutQty").value, 10) || 0);
  const inQty = Math.max(0, parseInt(document.getElementById("salesLpgInQty").value, 10) || 0);
  const isJualPutus = Boolean(document.getElementById("salesJualPutusCheck")?.checked);
  const diff = outQty - inQty;
  const previewEl = document.getElementById("salesLpgLoanPreview");
  if (isJualPutus) {
    previewEl.textContent = `JUAL PUTUS LPG 50 kg (${outQty} tabung): Gudang Isian & Aset Bersih berkurang permanen (tidak dicatat sebagai pinjaman relasi).`;
    return;
  }
  if (diff > 0) {
    previewEl.textContent = `Relasi PINJAM tabung LPG 50 kg sebanyak +${diff} tabung (kirim ${outQty}, tarik kosong ${inQty}).`;
  } else if (diff < 0) {
    previewEl.textContent = `Relasi MENGEMBALIKAN pinjaman LPG 50 kg sebanyak ${Math.abs(diff)} tabung (kirim ${outQty}, tarik kosong ${inQty}).`;
  } else {
    previewEl.textContent = "Tukar tabung 1:1 (tidak ada perubahan saldo pinjaman relasi).";
  }
}

function validateSalesSubmitState() {
  const saveBtn = document.getElementById("saveSalesBtn");
  if (!saveBtn) return;
  const clientVal = (document.getElementById("salesClient")?.value || "").trim();
  let isValid = Boolean(clientVal);

  if (isValid && salesStageMode === "instant") {
    const dest = document.getElementById("salesIncomingDest")?.value || "Di Gudang";
    const stationVal = (document.getElementById("salesIncomingStation")?.value || "").trim();
    const hasIncoming = salesTxMode === "lpg"
      ? (parseInt(document.getElementById("salesLpgInQty")?.value, 10) || 0) > 0
      : salesInList.length > 0;
    if (hasIncoming && dest === "Di Pengisian" && !stationVal) {
      isValid = false;
    }
  }
  saveBtn.disabled = !isValid;
}

function syncSalesLpgActionMode() {
  const actType = document.getElementById("salesLpgActionType")?.value || "regular";
  const isTitipan = salesTxMode === "lpg" && (actType === "terima_titipan" || actType === "kembali_titipan");
  const regFields = document.getElementById("salesLpgRegularFields");
  const titipFields = document.getElementById("salesLpgTitipanFields");
  const subDesc = document.getElementById("salesLpgSubDesc");
  const stageBox = document.querySelector("#salesModal .stage-switch-box");
  const destRow = document.getElementById("salesIncomingDestRow");
  const lpgPreview = document.getElementById("salesLpgLoanPreview");
  const saveBtn = document.getElementById("saveSalesBtn");

  const jualPutusRow = document.getElementById("salesJualPutusRow");
  if (jualPutusRow) jualPutusRow.style.display = isTitipan ? "none" : "flex";
  if (regFields) regFields.style.display = isTitipan ? "none" : "block";
  if (titipFields) titipFields.style.display = isTitipan ? "block" : "none";
  if (stageBox) stageBox.style.display = isTitipan ? "none" : "grid";

  if (isTitipan) {
    if (destRow) destRow.style.display = "none";
    if (subDesc) {
      subDesc.textContent = actType === "terima_titipan"
        ? "Menambah stok gudang & saldo titipan relasi (tidak menambah Aset Bersih perusahaan)"
        : "Mengurangi stok gudang & mengurangi saldo titipan relasi tersebut";
    }
    if (lpgPreview) {
      lpgPreview.textContent = actType === "terima_titipan"
        ? "Mutasi Titipan (+): Tabung titipan relasi masuk ke gudang dan dicatat pada daftar Pinjam Agen / Titipan."
        : "Mutasi Titipan (-): Tabung titipan relasi dikembalikan/diambil dan mengurangi saldo titipan relasi.";
    }
    if (saveBtn) saveBtn.textContent = "Simpan Mutasi Titipan Relasi";
  } else {
    if (subDesc) {
      subDesc.textContent = "Selisih (Keluar − Masuk) otomatis tercatat sebagai pinjaman / pengembalian tabung relasi";
    }
  }
}

function syncSalesStageVisibility() {
  const actType = document.getElementById("salesLpgActionType")?.value || "regular";
  const isTitipan = salesTxMode === "lpg" && (actType === "terima_titipan" || actType === "kembali_titipan");
  syncSalesLpgActionMode();

  if (isTitipan) {
    validateSalesSubmitState();
    return;
  }

  const isPending = salesStageMode === "pending";
  const serialInWrap = document.getElementById("salesSerialInWrapper");
  const lpgInWrap = document.getElementById("salesLpgInWrapper");
  const destRow = document.getElementById("salesIncomingDestRow");
  const lpgPreview = document.getElementById("salesLpgLoanPreview");
  const saveBtn = document.getElementById("saveSalesBtn");

  if (serialInWrap) serialInWrap.style.display = isPending ? "none" : "block";
  if (lpgInWrap) lpgInWrap.style.display = isPending ? "none" : "flex";
  if (destRow) destRow.style.display = isPending ? "none" : "grid";

  if (isPending) {
    if (lpgPreview) {
      lpgPreview.textContent = "Tahap 1 (Pending): Hanya stok Gudang Isian yang dikurangi saat berangkat. Tabung kosong & pinjaman dihitung saat selesai di relasi.";
    }
    if (saveBtn) saveBtn.textContent = "Buat Pengiriman Pending (Berangkat)";
  } else {
    updateSalesLpgLoanPreview();
    if (saveBtn) saveBtn.textContent = "Simpan & Update Tabung";
  }
  validateSalesSubmitState();
}

function syncSalesIncomingDestVisibility() {
  const dest = document.getElementById("salesIncomingDest").value;
  const isDirectRefill = dest === "Di Pengisian";
  const destGroup = document.getElementById("salesIncomingDestGroup");
  const stGroup = document.getElementById("salesIncomingStationGroup");
  const titleEl = document.getElementById("salesInSectionTitle");

  if (isDirectRefill) {
    stGroup.style.display = "flex";
    destGroup.classList.remove("full");
    if (titleEl) titleEl.textContent = "2. Tabung Kosongan dari Relasi (→ Langsung ke Pengisian)";
  } else {
    stGroup.style.display = "none";
    destGroup.classList.add("full");
    if (titleEl) titleEl.textContent = "2. Tabung Kosongan dari Relasi (→ Di Gudang)";
  }
}

document.getElementById("salesStagePendingRadio").addEventListener("change", (e) => {
  if (e.target.checked) {
    salesStageMode = "pending";
    syncSalesStageVisibility();
  }
});
document.getElementById("salesStageInstantRadio").addEventListener("change", (e) => {
  if (e.target.checked) {
    salesStageMode = "instant";
    syncSalesStageVisibility();
  }
});

document.getElementById("salesClient").addEventListener("input", validateSalesSubmitState);
document.getElementById("salesClient").addEventListener("change", validateSalesSubmitState);
document.getElementById("salesIncomingStation").addEventListener("input", validateSalesSubmitState);
document.getElementById("salesIncomingStation").addEventListener("change", validateSalesSubmitState);

document.getElementById("salesIncomingDest").addEventListener("change", () => {
  syncSalesIncomingDestVisibility();
  validateSalesSubmitState();
});
document.getElementById("salesModeSerialBtn").addEventListener("click", () => {
  setSalesTxMode("serial");
  syncSalesStageVisibility();
});
document.getElementById("salesModeLpgBtn").addEventListener("click", () => {
  setSalesTxMode("lpg");
  syncSalesStageVisibility();
});
document.getElementById("salesLpgActionType").addEventListener("change", syncSalesStageVisibility);
document.getElementById("salesLpgOutQty").addEventListener("input", updateSalesLpgLoanPreview);
document.getElementById("salesLpgInQty").addEventListener("input", () => {
  updateSalesLpgLoanPreview();
  validateSalesSubmitState();
});
document.getElementById("salesJualPutusCheck")?.addEventListener("change", () => {
  syncSalesStageVisibility();
});

// Buka Modal Penjualan
document.getElementById("salesTxBtn").addEventListener("click", () => {
  requireAuth(() => {
    salesOutList = [];
    salesInList = [];
    document.getElementById("salesForm").reset();
    document.getElementById("salesDate").value = getTodayIso();
    if (document.getElementById("salesLpgActionType")) {
      document.getElementById("salesLpgActionType").value = "regular";
    }
    if (document.getElementById("salesLpgTitipanQty")) {
      document.getElementById("salesLpgTitipanQty").value = "1";
    }
    if (document.getElementById("salesJualPutusCheck")) {
      document.getElementById("salesJualPutusCheck").checked = false;
    }
    document.getElementById("salesLpgOutQty").value = "0";
    document.getElementById("salesLpgInQty").value = "0";
    document.getElementById("salesIncomingDest").value = "Di Gudang";
    document.getElementById("salesError").style.display = "none";
    salesStageMode = "pending";
    document.getElementById("salesStagePendingRadio").checked = true;
    syncSalesIncomingDestVisibility();
    setSalesTxMode("serial");
    syncSalesStageVisibility();
    populateTransactionDatalists();
    renderAllTxChipLists();
    document.getElementById("salesModal").classList.add("open");
  });
});

document.getElementById("salesCancelBtn").addEventListener("click", () => {
  document.getElementById("salesModal").classList.remove("open");
});

document.getElementById("salesOutAddBtn").addEventListener("click", () => {
  const input = document.getElementById("salesOutInput");
  if (addCylinderToTxList(input.value, "salesOut")) input.value = "";
});

document.getElementById("salesOutInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    if (addCylinderToTxList(e.target.value, "salesOut")) e.target.value = "";
  }
});

document.getElementById("salesInAddBtn").addEventListener("click", () => {
  const input = document.getElementById("salesInInput");
  if (addCylinderToTxList(input.value, "salesIn")) input.value = "";
});

document.getElementById("salesInInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    if (addCylinderToTxList(e.target.value, "salesIn")) e.target.value = "";
  }
});

document.getElementById("salesForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const errEl = document.getElementById("salesError");
  const saveBtn = document.getElementById("saveSalesBtn");
  errEl.style.display = "none";

  const clientName = document.getElementById("salesClient").value.trim();
  if (!clientName) {
    errEl.textContent = "Nama relasi wajib diisi.";
    errEl.style.display = "block";
    return;
  }

  const lpgActType = document.getElementById("salesLpgActionType")?.value || "regular";
  if (salesTxMode === "lpg" && (lpgActType === "terima_titipan" || lpgActType === "kembali_titipan")) {
    const qtyTitip = Math.max(0, parseInt(document.getElementById("salesLpgTitipanQty").value, 10) || 0);
    if (qtyTitip <= 0) {
      errEl.textContent = "Jumlah (Qty) tabung titipan minimal 1.";
      errEl.style.display = "block";
      return;
    }

    saveBtn.disabled = true;
    saveBtn.textContent = "Menyimpan Titipan Relasi...";
    try {
      const res = await postToSheet({
        action: "record_lpg_consignment",
        transaction: {
          sub_type: lpgActType,
          nama_pihak: clientName,
          qty: qtyTitip,
          kondisi: document.getElementById("salesLpgTitipanCond").value,
          tanggal: document.getElementById("salesDate").value,
          no_doc: document.getElementById("salesDocNo").value.trim(),
          catatan: document.getElementById("salesNotes").value.trim()
        }
      });
      if (res.unauthorized) {
        signOutSession();
        return;
      }
      if (res.error) {
        errEl.textContent = res.error;
        errEl.style.display = "block";
        return;
      }
      document.getElementById("salesModal").classList.remove("open");
      await refreshData();
      showToast(`Mutasi titipan relasi (${qtyTitip} tabung) berhasil dicatat.`);
    } catch (err) {
      errEl.textContent = "Gagal mencatat titipan relasi: " + err.message;
      errEl.style.display = "block";
    } finally {
      syncSalesStageVisibility();
    }
    return;
  }

  if (salesStageMode === "pending") {
    saveBtn.disabled = true;
    saveBtn.textContent = "Menyimpan Pengiriman Pending...";
    try {
      const isJualPutus = Boolean(document.getElementById("salesJualPutusCheck")?.checked);
      const payloadTx = {
        mode: salesTxMode,
        tanggal: document.getElementById("salesDate").value,
        no_sj_inv: document.getElementById("salesDocNo").value.trim(),
        nama_relasi: clientName,
        is_jual_putus: isJualPutus,
        catatan: document.getElementById("salesNotes").value.trim()
      };

      if (salesTxMode === "lpg") {
        const qtyOut = Math.max(0, parseInt(document.getElementById("salesLpgOutQty").value, 10) || 0);
        if (qtyOut <= 0) {
          errEl.textContent = "Qty Isian Keluar LPG 50 kg harus lebih dari 0.";
          errEl.style.display = "block";
          saveBtn.disabled = false;
          syncSalesStageVisibility();
          return;
        }
        payloadTx.qty_keluar = qtyOut;
      } else {
        if (!salesOutList.length) {
          errEl.textContent = "Pilih minimal 1 nomor tabung isian keluar sebelum berangkat.";
          errEl.style.display = "block";
          saveBtn.disabled = false;
          syncSalesStageVisibility();
          return;
        }
        payloadTx.outgoing = salesOutList;
      }

      const res = await postToSheet({
        action: "create_pending_delivery",
        transaction: payloadTx
      });

      if (res.unauthorized) {
        signOutSession();
        return;
      }
      if (res.error) {
        errEl.textContent = res.error;
        errEl.style.display = "block";
        return;
      }

      document.getElementById("salesModal").classList.remove("open");
      await refreshData();
      showToast(`Pengiriman pending dibuat (${res.qty_keluar} tabung keluar). Selesaikan setelah tiba di lokasi relasi.`);
    } catch (err) {
      errEl.textContent = "Gagal membuat pengiriman pending: " + err.message;
      errEl.style.display = "block";
    } finally {
      syncSalesStageVisibility();
    }
    return;
  }

  const incomingDest = document.getElementById("salesIncomingDest").value;
  const incomingStation = document.getElementById("salesIncomingStation").value.trim();

  if (salesTxMode === "lpg") {
    const qtyOut = Math.max(0, parseInt(document.getElementById("salesLpgOutQty").value, 10) || 0);
    const qtyIn = Math.max(0, parseInt(document.getElementById("salesLpgInQty").value, 10) || 0);
    if (qtyOut === 0 && qtyIn === 0) {
      errEl.textContent = "Isi minimal Qty Isian Keluar atau Qty Kosongan Masuk.";
      errEl.style.display = "block";
      return;
    }
    if (qtyIn > 0 && incomingDest === "Di Pengisian" && !incomingStation) {
      errEl.textContent = "Isi nama stasiun refill / agen tujuan tabung kosongan.";
      errEl.style.display = "block";
      return;
    }

    saveBtn.disabled = true;
    saveBtn.textContent = "Menyimpan Transaksi LPG...";
    try {
      const res = await postToSheet({
        action: "record_lpg_sales",
        transaction: {
          tanggal: document.getElementById("salesDate").value,
          no_sj_inv: document.getElementById("salesDocNo").value.trim(),
          nama_relasi: clientName,
          is_jual_putus: Boolean(document.getElementById("salesJualPutusCheck")?.checked),
          qty_keluar: qtyOut,
          qty_masuk: qtyIn,
          incoming_dest: incomingDest,
          incoming_station: incomingStation,
          catatan: document.getElementById("salesNotes").value.trim()
        }
      });

      if (res.unauthorized) {
        signOutSession();
        return;
      }
      if (res.error) {
        errEl.textContent = res.error;
        errEl.style.display = "block";
        return;
      }

      document.getElementById("salesModal").classList.remove("open");
      await refreshData();
      showToast(`Pengiriman LPG 50 kg dicatat (${qtyOut} keluar, ${qtyIn} masuk).`);
    } catch (err) {
      errEl.textContent = "Gagal mencatat pengiriman LPG: " + err.message;
      errEl.style.display = "block";
    } finally {
      saveBtn.textContent = "Simpan & Update Tabung";
      validatePurchaseSubmitState();
    }
    return;
  }

  if (!salesOutList.length && !salesInList.length) {
    errEl.textContent = "Tambahkan minimal 1 nomor tabung keluar (isian) atau tabung masuk (kosongan).";
    errEl.style.display = "block";
    return;
  }
  if (salesInList.length > 0 && incomingDest === "Di Pengisian" && !incomingStation) {
    errEl.textContent = "Isi nama stasiun refill tujuan tabung kosongan dari relasi.";
    errEl.style.display = "block";
    return;
  }

  saveBtn.disabled = true;
  saveBtn.textContent = "Menyimpan Transaksi...";
  try {
    const res = await postToSheet({
      action: "record_sales",
      transaction: {
        tanggal: document.getElementById("salesDate").value,
        no_sj_inv: document.getElementById("salesDocNo").value.trim(),
        nama_relasi: clientName,
        is_jual_putus: Boolean(document.getElementById("salesJualPutusCheck")?.checked),
        incoming_dest: incomingDest,
        incoming_station: incomingStation,
        catatan: document.getElementById("salesNotes").value.trim(),
        outgoing: salesOutList,
        incoming: salesInList
      }
    });

    if (res.unauthorized) {
      signOutSession();
      return;
    }
    if (res.error) {
      errEl.textContent = res.error;
      errEl.style.display = "block";
      return;
    }

    document.getElementById("salesModal").classList.remove("open");
    await refreshData();
    const newInfo = res.auto_created ? ` (${res.auto_created} tabung baru didaftarkan)` : "";
    const archInfo = res.archived_count ? ` • ${res.archived_count} tabung otomatis diarsipkan (Jual Putus)` : "";
    showToast(`Pengiriman dicatat (${res.qty_keluar} keluar, ${res.qty_masuk} masuk)${newInfo}${archInfo}`);
  } catch (err) {
    errEl.textContent = "Gagal mencatat pengiriman: " + err.message;
    errEl.style.display = "block";
  } finally {
    syncSalesStageVisibility();
  }
});

function setPurchaseTxMode(mode, preserveSelectedType = false) {
  purchaseTxMode = mode;
  const isLpg = mode === "lpg";
  const typeSelect = document.getElementById("purchaseType");
  const prevVal = typeSelect.value;

  if (isLpg) {
    typeSelect.innerHTML = `
      <option value="Tukar Refill LPG">Tukar Refill LPG Langsung (Kosong Gudang &rarr; Isian Gudang)</option>
      <option value="Kirim Refill">Kirim Refill LPG Bertahap (Kosong Gudang &rarr; Di Pengisian)</option>
      <option value="Terima Refill">Terima Refill LPG Bertahap (Dari Pengisian &rarr; Isian Gudang)</option>
      <option value="Terima Refill Langsung Relasi">Terima Refill &rarr; Langsung Kirim ke Relasi</option>
      <option value="Beli Tabung Baru">Beli Tabung Baru LPG 50 kg (Tambah Aset ke Gudang)</option>
      <option value="Pinjam Tabung dari Agen">Pinjam Tabung dari Agen/Supplier (+ LPG 50 kg)</option>
      <option value="Kembalikan Pinjaman ke Agen">Kembalikan Pinjaman ke Agen/Supplier (- LPG 50 kg)</option>
    `;
  } else {
    typeSelect.innerHTML = `
      <option value="Kirim Refill">Kirim Refill (Kosongan &rarr; Di Pengisian)</option>
      <option value="Terima Refill">Terima Refill Selesai (&rarr; Isian Di Gudang)</option>
      <option value="Terima Refill Langsung Relasi">Terima Refill &rarr; Langsung Kirim ke Relasi</option>
      <option value="Beli Tabung Baru">Beli Tabung Baru (Tambah ASET ke Gudang)</option>
    `;
  }

  if (preserveSelectedType && prevVal) {
    typeSelect.value = prevVal;
  }

  document.getElementById("purchaseSerialPane").style.display = isLpg ? "none" : "block";
  document.getElementById("purchaseLpgPane").style.display = isLpg ? "block" : "none";
  document.getElementById("purchaseModeSerialBtn").className = isLpg ? "btn btn-outline btn-sm" : "btn btn-primary btn-sm";
  document.getElementById("purchaseModeLpgBtn").className = isLpg ? "btn btn-primary btn-sm" : "btn btn-outline btn-sm";
  syncPurchaseTypeHint();
}

// Buka Modal Pembelian / Pengisian
function syncPurchaseTypeHint() {
  const pType = document.getElementById("purchaseType").value;
  const subEl = document.getElementById("purchaseListSub");
  const lpgHintEl = document.getElementById("purchaseLpgHint");
  const directGroup = document.getElementById("purchaseDirectClientGroup");
  const condGroup = document.getElementById("purchaseLpgCondGroup");
  const filledPillEl = document.getElementById("purchaseLpgFilledPill");
  if (filledPillEl) filledPillEl.textContent = Number(lpgData.stock.gudang_isian) || 0;
  document.getElementById("purchaseLpgEmptyPill").textContent = Number(lpgData.stock.gudang_kosong) || 0;

  const isDirect = pType === "Terima Refill Langsung Relasi";
  const isRefillOut = pType === "Kirim Refill";
  const isRefillReturn = pType === "Terima Refill";
  const hasStageChoice = isDirect || isRefillOut || isRefillReturn;
  const isAgenLoan = pType === "Pinjam Tabung dari Agen" || pType === "Kembalikan Pinjaman ke Agen";
  const stageGroup = document.getElementById("purchaseStageGroup");
  if (directGroup) directGroup.style.display = isDirect ? "flex" : "none";
  if (stageGroup) stageGroup.style.display = hasStageChoice ? "flex" : "none";
  if (condGroup) condGroup.style.display = isAgenLoan ? "flex" : "none";

  if (hasStageChoice) {
    const lbl = document.getElementById("purchaseStageGroupLabel");
    const pTitle = document.getElementById("purchaseStagePendingTitle");
    const pSub = document.getElementById("purchaseStagePendingSub");
    const iTitle = document.getElementById("purchaseStageInstantTitle");
    const iSub = document.getElementById("purchaseStageInstantSub");
    if (isRefillOut) {
      if (lbl) lbl.textContent = "Tahapan Kirim Refill *";
      if (pTitle) pTitle.textContent = "Tahap 1: Kirim Refill Pending (Dalam Perjalanan ke Pengisian)";
      if (pSub) pSub.textContent = "Bisa dibatalkan kembali ke gudang, atau dikonfirmasi 'Sampai di Pengisian' saat tiba di SPBE/agen";
      if (iTitle) iTitle.textContent = "Langsung Catat ke Log Pengisian (1 Tahap)";
      if (iSub) iSub.textContent = "Langsung tercatat ke Log Pengisian tanpa antrean pending";
    } else if (isRefillReturn) {
      if (lbl) lbl.textContent = "Tahapan Terima Refill menuju Gudang *";
      if (pTitle) pTitle.textContent = "Tahap 1: Dalam Perjalanan dari Pengisian ke Gudang";
      if (pSub) pSub.textContent = "Terlacak sedang di jalan dari stasiun pengisian menuju gudang; konfirmasi 'Sampai di Gudang' saat tiba";
      if (iTitle) iTitle.textContent = "Langsung Sampai di Gudang (1 Tahap)";
      if (iSub) iSub.textContent = "Langsung mengubah status menjadi Isian • Di Gudang & masuk Log Pengisian";
    } else {
      if (lbl) lbl.textContent = "Tahapan Pengiriman ke Relasi *";
      if (pTitle) pTitle.textContent = "Tahap 1: Buat Pengiriman Pending (Saat Berangkat dari Refill)";
      if (pSub) pSub.textContent = "Catat barang keluar dari stasiun refill dulu; tabung kosongan dari relasi diinput setelah serah terima";
      if (iTitle) iTitle.textContent = "Langsung Selesai (1 Tahap)";
      if (iSub) iSub.textContent = "Gunakan jika tidak ada / sudah pasti jumlah tabung kosong yang ditarik dari relasi";
    }
  }

  if (isAgenLoan && purchaseTxMode !== "lpg") {
    setPurchaseTxMode("lpg", true);
    return;
  }

  if (pType === "Pinjam Tabung dari Agen") {
    lpgHintEl.textContent = "Pinjam dari agen/supplier: Menambah stok gudang & saldo pinjaman agen (tidak menambah Aset Bersih)";
  } else if (pType === "Kembalikan Pinjaman ke Agen") {
    lpgHintEl.textContent = "Kembalikan ke agen/supplier: Mengurangi stok gudang & mengurangi saldo pinjaman agen";
  } else if (pType === "Tukar Refill LPG") {
    lpgHintEl.textContent = "Tukar tabung: Stok Gudang Kosong berkurang & Gudang Isian bertambah";
  } else if (pType === "Kirim Refill") {
    subEl.textContent = "Tabung terpilih akan berubah menjadi Kosongan • Di Pengisian";
    lpgHintEl.textContent = "Kirim tabung kosong ke SPBE/agen: mengurangi Gudang Kosong (Gudang Isian bertambah saat Terima Refill)";
  } else if (pType === "Terima Refill") {
    subEl.textContent = "Tabung terpilih akan berubah menjadi Isian • Di Gudang (atau terlacak di jalan jika 2 tahap)";
    lpgHintEl.textContent = "Terima tabung isian LPG 50 kg dari SPBE/agen menuju gudang (mendukung pelacakan di jalan 2 tahap)";
  } else if (isDirect) {
    subEl.textContent = "Tabung selesai refill langsung berubah menjadi Isian • Di Relasi tujuan";
    lpgHintEl.textContent = "Tukar kosong gudang di agen/SPBE lalu langsung kirim ke relasi tujuan";
  } else {
    subEl.textContent = "Ketik nomor tabung baru untuk didaftarkan sebagai ASET • Isian • Di Gudang";
    lpgHintEl.textContent = "Menambah total aset tabung LPG 50 kg baru (Isian) ke Gudang";
  }
  populateTransactionDatalists();
  validatePurchaseSubmitState();
}

let purchaseStageMode = "pending";

function syncPurchaseStageState() {
  const pendingRadio = document.getElementById("purchaseStagePendingRadio");
  purchaseStageMode = pendingRadio && pendingRadio.checked ? "pending" : "instant";
  validatePurchaseSubmitState();
}

function renderPurchaseLpgStockPreview() {
  const box = document.getElementById("purchaseLpgPreviewBox");
  if (!box) return { insufficientStock: false, warningMsg: "" };

  const pType = document.getElementById("purchaseType")?.value || "";
  const qty = Math.max(0, parseInt(document.getElementById("purchaseLpgQty")?.value, 10) || 0);
  const cond = document.getElementById("purchaseLpgCond")?.value || "Isian";

  const curIsian = Number(lpgData.stock.gudang_isian) || 0;
  const curKosong = Number(lpgData.stock.gudang_kosong) || 0;
  const curPinjam = Number(lpgData.stock.dipinjam_relasi) || 0;

  let nextIsian = curIsian;
  let nextKosong = curKosong;
  let nextPinjam = curPinjam;
  let insufficientMsg = "";
  let noticeHtml = "";

  if (pType === "Tukar Refill LPG") {
    if (qty > curKosong) {
      insufficientMsg = `Stok Gudang Kosong tidak mencukupi (tersedia ${curKosong} tabung, diminta ${qty} tabung).`;
    }
    nextKosong = Math.max(0, curKosong - qty);
    nextIsian = curIsian + qty;
  } else if (pType === "Kirim Refill") {
    if (qty > curKosong) {
      insufficientMsg = `Stok Gudang Kosong tidak mencukupi untuk dikirim refill (tersedia ${curKosong} tabung, diminta ${qty} tabung).`;
    }
    nextKosong = Math.max(0, curKosong - qty);
  } else if (pType === "Terima Refill") {
    nextIsian = curIsian + qty;
    noticeHtml = `<div class="mt-2 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 px-2.5 py-1.5 text-[11px] leading-snug">
      <strong>Perhatian:</strong> Opsi ini <u>HANYA menambah Gudang Isian</u> (+${qty}) dan <u>TIDAK mengurangi Gudang Kosong</u>. Jika Anda menukar tabung kosong gudang langsung di agen/SPBE, pilih <strong>Tukar Refill LPG Langsung</strong>.
    </div>`;
  } else if (pType === "Terima Refill Langsung Relasi") {
    if (qty > curKosong) {
      insufficientMsg = `Stok Gudang Kosong tidak mencukupi untuk ditukar (tersedia ${curKosong} tabung, diminta ${qty} tabung).`;
    }
    nextKosong = Math.max(0, curKosong - qty);
    nextPinjam = curPinjam + qty;
  } else if (pType === "Beli Tabung Baru") {
    nextIsian = curIsian + qty;
  } else if (pType === "Pinjam Tabung dari Agen") {
    if (cond === "Isian") nextIsian = curIsian + qty;
    else nextKosong = curKosong + qty;
  } else if (pType === "Kembalikan Pinjaman ke Agen") {
    if (cond === "Isian") {
      if (qty > curIsian) {
        insufficientMsg = `Stok Gudang Isian tidak mencukupi untuk dikembalikan (tersedia ${curIsian} tabung).`;
      }
      nextIsian = Math.max(0, curIsian - qty);
    } else {
      if (qty > curKosong) {
        insufficientMsg = `Stok Gudang Kosong tidak mencukupi untuk dikembalikan (tersedia ${curKosong} tabung).`;
      }
      nextKosong = Math.max(0, curKosong - qty);
    }
  }

  const fmtDelta = (before, after, accentClass) => {
    const diff = after - before;
    if (diff === 0) {
      return `<span class="font-semibold text-slate-600">${before} &rarr; ${after}</span> <span class="text-[11px] text-slate-400">(tetap)</span>`;
    }
    const sign = diff > 0 ? `+${diff}` : `${diff}`;
    return `<span class="font-bold text-slate-900">${before} &rarr; ${after}</span> <span class="font-bold ${accentClass}">(${sign})</span>`;
  };

  box.innerHTML = `
    <div class="font-semibold text-slate-700 mb-1.5 flex items-center justify-between">
      <span>Simulasi Perubahan Stok LPG 50 kg</span>
      <span class="text-[11px] font-normal text-slate-400">Preview sebelum simpan</span>
    </div>
    <div class="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
      <div class="flex items-center justify-between rounded-lg bg-slate-50 px-2.5 py-1.5 border border-slate-100">
        <span class="text-slate-600">Gudang Kosong:</span>
        <span>${fmtDelta(curKosong, nextKosong, nextKosong < curKosong ? "text-rose-600" : "text-emerald-600")}</span>
      </div>
      <div class="flex items-center justify-between rounded-lg bg-slate-50 px-2.5 py-1.5 border border-slate-100">
        <span class="text-slate-600">Gudang Isian:</span>
        <span>${fmtDelta(curIsian, nextIsian, nextIsian > curIsian ? "text-emerald-600" : "text-rose-600")}</span>
      </div>
    </div>
    ${nextPinjam !== curPinjam ? `<div class="mt-1.5 flex items-center justify-between rounded-lg bg-indigo-50/60 px-2.5 py-1 border border-indigo-100"><span class="text-indigo-800">Dipinjam Relasi:</span><span>${fmtDelta(curPinjam, nextPinjam, "text-indigo-700")}</span></div>` : ""}
    ${insufficientMsg ? `<div class="mt-2 rounded-lg bg-rose-50 border border-rose-200 text-rose-700 px-2.5 py-1.5 text-[11px] font-medium">${esc(insufficientMsg)}</div>` : ""}
    ${noticeHtml}
  `;

  return { insufficientStock: Boolean(insufficientMsg), warningMsg: insufficientMsg };
}

function validatePurchaseSubmitState() {
  const saveBtn = document.getElementById("savePurchaseBtn");
  if (!saveBtn) return;
  const pType = document.getElementById("purchaseType")?.value || "";
  const supplierVal = (document.getElementById("purchaseSupplier")?.value || "").trim();
  const directClientVal = (document.getElementById("purchaseDirectClient")?.value || "").trim();
  const isDirect = pType === "Terima Refill Langsung Relasi";
  const isRefillOut = pType === "Kirim Refill";
  const isRefillReturn = pType === "Terima Refill";

  const lpgPreview = purchaseTxMode === "lpg"
    ? renderPurchaseLpgStockPreview()
    : { insufficientStock: false, warningMsg: "" };

  if (isRefillOut && purchaseStageMode === "pending") {
    saveBtn.textContent = "Simpan Kirim Refill Pending (Tahap 1)";
  } else if (isRefillReturn && purchaseStageMode === "pending") {
    saveBtn.textContent = "Simpan Terima Refill di Jalan (Tahap 1)";
  } else if (isDirect && purchaseStageMode === "pending") {
    saveBtn.textContent = "Simpan Pengiriman Pending (Tahap 1)";
  } else {
    saveBtn.textContent = "Simpan & Update Tabung";
  }

  let isValid = Boolean(supplierVal);
  if (isValid && isDirect && !directClientVal) {
    isValid = false;
  }
  if (isValid && purchaseTxMode === "lpg") {
    const qtyVal = Math.max(0, parseInt(document.getElementById("purchaseLpgQty")?.value, 10) || 0);
    if (qtyVal <= 0 || lpgPreview.insufficientStock) {
      isValid = false;
    }
  }
  saveBtn.disabled = !isValid;
}

const onPurchaseSupplierChanged = () => {
  populateTransactionDatalists();
  validatePurchaseSubmitState();
};
document.getElementById("purchaseSupplier").addEventListener("input", onPurchaseSupplierChanged);
document.getElementById("purchaseSupplier").addEventListener("change", onPurchaseSupplierChanged);

document.getElementById("purchaseStationQuickPills")?.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-pick-station]");
  if (!btn) return;
  const stationName = btn.getAttribute("data-pick-station") || "";
  const supplierInput = document.getElementById("purchaseSupplier");
  if (supplierInput) {
    supplierInput.value = stationName;
    onPurchaseSupplierChanged();
  }
});

document.getElementById("purchaseStationPoolBox")?.addEventListener("click", (e) => {
  const clearBtn = e.target.closest("[data-clear-station]");
  if (clearBtn) {
    const supplierInput = document.getElementById("purchaseSupplier");
    if (supplierInput) {
      supplierInput.value = "";
      onPurchaseSupplierChanged();
    }
    return;
  }

  const selectAllBtn = e.target.closest("[data-select-all-refill]");
  if (selectAllBtn) {
    const supplierFilter = (document.getElementById("purchaseSupplier")?.value || "").trim().toLowerCase();
    const inRefillCylinders = allCylinders.filter(
      c => c.location === "Di Pengisian" || c.location === "Di Stasiun Pengisian"
    );
    const targets = supplierFilter
      ? inRefillCylinders.filter(c => String(c.client_or_station || "").toLowerCase().includes(supplierFilter))
      : inRefillCylinders;
    targets.forEach(c => {
      if (!purchaseItemList.some(i => i.cylinder_number.toLowerCase() === c.cylinder_number.toLowerCase())) {
        purchaseItemList.push({
          cylinder_number: c.cylinder_number,
          ownership: normalizeOwnership(c.ownership),
          gas_type: c.gas_type,
          capacity: normalizeCapacityOption(c.capacity) || "",
          purity: c.purity || "",
          isNew: false
        });
      }
    });
    renderAllTxChipLists();
    return;
  }

  const cylBtn = e.target.closest("[data-toggle-refill-cyl]");
  if (!cylBtn) return;
  const cylNum = cylBtn.getAttribute("data-toggle-refill-cyl") || "";
  const existingIdx = purchaseItemList.findIndex(i => i.cylinder_number.toLowerCase() === cylNum.toLowerCase());
  if (existingIdx !== -1) {
    purchaseItemList.splice(existingIdx, 1);
    renderAllTxChipLists();
    return;
  }
  const found = allCylinders.find(c => c.cylinder_number.toLowerCase() === cylNum.toLowerCase());
  if (found) {
    const supplierInput = document.getElementById("purchaseSupplier");
    if (supplierInput && !supplierInput.value.trim() && String(found.client_or_station || "").trim()) {
      supplierInput.value = String(found.client_or_station || "").trim();
    }
    addCylinderToTxList(found.cylinder_number, "purchase");
    validatePurchaseSubmitState();
  }
});
document.getElementById("purchaseDirectClient").addEventListener("input", validatePurchaseSubmitState);
document.getElementById("purchaseDirectClient").addEventListener("change", validatePurchaseSubmitState);
document.getElementById("purchaseLpgQty")?.addEventListener("input", validatePurchaseSubmitState);
document.getElementById("purchaseLpgQty")?.addEventListener("change", validatePurchaseSubmitState);
document.getElementById("purchaseLpgCond")?.addEventListener("change", validatePurchaseSubmitState);
document.getElementById("purchaseStagePendingRadio")?.addEventListener("change", syncPurchaseStageState);
document.getElementById("purchaseStageInstantRadio")?.addEventListener("change", syncPurchaseStageState);

document.getElementById("purchaseModeSerialBtn").addEventListener("click", () => setPurchaseTxMode("serial"));
document.getElementById("purchaseModeLpgBtn").addEventListener("click", () => setPurchaseTxMode("lpg"));
document.getElementById("purchaseType").addEventListener("change", syncPurchaseTypeHint);

document.getElementById("purchaseTxBtn").addEventListener("click", () => {
  requireAuth(() => {
    purchaseItemList = [];
    document.getElementById("purchaseForm").reset();
    document.getElementById("purchaseDate").value = getTodayIso();
    document.getElementById("purchaseLpgQty").value = "1";
    document.getElementById("purchaseError").style.display = "none";
    const pPendingRadio = document.getElementById("purchaseStagePendingRadio");
    if (pPendingRadio) pPendingRadio.checked = true;
    purchaseStageMode = "pending";
    setPurchaseTxMode("serial");
    renderAllTxChipLists();
    document.getElementById("purchaseModal").classList.add("open");
  });
});

document.getElementById("purchaseCancelBtn").addEventListener("click", () => {
  document.getElementById("purchaseModal").classList.remove("open");
});

document.getElementById("purchaseItemAddBtn").addEventListener("click", () => {
  const input = document.getElementById("purchaseItemInput");
  if (addCylinderToTxList(input.value, "purchase")) input.value = "";
});

document.getElementById("purchaseItemInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    if (addCylinderToTxList(e.target.value, "purchase")) e.target.value = "";
  }
});

document.getElementById("purchaseForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const errEl = document.getElementById("purchaseError");
  const saveBtn = document.getElementById("savePurchaseBtn");
  errEl.style.display = "none";

  const pTypeVal = document.getElementById("purchaseType").value;
  const supplier = document.getElementById("purchaseSupplier").value.trim();
  const directClient = document.getElementById("purchaseDirectClient").value.trim();

  if (!supplier) {
    errEl.textContent = "Nama stasiun pengisian / supplier wajib diisi.";
    errEl.style.display = "block";
    return;
  }
  if (pTypeVal === "Terima Refill Langsung Relasi" && !directClient) {
    errEl.textContent = "Nama relasi tujuan wajib diisi untuk pengiriman langsung ke relasi.";
    errEl.style.display = "block";
    return;
  }

  const isRefillOutPending = pTypeVal === "Kirim Refill" && purchaseStageMode === "pending";
  const isRefillReturnPending = pTypeVal === "Terima Refill" && purchaseStageMode === "pending";
  const isDirectPending = pTypeVal === "Terima Refill Langsung Relasi" && purchaseStageMode === "pending";

  if (isRefillOutPending || isRefillReturnPending || isDirectPending) {
    if (purchaseTxMode === "lpg") {
      const qty = Math.max(0, parseInt(document.getElementById("purchaseLpgQty").value, 10) || 0);
      if (qty <= 0) {
        errEl.textContent = "Masukkan jumlah (Qty) LPG 50 kg minimal 1.";
        errEl.style.display = "block";
        return;
      }
    } else if (!purchaseItemList.length) {
      errEl.textContent = isRefillOutPending
        ? "Tambahkan minimal 1 nomor tabung yang dikirim ke stasiun refill."
        : (isRefillReturnPending
            ? "Tambahkan minimal 1 nomor tabung yang diambil dari stasiun refill menuju gudang."
            : "Tambahkan minimal 1 nomor tabung sebelum berangkat dari stasiun refill.");
      errEl.style.display = "block";
      return;
    }

    saveBtn.disabled = true;
    saveBtn.textContent = isRefillOutPending
      ? "Menyimpan Kirim Refill Pending..."
      : (isRefillReturnPending ? "Menyimpan Terima Refill di Jalan..." : "Menyimpan Pengiriman Pending...");
    try {
      const sourceTypeVal = isRefillOutPending
        ? "refill_out"
        : (isRefillReturnPending ? "refill_return" : "refill_direct");
      const txPayload = {
        mode: purchaseTxMode,
        source_type: sourceTypeVal,
        supplier_stasiun: supplier,
        tanggal: document.getElementById("purchaseDate").value,
        no_sj_inv: document.getElementById("purchaseDocNo").value.trim(),
        nama_relasi: (isRefillOutPending || isRefillReturnPending) ? supplier : directClient,
        catatan: document.getElementById("purchaseNotes").value.trim()
      };
      if (purchaseTxMode === "lpg") {
        txPayload.qty_keluar = Math.max(0, parseInt(document.getElementById("purchaseLpgQty").value, 10) || 0);
      } else {
        txPayload.outgoing = purchaseItemList;
      }

      const res = await postToSheet({
        action: "create_pending_delivery",
        transaction: txPayload
      });

      if (res.unauthorized) {
        signOutSession();
        return;
      }
      if (res.error) {
        errEl.textContent = res.error;
        errEl.style.display = "block";
        return;
      }

      document.getElementById("purchaseModal").classList.remove("open");
      await refreshData();
      if (isRefillOutPending) {
        showToast(`Kirim refill pending ke ${supplier} dibuat (${res.qty_keluar} tabung). Konfirmasi 'Sampai di Pengisian' saat tiba.`);
      } else if (isRefillReturnPending) {
        showToast(`Terima refill dari ${supplier} menuju gudang terlacak di jalan (${res.qty_keluar} tabung). Konfirmasi 'Sampai di Gudang' saat tiba.`);
      } else {
        showToast(`Pengiriman pending dari ${supplier} ke ${directClient} dibuat (${res.qty_keluar} tabung). Selesaikan setelah tiba di lokasi relasi.`);
      }
    } catch (err) {
      errEl.textContent = "Gagal membuat transaksi pending: " + err.message;
      errEl.style.display = "block";
    } finally {
      validatePurchaseSubmitState();
    }
    return;
  }

  if (purchaseTxMode === "lpg") {
    const qty = Math.max(0, parseInt(document.getElementById("purchaseLpgQty").value, 10) || 0);
    if (qty <= 0) {
      errEl.textContent = "Masukkan jumlah (Qty) LPG 50 kg minimal 1.";
      errEl.style.display = "block";
      return;
    }

    const isAgenLoan = pTypeVal === "Pinjam Tabung dari Agen" || pTypeVal === "Kembalikan Pinjaman ke Agen";
    saveBtn.disabled = true;
    saveBtn.textContent = "Menyimpan Transaksi LPG...";
    try {
      const res = isAgenLoan
        ? await postToSheet({
            action: "record_lpg_consignment",
            transaction: {
              sub_type: pTypeVal === "Pinjam Tabung dari Agen" ? "pinjam_agen" : "kembali_agen",
              nama_pihak: supplier,
              qty: qty,
              kondisi: document.getElementById("purchaseLpgCond")?.value || "Isian",
              tanggal: document.getElementById("purchaseDate").value,
              no_doc: document.getElementById("purchaseDocNo").value.trim(),
              catatan: document.getElementById("purchaseNotes").value.trim()
            }
          })
        : await postToSheet({
            action: "record_lpg_purchase",
            transaction: {
              jenis_transaksi: pTypeVal,
              tanggal: document.getElementById("purchaseDate").value,
              no_po_sj: document.getElementById("purchaseDocNo").value.trim(),
              supplier_stasiun: supplier,
              direct_client: directClient,
              qty: qty,
              catatan: document.getElementById("purchaseNotes").value.trim()
            }
          });

      if (res.unauthorized) {
        signOutSession();
        return;
      }
      if (res.error) {
        errEl.textContent = res.error;
        errEl.style.display = "block";
        return;
      }

      document.getElementById("purchaseModal").classList.remove("open");
      await refreshData();
      showToast(`Transaksi LPG 50 kg dicatat (${qty} tabung).`);
    } catch (err) {
      errEl.textContent = "Gagal mencatat transaksi LPG: " + err.message;
      errEl.style.display = "block";
    } finally {
      saveBtn.textContent = "Simpan & Update Tabung";
      validatePurchaseSubmitState();
    }
    return;
  }

  if (!purchaseItemList.length) {
    errEl.textContent = "Tambahkan minimal 1 nomor tabung.";
    errEl.style.display = "block";
    return;
  }

  saveBtn.disabled = true;
  saveBtn.textContent = "Menyimpan Transaksi...";
  try {
    const res = await postToSheet({
      action: "record_purchase",
      transaction: {
        jenis_transaksi: pTypeVal,
        tanggal: document.getElementById("purchaseDate").value,
        no_po_sj: document.getElementById("purchaseDocNo").value.trim(),
        supplier_stasiun: supplier,
        direct_client: directClient,
        catatan: document.getElementById("purchaseNotes").value.trim(),
        items: purchaseItemList
      }
    });

    if (res.unauthorized) {
      signOutSession();
      return;
    }
    if (res.error) {
      errEl.textContent = res.error;
      errEl.style.display = "block";
      return;
    }

    document.getElementById("purchaseModal").classList.remove("open");
    await refreshData();
    const newInfo = res.auto_created ? ` (${res.auto_created} tabung baru didaftarkan)` : "";
    showToast(`Transaksi pengisian/refill dicatat (${res.qty_tabung} tabung)${newInfo}`);
  } catch (err) {
    errEl.textContent = "Gagal mencatat transaksi: " + err.message;
    errEl.style.display = "block";
  } finally {
    saveBtn.textContent = "Simpan & Update Tabung";
    validatePurchaseSubmitState();
  }
});

// Helper rentang 7 hari terakhir (hari ini - 6 hari s/d hari ini)
function getLast7DaysRange() {
  const endObj = new Date();
  const startObj = new Date();
  startObj.setDate(endObj.getDate() - 6);
  const toLocalIso = (d) => {
    const offsetMs = d.getTimezoneOffset() * 60000;
    return new Date(d.getTime() - offsetMs).toISOString().slice(0, 10);
  };
  return { start: toLocalIso(startObj), end: toLocalIso(endObj) };
}

function formatIsoToIndoShort(isoStr) {
  if (!isoStr) return "-";
  const parts = String(isoStr).split("-");
  return parts.length === 3 ? `${parts[2]}/${parts[1]}/${parts[0]}` : isoStr;
}

let appliedLogStartDate = "";
let appliedLogEndDate = "";

function syncLogApplyButtonState() {
  const applyBtn = document.getElementById("btnApplyLogFilter");
  if (!applyBtn) return;
  const curStart = document.getElementById("logStartDate")?.value || "";
  const curEnd = document.getElementById("logEndDate")?.value || "";
  const isChanged = (curStart !== appliedLogStartDate) || (curEnd !== appliedLogEndDate);
  applyBtn.disabled = !isChanged;
}

// Memuat dan merender isi Log Transaksi sesuai filter tanggal (default 7 hari terakhir)
async function fetchAndRenderTransactionLogs(startDateStr, endDateStr, modeLabel) {
  const loadingEl = document.getElementById("logsLoading");
  const badgeEl = document.getElementById("logFilterRangeBadge");
  const applyBtn = document.getElementById("btnApplyLogFilter");

  loadingEl.style.display = "block";
  loadingEl.textContent = "Memuat riwayat transaksi dari Google Sheet...";
  if (applyBtn) applyBtn.disabled = true;

  if (badgeEl) {
    if (modeLabel) {
      badgeEl.textContent = modeLabel;
    } else if (startDateStr && endDateStr) {
      badgeEl.textContent = `Periode: ${formatIsoToIndoShort(startDateStr)} – ${formatIsoToIndoShort(endDateStr)}`;
    } else if (startDateStr) {
      badgeEl.textContent = `Mulai: ${formatIsoToIndoShort(startDateStr)}`;
    } else if (endDateStr) {
      badgeEl.textContent = `Sampai: ${formatIsoToIndoShort(endDateStr)}`;
    } else {
      badgeEl.textContent = "Periode: Semua Riwayat Transaksi";
    }
  }

  try {
    const apiUrl = getApiUrl();
    const sep = apiUrl.includes("?") ? "&" : "?";
    const qs = new URLSearchParams({ resource: "logs", _ts: String(Date.now()) });
    if (startDateStr) qs.set("start_date", startDateStr);
    if (endDateStr) qs.set("end_date", endDateStr);

    const res = await fetch(`${apiUrl}${sep}${qs.toString()}`, { cache: "no-store" });
    const data = await res.json();

    const sales = (Array.isArray(data.sales) ? data.sales : [])
      .map(s => ({ ...s, _isoDate: normalizeDateToIso(s.tanggal, s.waktu_input) }))
      .filter(s => {
        if (startDateStr && s._isoDate && s._isoDate < startDateStr) return false;
        if (endDateStr && s._isoDate && s._isoDate > endDateStr) return false;
        return true;
      })
      .sort((a, b) => b._isoDate.localeCompare(a._isoDate) || getTxChronoKey(b).localeCompare(getTxChronoKey(a)));

    const purchases = (Array.isArray(data.purchases) ? data.purchases : [])
      .map(p => ({ ...p, _isoDate: normalizeDateToIso(p.tanggal, p.waktu_input) }))
      .filter(p => {
        if (startDateStr && p._isoDate && p._isoDate < startDateStr) return false;
        if (endDateStr && p._isoDate && p._isoDate > endDateStr) return false;
        return true;
      })
      .sort((a, b) => b._isoDate.localeCompare(a._isoDate) || getTxChronoKey(b).localeCompare(getTxChronoKey(a)));

    document.getElementById("salesLogCount").textContent = sales.length;
    document.getElementById("purchaseLogCount").textContent = purchases.length;

    const emptyRangeHint = (startDateStr || endDateStr)
      ? "Tidak ada data transaksi pada rentang tanggal yang dipilih."
      : "Belum ada data log transaksi.";

    document.getElementById("salesLogBody").innerHTML = sales.length
      ? sales.map(s => `
          <tr>
            <td><strong>${esc(s.tx_id || "-")}</strong><div class="audit-time">${esc(s.tanggal || "-")}</div></td>
            <td>${esc(s.no_sj_inv || "-")}</td>
            <td><strong>${esc(s.nama_relasi || "-")}</strong></td>
            <td><span class="badge status-isian">Qty: ${esc(s.qty_keluar || "0")}</span><div class="note-subtext">${esc(s.tabung_keluar_isian || "-")}</div></td>
            <td><span class="badge status-kosongan">Qty: ${esc(s.qty_masuk || "0")}</span><div class="note-subtext">${esc(s.tabung_masuk_kosongan || "-")}</div></td>
            <td class="audit-cell">${esc(s.catatan || "-")}<div class="audit-time">${esc(s.dicatat_oleh || "-")} • ${esc(s.waktu_input || "")}</div></td>
          </tr>
        `).join("")
      : `<tr><td colspan="6" style="text-align:center;color:#64748b;">${emptyRangeHint}</td></tr>`;

    const salesMobileEl = document.getElementById("salesLogMobileBody");
    if (salesMobileEl) {
      salesMobileEl.innerHTML = sales.length
        ? sales.map(s => {
            const qtyOut = parseInt(s.qty_keluar, 10) || 0;
            const qtyIn = parseInt(s.qty_masuk, 10) || 0;
            const outItems = String(s.tabung_keluar_isian || "-").trim();
            const inItems = String(s.tabung_masuk_kosongan || "-").trim();
            const hasNote = s.catatan && String(s.catatan).trim() !== "-";
            return `
              <div class="tx-log-card">
                <div class="tx-log-card-top">
                  <div class="min-w-0">
                    <div class="font-mono text-[11px] font-bold text-slate-700 truncate">${esc(s.tx_id || "-")}</div>
                    <div class="text-[11px] text-slate-500">${esc(s.tanggal || "-")}${s.no_sj_inv && s.no_sj_inv !== "-" ? ` • <span class="font-semibold text-slate-700">${esc(s.no_sj_inv)}</span>` : ""}</div>
                  </div>
                  <div class="flex items-center gap-1 shrink-0">
                    <span class="badge status-isian !px-2 !py-0.5 !text-[11px]">Out: ${qtyOut}</span>
                    <span class="badge status-kosongan !px-2 !py-0.5 !text-[11px]">In: ${qtyIn}</span>
                  </div>
                </div>
                <div class="text-sm font-extrabold text-slate-900 leading-snug break-words">${esc(s.nama_relasi || "-")}</div>
                <div class="tx-log-card-grid">
                  ${(qtyOut > 0 || (outItems && outItems !== "-")) ? `
                    <div class="tx-log-box tx-log-box-out">
                      <div class="text-[10px] font-bold uppercase tracking-wider text-sky-700 mb-0.5">Keluar / Isian (${qtyOut})</div>
                      <div>${esc(outItems)}</div>
                    </div>
                  ` : ""}
                  ${(qtyIn > 0 || (inItems && inItems !== "-")) ? `
                    <div class="tx-log-box tx-log-box-in">
                      <div class="text-[10px] font-bold uppercase tracking-wider text-emerald-700 mb-0.5">Masuk / Kosongan (${qtyIn})</div>
                      <div>${esc(inItems)}</div>
                    </div>
                  ` : ""}
                </div>
                <div class="tx-log-card-foot">
                  ${hasNote ? `<div class="text-slate-700 font-medium mb-0.5">${esc(s.catatan)}</div>` : ""}
                  <div>${esc(s.dicatat_oleh || "-")}${s.waktu_input ? ` • ${esc(s.waktu_input)}` : ""}</div>
                </div>
              </div>
            `;
          }).join("")
        : `<div class="history-empty">${emptyRangeHint}</div>`;
    }

    document.getElementById("purchaseLogBody").innerHTML = purchases.length
      ? purchases.map(p => `
          <tr>
            <td><strong>${esc(p.tx_id || "-")}</strong><div class="audit-time">${esc(p.tanggal || "-")}</div></td>
            <td><strong>${esc(p.jenis_transaksi || "-")}</strong><div class="note-subtext">${esc(p.no_po_sj || "-")}</div></td>
            <td><strong>${esc(p.supplier_stasiun || "-")}</strong></td>
            <td>${esc(p.daftar_tabung || "-")}</td>
            <td><span class="badge loc-Di-Pengisian">${esc(p.qty_tabung || "0")}</span></td>
            <td class="audit-cell">${esc(p.catatan || "-")}<div class="audit-time">${esc(p.dicatat_oleh || "-")} • ${esc(p.waktu_input || "")}</div></td>
          </tr>
        `).join("")
      : `<tr><td colspan="6" style="text-align:center;color:#64748b;">${emptyRangeHint}</td></tr>`;

    const purchaseMobileEl = document.getElementById("purchaseLogMobileBody");
    if (purchaseMobileEl) {
      purchaseMobileEl.innerHTML = purchases.length
        ? purchases.map(p => {
            const hasNote = p.catatan && String(p.catatan).trim() !== "-";
            return `
              <div class="tx-log-card">
                <div class="tx-log-card-top">
                  <div class="min-w-0">
                    <div class="font-mono text-[11px] font-bold text-slate-700 truncate">${esc(p.tx_id || "-")}</div>
                    <div class="text-[11px] text-slate-500">${esc(p.tanggal || "-")}${p.no_po_sj && p.no_po_sj !== "-" ? ` • <span class="font-semibold text-slate-700">${esc(p.no_po_sj)}</span>` : ""}</div>
                  </div>
                  <span class="badge loc-Di-Pengisian !px-2.5 !py-0.5 !text-[11px] shrink-0">Qty: ${esc(p.qty_tabung || "0")}</span>
                </div>
                <div class="text-sm font-extrabold text-slate-900 leading-snug break-words">${esc(p.supplier_stasiun || "-")}</div>
                <div class="text-xs font-semibold text-amber-800 mt-0.5">${esc(p.jenis_transaksi || "-")}</div>
                <div class="tx-log-card-grid">
                  <div class="tx-log-box tx-log-box-refill">
                    <div class="text-[10px] font-bold uppercase tracking-wider text-amber-800 mb-0.5">Daftar Tabung</div>
                    <div>${esc(p.daftar_tabung || "-")}</div>
                  </div>
                </div>
                <div class="tx-log-card-foot">
                  ${hasNote ? `<div class="text-slate-700 font-medium mb-0.5">${esc(p.catatan)}</div>` : ""}
                  <div>${esc(p.dicatat_oleh || "-")}${p.waktu_input ? ` • ${esc(p.waktu_input)}` : ""}</div>
                </div>
              </div>
            `;
          }).join("")
        : `<div class="history-empty">${emptyRangeHint}</div>`;
    }

    appliedLogStartDate = startDateStr || "";
    appliedLogEndDate = endDateStr || "";
    loadingEl.style.display = "none";
  } catch (err) {
    loadingEl.textContent = "Gagal memuat log transaksi: " + err.message;
  } finally {
    syncLogApplyButtonState();
  }
}

// Modal Lihat Log Transaksi (First load: 7 hari terakhir agar ringan)
async function openTransactionLogsModal() {
  const modal = document.getElementById("logsModal");
  modal.classList.add("open");

  const range7 = getLast7DaysRange();
  const startInput = document.getElementById("logStartDate");
  const endInput = document.getElementById("logEndDate");
  if (startInput) startInput.value = range7.start;
  if (endInput) endInput.value = range7.end;
  appliedLogStartDate = range7.start;
  appliedLogEndDate = range7.end;
  syncLogApplyButtonState();

  await fetchAndRenderTransactionLogs(
    range7.start,
    range7.end,
    `7 Hari Terakhir (${formatIsoToIndoShort(range7.start)} – ${formatIsoToIndoShort(range7.end)})`
  );
}

document.getElementById("txLogsBtn").addEventListener("click", () => requireAuth(openTransactionLogsModal));

document.getElementById("logStartDate")?.addEventListener("input", syncLogApplyButtonState);
document.getElementById("logStartDate")?.addEventListener("change", syncLogApplyButtonState);
document.getElementById("logEndDate")?.addEventListener("input", syncLogApplyButtonState);
document.getElementById("logEndDate")?.addEventListener("change", syncLogApplyButtonState);

document.getElementById("btnApplyLogFilter")?.addEventListener("click", () => {
  const sVal = document.getElementById("logStartDate")?.value || "";
  const eVal = document.getElementById("logEndDate")?.value || "";
  if (sVal && eVal && sVal > eVal) {
    showToast("Tanggal mulai tidak boleh melebihi tanggal akhir.");
    return;
  }
  fetchAndRenderTransactionLogs(sVal, eVal, "");
});
document.getElementById("logsCloseBtn").addEventListener("click", () => {
  document.getElementById("logsModal").classList.remove("open");
});

document.getElementById("tabSalesLogBtn").addEventListener("click", () => {
  document.getElementById("salesLogPane").style.display = "block";
  document.getElementById("purchaseLogPane").style.display = "none";
  document.getElementById("tabSalesLogBtn").className = "btn btn-primary btn-sm";
  document.getElementById("tabPurchaseLogBtn").className = "btn btn-outline btn-sm";
});

document.getElementById("tabPurchaseLogBtn").addEventListener("click", () => {
  document.getElementById("salesLogPane").style.display = "none";
  document.getElementById("purchaseLogPane").style.display = "block";
  document.getElementById("tabSalesLogBtn").className = "btn btn-outline btn-sm";
  document.getElementById("tabPurchaseLogBtn").className = "btn btn-primary btn-sm";
});

/* Modal Tambah / Edit Manual */
function setChoiceChipValue(groupId, val, allowLegacy = false) {
  const group = document.getElementById(groupId);
  if (!group) return;
  const targetId = group.dataset.target;
  const targetSelect = targetId ? document.getElementById(targetId) : null;
  const normalizedVal = String(val ?? "").trim();

  // Hapus chip legacy sementara dari edit sebelumnya
  group.querySelectorAll('[data-legacy-chip="true"]').forEach(el => el.remove());

  let chips = Array.from(group.querySelectorAll(".choice-chip"));
  if (allowLegacy && normalizedVal && !chips.some(c => c.dataset.value === normalizedVal)) {
    const legacyBtn = document.createElement("button");
    legacyBtn.type = "button";
    legacyBtn.className = "choice-chip";
    legacyBtn.dataset.value = normalizedVal;
    legacyBtn.dataset.legacyChip = "true";
    legacyBtn.textContent = normalizedVal;
    group.appendChild(legacyBtn);
    chips = Array.from(group.querySelectorAll(".choice-chip"));
  }

  chips.forEach(chip => {
    const isMatch = chip.dataset.value === normalizedVal;
    chip.classList.toggle("active", isMatch);
    chip.setAttribute("aria-pressed", isMatch ? "true" : "false");
  });

  if (targetSelect) {
    if (targetSelect.tagName === "SELECT") {
      Array.from(targetSelect.options).forEach(opt => {
        if (opt.dataset && opt.dataset.legacyOption === "true") opt.remove();
      });
      if (allowLegacy && normalizedVal && !Array.from(targetSelect.options).some(opt => opt.value === normalizedVal)) {
        const legacyOpt = document.createElement("option");
        legacyOpt.value = normalizedVal;
        legacyOpt.textContent = normalizedVal;
        legacyOpt.dataset.legacyOption = "true";
        targetSelect.appendChild(legacyOpt);
      }
    }
    targetSelect.value = normalizedVal;
  }

  if (targetId === "capacity") {
    syncCustomCapacityVisibility(false);
  }
}

const STANDARD_CAPACITIES = ["1m3", "1.5m3", "6m3", "7m3", "10m3", "40L"];

function syncCustomCapacityVisibility(shouldFocus = false) {
  const capSelect = document.getElementById("capacity");
  const wrap = document.getElementById("customCapacityWrap");
  const customInput = document.getElementById("capacity_custom");
  if (!capSelect || !wrap) return;
  const isCustom = capSelect.value === "__custom__";
  wrap.style.display = isCustom ? "block" : "none";
  if (isCustom && shouldFocus && customInput) {
    setTimeout(() => customInput.focus(), 20);
  }
}

function initChoiceChipGroups() {
  document.querySelectorAll("#cylinderForm .choice-chip-group").forEach(group => {
    if (group.dataset.bound === "true") return;
    group.dataset.bound = "true";
    group.addEventListener("click", (e) => {
      const btn = e.target.closest(".choice-chip");
      if (!btn || !group.contains(btn)) return;
      const clickedVal = btn.dataset.value || "";
      const isOptional = group.dataset.optional === "true";
      const isAlreadyActive = btn.classList.contains("active");
      const nextVal = (isOptional && isAlreadyActive) ? "" : clickedVal;
      setChoiceChipValue(group.id, nextVal, false);
      if (group.dataset.target === "capacity" && nextVal === "__custom__") {
        syncCustomCapacityVisibility(true);
      }
    });
    const targetId = group.dataset.target;
    const targetSelect = targetId ? document.getElementById(targetId) : null;
    if (targetSelect && targetSelect.tagName === "SELECT") {
      targetSelect.addEventListener("change", () => {
        setChoiceChipValue(group.id, targetSelect.value, false);
        if (targetId === "capacity" && targetSelect.value === "__custom__") {
          syncCustomCapacityVisibility(true);
        }
      });
    }
  });
}
initChoiceChipGroups();

function openCylinderModal(item) {
  requireAuth(() => {
    const errEl = document.getElementById("formError");
    errEl.style.display = "none";
    errEl.textContent = "";
    const customCapInput = document.getElementById("capacity_custom");
    if (customCapInput) customCapInput.value = "";

    if (item) {
      document.getElementById("modalTitle").textContent = "Edit Tabung Gas";
      document.getElementById("cylinderId").value = item.id;
      document.getElementById("cylinder_number").value = item.cylinder_number || "";
      setChoiceChipValue("ownershipChips", normalizeOwnership(item.ownership), false);
      setChoiceChipValue("gasTypeChips", item.gas_type || "Oxygen (O2)", true);
      const normCap = normalizeCapacityOption(item.capacity);
      if (normCap && !STANDARD_CAPACITIES.includes(normCap)) {
        setChoiceChipValue("capacityChips", "__custom__", false);
        if (customCapInput) customCapInput.value = normCap;
      } else {
        setChoiceChipValue("capacityChips", normCap, false);
      }
      setChoiceChipValue("purityChips", item.purity || "", true);
      setChoiceChipValue("statusChips", item.status || "Isian", false);
      document.getElementById("location").value = item.location || "Di Gudang";
      document.getElementById("client_or_station").value = isWarehouseLocation(item.location)
        ? ""
        : (item.client_or_station || "");
      document.getElementById("last_inspection").value = item.last_inspection || "";
      document.getElementById("notes").value = item.notes || "";
    } else {
      document.getElementById("modalTitle").textContent = "Tambah Tabung Gas";
      document.getElementById("cylinderForm").reset();
      document.getElementById("cylinderId").value = "";
      if (customCapInput) customCapInput.value = "";
      setChoiceChipValue("ownershipChips", "ASET", false);
      setChoiceChipValue("gasTypeChips", "Oxygen (O2)", false);
      setChoiceChipValue("capacityChips", "", false);
      setChoiceChipValue("purityChips", "", false);
      setChoiceChipValue("statusChips", "Isian", false);
      document.getElementById("location").value = "Di Gudang";
    }
    syncCustomCapacityVisibility(false);
    syncClientStationFieldVisibility();
    document.getElementById("formModal").classList.add("open");
  });
}

function deleteCylinderById(id) {
  requireAuth(async () => {
    const item = allCylinders.find(c => Number(c.id) === Number(id));
    if (!item) return;
    if (!confirm(`Hapus tabung ${item.cylinder_number} (${item.gas_type})?`)) return;

    try {
      const result = await postToSheet({ action: "delete", id: item.id });
      if (result.unauthorized) {
        signOutSession();
        showToast(result.error || "Sesi kedaluwarsa. Silakan masuk dengan Google kembali.");
        return;
      }
      if (result.error) {
        showToast("Gagal menghapus: " + result.error);
        return;
      }
      await refreshData();
      showToast(`Tabung ${item.cylinder_number} dihapus`);
    } catch (err) {
      showToast("Kesalahan saat menghapus: " + err.message);
    }
  });
}

/* Ekspor & Impor CSV */
function exportCsv() {
  const headers = [
    "cylinder_number",
    "ownership",
    "gas_type",
    "capacity",
    "purity",
    "status",
    "location",
    "client_or_station",
    "last_inspection",
    "notes",
    "updated_at",
    "updated_by"
  ];
  const escapeCell = (val) => {
    const str = String(val ?? "");
    if (/[",\r\n]/.test(str)) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  };

  const lines = [headers.join(",")];
  allCylinders.forEach(item => {
    const rowObj = {
      ...item,
      ownership: normalizeOwnership(item.ownership),
      client_or_station: isWarehouseLocation(item.location) ? "" : item.client_or_station
    };
    lines.push(headers.map(h => escapeCell(rowObj[h])).join(","));
  });

  const blob = new Blob([lines.join("\r\n")], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `tabung_gas_${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  showToast(`Berhasil mengekspor ${allCylinders.length} tabung ke CSV.`);
}

/* Event Bindings */
document.getElementById("location").addEventListener("change", syncClientStationFieldVisibility);

document.getElementById("toggleFiltersBtn").addEventListener("click", () => {
  const panel = document.getElementById("filterControls");
  const btn = document.getElementById("toggleFiltersBtn");
  const isOpen = panel.classList.toggle("open");
  btn.textContent = isOpen ? "Filter ▴" : "Filter ▾";
});

document.getElementById("authToggleBtn").addEventListener("click", () => {
  if (isAuthorized()) {
    signOutSession();
  } else {
    openAuthPopup(null);
  }
});

document.getElementById("bannerUnlockBtn").addEventListener("click", () => openAuthPopup(null));

document.getElementById("authCancelBtn").addEventListener("click", () => {
  document.getElementById("authModal").classList.remove("open");
  pendingAuthAction = null;
});

document.getElementById("historyCloseBtn").addEventListener("click", () => {
  document.getElementById("historyModal").classList.remove("open");
});

document.getElementById("addBtn").addEventListener("click", () => openCylinderModal(null));
document.getElementById("formCancelBtn").addEventListener("click", () => {
  document.getElementById("formModal").classList.remove("open");
});

document.getElementById("cylinderForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const idVal = document.getElementById("cylinderId").value;
  const cylNum = document.getElementById("cylinder_number").value.trim();
  const gasType = document.getElementById("gas_type").value;
  const errEl = document.getElementById("formError");
  const saveBtn = document.getElementById("saveCylinderBtn");

  if (!cylNum || !gasType) {
    errEl.textContent = "Nomor tabung dan jenis gas wajib diisi.";
    errEl.style.display = "block";
    return;
  }

  const duplicate = allCylinders.find(
    c => c.cylinder_number.toLowerCase() === cylNum.toLowerCase() && Number(c.id) !== Number(idVal)
  );
  if (duplicate) {
    errEl.textContent = `Nomor tabung '${cylNum}' sudah terdaftar.`;
    errEl.style.display = "block";
    return;
  }

  const locationVal = document.getElementById("location").value;
  const clientVal = isWarehouseLocation(locationVal)
    ? ""
    : document.getElementById("client_or_station").value.trim();

  const rawCapSelection = document.getElementById("capacity").value.trim();
  const customCapVal = normalizeCapacityOption(document.getElementById("capacity_custom")?.value || "");
  if (rawCapSelection === "__custom__" && !customCapVal) {
    errEl.textContent = "Ketik ukuran tabung custom terlebih dahulu, atau pilih ukuran standar yang tersedia.";
    errEl.style.display = "block";
    document.getElementById("capacity_custom")?.focus();
    return;
  }
  const resolvedCapacity = rawCapSelection === "__custom__" ? customCapVal : rawCapSelection;

  const record = {
    id: idVal ? Number(idVal) : 0,
    cylinder_number: cylNum,
    ownership: normalizeOwnership(document.getElementById("ownership").value),
    gas_type: gasType,
    capacity: resolvedCapacity,
    purity: document.getElementById("purity") ? document.getElementById("purity").value.trim() : "",
    status: document.getElementById("status").value,
    location: locationVal,
    client_or_station: clientVal,
    last_inspection: document.getElementById("last_inspection").value,
    notes: document.getElementById("notes").value.trim()
  };

  saveBtn.disabled = true;
  saveBtn.textContent = "Menyimpan...";
  try {
    const result = await postToSheet({
      action: idVal ? "update" : "create",
      cylinder: record
    });
    if (result.unauthorized) {
      signOutSession();
      errEl.textContent = result.error || "Sesi kedaluwarsa atau tidak sah. Silakan masuk dengan Google kembali.";
      errEl.style.display = "block";
      return;
    }
    if (result.error) {
      errEl.textContent = result.error;
      errEl.style.display = "block";
      return;
    }
    document.getElementById("formModal").classList.remove("open");
    await refreshData();
    showToast(idVal ? `Tabung ${cylNum} diperbarui` : `Tabung ${cylNum} ditambahkan`);
  } catch (err) {
    errEl.textContent = "Gagal menyimpan: " + err.message;
    errEl.style.display = "block";
  } finally {
    saveBtn.disabled = false;
    saveBtn.textContent = "Simpan Tabung";
  }
});

function openArchiveModal(item) {
  requireAuth(() => {
    document.getElementById("archiveCylinderId").value = item.id;
    const spec = [item.gas_type, normalizeCapacityOption(item.capacity), item.purity].filter(Boolean).join(" • ");
    document.getElementById("archiveCylinderSummary").textContent = `${item.cylinder_number} (${spec})`;
    const defaultClient = !isWarehouseLocation(item.location) ? (item.client_or_station || "") : "";
    document.getElementById("archiveSoldTo").value = defaultClient;
    document.getElementById("archiveNotes").value = "";
    document.getElementById("archiveFormError").style.display = "none";
    document.getElementById("archiveModal").classList.add("open");
  });
}

document.getElementById("archiveCancelBtn")?.addEventListener("click", () => {
  document.getElementById("archiveModal")?.classList.remove("open");
});

document.getElementById("archiveForm")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const id = document.getElementById("archiveCylinderId").value;
  const soldTo = document.getElementById("archiveSoldTo").value.trim();
  const archiveNotes = document.getElementById("archiveNotes").value.trim();
  const errEl = document.getElementById("archiveFormError");
  const confirmBtn = document.getElementById("archiveConfirmBtn");
  errEl.style.display = "none";

  confirmBtn.disabled = true;
  confirmBtn.textContent = "Mengarsipkan...";
  try {
    const res = await postToSheet({
      action: "archive",
      id: id,
      sold_to_relasi: soldTo,
      archive_notes: archiveNotes
    });
    if (res.unauthorized) {
      signOutSession();
      return;
    }
    if (res.error) {
      errEl.textContent = res.error;
      errEl.style.display = "block";
      return;
    }
    document.getElementById("archiveModal").classList.remove("open");
    await refreshData();
    showToast(`Tabung ${res.cylinder_number || ""} dipindahkan ke arsip (Jual Putus).`);
  } catch (err) {
    errEl.textContent = "Gagal mengarsipkan: " + err.message;
    errEl.style.display = "block";
  } finally {
    confirmBtn.disabled = false;
    confirmBtn.textContent = "Arsipkan Tabung";
  }
});

function restoreArchivedCylinderByNum(cylNum) {
  requireAuth(async () => {
    if (!confirm(`Pulihkan tabung ${cylNum} dari arsip ke daftar aktif dengan status kepemilikan MILIK RELASI?`)) return;
    try {
      const res = await postToSheet({
        action: "restore_archive",
        cylinder_number: cylNum
      });
      if (res.unauthorized) {
        signOutSession();
        return;
      }
      if (res.error) {
        showToast("Gagal memulihkan: " + res.error);
        return;
      }
      await refreshData();
      showToast(`Tabung ${cylNum} berhasil dipulihkan sebagai MILIK RELASI.`);
    } catch (err) {
      showToast("Kesalahan saat memulihkan: " + err.message);
    }
  });
}

function handleTableOrCardAction(e) {
  const historyId = e.target.getAttribute("data-history-id");
  if (historyId) {
    const item = allCylinders.find(c => Number(c.id) === Number(historyId));
    if (item) openHistoryModal(item);
    return;
  }
  const archHistoryNum = e.target.getAttribute("data-arch-history-num");
  if (archHistoryNum) {
    const item = archivedCylinders.find(c => c.cylinder_number === archHistoryNum);
    if (item) openHistoryModal(item);
    return;
  }
  const editId = e.target.getAttribute("data-edit-id");
  if (editId) {
    const item = allCylinders.find(c => Number(c.id) === Number(editId));
    if (item) openCylinderModal(item);
    return;
  }
  const archiveId = e.target.getAttribute("data-archive-id");
  if (archiveId) {
    const item = allCylinders.find(c => Number(c.id) === Number(archiveId));
    if (item) openArchiveModal(item);
    return;
  }
  const restoreNum = e.target.getAttribute("data-restore-num");
  if (restoreNum) {
    restoreArchivedCylinderByNum(restoreNum);
    return;
  }
  const deleteId = e.target.getAttribute("data-delete-id");
  if (deleteId) {
    deleteCylinderById(deleteId);
  }
}

document.getElementById("cylinderTableBody").addEventListener("click", handleTableOrCardAction);
document.getElementById("mobileCardList").addEventListener("click", handleTableOrCardAction);

document.getElementById("refreshBtn").addEventListener("click", refreshData);
document.getElementById("exportBtn").addEventListener("click", exportCsv);

let searchDebounceTimer = null;
document.getElementById("searchInput").addEventListener("input", () => {
  clearTimeout(searchDebounceTimer);
  searchDebounceTimer = setTimeout(renderView, 160);
});
document.getElementById("includeArchiveToggle")?.addEventListener("change", renderView);
document.getElementById("ownershipFilter").addEventListener("change", renderView);
document.getElementById("locationFilter").addEventListener("change", renderView);
document.getElementById("gasFilter").addEventListener("change", renderView);
if (document.getElementById("purityFilter")) {
  document.getElementById("purityFilter").addEventListener("change", renderView);
}
document.getElementById("statusFilter").addEventListener("change", renderView);

document.getElementById("resetFiltersBtn").addEventListener("click", () => {
  document.getElementById("searchInput").value = "";
  document.getElementById("ownershipFilter").value = "";
  document.getElementById("locationFilter").value = "";
  document.getElementById("gasFilter").value = "";
  if (document.getElementById("purityFilter")) document.getElementById("purityFilter").value = "";
  document.getElementById("statusFilter").value = "";
  if (document.getElementById("includeArchiveToggle")) document.getElementById("includeArchiveToggle").checked = false;
  renderView();
});

refreshData();

/* Cetak Ringkasan Laporan Penjualan/Pembelian & Stok */
(function initReportPrintFeature() {
  const modal = document.getElementById("reportPrintModal");
  const openBtn = document.getElementById("btnOpenReportModal");
  const cancelBtn = document.getElementById("btnCancelReport");
  const printBtn = document.getElementById("btnExecutePrint");
  const startInput = document.getElementById("reportStartDate");
  const endInput = document.getElementById("reportEndDate");

  if (!modal || !openBtn) return;

  openBtn.addEventListener("click", () => {
    requireAuth(() => {
      const today = getTodayIso();
      startInput.value = today.slice(0, 8) + "01";
      endInput.value = today;
      modal.classList.add("open");
    });
  });

  cancelBtn.addEventListener("click", () => modal.classList.remove("open"));

  printBtn.addEventListener("click", async () => {
    const type = document.getElementById("reportType").value;
    const startStr = startInput.value;
    const endStr = endInput.value;

    if (!startStr || !endStr) {
      alert("Silakan pilih rentang tanggal terlebih dahulu.");
      return;
    }
    if (startStr > endStr) {
      alert("Tanggal awal tidak boleh lebih besar dari tanggal akhir.");
      return;
    }

    printBtn.disabled = true;
    printBtn.textContent = "Menyiapkan...";

    try {
      const apiUrl = getApiUrl();
      const sep = apiUrl.includes("?") ? "&" : "?";
      const res = await fetch(`${apiUrl}${sep}resource=logs&_ts=${Date.now()}`, { cache: "no-store" });
      const data = await res.json();

      const sales = (Array.isArray(data.sales) ? data.sales : [])
        .map(s => ({ ...s, _isoDate: normalizeDateToIso(s.tanggal, s.waktu_input) }))
        .filter(s => s._isoDate && s._isoDate >= startStr && s._isoDate <= endStr)
        .sort((a, b) => a._isoDate.localeCompare(b._isoDate) || getTxChronoKey(a).localeCompare(getTxChronoKey(b)));

      const purchases = (Array.isArray(data.purchases) ? data.purchases : [])
        .map(p => ({ ...p, _isoDate: normalizeDateToIso(p.tanggal, p.waktu_input) }))
        .filter(p => p._isoDate && p._isoDate >= startStr && p._isoDate <= endStr)
        .sort((a, b) => a._isoDate.localeCompare(b._isoDate) || getTxChronoKey(a).localeCompare(getTxChronoKey(b)));

      const fmtDate = (iso) => {
        const clean = normalizeDateToIso(iso);
        return clean ? clean.split("-").reverse().join("/") : (String(iso || "").trim() || "-");
      };

      // Bagian 1: Log Transaksi (Penjualan & Pembelian/Refill)
      const buildTransactionLogHtml = () => {
        const totalKeluar = sales.reduce((sum, s) => sum + (Number(s.qty_keluar) || 0), 0);
        const totalMasuk = sales.reduce((sum, s) => sum + (Number(s.qty_masuk) || 0), 0);
        const totalPurchaseQty = purchases.reduce((sum, p) => sum + (Number(p.qty_tabung) || 0), 0);

        const salesRowsHtml = sales.length
          ? sales.map((s, idx) => `
              <tr>
                <td class="center">${idx + 1}</td>
                <td style="white-space:nowrap;">${esc(fmtDate(s.tanggal))}</td>
                <td><strong>${esc(s.no_sj_inv || s.tx_id || "-")}</strong></td>
                <td><strong>${esc(s.nama_relasi || "-")}</strong></td>
                <td>${esc(s.tabung_keluar_isian || "-")}</td>
                <td class="right"><strong>${Number(s.qty_keluar) || 0}</strong></td>
                <td>${esc(s.tabung_masuk_kosongan || "-")}</td>
                <td class="right"><strong>${Number(s.qty_masuk) || 0}</strong></td>
                <td>${esc(s.catatan || "-")}</td>
              </tr>
            `).join("")
          : `<tr><td colspan="9" class="center">Tidak ada log pengiriman pada periode ini.</td></tr>`;

        const purchaseRowsHtml = purchases.length
          ? purchases.map((p, idx) => `
              <tr>
                <td class="center">${idx + 1}</td>
                <td style="white-space:nowrap;">${esc(fmtDate(p.tanggal))}</td>
                <td><strong>${esc(p.no_po_sj || p.tx_id || "-")}</strong></td>
                <td>${esc(p.jenis_transaksi || "-")}</td>
                <td><strong>${esc(p.supplier_stasiun || "-")}</strong></td>
                <td>${esc(p.daftar_tabung || "-")}</td>
                <td class="right"><strong>${Number(p.qty_tabung) || 0}</strong></td>
                <td>${esc(p.catatan || "-")}</td>
              </tr>
            `).join("")
          : `<tr><td colspan="8" class="center">Tidak ada log pengisian pada periode ini.</td></tr>`;

        return `
          <div class="section-banner">I. LOG TRANSAKSI PENGIRIMAN &amp; PENGISIAN</div>

          <h4 style="margin-bottom:4px;">1A. Log Transaksi Pengiriman (${sales.length} Transaksi)</h4>
          <table>
            <thead>
              <tr>
                <th style="width:28px;" class="center">No</th>
                <th style="width:74px;">Tanggal</th>
                <th style="width:105px;">No. SJ / Inv</th>
                <th>Relasi</th>
                <th>Tabung Keluar (Isian)</th>
                <th style="width:48px;" class="right">Keluar</th>
                <th>Tabung Masuk (Kosongan)</th>
                <th style="width:48px;" class="right">Masuk</th>
                <th>Catatan</th>
              </tr>
            </thead>
            <tbody>${salesRowsHtml}</tbody>
            <tfoot>
              <tr>
                <th colspan="5" class="right">TOTAL PENGIRIMAN</th>
                <th class="right">${totalKeluar}</th>
                <th class="right">TOTAL MASUK</th>
                <th class="right">${totalMasuk}</th>
                <th></th>
              </tr>
            </tfoot>
          </table>

          <h4 style="margin-top:18px;margin-bottom:4px;">1B. Log Transaksi Pengisian (${purchases.length} Transaksi)</h4>
          <table>
            <thead>
              <tr>
                <th style="width:28px;" class="center">No</th>
                <th style="width:74px;">Tanggal</th>
                <th style="width:105px;">No. PO / SJ</th>
                <th style="width:125px;">Jenis Transaksi</th>
                <th>Supplier / Stasiun</th>
                <th>Daftar Tabung</th>
                <th style="width:48px;" class="right">Qty</th>
                <th>Catatan</th>
              </tr>
            </thead>
            <tbody>${purchaseRowsHtml}</tbody>
            <tfoot>
              <tr>
                <th colspan="6" class="right">TOTAL PENGISIAN</th>
                <th class="right">${totalPurchaseQty}</th>
                <th></th>
              </tr>
            </tfoot>
          </table>
        `;
      };

      // Bagian 2: Ringkasan Stok Tabung
      const buildStockSummaryHtml = (sectionPrefix) => {
        const buildStockTableHtml = (cylList, emptyMsg) => {
          const byGas = {};
          cylList.forEach(c => {
            const gas = c.gas_type || "Lainnya";
            if (!byGas[gas]) {
              byGas[gas] = { gIsi: 0, gKosong: 0, relasi: 0, pengisian: 0, total: 0 };
            }
            byGas[gas].total++;
            const loc = String(c.location || "").toLowerCase();
            const st = String(c.status || "").toLowerCase();
            if (loc.includes("gudang")) {
              if (st === "isian") byGas[gas].gIsi++;
              else byGas[gas].gKosong++;
            } else if (loc.includes("relasi")) {
              byGas[gas].relasi++;
            } else if (loc.includes("pengisian")) {
              byGas[gas].pengisian++;
            }
          });

          let sumIsi = 0, sumKosong = 0, sumRelasi = 0, sumPengisian = 0, sumTotal = 0;
          const rows = Object.keys(byGas).sort().map((gas, idx) => {
            const g = byGas[gas];
            sumIsi += g.gIsi; sumKosong += g.gKosong;
            sumRelasi += g.relasi; sumPengisian += g.pengisian; sumTotal += g.total;
            return `
              <tr>
                <td class="center">${idx + 1}</td>
                <td><strong>${esc(gas)}</strong></td>
                <td class="right">${g.gIsi}</td>
                <td class="right">${g.gKosong}</td>
                <td class="right">${g.relasi}</td>
                <td class="right">${g.pengisian}</td>
                <td class="right"><strong>${g.total}</strong></td>
              </tr>
            `;
          }).join("");

          return `
            <table>
              <thead>
                <tr>
                  <th style="width:32px;" class="center">No</th>
                  <th>Jenis Gas</th>
                  <th class="right">Gudang (Isian)</th>
                  <th class="right">Gudang (Kosong)</th>
                  <th class="right">Di Relasi</th>
                  <th class="right">Di Pengisian</th>
                  <th class="right">Total Tabung</th>
                </tr>
              </thead>
              <tbody>${rows || `<tr><td colspan="7" class="center">${esc(emptyMsg)}</td></tr>`}</tbody>
              <tfoot>
                <tr>
                  <th colspan="2" class="right">SUBTOTAL</th>
                  <th class="right">${sumIsi}</th>
                  <th class="right">${sumKosong}</th>
                  <th class="right">${sumRelasi}</th>
                  <th class="right">${sumPengisian}</th>
                  <th class="right">${sumTotal}</th>
                </tr>
              </tfoot>
            </table>
          `;
        };

        const asetCyls = allCylinders.filter(c => normalizeOwnership(c.ownership) === "ASET");
        const relasiCyls = allCylinders.filter(c => normalizeOwnership(c.ownership) === "MILIK RELASI");
        const lpgFilled = Number(lpgData.stock.gudang_isian) || 0;
        const lpgEmpty = Number(lpgData.stock.gudang_kosong) || 0;
        const lpgLoan = Number(lpgData.stock.dipinjam_relasi) || 0;
        const lpgConsign = Number(lpgData.stock.titipan_pinjam_luar) || 0;
        const lpgNet = Math.max(0, (lpgFilled + lpgEmpty + lpgLoan) - lpgConsign);

        return `
          <div class="section-banner" style="margin-top:24px;">${sectionPrefix}. RINGKASAN STOK TABUNG TERKINI</div>
          <p style="font-size:11px;margin:4px 0 10px;">
            Total Tabung Bernomor Seri Terdaftar: <strong>${allCylinders.length} Tabung</strong> (${asetCyls.length} Aset Perusahaan &bull; ${relasiCyls.length} Milik Relasi)
          </p>

          <h4 style="margin-bottom:4px;">${sectionPrefix === "II" ? "2A" : "A"}. Stok Tabung ASET Perusahaan (${asetCyls.length} Tabung)</h4>
          ${buildStockTableHtml(asetCyls, "Belum ada data tabung ASET perusahaan.")}

          <h4 style="margin-top:16px;margin-bottom:4px;">${sectionPrefix === "II" ? "2B" : "B"}. Stok Tabung MILIK RELASI (${relasiCyls.length} Tabung)</h4>
          ${buildStockTableHtml(relasiCyls, "Belum ada data tabung MILIK RELASI.")}

          <h4 style="margin-top:16px;margin-bottom:4px;">${sectionPrefix === "II" ? "2C" : "C"}. Stok Tabung LPG 50 kg (Berbasis Kuantitas)</h4>
          <table>
            <thead>
              <tr>
                <th>Item</th>
                <th class="right">Gudang (Isian)</th>
                <th class="right">Gudang (Kosong)</th>
                <th class="right">Dipinjam Relasi</th>
                <th class="right">Pinjam Agen / Titipan</th>
                <th class="right">Total Aset Bersih</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td><strong>LPG 50 kg</strong></td>
                <td class="right">${lpgFilled}</td>
                <td class="right">${lpgEmpty}</td>
                <td class="right">${lpgLoan}</td>
                <td class="right">${lpgConsign}</td>
                <td class="right"><strong>${lpgNet}</strong></td>
              </tr>
            </tbody>
          </table>

          ${(() => {
            const isLpgSale = (s) => {
              const id = String(s.tx_id || "").toUpperCase();
              const outStr = String(s.tabung_keluar_isian || "").toLowerCase();
              const inStr = String(s.tabung_masuk_kosongan || "").toLowerCase();
              return id.startsWith("SL-LPG-") || outStr.includes("lpg") || inStr.includes("lpg");
            };
            const isLpgPurchase = (p) => {
              const id = String(p.tx_id || "").toUpperCase();
              const gasStr = String(p.jenis_gas || "").toLowerCase();
              const listStr = String(p.daftar_tabung || "").toLowerCase();
              return id.startsWith("PB-LPG-") || gasStr.includes("lpg") || listStr.includes("lpg");
            };

            const lpgSales = sales.filter(isLpgSale);
            const lpgPurchases = purchases.filter(isLpgPurchase);

            const lpgKirimQty = lpgSales.reduce((sum, s) => sum + (Number(s.qty_keluar) || 0), 0);
            const lpgTarikQty = lpgSales.reduce((sum, s) => sum + (Number(s.qty_masuk) || 0), 0);

            const lpgRefillTukarQty = lpgPurchases
              .filter(p => String(p.jenis_transaksi || "").toLowerCase().includes("tukar refill"))
              .reduce((sum, p) => sum + (Number(p.qty_tabung) || 0), 0);
            const lpgRefillKirimQty = lpgPurchases
              .filter(p => String(p.jenis_transaksi || "").toLowerCase() === "kirim refill")
              .reduce((sum, p) => sum + (Number(p.qty_tabung) || 0), 0);
            const lpgRefillTerimaQty = lpgPurchases
              .filter(p => String(p.jenis_transaksi || "").toLowerCase().includes("terima refill"))
              .reduce((sum, p) => sum + (Number(p.qty_tabung) || 0), 0);
            const lpgBeliBaruQty = lpgPurchases
              .filter(p => String(p.jenis_transaksi || "").toLowerCase().includes("beli tabung baru"))
              .reduce((sum, p) => sum + (Number(p.qty_tabung) || 0), 0);
            const lpgTotalRefillQty = lpgRefillTukarQty + lpgRefillKirimQty + lpgRefillTerimaQty;

            return `
              <h4 style="margin-top:12px;margin-bottom:4px;">${sectionPrefix === "II" ? "2C-1" : "C-1"}. Rekap Pengiriman &amp; Refill LPG 50 kg (${fmtDate(startStr)} s/d ${fmtDate(endStr)})</h4>
              <table>
                <thead>
                  <tr>
                    <th>Kategori Mutasi LPG 50 kg</th>
                    <th class="right" style="width:90px;">Jumlah Transaksi</th>
                    <th class="right" style="width:110px;">Total Tabung</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td><strong>Pengiriman Isian ke Relasi</strong></td>
                    <td class="right">${lpgSales.length}</td>
                    <td class="right"><strong>${lpgKirimQty}</strong></td>
                  </tr>
                  <tr>
                    <td>Penarikan Kosongan dari Relasi</td>
                    <td class="right">${lpgSales.filter(s => (Number(s.qty_masuk) || 0) > 0).length}</td>
                    <td class="right">${lpgTarikQty}</td>
                  </tr>
                  <tr>
                    <td><strong>Total Refill</strong></td>
                    <td class="right">${lpgPurchases.filter(p => String(p.jenis_transaksi || "").toLowerCase().includes("refill")).length}</td>
                    <td class="right"><strong>${lpgTotalRefillQty}</strong></td>
                  </tr>
                </tbody>
              </table>
            `;
          })()}

          ${(() => {
            const relasiMap = {};
            const addRelasiEntry = (relasiName, gasLabel, qty, noteDetail) => {
              const rName = String(relasiName || "").trim() || "Tanpa Nama Relasi";
              const gName = String(gasLabel || "").trim() || "Lainnya";
              const key = rName.toLowerCase() + "||" + gName.toLowerCase();
              if (!relasiMap[key]) {
                relasiMap[key] = {
                  relasi: rName,
                  gas: gName,
                  qty: 0,
                  details: []
                };
              }
              relasiMap[key].qty += qty;
              if (noteDetail) relasiMap[key].details.push(noteDetail);
            };

            // 1. Tabung bernomor seri yang sedang berada di Relasi saat laporan dibuat
            const serialAtRelasi = allCylinders.filter(c => {
              const loc = String(c.location || "").toLowerCase();
              return loc === "di relasi" || loc === "di pelanggan";
            });

            const serialGrouped = {};
            serialAtRelasi.forEach(c => {
              const rName = String(c.client_or_station || "").trim() || "Tanpa Nama Relasi";
              const gasBase = String(c.gas_type || "Lainnya").trim();
              const purityTag = String(c.purity || "").trim();
              const gasDisplay = purityTag ? `${gasBase} (${purityTag})` : gasBase;
              const k = rName.toLowerCase() + "||" + gasDisplay.toLowerCase();
              if (!serialGrouped[k]) {
                serialGrouped[k] = { relasi: rName, gas: gasDisplay, aset: 0, milikRelasi: 0, total: 0 };
              }
              serialGrouped[k].total++;
              if (normalizeOwnership(c.ownership) === "MILIK RELASI") {
                serialGrouped[k].milikRelasi++;
              } else {
                serialGrouped[k].aset++;
              }
            });

            Object.values(serialGrouped).forEach(g => {
              const parts = [];
              if (g.aset > 0) parts.push(`${g.aset} Aset`);
              if (g.milikRelasi > 0) parts.push(`${g.milikRelasi} Milik Relasi`);
              addRelasiEntry(g.relasi, g.gas, g.total, parts.join(", "));
            });

            // 2. Pinjaman tabung LPG 50 Kg yang sedang berada di Relasi saat laporan dibuat
            (Array.isArray(lpgData.loans) ? lpgData.loans : []).forEach(l => {
              const q = Number(l.qty_dipinjam) || 0;
              if (q > 0) {
                addRelasiEntry(l.nama_relasi, "LPG 50 Kg", q, "Pinjam Aset LPG");
              }
            });

            const relasiEntries = Object.values(relasiMap).sort((a, b) =>
              a.relasi.localeCompare(b.relasi, "id", { sensitivity: "base" }) ||
              a.gas.localeCompare(b.gas, "id", { sensitivity: "base" })
            );

            const totalDiRelasi = relasiEntries.reduce((sum, item) => sum + item.qty, 0);

            const relasiRowsHtml = relasiEntries.length
              ? relasiEntries.map((item, idx) => `
                  <tr>
                    <td class="center">${idx + 1}</td>
                    <td><strong>${esc(item.relasi)}</strong></td>
                    <td>${esc(item.gas)}</td>
                    <td class="right"><strong>${item.qty}</strong></td>
                    <td>${esc(item.details.join(" • ") || "-")}</td>
                  </tr>
                `).join("")
              : `<tr><td colspan="5" class="center">Tidak ada tabung yang sedang berada di relasi saat laporan dibuat.</td></tr>`;

            return `
              <h4 style="margin-top:16px;margin-bottom:4px;">${sectionPrefix === "II" ? "2D" : "D"}. Rincian Jumlah Tabung di Relasi Saat Laporan Dibuat (${totalDiRelasi} Tabung)</h4>
              <table>
                <thead>
                  <tr>
                    <th style="width:32px;" class="center">No</th>
                    <th>Nama Relasi</th>
                    <th>Jenis Gas</th>
                    <th style="width:85px;" class="right">Jumlah Tabung</th>
                    <th>Keterangan Kepemilikan</th>
                  </tr>
                </thead>
                <tbody>${relasiRowsHtml}</tbody>
                <tfoot>
                  <tr>
                    <th colspan="3" class="right">TOTAL TABUNG DI RELASI</th>
                    <th class="right">${totalDiRelasi}</th>
                    <th></th>
                  </tr>
                </tfoot>
              </table>
            `;
          })()}
        `;
      };

      let title = "";
      let bodyHtml = "";

      if (type === "transaksi") {
        title = "LAPORAN LOG TRANSAKSI PENGIRIMAN & PENGISIAN";
        bodyHtml = buildTransactionLogHtml();
      } else if (type === "stok") {
        title = "RINGKASAN LAPORAN STOK TABUNG";
        bodyHtml = buildStockSummaryHtml("I");
      } else {
        title = "LAPORAN LOG TRANSAKSI & RINGKASAN STOK TABUNG";
        bodyHtml = buildTransactionLogHtml() + buildStockSummaryHtml("II");
      }

      const printWin = window.open("", "_blank", "width=1024,height=760");
      printWin.document.write(`
        <!DOCTYPE html>
        <html lang="id">
        <head>
          <meta charset="UTF-8" />
          <title>${title}</title>
          <style>
            body { font-family: Arial, sans-serif; color: #111; margin: 20px; font-size: 11.5px; }
            .kop { border-bottom: 2px solid #000; padding-bottom: 8px; margin-bottom: 14px; }
            .kop h1 { margin: 0; font-size: 17px; }
            .kop p { margin: 2px 0 0; font-size: 11.5px; color: #444; }
            .title { text-align: center; font-size: 14.5px; font-weight: bold; text-decoration: underline; margin-bottom: 4px; }
            .period { text-align: center; font-size: 11.5px; margin-bottom: 16px; }
            .section-banner { background: #0f172a; color: #fff; font-weight: bold; font-size: 12px; padding: 6px 10px; letter-spacing: 0.3px; margin-bottom: 10px; }
            h4 { margin: 10px 0 4px; font-size: 12px; }
            table { width: 100%; border-collapse: collapse; margin-top: 4px; page-break-inside: auto; }
            tr { page-break-inside: avoid; page-break-after: auto; }
            thead { display: table-header-group; }
            tfoot { display: table-footer-group; }
            th, td { border: 1px solid #333; padding: 5px 7px; vertical-align: top; }
            th { background: #f1f5f9; font-size: 11px; }
            tfoot th { background: #e2e8f0; }
            .center { text-align: center; }
            .right { text-align: right; }
            .signs { margin-top: 38px; display: flex; justify-content: space-between; page-break-inside: avoid; }
            .sign-box { width: 220px; text-align: center; }
            .sign-gap { height: 64px; }
            .sign-line { border-bottom: 1px solid #0f172a; width: 100%; height: 1px; margin: 0 auto; }
            @media print {
              @page { size: A4 portrait; margin: 12mm; }
              body { margin: 0; }
              .section-banner { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
              th, tfoot th { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
            }
          </style>
        </head>
        <body>
          <div class="kop">
            <h1>PT ENERGI INDOGAS NUSANTARA</h1>
            <p>Laporan Operasional &amp; Manajemen Aset Tabung Gas Industri</p>
          </div>
          <div class="title">${title}</div>
          <div class="period">Periode Transaksi: <strong>${fmtDate(startStr)}</strong> s/d <strong>${fmtDate(endStr)}</strong></div>
          ${bodyHtml}
          <div class="signs">
            <div class="sign-box"><div>Dibuat Oleh,</div><div class="sign-gap"></div><div class="sign-line"></div></div>
            <div class="sign-box"><div>Mengetahui,</div><div class="sign-gap"></div><div class="sign-line"></div></div>
          </div>
          <script>window.onload = function() { window.print(); };<\/script>
        </body>
        </html>
      `);
      printWin.document.close();
      modal.classList.remove("open");
    } catch (err) {
      alert("Gagal memuat data laporan: " + err.message);
    } finally {
      printBtn.disabled = false;
      printBtn.textContent = "Print Ringkasan";
    }
  });
})();

/* Modal Daftar Pinjaman Relasi LPG 50 kg & Pengaturan Stok Awal */
(function initLpgModals() {
  const loansBtn = document.getElementById("lpgLoansBtn");
  const loansModal = document.getElementById("lpgLoansModal");
  const loansCloseBtn = document.getElementById("lpgLoansCloseBtn");

  const adjustBtn = document.getElementById("lpgAdjustBtn");
  const adjustModal = document.getElementById("lpgAdjustModal");
  const adjustCancelBtn = document.getElementById("lpgAdjustCancelBtn");
  const adjustForm = document.getElementById("lpgAdjustForm");

  loansBtn?.addEventListener("click", () => {
    const loans = lpgData.loans || [];
    const tbody = document.getElementById("lpgLoansBody");
    tbody.innerHTML = loans.length
      ? loans.map(l => `
          <tr>
            <td><strong>${esc(l.nama_relasi)}</strong></td>
            <td style="text-align:right;"><span class="badge status-kosongan">${esc(l.qty_dipinjam)} Tabung</span></td>
            <td class="audit-time">${esc(l.updated_at || "-")}</td>
          </tr>
        `).join("")
      : `<tr><td colspan="3" style="text-align:center;color:#64748b;">Tidak ada relasi yang meminjam tabung LPG 50 kg.</td></tr>`;
    loansModal.classList.add("open");
  });

  loansCloseBtn?.addEventListener("click", () => loansModal.classList.remove("open"));

  adjustBtn?.addEventListener("click", () => {
    requireAuth(() => {
      const st = lpgData.stock || {};
      document.getElementById("adjLpgFilled").value = Number(st.gudang_isian) || 0;
      document.getElementById("adjLpgEmpty").value = Number(st.gudang_kosong) || 0;
      document.getElementById("adjLpgLoan").value = Number(st.dipinjam_relasi) || 0;
      if (document.getElementById("adjLpgConsign")) {
        document.getElementById("adjLpgConsign").value = Number(st.titipan_pinjam_luar) || 0;
      }
      adjustModal.classList.add("open");
    });
  });

  adjustCancelBtn?.addEventListener("click", () => adjustModal.classList.remove("open"));

  adjustForm?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const saveBtn = document.getElementById("saveLpgAdjustBtn");
    saveBtn.disabled = true;
    saveBtn.textContent = "Menyimpan...";
    try {
      const res = await postToSheet({
        action: "adjust_lpg_stock",
        stock: {
          gudang_isian: Number(document.getElementById("adjLpgFilled").value) || 0,
          gudang_kosong: Number(document.getElementById("adjLpgEmpty").value) || 0,
          dipinjam_relasi: Number(document.getElementById("adjLpgLoan").value) || 0,
          titipan_pinjam_luar: Number(document.getElementById("adjLpgConsign")?.value) || 0
        }
      });
      if (res.unauthorized) {
        signOutSession();
        return;
      }
      if (res.error) {
        alert("Gagal menyimpan stok LPG: " + res.error);
        return;
      }
      adjustModal.classList.remove("open");
      await refreshData();
      showToast("Stok LPG 50 kg berhasil diperbarui.");
    } catch (err) {
      alert("Kesalahan: " + err.message);
    } finally {
      saveBtn.disabled = false;
      saveBtn.textContent = "Simpan Stok LPG";
    }
  });
})();

/* Pengiriman Pending 2 Tahap (Daftar Berjalan & Konfirmasi Selesai di Lokasi Relasi) */
(function initPendingDeliveryModals() {
  const openListBtn = document.getElementById("openPendingListBtn");
  const listModal = document.getElementById("pendingListModal");
  const listCloseBtn = document.getElementById("pendingListCloseBtn");
  const listContainer = document.getElementById("pendingListContainer");

  const compModal = document.getElementById("completePendingModal");
  const compForm = document.getElementById("completePendingForm");
  const compCancelBtn = document.getElementById("completePendingCancelBtn");
  const compDestSelect = document.getElementById("completeIncomingDest");
  const compLpgInInput = document.getElementById("completeLpgInQty");

  function syncCompleteDestVisibility() {
    const isDirect = compDestSelect.value === "Di Pengisian";
    const dGroup = document.getElementById("completeDestGroup");
    const sGroup = document.getElementById("completeStationGroup");
    if (isDirect) {
      sGroup.style.display = "flex";
      dGroup.classList.remove("full");
    } else {
      sGroup.style.display = "none";
      dGroup.classList.add("full");
    }
  }

  function updateCompleteLpgPreview() {
    const outQty = Number(document.getElementById("completePendingQtyOut").value) || 0;
    const inQty = Math.max(0, parseInt(compLpgInInput.value, 10) || 0);
    const diff = outQty - inQty;
    const prevEl = document.getElementById("completeLpgLoanPreview");
    if (diff > 0) {
      prevEl.textContent = `Relasi PINJAM tabung LPG 50 kg sebanyak +${diff} tabung (kirim ${outQty}, tarik kosong ${inQty}).`;
    } else if (diff < 0) {
      prevEl.textContent = `Relasi MENGEMBALIKAN pinjaman LPG 50 kg sebanyak ${Math.abs(diff)} tabung (kirim ${outQty}, tarik kosong ${inQty}).`;
    } else {
      prevEl.textContent = "Tukar tabung 1:1 (tidak ada perubahan saldo pinjaman relasi).";
    }
  }

  const refillCompModal = document.getElementById("completeRefillPendingModal");
  const refillCompForm = document.getElementById("completeRefillPendingForm");
  const refillCompCancelBtn = document.getElementById("completeRefillPendingCancelBtn");

  function openCompleteRefillModal(pendingId) {
    const task = pendingDeliveries.find(p => p.pending_id === pendingId);
    if (!task) return;
    const isLpg = task.mode === "lpg";
    const isRefillReturn = task.source_type === "refill_return";
    document.getElementById("completeRefillPendingId").value = task.pending_id;
    document.getElementById("completeRefillPendingSourceType").value = task.source_type || "refill_out";
    document.getElementById("completeRefillPendingDate").value = getTodayIso();
    document.getElementById("completeRefillPendingDocNo").value = task.no_sj_inv || "";
    document.getElementById("completeRefillPendingNotes").value = "";
    document.getElementById("completeRefillPendingError").style.display = "none";

    const titleEl = document.getElementById("completeRefillPendingTitle");
    const dateLbl = document.getElementById("completeRefillPendingDateLabel");
    const notesLbl = document.getElementById("completeRefillPendingNotesLabel");
    const notesInput = document.getElementById("completeRefillPendingNotes");
    const submitBtn = document.getElementById("saveCompleteRefillPendingBtn");

    if (isRefillReturn) {
      if (titleEl) titleEl.textContent = "Tahap 2: Konfirmasi Terima Refill Sampai di Gudang";
      if (dateLbl) dateLbl.textContent = "Tanggal Tiba di Gudang *";
      if (notesLbl) notesLbl.textContent = "Catatan Tiba di Gudang";
      if (notesInput) notesInput.placeholder = "cth. Tabung isian sudah tiba dan diturunkan di gudang";
      if (submitBtn) submitBtn.textContent = "Sampai di Gudang (→ Isian Di Gudang)";
    } else {
      if (titleEl) titleEl.textContent = "Tahap 2: Konfirmasi Sampai di Pengisian";
      if (dateLbl) dateLbl.textContent = "Tanggal Tiba di Pengisian *";
      if (notesLbl) notesLbl.textContent = "Catatan Tiba di Pengisian";
      if (notesInput) notesInput.placeholder = "cth. Tabung kosongan sudah diterima di stasiun pengisian";
      if (submitBtn) submitBtn.textContent = "Sampai di Pengisian (→ Di Pengisian)";
    }

    const detailOut = isLpg
      ? `LPG 50 kg sebanyak <strong>${task.qty_keluar} tabung</strong>`
      : `${task.qty_keluar} tabung (${(task.outgoing || []).map(i => esc(i.cylinder_number)).join(", ")})`;

    const stageSummaryLabel = isRefillReturn
      ? "Tabung Dalam Perjalanan ke Gudang (Tahap 1):"
      : "Tabung Dikirim Refill (Tahap 1):";

    document.getElementById("completeRefillPendingInfo").innerHTML =
      `<strong>Stasiun Pengisian:</strong> ${esc(task.supplier_stasiun || task.nama_relasi)} &bull; <strong>ID:</strong> ${esc(task.pending_id)}<br/>` +
      `<strong>${stageSummaryLabel}</strong> ${detailOut}`;

    refillCompModal?.classList.add("open");
  }

  refillCompCancelBtn?.addEventListener("click", () => refillCompModal?.classList.remove("open"));

  refillCompForm?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const errEl = document.getElementById("completeRefillPendingError");
    const saveBtn = document.getElementById("saveCompleteRefillPendingBtn");
    const sourceType = document.getElementById("completeRefillPendingSourceType").value;
    const isRefillReturn = sourceType === "refill_return";
    errEl.style.display = "none";

    saveBtn.disabled = true;
    saveBtn.textContent = isRefillReturn ? "Menyimpan Tiba di Gudang..." : "Menyelesaikan Refill...";
    try {
      const res = await postToSheet({
        action: "complete_pending_delivery",
        pending_id: document.getElementById("completeRefillPendingId").value,
        tanggal: document.getElementById("completeRefillPendingDate").value,
        no_sj_inv: document.getElementById("completeRefillPendingDocNo").value.trim(),
        catatan: document.getElementById("completeRefillPendingNotes").value.trim()
      });

      if (res.unauthorized) { signOutSession(); return; }
      if (res.error) {
        errEl.textContent = res.error;
        errEl.style.display = "block";
        return;
      }

      refillCompModal?.classList.remove("open");
      await refreshData();
      renderPendingCards();
      if (!pendingDeliveries.length) listModal.classList.remove("open");
      if (isRefillReturn) {
        showToast(`Konfirmasi tiba di gudang berhasil (${res.qty_masuk} tabung Isian Di Gudang) & tercatat di Log Pengisian.`);
      } else {
        showToast(`Konfirmasi tiba di pengisian berhasil (${res.qty_keluar} tabung di stasiun pengisian) & tercatat di Log Pengisian.`);
      }
    } catch (err) {
      errEl.textContent = "Gagal konfirmasi tahap 2: " + err.message;
      errEl.style.display = "block";
    } finally {
      saveBtn.disabled = false;
      saveBtn.textContent = isRefillReturn
        ? "Sampai di Gudang (→ Isian Di Gudang)"
        : "Sampai di Pengisian (→ Di Pengisian)";
    }
  });

  function renderPendingCards() {
    if (!pendingDeliveries.length) {
      listContainer.innerHTML = `<div class="history-empty">Tidak ada transaksi berjalan (pending) saat ini.</div>`;
      return;
    }
    listContainer.innerHTML = pendingDeliveries.map(p => {
      const isLpg = p.mode === "lpg";
      const isRefillOut = p.source_type === "refill_out";
      const isRefillReturn = p.source_type === "refill_return";
      const itemsText = isLpg
        ? `<strong>LPG 50 kg:</strong> ${esc(p.qty_keluar)} tabung ${isRefillOut ? "dikirim refill" : (isRefillReturn ? "isian dalam perjalanan ke gudang" : "isian keluar")}`
        : `<strong>${esc(p.qty_keluar)} Tabung:</strong> ${(p.outgoing || []).map(i => esc(i.cylinder_number)).join(", ")}`;

      const jualPutusBadge = p.is_jual_putus
        ? `<span class="badge loc-Diarsipkan" style="margin-left:4px;">Jual Putus (Auto Arsip)</span>`
        : "";
      const badgeHtml = (isRefillOut
        ? `<span class="badge loc-Di-Pengisian" style="margin-left:4px;">Kirim Refill Pending</span>`
        : (isRefillReturn
            ? `<span class="badge loc-Di-Gudang" style="margin-left:4px;">Terima Refill di Jalan (Pengisian &rarr; Gudang)</span>`
            : (p.source_type === "refill_direct"
                ? `<span class="badge loc-Di-Pengisian" style="margin-left:4px;">Langsung dari Refill${p.supplier_stasiun ? `: ${esc(p.supplier_stasiun)}` : ""}</span>`
                : ""))) + jualPutusBadge;

      const completeBtnHtml = isRefillOut
        ? `<button type="button" class="btn btn-tx-purchase btn-sm" data-complete-refill-pending="${esc(p.pending_id)}">Sampai di Pengisian</button>`
        : (isRefillReturn
            ? `<button type="button" class="btn btn-tx-purchase btn-sm" data-complete-refill-pending="${esc(p.pending_id)}">Sampai di Gudang</button>`
            : `<button type="button" class="btn btn-tx-sales btn-sm" data-complete-pending="${esc(p.pending_id)}">Selesaikan</button>`);

      const cancelLabel = isRefillOut
        ? "Batal & Kembali ke Gudang"
        : (isRefillReturn ? "Batal (Tetap di Pengisian)" : "Batalkan");

      const titleDisplay = isRefillOut
        ? (p.supplier_stasiun || p.nama_relasi)
        : (isRefillReturn ? `${p.supplier_stasiun || p.nama_relasi} → Gudang` : p.nama_relasi);

      return `
        <div class="pending-card">
          <div class="pending-card-info">
            <div class="pending-card-title">${esc(titleDisplay)} ${badgeHtml} ${p.no_sj_inv ? `• <span style="color:#2563eb;">${esc(p.no_sj_inv)}</span>` : ""}</div>
            <div class="pending-card-meta">Tgl Berangkat: ${esc(p.tanggal)} • Dibuat oleh ${esc(p.dibuat_oleh || "-")} (${esc(p.waktu_buat || "")})</div>
            <div class="pending-card-items">${itemsText}</div>
            ${p.catatan ? `<div class="note-subtext" style="margin-top:4px;">Catatan: ${esc(p.catatan)}</div>` : ""}
          </div>
          <div class="pending-card-actions">
            ${completeBtnHtml}
            <button type="button" class="btn btn-outline btn-sm" data-cancel-pending="${esc(p.pending_id)}">${cancelLabel}</button>
          </div>
        </div>
      `;
    }).join("");
  }

  function openCompleteModal(pendingId) {
    const task = pendingDeliveries.find(p => p.pending_id === pendingId);
    if (!task) return;
    const isLpg = task.mode === "lpg";

    document.getElementById("completePendingId").value = task.pending_id;
    document.getElementById("completePendingMode").value = task.mode;
    document.getElementById("completePendingQtyOut").value = task.qty_keluar;
    document.getElementById("completePendingDate").value = getTodayIso();
    document.getElementById("completePendingDocNo").value = task.no_sj_inv || "";
    document.getElementById("completePendingNotes").value = "";
    document.getElementById("completePendingError").style.display = "none";
    compDestSelect.value = "Di Gudang";
    document.getElementById("completeIncomingStation").value = "";
    syncCompleteDestVisibility();

    const detailOut = isLpg
      ? `LPG 50 kg sebanyak <strong>${task.qty_keluar} tabung</strong>`
      : `${task.qty_keluar} tabung (${(task.outgoing || []).map(i => esc(i.cylinder_number)).join(", ")})`;

    const jpInfoLine = task.is_jual_putus
      ? `<br/><span style="color:#92400e;font-weight:700;">Mode Jual Putus: Tabung keluar otomatis dipindahkan ke arsip (MILIK RELASI) setelah selesai.</span>`
      : "";
    document.getElementById("completePendingInfo").innerHTML =
      `<strong>Relasi:</strong> ${esc(task.nama_relasi)} &bull; <strong>ID:</strong> ${esc(task.pending_id)}<br/>` +
      `<strong>Barang Keluar (Tahap 1):</strong> ${detailOut}${jpInfoLine}`;

    completeInList = [];
    renderAllTxChipLists();
    populateTransactionDatalists();

    if (isLpg) {
      document.getElementById("completeSerialInPane").style.display = "none";
      document.getElementById("completeLpgInPane").style.display = "block";
      document.getElementById("completeLpgOutBadge").textContent = task.qty_keluar;
      compLpgInInput.value = String(task.qty_keluar);
      updateCompleteLpgPreview();
    } else {
      document.getElementById("completeSerialInPane").style.display = "block";
      document.getElementById("completeLpgInPane").style.display = "none";
    }

    compModal.classList.add("open");
  }

  openListBtn?.addEventListener("click", () => {
    renderPendingCards();
    listModal.classList.add("open");
  });

  listCloseBtn?.addEventListener("click", () => listModal.classList.remove("open"));
  compCancelBtn?.addEventListener("click", () => compModal.classList.remove("open"));
  compDestSelect?.addEventListener("change", syncCompleteDestVisibility);
  compLpgInInput?.addEventListener("input", updateCompleteLpgPreview);

  document.getElementById("completeInAddBtn")?.addEventListener("click", () => {
    const input = document.getElementById("completeInInput");
    if (addCylinderToTxList(input.value, "completeIn")) input.value = "";
  });

  document.getElementById("completeInInput")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      if (addCylinderToTxList(e.target.value, "completeIn")) e.target.value = "";
    }
  });

  listContainer?.addEventListener("click", async (e) => {
    const compRefillId = e.target.getAttribute("data-complete-refill-pending");
    if (compRefillId) {
      requireAuth(() => openCompleteRefillModal(compRefillId));
      return;
    }
    const compId = e.target.getAttribute("data-complete-pending");
    if (compId) {
      requireAuth(() => openCompleteModal(compId));
      return;
    }
    const cancelId = e.target.getAttribute("data-cancel-pending");
    if (cancelId) {
      requireAuth(async () => {
        if (!confirm("Batalkan pengiriman pending ini dan kembalikan stok tabung ke gudang?")) return;
        e.target.disabled = true;
        e.target.textContent = "Membatalkan...";
        try {
          const res = await postToSheet({ action: "cancel_pending_delivery", pending_id: cancelId });
          if (res.unauthorized) { signOutSession(); return; }
          if (res.error) { alert(res.error); return; }
          await refreshData();
          renderPendingCards();
          showToast("Pengiriman pending dibatalkan dan stok dikembalikan ke gudang.");
        } catch (err) {
          alert("Gagal membatalkan: " + err.message);
        }
      });
    }
  });

  compForm?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const errEl = document.getElementById("completePendingError");
    const saveBtn = document.getElementById("saveCompletePendingBtn");
    errEl.style.display = "none";

    const pendingId = document.getElementById("completePendingId").value;
    const mode = document.getElementById("completePendingMode").value;
    const dest = compDestSelect.value;
    const station = document.getElementById("completeIncomingStation").value.trim();
    const qtyInLpg = Math.max(0, parseInt(compLpgInInput.value, 10) || 0);

    const hasIncoming = mode === "lpg" ? qtyInLpg > 0 : completeInList.length > 0;
    if (hasIncoming && dest === "Di Pengisian" && !station) {
      errEl.textContent = "Nama stasiun refill / agen tujuan wajib diisi.";
      errEl.style.display = "block";
      return;
    }

    saveBtn.disabled = true;
    saveBtn.textContent = "Menyelesaikan...";
    try {
      const res = await postToSheet({
        action: "complete_pending_delivery",
        pending_id: pendingId,
        tanggal: document.getElementById("completePendingDate").value,
        no_sj_inv: document.getElementById("completePendingDocNo").value.trim(),
        incoming_dest: dest,
        incoming_station: station,
        qty_masuk: qtyInLpg,
        incoming: completeInList,
        catatan: document.getElementById("completePendingNotes").value.trim()
      });

      if (res.unauthorized) { signOutSession(); return; }
      if (res.error) {
        errEl.textContent = res.error;
        errEl.style.display = "block";
        return;
      }

      compModal.classList.remove("open");
      await refreshData();
      renderPendingCards();
      if (!pendingDeliveries.length) listModal.classList.remove("open");
      const archDoneInfo = res.archived_count ? ` • ${res.archived_count} tabung otomatis masuk arsip (Jual Putus)` : "";
      showToast(`Pengiriman selesai (${res.qty_keluar} keluar, ${res.qty_masuk} masuk)${archDoneInfo} & tercatat di Log Pengiriman.`);
    } catch (err) {
      errEl.textContent = "Gagal menyelesaikan pengiriman: " + err.message;
      errEl.style.display = "block";
    } finally {
      saveBtn.disabled = false;
      saveBtn.textContent = "Selesaikan & Masuk Log Pengiriman";
    }
  });
})();

/* Modal Pinjam Agen & Titipan Relasi LPG 50 kg */
(function initLpgConsignmentModal() {
  const openBtn = document.getElementById("lpgConsignBtn");
  const modal = document.getElementById("lpgConsignModal");
  const closeBtn = document.getElementById("lpgConsignCloseBtn");
  const form = document.getElementById("lpgConsignForm");
  const partyInput = document.getElementById("consignPartyName");
  const saveBtn = document.getElementById("saveConsignBtn");

  function validateConsignBtn() {
    if (!saveBtn) return;
    saveBtn.disabled = !(partyInput?.value || "").trim();
  }

  function renderConsignTable() {
    const list = lpgData.consignments || [];
    const tbody = document.getElementById("lpgConsignBody");
    if (!tbody) return;
    tbody.innerHTML = list.length
      ? list.map(c => `
          <tr>
            <td><strong>${esc(c.nama_pihak)}</strong></td>
            <td><span class="badge ${c.jenis === "Pinjam dari Agen" ? "loc-Di-Pengisian" : "own-relasi"}">${esc(c.jenis)}</span></td>
            <td style="text-align:right;"><strong>${esc(c.qty)} Tabung</strong></td>
            <td class="audit-cell">${esc(c.catatan || "-")}<div class="audit-time">${esc(c.updated_at || "")}</div></td>
          </tr>
        `).join("")
      : `<tr><td colspan="4" style="text-align:center;color:#64748b;">Belum ada tabung pinjaman dari agen maupun titipan relasi.</td></tr>`;
  }

  openBtn?.addEventListener("click", () => {
    renderConsignTable();
    const wrap = document.getElementById("lpgConsignFormWrap");
    if (wrap) wrap.style.display = isAuthorized() ? "block" : "none";
    if (form) {
      form.reset();
      document.getElementById("consignDate").value = getTodayIso();
      document.getElementById("consignQty").value = "1";
    }
    document.getElementById("lpgConsignError").style.display = "none";
    validateConsignBtn();
    modal.classList.add("open");
  });

  closeBtn?.addEventListener("click", () => modal.classList.remove("open"));
  partyInput?.addEventListener("input", validateConsignBtn);
  partyInput?.addEventListener("change", validateConsignBtn);

  form?.addEventListener("submit", async (e) => {
    e.preventDefault();
    requireAuth(async () => {
      const errEl = document.getElementById("lpgConsignError");
      errEl.style.display = "none";

      const party = partyInput.value.trim();
      const qty = Math.max(0, parseInt(document.getElementById("consignQty").value, 10) || 0);
      if (!party || qty <= 0) {
        errEl.textContent = "Nama agen/relasi dan jumlah tabung wajib diisi.";
        errEl.style.display = "block";
        return;
      }

      saveBtn.disabled = true;
      saveBtn.textContent = "Menyimpan...";
      try {
        const res = await postToSheet({
          action: "record_lpg_consignment",
          transaction: {
            sub_type: document.getElementById("consignSubType").value,
            nama_pihak: party,
            qty: qty,
            kondisi: document.getElementById("consignCond").value,
            tanggal: document.getElementById("consignDate").value,
            no_doc: document.getElementById("consignDocNo").value.trim(),
            catatan: document.getElementById("consignNotes").value.trim()
          }
        });
        if (res.unauthorized) { signOutSession(); return; }
        if (res.error) {
          errEl.textContent = res.error;
          errEl.style.display = "block";
          return;
        }
        form.reset();
        document.getElementById("consignDate").value = getTodayIso();
        document.getElementById("consignQty").value = "1";
        await refreshData();
        renderConsignTable();
        showToast("Mutasi pinjam agen / titipan LPG 50 kg berhasil dicatat.");
      } catch (err) {
        errEl.textContent = "Gagal menyimpan mutasi: " + err.message;
        errEl.style.display = "block";
      } finally {
        saveBtn.textContent = "Simpan Mutasi";
        validateConsignBtn();
      }
    });
  });
})();

/* Laporan Harian WhatsApp (Teks Siap Kirim untuk Tanggal Berjalan) */
(function initWhatsappDailyReport() {
  const openBtn = document.getElementById("btnWaDailyReport");
  const modal = document.getElementById("waReportModal");
  const dateInput = document.getElementById("waReportDate");
  const refreshTextBtn = document.getElementById("waRefreshTextBtn");
  const textArea = document.getElementById("waReportText");
  const closeBtn = document.getElementById("waReportCloseBtn");
  const copyBtn = document.getElementById("waCopyTextBtn");
  const shareBtn = document.getElementById("waShareOpenBtn");

  if (!openBtn || !modal) return;

  function formatIndoDate(isoStr) {
    if (!isoStr || isoStr.length < 10) return isoStr || "-";
    const months = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"];
    const [y, m, d] = isoStr.slice(0, 10).split("-");
    const mIdx = Math.max(0, Math.min(11, parseInt(m, 10) - 1));
    return `${parseInt(d, 10)} ${months[mIdx]} ${y}`;
  }

  async function buildWhatsappReportText(targetDate) {
    textArea.value = "Memuat data transaksi & stok hari ini...";
    try {
      const apiUrl = getApiUrl();
      const sep = apiUrl.includes("?") ? "&" : "?";
      const res = await fetch(`${apiUrl}${sep}resource=logs&_ts=${Date.now()}`, { cache: "no-store" });
      const data = await res.json();

      const todaySales = (Array.isArray(data.sales) ? data.sales : []).filter(s =>
        normalizeDateToIso(s.tanggal, s.waktu_input) === targetDate
      );
      const todayPurchases = (Array.isArray(data.purchases) ? data.purchases : []).filter(p =>
        normalizeDateToIso(p.tanggal, p.waktu_input) === targetDate
      );

      function extractGasLabel(outStr, inStr) {
        const raw = (outStr && outStr !== "-") ? String(outStr) : String(inStr || "");
        if (!raw || raw === "-") return "-";
        if (raw.startsWith("LPG 50 kg")) return "LPG 50 kg";
        const matches = [...raw.matchAll(/\(([^()]+(?:\([^()]*\))?[^()]*)\)/g)].map(m => m[1].trim());
        const unique = Array.from(new Set(matches.filter(Boolean)));
        return unique.length ? unique.join(", ") : "-";
      }

      // 1. Ringkasan Penjualan / Pengiriman Hari Ini (tanpa baris total)
      const salesLines = todaySales.length
        ? todaySales.map((s, idx) => {
            const gasLabel = extractGasLabel(s.tabung_keluar_isian, s.tabung_masuk_kosongan);
            return `${idx + 1}. *${s.nama_relasi}* *${gasLabel}* *${s.qty_keluar || 0}* - Kosongan: *${s.qty_masuk || 0}*`;
          }).join("\n")
        : "- Belum ada transaksi pengiriman selesai hari ini";

      // 2. Ringkasan Pembelian / Refill Hari Ini
      const purchaseLines = todayPurchases.length
        ? todayPurchases.map((p, idx) => {
            return `${idx + 1}. *${p.supplier_stasiun}* *${p.jenis_gas || "-"}* *${p.qty_tabung || 0}* (${p.jenis_transaksi || "-"})`;
          }).join("\n")
        : "- Belum ada transaksi pengisian/refill hari ini";

      // Posisi Stok Akhir LPG 50 kg di Gudang
      const stLpg = lpgData.stock || {};
      const lpgFilled = Number(stLpg.gudang_isian) || 0;
      const lpgEmpty = Number(stLpg.gudang_kosong) || 0;

      const report = [
        `*LAPORAN HARIAN OPERASIONAL TABUNG*`,
        `*PT ENERGI INDOGAS NUSANTARA*`,
        `Tanggal: *${formatIndoDate(targetDate)}*`,
        ``,
        `*1. PENGIRIMAN HARI INI*`,
        salesLines,
        ``,
        `*2. PENGISIAN / REFILL HARI INI*`,
        purchaseLines,
        ``,
        `*STOK AKHIR LPG 50 KG DI GUDANG: ${lpgFilled + lpgEmpty} TBG (Isian: ${lpgFilled} | Kosong: ${lpgEmpty})*`      ].join("\n");

      textArea.value = report;
    } catch (err) {
      textArea.value = "Gagal memuat laporan harian: " + err.message;
    }
  }

  openBtn.addEventListener("click", () => {
    requireAuth(() => {
      const today = getTodayIso();
      dateInput.value = today;
      modal.classList.add("open");
      buildWhatsappReportText(today);
    });
  });

  dateInput?.addEventListener("change", () => {
    if (dateInput.value) buildWhatsappReportText(dateInput.value);
  });

  refreshTextBtn?.addEventListener("click", () => {
    buildWhatsappReportText(dateInput.value || getTodayIso());
  });

  closeBtn?.addEventListener("click", () => modal.classList.remove("open"));

  copyBtn?.addEventListener("click", async () => {
    const txt = textArea.value;
    if (!txt) return;
    try {
      await navigator.clipboard.writeText(txt);
      showToast("Teks laporan berhasil disalin ke clipboard.");
    } catch (e) {
      textArea.select();
      document.execCommand("copy");
      showToast("Teks laporan disalin.");
    }
  });

  shareBtn?.addEventListener("click", () => {
    const txt = textArea.value.trim();
    if (!txt) return;
    const waUrl = `https://api.whatsapp.com/send?text=${encodeURIComponent(txt)}`;
    window.open(waUrl, "_blank", "noopener,noreferrer");
  });
})();


const onSalesClientChanged = () => {
  populateTransactionDatalists();
  if (typeof validateSalesSubmitState === "function") validateSalesSubmitState();
};
document.getElementById("salesClient")?.addEventListener("input", onSalesClientChanged);
document.getElementById("salesClient")?.addEventListener("change", onSalesClientChanged);

document.getElementById("salesClientQuickPills")?.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-pick-sales-client]");
  if (!btn) return;
  const clientName = btn.getAttribute("data-pick-sales-client") || "";
  const clientInput = document.getElementById("salesClient");
  if (clientInput) {
    clientInput.value = clientName;
    onSalesClientChanged();
  }
});

document.getElementById("salesClientPoolBox")?.addEventListener("click", (e) => {
  const clearBtn = e.target.closest("[data-clear-sales-client]");
  if (clearBtn) {
    const clientInput = document.getElementById("salesClient");
    if (clientInput) {
      clientInput.value = "";
      onSalesClientChanged();
    }
    return;
  }

  const selectAllBtn = e.target.closest("[data-select-all-sales-in]");
  if (selectAllBtn) {
    const clientFilter = (document.getElementById("salesClient")?.value || "").trim().toLowerCase();
    const inClientCylinders = allCylinders.filter(
      c => c.location === "Di Relasi" || c.location === "Di Pelanggan"
    );
    const targets = clientFilter
      ? inClientCylinders.filter(c => String(c.client_or_station || "").toLowerCase().includes(clientFilter))
      : inClientCylinders;
    targets.forEach(c => {
      const alreadyIn = salesInList.some(i => i.cylinder_number.toLowerCase() === c.cylinder_number.toLowerCase());
      const alreadyOut = salesOutList.some(i => i.cylinder_number.toLowerCase() === c.cylinder_number.toLowerCase());
      if (!alreadyIn && !alreadyOut) {
        salesInList.push({
          cylinder_number: c.cylinder_number,
          ownership: normalizeOwnership(c.ownership),
          gas_type: c.gas_type,
          capacity: normalizeCapacityOption(c.capacity) || "",
          purity: c.purity || "",
          isNew: false
        });
      }
    });
    renderAllTxChipLists();
    return;
  }

  const cylBtn = e.target.closest("[data-toggle-sales-in-cyl]");
  if (!cylBtn) return;
  const cylNum = cylBtn.getAttribute("data-toggle-sales-in-cyl") || "";
  const existingIdx = salesInList.findIndex(i => i.cylinder_number.toLowerCase() === cylNum.toLowerCase());
  if (existingIdx !== -1) {
    salesInList.splice(existingIdx, 1);
    renderAllTxChipLists();
    return;
  }
  const found = allCylinders.find(c => c.cylinder_number.toLowerCase() === cylNum.toLowerCase());
  if (found) {
    const clientInput = document.getElementById("salesClient");
    if (clientInput && !clientInput.value.trim() && String(found.client_or_station || "").trim()) {
      clientInput.value = String(found.client_or_station || "").trim();
    }
    addCylinderToTxList(found.cylinder_number, "salesIn");
    if (typeof validateSalesSubmitState === "function") validateSalesSubmitState();
  }
});

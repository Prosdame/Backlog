// --- STATO APPLICAZIONE ---
const CURRENT_SCHEMA_VERSION = 2;
let backlog = [];
let csStoresMap = {};
let currentTab = "wishlist";
let currentSha = null;
let currentModalGameId = null;
let searchDebounceTimer = null;
let latestSearchSeq = 0;

// Coda sequenziale per evitare race condition e conflitti HTTP 409 su GitHub
let saveChain = Promise.resolve();
let isSavingBacklog = false;

// Stato sicurezza Admin (sbloccato solo previa verifica permessi di scrittura sul repo GitHub)
let isAdminVerified = false;
let verifiedAdminUser = "";

const PLATFORM_PRESETS = [
  "Steam",
  "Epic Games Store",
  "GOG",
  "Amazon Games",
  "EA App",
  "Ubisoft Connect",
  "Battle.net",
  "Xbox / PC Game Pass",
  "Rockstar Games Launcher",
  "Itch.io",
  "PlayStation",
  "Nintendo Switch",
  "Emulatore",
  "DRM-Free / Standalone"
];

const FALLBACK_GAME_THUMB =
  "data:image/svg+xml;utf8," +
  encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="460" height="215" viewBox="0 0 460 215">
      <defs>
        <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="#1e293b"/>
          <stop offset="100%" stop-color="#0f172a"/>
        </linearGradient>
      </defs>
      <rect width="460" height="215" fill="url(#bg)"/>
      <rect x="2" y="2" width="456" height="211" rx="10" fill="none" stroke="#334155" stroke-width="2"/>
      <path d="M196 125l10-30c2-6 7.5-10 13.8-10h20.4c6.3 0 11.8 4 13.8 10l10 30c2.3 7-3 14-10.3 14-4 0-7.7-2-9.7-5.3l-4.6-7h-18.8l-4.6 7c-2 3.3-5.7 5.3-9.7 5.3-7.3 0-12.6-7-10.3-14z" fill="none" stroke="#64748b" stroke-width="3.5" stroke-linejoin="round"/>
      <circle cx="244" cy="103" r="3" fill="#38bdf8"/>
      <circle cx="252" cy="111" r="3" fill="#38bdf8"/>
      <path d="M213 102v14M206 109h14" stroke="#94a3b8" stroke-width="3.2" stroke-linecap="round"/>
    </svg>`
  );

// Configurazione GitHub + IsThereAnyDeal salvata localmente nel dispositivo
let appConfig = {
  owner: localStorage.getItem("gh_owner") || detectRepoFromUrl().owner,
  repo: localStorage.getItem("gh_repo") || detectRepoFromUrl().repo,
  token: localStorage.getItem("gh_token") || "",
  itadKey: localStorage.getItem("itad_api_key") || ""
};

function detectRepoFromUrl() {
  const host = window.location.hostname;
  const pathParts = window.location.pathname.split("/").filter(Boolean);
  if (host.endsWith(".github.io")) {
    return { owner: host.split(".")[0], repo: pathParts[0] || "" };
  }
  return { owner: "", repo: "" };
}

function updateAdminAuthModalBanner() {
  const statusBox = document.getElementById("adminAuthStatusBox");
  const logoutBtn = document.getElementById("btnAdminLogout");
  if (!statusBox) return;

  if (isAdminVerified) {
    const userLabel = verifiedAdminUser ? ` (${escapeHtml(verifiedAdminUser)})` : "";
    statusBox.innerHTML = `
      <span class="badge badge-green">Admin Verificato${userLabel}</span>
      <p class="hint">Permessi di scrittura confermati su <strong>${escapeHtml(appConfig.owner)}/${escapeHtml(appConfig.repo)}</strong>. Tutte le modifiche sono sbloccate.</p>
    `;
  } else {
    statusBox.innerHTML = `
      <span class="badge badge-neutral">Modalità Sola Lettura</span>
      <p class="hint">I visitatori senza token possono consultare Wishlist, Owned e Statistiche ma non possono apportare modifiche.</p>
    `;
  }

  if (logoutBtn) {
    logoutBtn.classList.toggle("hidden", !isAdminVerified && !appConfig.token);
  }
}

function setAdminMode(verified, userLogin = "") {
  isAdminVerified = Boolean(verified);
  verifiedAdminUser = isAdminVerified ? (userLogin || "") : "";

  document.body.classList.toggle("is-admin", isAdminVerified);
  document.body.classList.toggle("is-readonly", !isAdminVerified);
  document.querySelectorAll(".admin-only").forEach((el) => {
    el.classList.toggle("hidden", !isAdminVerified);
  });

  const openBtn = document.getElementById("btnOpenConfig");
  if (openBtn) {
    openBtn.textContent = isAdminVerified ? "Admin Attivo" : "Admin Login";
    openBtn.className = isAdminVerified ? "btn btn-primary" : "btn btn-secondary";
  }

  updateAdminAuthModalBanner();
}

function requireAdmin(silent = false) {
  if (isAdminVerified && appConfig.owner && appConfig.repo && appConfig.token) {
    return true;
  }
  if (!silent) {
    alert("Azione bloccata: modalità Sola Lettura attiva. Effettua il login Admin con un token GitHub dotato di permessi di scrittura.");
  }
  return false;
}

async function verifyGitHubWriteAccess(owner, repo, token) {
  const repoUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const repoRes = await fetch(repoUrl, {
    cache: "no-store",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json"
    }
  });

  if (!repoRes.ok) {
    if (repoRes.status === 401) {
      throw new Error("Token GitHub non valido o scaduto (HTTP 401).");
    }
    if (repoRes.status === 403) {
      throw new Error("Accesso negato dal token GitHub (HTTP 403).");
    }
    if (repoRes.status === 404) {
      throw new Error("Repository non trovato o non accessibile con questo token (HTTP 404).");
    }
    throw new Error(`Verifica GitHub fallita (HTTP ${repoRes.status}).`);
  }

  const repoData = await repoRes.json();
  const canPush = Boolean(
    repoData &&
    repoData.permissions &&
    (repoData.permissions.push === true || repoData.permissions.admin === true)
  );

  if (!canPush) {
    throw new Error("Token di sola lettura: mancano i permessi di scrittura (Contents: Read & Write) su questo repository.");
  }

  let login = owner;
  try {
    const userRes = await fetch("https://api.github.com/user", {
      cache: "no-store",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json"
      }
    });
    if (userRes.ok) {
      const userData = await userRes.json();
      if (userData && userData.login) login = userData.login;
    }
  } catch (_) {
    // Alcuni Fine-grained PAT non espongono /user; permissions.push sul repo è già verificato
  }

  return { login, fullName: repoData.full_name };
}

// Utility Base64 compatibili con caratteri UTF-8
function encodeBase64UTF8(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  bytes.forEach((b) => (bin += String.fromCodePoint(b)));
  return btoa(bin);
}

function decodeBase64UTF8(base64) {
  const bin = atob(base64.replace(/\s/g, ""));
  const bytes = Uint8Array.from(bin, (m) => m.codePointAt(0));
  return new TextDecoder().decode(bytes);
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function normalizeTitleForMatch(title) {
  return (title || "")
    .toLowerCase()
    .replace(/[™®©]/g, "")
    .replace(/[:\-–—_.,!?'"()]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractSteamAppIdFromQuery(rawQuery) {
  const trimmed = (rawQuery || "").trim();
  if (/^\d{3,10}$/.test(trimmed)) {
    return trimmed;
  }
  const urlMatch = trimmed.match(/store\.steampowered\.com\/app\/(\d+)/i);
  if (urlMatch) {
    return urlMatch[1];
  }
  return null;
}

// Normalizza il nome di uno store verso il preset piattaforma quando si sposta in Owned
function mapStoreToPlatformPreset(storeName) {
  const s = (storeName || "").trim();
  if (!s) return "";
  const lower = s.toLowerCase();
  if (lower === "steam") return "Steam";
  if (lower.includes("epic")) return "Epic Games Store";
  if (lower === "gog" || lower.startsWith("gog.")) return "GOG";
  if (lower.includes("amazon")) return "Amazon Games";
  if (lower.includes("ea ") || lower === "ea" || lower.includes("origin")) return "EA App";
  if (lower.includes("ubisoft")) return "Ubisoft Connect";
  if (lower.includes("battle.net") || lower.includes("blizzard")) return "Battle.net";
  if (lower.includes("xbox") || lower.includes("game pass") || lower.includes("microsoft")) return "Xbox / PC Game Pass";
  if (lower.includes("rockstar")) return "Rockstar Games Launcher";
  if (lower.includes("itch")) return "Itch.io";
  if (lower.includes("playstation") || lower.includes("psn") || lower.includes("ps5") || lower.includes("ps4")) return "PlayStation";
  if (lower.includes("nintendo") || lower.includes("switch") || lower.includes("eshop")) return "Nintendo Switch";
  if (lower.includes("emul")) return "Emulatore";
  return s;
}

function getPlatformBadgeClass(platform) {
  const p = (platform || "").toLowerCase();
  if (!p) return "badge-neutral";
  if (p.includes("steam")) return "badge-blue";
  if (p.includes("epic")) return "badge-neutral";
  if (p.includes("gog")) return "badge-purple";
  if (p.includes("amazon")) return "badge-cyan";
  if (p.includes("xbox") || p.includes("game pass") || p.includes("nintendo")) return "badge-green";
  if (p.includes("emul")) return "badge-warn";
  if (p.includes("ea ") || p === "ea app" || p.includes("ubisoft") || p.includes("battle")) return "badge-red";
  return "badge-cyan";
}

// Identifica i giochi non collegati a storefront digitali PC (es. console/annunci/manuali)
function isNonStorefrontGame(game) {
  return !game.itadId && !game.cheapsharkId && !game.steamAppId;
}

// --- MIGRAZIONE SCHEMA & DEDUPLICAZIONE ---
function normalizeBacklogItem(raw, index = 0) {
  const item = raw && typeof raw === "object" ? { ...raw } : {};
  const normalizedStatus = item.status === "Playing" ? "Ongoing" : (item.status || "Not Played");
  const normalizedCategory = item.category === "owned" ? "owned" : "wishlist";

  let released = typeof item.released === "boolean"
    ? item.released
    : (item.releaseNote && item.releaseNote.trim() !== "" ? false : (item.salePrice !== null && item.salePrice !== undefined));

  if (!item.manualReleaseOverride && item.releaseDateISO) {
    const parsed = new Date(`${item.releaseDateISO}T23:59:59`);
    if (!isNaN(parsed.getTime())) {
      released = parsed <= new Date();
    }
  }

  return {
    id: item.id ? String(item.id) : `${Date.now()}_${index}`,
    title: (item.title || "Senza Titolo").trim(),
    thumb: item.thumb || null,
    category: normalizedCategory,
    hype: Boolean(item.hype),
    steamAppId: item.steamAppId ? String(item.steamAppId) : null,
    itadId: item.itadId || null,
    cheapsharkId: item.cheapsharkId ? String(item.cheapsharkId) : null,
    selectedStoreId: item.selectedStoreId || null,
    ownedPlatform: typeof item.ownedPlatform === "string" ? item.ownedPlatform.trim() : "",
    released,
    releaseDate: typeof item.releaseDate === "string"
      ? item.releaseDate
      : (typeof item.releaseNote === "string" ? item.releaseNote.replace(/^Rilascio:\s*/i, "").trim() : ""),
    releaseDateISO: item.releaseDateISO || null,
    releaseNote: typeof item.releaseNote === "string" ? item.releaseNote : "",
    manualReleaseOverride: Boolean(item.manualReleaseOverride),
    currency: item.currency || (item.itadId ? "EUR" : "USD"),
    salePrice: item.salePrice !== null && item.salePrice !== undefined && !isNaN(item.salePrice)
      ? Number(item.salePrice)
      : null,
    retailPrice: item.retailPrice !== null && item.retailPrice !== undefined && !isNaN(item.retailPrice)
      ? Number(item.retailPrice)
      : null,
    discount: Number(item.discount || 0),
    bestStore: item.bestStore || "",
    deals: Array.isArray(item.deals) ? item.deals : [],
    customDeals: Array.isArray(item.customDeals) ? item.customDeals : [],
    free: Boolean(item.free),
    status: normalizedStatus,
    schemaVersion: CURRENT_SCHEMA_VERSION
  };
}

function normalizeBacklogList(list) {
  if (!Array.isArray(list)) return [];
  return list.map((item, idx) => normalizeBacklogItem(item, idx));
}

function findDuplicateGame(candidate, list = backlog) {
  if (!candidate || !Array.isArray(list)) return null;
  const candItad = candidate.itadId ? String(candidate.itadId).trim() : "";
  const candSteam = candidate.steamAppId ? String(candidate.steamAppId).trim() : "";
  const candCs = candidate.cheapsharkId ? String(candidate.cheapsharkId).trim() : "";
  const candTitle = normalizeTitleForMatch(candidate.title);

  return (
    list.find((g) => {
      if (candItad && g.itadId && String(g.itadId).trim() === candItad) return true;
      if (candSteam && g.steamAppId && String(g.steamAppId).trim() === candSteam) return true;
      if (candCs && g.cheapsharkId && String(g.cheapsharkId).trim() === candCs) return true;
      if (candTitle && normalizeTitleForMatch(g.title) === candTitle) return true;
      return false;
    }) || null
  );
}

function notifyAndOpenDuplicate(existingGame) {
  const locationLabel = existingGame.category === "owned" ? "Owned" : "Wishlist";
  const shouldOpen = confirm(
    `"${existingGame.title}" è già presente nella sezione ${locationLabel}.\nVuoi aprire la sua scheda dettagli?`
  );
  if (shouldOpen) {
    openDealsModal(existingGame, false);
  }
}

// --- PRIORITÀ STORE PREFERITI (STEAM, EPIC, GOG) ---
function getPreferredStoreRank(storeName) {
  const name = (storeName || "").trim().toLowerCase();
  if (name === "steam") return 0;
  if (name.includes("epic")) return 1;
  if (name === "gog" || name.startsWith("gog.")) return 2;
  return 3;
}

function sortDealsForDropdown(deals) {
  return [...deals].sort((a, b) => {
    const rankA = getPreferredStoreRank(a.storeName);
    const rankB = getPreferredStoreRank(b.storeName);
    if (rankA !== rankB) {
      return rankA - rankB;
    }
    if (Math.abs(a.price - b.price) > 0.001) {
      return a.price - b.price;
    }
    return a.storeName.localeCompare(b.storeName);
  });
}

// --- FORMATTAZIONE VALUTA & DATE ---
function formatMoney(amount, currency = "EUR") {
  if (amount === null || amount === undefined || isNaN(amount)) return "N/D";
  const sym = currency === "USD" ? "$" : "€";
  return `${sym}${Number(amount).toFixed(2)}`;
}

function toEurAmount(amount, currency = "EUR") {
  if (amount === null || amount === undefined || isNaN(amount)) return 0;
  const val = Number(amount);
  return currency === "USD" ? val * 0.92 : val;
}

function parseReleaseStatusFromISO(isoDate) {
  if (!isoDate) {
    return { released: false, releaseDate: "TBA", releaseDateISO: null };
  }
  const parsed = new Date(`${isoDate}T23:59:59`);
  if (isNaN(parsed.getTime())) {
    return { released: false, releaseDate: isoDate, releaseDateISO: null };
  }
  const now = new Date();
  const isRel = parsed <= now;
  const formatted = new Date(`${isoDate}T12:00:00`).toLocaleDateString("it-IT", {
    day: "numeric",
    month: "short",
    year: "numeric"
  });
  return {
    released: isRel,
    releaseDate: formatted,
    releaseDateISO: isoDate
  };
}

function isGameReleased(game) {
  if (!game.manualReleaseOverride && game.releaseDateISO) {
    const parsed = new Date(`${game.releaseDateISO}T23:59:59`);
    if (!isNaN(parsed.getTime())) {
      return parsed <= new Date();
    }
  }
  if (typeof game.released === "boolean") {
    return game.released;
  }
  if (game.releaseNote && game.releaseNote.trim() !== "") {
    return false;
  }
  return game.salePrice !== null && game.salePrice !== undefined;
}

function getReleaseDateText(game) {
  if (typeof game.releaseDate === "string" && game.releaseDate.trim() !== "") {
    return game.releaseDate.trim();
  }
  if (typeof game.releaseNote === "string" && game.releaseNote.trim() !== "") {
    return game.releaseNote.replace(/^Rilascio:\s*/i, "").trim();
  }
  return "";
}

function getReleaseSortTimestamp(game) {
  if (game.releaseDateISO) {
    const t = Date.parse(`${game.releaseDateISO}T12:00:00Z`);
    if (!Number.isNaN(t)) return t;
  }
  const text = getReleaseDateText(game);
  if (!text || text.toUpperCase() === "TBA") return null;

  const monthsIt = {
    gen: 0, feb: 1, mar: 2, apr: 3, mag: 4, giu: 5,
    lug: 6, ago: 7, set: 8, ott: 9, nov: 10, dic: 11
  };
  const dmyMatch = text.toLowerCase().match(/(\d{1,2})\s+([a-z]{3})\s+(19\d{2}|20\d{2})/);
  if (dmyMatch && monthsIt[dmyMatch[2]] !== undefined) {
    return Date.UTC(parseInt(dmyMatch[3], 10), monthsIt[dmyMatch[2]], parseInt(dmyMatch[1], 10));
  }
  const yearOnlyMatch = text.match(/\b(19\d{2}|20\d{2})\b/);
  if (yearOnlyMatch) {
    return Date.UTC(parseInt(yearOnlyMatch[1], 10), 11, 31);
  }
  return null;
}

function getReleaseBadgeInfo(game) {
  const released = isGameReleased(game);
  const dateText = getReleaseDateText(game);
  if (released) {
    return {
      text: dateText && dateText !== "TBA" ? `Rilasciato (${dateText})` : "Rilasciato",
      badgeClass: "badge-blue"
    };
  }
  return {
    text: dateText ? `Non Rilasciato · ${dateText}` : "Non Rilasciato · TBA",
    badgeClass: "badge-warn"
  };
}

// --- UNIFICAZIONE E ORDINAMENTO OFFERTE (ITAD EUR + LEGACY + KEYSHOP) ---
function getAllDeals(game) {
  const defaultCurrency = game.currency || (game.itadId ? "EUR" : "USD");

  const officialDeals = (Array.isArray(game.deals) ? game.deals : []).map((d) => {
    if (d.shopName !== undefined && d.price !== undefined) {
      return {
        uid: d.uid || `itad_${d.shopId || d.shopName}`,
        isCustom: false,
        storeName: d.shopName,
        price: parseFloat(d.price),
        retailPrice: parseFloat(d.retailPrice),
        savings: Math.round(parseFloat(d.savings || 0)),
        currency: d.currency || defaultCurrency,
        url: d.url || ""
      };
    }
    return {
      uid: `cs_${d.storeID}`,
      isCustom: false,
      storeName: csStoresMap[d.storeID] || `Store #${d.storeID}`,
      price: parseFloat(d.price),
      retailPrice: parseFloat(d.retailPrice),
      savings: Math.round(parseFloat(d.savings || 0)),
      currency: "USD",
      url: `https://www.cheapshark.com/redirect?dealID=${d.dealID}`
    };
  });

  const fallbackRetail = officialDeals.length > 0
    ? officialDeals[0].retailPrice
    : (game.retailPrice !== null && game.retailPrice > 0 ? parseFloat(game.retailPrice) : null);

  const customDeals = (Array.isArray(game.customDeals) ? game.customDeals : []).map((c) => {
    const price = parseFloat(c.price);
    const retail = c.retailPrice && parseFloat(c.retailPrice) > 0
      ? parseFloat(c.retailPrice)
      : (fallbackRetail !== null ? fallbackRetail : price);
    const savings = retail > price && retail > 0
      ? Math.round(((retail - price) / retail) * 100)
      : 0;

    return {
      uid: c.id,
      isCustom: true,
      storeName: c.storeName,
      price,
      retailPrice: retail,
      savings,
      currency: c.currency || "EUR",
      url: c.url || ""
    };
  });

  return [...officialDeals, ...customDeals].sort((a, b) => {
    if (Math.abs(a.price - b.price) > 0.001) {
      return a.price - b.price;
    }
    return a.storeName.localeCompare(b.storeName);
  });
}

function findSelectedDeal(game, allDeals) {
  if (!allDeals.length) return null;
  if (game.selectedStoreId) {
    const sel = game.selectedStoreId.toString();
    const match = allDeals.find((d) => d.uid === sel || d.uid === `cs_${sel}` || d.uid === `itad_${sel}`);
    if (match) return match;
  }
  return allDeals[0];
}

function applyDealToGame(game, deal) {
  if (!deal) return;
  game.selectedStoreId = deal.uid;
  game.salePrice = deal.price;
  game.retailPrice = deal.retailPrice;
  game.discount = deal.savings;
  game.bestStore = deal.storeName;
  game.currency = deal.currency || "EUR";
}

function getKeyshopSearchLinks(title) {
  const q = encodeURIComponent(title);
  return [
    { name: "Instant Gaming", url: `https://www.instant-gaming.com/it/ricerca/?q=${q}`, highlight: true },
    { name: "CDKeys", url: `https://www.cdkeys.com/?q=${q}`, highlight: false },
    { name: "Eneba", url: `https://www.eneba.com/store/all?text=${q}`, highlight: false },
    { name: "Kinguin", url: `https://www.kinguin.net/listing?phrase=${q}`, highlight: false },
    { name: "G2A", url: `https://www.g2a.com/search?query=${q}`, highlight: false },
    { name: "GG.deals", url: `https://gg.deals/games/?title=${q}`, highlight: false },
    { name: "Steam Store", url: `https://store.steampowered.com/search/?term=${q}`, highlight: false }
  ];
}

// --- INIZIALIZZAZIONE ---
document.addEventListener("DOMContentLoaded", async () => {
  setAdminMode(false);
  updateEngineBadge();
  bindEvents();
  await Promise.all([loadCheapSharkStoresMap(), loadBacklog()]);
});

function updateEngineBadge() {
  const el = document.getElementById("apiEngineBadge");
  if (appConfig.itadKey) {
    el.textContent = "Store: ITAD (EUR €)";
    el.className = "badge badge-blue";
  } else {
    el.textContent = "Store: ITAD Auto-Sync (EUR €)";
    el.className = "badge badge-blue";
  }
}

function syncToolbarVisibilityForTab() {
  const isWishlist = currentTab === "wishlist";
  const isOwned = currentTab === "owned";
  const isStats = currentTab === "stats";

  document.getElementById("sectionWishlist").classList.toggle("hidden", !isWishlist);
  document.getElementById("sectionOwned").classList.toggle("hidden", !isOwned);
  document.getElementById("sectionStats").classList.toggle("hidden", !isStats);
  document.getElementById("toolbarFilters").classList.toggle("hidden", isStats);
  const mobileToggleBtn = document.getElementById("btnToggleMobileFilters");
  if (mobileToggleBtn) {
    mobileToggleBtn.classList.toggle("hidden", isStats);
  }

  document.getElementById("filterWishlistState").classList.toggle("hidden", !isWishlist);
  document.getElementById("filterWishlistStore").classList.toggle("hidden", !isWishlist);
  document.getElementById("wishlistSortGroup").classList.toggle("hidden", !isWishlist);

  document.getElementById("filterStatus").classList.toggle("hidden", !isOwned);
  document.getElementById("filterOwnedFree").classList.toggle("hidden", !isOwned);
  document.getElementById("filterOwnedPlatform").classList.toggle("hidden", !isOwned);
}

function bindEvents() {
  // Tabs
  document.querySelectorAll(".tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
      btn.classList.add("active");
      currentTab = btn.dataset.tab;
      syncToolbarVisibilityForTab();
      render();
    });
  });

  // Filtri unificati
  document.getElementById("filterText").addEventListener("input", render);
  document.getElementById("filterHypeMode").addEventListener("change", render);
  document.getElementById("filterWishlistState").addEventListener("change", render);
  document.getElementById("filterWishlistStore").addEventListener("change", render);
  document.getElementById("filterStatus").addEventListener("change", render);
  document.getElementById("filterOwnedFree").addEventListener("change", render);
  document.getElementById("filterOwnedPlatform").addEventListener("change", render);

  // Ordinamento a Piramide Wishlist
  const primarySortEl = document.getElementById("sortWishlistPrimary");
  const dirSortBtn = document.getElementById("btnSortWishlistDir");
  const secondarySortEl = document.getElementById("sortWishlistSecondary");

  primarySortEl.addEventListener("change", () => {
    const val = primarySortEl.value;
    const defaultDesc = val === "DISCOUNT" || val === "SAVINGS_EUR" || val === "HYPE";
    dirSortBtn.dataset.dir = defaultDesc ? "DESC" : "ASC";
    dirSortBtn.innerHTML = defaultDesc ? "&darr; Decrescente" : "&uarr; Crescente";
    render();
  });

  dirSortBtn.addEventListener("click", () => {
    const nextDir = dirSortBtn.dataset.dir === "ASC" ? "DESC" : "ASC";
    dirSortBtn.dataset.dir = nextDir;
    dirSortBtn.innerHTML = nextDir === "ASC" ? "&uarr; Crescente" : "&darr; Decrescente";
    render();
  });

  secondarySortEl.addEventListener("change", render);

  // Toggle Drawer Filtri su Smartphone
  const mobileFiltersBtn = document.getElementById("btnToggleMobileFilters");
  if (mobileFiltersBtn) {
    mobileFiltersBtn.addEventListener("click", () => {
      const filtersEl = document.getElementById("toolbarFilters");
      const isOpen = filtersEl.classList.toggle("is-open");
      mobileFiltersBtn.setAttribute("aria-expanded", isOpen ? "true" : "false");
    });
  }

  // Reset Filtri
  document.getElementById("btnResetFilters").addEventListener("click", () => {
    document.getElementById("filterText").value = "";
    document.getElementById("filterHypeMode").value = "ALL";
    document.getElementById("filterWishlistState").value = "ALL";
    document.getElementById("filterWishlistStore").value = "ALL";
    document.getElementById("filterStatus").value = "ALL";
    document.getElementById("filterOwnedFree").value = "ALL";
    document.getElementById("filterOwnedPlatform").value = "ALL";
    render();
  });

  // Controlli interattivi Statistiche (Simulatore & Ruota del Destino)
  document.getElementById("simHoursPerWeek").addEventListener("input", updateBacklogSimulator);
  document.getElementById("simAvgGameHours").addEventListener("input", updateBacklogSimulator);
  document.getElementById("btnSpinRoulette").addEventListener("click", spinDestinyRoulette);

  // Ricerca giochi live (debounce 450ms) + invio immediato
  const searchInputEl = document.getElementById("searchInput");
  const searchResultsEl = document.getElementById("searchResults");

  searchInputEl.addEventListener("input", () => {
    clearTimeout(searchDebounceTimer);
    const q = searchInputEl.value.trim();
    if (q.length < 2) {
      latestSearchSeq++;
      searchResultsEl.classList.add("hidden");
      searchResultsEl.innerHTML = "";
      return;
    }
    searchDebounceTimer = setTimeout(() => {
      searchGames(true);
    }, 450);
  });

  searchInputEl.addEventListener("focus", () => {
    if (searchInputEl.value.trim().length >= 2 && searchResultsEl.innerHTML.trim() !== "") {
      searchResultsEl.classList.remove("hidden");
    }
  });

  searchInputEl.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      clearTimeout(searchDebounceTimer);
      searchGames(false);
    } else if (e.key === "Escape") {
      searchResultsEl.classList.add("hidden");
    }
  });

  document.getElementById("btnSearch").addEventListener("click", () => {
    clearTimeout(searchDebounceTimer);
    searchGames(false);
  });

  document.addEventListener("click", (e) => {
    const addPanel = document.querySelector(".add-panel");
    if (addPanel && !addPanel.contains(e.target)) {
      searchResultsEl.classList.add("hidden");
    }
  });

  // Form manuale con pulsanti diretti + Wishlist / + Owned
  document.getElementById("btnToggleManual").addEventListener("click", () => {
    document.getElementById("manualForm").classList.toggle("hidden");
  });
  document.getElementById("manualForm").addEventListener("submit", addManualGame);

  // Salvataggio stato/data rilascio, Steam ID e Piattaforma Owned nel modal
  document.getElementById("releaseEditorForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!requireAdmin()) return;
    const targetId = currentModalGameId;
    if (!targetId) return;

    const stateVal = document.getElementById("modalReleaseState").value;
    const dateVal = document.getElementById("modalReleaseDate").value.trim();
    const steamVal = document.getElementById("modalSteamAppId").value.trim().replace(/\D/g, "");
    const platformVal = document.getElementById("modalOwnedPlatform").value.trim();
    const gameTitle = backlog.find((g) => g.id === targetId)?.title || targetId;

    await enqueueBacklogMutation(`Update details for ${gameTitle}`, (list) => {
      const game = list.find((g) => g.id === targetId);
      if (!game) return list;
      game.released = stateVal === "released";
      game.releaseDate = dateVal;
      game.releaseNote = game.released ? "" : (dateVal || "TBA");
      game.manualReleaseOverride = true;
      game.steamAppId = steamVal || null;
      game.ownedPlatform = platformVal;
      return list;
    });

    const updatedGame = backlog.find((g) => g.id === targetId);
    if (updatedGame) {
      updateDealsModalHero(updatedGame);
      if (steamVal && !updatedGame.itadId) {
        await refreshSingleGame(updatedGame);
      }
    }
  });

  // Form aggiunta Keyshop / Store custom nel modal
  document.getElementById("customDealForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!requireAdmin()) return;
    const targetId = currentModalGameId;
    if (!targetId) return;

    const storeName = document.getElementById("customStoreName").value.trim();
    const salePrice = parseFloat(document.getElementById("customSalePrice").value);
    const retailRaw = document.getElementById("customRetailPrice").value.trim();
    const url = document.getElementById("customDealUrl").value.trim();

    if (!storeName || isNaN(salePrice)) return;

    const newCustomId = `custom_${Date.now()}`;
    const gameTitle = backlog.find((g) => g.id === targetId)?.title || targetId;
    document.getElementById("customDealForm").reset();

    await enqueueBacklogMutation(`Add ${storeName} price for ${gameTitle}`, (list) => {
      const game = list.find((g) => g.id === targetId);
      if (!game) return list;
      if (!Array.isArray(game.customDeals)) {
        game.customDeals = [];
      }
      game.customDeals.push({
        id: newCustomId,
        storeName,
        price: salePrice,
        retailPrice: retailRaw ? parseFloat(retailRaw) : null,
        currency: "EUR",
        url
      });
      const allDeals = getAllDeals(game);
      const addedDeal = allDeals.find((d) => d.uid === newCustomId);
      if (addedDeal) {
        applyDealToGame(game, addedDeal);
      }
      return list;
    });

    const updatedGame = backlog.find((g) => g.id === targetId);
    if (updatedGame) {
      updateDealsModalHero(updatedGame);
      renderDealsModalContent(updatedGame);
    }
  });

  // Ricarica e aggiornamento massivo
  document.getElementById("btnReloadBacklog").addEventListener("click", () => loadBacklog(false));
  document.getElementById("btnRefreshAll").addEventListener("click", refreshAllPrices);

  // Modals
  document.getElementById("btnOpenConfig").addEventListener("click", () => {
    document.getElementById("cfgOwner").value = appConfig.owner;
    document.getElementById("cfgRepo").value = appConfig.repo;
    document.getElementById("cfgToken").value = appConfig.token;
    document.getElementById("cfgItadKey").value = appConfig.itadKey;
    updateAdminAuthModalBanner();
    document.getElementById("configModal").classList.remove("hidden");
  });

  document.getElementById("btnAdminLogout").addEventListener("click", async () => {
    localStorage.removeItem("gh_token");
    localStorage.removeItem("itad_api_key");
    appConfig.token = "";
    appConfig.itadKey = "";
    currentSha = null;
    setAdminMode(false);
    updateEngineBadge();
    document.getElementById("configModal").classList.add("hidden");
    await loadBacklog(false);
  });

  document.querySelectorAll(".btn-close").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.getElementById(btn.dataset.close).classList.add("hidden");
      if (btn.dataset.close === "dealsModal") {
        currentModalGameId = null;
      }
    });
  });

  document.getElementById("configForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    appConfig.owner = document.getElementById("cfgOwner").value.trim();
    appConfig.repo = document.getElementById("cfgRepo").value.trim();
    appConfig.token = document.getElementById("cfgToken").value.trim();
    appConfig.itadKey = document.getElementById("cfgItadKey").value.trim();

    localStorage.setItem("gh_owner", appConfig.owner);
    localStorage.setItem("gh_repo", appConfig.repo);
    localStorage.setItem("gh_token", appConfig.token);
    localStorage.setItem("itad_api_key", appConfig.itadKey);

    updateEngineBadge();
    document.getElementById("configModal").classList.add("hidden");
    await loadBacklog(false);
  });
}

// --- GITHUB STORAGE API (CON CODA SEQUENZIALE E AUTO-RETRY SU 409) ---
async function fetchRemoteBacklogFromGitHub() {
  const url = `https://api.github.com/repos/${appConfig.owner}/${appConfig.repo}/contents/backlog.json?t=${Date.now()}`;
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${appConfig.token}`,
      Accept: "application/vnd.github+json"
    }
  });
  if (!res.ok) throw new Error(`GitHub API ${res.status}`);
  const data = await res.json();
  return {
    sha: data.sha,
    list: normalizeBacklogList(JSON.parse(decodeBase64UTF8(data.content)))
  };
}

async function loadBacklog(silent = false) {
  if (isSavingBacklog && silent) return;
  const statusEl = document.getElementById("syncStatus");
  try {
    if (appConfig.owner && appConfig.repo && appConfig.token) {
      statusEl.textContent = "Verifica Admin...";
      statusEl.className = "badge badge-blue";

      const authInfo = await verifyGitHubWriteAccess(appConfig.owner, appConfig.repo, appConfig.token);
      const remote = await fetchRemoteBacklogFromGitHub();
      if (isSavingBacklog && silent) return;

      currentSha = remote.sha;
      backlog = remote.list;
      setAdminMode(true, authInfo.login);
      statusEl.textContent = "Admin · Sincronizzato";
      statusEl.className = "badge badge-green";
    } else {
      setAdminMode(false);
      const res = await fetch(`./backlog.json?t=${Date.now()}`);
      backlog = normalizeBacklogList(await res.json());
      statusEl.textContent = "Sola Lettura";
      statusEl.className = "badge badge-neutral";
    }
  } catch (err) {
    console.error(err);
    setAdminMode(false);
    try {
      const fallbackRes = await fetch(`./backlog.json?t=${Date.now()}`);
      if (fallbackRes.ok) {
        backlog = normalizeBacklogList(await fallbackRes.json());
      }
    } catch (_) {
      // Ignora eventuale fallimento fallback locale
    }
    if (!silent) {
      statusEl.textContent = "Sola Lettura (Auth fallita)";
      statusEl.className = "badge badge-red";
      alert(`Accesso Admin non riuscito: ${err.message}\nL'app resta bloccata in modalità Sola Lettura.`);
    }
  }
  render();
  if (currentModalGameId) {
    const activeModalGame = backlog.find((g) => g.id === currentModalGameId);
    if (activeModalGame) {
      updateDealsModalHero(activeModalGame);
      renderDealsModalContent(activeModalGame);
    }
  }
}

function enqueueBacklogMutation(commitMessage, mutatorFn) {
  if (!requireAdmin()) {
    return Promise.resolve();
  }

  const localCopy = normalizeBacklogList(JSON.parse(JSON.stringify(backlog)));
  backlog = normalizeBacklogList(mutatorFn(localCopy) || localCopy);
  render();

  saveChain = saveChain.then(async () => {
    isSavingBacklog = true;
    const statusEl = document.getElementById("syncStatus");
    statusEl.textContent = "Salvataggio...";
    statusEl.className = "badge badge-blue";

    try {
      let forceRefetch = !currentSha;

      for (let attempt = 0; attempt < 4; attempt++) {
        let targetList = backlog;
        if (forceRefetch) {
          const remote = await fetchRemoteBacklogFromGitHub();
          currentSha = remote.sha;
          targetList = normalizeBacklogList(mutatorFn(remote.list) || remote.list);
          backlog = targetList;
          render();
        }

        const url = `https://api.github.com/repos/${appConfig.owner}/${appConfig.repo}/contents/backlog.json`;
        const res = await fetch(url, {
          method: "PUT",
          headers: {
            Authorization: `Bearer ${appConfig.token}`,
            Accept: "application/vnd.github+json",
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            message: commitMessage,
            content: encodeBase64UTF8(JSON.stringify(targetList, null, 2)),
            sha: currentSha
          })
        });

        if (res.ok) {
          const data = await res.json();
          currentSha = data.content.sha;
          statusEl.textContent = "Sincronizzato";
          statusEl.className = "badge badge-green";
          return;
        }

        if (res.status === 409) {
          forceRefetch = true;
          await new Promise((r) => setTimeout(r, 250));
          continue;
        }

        throw new Error(`Errore salvataggio: ${res.status}`);
      }

      throw new Error("Troppi conflitti simultanei su backlog.json");
    } catch (err) {
      console.error(err);
      statusEl.textContent = "Errore Salvataggio";
      statusEl.className = "badge badge-red";
    } finally {
      isSavingBacklog = false;
    }
  });

  return saveChain;
}

// --- IS THERE ANY DEAL (ITAD) API (CON RETRY AUTOMATICO) ---
async function itadSearchGames(query) {
  const url = `https://api.isthereanydeal.com/games/search/v1?key=${encodeURIComponent(appConfig.itadKey)}&title=${encodeURIComponent(query)}&results=20`;
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url);
      if (res.status === 429 || res.status >= 500) {
        lastErr = new Error(`ITAD search HTTP ${res.status}`);
        await new Promise((r) => setTimeout(r, 350));
        continue;
      }
      if (!res.ok) throw new Error(`ITAD search HTTP ${res.status}`);
      return await res.json();
    } catch (err) {
      lastErr = err;
      if (attempt === 0) await new Promise((r) => setTimeout(r, 350));
    }
  }
  throw lastErr || new Error("ITAD search fallita");
}

async function itadLookupBySteamAppId(steamAppId) {
  const url = `https://api.isthereanydeal.com/games/lookup/v1?key=${encodeURIComponent(appConfig.itadKey)}&appid=${encodeURIComponent(steamAppId)}`;
  const res = await fetch(url);
  if (!res.ok) return null;
  const data = await res.json();
  return data && data.found && data.game ? data.game : null;
}

async function itadGetGameInfo(itadId) {
  const url = `https://api.isthereanydeal.com/games/info/v2?key=${encodeURIComponent(appConfig.itadKey)}&id=${encodeURIComponent(itadId)}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`ITAD info HTTP ${res.status}`);
  return await res.json();
}

function extractItadPriceEntries(data) {
  if (Array.isArray(data)) return data;
  if (data && Array.isArray(data.list)) return data.list;
  return [];
}

async function itadFetchBulkPrices(itadIds) {
  if (!itadIds.length) return [];
  const keyParam = encodeURIComponent(appConfig.itadKey);
  const endpoints = [
    `https://api.isthereanydeal.com/games/prices/v3?key=${keyParam}&country=IT`,
    `https://api.isthereanydeal.com/games/prices/v2?key=${keyParam}&country=IT&nondeals=true`
  ];

  let lastErr = null;
  for (const url of endpoints) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(itadIds)
      });
      if (res.ok) {
        const raw = await res.json();
        return extractItadPriceEntries(raw);
      }
      lastErr = new Error(`ITAD prices HTTP ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error("Endpoint prezzi ITAD non raggiungibile");
}

function normalizeItadDeals(rawDeals) {
  if (!Array.isArray(rawDeals)) return [];
  return rawDeals
    .filter((d) => d && d.shop && d.price && d.price.amount !== undefined)
    .map((d) => ({
      uid: `itad_${d.shop.id}`,
      shopId: d.shop.id,
      shopName: d.shop.name,
      price: d.price.amount,
      retailPrice: d.regular && d.regular.amount !== undefined ? d.regular.amount : d.price.amount,
      savings: Math.round(d.cut || 0),
      currency: d.price.currency || "EUR",
      url: d.url || ""
    }));
}

// --- FALLBACK LEGACY (CHEAPSHARK) & COPERTINE ---
async function loadCheapSharkStoresMap() {
  try {
    const res = await fetch("https://www.cheapshark.com/api/1.0/stores");
    const stores = await res.json();
    stores.forEach((s) => {
      csStoresMap[s.storeID] = s.storeName;
    });
  } catch (e) {
    console.warn("Impossibile caricare lista store:", e);
  }
}

async function fetchCheapSharkSearch(query, limit = 15) {
  const res = await fetch(`https://www.cheapshark.com/api/1.0/games?title=${encodeURIComponent(query)}&limit=${limit}`);
  if (!res.ok) return [];
  return await res.json();
}

async function fetchCheapSharkBySteamAppId(steamAppId) {
  const res = await fetch(`https://www.cheapshark.com/api/1.0/games?steamAppID=${encodeURIComponent(steamAppId)}&limit=5`);
  if (!res.ok) return [];
  const list = await res.json();
  if (!Array.isArray(list)) return [];
  return list.filter((item) => String(item.steamAppID) === String(steamAppId));
}

async function fetchCheapSharkDealsByTitle(title) {
  try {
    const csSearch = await fetchCheapSharkSearch(title, 5);
    const exactCs = csSearch.find(
      (c) => normalizeTitleForMatch(c.external) === normalizeTitleForMatch(title)
    ) || csSearch[0];
    if (!exactCs || !exactCs.gameID) return null;

    const csDetailRes = await fetch(`https://www.cheapshark.com/api/1.0/games?id=${exactCs.gameID}`);
    if (!csDetailRes.ok) return null;
    const csDetail = await csDetailRes.json();
    return {
      deals: Array.isArray(csDetail.deals) ? csDetail.deals : [],
      thumb: csDetail.info?.thumb || null
    };
  } catch (err) {
    return null;
  }
}

function buildThumbnailLookup(csResults) {
  const map = new Map();
  if (!Array.isArray(csResults)) return map;
  csResults.forEach((item) => {
    if (item && item.external && item.thumb) {
      const norm = normalizeTitleForMatch(item.external);
      if (norm && !map.has(norm)) {
        map.set(norm, item.thumb);
      }
    }
  });
  return map;
}

function resolveSearchThumb(item, thumbMap) {
  if (item.assets) {
    const direct = item.assets.banner400 || item.assets.banner300 || item.assets.banner145 || item.assets.boxart;
    if (direct) return direct;
  }
  const norm = normalizeTitleForMatch(item.title);
  if (thumbMap.has(norm)) {
    return thumbMap.get(norm);
  }
  for (const [key, thumb] of thumbMap.entries()) {
    if (key.startsWith(norm) || norm.startsWith(key)) {
      return thumb;
    }
  }
  return FALLBACK_GAME_THUMB;
}

function buildSearchCardElement({ title, subtitle, thumbUrl, existing, onAddWishlist, onAddOwned }) {
  const card = document.createElement("div");
  card.className = `search-card ${existing ? "search-card-existing" : ""}`;

  const safeTitle = escapeHtml(title);
  const actionsHtml = existing
    ? `<button type="button" class="btn btn-xs btn-secondary">Apri</button>`
    : `
      <div class="search-card-actions">
        <button type="button" class="btn btn-xs btn-primary" data-add-cat="wishlist">+ Wishlist</button>
        <button type="button" class="btn btn-xs btn-success" data-add-cat="owned">+ Owned</button>
      </div>
    `;

  const subHtml = existing
    ? `<div class="search-card-price" style="color: var(--amber-text); font-weight: 600;">Già in ${existing.category === "owned" ? "Owned" : "Wishlist"}</div>`
    : `<div class="search-card-price">${subtitle}</div>`;

  card.innerHTML = `
    <img src="${thumbUrl}" alt="" loading="lazy" onerror="this.onerror=null;this.src='${FALLBACK_GAME_THUMB}'">
    <div class="search-card-info">
      <div class="search-card-title" title="${safeTitle}">${safeTitle}</div>
      ${subHtml}
    </div>
    ${actionsHtml}
  `;

  if (existing) {
    card.addEventListener("click", () => {
      document.getElementById("searchResults").classList.add("hidden");
      openDealsModal(existing, false);
    });
  } else {
    card.querySelector('[data-add-cat="wishlist"]').addEventListener("click", (e) => {
      e.stopPropagation();
      onAddWishlist();
    });
    card.querySelector('[data-add-cat="owned"]').addEventListener("click", (e) => {
      e.stopPropagation();
      onAddOwned();
    });
  }

  return card;
}

// --- RICERCA LIVE E AGGIUNTA GIOCHI (PULSANTI DIRETTI + WISHLIST / + OWNED) ---
async function searchGames(isLive = false) {
  const query = document.getElementById("searchInput").value.trim();
  const container = document.getElementById("searchResults");

  if (!query) {
    container.classList.add("hidden");
    return;
  }

  const seq = ++latestSearchSeq;
  container.classList.remove("hidden");
  if (!isLive || container.innerHTML.trim() === "") {
    container.innerHTML = "<p class='hint'>Ricerca in corso...</p>";
  }

  let renderedPrimary = false;
  const steamAppIdQuery = extractSteamAppIdFromQuery(query);

  // Caso 1: ricerca tramite Steam App ID (es. 774181) o link store.steampowered.com/app/...
  if (steamAppIdQuery) {
    const [itadLookupRes, csSteamRes] = await Promise.allSettled([
      appConfig.itadKey ? itadLookupBySteamAppId(steamAppIdQuery) : Promise.resolve(null),
      fetchCheapSharkBySteamAppId(steamAppIdQuery)
    ]);

    if (seq !== latestSearchSeq) return;

    const itadFound = itadLookupRes.status === "fulfilled" ? itadLookupRes.value : null;
    const csMatches = csSteamRes.status === "fulfilled" ? csSteamRes.value : [];
    const steamHeaderThumb = `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${steamAppIdQuery}/header.jpg`;

    if (itadFound) {
      container.innerHTML = "";
      renderedPrimary = true;
      const thumbUrl = (csMatches[0] && csMatches[0].thumb) || steamHeaderThumb;
      const existing = findDuplicateGame({ itadId: itadFound.id, steamAppId: steamAppIdQuery, title: itadFound.title });

      container.appendChild(
        buildSearchCardElement({
          title: `${itadFound.title} (Steam #${steamAppIdQuery})`,
          subtitle: `<span style="color: var(--blue-text);">ITAD EUR € + Steam ID</span>`,
          thumbUrl,
          existing,
          onAddWishlist: () => addGameFromItad(itadFound.id, itadFound.title, thumbUrl, steamAppIdQuery, "wishlist"),
          onAddOwned: () => addGameFromItad(itadFound.id, itadFound.title, thumbUrl, steamAppIdQuery, "owned")
        })
      );
    } else if (csMatches.length > 0) {
      container.innerHTML = "";
      renderedPrimary = true;
      csMatches.forEach((item) => {
        const thumbUrl = item.thumb || steamHeaderThumb;
        const existing = findDuplicateGame({ cheapsharkId: item.gameID, steamAppId: steamAppIdQuery, title: item.external });

        container.appendChild(
          buildSearchCardElement({
            title: `${item.external} (Steam #${steamAppIdQuery})`,
            subtitle: `<span style="color: var(--blue-text);">Steam ID #${steamAppIdQuery}</span>`,
            thumbUrl,
            existing,
            onAddWishlist: () => addGameFromCheapShark(item.gameID, steamAppIdQuery, "wishlist"),
            onAddOwned: () => addGameFromCheapShark(item.gameID, steamAppIdQuery, "owned")
          })
        );
      });
    }
  }

  // Caso 2: ricerca standard per titolo (ITAD + CheapShark in parallelo)
  if (!renderedPrimary && !steamAppIdQuery) {
    const [itadRes, csRes] = await Promise.allSettled([
      appConfig.itadKey ? itadSearchGames(query) : Promise.resolve(null),
      fetchCheapSharkSearch(query, 15)
    ]);

    if (seq !== latestSearchSeq) return;

    const itadItems = itadRes.status === "fulfilled" && Array.isArray(itadRes.value) ? itadRes.value : [];
    const csItems = csRes.status === "fulfilled" && Array.isArray(csRes.value) ? csRes.value : [];
    const thumbMap = buildThumbnailLookup(csItems);

    if (itadItems.length > 0) {
      container.innerHTML = "";
      renderedPrimary = true;

      itadItems.forEach((item) => {
        const typeLabel = item.type && item.type !== "game" ? ` (${item.type.toUpperCase()})` : "";
        const thumbUrl = resolveSearchThumb(item, thumbMap);
        const realThumb = thumbUrl !== FALLBACK_GAME_THUMB ? thumbUrl : null;
        const existing = findDuplicateGame({ itadId: item.id, title: item.title });

        container.appendChild(
          buildSearchCardElement({
            title: `${item.title}${typeLabel}`,
            subtitle: `<span style="color: var(--blue-text);">ITAD EUR € + data rilascio</span>`,
            thumbUrl,
            existing,
            onAddWishlist: () => addGameFromItad(item.id, item.title, realThumb, null, "wishlist"),
            onAddOwned: () => addGameFromItad(item.id, item.title, realThumb, null, "owned")
          })
        );
      });
    } else if (csItems.length > 0) {
      container.innerHTML = "";
      renderedPrimary = true;

      csItems.slice(0, 10).forEach((item) => {
        const thumbUrl = item.thumb || FALLBACK_GAME_THUMB;
        const existing = findDuplicateGame({ cheapsharkId: item.gameID, steamAppId: item.steamAppID, title: item.external });

        container.appendChild(
          buildSearchCardElement({
            title: item.external,
            subtitle: `Sync EUR € via GitHub Action`,
            thumbUrl,
            existing,
            onAddWishlist: () => addGameFromCheapShark(item.gameID, item.steamAppID || null, "wishlist"),
            onAddOwned: () => addGameFromCheapShark(item.gameID, item.steamAppID || null, "owned")
          })
        );
      });
    } else {
      container.innerHTML = "";
    }
  } else if (!renderedPrimary && steamAppIdQuery) {
    container.innerHTML = "";
  }

  if (seq !== latestSearchSeq) return;

  // Opzione diretta per giochi non su storefront PC / manuali / TBA
  const existingManual = findDuplicateGame({ title: query });
  const addManualDirect = async (targetCategory) => {
    const existing = findDuplicateGame({ title: query });
    if (existing) {
      document.getElementById("searchResults").classList.add("hidden");
      notifyAndOpenDuplicate(existing);
      return;
    }

    document.getElementById("searchResults").classList.add("hidden");
    document.getElementById("searchInput").value = "";
    const newGame = normalizeBacklogItem({
      id: Date.now().toString(),
      title: query,
      thumb: null,
      category: targetCategory,
      hype: false,
      steamAppId: steamAppIdQuery,
      ownedPlatform: targetCategory === "owned" && steamAppIdQuery ? "Steam" : "",
      released: false,
      releaseDate: "TBA",
      releaseNote: "TBA",
      currency: "EUR"
    });
    await enqueueBacklogMutation(`Add ${query} to ${targetCategory}`, (list) => {
      if (findDuplicateGame(newGame, list)) return list;
      return [...list, newGame];
    });
  };

  container.appendChild(
    buildSearchCardElement({
      title: `Altro Storefront: "${query}"`,
      subtitle: `<span style="color: var(--amber-text);">Manuale / Console / TBA</span>`,
      thumbUrl: FALLBACK_GAME_THUMB,
      existing: existingManual,
      onAddWishlist: () => addManualDirect("wishlist"),
      onAddOwned: () => addManualDirect("owned")
    })
  );
}

async function addGameFromItad(itadId, fallbackTitle, preloadedThumb = null, steamAppId = null, targetCategory = "wishlist") {
  if (!requireAdmin()) return;
  const preCheck = findDuplicateGame({ itadId, steamAppId, title: fallbackTitle });
  if (preCheck) {
    document.getElementById("searchResults").classList.add("hidden");
    notifyAndOpenDuplicate(preCheck);
    return;
  }

  document.getElementById("searchResults").classList.add("hidden");
  document.getElementById("searchInput").value = "";

  const [infoRes, priceRes] = await Promise.allSettled([
    itadGetGameInfo(itadId),
    itadFetchBulkPrices([itadId])
  ]);

  const info = infoRes.status === "fulfilled" ? infoRes.value : { title: fallbackTitle, releaseDate: null };
  const priceEntries = priceRes.status === "fulfilled" ? priceRes.value : [];

  const postCheck = findDuplicateGame({ itadId, steamAppId, title: info.title || fallbackTitle });
  if (postCheck) {
    notifyAndOpenDuplicate(postCheck);
    return;
  }

  const releaseInfo = infoRes.status === "fulfilled"
    ? parseReleaseStatusFromISO(info.releaseDate)
    : { released: false, releaseDate: "Sync EUR...", releaseDateISO: null };

  const priceEntry = Array.isArray(priceEntries) ? priceEntries.find((p) => p.id === itadId) : null;
  const rawDeals = priceEntry ? (priceEntry.deals || priceEntry.offers || []) : [];
  const normalizedDeals = normalizeItadDeals(rawDeals);
  const assetThumb = info.assets
    ? (info.assets.banner400 || info.assets.banner300 || info.assets.banner145 || info.assets.boxart)
    : null;

  const newGame = normalizeBacklogItem({
    id: Date.now().toString(),
    title: info.title || fallbackTitle,
    thumb: assetThumb || preloadedThumb || null,
    category: targetCategory,
    hype: false,
    steamAppId: steamAppId || null,
    itadId,
    ownedPlatform: targetCategory === "owned" && steamAppId ? "Steam" : "",
    released: releaseInfo.released,
    releaseDate: releaseInfo.releaseDate,
    releaseDateISO: releaseInfo.releaseDateISO,
    releaseNote: releaseInfo.released ? "" : releaseInfo.releaseDate,
    currency: "EUR",
    deals: normalizedDeals
  });

  if (normalizedDeals.length === 0) {
    const csFallback = await fetchCheapSharkDealsByTitle(newGame.title);
    if (csFallback && csFallback.deals.length > 0) {
      newGame.deals = csFallback.deals;
      newGame.currency = "USD";
      if (!newGame.thumb && csFallback.thumb) {
        newGame.thumb = csFallback.thumb;
      }
    }
  }

  const allDeals = getAllDeals(newGame);
  if (allDeals.length > 0) {
    applyDealToGame(newGame, allDeals[0]);
    if (targetCategory === "owned" && !newGame.ownedPlatform && allDeals[0].storeName) {
      newGame.ownedPlatform = mapStoreToPlatformPreset(allDeals[0].storeName);
    }
  }

  await enqueueBacklogMutation(`Add ${newGame.title} to ${targetCategory}`, (list) => {
    if (findDuplicateGame(newGame, list)) return list;
    return [...list, newGame];
  });

  if (normalizedDeals.length === 0) {
    setTimeout(() => loadBacklog(true), 22000);
  }
}

async function addGameFromCheapShark(cheapsharkId, steamAppId = null, targetCategory = "wishlist") {
  if (!requireAdmin()) return;
  const preCheck = findDuplicateGame({ cheapsharkId: String(cheapsharkId), steamAppId });
  if (preCheck) {
    document.getElementById("searchResults").classList.add("hidden");
    notifyAndOpenDuplicate(preCheck);
    return;
  }

  document.getElementById("searchResults").classList.add("hidden");
  document.getElementById("searchInput").value = "";

  try {
    const res = await fetch(`https://www.cheapshark.com/api/1.0/games?id=${cheapsharkId}`);
    const data = await res.json();

    const resolvedSteamId = steamAppId || (data.info && data.info.steamAppID ? String(data.info.steamAppID) : null);
    const postCheck = findDuplicateGame({ cheapsharkId: String(cheapsharkId), steamAppId: resolvedSteamId, title: data.info.title });
    if (postCheck) {
      notifyAndOpenDuplicate(postCheck);
      return;
    }

    const newGame = normalizeBacklogItem({
      id: Date.now().toString(),
      title: data.info.title,
      thumb: data.info.thumb || null,
      category: targetCategory,
      hype: false,
      steamAppId: resolvedSteamId,
      cheapsharkId: cheapsharkId.toString(),
      ownedPlatform: targetCategory === "owned" && resolvedSteamId ? "Steam" : "",
      released: true,
      currency: "USD",
      deals: data.deals || []
    });

    const allDeals = getAllDeals(newGame);
    if (allDeals.length > 0) {
      applyDealToGame(newGame, allDeals[0]);
      if (targetCategory === "owned" && !newGame.ownedPlatform && allDeals[0].storeName) {
        newGame.ownedPlatform = mapStoreToPlatformPreset(allDeals[0].storeName);
      }
    }

    await enqueueBacklogMutation(`Add ${newGame.title} to ${targetCategory}`, (list) => {
      if (findDuplicateGame(newGame, list)) return list;
      return [...list, newGame];
    });
    setTimeout(() => loadBacklog(true), 22000);
  } catch (err) {
    alert("Errore nel recupero dettagli del gioco.");
  }
}

async function addManualGame(e) {
  e.preventDefault();
  if (!requireAdmin()) return;
  const title = document.getElementById("manualTitle").value.trim();
  const releaseState = document.getElementById("manualReleaseState").value;
  const releaseDate = document.getElementById("manualNote").value.trim();
  const ownedPlatform = document.getElementById("manualPlatform").value.trim();
  const hype = document.getElementById("manualHypeSelect").value === "true";
  const category = e.submitter && e.submitter.dataset.targetCategory === "owned" ? "owned" : "wishlist";

  if (!title) return;

  const existing = findDuplicateGame({ title });
  if (existing) {
    notifyAndOpenDuplicate(existing);
    return;
  }

  const isRel = releaseState === "released";
  const newGame = normalizeBacklogItem({
    id: Date.now().toString(),
    title,
    thumb: null,
    category,
    hype,
    ownedPlatform: category === "owned" ? ownedPlatform : "",
    released: isRel,
    releaseDate: releaseDate || (isRel ? "" : "TBA"),
    releaseDateISO: null,
    releaseNote: isRel ? "" : (releaseDate || "TBA"),
    manualReleaseOverride: true,
    currency: "EUR"
  });

  document.getElementById("manualForm").reset();
  document.getElementById("manualForm").classList.add("hidden");
  await enqueueBacklogMutation(`Add manual ${title} to ${category}`, (list) => {
    if (findDuplicateGame(newGame, list)) return list;
    return [...list, newGame];
  });
}

// --- AGGIORNAMENTO PREZZI, DATE & SCHEMA GIOCHI ESISTENTI ---
async function fetchUpdatedFieldsForGame(game) {
  const patch = { schemaVersion: CURRENT_SCHEMA_VERSION };
  let resolvedItadId = game.itadId || null;

  if (appConfig.itadKey && !resolvedItadId && game.steamAppId) {
    const found = await itadLookupBySteamAppId(game.steamAppId);
    if (found && found.id) {
      resolvedItadId = found.id;
      patch.itadId = found.id;
    }
  }

  if (appConfig.itadKey && resolvedItadId) {
    const [infoRes, priceRes] = await Promise.allSettled([
      itadGetGameInfo(resolvedItadId),
      itadFetchBulkPrices([resolvedItadId])
    ]);

    if (infoRes.status === "fulfilled") {
      if (infoRes.value.assets) {
        const assetThumb =
          infoRes.value.assets.banner400 ||
          infoRes.value.assets.banner300 ||
          infoRes.value.assets.banner145 ||
          infoRes.value.assets.boxart;
        if (assetThumb) patch.thumb = assetThumb;
      }
      if (!game.manualReleaseOverride) {
        const rel = parseReleaseStatusFromISO(infoRes.value.releaseDate);
        patch.released = rel.released;
        patch.releaseDate = rel.releaseDate;
        patch.releaseDateISO = rel.releaseDateISO;
        patch.releaseNote = rel.released ? "" : rel.releaseDate;
      }
    }

    if (priceRes.status === "fulfilled") {
      const priceEntry = Array.isArray(priceRes.value)
        ? priceRes.value.find((p) => p.id === resolvedItadId)
        : null;
      const rawDeals = priceEntry ? (priceEntry.deals || priceEntry.offers || []) : [];
      patch.deals = normalizeItadDeals(rawDeals);
      patch.currency = "EUR";
      return patch;
    }

    const hasExistingEurDeals =
      game.currency === "EUR" && Array.isArray(game.deals) && game.deals.length > 0;
    if (!hasExistingEurDeals) {
      const csFallback = await fetchCheapSharkDealsByTitle(game.title);
      if (csFallback && csFallback.deals.length > 0) {
        patch.deals = csFallback.deals;
        patch.currency = "USD";
        if (!patch.thumb && !game.thumb && csFallback.thumb) {
          patch.thumb = csFallback.thumb;
        }
      }
    }
    return patch;
  }

  if (!resolvedItadId && game.steamAppId) {
    const csMatches = await fetchCheapSharkBySteamAppId(game.steamAppId);
    if (csMatches.length > 0) {
      const csId = csMatches[0].gameID;
      patch.cheapsharkId = String(csId);
      const detailRes = await fetch(`https://www.cheapshark.com/api/1.0/games?id=${csId}`);
      if (detailRes.ok) {
        const data = await detailRes.json();
        if (data.info && data.info.thumb) patch.thumb = data.info.thumb;
        patch.deals = data.deals || [];
        patch.currency = "USD";
        return patch;
      }
    }
  }

  if (game.cheapsharkId) {
    const res = await fetch(`https://www.cheapshark.com/api/1.0/games?id=${game.cheapsharkId}`);
    if (res.ok) {
      const data = await res.json();
      if (data.info && data.info.thumb) patch.thumb = data.info.thumb;
      patch.deals = data.deals || [];
      patch.currency = "USD";
    }
  }
  return patch;
}

async function refreshSingleGame(game) {
  if (!requireAdmin()) return;
  try {
    const patch = await fetchUpdatedFieldsForGame(game);
    await enqueueBacklogMutation(`Refresh ${game.title}`, (list) => {
      const target = list.find((item) => item.id === game.id);
      if (!target) return list;
      Object.assign(target, patch);
      const allDeals = getAllDeals(target);
      const chosenDeal = findSelectedDeal(target, allDeals);
      if (chosenDeal) {
        applyDealToGame(target, chosenDeal);
      }
      return list;
    });
    const updated = backlog.find((item) => item.id === game.id);
    if (updated && currentModalGameId === game.id) {
      updateDealsModalHero(updated);
      renderDealsModalContent(updated);
    }
    setTimeout(() => loadBacklog(true), 22000);
  } catch (err) {
    console.warn(`Errore aggiornamento ${game.title}:`, err);
  }
}

async function refreshAllPrices() {
  if (!requireAdmin()) return;
  const wishlistGames = backlog.filter((g) => g.category === "wishlist" && !isNonStorefrontGame(g));
  if (!wishlistGames.length) return;

  const btn = document.getElementById("btnRefreshAll");
  btn.disabled = true;

  try {
    const patchesById = new Map();
    for (let i = 0; i < wishlistGames.length; i++) {
      btn.textContent = `Aggiorno ${i + 1}/${wishlistGames.length}...`;
      try {
        const patch = await fetchUpdatedFieldsForGame(wishlistGames[i]);
        patchesById.set(wishlistGames[i].id, patch);
      } catch (e) { /* ignora singolo */ }
      await new Promise((r) => setTimeout(r, 200));
    }

    await enqueueBacklogMutation("Refresh wishlist prices & schema", (list) => {
      list.forEach((item) => {
        const patch = patchesById.get(item.id);
        if (patch) {
          Object.assign(item, patch);
          const allDeals = getAllDeals(item);
          const chosen = findSelectedDeal(item, allDeals);
          if (chosen) {
            applyDealToGame(item, chosen);
          }
        }
      });
      return list;
    });

    setTimeout(() => loadBacklog(true), 22000);
  } catch (err) {
    console.error(err);
  } finally {
    btn.textContent = "Aggiorna Prezzi";
    btn.disabled = false;
  }
}

// --- MODAL DETTAGLI, COPERTINA E CONFRONTO ---
function updateDealsModalHero(game) {
  const coverEl = document.getElementById("dealsModalCover");
  const titleEl = document.getElementById("dealsModalTitle");
  const badgesEl = document.getElementById("dealsModalBadges");
  const subtitleEl = document.getElementById("dealsModalSubtitle");

  coverEl.onerror = () => {
    coverEl.onerror = null;
    coverEl.src = FALLBACK_GAME_THUMB;
  };
  coverEl.src = game.thumb || FALLBACK_GAME_THUMB;
  titleEl.textContent = game.title;

  const releaseInfo = getReleaseBadgeInfo(game);
  const allDeals = getAllDeals(game);
  const activeDeal = findSelectedDeal(game, allDeals);
  const currency = activeDeal ? activeDeal.currency : (game.currency || (game.itadId ? "EUR" : "USD"));
  const saleVal = activeDeal ? activeDeal.price : game.salePrice;
  const discountVal = activeDeal ? activeDeal.savings : (game.discount || 0);

  let priceBadgeHtml = `<span class="badge badge-red">Prezzo N/D</span>`;
  if (saleVal !== null && saleVal !== undefined) {
    const cls = discountVal > 0 ? "badge-green" : "badge-blue";
    const discTxt = discountVal > 0 ? ` (-${discountVal}%)` : "";
    priceBadgeHtml = `<span class="badge ${cls}">${formatMoney(saleVal, currency)}${discTxt}</span>`;
  }

  const hypeBadgeHtml = game.hype ? `<span class="badge badge-purple">★ In Hype</span>` : "";
  const platformBadgeHtml = game.ownedPlatform
    ? `<span class="badge ${getPlatformBadgeClass(game.ownedPlatform)}">Launcher: ${escapeHtml(game.ownedPlatform)}</span>`
    : "";
  const sourceBadgeHtml = isNonStorefrontGame(game)
    ? `<span class="badge badge-non-storefront">Altro Storefront · Compilabile a mano</span>`
    : (game.steamAppId ? `<span class="badge badge-blue">Steam ID: ${game.steamAppId}</span>` : "");

  badgesEl.innerHTML = `
    <span class="badge ${releaseInfo.badgeClass}">${releaseInfo.text}</span>
    ${priceBadgeHtml}
    ${hypeBadgeHtml}
    ${platformBadgeHtml}
    ${sourceBadgeHtml}
  `;

  if (activeDeal) {
    subtitleEl.textContent = `Store attivo: ${activeDeal.storeName} · Listino: ${formatMoney(activeDeal.retailPrice, currency)}`;
  } else if (isNonStorefrontGame(game)) {
    subtitleEl.textContent = "Non collegato a storefront digitali PC (esclusiva console, annuncio o titolo manuale). Puoi inserire prezzo e piattaforma qui sotto.";
  } else {
    subtitleEl.textContent = "Nessuna offerta ufficiale rilevata al momento.";
  }
}

async function resolveAndCacheMissingThumb(game) {
  if (game.thumb || isNonStorefrontGame(game)) return;
  try {
    const csResults = await fetchCheapSharkSearch(game.title, 8);
    const thumbMap = buildThumbnailLookup(csResults);
    const resolved = resolveSearchThumb({ title: game.title }, thumbMap);
    if (resolved && resolved !== FALLBACK_GAME_THUMB) {
      if (currentModalGameId === game.id) {
        const coverEl = document.getElementById("dealsModalCover");
        if (coverEl) coverEl.src = resolved;
      }
      if (isAdminVerified) {
        await enqueueBacklogMutation(`Cache cover art for ${game.title}`, (list) => {
          const target = list.find((item) => item.id === game.id);
          if (target) target.thumb = resolved;
          return list;
        });
      }
    }
  } catch (err) {
    console.warn("Copertina non trovata per:", game.title, err);
  }
}

function renderDealsModalContent(game) {
  const bodyEl = document.getElementById("dealsModalBody");
  const countEl = document.getElementById("dealsModalCount");
  const allDeals = getAllDeals(game);
  const activeDeal = findSelectedDeal(game, allDeals);

  if (countEl) {
    countEl.textContent = `${allDeals.length} ${allDeals.length === 1 ? "store" : "store"}`;
  }

  if (!allDeals.length) {
    const msg = isNonStorefrontGame(game)
      ? "Questo gioco non proviene da uno storefront digitale PC automatico (es. esclusiva console o progetto annunciato). Usa il modulo qui sopra per compilare manualmente piattaforma/store e prezzo."
      : "Nessun prezzo ufficiale ancora disponibile (gioco TBA o sincronizzazione ITAD in corso). Usa i pulsanti qui sopra per cercare sui keyshop o inserirne uno manualmente.";
    bodyEl.innerHTML = `<p class='hint'>${msg}</p>`;
    return;
  }

  const orderedDeals = sortDealsForDropdown(allDeals);
  bodyEl.innerHTML = "";

  orderedDeals.forEach((d) => {
    const isActive = activeDeal && activeDeal.uid === d.uid;
    const isPreferred = getPreferredStoreRank(d.storeName) < 3;
    const row = document.createElement("div");
    row.className = `deal-row ${isActive ? "deal-row-active" : ""}`;

    const typeBadge = d.isCustom
      ? `<span class="badge badge-purple">Manuale / Custom</span>`
      : isPreferred
        ? `<span class="badge badge-green">Preferito</span>`
        : `<span class="badge badge-blue">Ufficiale</span>`;

    const selectControlHtml = isAdminVerified
      ? `<button class="btn btn-sm ${isActive ? "btn-success" : "btn-secondary"}" data-action="select">
          ${isActive ? "Attivo" : "Seleziona"}
        </button>`
      : (isActive ? `<span class="badge badge-green">Attivo</span>` : "");

    const removeControlHtml = isAdminVerified && d.isCustom
      ? `<button class="btn btn-sm btn-danger" data-action="remove" title="Rimuovi">&times;</button>`
      : "";

    row.innerHTML = `
      <div>
        <div class="deal-store-title">
          <strong>${escapeHtml(d.storeName)}</strong>
          ${typeBadge}
        </div>
        <div class="hint">Prezzo di listino: ${formatMoney(d.retailPrice, d.currency)}</div>
      </div>
      <div class="deal-actions-right">
        <span class="badge ${d.savings > 0 ? "badge-green" : "badge-blue"}">${formatMoney(d.price, d.currency)} (-${d.savings}%)</span>
        ${selectControlHtml}
        ${d.url ? `<a href="${d.url}" target="_blank" rel="noopener" class="btn btn-sm btn-primary">Apri</a>` : ""}
        ${removeControlHtml}
      </div>
    `;

    const selectBtn = row.querySelector('[data-action="select"]');
    if (selectBtn) {
      selectBtn.addEventListener("click", async () => {
        if (!requireAdmin()) return;
        await enqueueBacklogMutation(`Select ${d.storeName} for ${game.title}`, (list) => {
          const target = list.find((item) => item.id === game.id);
          if (target) applyDealToGame(target, d);
          return list;
        });
        const updated = backlog.find((item) => item.id === game.id);
        if (updated) {
          updateDealsModalHero(updated);
          renderDealsModalContent(updated);
        }
      });
    }

    const removeBtn = row.querySelector('[data-action="remove"]');
    if (removeBtn) {
      removeBtn.addEventListener("click", async () => {
        if (!requireAdmin()) return;
        await enqueueBacklogMutation(`Remove ${d.storeName} from ${game.title}`, (list) => {
          const target = list.find((item) => item.id === game.id);
          if (!target) return list;
          target.customDeals = (target.customDeals || []).filter((c) => c.id !== d.uid);
          const remaining = getAllDeals(target);
          if (remaining.length > 0) {
            applyDealToGame(target, remaining[0]);
          } else {
            target.selectedStoreId = null;
            target.salePrice = null;
            target.retailPrice = null;
            target.discount = 0;
            target.bestStore = "";
          }
          return list;
        });
        const updated = backlog.find((item) => item.id === game.id);
        if (updated) {
          updateDealsModalHero(updated);
          renderDealsModalContent(updated);
        }
      });
    }

    bodyEl.appendChild(row);
  });
}

async function openDealsModal(game, focusRelease = false) {
  currentModalGameId = game.id;
  const modal = document.getElementById("dealsModal");
  const linksEl = document.getElementById("quickSearchLinks");

  document.getElementById("customDealForm").reset();
  document.getElementById("modalReleaseState").value = isGameReleased(game) ? "released" : "unreleased";
  document.getElementById("modalReleaseDate").value = getReleaseDateText(game);
  document.getElementById("modalSteamAppId").value = game.steamAppId || "";
  document.getElementById("modalOwnedPlatform").value = game.ownedPlatform || "";

  linksEl.innerHTML = "";
  getKeyshopSearchLinks(game.title).forEach((site) => {
    const a = document.createElement("a");
    a.href = site.url;
    a.target = "_blank";
    a.rel = "noopener";
    a.className = `btn btn-sm ${site.highlight ? "btn-primary" : "btn-secondary"}`;
    a.textContent = site.name;
    linksEl.appendChild(a);
  });

  updateDealsModalHero(game);
  modal.classList.remove("hidden");
  renderDealsModalContent(game);

  if (!game.thumb) {
    resolveAndCacheMissingThumb(game);
  }

  if (focusRelease) {
    document.getElementById("modalReleaseDate").focus();
  }
}

// --- HELPER COLOR CODING OWNED ---
function getOwnedStatusSelectClass(status) {
  switch (status) {
    case "Ongoing":
    case "Playing":
      return "select-blue";
    case "Hold":
      return "select-amber";
    case "Dropped":
      return "select-red";
    case "Completed":
      return "select-green";
    case "Not Played":
    default:
      return "select-grey";
  }
}

// --- MOTORE STATISTICHE PER CATEGORIE, GRAFICI & STRUMENTI ---
function getGameEffectiveFinancials(game) {
  const allDeals = getAllDeals(game);
  const activeDeal = findSelectedDeal(game, allDeals);
  const currency = activeDeal ? activeDeal.currency : (game.currency || (game.itadId ? "EUR" : "USD"));
  const rawSale = activeDeal ? activeDeal.price : game.salePrice;
  const rawRetail = activeDeal ? activeDeal.retailPrice : game.retailPrice;
  const savings = activeDeal ? activeDeal.savings : (game.discount || 0);
  const storeName = activeDeal ? activeDeal.storeName : (game.bestStore || "");

  const saleEur = rawSale !== null && rawSale !== undefined ? toEurAmount(rawSale, currency) : null;
  const retailEur = rawRetail !== null && rawRetail !== undefined
    ? toEurAmount(rawRetail, currency)
    : saleEur;
  const savedEur = saleEur !== null && retailEur !== null ? Math.max(0, retailEur - saleEur) : 0;

  return {
    saleEur,
    retailEur,
    savedEur,
    savings,
    storeName,
    allDeals
  };
}

function computeMedian(numbers) {
  if (!numbers.length) return 0;
  const sorted = [...numbers].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 !== 0
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

function extractReleaseYear(game) {
  if (game.releaseDateISO && /^\d{4}/.test(game.releaseDateISO)) {
    return parseInt(game.releaseDateISO.slice(0, 4), 10);
  }
  const text = getReleaseDateText(game);
  const match = text.match(/\b(19\d{2}|20\d{2})\b/);
  if (match) {
    return parseInt(match[1], 10);
  }
  return null;
}

function buildDonutSvg(segments) {
  const total = segments.reduce((acc, s) => acc + s.count, 0);
  const radius = 58;
  const circumference = 2 * Math.PI * radius;

  if (total === 0) {
    return `
      <svg viewBox="0 0 156 156" width="156" height="156">
        <circle cx="78" cy="78" r="${radius}" fill="none" stroke="#263244" stroke-width="18" />
      </svg>
    `;
  }

  let cumulative = 0;
  const circles = segments
    .filter((s) => s.count > 0)
    .map((s) => {
      const len = (s.count / total) * circumference;
      const offset = -cumulative;
      cumulative += len;
      return `<circle cx="78" cy="78" r="${radius}" fill="none" stroke="${s.color}" stroke-width="18" stroke-dasharray="${len.toFixed(2)} ${circumference.toFixed(2)}" stroke-dashoffset="${offset.toFixed(2)}" transform="rotate(-90 78 78)" />`;
    })
    .join("");

  return `
    <svg viewBox="0 0 156 156" width="156" height="156">
      <circle cx="78" cy="78" r="${radius}" fill="none" stroke="#1a2333" stroke-width="18" />
      ${circles}
    </svg>
  `;
}

function renderDistributionBarsHtml(items, barColor = "var(--blue-solid)") {
  const maxVal = Math.max(1, ...items.map((i) => i.count));
  const total = items.reduce((acc, i) => acc + i.count, 0);

  return items
    .map((item) => {
      const widthPct = Math.round((item.count / maxVal) * 100);
      const sharePct = total > 0 ? Math.round((item.count / total) * 100) : 0;
      const fill = item.color || barColor;
      const suffix = item.extraText ? ` · ${item.extraText}` : "";
      return `
        <div class="dist-bar-item">
          <div class="dist-bar-meta">
            <span class="dist-bar-name">${escapeHtml(item.label)}</span>
            <span class="dist-bar-val">${item.count} (${sharePct}%)${suffix}</span>
          </div>
          <div class="dist-bar-track">
            <div class="dist-bar-fill" style="width: ${widthPct}%; background: ${fill};"></div>
          </div>
        </div>
      `;
    })
    .join("");
}

function updateBacklogSimulator() {
  const hoursPerWeek = parseInt(document.getElementById("simHoursPerWeek").value, 10) || 10;
  const avgGameHours = parseInt(document.getElementById("simAvgGameHours").value, 10) || 25;

  document.getElementById("simHoursPerWeekVal").textContent = `${hoursPerWeek} ore/sett.`;
  document.getElementById("simAvgGameHoursVal").textContent = `${avgGameHours} ore/gioco`;

  const ownedGames = backlog.filter((g) => g.category === "owned");
  const wishlistGames = backlog.filter((g) => g.category === "wishlist");
  const unfinishedOwned = ownedGames.filter((g) => {
    const st = g.status === "Playing" ? "Ongoing" : (g.status || "Not Played");
    return st !== "Completed" && st !== "Dropped";
  });

  const ownedHours = unfinishedOwned.length * avgGameHours;
  const wishlistHours = wishlistGames.length * avgGameHours;
  const totalHours = ownedHours + wishlistHours;

  document.getElementById("simTotalHoursBadge").textContent = `${totalHours.toLocaleString("it-IT")} ore totali`;

  const formatDuration = (hours) => {
    if (hours === 0) return "0 settimane (già in pari!)";
    const weeks = hours / hoursPerWeek;
    if (weeks < 8) return `${Math.ceil(weeks)} settimane`;
    const months = weeks / 4.345;
    if (months < 24) return `${months.toFixed(1)} mesi`;
    return `${(months / 12).toFixed(1)} anni`;
  };

  document.getElementById("simOutputBox").innerHTML = `
    <div><strong>Backlog Owned da finire (${unfinishedOwned.length} giochi):</strong> ${ownedHours.toLocaleString("it-IT")} ore &rarr; <span style="color: var(--green-text); font-weight: 700;">${formatDuration(ownedHours)}</span></div>
    <div><strong>Se comprassi tutta la Wishlist (+${wishlistGames.length} giochi):</strong> +${wishlistHours.toLocaleString("it-IT")} ore &rarr; <span style="color: var(--amber-text); font-weight: 700;">${formatDuration(totalHours)} complessivi</span></div>
  `;
}

function spinDestinyRoulette() {
  const mode = document.getElementById("rouletteMode").value;
  const resultBox = document.getElementById("rouletteResult");

  let pool = [];
  if (mode === "OWNED_UNPLAYED") {
    pool = backlog.filter((g) => g.category === "owned" && (!g.status || g.status === "Not Played"));
  } else if (mode === "OWNED_HYPE_UNPLAYED") {
    pool = backlog.filter((g) => g.category === "owned" && g.hype && (!g.status || g.status === "Not Played"));
  } else if (mode === "WISHLIST_DISCOUNT") {
    pool = backlog.filter((g) => {
      if (g.category !== "wishlist") return false;
      const fin = getGameEffectiveFinancials(g);
      return fin.savings > 0;
    });
  } else if (mode === "HYPE_ANY") {
    pool = backlog.filter((g) => g.hype);
  } else {
    pool = [...backlog];
  }

  if (!pool.length) {
    resultBox.innerHTML = `<p class="hint">Nessun gioco disponibile in questa categoria per l'estrazione.</p>`;
    return;
  }

  const picked = pool[Math.floor(Math.random() * pool.length)];
  const fin = getGameEffectiveFinancials(picked);
  const catBadge = picked.category === "owned"
    ? `<span class="badge badge-green">Owned · ${picked.status || "Not Played"}</span>`
    : `<span class="badge badge-blue">Wishlist · ${fin.saleEur !== null ? formatMoney(fin.saleEur, "EUR") : "TBA"}</span>`;
  const hypeBadge = picked.hype ? `<span class="badge badge-purple">★ Hype</span>` : "";
  const platBadge = picked.category === "owned" && picked.ownedPlatform
    ? `<span class="badge ${getPlatformBadgeClass(picked.ownedPlatform)}">${escapeHtml(picked.ownedPlatform)}</span>`
    : "";

  resultBox.innerHTML = `
    <div class="roulette-picked">
      <img src="${picked.thumb || FALLBACK_GAME_THUMB}" alt="" onerror="this.onerror=null;this.src='${FALLBACK_GAME_THUMB}'" />
      <div class="roulette-picked-info">
        <strong style="font-size: 1rem;">${escapeHtml(picked.title)}</strong>
        <div style="display: flex; gap: 0.45rem; flex-wrap: wrap;">
          ${catBadge}
          ${platBadge}
          ${hypeBadge}
        </div>
        <div>
          <button id="btnOpenPickedDetails" class="btn btn-sm btn-secondary">Apri Dettagli & Store</button>
        </div>
      </div>
    </div>
  `;

  document.getElementById("btnOpenPickedDetails").addEventListener("click", () => {
    openDealsModal(picked, false);
  });
}

function renderStats() {
  const allWishlist = backlog.filter((g) => g.category === "wishlist");
  const allOwned = backlog.filter((g) => g.category === "owned");
  const totalGames = backlog.length;

  // --- RACCOLTA METRICHE WISHLIST ---
  let wishRetailTotal = 0;
  let wishSaleTotal = 0;
  let wishReleasedSaleTotal = 0;
  let wishUnreleasedSaleTotal = 0;
  let wishPricedCount = 0;
  let wishDiscountedCount = 0;
  let wishDiscountSum = 0;
  let wishSavedEurSum = 0;
  let totalTrackedOffers = 0;
  const wishPricesList = [];

  let bestPctGame = null;
  let bestPctVal = 0;
  let bestPctFin = null;

  let bestEurGame = null;
  let bestEurVal = 0;
  let bestEurFin = null;

  let mostExpensiveWish = null;
  let mostExpensivePrice = -1;
  let cheapestWish = null;
  let cheapestPrice = Number.POSITIVE_INFINITY;

  let widestSpreadGame = null;
  let widestSpreadVal = -1;
  let widestSpreadInfo = null;

  const storeCounts = new Map();

  allWishlist.forEach((g) => {
    const fin = getGameEffectiveFinancials(g);
    const released = isGameReleased(g);
    totalTrackedOffers += fin.allDeals.length;

    if (fin.storeName) {
      storeCounts.set(fin.storeName, (storeCounts.get(fin.storeName) || 0) + 1);
    }

    if (fin.allDeals.length >= 2) {
      const minD = fin.allDeals[0];
      const maxD = fin.allDeals[fin.allDeals.length - 1];
      const spread = toEurAmount(maxD.price, maxD.currency) - toEurAmount(minD.price, minD.currency);
      if (spread > widestSpreadVal) {
        widestSpreadVal = spread;
        widestSpreadGame = g;
        widestSpreadInfo = {
          minStore: minD.storeName,
          minPrice: toEurAmount(minD.price, minD.currency),
          maxStore: maxD.storeName,
          maxPrice: toEurAmount(maxD.price, maxD.currency)
        };
      }
    }

    if (fin.saleEur !== null) {
      wishPricedCount++;
      wishPricesList.push(fin.saleEur);
      wishSaleTotal += fin.saleEur;
      const retail = fin.retailEur !== null ? fin.retailEur : fin.saleEur;
      wishRetailTotal += retail;

      if (released) {
        wishReleasedSaleTotal += fin.saleEur;
      } else {
        wishUnreleasedSaleTotal += fin.saleEur;
      }

      if (fin.saleEur > mostExpensivePrice) {
        mostExpensivePrice = fin.saleEur;
        mostExpensiveWish = g;
      }
      if (fin.saleEur < cheapestPrice) {
        cheapestPrice = fin.saleEur;
        cheapestWish = g;
      }
    }

    if (fin.savings > 0) {
      wishDiscountedCount++;
      wishDiscountSum += fin.savings;
      wishSavedEurSum += fin.savedEur;

      if (fin.savings > bestPctVal) {
        bestPctVal = fin.savings;
        bestPctGame = g;
        bestPctFin = fin;
      }
      if (fin.savedEur > bestEurVal) {
        bestEurVal = fin.savedEur;
        bestEurGame = g;
        bestEurFin = fin;
      }
    }
  });

  const wishPotentialSavings = Math.max(0, wishRetailTotal - wishSaleTotal);
  const wishGlobalDiscountPct = wishRetailTotal > 0 ? Math.round((wishPotentialSavings / wishRetailTotal) * 100) : 0;
  const avgDiscountActive = wishDiscountedCount > 0 ? Math.round(wishDiscountSum / wishDiscountedCount) : 0;
  const avgSavedEurActive = wishDiscountedCount > 0 ? (wishSavedEurSum / wishDiscountedCount) : 0;
  const wishMeanPrice = wishPricedCount > 0 ? (wishSaleTotal / wishPricedCount) : 0;
  const wishMedianPrice = computeMedian(wishPricesList);

  // --- RACCOLTA METRICHE OWNED ---
  let ownedRetailValue = 0;
  let ownedFreeValue = 0;
  let ownedFreeCount = 0;
  let topFreeGame = null;
  let topFreeValue = -1;

  let pileOfShameCount = 0;
  let pileOfShameHypeCount = 0;
  let pileOfShameValue = 0;

  const statusCounts = {
    Completed: 0,
    Ongoing: 0,
    "Not Played": 0,
    Hold: 0,
    Dropped: 0
  };

  const platformCounts = new Map();
  let ownedUnassignedPlatformCount = 0;

  allOwned.forEach((g) => {
    const fin = getGameEffectiveFinancials(g);
    const val = fin.retailEur !== null ? fin.retailEur : (fin.saleEur || 0);
    ownedRetailValue += val;

    if (g.free) {
      ownedFreeCount++;
      ownedFreeValue += val;
      if (val > topFreeValue) {
        topFreeValue = val;
        topFreeGame = g;
      }
    }

    const st = g.status === "Playing" ? "Ongoing" : (g.status || "Not Played");
    if (statusCounts[st] !== undefined) {
      statusCounts[st]++;
    } else {
      statusCounts["Not Played"]++;
    }

    if (st === "Not Played") {
      pileOfShameCount++;
      pileOfShameValue += val;
      if (g.hype) pileOfShameHypeCount++;
    }

    const plat = (g.ownedPlatform || "").trim();
    if (plat) {
      platformCounts.set(plat, (platformCounts.get(plat) || 0) + 1);
    } else {
      ownedUnassignedPlatformCount++;
    }
  });

  const ownedPaidCount = allOwned.length - ownedFreeCount;
  const ownedPaidValue = Math.max(0, ownedRetailValue - ownedFreeValue);
  const ownedRatioPct = totalGames > 0 ? Math.round((allOwned.length / totalGames) * 100) : 0;
  const freeRatioPct = allOwned.length > 0 ? Math.round((ownedFreeCount / allOwned.length) * 100) : 0;

  const startedOwnedCount = allOwned.length - statusCounts["Not Played"];
  const realCompletionPct = startedOwnedCount > 0 ? Math.round((statusCounts.Completed / startedOwnedCount) * 100) : 0;
  const globalCompletionPct = allOwned.length > 0 ? Math.round((statusCounts.Completed / allOwned.length) * 100) : 0;

  // --- CATEGORIA 1: FINANZA, PREZZI & SCONTI WISHLIST ---
  const recordCompareCardHtml = `
    <article class="kpi-card">
      <div class="kpi-header">
        <span class="stats-eyebrow">Sconto % Record vs. Risparmio € Record</span>
        <span class="badge badge-green">Confronto Top Saldi</span>
      </div>
      <div class="kpi-versus-split">
        <div id="boxBestPctRecord" class="kpi-versus-box ${bestPctGame ? "is-clickable" : ""}" title="${bestPctGame ? "Clicca per aprire la scheda" : ""}">
          <span class="kpi-versus-label" style="color: var(--green-text);">Taglio % Maggiore</span>
          <span class="kpi-versus-num">${bestPctGame ? `-${bestPctVal}%` : "N/D"}</span>
          <span class="kpi-versus-game">${bestPctGame ? `${escapeHtml(bestPctGame.title)} (${formatMoney(bestPctFin.saleEur, "EUR")})` : "Nessun saldo"}</span>
        </div>
        <div id="boxBestEurRecord" class="kpi-versus-box ${bestEurGame ? "is-clickable" : ""}" title="${bestEurGame ? "Clicca per aprire la scheda" : ""}">
          <span class="kpi-versus-label" style="color: var(--cyan-text);">Risparmio € Maggiore</span>
          <span class="kpi-versus-num">${bestEurGame ? `-${formatMoney(bestEurVal, "EUR")}` : "N/D"}</span>
          <span class="kpi-versus-game">${bestEurGame ? `${escapeHtml(bestEurGame.title)} (-${bestEurFin.savings}%)` : "Nessun saldo"}</span>
        </div>
      </div>
    </article>
  `;

  const meanVsMedianCardHtml = `
    <article class="kpi-card">
      <div class="kpi-header">
        <span class="stats-eyebrow">Prezzo Medio vs. Mediano</span>
        <span class="badge badge-blue">${wishPricedCount} prezzati</span>
      </div>
      <div class="kpi-versus-split">
        <div class="kpi-versus-box">
          <span class="kpi-versus-label">Prezzo Medio</span>
          <span class="kpi-versus-num">${formatMoney(wishMeanPrice, "EUR")}</span>
          <span class="kpi-versus-game">Più caro: ${mostExpensiveWish ? formatMoney(mostExpensivePrice, "EUR") : "N/D"}</span>
        </div>
        <div class="kpi-versus-box">
          <span class="kpi-versus-label">Prezzo Mediano</span>
          <span class="kpi-versus-num">${formatMoney(wishMedianPrice, "EUR")}</span>
          <span class="kpi-versus-game">Più economico: ${cheapestWish ? formatMoney(cheapestPrice, "EUR") : "N/D"}</span>
        </div>
      </div>
    </article>
  `;

  document.getElementById("statsFinanceKpis").innerHTML = `
    <article class="kpi-card">
      <div class="kpi-header">
        <span class="stats-eyebrow">Totale Wishlist Scontato</span>
        <span class="badge badge-green">-${formatMoney(wishPotentialSavings, "EUR")} (-${wishGlobalDiscountPct}%)</span>
      </div>
      <div class="kpi-value">${formatMoney(wishSaleTotal, "EUR")}</div>
      <div class="kpi-sub">Listino pieno: <strong>${formatMoney(wishRetailTotal, "EUR")}</strong> · Già usciti: <strong>${formatMoney(wishReleasedSaleTotal, "EUR")}</strong> · Futuri: <strong>${formatMoney(wishUnreleasedSaleTotal, "EUR")}</strong></div>
    </article>

    ${recordCompareCardHtml}
    ${meanVsMedianCardHtml}

    <article class="kpi-card">
      <div class="kpi-header">
        <span class="stats-eyebrow">Densità Saldi & Risparmio Medio</span>
        <span class="badge badge-green">${wishDiscountedCount}/${allWishlist.length} in saldo</span>
      </div>
      <div class="kpi-value">-${avgDiscountActive}% <span style="font-size: 1rem; font-weight: 600; color: var(--text-muted);">(${formatMoney(avgSavedEurActive, "EUR")}/gioco)</span></div>
      <div class="kpi-sub"><strong>${totalTrackedOffers}</strong> offerte store monitorate · Quota wishlist scontata: <strong>${allWishlist.length > 0 ? Math.round((wishDiscountedCount / allWishlist.length) * 100) : 0}%</strong></div>
    </article>
  `;

  if (bestPctGame) {
    document.getElementById("boxBestPctRecord").addEventListener("click", () => openDealsModal(bestPctGame, false));
  }
  if (bestEurGame) {
    document.getElementById("boxBestEurRecord").addEventListener("click", () => openDealsModal(bestEurGame, false));
  }

  const priceBuckets = [
    { label: "Sotto i 5€ (Affari lampo)", count: 0, color: "#22c55e" },
    { label: "5€ – 15€", count: 0, color: "#3b82f6" },
    { label: "15€ – 30€", count: 0, color: "#60a5fa" },
    { label: "30€ – 50€", count: 0, color: "#a855f7" },
    { label: "Oltre 50€ (Tripla A)", count: 0, color: "#f59e0b" },
    { label: "TBA / Prezzo N/D", count: 0, color: "#64748b" }
  ];

  allWishlist.forEach((g) => {
    const fin = getGameEffectiveFinancials(g);
    if (fin.saleEur === null) priceBuckets[5].count++;
    else if (fin.saleEur < 5) priceBuckets[0].count++;
    else if (fin.saleEur < 15) priceBuckets[1].count++;
    else if (fin.saleEur < 30) priceBuckets[2].count++;
    else if (fin.saleEur <= 50) priceBuckets[3].count++;
    else priceBuckets[4].count++;
  });

  const discountBuckets = [
    { label: "Prezzo pieno (0%)", count: 0, color: "#64748b" },
    { label: "Sconto lieve (1% – 25%)", count: 0, color: "#3b82f6" },
    { label: "Buon affare (26% – 50%)", count: 0, color: "#a855f7" },
    { label: "Occasione (51% – 75%)", count: 0, color: "#22c55e" },
    { label: "Sconto estremo (> 75%)", count: 0, color: "#fbbf24" }
  ];

  allWishlist.forEach((g) => {
    const fin = getGameEffectiveFinancials(g);
    if (fin.savings <= 0) discountBuckets[0].count++;
    else if (fin.savings <= 25) discountBuckets[1].count++;
    else if (fin.savings <= 50) discountBuckets[2].count++;
    else if (fin.savings <= 75) discountBuckets[3].count++;
    else discountBuckets[4].count++;
  });

  const paidSharePct = wishRetailTotal > 0 ? Math.round((wishSaleTotal / wishRetailTotal) * 100) : 100;
  const savedSharePct = Math.max(0, 100 - paidSharePct);

  document.getElementById("statsFinanceCharts").innerHTML = `
    <article class="card stats-chart-card">
      <div class="stats-card-header">
        <div>
          <span class="stats-eyebrow">Impatto Sconti</span>
          <h3>Listino Pieno vs. Spesa Scontata</h3>
        </div>
        <span class="badge badge-green">Risparmio ${savedSharePct}%</span>
      </div>
      <div class="stacked-compare-bar">
        <div class="stacked-compare-seg" style="width: ${paidSharePct}%; background: var(--blue-solid);" title="Spesa attuale: ${formatMoney(wishSaleTotal, "EUR")}"></div>
        <div class="stacked-compare-seg" style="width: ${savedSharePct}%; background: var(--green-solid);" title="Risparmio attivo: ${formatMoney(wishPotentialSavings, "EUR")}"></div>
      </div>
      <div class="stacked-compare-legend">
        <span><span class="legend-dot" style="display:inline-block; background: var(--blue-solid); margin-right: 6px;"></span>Da pagare ora: <strong>${formatMoney(wishSaleTotal, "EUR")}</strong> (${paidSharePct}%)</span>
        <span><span class="legend-dot" style="display:inline-block; background: var(--green-solid); margin-right: 6px;"></span>Scontato: <strong>-${formatMoney(wishPotentialSavings, "EUR")}</strong> (${savedSharePct}%)</span>
      </div>
      <div class="kpi-sub">
        Estremi wishlist: <strong>${mostExpensiveWish ? escapeHtml(mostExpensiveWish.title) : "N/D"}</strong> (${mostExpensiveWish ? formatMoney(mostExpensivePrice, "EUR") : "N/D"}) vs. <strong>${cheapestWish ? escapeHtml(cheapestWish.title) : "N/D"}</strong> (${cheapestWish ? formatMoney(cheapestPrice, "EUR") : "N/D"}).
      </div>
    </article>

    <article class="card stats-chart-card">
      <div class="stats-card-header">
        <div>
          <span class="stats-eyebrow">Budget & Fascia</span>
          <h3>Distribuzione Prezzi Wishlist</h3>
        </div>
        <span class="badge badge-purple">EUR €</span>
      </div>
      <div class="dist-bars">${renderDistributionBarsHtml(priceBuckets)}</div>
    </article>

    <article class="card stats-chart-card">
      <div class="stats-card-header">
        <div>
          <span class="stats-eyebrow">Intensità Saldi</span>
          <h3>Distribuzione Sconti Wishlist</h3>
        </div>
        <span class="badge badge-green">${wishDiscountedCount}/${allWishlist.length} scontati</span>
      </div>
      <div class="dist-bars">${renderDistributionBarsHtml(discountBuckets)}</div>
    </article>
  `;

  // --- CATEGORIA 2: STOREFRONT, PIATTAFORME & LAUNCHER ---
  const sortedWishlistStores = [...storeCounts.entries()].sort((a, b) => b[1] - a[1]);
  const topWishStore = sortedWishlistStores[0] || null;
  const secondWishStore = sortedWishlistStores[1] || null;

  const sortedOwnedPlatforms = [...platformCounts.entries()].sort((a, b) => b[1] - a[1]);
  const topOwnedPlatform = sortedOwnedPlatforms[0] || null;

  document.getElementById("statsStoreKpis").innerHTML = `
    <article class="kpi-card">
      <div class="kpi-header">
        <span class="stats-eyebrow">Store Dominante (Wishlist)</span>
        <span class="badge badge-blue">${storeCounts.size} store attivi</span>
      </div>
      <div class="kpi-value">${topWishStore ? escapeHtml(topWishStore[0]) : "N/D"}</div>
      <div class="kpi-sub">
        ${topWishStore
          ? `Miglior prezzo su <strong>${topWishStore[1]}</strong> titoli${secondWishStore ? ` · Secondo: <strong>${escapeHtml(secondWishStore[0])}</strong> (${secondWishStore[1]})` : ""}`
          : "Nessuno store attivo rilevato in wishlist."}
      </div>
    </article>

    <article id="kpiSpreadCard" class="kpi-card ${widestSpreadGame && widestSpreadVal > 0.05 ? "kpi-card-clickable" : ""}">
      <div class="kpi-header">
        <span class="stats-eyebrow">Spread Massimo tra Store</span>
        <span class="badge badge-green">${widestSpreadGame && widestSpreadVal > 0.05 ? `+${formatMoney(widestSpreadVal, "EUR")}` : "€0.00"}</span>
      </div>
      <div class="kpi-value">${widestSpreadGame && widestSpreadVal > 0.05 ? escapeHtml(widestSpreadGame.title) : "Nessun divario"}</div>
      <div class="kpi-sub">
        ${widestSpreadGame && widestSpreadVal > 0.05
          ? `Da <strong>${formatMoney(widestSpreadInfo.minPrice, "EUR")}</strong> (${escapeHtml(widestSpreadInfo.minStore)}) fino a <strong>${formatMoney(widestSpreadInfo.maxPrice, "EUR")}</strong> (${escapeHtml(widestSpreadInfo.maxStore)})`
          : "Nessuna differenza rilevante tra gli store monitorati."}
      </div>
    </article>

    <article class="kpi-card">
      <div class="kpi-header">
        <span class="stats-eyebrow">Launcher Principale (Owned)</span>
        <span class="badge badge-cyan">${platformCounts.size} piattaforme</span>
      </div>
      <div class="kpi-value">${topOwnedPlatform ? escapeHtml(topOwnedPlatform[0]) : "Non assegnato"}</div>
      <div class="kpi-sub">
        ${topOwnedPlatform
          ? `<strong>${topOwnedPlatform[1]}</strong> giochi assegnati (${Math.round((topOwnedPlatform[1] / Math.max(1, allOwned.length)) * 100)}%) · Da assegnare: <strong>${ownedUnassignedPlatformCount}</strong>`
          : `Tutti i <strong>${ownedUnassignedPlatformCount}</strong> giochi Owned sono ancora senza piattaforma assegnata.`}
      </div>
    </article>
  `;

  if (widestSpreadGame && widestSpreadVal > 0.05) {
    document.getElementById("kpiSpreadCard").addEventListener("click", () => openDealsModal(widestSpreadGame, false));
  }

  const storeDistItems = sortedWishlistStores.slice(0, 7).map(([store, count]) => ({
    label: store,
    count,
    color: getPreferredStoreRank(store) < 3 ? "var(--green-solid)" : "var(--blue-solid)"
  }));

  const platformDistItems = sortedOwnedPlatforms.slice(0, 8).map(([plat, count]) => ({
    label: plat,
    count,
    color: plat.toLowerCase().includes("steam")
      ? "#3b82f6"
      : plat.toLowerCase().includes("gog")
        ? "#a855f7"
        : plat.toLowerCase().includes("amazon")
          ? "#06b6d4"
          : plat.toLowerCase().includes("emul")
            ? "#f59e0b"
            : "#22c55e"
  }));
  if (ownedUnassignedPlatformCount > 0) {
    platformDistItems.push({
      label: "Non assegnata",
      count: ownedUnassignedPlatformCount,
      color: "#64748b"
    });
  }

  document.getElementById("statsStoreCharts").innerHTML = `
    <article class="card stats-chart-card">
      <div class="stats-card-header">
        <div>
          <span class="stats-eyebrow">Confronto Piattaforme</span>
          <h3>Store Migliori nella Wishlist</h3>
        </div>
        <span class="badge badge-blue">${storeCounts.size} store</span>
      </div>
      <div class="dist-bars">
        ${storeDistItems.length ? renderDistributionBarsHtml(storeDistItems) : "<p class='hint'>Nessuno store ancora associato ai giochi in wishlist.</p>"}
      </div>
    </article>

    <article class="card stats-chart-card">
      <div class="stats-card-header">
        <div>
          <span class="stats-eyebrow">Libreria Posseduta</span>
          <h3>Giochi Owned per Piattaforma / Launcher</h3>
        </div>
        <span class="badge badge-cyan">${allOwned.length} giochi</span>
      </div>
      <div class="dist-bars">
        ${platformDistItems.length ? renderDistributionBarsHtml(platformDistItems) : "<p class='hint'>Nessun gioco nella sezione Owned.</p>"}
      </div>
    </article>
  `;

  // --- CATEGORIA 3: LIBRERIA OWNED, VALORE & COMPLETAMENTO ---
  const topFreeCardHtml = topFreeGame
    ? `
      <article id="kpiTopFreeCard" class="kpi-card kpi-card-clickable" title="Clicca per aprire la scheda">
        <div class="kpi-header">
          <span class="stats-eyebrow">Top Gioco Riscattato Gratis</span>
          <span class="badge badge-green">${formatMoney(topFreeValue, "EUR")}</span>
        </div>
        <div class="kpi-best-deal-body">
          <img src="${topFreeGame.thumb || FALLBACK_GAME_THUMB}" alt="" onerror="this.onerror=null;this.src='${FALLBACK_GAME_THUMB}'" />
          <div>
            <div class="kpi-best-deal-title">${escapeHtml(topFreeGame.title)}</div>
            <div class="kpi-sub">
              ${topFreeGame.ownedPlatform ? `Launcher: <strong>${escapeHtml(topFreeGame.ownedPlatform)}</strong> · ` : ""}Media giochi gratis: <strong>${formatMoney(ownedFreeCount > 0 ? ownedFreeValue / ownedFreeCount : 0, "EUR")}</strong>
            </div>
          </div>
        </div>
      </article>
    `
    : `
      <article class="kpi-card">
        <div class="kpi-header">
          <span class="stats-eyebrow">Top Gioco Riscattato Gratis</span>
          <span class="badge badge-neutral">0 Free</span>
        </div>
        <div class="kpi-value">Nessun gioco Free</div>
        <div class="kpi-sub">Segna <strong>Free = Yes</strong> sui titoli riscattati gratuitamente per tracciarli qui.</div>
      </article>
    `;

  document.getElementById("statsOwnedKpis").innerHTML = `
    <article class="kpi-card">
      <div class="kpi-header">
        <span class="stats-eyebrow">Patrimonio Libreria Owned</span>
        <span class="badge badge-blue">${ownedRatioPct}% del Backlog</span>
      </div>
      <div class="kpi-value">${formatMoney(ownedRetailValue, "EUR")}</div>
      <div class="kpi-progress-track">
        <div class="kpi-progress-fill" style="width: ${ownedRatioPct}%; background: var(--green-solid);"></div>
      </div>
      <div class="kpi-sub"><strong>${allOwned.length}</strong> Owned vs. <strong>${allWishlist.length}</strong> Wishlist · Riscattati gratis: <strong style="color: var(--green-text);">${formatMoney(ownedFreeValue, "EUR")}</strong></div>
    </article>

    <article class="kpi-card">
      <div class="kpi-header">
        <span class="stats-eyebrow">Completion Rate Reale vs. Globale</span>
        <span class="badge badge-green">${statusCounts.Completed} completati</span>
      </div>
      <div class="kpi-versus-split">
        <div class="kpi-versus-box">
          <span class="kpi-versus-label" style="color: var(--green-text);">Sui Giochi Iniziati</span>
          <span class="kpi-versus-num">${realCompletionPct}%</span>
          <span class="kpi-versus-game">${statusCounts.Completed} su ${startedOwnedCount} avviati</span>
        </div>
        <div class="kpi-versus-box">
          <span class="kpi-versus-label">Sul Totale Libreria</span>
          <span class="kpi-versus-num">${globalCompletionPct}%</span>
          <span class="kpi-versus-game">${statusCounts.Completed} su ${allOwned.length} totali</span>
        </div>
      </div>
    </article>

    ${topFreeCardHtml}

    <article class="kpi-card">
      <div class="kpi-header">
        <span class="stats-eyebrow">Pile of Shame & Sospesi</span>
        <span class="badge badge-red">${pileOfShameCount} Not Played</span>
      </div>
      <div class="kpi-value">${formatMoney(pileOfShameValue, "EUR")}</div>
      <div class="kpi-sub">Mai avviati: <strong>${pileOfShameCount}</strong> (di cui <strong>${pileOfShameHypeCount}</strong> ★ Hype) · Hold: <strong>${statusCounts.Hold}</strong> · Dropped: <strong>${statusCounts.Dropped}</strong></div>
    </article>
  `;

  if (topFreeGame) {
    document.getElementById("kpiTopFreeCard").addEventListener("click", () => openDealsModal(topFreeGame, false));
  }

  const donutStatusSegments = [
    { label: "Completed", count: statusCounts.Completed, color: "#22c55e" },
    { label: "Ongoing", count: statusCounts.Ongoing, color: "#3b82f6" },
    { label: "Not Played", count: statusCounts["Not Played"], color: "#64748b" },
    { label: "Hold", count: statusCounts.Hold, color: "#f59e0b" },
    { label: "Dropped", count: statusCounts.Dropped, color: "#ef4444" }
  ];

  const donutStatusLegendHtml = donutStatusSegments
    .map((seg) => {
      const pct = allOwned.length > 0 ? Math.round((seg.count / allOwned.length) * 100) : 0;
      return `
        <div class="donut-legend-row">
          <div class="donut-legend-left">
            <span class="legend-dot" style="background: ${seg.color};"></span>
            <span>${seg.label}</span>
          </div>
          <strong>${seg.count} <span style="color: var(--text-muted); font-weight: 400;">(${pct}%)</span></strong>
        </div>
      `;
    })
    .join("");

  const donutFreeSegments = [
    { label: `Gratis (${formatMoney(ownedFreeValue, "EUR")})`, count: ownedFreeCount, color: "#22c55e" },
    { label: `Acquistati (${formatMoney(ownedPaidValue, "EUR")})`, count: ownedPaidCount, color: "#3b82f6" }
  ];

  const donutFreeLegendHtml = donutFreeSegments
    .map((seg) => {
      const pct = allOwned.length > 0 ? Math.round((seg.count / allOwned.length) * 100) : 0;
      return `
        <div class="donut-legend-row">
          <div class="donut-legend-left">
            <span class="legend-dot" style="background: ${seg.color};"></span>
            <span>${seg.label}</span>
          </div>
          <strong>${seg.count} <span style="color: var(--text-muted); font-weight: 400;">(${pct}%)</span></strong>
        </div>
      `;
    })
    .join("");

  document.getElementById("statsOwnedCharts").innerHTML = `
    <article class="card stats-chart-card">
      <div class="stats-card-header">
        <div>
          <span class="stats-eyebrow">Avanzamento</span>
          <h3>Distribuzione Stati di Gioco</h3>
        </div>
        <span class="badge badge-green">${statusCounts.Ongoing} in corso</span>
      </div>
      <div class="donut-layout">
        <div class="donut-svg-wrap">
          ${buildDonutSvg(donutStatusSegments)}
          <div class="donut-center-label">
            <span class="donut-center-pct">${realCompletionPct}%</span>
            <span class="donut-center-sub">Reale</span>
          </div>
        </div>
        <div class="donut-legend">${donutStatusLegendHtml}</div>
      </div>
    </article>

    <article class="card stats-chart-card">
      <div class="stats-card-header">
        <div>
          <span class="stats-eyebrow">Origine Libreria</span>
          <h3>Giochi Gratis vs. Acquistati</h3>
        </div>
        <span class="badge badge-blue">${freeRatioPct}% gratis</span>
      </div>
      <div class="donut-layout">
        <div class="donut-svg-wrap">
          ${buildDonutSvg(donutFreeSegments)}
          <div class="donut-center-label">
            <span class="donut-center-pct">${freeRatioPct}%</span>
            <span class="donut-center-sub">Free</span>
          </div>
        </div>
        <div class="donut-legend">${donutFreeLegendHtml}</div>
      </div>
    </article>
  `;

  // --- CATEGORIA 4: HYPE, CRONOLOGIA & STRUMENTI INTERATTIVI ---
  const hypeWishlist = allWishlist.filter((g) => g.hype);
  const hypeOwned = allOwned.filter((g) => g.hype);
  const hypeWishCost = hypeWishlist.reduce((sum, g) => {
    const fin = getGameEffectiveFinancials(g);
    return sum + (fin.saleEur !== null ? fin.saleEur : 0);
  }, 0);
  const hypeOwnedCompleted = hypeOwned.filter((g) => g.status === "Completed").length;
  const hypeOwnedUnplayed = hypeOwned.filter((g) => !g.status || g.status === "Not Played").length;

  const yearMap = new Map();
  let tbaYearCount = 0;
  let upcomingYearCount = 0;
  backlog.forEach((g) => {
    const yr = extractReleaseYear(g);
    if (!yr) {
      tbaYearCount++;
    } else {
      yearMap.set(yr, (yearMap.get(yr) || 0) + 1);
      if (yr >= 2026) upcomingYearCount++;
    }
  });

  const sortedYearsByCount = [...yearMap.entries()].sort((a, b) => b[1] - a[1]);
  const peakYearEntry = sortedYearsByCount[0] || null;

  document.getElementById("statsMetaKpis").innerHTML = `
    <article class="kpi-card">
      <div class="kpi-header">
        <span class="stats-eyebrow">Radar Hype (Wishlist vs. Owned)</span>
        <span class="badge badge-purple">★ ${hypeWishlist.length + hypeOwned.length} totali</span>
      </div>
      <div class="kpi-value">${formatMoney(hypeWishCost, "EUR")}</div>
      <div class="kpi-sub">Costo per i <strong>${hypeWishlist.length}</strong> Hype in wishlist · Hype Owned: <strong>${hypeOwnedCompleted}</strong> completati, <strong>${hypeOwnedUnplayed}</strong> mai avviati su <strong>${hypeOwned.length}</strong></div>
    </article>

    <article class="kpi-card">
      <div class="kpi-header">
        <span class="stats-eyebrow">Anno d'Oro & Prossime Uscite</span>
        <span class="badge badge-warn">${upcomingYearCount + tbaYearCount} dal 2026/TBA</span>
      </div>
      <div class="kpi-value">${peakYearEntry ? `Anno ${peakYearEntry[0]}` : "N/D"}</div>
      <div class="kpi-sub">
        ${peakYearEntry
          ? `Picco di <strong>${peakYearEntry[1]}</strong> titoli nel ${peakYearEntry[0]} · <strong>${upcomingYearCount}</strong> titoli 2026+ e <strong>${tbaYearCount}</strong> TBA`
          : "Nessuna data di rilascio ancora registrata."}
      </div>
    </article>
  `;

  const yearItems = [...yearMap.entries()]
    .sort((a, b) => b[0] - a[0])
    .slice(0, 7)
    .map(([yr, count]) => ({
      label: `Anno ${yr}`,
      count,
      color: yr >= 2026 ? "var(--amber-text)" : "var(--blue-solid)"
    }));
  if (tbaYearCount > 0) {
    yearItems.push({ label: "Data TBA / Non nota", count: tbaYearCount, color: "#64748b" });
  }

  const hypeCompareItems = [
    {
      label: "Wishlist · Titoli ★ Hype",
      count: hypeWishlist.length,
      color: "#c084fc",
      extraText: `su ${allWishlist.length}`
    },
    {
      label: "Wishlist · Titoli Standard",
      count: allWishlist.length - hypeWishlist.length,
      color: "#3b82f6",
      extraText: `su ${allWishlist.length}`
    },
    {
      label: "Owned · Titoli ★ Hype",
      count: hypeOwned.length,
      color: "#a855f7",
      extraText: `su ${allOwned.length}`
    },
    {
      label: "Owned · Titoli Standard",
      count: allOwned.length - hypeOwned.length,
      color: "#22c55e",
      extraText: `su ${allOwned.length}`
    }
  ];

  document.getElementById("statsMetaCharts").innerHTML = `
    <article class="card stats-chart-card">
      <div class="stats-card-header">
        <div>
          <span class="stats-eyebrow">Cronologia</span>
          <h3>Distribuzione per Anno di Uscita</h3>
        </div>
        <span class="badge badge-warn">${totalGames} giochi</span>
      </div>
      <div class="dist-bars">
        ${yearItems.length ? renderDistributionBarsHtml(yearItems) : "<p class='hint'>Nessun dato di uscita disponibile.</p>"}
      </div>
    </article>

    <article class="card stats-chart-card">
      <div class="stats-card-header">
        <div>
          <span class="stats-eyebrow">Densità Priorità</span>
          <h3>Confronto Hype vs. Standard</h3>
        </div>
        <span class="badge badge-purple">${totalGames > 0 ? Math.round(((hypeWishlist.length + hypeOwned.length) / totalGames) * 100) : 0}% Hype globale</span>
      </div>
      <div class="dist-bars">
        ${renderDistributionBarsHtml(hypeCompareItems)}
      </div>
    </article>
  `;

  updateBacklogSimulator();
}

// --- ORDINAMENTO A PIRAMIDE PER WISHLIST ---
function getWishlistSortMetrics(game) {
  const allDeals = getAllDeals(game);
  const activeDeal = findSelectedDeal(game, allDeals);
  const currency = activeDeal ? activeDeal.currency : (game.currency || (game.itadId ? "EUR" : "USD"));
  const rawSale = activeDeal ? activeDeal.price : game.salePrice;
  const rawRetail = activeDeal ? activeDeal.retailPrice : game.retailPrice;
  const discount = activeDeal ? activeDeal.savings : (game.discount || 0);

  const saleEur = rawSale !== null && rawSale !== undefined ? toEurAmount(rawSale, currency) : null;
  const retailEur = rawRetail !== null && rawRetail !== undefined ? toEurAmount(rawRetail, currency) : saleEur;
  const savingsEur = saleEur !== null && retailEur !== null ? Math.max(0, retailEur - saleEur) : null;
  const releaseTs = getReleaseSortTimestamp(game);

  return { saleEur, retailEur, discount, savingsEur, releaseTs };
}

function compareNullableNumbers(valA, valB, dir) {
  const aMissing = valA === null || valA === undefined || Number.isNaN(valA);
  const bMissing = valB === null || valB === undefined || Number.isNaN(valB);
  if (aMissing && bMissing) return 0;
  if (aMissing) return 1; // I valori mancanti/TBA restano sempre in fondo
  if (bMissing) return -1;
  if (Math.abs(valA - valB) < 0.001) return 0;
  return dir === "ASC" ? valA - valB : valB - valA;
}

function compareWishlistPyramid(a, b, primaryKey, primaryDir, secondaryKey) {
  const mA = getWishlistSortMetrics(a);
  const mB = getWishlistSortMetrics(b);

  let primaryDiff = 0;
  switch (primaryKey) {
    case "PRICE":
      primaryDiff = compareNullableNumbers(mA.saleEur, mB.saleEur, primaryDir);
      break;
    case "RETAIL":
      primaryDiff = compareNullableNumbers(mA.retailEur, mB.retailEur, primaryDir);
      break;
    case "DISCOUNT":
      primaryDiff = compareNullableNumbers(mA.discount, mB.discount, primaryDir);
      break;
    case "SAVINGS_EUR":
      primaryDiff = compareNullableNumbers(mA.savingsEur, mB.savingsEur, primaryDir);
      break;
    case "RELEASE_DATE":
      primaryDiff = compareNullableNumbers(mA.releaseTs, mB.releaseTs, primaryDir);
      break;
    case "HYPE":
      if (a.hype !== b.hype) {
        primaryDiff = primaryDir === "DESC" ? (a.hype ? -1 : 1) : (a.hype ? 1 : -1);
      }
      break;
    case "TITLE":
    default:
      primaryDiff = primaryDir === "ASC"
        ? a.title.localeCompare(b.title)
        : b.title.localeCompare(a.title);
      break;
  }

  if (primaryDiff !== 0) return primaryDiff;

  // Livello 2 della piramide (spareggio)
  let secondaryDiff = 0;
  switch (secondaryKey) {
    case "PRICE_ASC":
      secondaryDiff = compareNullableNumbers(mA.saleEur, mB.saleEur, "ASC");
      break;
    case "PRICE_DESC":
      secondaryDiff = compareNullableNumbers(mA.saleEur, mB.saleEur, "DESC");
      break;
    case "DISCOUNT_DESC":
      secondaryDiff = compareNullableNumbers(mA.discount, mB.discount, "DESC");
      break;
    case "RELEASE_ASC":
      secondaryDiff = compareNullableNumbers(mA.releaseTs, mB.releaseTs, "ASC");
      break;
    case "HYPE_DESC":
      if (a.hype !== b.hype) secondaryDiff = a.hype ? -1 : 1;
      break;
    case "TITLE_ASC":
    default:
      secondaryDiff = a.title.localeCompare(b.title);
      break;
  }

  if (secondaryDiff !== 0) return secondaryDiff;
  return a.title.localeCompare(b.title);
}

// --- RENDERING TABELLE ---
function buildRowHighlightClass(game) {
  const isManualSource = isNonStorefrontGame(game);
  if (game.hype && isManualSource) return "row-hype-non-storefront";
  if (game.hype) return "row-hype";
  if (isManualSource) return "row-non-storefront";
  return "";
}

function buildHypeToggleHtml(game) {
  if (!isAdminVerified) {
    return game.hype
      ? `<span class="badge badge-purple" title="In Hype">★ HYPE</span>`
      : `<span class="badge badge-neutral" title="Priorità standard">—</span>`;
  }
  return `
    <button
      type="button"
      class="hype-toggle-btn ${game.hype ? "is-hyped" : ""}"
      data-action="hype"
      aria-pressed="${game.hype ? "true" : "false"}"
      title="${game.hype ? "Rimuovi da Hype" : "Segna come Hype"}"
    >
      ${game.hype ? "★ HYPE" : "☆"}
    </button>
  `;
}

function buildGameTitleCellHtml(game, showOwnedPlatformBadge = false) {
  const nonStoreBadge = isNonStorefrontGame(game)
    ? `<span class="badge badge-non-storefront" title="Non collegato a storefront digitali PC (Steam/ITAD): compilabile manualmente nei dettagli">Altro Storefront</span>`
    : "";
  const platformBadge = showOwnedPlatformBadge && game.ownedPlatform
    ? `<span class="badge badge-platform ${getPlatformBadgeClass(game.ownedPlatform)}" title="Piattaforma / Launcher su cui possiedi questo gioco">${escapeHtml(game.ownedPlatform)}</span>`
    : "";

  return `
    <div class="game-title-cell">
      <a class="game-link" data-action="deals">${escapeHtml(game.title)}</a>
      ${platformBadge}
      ${nonStoreBadge}
    </div>
  `;
}

function populateOwnedPlatformFilterOptions(allOwned) {
  const selectEl = document.getElementById("filterOwnedPlatform");
  const currentVal = selectEl.value;

  const usedPlatforms = new Set();
  allOwned.forEach((g) => {
    if (g.ownedPlatform && g.ownedPlatform.trim() !== "") {
      usedPlatforms.add(g.ownedPlatform.trim());
    }
  });

  const sortedPlatforms = [...usedPlatforms].sort((a, b) => a.localeCompare(b));

  selectEl.innerHTML = `
    <option value="ALL">Piattaforma: Tutte</option>
    <option value="UNASSIGNED">Senza piattaforma</option>
    ${sortedPlatforms.map((p) => `<option value="${escapeHtml(p)}">${escapeHtml(p)}</option>`).join("")}
  `;

  if ([...selectEl.options].some((o) => o.value === currentVal)) {
    selectEl.value = currentVal;
  } else {
    selectEl.value = "ALL";
  }
}

function updateFilterHighlightStates() {
  const textVal = document.getElementById("filterText").value.trim();
  const hypeMode = document.getElementById("filterHypeMode").value;
  const wishState = document.getElementById("filterWishlistState").value;
  const wishStore = document.getElementById("filterWishlistStore").value;
  const statusVal = document.getElementById("filterStatus").value;
  const freeVal = document.getElementById("filterOwnedFree").value;
  const platVal = document.getElementById("filterOwnedPlatform").value;

  document.getElementById("filterHypeMode").classList.toggle("filter-active", hypeMode !== "ALL");
  document.getElementById("filterWishlistState").classList.toggle("filter-active", wishState !== "ALL");
  document.getElementById("filterWishlistStore").classList.toggle("filter-active", wishStore !== "ALL");
  document.getElementById("filterStatus").classList.toggle("filter-active", statusVal !== "ALL");
  document.getElementById("filterOwnedFree").classList.toggle("filter-active", freeVal !== "ALL");
  document.getElementById("filterOwnedPlatform").classList.toggle("filter-active", platVal !== "ALL");

  let activeCount = 0;
  if (textVal !== "") activeCount++;
  if (hypeMode !== "ALL") activeCount++;
  if (currentTab === "wishlist") {
    if (wishState !== "ALL") activeCount++;
    if (wishStore !== "ALL") activeCount++;
  } else if (currentTab === "owned") {
    if (statusVal !== "ALL") activeCount++;
    if (freeVal !== "ALL") activeCount++;
    if (platVal !== "ALL") activeCount++;
  }

  const hasActiveFilter = activeCount > 0;
  document.getElementById("btnResetFilters").classList.toggle("hidden", !hasActiveFilter);

  const mobileToggleBtn = document.getElementById("btnToggleMobileFilters");
  const mobileBadge = document.getElementById("mobileActiveFiltersBadge");
  if (mobileToggleBtn) {
    mobileToggleBtn.classList.toggle("has-active-filters", hasActiveFilter);
  }
  if (mobileBadge) {
    mobileBadge.textContent = String(activeCount);
    mobileBadge.classList.toggle("hidden", !hasActiveFilter);
  }
}

function render() {
  syncToolbarVisibilityForTab();

  const textFilter = document.getElementById("filterText").value.toLowerCase();
  const hypeModeFilter = document.getElementById("filterHypeMode").value;
  const wishlistStateFilter = document.getElementById("filterWishlistState").value;
  const wishlistStoreFilter = document.getElementById("filterWishlistStore").value;
  const sortPrimary = document.getElementById("sortWishlistPrimary").value;
  const sortDir = document.getElementById("btnSortWishlistDir").dataset.dir || "ASC";
  const sortSecondary = document.getElementById("sortWishlistSecondary").value;

  const statusFilter = document.getElementById("filterStatus").value;
  const ownedFreeFilter = document.getElementById("filterOwnedFree").value;
  const ownedPlatformFilter = document.getElementById("filterOwnedPlatform").value;

  const allWishlist = backlog.filter((g) => g.category === "wishlist");
  const allOwned = backlog.filter((g) => g.category === "owned").sort((a, b) => a.title.localeCompare(b.title));

  document.getElementById("countWishlist").textContent = allWishlist.length;
  document.getElementById("countOwned").textContent = allOwned.length;

  populateOwnedPlatformFilterOptions(allOwned);
  updateFilterHighlightStates();

  // Filtra e ordina Wishlist (Ordinamento a Piramide)
  const filteredWishlist = allWishlist
    .filter((g) => g.title.toLowerCase().includes(textFilter))
    .filter((g) => {
      if (hypeModeFilter === "HYPE_ONLY") return g.hype;
      if (hypeModeFilter === "NON_HYPE") return !g.hype;
      return true;
    })
    .filter((g) => {
      const released = isGameReleased(g);
      const allDeals = getAllDeals(g);
      const activeDeal = findSelectedDeal(g, allDeals);
      const discountVal = activeDeal ? activeDeal.savings : (g.discount || 0);
      const saleVal = activeDeal ? activeDeal.price : g.salePrice;

      if (wishlistStateFilter === "DISCOUNTED") return discountVal > 0;
      if (wishlistStateFilter === "DEEP_DISCOUNT") return discountVal >= 50;
      if (wishlistStateFilter === "FULL_PRICE") return saleVal !== null && saleVal !== undefined && discountVal === 0;
      if (wishlistStateFilter === "RELEASED") return released;
      if (wishlistStateFilter === "UNRELEASED") return !released;
      if (wishlistStateFilter === "NO_PRICE") return saleVal === null || saleVal === undefined;
      if (wishlistStateFilter === "NON_STOREFRONT") return isNonStorefrontGame(g);
      return true;
    })
    .filter((g) => {
      if (wishlistStoreFilter === "ALL") return true;
      const allDeals = getAllDeals(g);
      const activeDeal = findSelectedDeal(g, allDeals);
      const activeStoreName = (activeDeal ? activeDeal.storeName : (g.bestStore || "")).toLowerCase();

      if (wishlistStoreFilter === "PREFERRED") return getPreferredStoreRank(activeStoreName) < 3;
      if (wishlistStoreFilter === "STEAM") return activeStoreName === "steam";
      if (wishlistStoreFilter === "EPIC") return activeStoreName.includes("epic");
      if (wishlistStoreFilter === "GOG") return activeStoreName === "gog" || activeStoreName.startsWith("gog.");
      if (wishlistStoreFilter === "CUSTOM") return Boolean(activeDeal && activeDeal.isCustom);
      return true;
    })
    .sort((a, b) => compareWishlistPyramid(a, b, sortPrimary, sortDir, sortSecondary));

  const tbodyW = document.getElementById("tbodyWishlist");
  tbodyW.innerHTML = "";
  filteredWishlist.forEach((g) => {
    const tr = document.createElement("tr");
    const rowClass = buildRowHighlightClass(g);
    if (rowClass) tr.className = rowClass;

    const allDeals = getAllDeals(g);
    const activeDeal = findSelectedDeal(g, allDeals);
    const currency = activeDeal ? activeDeal.currency : (g.currency || (g.itadId ? "EUR" : "USD"));

    const released = isGameReleased(g);
    const releaseInfo = getReleaseBadgeInfo(g);

    const retailVal = activeDeal ? activeDeal.retailPrice : g.retailPrice;
    const saleVal = activeDeal ? activeDeal.price : g.salePrice;
    const discountVal = activeDeal ? activeDeal.savings : g.discount;

    const basePriceHtml = retailVal !== null && retailVal !== undefined
      ? `<span class="badge badge-blue">${formatMoney(retailVal, currency)}</span>`
      : `<span class="badge badge-red">N/D</span>`;

    let priceHtml = "";
    if (saleVal !== null && saleVal !== undefined) {
      let priceBadgeClass = "badge-blue";
      if (discountVal > 0) {
        priceBadgeClass = "badge-green";
      } else if (!released) {
        priceBadgeClass = "badge-warn";
      }
      priceHtml = `<span class="badge ${priceBadgeClass}">${formatMoney(saleVal, currency)}</span>`;
    } else {
      priceHtml = `<span class="badge badge-red">N/D</span>`;
    }

    const discountHtml = retailVal !== null && retailVal !== undefined
      ? `<span class="badge ${discountVal > 0 ? "badge-green" : "badge-blue"}">${discountVal}%</span>`
      : `<span class="badge badge-red">N/D</span>`;

    let storeHtml = g.bestStore ? `<span class="badge badge-neutral">${escapeHtml(g.bestStore)}</span>` : `<span class="hint">—</span>`;
    if (isAdminVerified) {
      if (allDeals.length > 0) {
        const dropdownDeals = sortDealsForDropdown(allDeals);
        const preferredDeals = dropdownDeals.filter((d) => getPreferredStoreRank(d.storeName) < 3);
        const otherDeals = dropdownDeals.filter((d) => getPreferredStoreRank(d.storeName) >= 3);

        const renderOption = (d) => {
          const isSelected = activeDeal && d.uid === activeDeal.uid;
          return `<option value="${escapeHtml(d.uid)}" ${isSelected ? "selected" : ""}>${escapeHtml(d.storeName)} (${formatMoney(d.price, d.currency)})</option>`;
        };

        let optionsHtml = preferredDeals.map(renderOption).join("");
        if (preferredDeals.length > 0 && otherDeals.length > 0) {
          optionsHtml += `<option disabled>──────────────</option>`;
        }
        optionsHtml += otherDeals.map(renderOption).join("");

        storeHtml = `<select class="store-select" data-action="store">${optionsHtml}</select>`;
      } else if (isNonStorefrontGame(g)) {
        storeHtml = `<button type="button" class="btn btn-sm btn-secondary" data-action="deals" title="Inserisci manualmente store/console e prezzo">+ Compila Store</button>`;
      }
    } else if (activeDeal) {
      storeHtml = activeDeal.url
        ? `<a href="${escapeHtml(activeDeal.url)}" target="_blank" rel="noopener" class="badge badge-clickable badge-blue" title="Apri offerta sullo store">${escapeHtml(activeDeal.storeName)} &#8599;</a>`
        : `<span class="badge badge-blue">${escapeHtml(activeDeal.storeName)}</span>`;
    }

    const releaseCellHtml = isAdminVerified
      ? `<span class="badge badge-clickable ${releaseInfo.badgeClass}" data-action="release" title="Clicca per modificare stato/data di rilascio">${releaseInfo.text}</span>`
      : `<span class="badge ${releaseInfo.badgeClass}">${releaseInfo.text}</span>`;

    const wishlistActionsHtml = isAdminVerified
      ? `
        ${(g.itadId || g.cheapsharkId || g.steamAppId) ? `<button class="btn btn-sm btn-secondary" data-action="refresh" title="Aggiorna prezzo">&#8635;</button>` : ""}
        <button class="btn btn-sm btn-success" data-action="own">Acquistato</button>
        <button class="btn btn-sm btn-danger" data-action="delete" title="Elimina">&times;</button>
      `
      : `<button class="btn btn-sm btn-secondary" data-action="deals">Dettagli</button>`;

    tr.innerHTML = `
      <td class="col-game">${buildGameTitleCellHtml(g, false)}</td>
      <td class="center col-hype">${buildHypeToggleHtml(g)}</td>
      <td class="col-meta" data-label="Rilascio">${releaseCellHtml}</td>
      <td class="col-meta" data-label="Listino">${basePriceHtml}</td>
      <td class="col-meta" data-label="Prezzo">${priceHtml}</td>
      <td class="col-meta" data-label="Sconto">${discountHtml}</td>
      <td class="col-wide" data-label="Store">${storeHtml}</td>
      <td class="actions-cell">
        <div class="actions-group">
          ${wishlistActionsHtml}
        </div>
      </td>
    `;

    tr.querySelectorAll('[data-action="deals"]').forEach((el) => {
      el.addEventListener("click", () => openDealsModal(g, false));
    });

    const releaseEl = tr.querySelector('[data-action="release"]');
    if (releaseEl && isAdminVerified) {
      releaseEl.addEventListener("click", () => openDealsModal(g, true));
    }

    const hypeBtn = tr.querySelector('[data-action="hype"]');
    if (hypeBtn && isAdminVerified) {
      hypeBtn.addEventListener("click", () => {
        const nextHype = !g.hype;
        enqueueBacklogMutation(`Toggle hype ${g.title}`, (list) => {
          const target = list.find((item) => item.id === g.id);
          if (target) target.hype = nextHype;
          return list;
        });
      });
    }

    const storeSelect = tr.querySelector('[data-action="store"]');
    if (storeSelect && isAdminVerified) {
      storeSelect.addEventListener("change", (e) => {
        const chosenUid = e.target.value;
        const chosenDeal = allDeals.find((d) => d.uid === chosenUid);
        if (chosenDeal) {
          enqueueBacklogMutation(`Select ${chosenDeal.storeName} for ${g.title}`, (list) => {
            const target = list.find((item) => item.id === g.id);
            if (target) applyDealToGame(target, chosenDeal);
            return list;
          });
        }
      });
    }

    const refreshBtn = tr.querySelector('[data-action="refresh"]');
    if (refreshBtn && isAdminVerified) {
      refreshBtn.addEventListener("click", () => refreshSingleGame(g));
    }

    const ownBtn = tr.querySelector('[data-action="own"]');
    if (ownBtn && isAdminVerified) {
      ownBtn.addEventListener("click", () => {
        const inheritedPlatform = g.ownedPlatform || mapStoreToPlatformPreset(activeDeal ? activeDeal.storeName : g.bestStore);
        enqueueBacklogMutation(`Move ${g.title} to Owned`, (list) => {
          const target = list.find((item) => item.id === g.id);
          if (target) {
            target.category = "owned";
            target.status = "Not Played";
            if (inheritedPlatform && !target.ownedPlatform) {
              target.ownedPlatform = inheritedPlatform;
            }
          }
          return list;
        });
      });
    }

    const deleteBtn = tr.querySelector('[data-action="delete"]');
    if (deleteBtn && isAdminVerified) {
      deleteBtn.addEventListener("click", () => {
        if (confirm(`Eliminare "${g.title}"?`)) {
          enqueueBacklogMutation(`Delete ${g.title}`, (list) => list.filter((item) => item.id !== g.id));
        }
      });
    }

    tbodyW.appendChild(tr);
  });

  // Render Owned (con Badge Piattaforma accanto al titolo + Selettore Piattaforma/Custom)
  const tbodyO = document.getElementById("tbodyOwned");
  tbodyO.innerHTML = "";
  allOwned
    .filter((g) => g.title.toLowerCase().includes(textFilter))
    .filter((g) => {
      if (hypeModeFilter === "HYPE_ONLY") return g.hype;
      if (hypeModeFilter === "NON_HYPE") return !g.hype;
      return true;
    })
    .filter((g) => {
      const normalizedStatus = g.status === "Playing" ? "Ongoing" : (g.status || "Not Played");
      if (statusFilter === "ALL") return true;
      if (statusFilter === "UNFINISHED") return normalizedStatus !== "Completed" && normalizedStatus !== "Dropped";
      return normalizedStatus === statusFilter;
    })
    .filter((g) => {
      if (ownedFreeFilter === "FREE") return Boolean(g.free);
      if (ownedFreeFilter === "PAID") return !g.free;
      return true;
    })
    .filter((g) => {
      const plat = (g.ownedPlatform || "").trim();
      if (ownedPlatformFilter === "ALL") return true;
      if (ownedPlatformFilter === "UNASSIGNED") return plat === "";
      return plat === ownedPlatformFilter;
    })
    .forEach((g) => {
      const tr = document.createElement("tr");
      const rowClass = buildRowHighlightClass(g);
      if (rowClass) tr.className = rowClass;

      const currentStatus = g.status === "Playing" ? "Ongoing" : (g.status || "Not Played");
      const statuses = ["Not Played", "Ongoing", "Hold", "Dropped", "Completed"];
      const statusClass = getOwnedStatusSelectClass(currentStatus);
      const freeClass = g.free ? "select-green" : "select-red";

      const currentPlat = (g.ownedPlatform || "").trim();
      const isCustomPlatform = currentPlat !== "" && !PLATFORM_PRESETS.includes(currentPlat);

      const platformOptionsHtml = `
        <option value="" ${currentPlat === "" ? "selected" : ""}>— Non assegnata —</option>
        ${isCustomPlatform ? `<option value="${escapeHtml(currentPlat)}" selected>${escapeHtml(currentPlat)} (Custom)</option>` : ""}
        ${PLATFORM_PRESETS.map((p) => `<option value="${escapeHtml(p)}" ${currentPlat === p ? "selected" : ""}>${escapeHtml(p)}</option>`).join("")}
        <option value="__CUSTOM__">&#9998; Altro (Custom)...</option>
      `;

      const statusBadgeMap = {
        Completed: "badge-green",
        Ongoing: "badge-blue",
        Hold: "badge-warn",
        Dropped: "badge-red",
        "Not Played": "badge-neutral"
      };

      const platformCellHtml = isAdminVerified
        ? `<select class="platform-select" data-action="platform" title="Seleziona storefront o inserisci launcher/emulatore custom">
            ${platformOptionsHtml}
          </select>`
        : `<span class="badge ${currentPlat ? getPlatformBadgeClass(currentPlat) : "badge-neutral"}">${escapeHtml(currentPlat || "Non assegnata")}</span>`;

      const freeCellHtml = isAdminVerified
        ? `<select class="status-select ${freeClass}" data-action="free">
            <option value="false" ${!g.free ? "selected" : ""}>No</option>
            <option value="true" ${g.free ? "selected" : ""}>Yes</option>
          </select>`
        : `<span class="badge ${g.free ? "badge-green" : "badge-neutral"}">${g.free ? "Yes" : "No"}</span>`;

      const statusCellHtml = isAdminVerified
        ? `<select class="status-select ${statusClass}" data-action="status">
            ${statuses.map((s) => `<option value="${s}" ${currentStatus === s ? "selected" : ""}>${s}</option>`).join("")}
          </select>`
        : `<span class="badge ${statusBadgeMap[currentStatus] || "badge-neutral"}">${escapeHtml(currentStatus)}</span>`;

      const ownedActionsHtml = isAdminVerified
        ? `<button class="btn btn-sm btn-danger" data-action="delete" title="Elimina">&times;</button>`
        : `<button class="btn btn-sm btn-secondary" data-action="deals">Dettagli</button>`;

      tr.innerHTML = `
        <td class="col-game">${buildGameTitleCellHtml(g, true)}</td>
        <td class="center col-hype">${buildHypeToggleHtml(g)}</td>
        <td class="col-wide" data-label="Piattaforma">${platformCellHtml}</td>
        <td class="col-meta" data-label="Gratis">${freeCellHtml}</td>
        <td class="col-meta" data-label="Stato">${statusCellHtml}</td>
        <td class="actions-cell">
          <div class="actions-group">
            ${ownedActionsHtml}
          </div>
        </td>
      `;

      tr.querySelectorAll('[data-action="deals"]').forEach((el) => {
        el.addEventListener("click", () => openDealsModal(g, false));
      });

      const ownedHypeBtn = tr.querySelector('[data-action="hype"]');
      if (ownedHypeBtn && isAdminVerified) {
        ownedHypeBtn.addEventListener("click", () => {
          const nextHype = !g.hype;
          enqueueBacklogMutation(`Toggle hype ${g.title}`, (list) => {
            const target = list.find((item) => item.id === g.id);
            if (target) target.hype = nextHype;
            return list;
          });
        });
      }

      const platformSelect = tr.querySelector('[data-action="platform"]');
      if (platformSelect && isAdminVerified) {
        platformSelect.addEventListener("change", (e) => {
          const chosen = e.target.value;
          if (chosen === "__CUSTOM__") {
            const customInput = prompt(
              `Inserisci piattaforma, launcher o emulatore per "${g.title}" (es. Amazon Games, Ryujinx, PCSX2, Disco):`,
              currentPlat
            );
            if (customInput === null) {
              e.target.value = currentPlat;
              return;
            }
            const cleaned = customInput.trim();
            enqueueBacklogMutation(`Set platform ${cleaned || "none"} for ${g.title}`, (list) => {
              const target = list.find((item) => item.id === g.id);
              if (target) target.ownedPlatform = cleaned;
              return list;
            });
            return;
          }

          enqueueBacklogMutation(`Set platform ${chosen || "none"} for ${g.title}`, (list) => {
            const target = list.find((item) => item.id === g.id);
            if (target) target.ownedPlatform = chosen;
            return list;
          });
        });
      }

      const freeSelect = tr.querySelector('[data-action="free"]');
      if (freeSelect && isAdminVerified) {
        freeSelect.addEventListener("change", (e) => {
          const isFree = e.target.value === "true";
          enqueueBacklogMutation(`Update free status ${g.title}`, (list) => {
            const target = list.find((item) => item.id === g.id);
            if (target) target.free = isFree;
            return list;
          });
        });
      }

      const statusSelect = tr.querySelector('[data-action="status"]');
      if (statusSelect && isAdminVerified) {
        statusSelect.addEventListener("change", (e) => {
          const nextStatus = e.target.value;
          enqueueBacklogMutation(`Update status ${g.title} to ${nextStatus}`, (list) => {
            const target = list.find((item) => item.id === g.id);
            if (target) target.status = nextStatus;
            return list;
          });
        });
      }

      const ownedDeleteBtn = tr.querySelector('[data-action="delete"]');
      if (ownedDeleteBtn && isAdminVerified) {
        ownedDeleteBtn.addEventListener("click", () => {
          if (confirm(`Eliminare "${g.title}"?`)) {
            enqueueBacklogMutation(`Delete ${g.title}`, (list) => list.filter((item) => item.id !== g.id));
          }
        });
      }

      tbodyO.appendChild(tr);
    });

  if (currentTab === "stats") {
    renderStats();
  }
}

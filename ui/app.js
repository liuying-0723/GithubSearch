const invoke = (window.__TAURI__ && window.__TAURI__.core) ? window.__TAURI__.core.invoke : (window.__TAURI_INTERNALS__ ? window.__TAURI_INTERNALS__.invoke : null);
const $ = (s) => document.querySelector(s);

function blockBrowserShortcuts(event) {
  const key = String(event.key || "").toLowerCase();
  const mod = event.ctrlKey || event.metaKey;
  const blocked = event.key === "F5" || event.key === "F12"
    || (mod && ["r", "p", "s", "u", "w", "l", "n", "o", "f", "+", "-", "0"].includes(key))
    || (mod && event.shiftKey && ["r", "i", "j", "c"].includes(key))
    || (event.altKey && ["arrowleft", "arrowright"].includes(key));
  if (blocked) {
    event.preventDefault();
    event.stopImmediatePropagation();
    return false;
  }
  return true;
}
window.addEventListener("keydown", blockBrowserShortcuts, true);
document.addEventListener("keydown", blockBrowserShortcuts, true);
const state = { settings: null, repos: [], selected: -1, activeId: "", poll: null, tokenHistory: [], lang: "zh-CN", lastDownloads: { active: [], history: [] }, detailView: "packages", readmeCache: new Map(), sourceCount: new Map(), sourceTrees: new Map(), sourcePath: "", searched: false, searchMode: "keyword", searchValues: { keyword: "", direct: "" }, currentPage: "search", readmePath: "", readmeRepo: "", readmeRenderedCache: new Map(), readmeSeq: 0, repoRenderKey: "", repoClickTimer: null, sourcePending: new Set() };
let quotaBusy = false;
let quotaState = { searchReset: 0, coreReset: 0 };
let loadingTimer = null;
let loadingDots = 1;

function t(key, vars = {}) {
  const pack = (window.I18N && window.I18N[state.lang]) || (window.I18N && window.I18N["zh-CN"]) || {};
  const base = (window.I18N && window.I18N["zh-CN"]) || {};
  let text = pack[key] != null ? pack[key] : (base[key] != null ? base[key] : key);
  return String(text).replace(/\{(\w+)\}/g, (_, name) => vars[name] != null ? vars[name] : "");
}
function locale() {
  return (window.LANG_LOCALES && window.LANG_LOCALES[state.lang]) || "zh-CN";
}
function platformLabel(value) {
  if (value === "Win") return t("platformWindows");
  if (value === "mac") return t("platformMac");
  if (value === "其他") return t("platformOther");
  return value;
}
function repoStatusLabel(value) {
  const raw = String(value || "");
  const m = raw.match(/^有安装包\s*(\d+)$/);
  if (m) return t("statusHasAssets", { n: m[1] });
  if (raw === "无 Release") return t("statusNoRelease");
  return t("statusNoAssets");
}
function downloadStatusLabel(value) {
  const map = {
    "准备中": "statusReady", "连接中": "statusConnecting", "下载中": "statusDownloading",
    "取消中…": "statusCancelling", "已完成": "statusDone", "已删除": "statusDeleted",
    "已取消": "statusCancelled", "已超时": "statusTimeout"
  };
  return map[value] ? t(map[value]) : value;
}
function applyLanguage(lang, rerender = true) {
  state.lang = (window.I18N && window.I18N[lang]) ? lang : "zh-CN";
  document.documentElement.lang = state.lang;
  document.querySelectorAll("[data-i18n]").forEach((el) => { el.textContent = t(el.dataset.i18n); });
  document.querySelectorAll("[data-i18n-html]").forEach((el) => { el.innerHTML = t(el.dataset.i18nHtml); });
  document.querySelectorAll("[data-i18n-placeholder]").forEach((el) => { el.placeholder = t(el.dataset.i18nPlaceholder); });
  const langSelect = $("#setLanguage");
  if (langSelect) langSelect.value = state.lang;
  const authed = !!(state.settings && state.settings.token && state.settings.token.trim());
  $("#quotaAccess").textContent = authed ? t("quotaAccessAccount") : t("quotaAccessAnonymous");
  updateQuotaTimers();
  applySearchMode();
  if (rerender) {
    renderStats();
    renderRepos(true);
    if (state.selected >= 0) selectRepo(state.selected);
    renderDownloads(state.lastDownloads);
    renderTokenHistory();
    const saveBtn = $("#saveSettings");
    if (saveBtn) saveBtn.textContent = saveBtn.disabled ? t("savedSettings") : t("saveSettings");
  }
}

function parseRepoLink(value) {
  const s = value.trim().replace(/\/+$/g, "");
  if (!/^(?:https?:\/\/)?(?:www\.)?github\.com(?:\/|$)/i.test(s)) return { kind: "invalid" };
  const rest = s.replace(/^(?:https?:\/\/)?(?:www\.)?github\.com\/?/i, "");
  const parts = rest.split("/").filter(Boolean);
  if (parts.length < 2) return { kind: "incomplete" };
  if (parts.length !== 2) return { kind: "invalid" };
  return { kind: "ok", url: `https://github.com/${parts[0]}/${parts[1]}` };
}

function applySearchMode() {
  const direct = state.searchMode === "direct";
  document.querySelectorAll(".mode-tab").forEach((tab) => tab.classList.toggle("active", tab.dataset.mode === state.searchMode));
  $("#searchModePill").dataset.mode = state.searchMode;
  const input = $("#keyword");
  input.placeholder = t(direct ? "directPlaceholder" : "keywordPlaceholder");
  $("#limitField").hidden = direct;
}

function status(_text) { /* 操作提示不再显示 */ }
function fmt(n) {
  const u = ["B", "KB", "MB", "GB", "TB"];
  let v = Number(n || 0), i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return i === 0 ? `${Math.round(v)} ${u[i]}` : `${v.toFixed(1)} ${u[i]}`;
}
function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }

function tab(name) {
  state.currentPage = name;
  document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
  document.querySelectorAll(".page").forEach((p) => p.classList.toggle("active", p.id === "page-" + name));
  if (name === "downloads") refreshDownloads(true);
}

document.querySelectorAll(".tab").forEach((b) => b.addEventListener("click", () => tab(b.dataset.tab)));
$("#keyword").addEventListener("input", () => {
  state.searchValues[state.searchMode] = $("#keyword").value;
});
document.querySelectorAll(".mode-tab").forEach((tab) => tab.addEventListener("click", () => {
  const nextMode = tab.dataset.mode;
  if (nextMode === state.searchMode) return;
  state.searchValues[state.searchMode] = $("#keyword").value;
  state.searchMode = nextMode;
  $("#keyword").value = state.searchValues[nextMode] || "";
  applySearchMode();
}));
$("#searchBtn").addEventListener("click", doSearch);
$("#keyword").addEventListener("keydown", (e) => { if (e.key === "Enter") doSearch(); });
$("#limit").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); doSearch(); } });
$("#directDownloadBtn").addEventListener("click", openDirectDownload);
$("#directDownloadClose").addEventListener("click", closeDirectDownload);
$("#directDownloadCancel").addEventListener("click", closeDirectDownload);
$("#directDownloadStart").addEventListener("click", startDirectDownload);
$("#directDownloadModal").addEventListener("click", (e) => { if (e.target === $("#directDownloadModal")) closeDirectDownload(); });
$("#clearHistory").addEventListener("click", async () => {
  await invoke("clear_history");
  refreshDownloads();
});

function formatQuotaReset(epoch) {
  if (!epoch) return "—";
  const left = Math.max(0, Math.ceil(epoch - Date.now() / 1000));
  if (left <= 0) return t("quotaResetSoon");
  if (left < 60) return t("quotaResetSeconds", { n: left });
  const totalMin = Math.floor(left / 60);
  const sec = left % 60;
  if (totalMin < 60) return t("quotaResetMinSec", { m: totalMin, s: sec });
  return t("quotaResetHourMin", { h: Math.floor(totalMin / 60), m: totalMin % 60 });
}
function updateQuotaTimers() {
  const s1 = $("#quotaSearchReset"), s2 = $("#quotaCoreReset");
  if (s1) s1.textContent = formatQuotaReset(quotaState.searchReset);
  if (s2) s2.textContent = formatQuotaReset(quotaState.coreReset);
}
function renderQuota(q) {
  const auth = !!(state.settings && state.settings.token && state.settings.token.trim());
  $("#quotaAccess").textContent = auth ? t("quotaAccessAccount") : t("quotaAccessAnonymous");
  $("#quotaSearchCount").textContent = q.search_limit ? `${q.search_remaining}/${q.search_limit}` : "—";
  $("#quotaCoreCount").textContent = q.core_limit ? `${q.core_remaining}/${q.core_limit}` : "—";
  quotaState.searchReset = Number(q.search_reset) || 0;
  quotaState.coreReset = Number(q.core_reset) || 0;
  updateQuotaTimers();
}
function openQuotaModal() {
  $("#quotaModal").classList.add("open");
  $("#quotaModal").setAttribute("aria-hidden", "false");
}
function closeQuotaModal() {
  $("#quotaModal").classList.remove("open");
  $("#quotaModal").setAttribute("aria-hidden", "true");
}

async function refreshQuota() {
  if (!invoke || quotaBusy) return;
  quotaBusy = true;
  try {
    const q = await invoke("get_rate_limit", { token: state.settings?.token || "" });
    renderQuota(q);
  } catch (e) {
    const auth = !!(state.settings && state.settings.token && state.settings.token.trim());
    $("#quotaAccess").textContent = auth ? t("quotaAccessAccount") : t("quotaAccessAnonymous");
    $("#quotaSearchCount").textContent = "—";
    $("#quotaCoreCount").textContent = "—";
    $("#quotaSearchReset").textContent = t("quotaFailed");
    $("#quotaCoreReset").textContent = t("quotaFailed");
  } finally {
    quotaBusy = false;
  }
}

async function ensureQuota(kind) {
  try {
    const q = await invoke("get_rate_limit", { token: state.settings?.token || "" });
    renderQuota(q);
    const searchEmpty = Number(q.search_remaining) <= 0;
    const coreEmpty = Number(q.core_remaining) <= 0;
    const showSearch = searchEmpty && (kind === "search" || coreEmpty);
    const showRelease = coreEmpty && (kind === "download" || searchEmpty);
    if (!showSearch && !showRelease) return true;
    const lines = [];
    if (showSearch) lines.push(t("quotaSearchExhausted", { time: formatQuotaReset(Number(q.search_reset) || 0) }));
    if (showRelease) lines.push(t("quotaReleaseExhausted", { time: formatQuotaReset(Number(q.core_reset) || 0) }));
    $("#quotaWarningBody").innerHTML = lines.map((line) => `<p>${esc(line)}</p>`).join("");
    $("#quotaWarningModal").classList.add("open");
    $("#quotaWarningModal").setAttribute("aria-hidden", "false");
    return false;
  } catch {
    return true;
  }
}

function closeQuotaWarning() {
  $("#quotaWarningModal").classList.remove("open");
  $("#quotaWarningModal").setAttribute("aria-hidden", "true");
}

function setLoadingDots(n) {
  loadingDots = n;
  const el = $("#searchLoadingText");
  if (el) el.textContent = t("loadingText") + ".".repeat(n);
}
function startSearchLoading() {
  $("#searchLoading").classList.add("on");
  setLoadingDots(1);
  if (loadingTimer) clearInterval(loadingTimer);
  loadingTimer = setInterval(() => {
    setLoadingDots(loadingDots >= 6 ? 1 : loadingDots + 1);
  }, 1000);
}
function stopSearchLoading() {
  $("#searchLoading").classList.remove("on");
  if (loadingTimer) { clearInterval(loadingTimer); loadingTimer = null; }
}

async function copyRepoLink() {
  const url = ($("#readmeRepo").textContent || "").trim();
  if (!url || url === "—") return;
  try {
    await navigator.clipboard.writeText(url);
    showToast(t("linkCopied"), true);
  } catch {
    showWarning(t("linkCopied"));
  }
}

let warningTimer = null;
let warningExitTimer = null;
function dismissWarning() {
  const el = $("#warningText");
  if (!el.classList.contains("on")) return;
  el.classList.remove("on");
  el.classList.add("off");
  if (warningExitTimer) clearTimeout(warningExitTimer);
  warningExitTimer = setTimeout(() => {
    el.classList.remove("off");
    warningExitTimer = null;
  }, 250);
}

function showToast(message, copy = false) {
  const el = $("#warningText");
  $("#warningTextContent").textContent = message;
  el.classList.toggle("copy", copy);
  if (warningTimer) clearTimeout(warningTimer);
  if (warningExitTimer) clearTimeout(warningExitTimer);
  el.classList.remove("on", "off");
  void el.offsetWidth;
  el.classList.add("on");
  warningTimer = setTimeout(() => {
    dismissWarning();
    warningTimer = null;
  }, 3000);
}

function showWarning(message) {
  showToast(message, false);
}

function closeWarning() {
  if (warningTimer) { clearTimeout(warningTimer); warningTimer = null; }
  dismissWarning();
}

const SEARCH_RULE_FIELDS = { name: "searchFieldName", description: "searchFieldDescription", readme: "searchFieldReadme" };

function searchRuleSeparator() {
  return `<span class="priority-sep" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none"><path d="M9 5l7 7-7 7" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg></span>`;
}

function renderSearchRuleChips(priority, fields) {
  const bar = $("#searchRuleBar");
  if (!bar) return;
  const valid = ["name", "description", "readme"];
  const order = [];
  (priority || []).forEach((field) => { if (valid.includes(field) && !order.includes(field)) order.push(field); });
  valid.forEach((field) => { if (!order.includes(field)) order.push(field); });
  const selected = new Set((fields || []).filter((field) => valid.includes(field)));
  bar.innerHTML = order.map((field, index) => {
    const checked = selected.has(field);
    return `<div class="search-chip ${checked ? "checked" : ""}" data-field="${field}">
      <input type="checkbox" data-field="${field}" ${checked ? "checked" : ""} aria-label="${esc(t(SEARCH_RULE_FIELDS[field]))}">
      <span class="chip-order">${index + 1}</span>
      <span data-i18n="${SEARCH_RULE_FIELDS[field]}">${t(SEARCH_RULE_FIELDS[field])}</span>
      <span class="drag-handle" aria-hidden="true">⋮⋮</span>
    </div>` + (index + 1 < order.length ? searchRuleSeparator() : "");
  }).join("");
}

function renumberSearchRuleChips() {
  $("#searchRuleBar").querySelectorAll(".search-chip").forEach((chip, index) => {
    const order = chip.querySelector(".chip-order");
    if (order) order.textContent = String(index + 1);
  });
}

function rebuildSearchRuleSeparators() {
  const bar = $("#searchRuleBar");
  const chips = [...bar.querySelectorAll(".search-chip")];
  bar.innerHTML = "";
  chips.forEach((chip, index) => {
    if (index > 0) bar.insertAdjacentHTML("beforeend", searchRuleSeparator());
    bar.appendChild(chip);
  });
  renumberSearchRuleChips();
}

function selectedSearchFields() {
  const fields = [...$("#searchRuleBar").querySelectorAll(".search-chip")]
    .filter((chip) => chip.querySelector("input[type=checkbox]")?.checked)
    .map((chip) => chip.dataset.field)
    .filter(Boolean);
  return fields.length ? [...new Set(fields)].join(",") : "name";
}

function selectedSearchPriority() {
  return [...$("#searchRuleBar").querySelectorAll(".search-chip")].map((chip) => chip.dataset.field).join(",");
}

let searchDrag = null;
function toggleSearchChip(chip) {
  const input = chip.querySelector("input[type=checkbox]");
  if (!input) return;
  input.checked = !input.checked;
  chip.classList.toggle("checked", input.checked);
}

function beginSearchDrag() {
  if (!searchDrag || searchDrag.dragging) return;
  clearTimeout(searchDrag.holdTimer);
  const chip = searchDrag.chip;
  const rect = chip.getBoundingClientRect();
  const ghost = chip.cloneNode(true);
  ghost.classList.add("search-chip-ghost");
  ghost.style.position = "fixed";
  ghost.style.left = `${rect.left}px`;
  ghost.style.top = `${rect.top}px`;
  ghost.style.width = `${rect.width}px`;
  ghost.style.height = `${rect.height}px`;
  ghost.style.margin = "0";
  ghost.style.pointerEvents = "none";
  ghost.style.zIndex = "9999";
  document.body.appendChild(ghost);
  chip.classList.add("dragging");
  searchDrag.ghost = ghost;
  searchDrag.dragging = true;
}

function startSearchPointerDrag(event) {
  if (event.button !== 0) return;
  if (event.target.closest("input, select, option")) return;
  const chip = event.target.closest(".search-chip");
  if (!chip) return;
  event.preventDefault();
  const rect = chip.getBoundingClientRect();
  searchDrag = {
    chip,
    startX: event.clientX,
    startY: event.clientY,
    offsetX: event.clientX - rect.left,
    offsetY: event.clientY - rect.top,
    ghost: null,
    dragging: false,
    holdTimer: null
  };
  chip.setPointerCapture?.(event.pointerId);
  searchDrag.holdTimer = setTimeout(beginSearchDrag, 140);
}

function moveSearchPointerDrag(event) {
  if (!searchDrag) return;
  const dx = event.clientX - searchDrag.startX;
  const dy = event.clientY - searchDrag.startY;
  const distance = Math.hypot(dx, dy);
  if (!searchDrag.dragging && distance >= 4) beginSearchDrag();
  if (!searchDrag.dragging) return;
  searchDrag.ghost.style.left = `${event.clientX - searchDrag.offsetX}px`;
  searchDrag.ghost.style.top = `${event.clientY - searchDrag.offsetY}px`;
  const target = document.elementFromPoint(event.clientX, event.clientY)?.closest(".search-chip");
  if (!target || target === searchDrag.chip) return;
  const parent = searchDrag.chip.parentNode;
  const chipsBefore = [...parent.querySelectorAll(".search-chip")];
  const rectsBefore = new Map(chipsBefore.map((chip) => [chip, chip.getBoundingClientRect()]));
  const rect = target.getBoundingClientRect();
  const before = event.clientX < rect.left + rect.width / 2;
  parent.insertBefore(searchDrag.chip, before ? target : target.nextSibling);
  const chipsAfter = [...parent.querySelectorAll(".search-chip")];
  chipsAfter.forEach((chip) => {
    const oldRect = rectsBefore.get(chip);
    if (!oldRect) return;
    const newRect = chip.getBoundingClientRect();
    const shiftX = oldRect.left - newRect.left;
    const shiftY = oldRect.top - newRect.top;
    if (Math.abs(shiftX) < 1 && Math.abs(shiftY) < 1) return;
    chip.animate([{ transform: `translate(${shiftX}px, ${shiftY}px)` }, { transform: "translate(0, 0)" }], { duration: 170, easing: "cubic-bezier(.2,.8,.2,1)" });
  });
}

function endSearchPointerDrag() {
  if (!searchDrag) return;
  clearTimeout(searchDrag.holdTimer);
  if (searchDrag.dragging) {
    searchDrag.ghost?.remove();
    searchDrag.chip.classList.remove("dragging");
    rebuildSearchRuleSeparators();
  } else {
    toggleSearchChip(searchDrag.chip);
  }
  searchDrag = null;
}

$("#searchRuleBar")?.addEventListener("pointerdown", startSearchPointerDrag);
document.addEventListener("pointermove", moveSearchPointerDrag);
document.addEventListener("pointerup", endSearchPointerDrag);
document.addEventListener("pointercancel", endSearchPointerDrag);
$("#searchRuleBar")?.addEventListener("change", (event) => {
  const chip = event.target.closest(".search-chip");
  if (chip) chip.classList.toggle("checked", event.target.checked);
});


async function doSearch() {
  if (!invoke) { status("Tauri 接口未加载"); return; }
  const value = $("#keyword").value.trim();
  const direct = state.searchMode === "direct";
  let link = null;
  if (direct) {
    if (!value) { showWarning(t("incompleteRepoLink")); return; }
    link = parseRepoLink(value);
    if (link.kind === "incomplete") { showWarning(t("incompleteRepoLink")); return; }
    if (link.kind !== "ok") { showWarning(t("invalidGithubLink")); return; }
    // Do not block the search on a network quota check; refreshQuota runs in the background.
  } else {
    if (!value) { status("先输入关键字，再按回车。"); $("#keyword").focus(); return; }
    // Start the search immediately; quota is refreshed after results arrive.
  }
  state.searched = true;
  const limit = Math.max(1, Math.min(99, Number($("#limit").value) || 10));
  $("#searchBtn").disabled = true;
  $("#searchBtn").textContent = t("searching");
  startSearchLoading();
  try {
    let items;
    if (direct) {
      const repo = await invoke("get_repo_by_url", { url: link.url, token: state.settings?.token || "" });
      items = [repo];
    } else {
      const res = await invoke("search_repos", { query: value, limit, token: state.settings?.token || "", searchFields: selectedSearchFields(), searchPriority: selectedSearchPriority() });
      items = res.items || [];
    }
    state.repos = items;
    state.selected = state.repos.length ? 0 : -1;
    state.repoRenderKey = "";
    pruneReadmeCaches(state.repos);
    renderRepos();
    if (state.selected >= 0) selectRepo(0);
    renderStats();
    loadAllSourceCounts(state.repos);
    refreshQuota();
  } catch (e) {
    status("搜索失败：" + e);
    if (direct) showWarning(t("repoNotFound"));
  } finally {
    stopSearchLoading();
    $("#searchBtn").disabled = false;
    $("#searchBtn").textContent = t("search");
  }
}
function renderSourceTotal() {
  const repos = state.repos || [];
  if (!repos.length) { $("#statSource").textContent = "—"; return; }
  const known = repos.filter((r) => state.sourceCount.has(r.full_name)).length;
  if (known === 0 && state.sourcePending.size > 0) { $("#statSource").textContent = "…"; return; }
  if (known < repos.length) { $("#statSource").textContent = "…"; return; }
  const total = repos.reduce((sum, r) => sum + Number(state.sourceCount.get(r.full_name) || 0), 0);
  $("#statSource").textContent = String(total);
}

function renderStats() {
  const selectedRepo = state.selected >= 0 ? state.repos[state.selected] : null;
  $("#statRepos").textContent = state.repos.length || "—";
  $("#statAssets").textContent = selectedRepo ? (selectedRepo.asset_count || 0) : "—";
  renderSourceTotal();
  $("#repoCount").textContent = state.repos.length ? t("repoCount", { n: state.repos.length }) : t("notSearched");
}


function platformClass(value) {
  const p = String(value || "").toLowerCase();
  if (p === "win" || p === "windows") return "win";
  if (p === "mac" || p === "macos") return "mac";
  if (p === "android") return "android";
  if (p === "harmony" || p === "harmonyos") return "harmony";
  if (p === "linux") return "linux";
  return "other";
}

function installableAssetCount(repo) {
  return (repo.assets || []).filter((asset) => ["Win", "mac", "Linux", "Android", "Harmony"].includes(asset.platform)).length;
}

function dominantPlatform(assets) {
  const counts = {};
  const order = ["Win", "mac", "Linux", "Android", "Harmony"];
  (assets || []).forEach((asset) => {
    const platform = asset.platform;
    if (order.includes(platform)) counts[platform] = (counts[platform] || 0) + 1;
  });
  let best = "";
  let bestCount = 0;
  for (const platform of order) {
    if ((counts[platform] || 0) > bestCount) { best = platform; bestCount = counts[platform]; }
  }
  return best;
}

function renderRepos(force = false) {
  const selectedRepo = state.selected >= 0 ? state.repos[state.selected] : null;
  $("#readmeRepo").textContent = selectedRepo ? (selectedRepo.html_url || `https://github.com/${selectedRepo.full_name}`) : "—";
  const box = $("#repoList");
  const key = state.repos.map((r) => r.full_name).join("|");
  if (!force && state.repos.length > 0 && state.repoRenderKey === key && box.querySelectorAll(".repo-row").length === state.repos.length) {
    box.querySelectorAll(".repo-row").forEach((el) => el.classList.toggle("selected", Number(el.dataset.i) === state.selected));
    return;
  }
  state.repoRenderKey = key;
  if (!state.repos.length) {
    box.innerHTML = `<div class="empty">${t(state.searched ? "noResultsHtml" : "searchEmptyHtml")}</div>`;
    return;
  }
  box.innerHTML = state.repos.map((r, i) => {
    const count = installableAssetCount(r);
    const badgeClass = count > 0 ? "assets" : "none";
    const badgeText = r.tag === "无 Release" ? t("statusNoRelease") : (count > 0 ? t("statusHasAssets", { n: count }) : t("statusNoAssets"));
    const badge = `<span class="badge ${badgeClass}">${esc(badgeText)}</span>`;
    const platforms = [...new Set((r.assets || []).map((a) => a.platform))].map((p) => `<span class="pill ${platformClass(p)}">${esc(platformLabel(p))}</span>`).join("");
    return `<div class="repo-row ${i === state.selected ? "selected" : ""}" data-i="${i}">
      ${badge}
      <div class="repo-main">
        <div class="repo-title"><strong>${esc(r.full_name)}</strong><span class="stars">★ ${Number(r.stars || 0).toLocaleString()}</span></div>
        <div class="repo-desc">${esc(r.description)}</div>
        <div class="repo-meta"><span>${esc(r.tag)}</span>${platforms}</div>
      </div>
    </div>`;
  }).join("");
}

function setDetailContent(html) {
  const body = $("#detailBody");
  body.innerHTML = html;
  body.classList.remove("detail-fade-in");
  void body.offsetWidth;
  body.classList.add("detail-fade-in");
}

function renderMarkdown(source) {
  let text = esc(String(source || ""));
  text = text.replace(/```([\s\S]*?)```/g, (_, code) => `<pre><code>${code}</code></pre>`);
  text = text.replace(/^###### (.*)$/gm, "<h5>$1</h5>");
  text = text.replace(/^##### (.*)$/gm, "<h5>$1</h5>");
  text = text.replace(/^#### (.*)$/gm, "<h4>$1</h4>");
  text = text.replace(/^### (.*)$/gm, "<h3>$1</h3>");
  text = text.replace(/^## (.*)$/gm, "<h2>$1</h2>");
  text = text.replace(/^# (.*)$/gm, "<h1>$1</h1>");
  text = text.replace(/^&gt; (.*)$/gm, "<blockquote>$1</blockquote>");
  text = text.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, '<img alt="$1" src="$2">');
  text = text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>');
  text = text.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  text = text.replace(/`([^`]+)`/g, "<code>$1</code>");
  text = text.replace(/^[-*] (.*)$/gm, "<li>$1</li>");
  text = text.replace(/^\d+\. (.*)$/gm, "<li>$1</li>");
  text = text.replace(/(?:<li>.*<\/li>\n?)+/g, (block) => `<ul>${block}</ul>`);
  text = text.replace(/\n{2,}/g, "</p><p>");
  return `<p>${text}</p>`;
}

function normalizeRepoPath(path) {
  const out = [];
  String(path || "").split("/").forEach((part) => {
    if (!part || part === ".") return;
    if (part === "..") { if (out.length) out.pop(); return; }
    out.push(part);
  });
  return out.join("/");
}

function resolveReadmePath(fullName, currentPath, href) {
  const raw = String(href || "").split("#")[0].split("?")[0];
  if (!raw || raw.startsWith("#") || /^mailto:/i.test(raw)) return "";
  let path = "";
  if (/^https?:\/\//i.test(raw)) {
    try {
      const u = new URL(raw);
      if (u.hostname !== "github.com") return "";
      const prefix = `/${fullName}/`;
      if (!u.pathname.startsWith(prefix)) return "";
      const rest = u.pathname.slice(prefix.length);
      const match = rest.match(/^(?:blob|raw)\/[^/]+\/(.+)$/i);
      if (!match) return "";
      path = decodeURIComponent(match[1]);
    } catch { return ""; }
  } else {
    if (!/\.(md|markdown|mdx)(?:#.*)?$/i.test(raw)) return "";
    const baseDir = currentPath && currentPath.includes("/") ? currentPath.slice(0, currentPath.lastIndexOf("/") + 1) : "";
    path = normalizeRepoPath(baseDir + raw.replace(/^\.?\//, ""));
  }
  return /\.(md|markdown|mdx)$/i.test(path) ? path : "";
}

function decodeAttr(value) {
  return String(value || "").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'");
}

function decodeCamoUrl(url) {
  const match = String(url || "").match(/camo\.githubusercontent\.com\/[^/]+\/([0-9a-f]+)/i);
  if (!match) return "";
  try {
    const hex = match[1];
    const bytes = new Uint8Array(hex.length / 2);
    for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return new TextDecoder("utf-8").decode(bytes);
  } catch {
    return "";
  }
}

function encodeRepoPath(path) {
  return String(path || "").split("/").map((part) => {
    try { return encodeURIComponent(decodeURIComponent(part)); } catch { return encodeURIComponent(part); }
  }).join("/");
}

function resolveImageUrl(url, fullName, currentPath) {
  let raw = decodeAttr(url).trim();
  if (!raw || raw.startsWith("data:")) return raw;
  if (raw.startsWith("//")) raw = "https:" + raw;
  if (/^https?:\/\//i.test(raw)) {
    if (/camo\.githubusercontent\.com/i.test(raw)) {
      const decoded = decodeCamoUrl(raw);
      if (decoded) return decoded;
    }
    return raw;
  }
  if (raw.startsWith("/")) {
    const repoFile = raw.match(/^\/[^/]+\/[^/]+\/(?:raw|blob)\/[^/]+\/(.+)$/i);
    if (!repoFile) return "https://github.com" + raw;
    raw = repoFile[1];
  }
  const baseDir = currentPath && currentPath.includes("/") ? currentPath.slice(0, currentPath.lastIndexOf("/") + 1) : "";
  return `https://raw.githubusercontent.com/${fullName}/HEAD/` + encodeRepoPath(normalizeRepoPath(baseDir + raw.replace(/^\.?\//, "")));
}

function rewriteImageTag(tag, fullName, currentPath) {
  let out = tag;
  const canonical = out.match(/\bdata-canonical-src="([^"]*)"/i);
  out = out.replace(/\bsrc="([^"]*)"/i, (all, url) => {
    let target = canonical && /camo\.githubusercontent\.com/i.test(url) ? decodeAttr(canonical[1]) : url;
    return `src="${esc(resolveImageUrl(target, fullName, currentPath))}"`;
  });
  out = out.replace(/\bdata-src="([^"]*)"/i, (all, url) => `data-src="${esc(resolveImageUrl(url, fullName, currentPath))}"`);
  out = out.replace(/\bsrcset="([^"]*)"/i, (all, value) => {
    const next = String(value).split(",").map((item) => {
      const bits = item.trim().split(/\s+/);
      return resolveImageUrl(bits.shift() || "", fullName, currentPath) + (bits.length ? " " + bits.join(" ") : "");
    }).join(", ");
    return `srcset="${esc(next)}"`;
  });
  return out;
}

function rewriteReadmeHtml(html, fullName, currentPath = "") {
  const pageBase = `https://github.com/${fullName}`;
  let out = String(html)
    .replace(/<img\b[^>]*>/gi, (tag) => rewriteImageTag(tag, fullName, currentPath))
    .replace(/<source\b[^>]*>/gi, (tag) => rewriteImageTag(tag, fullName, currentPath))
    .replace(/(<a[^>]+href=")([^"]+)"/gi, (all, prefix, url) => {
      if (/^(https?:|#|mailto:)/i.test(url)) return all;
      if (url.startsWith("/")) return prefix + "https://github.com" + url + '"';
      const baseDir = currentPath && currentPath.includes("/") ? currentPath.slice(0, currentPath.lastIndexOf("/") + 1) : "";
      return prefix + pageBase + "/blob/HEAD/" + normalizeRepoPath(baseDir + url.replace(/^\.?\//, "")) + '"';
    });
  return out.replace(/<a([^>]+)href="([^"]+)"([^>]*)>/gi, (all, before, href, after) => {
    const target = resolveReadmePath(fullName, currentPath, href);
    if (!target) return all;
    return `<a${before}href="${href}"${after} data-readme-path="${esc(target)}">`;
  });
}


function readmeCacheKey(fullName, path = "") {
  return `${fullName}::${path || ""}`;
}

function trimReadmeCache() {
  while (state.readmeRenderedCache.size > 30) {
    const oldest = state.readmeRenderedCache.keys().next().value;
    if (oldest == null) break;
    state.readmeRenderedCache.delete(oldest);
    state.readmeCache.delete(oldest);
  }
}

function clearReadmeCache(key) {
  state.readmeCache.delete(key);
  state.readmeRenderedCache.delete(key);
}

function pruneReadmeCaches(validRepos) {
  const valid = new Set(validRepos.map((r) => r.full_name));
  for (const key of Array.from(state.readmeCache.keys())) {
    if (!valid.has(key.split("::")[0])) clearReadmeCache(key);
  }
  for (const key of Array.from(state.readmeRenderedCache.keys())) {
    if (!valid.has(key.split("::")[0])) state.readmeRenderedCache.delete(key);
  }
}


async function loadReadmeFor(i, path = null) {
  if (i < 0 || i >= state.repos.length) return;
  const r = state.repos[i];
  const sameRepo = state.readmeRepo === r.full_name;
  const targetPath = path == null ? (sameRepo ? state.readmePath || "" : "") : path;
  state.readmeRepo = r.full_name;
  state.readmePath = targetPath;
  const seq = ++state.readmeSeq;
  const key = readmeCacheKey(r.full_name, targetPath);
  const title = targetPath ? `${targetPath} · ${r.full_name}` : t("readmeTitle", { name: r.full_name });
  $("#detailTitle").textContent = title;
  // Cache hit before showing a loading placeholder; no layout flash when switching back.
  const cachedHtml = state.readmeRenderedCache.get(key);
  if (cachedHtml) {
    setDetailContent(`<div class="readme-body">${cachedHtml}</div>`);
    return;
  }
  const cachedRaw = state.readmeCache.get(key);
  if (cachedRaw) {
    const rendered = String(cachedRaw).trim().startsWith("<") ? rewriteReadmeHtml(cachedRaw, r.full_name, targetPath) : rewriteReadmeHtml(renderMarkdown(cachedRaw), r.full_name, targetPath);
    state.readmeRenderedCache.set(key, rendered);
    trimReadmeCache();
    setDetailContent(`<div class="readme-body">${rendered}</div>`);
    return;
  }
  setDetailContent(`<div class="readme-loading">${t("readmeLoading")}</div>`);
  try {
    const md = targetPath
      ? await invoke("get_repo_readme_file", { fullName: r.full_name, path: targetPath, token: state.settings?.token || "" })
      : await invoke("get_readme", { fullName: r.full_name, token: state.settings?.token || "" });
    if (seq !== state.readmeSeq || state.detailView !== "readme" || state.selected !== i || state.readmePath !== targetPath) return;
    state.readmeCache.set(key, md);
    const rendered = String(md).trim().startsWith("<") ? rewriteReadmeHtml(md, r.full_name, targetPath) : rewriteReadmeHtml(renderMarkdown(md), r.full_name, targetPath);
    state.readmeRenderedCache.set(key, rendered);
    trimReadmeCache();
    setDetailContent(`<div class="readme-body">${rendered}</div>`);
  } catch (e) {
    if (seq === state.readmeSeq && state.detailView === "readme" && state.selected === i && state.readmePath === targetPath) {
      setDetailContent(`<div class="readme-loading">${t("readmeFail")} ${esc(e)}</div>`);
    }
  }
}


async function loadSourceBrowserFor(i) {
  if (i < 0 || i >= state.repos.length) return;
  const r = state.repos[i];
  state.detailView = "source";
  state.sourcePath = "";
  $("#detailTitle").textContent = t("sourceTitle", { name: r.full_name });
  const draw = () => renderSourceBrowser(r);
  if (state.sourceTrees.has(r.full_name)) { draw(); return; }
  setDetailContent(`<div class="readme-loading">${t("sourceLoading")}</div>`);
  try {
    const tree = await invoke("get_repo_tree", { fullName: r.full_name, token: state.settings?.token || "" });
    if (state.detailView !== "source" || state.selected !== i) return;
    state.sourceTrees.set(r.full_name, tree || []);
    draw();
  } catch (e) {
    if (state.detailView === "source" && state.selected === i) {
      setDetailContent(`<div class="readme-loading">${t("sourceFail")} ${esc(e)}</div>`);
    }
  }
}

async function downloadSourceFile(path) {
  if (state.selected < 0) return;
  const repo = state.repos[state.selected];
  const name = path.split("/").pop() || "source-file";
  const rawUrl = `https://raw.githubusercontent.com/${repo.full_name}/HEAD/${path.split("/").map(encodeURIComponent).join("/")}`;
  await startDownload({ url: rawUrl, name });
}

function renderSourceBrowser(repo) {
  const all = state.sourceTrees.get(repo.full_name) || [];
  const current = state.sourcePath;
  const prefix = current ? current + "/" : "";
  const rows = all.filter((entry) => {
    if (current && !entry.path.startsWith(prefix)) return false;
    const rest = entry.path.slice(prefix.length);
    return rest && !rest.includes("/");
  }).sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "tree" ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  const folderIcon = `<svg class="source-svg source-folder" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"></path></svg>`;
  const fileIcon = `<svg class="source-svg source-file" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 3h8l4 4v14H6Z"></path><path d="M14 3v4h4"></path></svg>`;
  const parent = current ? `<div class="source-row source-parent" data-dir="..">${folderIcon}<span>..</span></div>` : "";
  const crumbs = `${esc(repo.full_name)}${current ? " / " + esc(current) : ""}`;
  const list = rows.length ? rows.map((entry) => {
    const dir = entry.kind === "tree";
    const action = dir ? "" : `<button class="btn download-btn source-download" data-file="${esc(entry.path)}">${t("download")}</button>`;
    return `<div class="source-row ${dir ? "source-dir" : "source-file"}" ${dir ? `data-dir="${esc(entry.path)}"` : ""}>${dir ? folderIcon : fileIcon}<span class="source-name">${esc(entry.name)}</span>${action}</div>`;
  }).join("") : `<div class="empty">${t("sourceEmpty")}</div>`;
  setDetailContent(`<div class="source-browser"><div class="source-crumbs">${crumbs}</div><div class="source-list">${parent}${list}</div></div>`);
}

async function showReadme() {
  let i = state.selected;
  if (i < 0 && state.repos.length) i = 0;
  if (i < 0 || i >= state.repos.length) return;
  await selectRepo(i, "readme");
}

function showPackages() {
  if (state.selected >= 0) selectRepo(state.selected, "packages");
}

async function updateSourceCount(repo) {
  const name = repo.full_name;
  if (state.sourcePending.has(name) || state.sourceCount.has(name)) return;
  state.sourcePending.add(name);
  try {
    const count = await invoke("get_source_count", { fullName: name, token: state.settings?.token || "" });
    state.sourceCount.set(name, count);
  } catch {
    state.sourceCount.set(name, 0);
  } finally {
    state.sourcePending.delete(name);
    renderSourceTotal();
  }
}

async function loadAllSourceCounts(repos) {
  const queue = (repos || []).filter((r) => !state.sourceCount.has(r.full_name));
  let cursor = 0;
  const worker = async () => {
    while (cursor < queue.length) {
      const repo = queue[cursor++];
      await updateSourceCount(repo);
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, Math.max(1, queue.length)) }, worker));
  renderSourceTotal();
}


function updateDetailActions() {
  const btn = $("#readmeRefreshBtn");
  if (btn) btn.hidden = state.detailView !== "readme";
}

async function selectRepo(i, forcedView = null) {
  if (i < 0 || i >= state.repos.length) return;
  const view = forcedView || state.detailView || "packages";
  state.selected = i;
  state.detailView = view;
  updateDetailActions();
  renderRepos();
  renderStats();
  const repo = state.repos[i];
  if (view === "readme") {
    await loadReadmeFor(i);
    return;
  }
  if (view === "source") {
    updateSourceCount(repo);
    await loadSourceBrowserFor(i);
    return;
  }
  const r = state.repos[i];
  $("#detailTitle").textContent = t("detailTitleFmt", { name: r.full_name, tag: r.tag });
  setDetailContent(`
    <h3 class="detail-title">${esc(r.full_name)}</h3>
    <div class="detail-sub">${esc(repoStatusLabel(r.status))} · ${esc(r.tag)}</div>
    <div class="description">${esc(r.description || t("noDescription"))}</div>
    <div class="meta-line">★ ${Number(r.stars || 0).toLocaleString()} · ${esc(r.language)} · ${esc(r.license)} · ${esc(t("pushedLabel"))} ${esc(r.pushed_at)} · <a href="#" id="repoLink" style="color:var(--accent)">${esc(t("githubPage"))}</a></div>
    <div class="asset-wrap">${renderAssets(r.assets || [])}</div>`);
  $("#repoLink").addEventListener("click", async (e) => {
    e.preventDefault();
    try { await invoke("open_url", { url: r.html_url || `https://github.com/${r.full_name}` }); } catch {}
  });
  $("#detailBody").querySelectorAll("[data-download]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const a = (r.assets || [])[Number(btn.dataset.download)];
      if (a) startDownload(a);
    });
  });

}

function renderAssets(assets) {
  if (!assets.length) return `<div class="empty" style="padding:28px 10px">${t("noReleaseAssets")}</div>`;
  return `<table class="asset-table"><thead><tr><th>${t("assetPlatform")}</th><th>${t("assetFile")}</th><th>${t("assetSize")}</th><th>${t("assetDownloads")}</th><th>${t("assetStatus")}</th><th></th></tr></thead><tbody>` +
    assets.map((a, i) => `<tr>
      <td><span class="pill ${platformClass(a.platform)}">${esc(platformLabel(a.platform))}</span></td>
      <td class="asset-name plat-${platformClass(a.platform)}">${esc(a.name)}</td>
      <td>${esc(a.size_text)}</td>
      <td>${Number(a.downloads || 0).toLocaleString()}</td>
      <td>${esc(a.state || t("downloadable"))}</td>
      <td class="asset-action"><button class="btn download-btn" data-download="${i}">${t("download")}</button></td>
    </tr>`).join("") + "</tbody></table>";
}

function openDirectDownload() {
  $("#directUrlInput").value = "";
  $("#directDownloadModal").classList.add("open");
  $("#directDownloadModal").setAttribute("aria-hidden", "false");
  setTimeout(() => $("#directUrlInput").focus(), 50);
}

function closeDirectDownload() {
  $("#directDownloadModal").classList.remove("open");
  $("#directDownloadModal").setAttribute("aria-hidden", "true");
}

async function startDirectDownload() {
  const url = $("#directUrlInput").value.trim();
  if (!url) { showWarning(t("directUrlRequired")); return; }
  await startDownload({ url, name: (url.split("/").pop() || "download.bin") });
  closeDirectDownload();
}

async function ensureDownloadDir() {
  let dir = (state.settings?.download_dir || "").trim();
  let exists = false;
  if (dir) {
    try { exists = await invoke("path_exists", { path: dir }); } catch { exists = false; }
  }
  if (!dir) {
    showWarning(t("alertNoDir"));
  } else if (!exists) {
    showWarning(t("alertDirMissing"));
  }
  if (!dir || !exists) {
    const p = await invoke("pick_folder");
    if (!p) return "";
    $("#setDir").value = p;
    if (state.settings) {
      try {
        state.settings = await invoke("save_settings", { settings: { ...state.settings, download_dir: p } });
      } catch {}
    }
    return p;
  }
  return dir;
}

async function startDownload(asset) {
  let url = asset ? asset.url : ($("#directUrlInput")?.value.trim() || "");
  let name = asset ? asset.name : (url.split("/").pop() || "download.bin");
  if (!url) { status("请先选择安装包，或填写直链"); return; }
  const dir = await ensureDownloadDir();
  if (!dir) return;
  if (!(await ensureQuota("download"))) return;
  try {
    state.activeId = await invoke("start_download", {
      url, name, dir,
      speedKb: Number(state.settings?.speed_kb || 0),
      digest: asset?.digest || ""
    });
    status("开始下载：" + name);
    tab("downloads");
  } catch (e) { status("下载失败：" + e); }
}

function historySize(n) {
  const v = Math.max(0, Number(n) || 0);
  if (v >= 1024 * 1024 * 1024) return `${(v / 1024 / 1024 / 1024).toFixed(1)} GB`;
  if (v >= 1024 * 1024) return `${(v / 1024 / 1024).toFixed(1)} MB`;
  return `${Math.max(0, Math.round(v / 1024))} KB`;
}

function finishedText(value) {
  if (!value) return "—";
  const m = String(value).match(/^(\d+)d (\d{2}):(\d{2}):(\d{2})$/);
  if (!m) return value;
  const ms = (Number(m[1]) * 86400 + Number(m[2]) * 3600 + Number(m[3]) * 60 + Number(m[4])) * 1000;
  return new Date(ms).toLocaleString(locale(), { hour12: false });
}

function statusClass(value) {
  return { "已完成": "done", "已删除": "deleted", "已取消": "cancelled", "已超时": "timeout" }[value] || "muted";
}

function renderDownloads(d) {
  const active = d.active || [], hist = d.history || [];
  state.lastDownloads = d;
  $("#activeCount").textContent = t("taskCount", { n: active.length });
  $("#historyCount").textContent = t("recordCount", { n: hist.length });
  $("#activeList").innerHTML = active.length ? active.map((x) => {
    const pct = x.total > 0 ? Math.min(100, Math.round(x.done * 100 / x.total)) : 0;
    return `<div class="download-item">
      <div class="download-top">
        <span class="download-name">${esc(x.name)}</span>
        <span class="download-right">
          ${x.status === "准备中" || x.status === "连接中" ? `<span class="connecting-text">${t("connectingText")}</span>` : ""}
          <button class="pause-task ${x.status === "已暂停" ? "resume" : ""}" data-id="${esc(x.id)}" ${x.status === "取消中…" ? "disabled" : ""}>${x.status === "已暂停" ? t("resume") : t("pause")}</button>
          <button class="cancel-task" data-id="${esc(x.id)}" ${x.status === "取消中…" ? "disabled" : ""}>${t("cancel")}</button>
        </span>
      </div>
      <div class="progress"><i style="width:${pct}%"></i></div>
      <div class="download-meta active-meta">
        <span class="active-progress"><b>${fmt(x.done)}${x.total ? " / " + fmt(x.total) : ""}</b></span>
        <span class="active-speed"><b>${esc(x.speed || "—")}</b></span>
        <span class="active-path" title="${esc(x.path)}"><b>${esc(x.path)}</b></span>
      </div>
    </div>`;
  }).join("") : `<div class="empty">${t("noActiveDownloads")}</div>`;
  $("#historyList").innerHTML = hist.length ? hist.map((x) => {
    const status = x.status || "已完成";
    const displayStatus = downloadStatusLabel(status);
    const cls = statusClass(status);
    const canOpen = status === "已完成";
    return `<div class="download-item history-item">
      <div class="history-name"><span class="download-name">${esc(x.name)}</span><span class="history-path">${esc(x.path)}</span></div>
      <div class="history-time">${esc(finishedText(x.finished))}</div>
      <div class="history-size">${historySize(Math.max(Number(x.total) || 0, Number(x.done) || 0))}</div>
      <div class="history-status ${cls}">${esc(displayStatus)}</div>
      <div class="history-action">
        <button class="file-locator ${canOpen ? "" : "disabled"}" data-path="${esc(x.path)}" title="${canOpen ? t("openLocation") : t("fileMissing")}" aria-label="${t("openLocation")}" ${canOpen ? "" : "disabled"}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 6.5h6l2 2h9v9.5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 2.5 18V8a1.5 1.5 0 0 1 1-1.5Z"/><path d="M2.8 10h18.4"/></svg>
        </button>
      </div>
    </div>`;
  }).join("") : `<div class="empty">${t("noHistory")}</div>`;
  if (state.activeId && !active.some((x) => x.id === state.activeId)) state.activeId = active[0]?.id || "";
}

let downloadsBusy = false;
async function refreshDownloads(force = false) {
  if (!invoke || downloadsBusy) return;
  if (!force && state.currentPage !== "downloads") return;
  downloadsBusy = true;
  try { renderDownloads(await invoke("get_downloads")); } catch {}
  finally { downloadsBusy = false; }
}

$("#activeList").addEventListener("click", async (e) => {
  const pauseBtn = e.target.closest(".pause-task");
  if (pauseBtn && !pauseBtn.disabled) {
    const paused = pauseBtn.classList.contains("resume");
    try { await invoke(paused ? "resume_download" : "pause_download", { id: pauseBtn.dataset.id }); } catch {}
    refreshDownloads();
    return;
  }
  const btn = e.target.closest(".cancel-task");
  if (!btn || btn.disabled) return;
  try { await invoke("cancel_download", { id: btn.dataset.id }); } catch {}
});

$("#detailBody").addEventListener("click", async (e) => {
  const readmeLink = e.target.closest("a[data-readme-path]");
  if (readmeLink && state.detailView === "readme" && state.selected >= 0) {
    e.preventDefault();
    e.stopPropagation();
    await loadReadmeFor(state.selected, readmeLink.dataset.readmePath);
    return;
  }
  const link = e.target.closest("a");
  if (link && !e.defaultPrevented && link.href) {
    e.preventDefault();
    e.stopPropagation();
    try { await invoke("open_external", { url: link.href }); } catch {}
    return;
  }
  const download = e.target.closest(".source-download");
  if (download && state.detailView === "source" && state.selected >= 0) {
    e.stopPropagation();
    await downloadSourceFile(download.dataset.file);
    return;
  }
  const row = e.target.closest(".source-row");
  if (!row || !row.dataset.dir || state.detailView !== "source") return;
  state.sourcePath = row.dataset.dir === ".." ? state.sourcePath.split("/").slice(0, -1).join("/") : row.dataset.dir;
  if (state.selected >= 0) renderSourceBrowser(state.repos[state.selected]);
});

$("#historyList").addEventListener("click", async (e) => {
  const btn = e.target.closest(".file-locator");
  if (!btn || btn.disabled) return;
  try { await invoke("open_path", { path: btn.dataset.path }); } catch {}
});


const TOKEN_HISTORY_KEY = "githubsearch_token_history";

function readLegacyTokenHistory() {
  try {
    const raw = JSON.parse(localStorage.getItem(TOKEN_HISTORY_KEY) || "[]");
    return Array.isArray(raw) ? raw.map((x) => String(x.token || x)).filter(Boolean) : [];
  } catch { return []; }
}
async function refreshTokenHistory() {
  try {
    const legacy = readLegacyTokenHistory();
    let list;
    if (legacy.length) {
      list = await invoke("merge_token_history", { tokens: legacy });
      try { localStorage.removeItem(TOKEN_HISTORY_KEY); } catch {}
    } else {
      list = await invoke("get_token_history");
    }
    state.tokenHistory = Array.isArray(list) ? list : [];
  } catch {
    state.tokenHistory = [];
  }
  renderTokenHistory();
}
function maskToken(t) {
  if (t.length <= 12) return t.slice(0, 2) + "****" + t.slice(-2);
  return t.slice(0, 7) + "…" + t.slice(-4);
}
async function copyTextToClipboard(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {}
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.left = "-9999px";
    area.style.top = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

function renderTokenHistory() {
  const box = $("#tokenHistoryList");
  const list = state.tokenHistory;
  if (!list.length) {
    box.innerHTML = `<div class="empty" style="padding:30px 12px">${t("tokenEmptyHtml")}</div>`;
    return;
  }
  box.innerHTML = list.map((x, i) => `<div class="token-history-row">
    <div class="token-history-main">
      <div class="token-history-token">${esc(maskToken(String(x.token || "")))}</div>
      <div class="token-history-time">${new Date(Number(x.at) || Date.now()).toLocaleString(locale())}</div>
    </div>
    <button class="btn ghost" data-token-copy="${i}">${t("copy")}</button>
  </div>`).join("");
  box.querySelectorAll("[data-token-copy]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const item = list[Number(btn.dataset.tokenCopy)];
      if (!item) return;
      const ok = await copyTextToClipboard(item.token);
      if (!ok) return;
      btn.textContent = t("copied");
      btn.disabled = true;
      btn.tabIndex = -1;
      btn.setAttribute("aria-disabled", "true");
    });
  });
}
async function openTokenHistory() {
  await refreshTokenHistory();
  renderTokenHistory();
  $("#tokenModal").classList.add("open");
  $("#tokenModal").setAttribute("aria-hidden", "false");
}
function closeTokenHistory() {
  $("#tokenModal").classList.remove("open");
  $("#tokenModal").setAttribute("aria-hidden", "true");
}

async function loadSettings() {
  state.settings = await invoke("get_settings");
  const s = state.settings;
  state.lang = (window.I18N && window.I18N[s.language]) ? s.language : "zh-CN";
  $("#setLanguage").value = state.lang;
  $("#setDir").value = s.download_dir || "";
  $("#setTray").checked = !!s.close_to_tray;
  $("#setToken").value = s.token || "";
  const fields = String(s.search_fields || "name,description,readme").split(",");
  const priority = String(s.search_priority || "name,description,readme").split(",");
  renderSearchRuleChips(priority, fields);
  applySpeedSetting(Number(s.speed_kb) || 0);
}

function syncSpeedInput() {
  const unit = $("#setSpeedUnit").value;
  const input = $("#setSpeed");
  const unlimited = unit === "none";
  input.disabled = unlimited;
  input.tabIndex = unlimited ? -1 : 0;
  input.setAttribute("aria-disabled", unlimited ? "true" : "false");
  input.max = unit === "gb" ? "10" : (unit === "mb" ? "1024" : "1048576");
  if (unlimited) input.value = "0";
  else if (!Number(input.value)) input.value = "1";
}
function applySpeedSetting(kb) {
  if (!kb || kb <= 0) {
    $("#setSpeedUnit").value = "none";
    $("#setSpeed").value = "0";
  } else if (kb % (1024 * 1024) === 0) {
    $("#setSpeedUnit").value = "gb";
    $("#setSpeed").value = String(kb / (1024 * 1024));
  } else if (kb % 1024 === 0) {
    $("#setSpeedUnit").value = "mb";
    $("#setSpeed").value = String(kb / 1024);
  } else {
    $("#setSpeedUnit").value = "kb";
    $("#setSpeed").value = String(kb);
  }
  syncSpeedInput();
}
function speedToKb() {
  const unit = $("#setSpeedUnit").value;
  if (unit === "none") return 0;
  const n = Math.max(0, Number($("#setSpeed").value) || 0);
  const mult = unit === "gb" ? 1024 * 1024 : (unit === "mb" ? 1024 : 1);
  return Math.round(n * mult);
}

function markSettingsDirty() {
  const b = $("#saveSettings");
  if (b.disabled) { b.disabled = false; b.textContent = t("saveSettings"); b.style.background = ""; b.style.borderColor = ""; b.style.color = ""; b.style.opacity = ""; b.tabIndex = 0; }
}

["setDir", "setSpeed", "setTray", "setToken"].forEach((id) => {
  const el = $("#" + id);
  el.addEventListener("input", markSettingsDirty);
  el.addEventListener("change", markSettingsDirty);
});

$("#setSpeedUnit").addEventListener("change", () => { syncSpeedInput(); markSettingsDirty(); });
$("#setLanguage").addEventListener("change", () => { applyLanguage($("#setLanguage").value); markSettingsDirty(); });
$("#assetsBtn").addEventListener("click", showPackages);
let readmeLinkHovered = false;
$("#sourceBtn").addEventListener("click", () => {
  if (state.selected >= 0) selectRepo(state.selected, "source");
});
$("#repoList").addEventListener("click", (e) => {
  const row = e.target.closest(".repo-row");
  if (!row) return;
  clearTimeout(state.repoClickTimer);
  state.repoClickTimer = setTimeout(() => selectRepo(Number(row.dataset.i)), 30);
});
$("#readmeBtn").addEventListener("click", () => { showReadme(); });
$("#readmeRefreshBtn").addEventListener("click", async () => {
  if (state.detailView !== "readme" || state.selected < 0) return;
  const repo = state.repos[state.selected];
  if (!repo) return;
  clearReadmeCache(readmeCacheKey(repo.full_name, state.readmePath));
  await loadReadmeFor(state.selected, state.readmePath);
});
$("#readmeLinkModule").addEventListener("mouseenter", () => { readmeLinkHovered = true; });
$("#readmeLinkModule").addEventListener("mouseleave", () => { readmeLinkHovered = false; });
$("#readmeLinkModule").addEventListener("click", (e) => {
  if (!readmeLinkHovered) return;
  e.stopPropagation();
  copyRepoLink();
});
$("#warningText").addEventListener("click", closeWarning);
$("#quotaBtn").addEventListener("click", openQuotaModal);
$("#quotaModalClose").addEventListener("click", closeQuotaModal);
$("#quotaModal").addEventListener("click", (e) => { if (e.target === $("#quotaModal")) closeQuotaModal(); });
$("#quotaWarningClose").addEventListener("click", closeQuotaWarning);
$("#quotaWarningOk").addEventListener("click", closeQuotaWarning);
$("#quotaWarningModal").addEventListener("click", (e) => { if (e.target === $("#quotaWarningModal")) closeQuotaWarning(); });
$("#tokenHistoryBtn").addEventListener("click", openTokenHistory);
$("#tokenModalClose").addEventListener("click", closeTokenHistory);
$("#tokenModal").addEventListener("click", (e) => { if (e.target === $("#tokenModal")) closeTokenHistory(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") { closeTokenHistory(); closeQuotaModal(); closeQuotaWarning(); closeWarning(); closeDirectDownload(); } });

$("#setBrowse").addEventListener("click", async () => {
  const p = await invoke("pick_folder");
  if (p) { $("#setDir").value = p; markSettingsDirty(); }
});

$("#saveSettings").addEventListener("click", async () => {
  const settings = {
    download_dir: $("#setDir").value.trim(),
    speed_kb: speedToKb(),
    close_to_tray: $("#setTray").checked,
    token: $("#setToken").value.trim(),
    language: state.lang,
    search_fields: selectedSearchFields(),
    search_priority: selectedSearchPriority()
  };
  try {
    const oldToken = state.settings?.token || "";
    state.settings = await invoke("save_settings", { settings });
    if (oldToken !== state.settings.token) {
      state.readmeCache.clear();
      state.readmeRenderedCache.clear();
      state.readmeRepo = "";
      state.readmePath = "";
    }
    refreshTokenHistory();
    refreshQuota();
    const b = $("#saveSettings");
    b.textContent = t("savedSettings");
    b.disabled = true;
    b.style.background = "#082b6a";
    b.style.borderColor = "#082b6a";
    b.style.color = "#c8ccd4";
    b.style.opacity = "1";
    b.tabIndex = -1;
  } catch (e) { status("保存失败：" + e); }
});

$("#resetSettings").addEventListener("click", async () => {
  const def = await invoke("get_default_download_dir");
  $("#setDir").value = def || "";
  applySpeedSetting(0);
  $("#setTray").checked = true;
  $("#setToken").value = "";
  renderSearchRuleChips(["name", "description", "readme"], ["name", "description", "readme"]);
  state.lang = "zh-CN";
  $("#setLanguage").value = state.lang;
  applyLanguage(state.lang);
  markSettingsDirty();
});

(async function boot() {
  if (!invoke) { status("Tauri 接口未加载，请使用打包后的程序运行"); return; }
  try { await loadSettings(); } catch {}
  applyLanguage(state.lang);
  refreshTokenHistory();
  refreshQuota();
  refreshDownloads(true);
  state.poll = setInterval(refreshDownloads, 1200);
  setInterval(refreshQuota, 5000);
  setInterval(updateQuotaTimers, 1000);
})();

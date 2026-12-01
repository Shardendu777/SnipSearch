const $ = (selector) => document.querySelector(selector);
const grid = $("#photo-grid");
const searchInput = $("#search-input");
const uploadDialog = $("#upload-dialog");
const photoDialog = $("#photo-dialog");
const PAGE_SIZE = 100;
let photos = [];
let totalPhotos = 0;
let libraryTotal = 0;
let currentQuery = "";
let selectedFile = null;
let currentUser = null;
let searchRequestId = 0;
let profileGeneration = 0;
let activePhoto = null;
let folderAccessEnabled = false;
let folderConfigured = false;
let folderScanInProgress = false;
let folderFileCount = 0;
let folderPhotoCount = 0;
let folderOcrInProgress = false;
let pendingFolderOcr = [];
let queuedFolderOcrIds = new Set();
let folderOcrSessionCompleted = 0;
let folderOcrSessionTotal = 0;
let folderOcrRunId = 0;

// ── TAB MANAGEMENT ──────────────────────────────────────────────
const TAB_IDS = ["discover", "gallery", "settings"];

function switchTab(tabName) {
  TAB_IDS.forEach((id) => {
    const panel = document.getElementById("tab-" + id);
    const btn = document.getElementById("tab-btn-" + id);
    const isActive = id === tabName;
    panel.hidden = !isActive;
    panel.classList.toggle("active", isActive);
    btn.classList.toggle("active", isActive);
  });
}

document.getElementById("main-nav").addEventListener("click", (event) => {
  const btn = event.target.closest("[data-tab]");
  if (btn) {
    switchTab(btn.dataset.tab);
    if (btn.dataset.tab === "gallery" && (!photos.length || currentQuery !== searchInput.value.trim())) {
      loadPhotos(searchInput.value.trim());
    }
  }
});

// Open upload dialog from Gallery header or empty state
document.querySelectorAll("[data-open-upload]").forEach((button) => {
  button.addEventListener("click", () => uploadDialog.showModal());
});

// ── AUTH ────────────────────────────────────────────────────────
function showPrivateLibrary(user) {
  profileGeneration++;
  resetProfileView();
  currentUser = user;
  $("#auth-view").hidden = true;
  $("#app-header").hidden = false;
  $("#app-main").hidden = false;
  $("#signed-in-as").textContent = user.username;
  switchTab("discover");
  loadPhotoIndex();
  refreshFolderSettings(true);
}

function showAuth() {
  profileGeneration++;
  currentUser = null;
  resetProfileView();
  $("#auth-view").hidden = false;
  $("#app-header").hidden = true;
  $("#app-main").hidden = true;
  $("#profile-error").hidden = true;
}

function resetProfileView() {
  searchRequestId++;
  folderAccessEnabled = false;
  folderConfigured = false;
  folderFileCount = 0;
  folderPhotoCount = 0;
  folderOcrInProgress = false;
  pendingFolderOcr = [];
  queuedFolderOcrIds = new Set();
  folderOcrRunId++;
  folderOcrSessionCompleted = 0;
  folderOcrSessionTotal = 0;
  photos = [];
  totalPhotos = 0;
  libraryTotal = 0;
  currentQuery = "";
  activePhoto = null;
  if (photoDialog.open) photoDialog.close();
  if (uploadDialog.open) uploadDialog.close();
  selectedFile = null;
  $("#upload-form").reset();
  $("#upload-preview").removeAttribute("src");
  $("#selected-file-preview").hidden = true;
  $("#upload-progress").hidden = true;
  searchInput.value = "";
  syncSearchClear();
  $("#search-feedback").textContent = "";
  showSearchPrompt();
}

async function selectProfile(form) {
  const error = $("#profile-error");
  error.hidden = true;
  const button = form.querySelector("button[type='submit']");
  button.disabled = true;
  try {
    const response = await fetch("/api/profile", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: form.elements.username.value }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Could not open this profile.");
    form.reset();
    showPrivateLibrary(data.user);
  } catch (cause) {
    error.textContent = cause.message || "Could not open the profile.";
    error.hidden = false;
  } finally {
    button.disabled = false;
  }
}

$("#profile-form").addEventListener("submit", (event) => {
  event.preventDefault();
  selectProfile(event.currentTarget);
});
$("#logout-button").addEventListener("click", async () => {
  await fetch("/api/logout", { method: "POST" });
  searchInput.value = "";
  showAuth();
});

async function refreshFolderSettings(scanOnStart = false) {
  const generation = profileGeneration;
  try {
    const response = await fetch("/api/screenshot-folder");
    if (!response.ok || generation !== profileGeneration) return;
    const setting = await response.json();
    const enabled = Boolean(setting.enabled);
    folderAccessEnabled = enabled;
    folderConfigured = Boolean(setting.folderName);
    $("#folder-access-title").textContent = enabled ? `Access is on · ${setting.folderName || "selected folder"}` : "Folder access is off";
    $("#folder-access-description").textContent = enabled
      ? "TextLens automatically reads new supported images from this folder and adds each one after it is read, without copying it into the app."
      : "Your manually uploaded photos are always available. Choose a folder to read screenshots directly without copying them into TextLens.";
    $("#enable-folder-access").hidden = enabled;
    updateFolderActionButtons();
    if (scanOnStart && enabled && generation === profileGeneration) {
      await scanScreenshotFolder("scan", "", { quietIfIdle: true });
    }
  } catch {
    if (generation !== profileGeneration) return;
    $("#folder-access-status").textContent = "Folder settings could not be loaded. Manual photo uploads still work.";
  }
}

async function chooseScreenshotFolder() {
  const status = $("#folder-access-status");
  status.textContent = "Choose the folder TextLens may access in the Windows folder picker.";
  try {
    if (!window.pywebview?.api?.choose_screenshot_folder) {
      status.textContent = "Folder access is available in the TextLens desktop app. You can still upload photos manually.";
      return;
    }
    const folderPath = await window.pywebview.api.choose_screenshot_folder();
    if (!folderPath) {
      status.textContent = "No folder was selected. Manual photo uploads are still available.";
      return;
    }
    await scanScreenshotFolder("select", folderPath);
  } catch {
    status.textContent = "Folder access was not granted. You can still upload photos manually.";
  }
}

function showFolderScanStatus(message) {
  $("#folder-access-status").textContent = message;
  if ($("#tab-discover").classList.contains("active") && !searchInput.value.trim()) {
    $("#search-feedback").textContent = message;
  }
}

function updateFolderActionButtons() {
  const reading = folderOcrInProgress || pendingFolderOcr.length > 0;
  $("#enable-folder-access").hidden = folderAccessEnabled || reading;
  $("#stop-folder-reading").hidden = !reading;
  $("#disable-folder-access").hidden = !folderConfigured || !folderAccessEnabled || reading;
}

async function scanScreenshotFolder(action = "scan", folderPath = "", options = {}) {
  if (folderScanInProgress) return;
  folderScanInProgress = true;
  const generation = profileGeneration;
  const quietIfIdle = Boolean(options.quietIfIdle);
  if (!quietIfIdle) showFolderScanStatus("Checking the selected folder for new screenshots…");
  const buttons = [$("#enable-folder-access"), $("#stop-folder-reading"), $("#disable-folder-access")];
  buttons.forEach((button) => { button.disabled = true; });
  try {
    const response = await fetch("/api/screenshot-folder", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, folderPath }),
    });
    const data = await response.json();
    if (generation !== profileGeneration) return;
    if (!response.ok) throw new Error(data.error || "Could not read that folder.");
    if (["disable", "stop"].includes(action)) {
      folderAccessEnabled = false;
      pendingFolderOcr = [];
      queuedFolderOcrIds = new Set();
      folderOcrInProgress = false;
      if (action === "stop") {
        showFolderScanStatus(`Stopped reading. Removed ${Number(data.removedPhotos) || 0} folder photos from your gallery.`);
      } else {
        showFolderScanStatus(`Folder access is off. Removed ${Number(data.removedPhotos) || 0} folder photos from your gallery. Manually uploaded photos remain.`);
      }
      await refreshFolderSettings(false);
      await loadPhotoIndex();
      await refreshLoadedPhotos();
      return;
    }
    const added = data.added || [];
    const pending = data.pendingOcr || [];
    const cleanedCopies = Number(data.cleanedCopies) || 0;
    folderFileCount = Number(data.folderFileCount) || 0;
    folderPhotoCount = Number(data.folderPhotoCount) || 0;
    if (quietIfIdle && !added.length && !pending.length && !cleanedCopies) return;
    if (!folderOcrInProgress && pendingFolderOcr.length === 0) {
      folderOcrSessionCompleted = 0;
      folderOcrSessionTotal = 0;
    }
    for (const photo of pending) {
      if (queuedFolderOcrIds.has(photo.id)) continue;
      queuedFolderOcrIds.add(photo.id);
      pendingFolderOcr.push(photo);
      folderOcrSessionTotal++;
    }
    await loadPhotoIndex();
    if (pendingFolderOcr.length || folderOcrInProgress) {
      updateFolderActionButtons();
      showFolderScanStatus(`Reading ${folderOcrSessionCompleted + (folderOcrInProgress ? 1 : 0)} of ${folderOcrSessionTotal} pending photos · ${folderPhotoCount} readable in folder · ${libraryTotal} in gallery.`);
      if (!folderOcrInProgress) void processFolderOcrQueue(generation);
    } else if (!quietIfIdle) {
      showFolderScanStatus(added.length
        ? `Added ${added.length} new screenshots. ${folderFileCount} files found · ${folderPhotoCount} readable photos · ${libraryTotal} in gallery.`
        : `No new screenshots. ${folderFileCount} files found · ${folderPhotoCount} readable photos · ${libraryTotal} in gallery.`);
    }
    if (cleanedCopies) {
      showFolderScanStatus(`Removed ${cleanedCopies} duplicate image ${cleanedCopies === 1 ? "copy" : "copies"} from TextLens storage.`);
    }
  } catch (error) {
    if (generation !== profileGeneration) return;
    showFolderScanStatus(error.message || "Could not read the selected folder. Manual uploads still work.");
  } finally {
    folderScanInProgress = false;
    buttons.forEach((button) => { button.disabled = false; });
    updateFolderActionButtons();
  }
}

async function processFolderOcrQueue(generation) {
  if (folderOcrInProgress) return;
  folderOcrInProgress = true;
  const runId = folderOcrRunId;
  updateFolderActionButtons();
  let failed = 0;
  try {
    while (pendingFolderOcr.length) {
      if (generation !== profileGeneration || runId !== folderOcrRunId) return;
      const photo = pendingFolderOcr.shift();
      showFolderScanStatus(`Reading ${folderOcrSessionCompleted + 1} of ${folderOcrSessionTotal} pending photos · ${folderPhotoCount} readable in folder · ${libraryTotal} in gallery.`);
      try {
        const imageResponse = await fetch(photo.url);
        if (!imageResponse.ok) throw new Error("Could not open screenshot.");
        const blob = await imageResponse.blob();
        if (generation !== profileGeneration || runId !== folderOcrRunId) return;
        const file = new File([blob], photo.name || "screenshot.png", { type: blob.type || "image/png" });
        const result = await readTextWithOcr(file, () => {}, { fast: true });
        if (generation !== profileGeneration || runId !== folderOcrRunId) return;
        const ocrResponse = await fetch(`/api/photos/${photo.id}/ocr`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: result.text }),
        });
        if (!ocrResponse.ok) throw new Error("Could not save screenshot text.");
        await loadPhotoIndex();
        await refreshLoadedPhotos();
      } catch (error) {
        failed++;
        console.warn("Could not read screenshot from the selected folder.", error);
      } finally {
        queuedFolderOcrIds.delete(photo.id);
        folderOcrSessionCompleted++;
      }
    }
    if (generation !== profileGeneration || runId !== folderOcrRunId) return;
    await refreshFolderSettings(false);
    showFolderScanStatus(`Folder scan complete. ${folderFileCount} files found · ${folderPhotoCount} readable photos · ${libraryTotal} available in the gallery.${failed ? ` ${failed} photos will be retried automatically.` : ""}`);
  } finally {
    if (runId === folderOcrRunId) folderOcrInProgress = false;
    updateFolderActionButtons();
    if (pendingFolderOcr.length && currentUser) void processFolderOcrQueue(profileGeneration);
  }
}

async function updateFolderPhotos(action) {
  if (folderScanInProgress) return;
  folderOcrRunId++;
  pendingFolderOcr = [];
  queuedFolderOcrIds = new Set();
  folderOcrInProgress = false;
  folderOcrSessionCompleted = 0;
  folderOcrSessionTotal = 0;
  updateFolderActionButtons();
  await scanScreenshotFolder(action);
}

// Check for new files in the selected folder while the user's library is open.
// The server deduplicates known paths, so only new images are sent to OCR.
window.setInterval(() => {
  if (currentUser && folderAccessEnabled) {
    scanScreenshotFolder("scan", "", { quietIfIdle: true });
  }
}, 5000);

$("#enable-folder-access").addEventListener("click", chooseScreenshotFolder);
$("#stop-folder-reading").addEventListener("click", () => updateFolderPhotos("stop"));
$("#disable-folder-access").addEventListener("click", () => updateFolderPhotos("disable"));

// ── UTILITIES ───────────────────────────────────────────────────
function escapeHtml(value = "") {
  return String(value).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
}

function timeAgo(value) {
  const minutes = Math.max(0, Math.floor((Date.now() - new Date(value).getTime()) / 60000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hr${hours === 1 ? "" : "s"} ago`;
  const days = Math.floor(hours / 24);
  return days < 7 ? `${days} day${days === 1 ? "" : "s"} ago` : new Date(value).toLocaleDateString();
}

function showSearchPrompt() {
  searchRequestId++;
  photos = [];
  totalPhotos = 0;
  currentQuery = searchInput.value.trim();
  grid.replaceChildren();
  grid.hidden = true;
  $("#gallery-pagination").hidden = true;
  $("#result-count").textContent = "";
  $("#results-caption").textContent = "Search your photos from Discover.";
  $("#empty-title").textContent = "Ready when you are";
  $("#empty-copy").textContent = "Enter a word or phrase on Discover and click Search to see related photos.";
  $("#empty-reset").hidden = true;
  $("#reindex-photos").hidden = true;
  $("#empty-state").hidden = false;
}

async function loadPhotoIndex() {
  const generation = profileGeneration;
  try {
    const response = await fetch("/api/photos?q=&offset=0&limit=1");
    if (!response.ok || generation !== profileGeneration) return;
    const data = await response.json();
    if (generation !== profileGeneration) return;
    libraryTotal = Number(data.total) || 0;
  } catch (_) {
    // The search action reports library connection errors to the user.
  }
}

function photoTileMarkup(photo, index, query) {
  const title = photo.caption || photo.name || "Untitled photo";
  const text = photo.excerpt || photo.text || "No readable text was found in this photo.";
  const match = query && photo.match ? `<div class="match-preview">"${escapeHtml(photo.match)}"</div>` : "";
  return `<article class="photo-tile" tabindex="0" role="button" data-photo-index="${index}" aria-label="View ${escapeHtml(title)}"><div class="tile-image"><img src="${escapeHtml(photo.url)}" alt="${escapeHtml(title)}" loading="lazy"><span class="tile-tag">✳ OCR indexed</span></div><div class="tile-body"><h3>${escapeHtml(title)}</h3><p class="tile-snippet">${escapeHtml(text)}</p>${match}<div class="tile-footer"><span class="tile-owner"><span class="mini-avatar">▣</span>Private to you</span><span>${escapeHtml(timeAgo(photo.createdAt))}</span></div></div></article>`;
}

function renderPhotos(items, query = "", { append = false, total = 0 } = {}) {
  const startIndex = append ? photos.length : 0;
  photos = append ? photos.concat(items) : items;
  totalPhotos = Number(total) || 0;
  currentQuery = query;
  if (!query) libraryTotal = totalPhotos;
  $("#result-count").textContent = query
    ? `${totalPhotos} ${totalPhotos === 1 ? "match" : "matches"}`
    : `${totalPhotos} ${totalPhotos === 1 ? "photo" : "photos"}`;
  $("#results-caption").textContent = query
    ? `Showing ${photos.length} of ${totalPhotos} photos matching "${query}".`
    : `Showing ${photos.length} of ${totalPhotos} photos in this profile.`;
  $("#empty-title").textContent = query ? "No words found" : "Your library is ready";
  $("#empty-copy").textContent = query ? "No saved text matches this search. Clear it to browse your screenshots, then open one and choose Improve text reading if OCR missed the words." : "Upload a screenshot above. Its words will be ready to find here.";
  $("#empty-reset").hidden = !query || photos.length > 0;
  $("#reindex-photos").hidden = !query || photos.length > 0 || libraryTotal === 0;
  $("#empty-state").hidden = photos.length !== 0;
  grid.hidden = photos.length === 0;
  const markup = items.map((photo, index) => photoTileMarkup(photo, startIndex + index, query)).join("");
  if (append) grid.insertAdjacentHTML("beforeend", markup);
  else grid.innerHTML = markup;
  $("#gallery-pagination").hidden = photos.length === 0 || photos.length >= totalPhotos;
  $("#gallery-page-summary").textContent = `Showing ${photos.length} of ${totalPhotos}`;
}

async function loadPhotos(query = "", { append = false } = {}) {
  const normalizedQuery = query.trim();
  if (append && normalizedQuery !== currentQuery) return false;
  const requestId = ++searchRequestId;
  const generation = profileGeneration;
  const offset = append ? photos.length : 0;
  if (!append) currentQuery = normalizedQuery;
  $("#search-feedback").textContent = normalizedQuery ? `Searching your photos for "${normalizedQuery}"…` : "";
  try {
    const response = await fetch(`/api/photos?q=${encodeURIComponent(normalizedQuery)}&offset=${offset}&limit=${PAGE_SIZE}`);
    if (!response.ok) throw new Error("Could not reach the photo library.");
    const data = await response.json();
    if (requestId !== searchRequestId || generation !== profileGeneration) return false;
    renderPhotos(data.photos || [], normalizedQuery, { append, total: data.total });
    if (normalizedQuery) {
      $("#search-feedback").textContent = data.total
        ? `Found ${data.total} ${data.total === 1 ? "photo" : "photos"} matching "${normalizedQuery}".`
        : `No saved text matches "${normalizedQuery}". Clear search and re-read a photo if its text was missed.`;
    }
    return true;
  } catch (error) {
    if (requestId !== searchRequestId || generation !== profileGeneration) return false;
    if (!append) {
      grid.hidden = true;
      $("#empty-state").hidden = false;
      $("#empty-title").textContent = "Could not load the library";
      $("#empty-copy").textContent = "Start the TextLens server and refresh this page.";
      $("#result-count").textContent = "";
      $("#gallery-pagination").hidden = true;
    }
    $("#search-feedback").textContent = normalizedQuery ? "Search could not reach your private library. Check that the server is running." : "";
    return false;
  }
}

async function refreshLoadedPhotos(minimumCount = 0) {
  const query = searchInput.value.trim();
  const targetCount = Math.max(photos.length, minimumCount);
  if (!await loadPhotos(query) || currentQuery !== query) return;
  while (photos.length < targetCount && photos.length < totalPhotos && currentQuery === query) {
    if (!await loadPhotos(query, { append: true })) break;
  }
}

async function fetchAllPhotos(query = "") {
  const generation = profileGeneration;
  const collected = [];
  let total = 0;
  do {
    const response = await fetch(`/api/photos?q=${encodeURIComponent(query)}&offset=${collected.length}&limit=${PAGE_SIZE}`);
    if (!response.ok) throw new Error("Could not load all photos in this profile.");
    const data = await response.json();
    if (generation !== profileGeneration) return [];
    total = Number(data.total) || 0;
    const page = data.photos || [];
    if (!page.length) break;
    collected.push(...page);
  } while (collected.length < total);
  return collected;
}

$("#load-more-photos").addEventListener("click", async () => {
  const button = $("#load-more-photos");
  if (button.disabled || photos.length >= totalPhotos) return;
  button.disabled = true;
  try {
    await loadPhotos(currentQuery, { append: true });
  } finally {
    button.disabled = false;
  }
});
// ── SEARCH ──────────────────────────────────────────────────────
function syncSearchClear() { $("#search-clear").hidden = !searchInput.value; }

async function submitSearch({ navigateToGallery = false } = {}) {
  const q = searchInput.value.trim();
  await loadPhotos(q);
  if (navigateToGallery && q && $("#tab-discover").classList.contains("active")) {
    switchTab("gallery");
  }
}

searchInput.addEventListener("input", () => {
  syncSearchClear();
  showSearchPrompt();
  $("#search-feedback").textContent = "";
});
$("#search-submit").addEventListener("click", () => submitSearch({ navigateToGallery: true }));
$("#search-clear").addEventListener("click", () => {
  searchInput.value = "";
  syncSearchClear();
  showSearchPrompt();
  $("#search-feedback").textContent = "";
  searchInput.focus();
});
$("#empty-reset").addEventListener("click", () => {
  searchInput.value = "";
  syncSearchClear();
  showSearchPrompt();
  $("#search-feedback").textContent = "";
  searchInput.focus();
});

// ── PHOTO DETAIL DIALOG ─────────────────────────────────────────
function openPhoto(photo) {
  activePhoto = photo;
  $("#detail-image").src = photo.url;
  $("#detail-image").alt = photo.caption || photo.name || "Shared photo";
  $("#detail-owner").textContent = "Saved in your local profile";
  $("#detail-title").textContent = photo.caption || photo.name || "Untitled photo";
  $("#detail-text").textContent = photo.text || "No readable text was found in this photo.";
  $("#detail-date").textContent = new Date(photo.createdAt).toLocaleString();
  $("#reread-status").textContent = "";
  $("#reread-ocr").disabled = false;
  photoDialog.showModal();
}

grid.addEventListener("click", (event) => {
  const tile = event.target.closest("[data-photo-index]");
  if (tile) openPhoto(photos[Number(tile.dataset.photoIndex)]);
});
grid.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" && event.key !== " ") return;
  const tile = event.target.closest("[data-photo-index]");
  if (tile) { event.preventDefault(); openPhoto(photos[Number(tile.dataset.photoIndex)]); }
});

document.querySelectorAll(".dialog-close").forEach((button) => button.addEventListener("click", () => button.closest("dialog").close()));
photoDialog.addEventListener("click", (event) => {
  const rect = photoDialog.getBoundingClientRect();
  if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) photoDialog.close();
});

// ── RE-INDEX / RE-READ ──────────────────────────────────────────
$("#reindex-photos").addEventListener("click", async () => {
  const button = $("#reindex-photos");
  const generation = profileGeneration;
  button.disabled = true;
  try {
    const allPhotos = await fetchAllPhotos("");
    for (let i = 0; i < allPhotos.length; i++) {
      if (generation !== profileGeneration) return;
      const photo = allPhotos[i];
      $("#search-feedback").textContent = `Re-reading screenshot ${i + 1} of ${allPhotos.length}…`;
      const imageResponse = await fetch(photo.url);
      if (!imageResponse.ok) throw new Error(`Could not open ${photo.caption || photo.name}.`);
      const blob = await imageResponse.blob();
      const file = new File([blob], photo.name || "screenshot.png", { type: blob.type || "image/png" });
      const result = await readTextWithOcr(file, (label) => {
        if (generation === profileGeneration) {
          $("#search-feedback").textContent = `Screenshot ${i + 1} of ${allPhotos.length}: ${label}`;
        }
      });
      if (generation !== profileGeneration) return;
      const response = await fetch(`/api/photos/${photo.id}/ocr`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: result.text }),
      });
      if (!response.ok) throw new Error(`Could not update ${photo.caption || photo.name}.`);
    }
    if (generation === profileGeneration) await refreshLoadedPhotos();
  } catch (error) {
    if (generation !== profileGeneration) return;
    $("#search-feedback").textContent = error.message || "Could not re-read your screenshots.";
  } finally {
    button.disabled = false;
  }
});

$("#reread-ocr").addEventListener("click", async () => {
  if (!activePhoto) return;
  const generation = profileGeneration;
  const photo = activePhoto;
  const photoId = photo.id;
  const button = $("#reread-ocr");
  const status = $("#reread-status");
  button.disabled = true;
  status.textContent = "Opening your screenshot…";
  try {
    const imageResponse = await fetch(photo.url);
    if (!imageResponse.ok) throw new Error("Could not open this screenshot.");
    const blob = await imageResponse.blob();
    const file = new File([blob], photo.name || "screenshot.png", { type: blob.type || "image/png" });
    const result = await readTextWithOcr(file, (label) => {
      if (generation === profileGeneration) status.textContent = label;
    });
    if (generation !== profileGeneration) return;
    const response = await fetch(`/api/photos/${photoId}/ocr`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: result.text }),
    });
    const data = await response.json();
    if (generation !== profileGeneration) return;
    if (!response.ok) throw new Error(data.error || "Could not update the recognized text.");
    if (activePhoto?.id !== photoId) return;
    activePhoto = data.photo;
    $("#detail-text").textContent = activePhoto.text || "No readable text was found in this photo.";
    status.textContent = result.text ? `Updated · ${Math.round(result.confidence)}% confidence` : "No readable text found. Try a clearer image.";
    await refreshLoadedPhotos();
  } catch (error) {
    if (generation !== profileGeneration) return;
    status.textContent = error.message || "Could not improve the text reading.";
  } finally {
    button.disabled = false;
  }
});

// ── UPLOAD (INLINE IN UPLOADS TAB) ─────────────────────────────
const fileInput = $("#file-input");
const dropzone = $("#dropzone");

function setFile(file) {
  if (!file) return;
  const allowed = ["image/jpeg", "image/png", "image/webp", "image/gif"];
  if (!allowed.includes(file.type)) return showError("Choose a JPG, PNG, WebP, or GIF photo.");
  if (file.size > 15 * 1024 * 1024) return showError("That photo is larger than 15 MB.");
  selectedFile = file;
  $("#upload-error").hidden = true;
  const preview = $("#upload-preview");
  preview.src = URL.createObjectURL(file);
  $("#selected-file-name").textContent = file.name;
  $("#selected-file-preview").hidden = false;
}
function showError(message) { $("#upload-error").textContent = message; $("#upload-error").hidden = false; }

fileInput.addEventListener("change", () => setFile(fileInput.files[0]));
dropzone.addEventListener("click", (event) => {
  if (event.target === fileInput) return;
  event.preventDefault();
  fileInput.click();
});
for (const type of ["dragenter", "dragover"]) dropzone.addEventListener(type, (event) => { event.preventDefault(); dropzone.classList.add("dragging"); });
for (const type of ["dragleave", "drop"]) dropzone.addEventListener(type, (event) => { event.preventDefault(); dropzone.classList.remove("dragging"); });
dropzone.addEventListener("drop", (event) => setFile(event.dataTransfer.files[0]));

function updateProgress(label, percent) {
  $("#upload-progress").hidden = false;
  $("#progress-label").textContent = label;
  $("#progress-percent").textContent = `${Math.round(percent)}%`;
  $("#progress-bar").style.width = `${Math.max(0, Math.min(100, percent))}%`;
}
function setBusy(busy) {
  const button = $("#submit-upload");
  button.disabled = busy;
  button.innerHTML = busy ? "Reading and uploading…" : 'Upload screenshot <span>→</span>';
}
function fileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1]);
    reader.onerror = () => reject(new Error("Could not read that photo."));
    reader.readAsDataURL(file);
  });
}

// ── OCR ─────────────────────────────────────────────────────────
async function prepareOcrImages(file) {
  const image = new Image();
  const sourceUrl = URL.createObjectURL(file);
  try {
    await new Promise((resolve, reject) => {
      image.onload = resolve;
      image.onerror = () => reject(new Error("The image could not be opened for text reading."));
      image.src = sourceUrl;
    });
    const longestSide = Math.max(image.naturalWidth, image.naturalHeight);
    const scale = Math.min(3, Math.max(1, 1800 / longestSide), 2600 / longestSide);
    const width = Math.max(1, Math.round(image.naturalWidth * scale));
    const height = Math.max(1, Math.round(image.naturalHeight * scale));
    const color = document.createElement("canvas");
    color.width = width;
    color.height = height;
    const colorContext = color.getContext("2d", { willReadFrequently: true });
    colorContext.imageSmoothingEnabled = true;
    colorContext.imageSmoothingQuality = "high";
    colorContext.drawImage(image, 0, 0, width, height);

    const grayscale = document.createElement("canvas");
    grayscale.width = width;
    grayscale.height = height;
    const grayContext = grayscale.getContext("2d", { willReadFrequently: true });
    const pixels = colorContext.getImageData(0, 0, width, height);
    const histogram = new Uint32Array(256);
    const luminance = new Uint8Array(width * height);
    for (let i = 0, p = 0; i < pixels.data.length; i += 4, p++) {
      const value = Math.round(pixels.data[i] * 0.299 + pixels.data[i + 1] * 0.587 + pixels.data[i + 2] * 0.114);
      luminance[p] = value;
      histogram[value]++;
    }
    const percentile = (target) => {
      let count = 0;
      for (let value = 0; value < 256; value++) {
        count += histogram[value];
        if (count >= target) return value;
      }
      return 255;
    };
    const low = percentile(luminance.length * 0.02);
    const high = percentile(luminance.length * 0.98);
    const range = Math.max(1, high - low);
    const enhanced = grayContext.createImageData(width, height);
    for (let p = 0, i = 0; p < luminance.length; p++, i += 4) {
      const value = Math.max(0, Math.min(255, Math.round((luminance[p] - low) * 255 / range)));
      enhanced.data[i] = enhanced.data[i + 1] = enhanced.data[i + 2] = value;
      enhanced.data[i + 3] = 255;
    }
    grayContext.putImageData(enhanced, 0, 0);
    return { color, grayscale };
  } finally {
    URL.revokeObjectURL(sourceUrl);
  }
}

let sharedOcrWorkerPromise = null;
let activeOcrProgress = () => {};
let ocrTaskQueue = Promise.resolve();

function getSharedOcrWorker() {
  if (!sharedOcrWorkerPromise) {
    sharedOcrWorkerPromise = Tesseract.createWorker("eng", 1, {
      workerPath: "/vendor/worker.min.js",
      corePath: "/vendor/core",
      langPath: "/vendor/lang/4.0.0_best_int",
      gzip: true,
      logger: (message) => {
        if (message.status === "loading tesseract core") activeOcrProgress("Starting the text reader…", 5);
        else if (message.status === "loading language traineddata") activeOcrProgress("Preparing the English text reader…", 8 + (message.progress || 0) * 12);
        else if (message.status === "recognizing text") activeOcrProgress(`Reading words · pass ${message.pass || 1}…`, 30 + (message.progress || 0) * 48);
      },
    }).catch((error) => {
      sharedOcrWorkerPromise = null;
      throw error;
    });
  }
  return sharedOcrWorkerPromise;
}

function readTextWithOcr(file, onProgress = () => {}, options = {}) {
  const task = ocrTaskQueue.then(() => runTextWithOcr(file, onProgress, options));
  ocrTaskQueue = task.catch(() => {});
  return task;
}

async function runTextWithOcr(file, onProgress = () => {}, options = {}) {
  if (!window.Tesseract || !Tesseract.createWorker) throw new Error("The local OCR files could not load. Restart TextLens and try again.");
  activeOcrProgress = onProgress;
  onProgress("Enhancing the screenshot…", 3);
  const images = await prepareOcrImages(file);
  let pass = 0;
  const passCount = options.fast ? 2 : 3;
  const worker = await getSharedOcrWorker();
  await worker.setParameters({ preserve_interword_spaces: "1", user_defined_dpi: "300" });
  const psm = Tesseract.PSM || {};
  const runs = options.fast
    ? [
        { image: images.grayscale, mode: psm.AUTO ?? "3" },
        { image: images.grayscale, mode: psm.SPARSE_TEXT ?? "11" },
      ]
    : [
        { image: images.grayscale, mode: psm.AUTO ?? "3" },
        { image: images.grayscale, mode: psm.SPARSE_TEXT ?? "11" },
        { image: images.color, mode: psm.AUTO ?? "3" },
      ];
  let best = { text: "", score: -1, confidence: 0 };
  for (let i = 0; i < runs.length; i++) {
    if (options.fast && i > 0 && best.confidence >= 60 && best.text.replace(/\s/g, "").length >= 10) break;
    pass = i;
    onProgress(`Reading words · pass ${pass + 1} of ${passCount}…`, 22 + (pass / passCount) * 55);
    await worker.setParameters({ tessedit_pageseg_mode: String(runs[i].mode), preserve_interword_spaces: "1", user_defined_dpi: "300" });
    const result = await worker.recognize(runs[i].image);
    const text = (result.data.text || "").trim();
    const confidence = Number(result.data.confidence) || (text ? 45 : 0);
    const usefulLength = text.replace(/\s/g, "").length;
    const score = confidence * (0.75 + 0.25 * Math.min(usefulLength / 100, 1));
    if (text && score > best.score) best = { text, score, confidence };
  }
  onProgress(best.text ? `Text read · ${Math.round(best.confidence)}% confidence` : "No clear text was found · saving the screenshot", 80);
  return best;
}

// ── UPLOAD SUBMIT ────────────────────────────────────────────────
$("#upload-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!selectedFile) return showError("Choose a photo to get started.");
  const generation = profileGeneration;
  const uploadUser = currentUser;
  const uploadFile = selectedFile;
  setBusy(true);
  $("#upload-error").hidden = true;
  let ocrText = "";
  try {
    const result = await readTextWithOcr(uploadFile, (label, percent) => {
      if (generation === profileGeneration) updateProgress(label, percent);
    });
    if (generation !== profileGeneration || !uploadUser) return;
    ocrText = result.text;
    updateProgress("Adding your photo to the library…", 82);
    const image = await fileAsBase64(uploadFile);
    if (generation !== profileGeneration) return;
    const response = await fetch("/api/photos", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ image, mimeType: uploadFile.type, name: uploadFile.name,
        owner: uploadUser.username, text: ocrText }),
    });
    const data = await response.json();
    if (generation !== profileGeneration) return;
    if (!response.ok) throw new Error(data.error || "This photo could not be shared.");
    updateProgress("Your screenshot is ready to find.", 100);
    setTimeout(() => {
      uploadDialog.close();
      $("#upload-form").reset();
      $("#selected-file-preview").hidden = true;
      $("#upload-preview").removeAttribute("src");
      $("#upload-progress").hidden = true;
      selectedFile = null;
      searchInput.value = "";
      syncSearchClear();
      loadPhotos();
      switchTab("gallery"); // show the newly added photo
    }, 550);
  } catch (error) {
    $("#upload-progress").hidden = true;
    showError(error.message || "Something went wrong. Please try again.");
  } finally {
    setBusy(false);
  }
});

// ── INIT ─────────────────────────────────────────────────────────
async function initializeApp() {
  try {
    const response = await fetch("/api/me");
    const data = await response.json();
    if (data.user) showPrivateLibrary(data.user);
    else showAuth();
  } catch {
    showAuth();
    $("#profile-error").textContent = "Could not reach TextLens. Close and reopen the app.";
    $("#profile-error").hidden = false;
  }
}
initializeApp();

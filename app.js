const $ = (selector) => document.querySelector(selector);
const grid = $("#photo-grid");
const searchInput = $("#search-input");
const uploadDialog = $("#upload-dialog");
const photoDialog = $("#photo-dialog");
let photos = [];
let allPhotos = [];
let selectedFile = null;
let currentUser = null;
let searchRequestId = 0;
let activePhoto = null;

// ── TAB MANAGEMENT ──────────────────────────────────────────────
const TAB_IDS = ["discover", "gallery"];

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
  if (btn) switchTab(btn.dataset.tab);
});

// Open upload dialog from Gallery header or empty state
document.querySelectorAll("[data-open-upload]").forEach((button) => {
  button.addEventListener("click", () => uploadDialog.showModal());
});

// ── AUTH ────────────────────────────────────────────────────────
function showPrivateLibrary(user) {
  currentUser = user;
  $("#auth-view").hidden = true;
  $("#app-header").hidden = false;
  $("#app-main").hidden = false;
  $("#signed-in-as").textContent = user.username;
  switchTab("discover");
  showSearchPrompt();
  loadPhotoIndex();
}

function showAuth() {
  currentUser = null;
  $("#auth-view").hidden = false;
  $("#app-header").hidden = true;
  $("#app-main").hidden = true;
  $("#profile-error").hidden = true;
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
  photos = [];
  grid.replaceChildren();
  grid.hidden = true;
  $("#result-count").textContent = "";
  $("#results-caption").textContent = "Search your photos from Discover.";
  $("#empty-title").textContent = "Ready when you are";
  $("#empty-copy").textContent = "Enter a word or phrase on Discover and click Search to see related photos.";
  $("#empty-reset").hidden = true;
  $("#reindex-photos").hidden = true;
  $("#empty-state").hidden = false;
}

async function loadPhotoIndex() {
  try {
    const response = await fetch("/api/photos?q=");
    if (!response.ok) return;
    const data = await response.json();
    allPhotos = data.photos || [];
  } catch (_) {
    // The search action reports library connection errors to the user.
  }
}

// ── LIBRARY ─────────────────────────────────────────────────────
function renderPhotos(items, query = "") {
  photos = items;
  if (!query) allPhotos = items;
  $("#result-count").textContent = query ? `${items.length} ${items.length === 1 ? "photo" : "photos"} found` : `${items.length} ${items.length === 1 ? "photo" : "photos"}`;
  $("#results-caption").textContent = query ? `Showing your photos that contain "${query}".` : "Search only the photos in this profile.";
  $("#empty-title").textContent = query ? "No words found" : "Your library is ready";
  $("#empty-copy").textContent = query ? "No saved text matches this search. Clear it to browse your screenshots, then open one and choose Improve text reading if OCR missed the words." : "Upload a screenshot above. Its words will be ready to search here.";
  $("#empty-reset").hidden = !query || items.length > 0;
  $("#reindex-photos").hidden = !query || items.length > 0 || allPhotos.length === 0;
  $("#empty-state").hidden = items.length !== 0;
  grid.hidden = items.length === 0;
  grid.innerHTML = items.map((photo, index) => {
    const title = photo.caption || photo.name || "Untitled photo";
    const text = photo.excerpt || photo.text || "No readable text was found in this photo.";
    const initial = (photo.owner || "C").trim().charAt(0).toUpperCase() || "C";
    const match = query && photo.match ? `<div class="match-preview">"${escapeHtml(photo.match)}"</div>` : "";
    return `<article class="photo-tile" tabindex="0" role="button" data-photo-index="${index}" aria-label="View ${escapeHtml(title)}"><div class="tile-image"><img src="${escapeHtml(photo.url)}" alt="${escapeHtml(title)}" loading="lazy"><span class="tile-tag">✳ OCR indexed</span></div><div class="tile-body"><h3>${escapeHtml(title)}</h3><p class="tile-snippet">${escapeHtml(text)}</p>${match}<div class="tile-footer"><span class="tile-owner"><span class="mini-avatar">▣</span>Private to you</span><span>${escapeHtml(timeAgo(photo.createdAt))}</span></div></div></article>`;
  }).join("");
}

async function loadPhotos(query = "") {
  const requestId = ++searchRequestId;
  $("#search-feedback").textContent = query ? `Searching your photos for "${query}"…` : "";
  try {
    const response = await fetch(`/api/photos?q=${encodeURIComponent(query)}`);
    if (!response.ok) throw new Error("Could not reach the photo library.");
    const data = await response.json();
    if (requestId !== searchRequestId) return;
    renderPhotos(data.photos || [], query);
    if (query) {
      const count = (data.photos || []).length;
      $("#search-feedback").textContent = count
        ? `Found ${count} ${count === 1 ? "photo" : "photos"} matching "${query}".`
        : `No saved text matches "${query}". Clear search and re-read a photo if its text was missed.`;
    }
  } catch (error) {
    if (requestId !== searchRequestId) return;
    grid.hidden = true;
    $("#empty-state").hidden = false;
    $("#empty-title").textContent = "Could not load the library";
    $("#empty-copy").textContent = "Start the TextLens server and refresh this page.";
    $("#result-count").textContent = "";
    $("#search-feedback").textContent = query ? "Search could not reach your private library. Check that the server is running." : "";
  }
}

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
  if (!allPhotos.length) return;
  button.disabled = true;
  try {
    for (let i = 0; i < allPhotos.length; i++) {
      const photo = allPhotos[i];
      $("#search-feedback").textContent = `Re-reading screenshot ${i + 1} of ${allPhotos.length}…`;
      const imageResponse = await fetch(photo.url);
      if (!imageResponse.ok) throw new Error(`Could not open ${photo.caption || photo.name}.`);
      const blob = await imageResponse.blob();
      const file = new File([blob], photo.name || "screenshot.png", { type: blob.type || "image/png" });
      const result = await readTextWithOcr(file, (label) => {
        $("#search-feedback").textContent = `Screenshot ${i + 1} of ${allPhotos.length}: ${label}`;
      });
      const response = await fetch(`/api/photos/${photo.id}/ocr`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: result.text }),
      });
      if (!response.ok) throw new Error(`Could not update ${photo.caption || photo.name}.`);
    }
    await loadPhotos(searchInput.value.trim());
  } catch (error) {
    $("#search-feedback").textContent = error.message || "Could not re-read your screenshots.";
  } finally {
    button.disabled = false;
  }
});

$("#reread-ocr").addEventListener("click", async () => {
  if (!activePhoto) return;
  const button = $("#reread-ocr");
  const status = $("#reread-status");
  button.disabled = true;
  status.textContent = "Opening your screenshot…";
  try {
    const imageResponse = await fetch(activePhoto.url);
    if (!imageResponse.ok) throw new Error("Could not open this screenshot.");
    const blob = await imageResponse.blob();
    const file = new File([blob], activePhoto.name || "screenshot.png", { type: blob.type || "image/png" });
    const result = await readTextWithOcr(file, (label) => { status.textContent = label; });
    const response = await fetch(`/api/photos/${activePhoto.id}/ocr`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: result.text }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Could not update the recognized text.");
    activePhoto = data.photo;
    $("#detail-text").textContent = activePhoto.text || "No readable text was found in this photo.";
    status.textContent = result.text ? `Updated · ${Math.round(result.confidence)}% confidence` : "No readable text found. Try a clearer image.";
    await loadPhotos(searchInput.value.trim());
  } catch (error) {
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

async function readTextWithOcr(file, onProgress = () => {}) {
  if (!window.Tesseract || !Tesseract.createWorker) throw new Error("The local OCR files could not load. Restart TextLens and try again.");
  onProgress("Enhancing the screenshot…", 3);
  const images = await prepareOcrImages(file);
  let pass = 0;
  const passCount = 3;
  const worker = await Tesseract.createWorker("eng", 1, {
    workerPath: "/vendor/worker.min.js",
    corePath: "/vendor/core",
    langPath: "/vendor/lang/4.0.0_best_int",
    gzip: true,
    logger: (message) => {
      if (message.status === "loading tesseract core") onProgress("Starting the text reader…", 5);
      else if (message.status === "loading language traineddata") onProgress("Preparing the English text reader…", 8 + (message.progress || 0) * 12);
      else if (message.status === "recognizing text") onProgress(`Reading words · pass ${pass + 1} of ${passCount}…`, 22 + ((pass + (message.progress || 0)) / passCount) * 55);
    },
  });
  try {
    await worker.setParameters({ preserve_interword_spaces: "1", user_defined_dpi: "300" });
    const psm = Tesseract.PSM || {};
    const runs = [
      { image: images.grayscale, mode: psm.AUTO ?? "3" },
      { image: images.grayscale, mode: psm.SPARSE_TEXT ?? "11" },
      { image: images.color, mode: psm.AUTO ?? "3" },
    ];
    let best = { text: "", score: -1, confidence: 0 };
    for (let i = 0; i < runs.length; i++) {
      pass = i;
      await worker.setParameters({ tessedit_pageseg_mode: String(runs[i].mode), preserve_interword_spaces: "1", user_defined_dpi: "300" });
      const result = await worker.recognize(runs[i].image);
      const text = (result.data.text || "").trim();
      const confidence = Number(result.data.confidence) || (text ? 45 : 0);
      const usefulLength = text.replace(/\s/g, "").length;
      const score = confidence * (0.75 + 0.25 * Math.min(usefulLength / 100, 1));
      if (text && score > best.score) best = { text, score, confidence };
    }
    onProgress(best.text ? `Text read · ${Math.round(best.confidence)}% confidence` : "No clear text found · saving the screenshot anyway", 80);
    return best;
  } finally {
    await worker.terminate();
  }
}

// ── UPLOAD SUBMIT ────────────────────────────────────────────────
$("#upload-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!selectedFile) return showError("Choose a photo to get started.");
  setBusy(true);
  $("#upload-error").hidden = true;
  let ocrText = "";
  try {
    const result = await readTextWithOcr(selectedFile, updateProgress);
    ocrText = result.text;
    updateProgress("Adding your photo to the library…", 82);
    const image = await fileAsBase64(selectedFile);
    const response = await fetch("/api/photos", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ image, mimeType: selectedFile.type, name: selectedFile.name,
        owner: currentUser.username, text: ocrText }),
    });
    const data = await response.json();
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

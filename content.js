"use strict";

const checkedUrls = new Set();
const foundResults = new Map();
const retryState = new Map();
const MAX_RETRIES = 3;
const BASE_RETRY_DELAY_MS = 2000;
// Domains found in the connected library's source tags. The current page is
// checked on every domain; this list enables the more expensive result-grid
// scan only where LANraragi actually has source material.
const SOURCE_HOSTS = new Set([
  "amazon.co.uk", "comics.8muses.com", "comicvine.gamespot.com",
  "dlsite.com", "doujin.io", "doujins.com", "doujinshi.org", "e-hentai.org",
  "exhentai.org", "fakku.net", "hanime.tv", "hentag.com", "hentainexus.com",
  "hitomi.la", "irodoricomics.com", "koharu.to", "luscious.net",
  "myanimelist.net", "nhentai.net", "nhentai.to", "panda.chaika.moe",
  "projecthentai.com", "vw.mangaz.com"
]);
let scanTimer;

scanPage();

const observer = new MutationObserver(() => {
  clearTimeout(scanTimer);
  scanTimer = setTimeout(scanPage, 200);
});
observer.observe(document.documentElement, { childList: true, subtree: true });
window.addEventListener("popstate", scanPage);

chrome.runtime.onMessage.addListener((request, _sender, sendResponse) => {
  if (request?.type !== "inspectMarker") return;
  const marker = document.querySelector(".lrr-gallery-marker");
  const target = marker?.parentElement;
  const markerRect = marker?.getBoundingClientRect();
  const targetRect = target?.getBoundingClientRect();
  sendResponse({
    url: location.href,
    marker: Boolean(marker),
    markerText: marker?.title || "",
    markerRect: markerRect && rectDetails(markerRect),
    target: target && {
      tag: target.tagName,
      id: target.id,
      className: String(target.className || ""),
      rect: rectDetails(targetRect),
      overflow: getComputedStyle(target).overflow,
      visibility: getComputedStyle(target).visibility,
      display: getComputedStyle(target).display
    },
    pageState: findDetailTarget()?.dataset.lrrMarkerState || ""
  });
  return true;
});

function rectDetails(rect) {
  return {
    top: Math.round(rect.top),
    right: Math.round(rect.right),
    bottom: Math.round(rect.bottom),
    left: Math.round(rect.left),
    width: Math.round(rect.width),
    height: Math.round(rect.height)
  };
}

function scanPage() {
  const galleries = collectSourcePages();
  syncMarkers(galleries);

  const unchecked = galleries.filter(({ url }) => !checkedUrls.has(url));
  unchecked.forEach((gallery) => {
    checkedUrls.add(gallery.url);
    gallery.target.dataset.lrrMarkerState = "checking";
    gallery.target.dataset.lrrMarkerUrl = gallery.url;
    checkGallery(gallery);
  });
}

function syncMarkers(galleries) {
  const desired = new Map();
  const activeTargets = new Map();
  for (const gallery of galleries) {
    if (!activeTargets.has(gallery.target)) {
      activeTargets.set(gallery.target, gallery.url);
    }
    const found = foundResults.get(gallery.url);
    if (found && !desired.has(gallery.target)) {
      desired.set(gallery.target, { url: gallery.url, found });
    }
  }

  for (const el of document.querySelectorAll("[data-lrr-marker-state]")) {
    if (activeTargets.get(el) !== el.dataset.lrrMarkerUrl) {
      delete el.dataset.lrrMarkerState;
      delete el.dataset.lrrMarkerUrl;
    }
  }

  for (const marker of document.querySelectorAll(".lrr-gallery-marker")) {
    const parent = marker.parentElement;
    const expected = parent && desired.get(parent);
    if (!expected || marker.dataset.lrrMarkerUrl !== expected.url) {
      removeMarker(marker);
    }
  }

  for (const [target, { url, found }] of desired) {
    addMarker(target, url, found.archiveId, found.matchType);
  }
}

function removeMarker(marker) {
  const parent = marker.parentElement;
  marker.remove();
  if (!parent || parent.querySelector(":scope > .lrr-gallery-marker")) return;
  parent.classList.remove("lrr-gallery-marker-target");
  if (parent.dataset.lrrMarkerState === "found") {
    delete parent.dataset.lrrMarkerState;
    delete parent.dataset.lrrMarkerUrl;
  }
}

async function checkGallery(gallery) {
  let response;
  try {
    response = await chrome.runtime.sendMessage({
      type: "checkGalleries",
      items: [{ url: gallery.url, title: gallery.title }]
    });
  } catch (error) {
    setTargetState(gallery.url, "error");
    scheduleRetry(gallery.url, error);
    return;
  }

  if (!response?.ok) {
    if (response?.needsSetup) {
      clearPending(gallery);
      return;
    }
    setTargetState(gallery.url, "error");
    scheduleRetry(gallery.url, response?.error || "Lookup failed.");
    return;
  }

  const result = response.results?.[gallery.url];
  if (result?.exists) {
    clearRetry(gallery.url);
    foundResults.set(gallery.url, result);
    syncMarkers(collectSourcePages());
  } else if (result?.error) {
    setTargetState(gallery.url, "error");
    scheduleRetry(gallery.url, result.error);
  } else {
    clearRetry(gallery.url);
    setTargetState(gallery.url, "missing");
  }
}

function setTargetState(url, state) {
  const current = collectSourcePages().find((item) => item.url === url);
  if (current) {
    current.target.dataset.lrrMarkerState = state;
    current.target.dataset.lrrMarkerUrl = url;
  }
}

function scheduleRetry(url, error) {
  console.warn("LRR Gallery Marker:", error);
  const state = retryState.get(url) || { attempts: 0, timer: null };
  if (state.attempts >= MAX_RETRIES || state.timer) return;
  const delay = BASE_RETRY_DELAY_MS * (2 ** state.attempts);
  state.attempts += 1;
  state.timer = setTimeout(() => {
    state.timer = null;
    checkedUrls.delete(url);
    scanPage();
  }, delay);
  retryState.set(url, state);
}

function clearRetry(url) {
  const state = retryState.get(url);
  if (state?.timer) clearTimeout(state.timer);
  retryState.delete(url);
}

function clearPending(gallery) {
  if (gallery.target.dataset.lrrMarkerUrl === gallery.url) {
    delete gallery.target.dataset.lrrMarkerState;
    delete gallery.target.dataset.lrrMarkerUrl;
  }
  checkedUrls.delete(gallery.url);
}

function collectSourcePages() {
  const found = new Map();
  const currentUrl = normalizeSourceUrl(location.href);

  if (currentUrl) {
    found.set(currentUrl, {
      url: currentUrl,
      title: findDetailTitle(),
      // Some storefronts create their product gallery after document_idle.
      // Keep the lookup alive on the page root; a later mutation scan will
      // restore a successful result onto the preferred product target.
      target: findDetailTarget() || document.body,
      score: 1000
    });
  }

  // Image links are the common denominator across gallery, comic, manga and
  // storefront result grids. Restricting generic discovery to visual links
  // avoids sending navigation, login and advertising URLs to LANraragi.
  if (!SOURCE_HOSTS.has(location.hostname.toLowerCase().replace(/^www\./, ""))) {
    return [...found.values()];
  }

  for (const link of document.querySelectorAll("a[href]")) {
    const url = normalizeSourceUrl(link.href);
    if (!url || url === currentUrl || !isLikelySourceLink(link)) continue;

    const target = findCoverTarget(link);
    const existing = found.get(url);
    if (!existing || target.score > existing.score) {
      found.set(url, {
        url,
        title: findGalleryTitle(link),
        target: target.element,
        score: target.score
      });
    }
  }

  return [...found.values()];
}

function isLikelySourceLink(link) {
  if (link.querySelector("img, picture, canvas, video")) return true;
  const style = getComputedStyle(link);
  if (style.backgroundImage && style.backgroundImage !== "none") return true;
  return Boolean(link.closest("article, [class*='gallery'], [class*='thumb'], [class*='card']"));
}

function findGalleryTitle(link) {
  const container = link.closest("article, li, tr, [class*='gallery'], [class*='card'], [class*='item']");
  return (
    link.querySelector("img")?.alt ||
    link.getAttribute("title") ||
    container?.querySelector("h1, h2, h3, h4, [class*='title']")?.textContent ||
    link.textContent ||
    ""
  ).trim();
}

function findDetailTitle() {
  return (
    document.querySelector("#gn")?.textContent ||
    document.querySelector("#gj")?.textContent ||
    document.querySelector("h1")?.textContent ||
    document.querySelector("meta[property='og:title']")?.content ||
    document.title ||
    ""
  ).trim();
}

function findDetailTarget() {
  if (/(?:^|\.)dlsite\.com$/i.test(location.hostname)) {
    const dlsiteTarget = findLargestVisibleImageTarget(
      "#work_left img, .work_slider img, .product-slider img, " +
      "[class*='work'] img, [class*='product'] img"
    );
    if (dlsiteTarget) return dlsiteTarget;
  }

  const preferred = document.querySelector(
    "#gd1, #work_left, .work_slider, .product-slider, " +
    "[class*='main_visual'] img, [class*='product-image'] img, " +
    "main img, article img, [class*='cover'] img, [class*='thumbnail'] img, " +
    "meta[property='og:image']"
  );
  if (preferred && preferred.tagName !== "META") return preferred.closest("a, picture, figure, div") || preferred;

  return findLargestVisibleImageTarget("img") || document.body;
}

function findLargestVisibleImageTarget(selector) {
  const images = [...document.querySelectorAll(selector)].filter((image) => {
    const rect = image.getBoundingClientRect();
    const style = getComputedStyle(image);
    return rect.width >= 120 && rect.height >= 120 &&
      style.display !== "none" && style.visibility !== "hidden";
  });
  images.sort((a, b) => {
    const aRect = a.getBoundingClientRect();
    const bRect = b.getBoundingClientRect();
    return (bRect.width * bRect.height) - (aRect.width * aRect.height);
  });
  const image = images[0];
  // Inline <picture> elements can report only line-height even when their
  // child image is large (DLsite does this), which misplaces the badge.
  return image?.closest("a, figure, div") || image || null;
}

function findCoverTarget(link) {
  const media = link.querySelector("img, picture, canvas, video");
  // Its inline link wraps a block card, so making the link a marker target
  // changes the card's intrinsic width and stretches the Bulma grid rows.
  if (media && /(?:^|\.)hentainexus\.com$/i.test(location.hostname)) {
    const card = link.querySelector(":scope > .card");
    if (card) return { element: card, score: 100 };
  }
  if (media) return { element: link, score: 100 };

  const wrapper = link.closest("[class*='thumb'], [class*='cover'], [class*='card'], article");
  return wrapper
    ? { element: wrapper, score: 80 }
    : { element: link, score: 20 };
}

function addMarker(target, url, archiveId, matchType) {
  const existing = target.querySelector(":scope > .lrr-gallery-marker");
  if (existing) {
    if (existing.dataset.lrrMarkerUrl === url) return;
    removeMarker(existing);
  }
  target.classList.add("lrr-gallery-marker-target");
  target.dataset.lrrMarkerState = "found";
  target.dataset.lrrMarkerUrl = url;

  const marker = document.createElement("span");
  marker.className = "lrr-gallery-marker";
  marker.dataset.lrrMarkerUrl = url;
  marker.textContent = "✓";
  const matchLabel = matchType === "title" ? " — exact title match" : "";
  marker.title = `Already in LANraragi${matchLabel}${archiveId ? ` (archive ${archiveId})` : ""}`;
  marker.setAttribute("aria-label", marker.title);
  target.appendChild(marker);
}

function normalizeSourceUrl(value) {
  try {
    const url = new URL(value, location.href);
    if (!/^https?:$/.test(url.protocol)) return null;
    if (/^(?:localhost|127\.0\.0\.1)$/.test(url.hostname)) return null;
    url.hash = "";
    return url.href;
  } catch {
    return null;
  }
}

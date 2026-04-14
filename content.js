(function () {
  "use strict";

  const METADATA_CLASS = "better-bandcamp-metadata";
  const LIST_VIEW_CLASS = "better-bandcamp-list-view";
  const LIST_ROW_CLASS = "better-bandcamp-row";
  const ROOT_SELECTORS = [
    "li[data-item-id]",
    ".music-grid-item",
    "ol#music-grid > li"
  ].join(", ");
  const RELEASE_PATH_PATTERN = /\/(?:album|track)\/[^/?#]+/i;
  const metadataCache = new Map();
  let refreshTimer = null;

  function init() {
    if (!isBandcampPage()) {
      return;
    }

    enhanceReleaseList().catch((error) => {
      console.warn("[Better Bandcamp Metadata] Initial enhancement failed.", error);
    });

    observeChanges();
  }

  function isBandcampPage() {
    return Boolean(
      document.querySelector('meta[name="bc-page-properties"]') ||
        document.querySelector("script[data-band]") ||
        document.querySelector("ol#music-grid") ||
        document.querySelector("li[data-item-id]")
    );
  }

  function observeChanges() {
    if (!document.body) {
      return;
    }

    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        if (mutation.type !== "childList" || !mutation.addedNodes.length) {
          continue;
        }

        scheduleEnhancement();
        return;
      }
    });

    observer.observe(document.body, { childList: true, subtree: true });
  }

  function scheduleEnhancement() {
    window.clearTimeout(refreshTimer);
    refreshTimer = window.setTimeout(() => {
      enhanceReleaseList().catch((error) => {
        console.warn("[Better Bandcamp Metadata] Refresh failed.", error);
      });
    }, 250);
  }

  async function enhanceReleaseList() {
    const items = collectReleaseItems().filter((item) => !item.root.dataset.betterBandcampEnhanced);
    if (!items.length) {
      return;
    }

    await processInBatches(items, 4, async (item) => {
      item.root.dataset.betterBandcampEnhanced = "loading";

      try {
        const metadata = await getReleaseMetadata(item.releaseUrl);
        renderMetadata(item, metadata);
        item.root.dataset.betterBandcampEnhanced = "done";
      } catch (error) {
        item.root.dataset.betterBandcampEnhanced = "error";
        console.warn("[Better Bandcamp Metadata] Could not enrich release.", item.releaseUrl, error);
      }
    });
  }

  function collectReleaseItems() {
    const roots = Array.from(document.querySelectorAll(ROOT_SELECTORS));
    const items = [];

    for (const root of roots) {
      const anchor = root.querySelector("a[href]");
      if (!anchor) {
        continue;
      }

      const releaseUrl = normalizeReleaseUrl(anchor.href);
      if (!releaseUrl) {
        continue;
      }

      items.push({
        root,
        anchor,
        releaseUrl,
        titleNode: root.querySelector(".title"),
        artNode: root.querySelector(".art"),
        artImageNode: root.querySelector(".art img"),
        titleText: extractTitleText(root.querySelector(".title")),
        artistText: extractArtistText(root.querySelector(".title"))
      });
    }

    return items;
  }

  function normalizeReleaseUrl(rawUrl) {
    try {
      const url = new URL(rawUrl, window.location.href);
      const match = url.pathname.match(RELEASE_PATH_PATTERN);
      if (!match) {
        return null;
      }

      return `${url.origin}${match[0]}`;
    } catch (_error) {
      return null;
    }
  }

  async function getReleaseMetadata(releaseUrl) {
    if (metadataCache.has(releaseUrl)) {
      return metadataCache.get(releaseUrl);
    }

    const pending = fetch(releaseUrl)
      .then(async (response) => {
        if (!response.ok) {
          throw new Error(`Request failed with status ${response.status}`);
        }

        const html = await response.text();
        return parseReleaseMetadata(html, releaseUrl);
      })
      .catch((error) => {
        metadataCache.delete(releaseUrl);
        throw error;
      });

    metadataCache.set(releaseUrl, pending);
    return pending;
  }

  function parseReleaseMetadata(html, releaseUrl) {
    const owned = extractOwnedFromHtml(html);

    const schemaMetadata = extractSchemaReleaseDataFromHtml(html);
    if (schemaMetadata) {
      return withOwnedMetadata(schemaMetadata, owned);
    }

    const tralbumMetadata = extractDataTralbumFromHtml(html);
    if (tralbumMetadata) {
      return withOwnedMetadata(tralbumMetadata, owned);
    }

    if (typeof DOMParser !== "undefined") {
      const parser = new DOMParser();
      const doc = parser.parseFromString(html, "text/html");
      const schemaFromDocument = extractSchemaReleaseData(doc);
      if (schemaFromDocument) {
        return withOwnedMetadata(schemaFromDocument, extractOwnedFromDocument(doc));
      }

      const tralbumFromDocument = extractDataTralbum(doc);
      if (tralbumFromDocument) {
        return withOwnedMetadata(tralbumFromDocument, extractOwnedFromDocument(doc));
      }
    }

    throw new Error(`No embedded release metadata found for ${releaseUrl}`);
  }

  function extractSchemaReleaseDataFromHtml(html) {
    const objects = extractJsonLdObjectsFromHtml(html);
    return extractSchemaReleaseDataFromEntries(objects);
  }

  function extractSchemaReleaseData(doc) {
    return extractSchemaReleaseDataFromEntries(extractJsonLdObjects(doc));
  }

  function extractSchemaReleaseDataFromEntries(entries) {
    for (const entry of entries) {
      if (hasSchemaType(entry, "MusicAlbum")) {
        return finalizeMetadata({
          trackCount: toNumber(entry.numTracks) || toNumber(entry.track && entry.track.numberOfItems),
          priceInfo: pickPrimaryPrice(entry.albumRelease),
          media: extractMediaListFromReleases(entry.albumRelease),
          releaseDate: entry.datePublished || entry.dateCreated || null
        });
      }

      if (hasSchemaType(entry, "MusicRecording")) {
        const album = entry.inAlbum || {};
        return finalizeMetadata({
          trackCount: toNumber(album.numTracks) || 1,
          priceInfo: pickPrimaryPrice(album.albumRelease),
          media: extractMediaListFromReleases(album.albumRelease),
          releaseDate: entry.datePublished || album.datePublished || null
        });
      }
    }

    return null;
  }

  function extractJsonLdObjectsFromHtml(html) {
    const scripts = matchAllGroups(html, /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi);
    return parseJsonObjects(scripts);
  }

  function extractJsonLdObjects(doc) {
    const scripts = Array.from(doc.querySelectorAll('script[type="application/ld+json"]'));
    return parseJsonObjects(
      scripts
        .map((script) => script.textContent && script.textContent.trim())
        .filter(Boolean)
    );
  }

  function hasSchemaType(entry, typeName) {
    const value = entry && entry["@type"];
    if (Array.isArray(value)) {
      return value.includes(typeName);
    }

    return value === typeName;
  }

  function pickPrimaryPrice(releases) {
    const releaseList = asArray(releases);
    if (!releaseList.length) {
      return null;
    }

    const digitalRelease = releaseList.find((release) => getReleaseFormatTokens(release).includes("digital"));
    return extractPriceInfo(digitalRelease || releaseList[0]);
  }

  function extractPriceInfo(release) {
    if (!release) {
      return null;
    }

    const offers = asArray(release.offers);
    for (const offer of offers) {
      const price = firstNumber([
        offer && offer.price,
        offer && offer.priceSpecification && offer.priceSpecification.minPrice,
        offer && offer.priceSpecification && offer.priceSpecification.price
      ]);

      if (price !== null) {
        return {
          value: price,
          currency: offer.priceCurrency || null
        };
      }
    }

    return null;
  }

  function extractMediaListFromReleases(releases) {
    const releaseList = asArray(releases);
    if (!releaseList.length) {
      return ["Digital"];
    }

    const media = new Set();
    for (const release of releaseList) {
      const tokens = getReleaseFormatTokens(release);
      if (tokens.includes("digital")) {
        media.add("Digital");
      }
      if (tokens.includes("vinyl")) {
        media.add("Vinyl");
      }
      if (tokens.includes("cd")) {
        media.add("CD");
      }
    }

    return media.size ? Array.from(media) : ["Digital"];
  }

  function getReleaseFormatTokens(release) {
    const format = String(release && release.musicReleaseFormat ? release.musicReleaseFormat : "");
    const name = String(release && release.name ? release.name : "");
    const description = String(release && release.description ? release.description : "");
    const additionalValues = asArray(release && release.additionalProperty)
      .map((entry) => String(entry && entry.value ? entry.value : ""))
      .join(" ");
    const haystack = `${format} ${name} ${description} ${additionalValues}`.toLowerCase();
    const tokens = new Set();

    if (haystack.includes("digital")) {
      tokens.add("digital");
    }
    if (/vinyl|lp\b|record\/vinyl/.test(haystack)) {
      tokens.add("vinyl");
    }
    if (/compact disc|cd\b/.test(haystack)) {
      tokens.add("cd");
    }

    return Array.from(tokens);
  }

  function extractDataTralbum(doc) {
    const script = doc.querySelector("script[data-tralbum]");
    if (!script) {
      return null;
    }

    const rawData = script.getAttribute("data-tralbum");
    if (!rawData) {
      return null;
    }

    try {
      const data = JSON.parse(rawData);
      const current = data.current || {};
      return finalizeMetadata({
        trackCount: Array.isArray(data.trackinfo) && data.trackinfo.length ? data.trackinfo.length : 1,
        priceInfo: {
          value: firstNumber([
            current.minimum_price_nonzero,
            current.minimum_price,
            current.set_price,
            data.defaultPrice
          ]),
          currency: data.currency || null
        },
        media: extractMediaFromPackages(data.packages),
        releaseDate: current.release_date || data.album_release_date || null
      });
    } catch (_error) {
      return null;
    }
  }

  function extractDataTralbumFromHtml(html) {
    const matches = matchAllGroups(html, /<script[^>]+data-tralbum=(["'])([\s\S]*?)\1[^>]*>/gi, 2);
    for (const raw of matches) {
      try {
        const decoded = decodeHtmlEntities(raw);
        const data = JSON.parse(decoded);
        const current = data.current || {};
        return finalizeMetadata({
          trackCount: Array.isArray(data.trackinfo) && data.trackinfo.length ? data.trackinfo.length : 1,
          priceInfo: {
            value: firstNumber([
              current.minimum_price_nonzero,
              current.minimum_price,
              current.set_price,
              data.defaultPrice
            ]),
            currency: data.currency || null
          },
          media: extractMediaFromPackages(data.packages),
          releaseDate: current.release_date || data.album_release_date || null
        });
      } catch (_error) {
        continue;
      }
    }

    return null;
  }

  function extractMediaFromPackages(packages) {
    const packageList = asArray(packages);
    if (!packageList.length) {
      return ["Digital"];
    }

    const media = new Set(["Digital"]);
    for (const entry of packageList) {
      const haystack = JSON.stringify(entry).toLowerCase();
      if (/vinyl|lp\b|record\/vinyl/.test(haystack)) {
        media.add("Vinyl");
      }
      if (/compact disc|cd\b/.test(haystack)) {
        media.add("CD");
      }
    }

    return Array.from(media);
  }

  function finalizeMetadata({ trackCount, priceInfo, media, releaseDate }) {
    return {
      trackCount: trackCount || 1,
      priceLabel: formatPrice(priceInfo),
      mediaLabel: (media && media.length ? media : ["Digital"]).join(", "),
      ownedLabel: "No",
      releaseLabel: formatDate(releaseDate)
    };
  }

  function withOwnedMetadata(metadata, owned) {
    return {
      ...metadata,
      ownedLabel: owned ? "Yes" : "No"
    };
  }

  function extractOwnedFromHtml(html) {
    return /\bclass=(["'])[\s\S]*?\byou-own-this\b[\s\S]*?\1/i.test(html);
  }

  function extractOwnedFromDocument(doc) {
    return Boolean(doc.querySelector(".you-own-this"));
  }

  function formatPrice(priceInfo) {
    if (!priceInfo || priceInfo.value === null || Number.isNaN(priceInfo.value)) {
      return "N/A";
    }

    if (priceInfo.value === 0) {
      return "Free";
    }

    if (!priceInfo.currency) {
      return String(priceInfo.value);
    }

    try {
      return new Intl.NumberFormat(undefined, {
        style: "currency",
        currency: priceInfo.currency,
        minimumFractionDigits: priceInfo.value % 1 === 0 ? 0 : 2,
        maximumFractionDigits: 2
      }).format(priceInfo.value);
    } catch (_error) {
      return `${priceInfo.value} ${priceInfo.currency}`;
    }
  }

  function formatDate(value) {
    if (!value) {
      return "Unknown";
    }

    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
      return "Unknown";
    }

    return new Intl.DateTimeFormat(undefined, {
      day: "numeric",
      month: "short",
      year: "numeric"
    }).format(date);
  }

  function renderMetadata(item, metadata) {
    const grid = item.root.closest("ol.editable-grid");
    if (!grid) {
      return;
    }

    const listView = getOrCreateListView(grid);
    const rowId = getRowId(item);
    let row = listView.querySelector(`[data-release-id="${rowId}"]`);
    if (!row) {
      row = document.createElement("article");
      row.className = LIST_ROW_CLASS;
      row.dataset.releaseId = rowId;
      row.innerHTML = [
        '<a class="better-bandcamp-main" href=""></a>',
        `<div class="${METADATA_CLASS}"></div>`
      ].join("");
      listView.appendChild(row);
    }

    const mainLink = row.querySelector(".better-bandcamp-main");
    mainLink.href = item.releaseUrl;
    mainLink.innerHTML = [
      `<img class="better-bandcamp-cover" src="${escapeHtml(item.artImageNode ? item.artImageNode.src : "")}" alt="">`,
      '<div class="better-bandcamp-copy"></div>'
    ].join("");

    const copy = mainLink.querySelector(".better-bandcamp-copy");
    copy.innerHTML = [
      `<div class="better-bandcamp-title">${escapeHtml(item.titleText || "Untitled")}</div>`,
      item.artistText ? `<div class="better-bandcamp-artist">${escapeHtml(item.artistText)}</div>` : ""
    ].join("");

    const panel = row.querySelector(`.${METADATA_CLASS}`);
    panel.innerHTML = [
      buildRow("Tracks", String(metadata.trackCount)),
      buildRow("Price", metadata.priceLabel),
      buildRow("Media", metadata.mediaLabel),
      buildRow("Owned", metadata.ownedLabel),
      buildRow("Released", metadata.releaseLabel)
    ].join("");

    if (!grid.dataset.betterBandcampHidden) {
      grid.style.setProperty("display", "none", "important");
      grid.dataset.betterBandcampHidden = "true";
    }
  }

  function getOrCreateListView(grid) {
    const parent = grid.parentNode;
    let listView = parent.querySelector(`.${LIST_VIEW_CLASS}`);
    if (listView) {
      applyListViewTheme(listView, grid);
      return listView;
    }

    listView = document.createElement("section");
    listView.className = LIST_VIEW_CLASS;
    parent.insertBefore(listView, grid);
    applyListViewTheme(listView, grid);
    return listView;
  }

  function applyListViewTheme(listView, grid) {
    const background = getEffectiveBackgroundColor(grid.parentElement || grid);
    const foreground = getEffectiveTextColor(grid.parentElement || grid, background);
    const muted = mixColors(foreground, background, 0.72);
    const subtle = mixColors(foreground, background, 0.52);
    const border = mixColors(foreground, background, 0.18);

    listView.style.setProperty("--better-bandcamp-text-color", toCssColor(foreground));
    listView.style.setProperty("--better-bandcamp-muted-color", toCssColor(muted));
    listView.style.setProperty("--better-bandcamp-subtle-color", toCssColor(subtle));
    listView.style.setProperty("--better-bandcamp-border-color", toCssColor(border));
  }

  function getRowId(item) {
    return item.root.dataset.itemId || item.releaseUrl;
  }

  function extractTitleText(titleNode) {
    if (!titleNode) {
      return "";
    }

    const clone = titleNode.cloneNode(true);
    const artist = clone.querySelector(".artist-override");
    if (artist) {
      artist.remove();
    }

    return normalizeWhitespace(clone.textContent);
  }

  function extractArtistText(titleNode) {
    if (!titleNode) {
      return "";
    }

    const artist = titleNode.querySelector(".artist-override");
    return normalizeWhitespace(artist ? artist.textContent : "");
  }

  function normalizeWhitespace(value) {
    return String(value || "").replace(/\s+/g, " ").trim();
  }

  function getEffectiveBackgroundColor(startNode) {
    let node = startNode;
    while (node && node !== document.documentElement) {
      const color = parseCssColor(window.getComputedStyle(node).backgroundColor);
      if (color && color.alpha > 0) {
        return flattenAlpha(color, { red: 255, green: 255, blue: 255, alpha: 1 });
      }
      node = node.parentElement;
    }

    const bodyColor = parseCssColor(window.getComputedStyle(document.body).backgroundColor);
    if (bodyColor && bodyColor.alpha > 0) {
      return flattenAlpha(bodyColor, { red: 255, green: 255, blue: 255, alpha: 1 });
    }

    return { red: 255, green: 255, blue: 255, alpha: 1 };
  }

  function getEffectiveTextColor(startNode, background) {
    let node = startNode;
    while (node && node !== document.documentElement) {
      const color = parseCssColor(window.getComputedStyle(node).color);
      if (color && color.alpha > 0) {
        return flattenAlpha(color, background);
      }
      node = node.parentElement;
    }

    return isDarkColor(background)
      ? { red: 255, green: 255, blue: 255, alpha: 1 }
      : { red: 17, green: 17, blue: 17, alpha: 1 };
  }

  function parseCssColor(value) {
    if (!value) {
      return null;
    }

    const match = String(value).match(/rgba?\(([^)]+)\)/i);
    if (!match) {
      return null;
    }

    const parts = match[1].split(",").map((part) => Number.parseFloat(part.trim()));
    if (parts.length < 3 || parts.slice(0, 3).some((part) => Number.isNaN(part))) {
      return null;
    }

    return {
      red: clampColor(parts[0]),
      green: clampColor(parts[1]),
      blue: clampColor(parts[2]),
      alpha: Number.isFinite(parts[3]) ? Math.min(Math.max(parts[3], 0), 1) : 1
    };
  }

  function clampColor(value) {
    return Math.min(255, Math.max(0, Math.round(value)));
  }

  function flattenAlpha(foreground, background) {
    const alpha = foreground.alpha;
    if (alpha >= 1) {
      return { red: foreground.red, green: foreground.green, blue: foreground.blue, alpha: 1 };
    }

    return {
      red: clampColor((foreground.red * alpha) + (background.red * (1 - alpha))),
      green: clampColor((foreground.green * alpha) + (background.green * (1 - alpha))),
      blue: clampColor((foreground.blue * alpha) + (background.blue * (1 - alpha))),
      alpha: 1
    };
  }

  function mixColors(foreground, background, weight) {
    return {
      red: clampColor((foreground.red * weight) + (background.red * (1 - weight))),
      green: clampColor((foreground.green * weight) + (background.green * (1 - weight))),
      blue: clampColor((foreground.blue * weight) + (background.blue * (1 - weight))),
      alpha: 1
    };
  }

  function isDarkColor(color) {
    const luminance = ((0.2126 * color.red) + (0.7152 * color.green) + (0.0722 * color.blue)) / 255;
    return luminance < 0.45;
  }

  function toCssColor(color) {
    return `rgb(${color.red}, ${color.green}, ${color.blue})`;
  }

  function buildRow(label, value) {
    return [
      '<div class="better-bandcamp-metadata-row">',
      `<span class="better-bandcamp-metadata-label">${escapeHtml(label)}</span>`,
      `<span class="better-bandcamp-metadata-value">${escapeHtml(value)}</span>`,
      "</div>"
    ].join("");
  }

  function escapeHtml(value) {
    return String(value)
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;");
  }

  async function processInBatches(items, concurrency, handler) {
    let index = 0;
    const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (index < items.length) {
        const current = items[index];
        index += 1;
        await handler(current);
      }
    });

    await Promise.all(workers);
  }

  function asArray(value) {
    if (!value) {
      return [];
    }

    return Array.isArray(value) ? value : [value];
  }

  function toNumber(value) {
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  }

  function firstNumber(values) {
    for (const value of values) {
      const number = toNumber(value);
      if (number !== null) {
        return number;
      }
    }

    return null;
  }

  function matchAllGroups(input, pattern, groupIndex = 1) {
    const matches = [];
    let match = pattern.exec(input);
    while (match) {
      matches.push(match[groupIndex]);
      match = pattern.exec(input);
    }
    return matches;
  }

  function parseJsonObjects(strings) {
    const objects = [];
    for (const raw of strings) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          objects.push(...parsed);
        } else {
          objects.push(parsed);
        }
      } catch (_error) {
        continue;
      }
    }
    return objects;
  }

  function decodeHtmlEntities(value) {
    if (typeof DOMParser !== "undefined") {
      const parser = new DOMParser();
      const doc = parser.parseFromString(`<!doctype html><body>${value}`, "text/html");
      return doc.body.textContent || "";
    }

    return String(value)
      .replaceAll("&quot;", '"')
      .replaceAll("&#34;", '"')
      .replaceAll("&#39;", "'")
      .replaceAll("&apos;", "'")
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">")
      .replaceAll("&amp;", "&");
  }

  if (typeof document !== "undefined") {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", init, { once: true });
    } else {
      init();
    }
  }

  if (typeof module !== "undefined") {
    module.exports = {
      extractDataTralbum,
      extractSchemaReleaseData,
      formatDate,
      formatPrice,
      normalizeReleaseUrl,
      parseReleaseMetadata
    };
  }
})();

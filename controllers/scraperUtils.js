const https = require("https");
const axios = require("axios");

const BASE_URL = "https://komiku.org";
const PLACEHOLDER_IMAGE_RE = /\/asset\/img\/lazy\.jpg/i;

// Komiku menyajikan gambar chapter dari img.mangaku.top, selain domain komiku.
const IMAGE_HOST_RE = /(^|\.)(komiku\.(org|to|id|me|co)|mangaku\.top)$/i;
const IMAGE_PATH_RE = /^\/(?:wp-content\/)?uploads?\d*\//i;
const CLOUDFLARE_BODY_RE =
  /just a moment|attention required|cf-chl|challenge-platform|cf_chl_opt/i;

const httpsAgent = new https.Agent({
  rejectUnauthorized: false,
  keepAlive: true,
});

const requestHeaders = {
  "User-Agent":
    process.env.SCRAPER_USER_AGENT ||
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
  Accept:
    "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
  "Accept-Language": "id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7",
  "Cache-Control": "no-cache",
};

if (process.env.CF_CLEARANCE) {
  requestHeaders["Cookie"] = `cf_clearance=${process.env.CF_CLEARANCE}`;
}

function getAbsoluteUrl(url, baseUrl = BASE_URL) {
  if (!url || typeof url !== "string") return null;

  const trimmedUrl = url.trim();
  if (!trimmedUrl || trimmedUrl.startsWith("data:")) return null;

  try {
    return new URL(trimmedUrl, baseUrl).toString();
  } catch (error) {
    return null;
  }
}

async function fetchHtml(url, options = {}, retries = 2) {
  const absoluteUrl = getAbsoluteUrl(url);
  try {
    const { data } = await axios.get(absoluteUrl, {
      httpsAgent,
      ...options,
      headers: {
        ...requestHeaders,
        Referer: BASE_URL + "/",
        ...(options.headers || {}),
      },
      timeout: options.timeout || 15000,
    });

    return data;
  } catch (err) {
    if (
      retries > 0 &&
      (err.code === "ECONNABORTED" ||
        err.code === "ETIMEDOUT" ||
        (err.message && err.message.includes("timeout")))
    ) {
      await new Promise((resolve) => setTimeout(resolve, 800));
      return fetchHtml(url, options, retries - 1);
    }
    throw err;
  }
}

function isAllowedImageHost(hostname) {
  return IMAGE_HOST_RE.test(hostname || "");
}

function isChapterImageUrl(url) {
  try {
    const { hostname, pathname } = new URL(url);
    return isAllowedImageHost(hostname) && IMAGE_PATH_RE.test(pathname);
  } catch (error) {
    return false;
  }
}

/**
 * Bedakan blokir Cloudflare dari error upstream biasa.
 * Status 503 juga dapat berasal dari server asal, jadi 503 memerlukan tanda challenge.
 */
function isCloudflareBlock(err) {
  const response = err?.response;
  if (!response || ![403, 429, 503].includes(response.status)) return false;

  const headers = response.headers || {};
  if (headers["cf-mitigated"]) return true;
  if (typeof response.data === "string" && CLOUDFLARE_BODY_RE.test(response.data)) {
    return true;
  }

  return (
    response.status !== 503 &&
    String(headers.server || "").toLowerCase().includes("cloudflare")
  );
}

function sendUpstreamBlocked(res) {
  return res.status(503).json({
    error: "Upstream Cloudflare Protection",
    detail:
      "Cloudflare di situs upstream (komiku.org) menolak permintaan dari server ini. Ini bukan kerusakan scraper. Coba lagi nanti.",
  });
}

function normalizeText(value) {
  return (value || "").replace(/\s+/g, " ").trim();
}

function cleanTitle(value) {
  return normalizeText(value)
    .replace(/^Baca\s+(Komik|Manga|Manhwa|Manhua)?\s*/i, "")
    .replace(/^Komik\s+/i, "")
    .trim();
}

function safeText(root, selector) {
  if (!root || !selector) return "";
  return normalizeText(root.find(selector).first().text());
}

function getSrcsetUrl(srcset) {
  if (!srcset) return null;
  const firstCandidate = srcset.split(",")[0]?.trim().split(/\s+/)[0];
  return firstCandidate || null;
}

// thumbnail.komiku.org tidak ada lagi di DNS. Komiku memakai thumbnail.komiku.to.
function normalizeThumbnailHost(url) {
  return url.replace(/thumbnail\.komiku\.org/gi, "thumbnail.komiku.to");
}

function getImageUrl($, imgElement) {
  if (!imgElement || !imgElement.length) return null;

  const src =
    imgElement.attr("data-src") ||
    imgElement.attr("data-lazy-src") ||
    imgElement.attr("data-original") ||
    getSrcsetUrl(imgElement.attr("data-srcset") || imgElement.attr("srcset")) ||
    imgElement.attr("src");

  const absoluteUrl = getAbsoluteUrl(src);
  if (!absoluteUrl) return null;

  return normalizeThumbnailHost(absoluteUrl);
}

function extractMangaSlug(url) {
  if (!url) return "";

  try {
    const { pathname } = new URL(url, BASE_URL);
    return pathname.match(/\/manga\/([^/]+)/i)?.[1] || "";
  } catch (error) {
    return String(url).match(/\/manga\/([^/]+)/i)?.[1] || "";
  }
}

function extractChapterNumber(url) {
  if (!url) return "";

  const chapterNumberPattern = "([\\d]+(?:[.-]\\d+)*)";

  try {
    const { pathname } = new URL(url, BASE_URL);
    return (
      pathname.match(new RegExp(`-chapter-${chapterNumberPattern}/?$`, "i"))?.[1] ||
      pathname.match(new RegExp(`/chapter/${chapterNumberPattern}/?$`, "i"))?.[1] ||
      pathname.match(new RegExp(`/${chapterNumberPattern}/?$`, "i"))?.[1] ||
      ""
    );
  } catch (error) {
    return (
      String(url).match(new RegExp(`-chapter-${chapterNumberPattern}/?$`, "i"))?.[1] ||
      String(url).match(new RegExp(`/${chapterNumberPattern}/?$`, "i"))?.[1] ||
      ""
    );
  }
}

function extractChapterSlug(url) {
  if (!url) return "";

  try {
    const { pathname } = new URL(url, BASE_URL);
    return pathname.match(/\/([^/]+)-chapter-[^/]+\/?$/i)?.[1] || "";
  } catch (error) {
    return String(url).match(/\/([^/]+)-chapter-[^/]+\/?$/i)?.[1] || "";
  }
}

function getApiChapterLink(chapterUrl, fallbackMangaSlug = "") {
  const chapterNumber = extractChapterNumber(chapterUrl);
  const chapterSlug = fallbackMangaSlug || extractChapterSlug(chapterUrl);
  return chapterSlug && chapterNumber
    ? `/baca-chapter/${chapterSlug}/${chapterNumber}`
    : null;
}

function logEmptyParse(context, html, extra = {}) {
  console.error(`Parsing ${context} kosong dari Komiku.`, {
    ...extra,
    htmlPreview: normalizeText(html).slice(0, 1200),
  });
}

function findHtmxUrl($) {
  if (!$) return null;
  const elements = $("[hx-get], [data-hx-get]").toArray();
  for (const el of elements) {
    const url = $(el).attr("hx-get") || $(el).attr("data-hx-get");
    if (url && !url.includes("analytics.komiku.org") && !/analytics/i.test(url)) {
      return url;
    }
  }
  return null;
}

module.exports = {
  BASE_URL,
  PLACEHOLDER_IMAGE_RE,
  httpsAgent,
  requestHeaders,
  getAbsoluteUrl,
  fetchHtml,
  isAllowedImageHost,
  isChapterImageUrl,
  isCloudflareBlock,
  sendUpstreamBlocked,
  normalizeText,
  cleanTitle,
  safeText,
  normalizeThumbnailHost,
  getImageUrl,
  extractMangaSlug,
  extractChapterNumber,
  extractChapterSlug,
  getApiChapterLink,
  logEmptyParse,
  findHtmxUrl,
};


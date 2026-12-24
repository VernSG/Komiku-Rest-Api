const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const axios = require("axios");
const express = require("express");
const cheerio = require("cheerio");
const { getImageUrl, isAllowedImageHost } = require("../controllers/scraperUtils");

// Semua request ke upstream diganti tiruan, jadi tes ini tidak memerlukan internet.
const originalGet = axios.get;
let requestedUrls = [];
let server;
let baseUrl;

function mockUpstream(handler) {
  axios.get = async (url) => {
    requestedUrls.push(url);
    return handler(url);
  };
}

function httpError(status, headers = {}, data = "") {
  const err = new Error(`Request failed with status code ${status}`);
  err.response = { status, headers, data };
  return err;
}

const cloudflareError = () =>
  httpError(403, { server: "cloudflare", "cf-mitigated": "challenge" }, "Just a moment...");

function chapterHtml(imageUrls) {
  const images = imageUrls
    .map((url, i) => `<img data-src="${url}" class="klazy ww" id="${i + 1}">`)
    .join("");
  return `<div id="Judul"><h1>Tes Chapter 1</h1><a href="/manga/tes/">Tes</a></div>
    <div id="Baca_Komik"><img src="https://komiku.org/asset/img/opening.webp">${images}</div>`;
}

before(async () => {
  const app = express();
  app.use("/rekomendasi", require("../routes/rekomendasi"));
  app.use("/terbaru", require("../routes/terbaru"));
  app.use("/pustaka", require("../routes/pustaka"));
  app.use("/komik-populer", require("../routes/komik-populer"));
  app.use("/detail-komik", require("../routes/detail-komik"));
  app.use("/baca-chapter", require("../routes/baca-chapter"));
  app.use("/search", require("../routes/search"));
  app.use("/berwarna", require("../routes/berwarna"));
  app.use("/genre-all", require("../routes/genre-all"));
  app.use("/genre-rekomendasi", require("../routes/genre-rekomendasi"));
  app.use("/genre", require("../routes/genre-detail"));
  await new Promise((resolve) => {
    server = app.listen(0, resolve);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(() => {
  requestedUrls = [];
});

after(() => {
  axios.get = originalGet;
  server.closeAllConnections();
  server.close();
});

for (const imageUrl of [
  "https://img.mangaku.top/upload5/tes/1/2026-12-24/1.webp",
  "https://img.mangaku.top/uploads2/tes/1/1.jpg",
  "https://img.mangaku.top/wp-content/uploads/1.jpg",
  "https://img.komiku.org/upload5/tes/1/1.jpg",
]) {
  test(`baca-chapter mengambil gambar dari ${imageUrl}`, async () => {
    mockUpstream(() => ({ data: chapterHtml([imageUrl]) }));
    const res = await fetch(`${baseUrl}/baca-chapter/tes/1`);
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.deepEqual(body.images.map((image) => image.src), [imageUrl]);
  });
}

test("baca-chapter tetap menolak gambar dari domain lain", async () => {
  mockUpstream(() => ({
    data: chapterHtml([
      "https://img.mangaku.top/upload5/tes/1/1.webp",
      "https://iklan.example/upload5/1.webp",
      "https://img.mangaku.top.example/upload5/1.webp",
    ]),
  }));
  const body = await (await fetch(`${baseUrl}/baca-chapter/tes/1`)).json();
  assert.equal(body.images.length, 1);
});

test("isAllowedImageHost hanya menerima domain gambar Komiku", () => {
  for (const host of ["komiku.org", "img.komiku.org", "thumbnail.komiku.to", "img.mangaku.top"]) {
    assert.equal(isAllowedImageHost(host), true, host);
  }
  for (const host of ["mangaku.top.example", "notmangaku.top", "evilkomiku.org", "localhost", ""]) {
    assert.equal(isAllowedImageHost(host), false, host);
  }
});

test("getImageUrl memakai thumbnail.komiku.to karena domain .org sudah mati", () => {
  for (const tld of ["to", "org"]) {
    const $ = cheerio.load(`<img src="https://thumbnail.komiku.${tld}/a.jpg?w=500">`);
    assert.equal(getImageUrl($, $("img")), "https://thumbnail.komiku.to/a.jpg?w=500");
  }
});

for (const path of [
  "/rekomendasi",
  "/terbaru",
  "/pustaka",
  "/pustaka/page/2",
  "/komik-populer",
  "/komik-populer/manga",
  "/komik-populer/manhwa",
  "/komik-populer/manhua",
  "/detail-komik/tes",
  "/baca-chapter/tes/1",
  "/search?q=tes",
  "/berwarna",
  "/berwarna/page/2",
  "/genre-all",
  "/genre-rekomendasi",
  "/genre/action",
]) {
  test(`${path} memberi 503 saat Cloudflare memblokir`, async () => {
    mockUpstream(() => {
      throw cloudflareError();
    });
    const res = await fetch(`${baseUrl}${path}`);
    const body = await res.json();
    assert.equal(res.status, 503);
    assert.equal(body.error, "Upstream Cloudflare Protection");
  });
}

test("baca-chapter tidak mencoba semua variasi URL saat Cloudflare memblokir", async () => {
  mockUpstream(() => {
    throw cloudflareError();
  });
  await fetch(`${baseUrl}/baca-chapter/komik-tes-indo/1`);
  // Satu request chapter dan satu request pengecekan manga.
  assert.equal(requestedUrls.length, 2);
});

test("baca-chapter memberi 404 bila chapter diblokir dan manga tidak ada", async () => {
  mockUpstream((url) => {
    throw url.includes("/manga/") ? httpError(404) : cloudflareError();
  });
  const res = await fetch(`${baseUrl}/baca-chapter/tidak-ada/1`);
  assert.equal(res.status, 404);
});

test("error 500 dari upstream tidak dilaporkan sebagai blokir Cloudflare", async () => {
  mockUpstream(() => {
    throw httpError(500, { server: "cloudflare" });
  });
  const res = await fetch(`${baseUrl}/terbaru`);
  assert.equal(res.status, 500);
});

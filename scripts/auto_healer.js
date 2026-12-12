const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const axios = require('axios');
const { fetchHtml, BASE_URL, httpsAgent, requestHeaders } = require('../controllers/scraperUtils');

const SUMOPOD_API_KEY = process.env.SUMOPOD_API_KEY;
const SUMOPOD_BASE_URL = (process.env.SUMOPOD_BASE_URL || 'https://ai.sumopod.com/v1').replace(/\/+$/, '');
const SUMOPOD_MODEL = process.env.SUMOPOD_MODEL || 'gpt-4o-mini';

// Status HTTP dari upstream yang berarti runner diblok (Cloudflare WAF / rate limit),
// bukan berarti scraper rusak. Perbaikan AI tidak akan menolong di kasus ini.
const UPSTREAM_BLOCK_STATUSES = new Set([403, 429, 503]);
const CLOUDFLARE_BODY_RE = /just a moment|attention required|cf-chl|challenge-platform|cf_chl_opt/i;
// Error jaringan yang berarti upstream tidak bisa dijangkau sama sekali.
const UPSTREAM_NETWORK_ERRORS = new Set([
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
]);

const ROUTE_CONTROLLER_MAP = [
  { prefix: '/rekomendasi', file: 'controllers/rekomendasiController.js', targetUrl: BASE_URL },
  { prefix: '/terbaru', file: 'controllers/terbaruControllers.js', targetUrl: BASE_URL },
  { prefix: '/pustaka', file: 'controllers/pustakaController.js', targetUrl: `${BASE_URL}/pustaka/` },
  { prefix: '/komik-populer', file: 'controllers/komikPopulerController.js', targetUrl: BASE_URL },
  { prefix: '/detail-komik', file: 'controllers/detailKomikController.js', targetUrl: `${BASE_URL}/manga/high-class/` },
  { prefix: '/baca-chapter', file: 'controllers/bacaChapterController.js', targetUrl: `${BASE_URL}/high-class-chapter-1/` },
  { prefix: '/search', file: 'controllers/searchController.js', targetUrl: `${BASE_URL}/?s=naruto&post_type=manga` },
  { prefix: '/berwarna', file: 'controllers/berwarnaController.js', targetUrl: `${BASE_URL}/pustaka/?tipe=berwarna` },
  { prefix: '/genre-all', file: 'controllers/genreAllController.js', targetUrl: BASE_URL },
  { prefix: '/genre-rekomendasi', file: 'controllers/genreRekomendasiController.js', targetUrl: BASE_URL },
  { prefix: '/genre', file: 'controllers/genreDetailController.js', targetUrl: `${BASE_URL}/genre/action/` },
  { prefix: '/image-proxy', file: 'index.js', targetUrl: BASE_URL },
];

function runTestRunner() {
  console.log('[Auto-Healer] Menjalankan test runner...');
  const result = spawnSync('node', ['test_runner.js'], {
    cwd: path.resolve(__dirname, '..'),
    encoding: 'utf8',
    env: { ...process.env, PORT: '3099' },
  });

  return {
    exitCode: result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
  };
}

function parseTestFailures(output) {
  const failures = [];
  const lines = output.split('\n');
  let currentFailure = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.includes('[❌ FAIL/WARN]')) {
      const match = line.match(/\[❌ FAIL\/WARN\]\s+([^\s]+(?:\s+[^\s]+)*?)\s+(\/[^\s]*)/);
      if (match) {
        currentFailure = {
          name: match[1],
          path: match[2],
          errors: [],
        };
        failures.push(currentFailure);
      }
    } else if (currentFailure && line.trim().startsWith('❌ Errors:')) {
      currentFailure.errors.push(line.replace('❌ Errors:', '').trim());
    }
  }

  return failures;
}

/**
 * Klasifikasikan error dari request ke upstream.
 * Mengembalikan string alasan bila upstream memblokir / tidak terjangkau, atau null bila bukan.
 */
function classifyUpstreamError(err) {
  if (!err) return null;
  const status = err.response?.status;
  if (status && UPSTREAM_BLOCK_STATUSES.has(status)) {
    const headers = err.response.headers || {};
    const body = typeof err.response.data === 'string' ? err.response.data : '';
    const isCloudflare =
      String(headers.server || '').toLowerCase().includes('cloudflare') ||
      Boolean(headers['cf-mitigated']) ||
      Boolean(headers['cf-ray']) ||
      CLOUDFLARE_BODY_RE.test(body);
    return `HTTP ${status}${isCloudflare ? ' (Cloudflare challenge/WAF)' : ''}`;
  }
  if (!status && err.code && UPSTREAM_NETWORK_ERRORS.has(err.code)) {
    return `network error ${err.code}`;
  }
  return null;
}

/**
 * Cek apakah upstream (komiku.org) bisa diakses dari runner ini.
 * Mengembalikan { blocked: boolean, reason: string }.
 */
async function detectUpstreamBlock(url = BASE_URL) {
  try {
    await axios.get(url, {
      httpsAgent,
      headers: { ...requestHeaders, Referer: `${BASE_URL}/` },
      timeout: 15000,
    });
    return { blocked: false, reason: '' };
  } catch (err) {
    const reason = classifyUpstreamError(err);
    if (reason) return { blocked: true, reason };
    // Error lain (mis. 404/500) bukan blokir runner: biarkan alur healer biasa menanganinya.
    return { blocked: false, reason: err.message };
  }
}

function reportUpstreamBlocked(reason) {
  const message =
    `Upstream ${BASE_URL} tidak bisa diakses dari runner ini (${reason}). ` +
    'Kemungkinan IP runner GitHub Actions sedang diblok Cloudflare. ' +
    'Health check & auto-heal dilewati; ini bukan kerusakan scraper.';

  console.warn(`\n⚠️ ${message}`);
  if (process.env.GITHUB_ACTIONS === 'true') {
    // Anotasi warning agar tetap terlihat di UI Actions tanpa membuat run gagal.
    console.log(`::warning title=Upstream diblok (dilewati)::${message}`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      [
        '## ⚠️ Health check dilewati: upstream diblok',
        '',
        `- **Target**: ${BASE_URL}`,
        `- **Alasan**: ${reason}`,
        '',
        'Runner GitHub Actions tidak bisa mengakses situs upstream, jadi hasil test tidak bisa',
        'membedakan scraper rusak dari blokir. Auto-heal tidak dijalankan.',
        '',
      ].join('\n')
    );
  }
}

async function callSumopodAI(prompt) {
  if (!SUMOPOD_API_KEY) {
    throw new Error('SUMOPOD_API_KEY tidak ditemukan di environment variables.');
  }

  const endpoint = `${SUMOPOD_BASE_URL}/chat/completions`;
  console.log(`[Auto-Healer] Menghubungi Sumopod AI API (${SUMOPOD_MODEL}) di ${endpoint}...`);

  const response = await axios.post(
    endpoint,
    {
      model: SUMOPOD_MODEL,
      messages: [
        {
          role: 'system',
          content:
            'You are an elite Node.js web scraping engineer specializing in Express.js, Cheerio, and Axios.\n' +
            'Your goal is to fix broken HTML scrapers due to DOM/CSS selector changes in upstream websites.\n' +
            'You must return ONLY the complete updated JavaScript file inside a single ```javascript code block.\n' +
            'Do NOT include explanations or prose outside the code block.',
        },
        {
          role: 'user',
          content: prompt,
        },
      ],
      temperature: 0.1,
      max_tokens: 4096,
    },
    {
      headers: {
        Authorization: `Bearer ${SUMOPOD_API_KEY}`,
        'Content-Type': 'application/json',
      },
      timeout: 90000,
    }
  );

  const reply = response.data?.choices?.[0]?.message?.content || '';
  const codeMatch = reply.match(/```(?:javascript|js)?\s*([\s\S]*?)```/i);
  return codeMatch ? codeMatch[1].trim() : reply.trim();
}

async function main() {
  console.log('=== Komiku REST API Auto-Healer (Sumopod Powered) ===\n');

  // Step 1: Jalankan test awal
  const initialTest = runTestRunner();
  if (initialTest.exitCode === 0) {
    console.log('✅ Seluruh 25 endpoint sehat (100% PASS)! Tidak ada perbaikan yang dibutuhkan.');
    process.exit(0);
  }

  console.log('⚠️ Terdeteksi kegagalan pada pengujian endpoint.');
  if (initialTest.stdout) {
    console.log(initialTest.stdout);
  }

  // Bila upstream memblokir runner (mis. Cloudflare 403), semua test pasti gagal dan
  // AI tidak punya HTML untuk dianalisis. Jangan gagalkan workflow karena hal ini.
  console.log(`[Auto-Healer] Memeriksa akses ke upstream ${BASE_URL}...`);
  const preflight = await detectUpstreamBlock();
  if (preflight.blocked) {
    reportUpstreamBlocked(preflight.reason);
    process.exit(0);
  }
  const failures = parseTestFailures(initialTest.stdout);
  console.log(`Ditemukan ${failures.length} kegagalan:`, failures.map((f) => `${f.name} (${f.path})`));

  if (!SUMOPOD_API_KEY) {
    console.error('❌ Error: SUMOPOD_API_KEY belum diset. Tidak dapat melakukan auto-fix.');
    process.exit(1);
  }

  const healedFiles = new Set();
  const summaryReports = [];
  let snapshotAttempts = 0;
  const snapshotBlockReasons = [];

  for (const failure of failures) {
    const matched = ROUTE_CONTROLLER_MAP.find((m) => failure.path.startsWith(m.prefix));
    if (!matched) {
      console.warn(`[Skip] Tidak ada mapping controller untuk path: ${failure.path}`);
      continue;
    }

    const controllerPath = path.resolve(__dirname, '..', matched.file);
    if (!fs.existsSync(controllerPath)) {
      console.warn(`[Skip] File controller tidak ditemukan: ${matched.file}`);
      continue;
    }

    if (healedFiles.has(matched.file)) {
      continue;
    }

    console.log(`\n========================================`);
    console.log(`[Healer] Menganalisis perbaikan untuk ${matched.file} (${failure.name})...`);

    // Fetch snapshot HTML terbaru
    let sampleHtml = '';
    snapshotAttempts++;
    try {
      console.log(`[Healer] Mengambil snapshot HTML terbaru dari: ${matched.targetUrl}`);
      sampleHtml = await fetchHtml(matched.targetUrl, { timeout: 15000 });
      sampleHtml = String(sampleHtml).slice(0, 45000); // Ambil 45KB pertama yang memuat struktur relevan
    } catch (e) {
      console.error(`Gagal mengambil HTML snapshot: ${e.message}`);
      const blockReason = classifyUpstreamError(e);
      if (blockReason) snapshotBlockReasons.push(blockReason);
    }

    if (!sampleHtml || sampleHtml.length < 500) {
      console.warn(
        `[Healer Skip] Snapshot HTML tidak dapat diambil (kemungkinan Cloudflare WAF atau koneksi). Melewati perbaikan AI untuk ${matched.file}.`
      );
      continue;
    }

    const currentCode = fs.readFileSync(controllerPath, 'utf8');

    const prompt = `The REST API endpoint "${failure.path}" (${failure.name}) is failing.
Error details: ${failure.errors.join('; ')}

Controller file to fix: ${matched.file}

Current controller source code:
\`\`\`javascript
${currentCode}
\`\`\`

Here is the latest raw HTML snapshot from the target site (${matched.targetUrl}):
\`\`\`html
${sampleHtml}
\`\`\`

Task:
Analyze the new HTML structure and update the selectors/extraction logic in this controller so it extracts the expected fields correctly.
Requirements:
1. Preserve all existing exports and function signatures.
2. Return the COMPLETE, ready-to-run JavaScript file.
3. Enclose the code strictly in a \`\`\`javascript ... \`\`\` block.`;

    try {
      const fixedCode = await callSumopodAI(prompt);
      if (fixedCode && fixedCode.includes('function') || fixedCode.includes('=>')) {
        // Backup original
        fs.writeFileSync(`${controllerPath}.bak`, currentCode);
        fs.writeFileSync(controllerPath, fixedCode, 'utf8');
        healedFiles.add(matched.file);
        summaryReports.push({
          file: matched.file,
          endpoint: failure.path,
          error: failure.errors.join(', ') || 'Validation error',
        });
        console.log(`[Healer] Kode perbaikan berhasil diterapkan ke ${matched.file}`);
      }
    } catch (err) {
      console.error(`[Healer] Gagal memperbaiki ${matched.file}: ${err.message}`);
    }
  }

  if (healedFiles.size === 0 && snapshotAttempts > 0 && snapshotBlockReasons.length === snapshotAttempts) {
    // Preflight lolos tapi seluruh snapshot diblok (blokir terjadi di tengah run).
    reportUpstreamBlocked(snapshotBlockReasons[0]);
    process.exit(0);
  }

  if (healedFiles.size === 0) {
    console.warn('\n⚠️ Tidak ada file yang dapat diperbaiki (kemungkinan seluruh kegagalan disebabkan proteksi Cloudflare WAF atau gangguan jaringan upstream).');
    process.exit(1);
  }

  // Step 2: Validasi ulang seluruh test
  console.log('\n[Auto-Healer] Menjalankan verifikasi akhir test runner...');
  const finalTest = runTestRunner();

  if (finalTest.exitCode === 0) {
    console.log('\n🎉 SUKSES: Seluruh test berhasil diperbaiki dan 100% PASS!');
    // Bersihkan file backup
    healedFiles.forEach((f) => {
      const bak = path.resolve(__dirname, '..', `${f}.bak`);
      if (fs.existsSync(bak)) fs.unlinkSync(bak);
    });

    // Buat laporan untuk body Pull Request
    const prBody = [
      '## 🤖 Automated Parser Repair (AI Self-Healing)',
      '',
      `Bot mendeteksi adanya perubahan struktur DOM pada situs upstream Komiku dan telah otomatis memperbaikinya menggunakan model **${SUMOPOD_MODEL}**.`,
      '',
      '### 📋 Ringkasan Perbaikan:',
      ...summaryReports.map(
        (s) => `- **Endpoint**: \`${s.endpoint}\`\n  - **File**: \`${s.file}\`\n  - **Isu Teratasi**: ${s.error}`
      ),
      '',
      '### ✅ Hasil Verifikasi:',
      '- Seluruh 25 endpoint telah diuji ulang via `test_runner.js` dan **100% PASS** tanpa error.',
      '',
      '_Pull Request ini dibuat secara otomatis oleh Komiku Rest API Healer Bot._',
    ].join('\n');

    fs.writeFileSync(path.resolve(__dirname, '..', 'heal_summary.md'), prBody, 'utf8');
    process.exit(0);
  } else {
    console.error('\n❌ Masih ada test yang gagal setelah percobaan auto-healing.');
    // Rollback jika gagal
    healedFiles.forEach((f) => {
      const bak = path.resolve(__dirname, '..', `${f}.bak`);
      const target = path.resolve(__dirname, '..', f);
      if (fs.existsSync(bak)) {
        fs.writeFileSync(target, fs.readFileSync(bak, 'utf8'), 'utf8');
        fs.unlinkSync(bak);
      }
    });
    process.exit(1);
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Fatal error in auto_healer:', err);
    process.exit(1);
  });
}

module.exports = { classifyUpstreamError, detectUpstreamBlock, parseTestFailures };

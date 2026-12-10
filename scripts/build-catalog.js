const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const yaml = require('js-yaml');

// Scan app charts from this repo's root
const APPS_REPO = path.resolve(__dirname, '..');
const OUTPUT = path.resolve(__dirname, '../src/catalog.json');

// --- Helpers ---

// Go market service strict-parses timestamps as `2006-01-02T15:04:05.000000000Z` (9-digit nanos).
// JS toISOString() emits 3-digit ms — pad to 9 so the Go syncer doesn't choke and skip apps.
function isoNanos(d = new Date()) {
  return d.toISOString().replace(/\.(\d+)Z$/, (_m, ms) => `.${ms.padEnd(9, '0')}Z`);
}

function generateAppId(name) {
  return crypto.createHash('md5').update(name).digest('hex').substring(0, 8);
}

function parseCpu(value) {
  if (!value) return '0';
  const str = String(value);
  if (str.endsWith('m')) return String(parseInt(str) / 1000);
  return str;
}

function parseBytes(value) {
  if (!value) return '0';
  const str = String(value);
  const units = { Ki: 1024, Mi: 1048576, Gi: 1073741824, Ti: 1099511627776 };
  for (const [suffix, mult] of Object.entries(units)) {
    if (str.endsWith(suffix)) return String(parseInt(str) * mult);
  }
  return str;
}

// Strip Helm template directives from YAML.
// Keeps the "if" branch (admin), removes "else" branch (user proxy).
function stripHelmTemplates(content) {
  const lines = content.split('\n');
  const result = [];
  let inElse = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^\{\{-?\s*if\b/.test(trimmed)) continue;
    if (/^\{\{-?\s*else\b/.test(trimmed)) { inElse = true; continue; }
    if (/^\{\{-?\s*end\b/.test(trimmed)) { inElse = false; continue; }
    if (inElse) continue;
    // Remove inline template expressions
    result.push(line.replace(/\{\{.*?\}\}/g, ''));
  }
  return result.join('\n');
}

// --- Read i18n locales ---

function readI18n(appDir) {
  const i18n = {};
  const i18nDir = path.join(appDir, 'i18n');
  if (!fs.existsSync(i18nDir)) return i18n;

  for (const locale of fs.readdirSync(i18nDir, { withFileTypes: true })) {
    if (!locale.isDirectory()) continue;
    const manifestPath = path.join(i18nDir, locale.name, 'OlaresManifest.yaml');
    if (!fs.existsSync(manifestPath)) continue;
    try {
      const raw = fs.readFileSync(manifestPath, 'utf8');
      i18n[locale.name] = yaml.load(stripHelmTemplates(raw));
    } catch (e) {
      console.warn(`  Warning: failed to parse i18n/${locale.name}: ${e.message}`);
    }
  }
  return i18n;
}

// --- Scan all app directories ---

function scanApps() {
  const entries = fs.readdirSync(APPS_REPO, { withFileTypes: true });
  const apps = {};

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith('.')) continue;

    const appDir = path.join(APPS_REPO, entry.name);
    const chartPath = path.join(appDir, 'Chart.yaml');
    const manifestPath = path.join(appDir, 'OlaresManifest.yaml');

    if (!fs.existsSync(chartPath) || !fs.existsSync(manifestPath)) continue;

    console.log(`Processing: ${entry.name}`);

    let chart, manifest;
    try {
      chart = yaml.load(fs.readFileSync(chartPath, 'utf8'));
      const rawManifest = fs.readFileSync(manifestPath, 'utf8');
      manifest = yaml.load(stripHelmTemplates(rawManifest));
    } catch (e) {
      console.warn(`  Skipping ${entry.name}: ${e.message}`);
      continue;
    }

    const meta = manifest.metadata || {};
    const spec = manifest.spec || {};
    const appName = chart.name || meta.name || entry.name;
    const appId = generateAppId(appName);
    const i18n = readI18n(appDir);
    const categories = meta.categories || [];

    // v3 manifests reject unknown metadata fields, so v3 charts keep the bento block in bento.yaml
    const bentoPath = path.join(appDir, 'bento.yaml');
    const bento = fs.existsSync(bentoPath) ? yaml.load(fs.readFileSync(bentoPath, 'utf8')) : (meta.bento || null);
    const baseUrl = 'https://orales-one-market.aamsellem.workers.dev';
    const bentoUrl = `${baseUrl}/screenshots/${appName}-bento.png`;
    // bento.yaml may list extra carousel images (files in public/screenshots/)
    const extraPromos = (bento && Array.isArray(bento.promote_images) ? bento.promote_images : []).map((f) => `${baseUrl}/screenshots/${f}`);
    const tagList = bento ? [bento.family, ...(bento.badge ? [bento.badge] : [])].filter(Boolean) : null;

    // Olares Studio sidebar filter:
    //   menuList.filter(item => appCategories.includes(item.name) || item.name === 'All')
    // → custom category names work as long as they appear in BOTH the apps' `categories` array
    //   AND the worker's `tags` object (menuList source). Keep our 7-category taxonomy.

    // Simplified entry for /api/v1/appstore/info
    // `categories` array is REQUIRED — Studio's calcCategories() iterates this to
    // populate the sidebar (verified in beclab/Olares/.../stores/market/center.ts).
    const summary = {
      id: appId,
      name: appName,
      version: meta.version || chart.version,
      category: categories[0] || 'AI',
      categories,
      description: meta.description || '',
      icon: meta.icon || '',
      screenshots: null,
      tags: tagList,
      metadata: null,
      source: 1,
      updated_at: isoNanos(),
    };

    // Full entry for /api/v1/applications/info
    const detail = {
      id: appId,
      name: appName,
      cfgType: manifest['olaresManifest.type'] || 'app',
      // v3 apps (Olares >= 1.12.6) carry apiVersion + accelerator like the official market;
      // v2 entries keep omitting apiVersion as before
      ...(String(manifest.apiVersion) === 'v3' ? {
        apiVersion: 'v3',
        accelerator: spec.accelerator || [],
        envs: manifest.envs || [],
      } : {}),
      chartName: `${appName}-${chart.version}.tgz`,
      icon: meta.icon || '',
      description: meta.description || '',
      appID: appId,
      title: meta.title || appName,
      version: meta.version || chart.version,
      categories,
      versionName: spec.versionName || chart.appVersion || meta.version || '',
      fullDescription: spec.fullDescription || meta.description || '',
      upgradeDescription: spec.upgradeDescription || '',
      promoteImage: spec.promoteImage || [bentoUrl, ...extraPromos],
      promoteVideo: spec.promoteVideo || '',
      subCategory: spec.subCategory || '',
      locale: Object.keys(i18n).length > 0
        ? ['en-US', ...Object.keys(i18n).filter(l => l !== 'en-US')]
        : spec.locale || ['en-US'],
      developer: spec.developer || '',
      requiredMemory: parseBytes(spec.requiredMemory),
      requiredDisk: parseBytes(spec.requiredDisk),
      supportClient: spec.supportClient || {},
      supportArch: spec.supportArch || [],
      requiredGPU: parseBytes(spec.requiredGpu),
      requiredCPU: parseCpu(spec.requiredCpu),
      rating: 0,
      target: spec.target || '',
      permission: manifest.permission || {},
      entrances: (manifest.entrances || []).map(e => ({
        name: e.name || '',
        host: e.host || '',
        port: e.port || 0,
        title: e.title || '',
        icon: e.icon || '',
        authLevel: e.authLevel || 'private',
        invisible: e.invisible || false,
        openMethod: e.openMethod || '',
        disablePreload: e.disablePreload || false,
      })),
      middleware: manifest.middleware || null,
      options: manifest.options || {},
      submitter: spec.submitter || 'orales-market',
      doc: spec.doc || '',
      website: spec.website || '',
      featuredImage: spec.featuredImage || bentoUrl,
      sourceCode: spec.sourceCode || '',
      license: spec.license || [],
      legal: spec.legal || null,
      i18n: Object.fromEntries(
        Object.entries(i18n).map(([locale, lm]) => [locale, {
          metadata: {
            title: (lm.metadata || {}).title || '',
            description: (lm.metadata || {}).description || '',
          },
          entrances: null,
          spec: {
            fullDescription: (lm.spec || {}).fullDescription || '',
            upgradeDescription: (lm.spec || {}).upgradeDescription || '',
          },
        }])
      ),
      namespace: '',
      onlyAdmin: spec.onlyAdmin || false,
      lastCommitHash: '',
      createTime: 0,
      updateTime: 0,
      count: null,
      versionHistory: [{
        appName: appName,
        version: meta.version || chart.version,
        versionName: chart.appVersion || '',
        mergedAt: isoNanos(),
        upgradeDescription: '',
      }],
      screenshots: null,
      tags: tagList,
      metadata: null,
      updated_at: isoNanos(),
    };

    apps[appId] = { summary, detail, categories };
    console.log(`  -> ${appName} (${appId}) v${summary.version}`);
  }

  return apps;
}

// --- Build charts.json from charts/ directory ---

function buildCharts() {
  const chartsDir = path.resolve(__dirname, '../charts');
  const chartsOutput = path.resolve(__dirname, '../src/charts.json');
  const charts = {};

  if (fs.existsSync(chartsDir)) {
    for (const file of fs.readdirSync(chartsDir)) {
      if (!file.endsWith('.tgz')) continue;
      charts[file] = fs.readFileSync(path.join(chartsDir, file)).toString('base64');
      console.log(`Chart: ${file} (${Math.round(fs.statSync(path.join(chartsDir, file)).size / 1024)}KB)`);
    }
  }

  const newContent = JSON.stringify(charts);
  let existing = '';
  try { existing = fs.readFileSync(chartsOutput, 'utf8'); } catch {}
  if (newContent !== existing) {
    fs.writeFileSync(chartsOutput, newContent);
    console.log(`Charts written to ${chartsOutput}`);
  } else {
    console.log('Charts unchanged, skipping write.');
  }
  console.log();
  return charts;
}

// Icons + screenshots are served as static assets via Cloudflare Workers Assets
// (see wrangler.toml [assets] directory = "./public"). They are NOT bundled into the
// worker code. The generator scripts write directly into ./public/{icons,screenshots}.

// --- Main ---

console.log('Building catalog from', APPS_REPO);
console.log();

buildCharts();
const apps = scanApps();

const summaries = {};
const details = {};
const latest = [];
const categorySet = new Set();

for (const [id, app] of Object.entries(apps)) {
  summaries[id] = app.summary;
  details[id] = app.detail;
  latest.push(app.summary.name);
  for (const c of app.categories || []) categorySet.add(c);
}

// Sidebar order: the store's own categories first, Archive (superseded apps, still installable) last; any other name
// after them, alphabetically.
const CATEGORY_ORDER = ['Chat & Agents', 'Coding', 'Multi-Device', 'Light Models', 'Voice & Audio', 'Creative', 'Games', 'Uncensored', 'Experimental', 'Archive'];
const rank = (c) => (CATEGORY_ORDER.includes(c) ? CATEGORY_ORDER.indexOf(c) : CATEGORY_ORDER.length - 0.5);
const allCategories = Array.from(categorySet).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));

// Sort latest: newest apps first (by version, higher = newer)
latest.sort((a, b) => {
  const va = apps[Object.keys(apps).find(k => apps[k].summary.name === a)]?.summary?.version || '0';
  const vb = apps[Object.keys(apps).find(k => apps[k].summary.name === b)]?.summary?.version || '0';
  // Apps at v1.0.0 are newest (just created), higher patch = more updates
  const pa = va.split('.').map(Number);
  const pb = vb.split('.').map(Number);
  // Lower version = newer app (v1.0.0 just created vs v1.0.27 old)
  return (pa[0]*10000+pa[1]*100+pa[2]) - (pb[0]*10000+pb[1]*100+pb[2]);
});

// tops = flat ranked list the Go market "nested market data" parser iterates to
// enumerate apps (the flat `apps` dict alone yields 0 parsed apps). appId = app name,
// matching the official api.olares.com/market convention.
const tops = latest.map((name, i) => ({ appId: name, rank: i + 1 }));

// Hash over app content with every `updated_at` stripped. Those fields were
// previously live `new Date()` values INSIDE the hashed payload, so the hash
// changed on every build despite the "deterministic" claim — defeating the
// device-side hash check and the write-if-changed guard below.
const STAMP_KEYS = new Set(['updated_at', 'mergedAt']);
const stripStamps = (v) =>
  Array.isArray(v) ? v.map(stripStamps)
  : v && typeof v === 'object'
    ? Object.fromEntries(Object.entries(v).filter(([k]) => !STAMP_KEYS.has(k)).map(([k, x]) => [k, stripStamps(x)]))
    : v;

const catalogPayload = JSON.stringify(stripStamps({ summaries, details, latest, tops }));
const hash = crypto.createHash('md5').update(catalogPayload).digest('hex');

// Olares v2 sync (/api/v2/catalog) is built around epoch-ms `last_modify_time`.
// Anchor it to the content hash: the stamp advances only when app content
// actually changed, so no-op rebuilds stay byte-identical (no wrangler loop)
// and the device refetches exactly when there is something new.
let existingContent = '';
try { existingContent = fs.readFileSync(OUTPUT, 'utf8'); } catch {}

let generatedAt = Date.now();
try {
  const prev = JSON.parse(existingContent);
  if (prev.hash === hash && prev.generated_at) generatedAt = prev.generated_at;
} catch {}

// Emitted `updated_at` now means "when this catalog last actually changed".
const stampIso = isoNanos(new Date(generatedAt));
const applyStamp = (v) => {
  if (Array.isArray(v)) return v.forEach(applyStamp);
  if (!v || typeof v !== 'object') return;
  for (const [k, x] of Object.entries(v)) {
    if (STAMP_KEYS.has(k)) v[k] = stampIso;
    else applyStamp(x);
  }
};
applyStamp(summaries);
applyStamp(details);

const catalog = { hash, generated_at: generatedAt, summaries, details, latest, tops, categories: allCategories };
const newContent = JSON.stringify(catalog, null, 2);

if (newContent === existingContent) {
  console.log('\nCatalog unchanged, skipping write.');
} else {
  fs.mkdirSync(path.dirname(OUTPUT), { recursive: true });
  fs.writeFileSync(OUTPUT, newContent);
  console.log(`\nCatalog written to ${OUTPUT}`);
}

console.log(`Apps: ${Object.keys(summaries).length}, Hash: ${hash}`);

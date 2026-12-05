import catalog from './catalog.json';
import charts from './charts.json';

interface Env {}

// The source id the device registered this market under. Echoed back on the v2
// catalog probe; a caller-supplied source_id wins so a differently-named
// registration still matches.
const SOURCE_ID = 'market.aamsellem';

const OLARES_CONSTRAINT = '>=1.12.3-0';

const CATEGORY_ICON = 'https://app.cdn.olares.com/icons/market/sidebar/neurology.svg';

const CORS_HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: CORS_HEADERS });
}

// GET /api/v1/appstore/hash?version=X
function handleHash(url: URL): Response {
  const version = url.searchParams.get('version') || '1.12.3';
  return json({
    hash: catalog.hash,
    last_updated: isoNanos(),
    version,
  });
}

// GET /api/v1/appstore/info?version=X
// Go market service strict-parses timestamps as `2006-01-02T15:04:05.000000000Z` (9-digit nanos).
// JavaScript `toISOString()` emits only 3-digit ms — pad to 9 to be parseable by the Go syncer.
function isoNanos(d: Date = new Date()): string {
  return d.toISOString().replace(/\.(\d+)Z$/, (_m, ms) => `.${ms.padEnd(9, '0')}Z`);
}


// The Discover page (the sidebar's "All" entry): banners, our picks, then the newest apps — the official source's layout.
const BASE_URL = 'https://orales-one-market.aamsellem.workers.dev';
const DISCOVER_BANNERS = [
  { id: 'topic_neuralplay', group: 'NEW · GAMES', app: 'neuralplayone', art: 'neuralplay', title: 'Your PS5, Neural-Rendered',
    des: 'Neural Play One: NVIDIA DLSS 5 on every frame of your PS5 stream, played in your browser',
    body: 'The Olares One connects to your PS5 and runs NVIDIA DLSS 5 neural rendering on every frame, in about 8 ms on the RTX 5090M. '
      + 'Skin, hair and light come out like a photograph, and the stream plays in any browser on your network: Mac, PC, iPad, Vision Pro. '
      + 'One switch brings the original image back.' },
  { id: 'topic_qwen4', group: 'FEATURED MODEL', app: 'basaltqwen435ba3bone', art: 'qwen4', title: 'Qwen4 at 518 t/s',
    des: 'Qwen4-35B-A3B on anaelith: DFlash 2 drafting, a 1M-token context on the 24 GB GPU, images and video',
    body: 'The newest Qwen model runs whole on the Olares One: every expert on the GPU, a 1M-token window, tools, images and video. '
      + 'It writes code at about 520 tokens a second and JSON at about 540, and Olares Router hands it to every app on your Olares.' },
  { id: 'topic_dsh', group: 'GET STARTED', app: 'deepseekharnessone', art: 'dsh', title: 'Your Own Coding Agent',
    des: 'DeepSeek Harness in your browser, on your local models through Olares Router',
    body: 'DeepSeek\'s open-source coding agent works in your browser on the models of your Olares: it reads and writes your '
      + 'projects, runs commands, drives a headless browser and checks its own pages. No key, nothing leaves your Olares.' },
  { id: 'topic_aeris', group: 'CREATE', app: 'aerisstudio', art: '', title: 'A Local AI Studio',
    des: 'Aeris Studio: images and videos with references, storyboards and takes',
    body: 'Aeris Studio turns your Olares One into an image and video studio: references with @mentions, storyboards, takes '
      + 'and upscaling, all on your own GPU.' },
];
// Raise when the banners or picks change: the v2 probe's taxonomy time follows it.
const DISCOVER_STAMP = Date.parse('2026-12-05T15:30:00Z');
const DISCOVER_PICKS = ['neuralplayone', 'basaltqwen435ba3bone', 'basaltqwen38one', 'basaltqwen3827bone', 'basaltinkling2one',
  'deepseekharnessone', 'lfm3omnione'];

// A banner's images: its own artwork in public/discover (cover 2560x1600, detail 1200x1600) or the app's bento.
function bannerImages(b: { app: string; art: string }): { cover: string; detail: string } {
  if (b.art) return { cover: `${BASE_URL}/discover/${b.art}-cover.jpg`, detail: `${BASE_URL}/discover/${b.art}-detail.jpg` };
  const bento = `${BASE_URL}/screenshots/${b.app}-bento.png`;
  return { cover: bento, detail: bento };
}

function discoverRichtext(title: string, body: string, image: string): string {
  return `<div style="width:100%;display:flex;flex-direction:column;gap:24px;text-align:left;font-family:Roboto;">`
    + `<b style="font-size:32px;line-height:44px;">${title}</b>`
    + `<div style="font-size:16px;line-height:24px;">${body}</div>`
    + `<img src="${image}" style="width:100%;border-radius:12px;" /></div>`;
}

function handleInfo(url: URL): Response {
  const version = url.searchParams.get('version') || '1.12.3';
  const now = isoNanos();

  // Studio sidebar: menuList = response.tags. categoryMenu = menuList filtered by app categories.
  // Custom category names DO work as long as they appear in both the apps' categories array
  // and our tags object (verified against beclab/Olares menu store source code).
  const categoryIcons: Record<string, string> = {
    'LLM Chat':    'https://app.cdn.olares.com/icons/market/sidebar/neurology.svg',
    'AI Agents':   'https://app.cdn.olares.com/icons/market/sidebar/neurology.svg',
    'Vision':      'https://app.cdn.olares.com/icons/market/sidebar/neurology.svg',
    'Audio':       'https://app.cdn.olares.com/icons/market/sidebar/neurology.svg',
    'TTS':         'https://app.cdn.olares.com/icons/market/sidebar/neurology.svg',
    'Music':       'https://app.cdn.olares.com/icons/market/sidebar/neurology.svg',
    'Coding':      'https://app.cdn.olares.com/icons/market/sidebar/neurology.svg',
    'Image Gen':   'https://app.cdn.olares.com/icons/market/sidebar/neurology.svg',
    'Uncensored':  'https://app.cdn.olares.com/icons/market/sidebar/neurology.svg',
    'Special Request': 'https://app.cdn.olares.com/icons/market/sidebar/neurology.svg',
  };

  // Group apps by category (multi-category supported)
  const apps = catalog.summaries as Record<string, { id: string; name: string }>;
  const details = catalog.details as Record<string, { categories?: string[] }>;
  const byCategory: Record<string, string[]> = {};
  for (const [id, d] of Object.entries(details)) {
    const cats = (d.categories || []) as string[];
    for (const c of cats) {
      if (!byCategory[c]) byCategory[c] = [];
      byCategory[c].push(id);
    }
  }

  const cats = (catalog.categories || []) as string[];
  const pages: Record<string, { category: string; content: string }> = {};
  const topicLists: Record<string, { name: string; type: string; content: string; title: Record<string, string> }> = {};
  const tags: Record<string, unknown> = {};

  cats.forEach((cat, i) => {
    const topicName = `Featured apps in ${cat}`;
    pages[cat] = {
      category: cat,
      content: JSON.stringify([
        { type: 'Topic', id: topicName },
        { type: 'Default Topic', id: 'Newest' },
      ]),
      source: 0,
      updated_at: now,
      createdAt: '2025-11-07T05:14:01.765Z',
    };
    topicLists[topicName] = {
      name: topicName,
      type: 'Category',
      content: (byCategory[cat] || []).join(','),
      title: { 'en-US': topicName, 'zh-CN': topicName },
      source: 0,
      updated_at: now,
      createdAt: '2025-11-07T05:14:01.765Z',
    };
    tags[cat] = {
      _id: `cat_${cat.toLowerCase().replace(/\s+/g, '_')}`,
      name: cat,
      title: { 'en-US': cat, 'zh-CN': cat },
      icon: categoryIcons[cat] || 'https://app.cdn.olares.com/icons/market/sidebar/neurology.svg',
      sort: 10 + i,
      source: 0,
      updated_at: now,
      createdAt: '2025-11-07T05:14:01.765Z',
    };
  });

  // Discover: the "All" entry the market always shows first
  const topics: Record<string, unknown> = {};
  for (const b of DISCOVER_BANNERS) {
    const img = bannerImages(b);
    const one = { group: b.group, title: b.title, des: b.des, iconimg: img.cover, detailimg: img.detail,
      richtext: discoverRichtext(b.title, b.body, img.cover), apps: b.app, isdelete: false, mobileDetailImg: '',
      mobileRichtext: '', backgroundColor: '' };
    topics[b.id] = { _id: b.id, name: b.id, data: { 'en-US': one, 'zh-CN': one }, source: 0, updated_at: now,
      createdAt: '2026-12-04T00:00:00.000Z' };
  }
  topicLists['Discover'] = {
    name: 'Discover', type: 'Topic', content: DISCOVER_BANNERS.map((b) => b.id).join(','),
    title: { 'en-US': 'Optimized for the Olares One', 'zh-CN': 'Optimized for the Olares One' },
    source: 0, updated_at: now, createdAt: '2026-12-04T00:00:00.000Z',
  } as never;
  const known = new Set(Object.values(apps).map((a) => a.name));
  const recommends = {
    'Our picks': { name: 'Our picks', description: 'Our picks on Discover',
      content: DISCOVER_PICKS.filter((n) => known.has(n)).join(','),
      data: { title: { 'en-US': 'Our picks', 'zh-CN': 'Our picks' } }, source: 0, updated_at: now,
      createdAt: '2026-12-04T00:00:00.000Z' },
  };
  pages['All'] = {
    category: 'All',
    content: JSON.stringify([
      { type: 'Topic', id: 'Discover' },
      { type: 'Recommends', id: 'Our picks' },
      { type: 'Default Topic', id: 'Newest' },
    ]),
    source: 0, updated_at: now, createdAt: '2026-12-04T00:00:00.000Z',
  } as never;
  tags['All'] = {
    _id: 'cat_all', name: 'All', title: { 'en-US': 'Discover', 'zh-CN': 'Discover' },
    icon: 'https://app.cdn.olares.com/icons/market/sidebar/radar.svg', sort: 0, source: 0, updated_at: now,
    createdAt: '2026-12-04T00:00:00.000Z',
  };

  return json({
    version,
    hash: catalog.hash,
    last_updated: now,
    data: {
      apps,
      recommends,
      pages,
      topics,
      topic_lists: topicLists,
      tops: (catalog as { tops?: unknown[] }).tops || [],
      latest: catalog.latest,
      tags,
    },
    stats: {
      appstore_data: {
        apps: Object.keys(apps).length,
        pages: Object.keys(pages).length,
        recommends: Object.keys(recommends).length,
        tags: Object.keys(tags).length,
        topic_lists: Object.keys(topicLists).length,
        topics: Object.keys(topics).length,
      },
      last_updated: now,
    },
  });
}

// GET /api/v2/catalog
// Step 1 of the Olares 1.12.7+ sync is a cheap "has anything changed?" probe.
// It has NO v1 equivalent, so a 404 here aborts the whole source sync — every
// later step (including the v1 data/detail fetches) is skipped, which is why
// published chart bumps stopped reaching devices entirely.
//
// `apps_filter_digest` maps onto our content-addressed catalog hash, so the
// device refetches exactly when the catalog content actually changed.
function handleCatalogV2(url: URL): Response {
  const stamp = (catalog as { generated_at?: number }).generated_at || 0;
  return json({
    code: 0,
    msg: 'success',
    data: {
      schema_version: 'v2',
      source_id: url.searchParams.get('source_id') || SOURCE_ID,
      taxonomy_last_modify_time: Math.max(stamp, DISCOVER_STAMP),
      apps_last_modify_time: stamp,
      apps_filter_digest: catalog.hash,
    },
  });
}

// GET /api/v2/taxonomy
// Step 2 of the v2 sync. Supersedes the category/tag half of /appstore/info:
// the v1 response nested these as keyed objects, v2 wants flat arrays with
// per-locale title maps. Content is the same category set, reshaped.
function handleTaxonomyV2(): Response {
  const stamp = Math.max((catalog as { generated_at?: number }).generated_at || 0, DISCOVER_STAMP);
  const cats = (catalog.categories || []) as string[];

  // "recommended" is the market's built-in Discover entry: banners, our picks, then the newest apps.
  const categories = [
    { id: 'recommended', builtin: true, sort: 0, icon: '',
      title: { 'en-US': 'Discover', 'fr-FR': 'Découvrir', 'zh-CN': '发现' }, description: {} },
    ...cats.map((cat, i) => ({
      id: cat,
      builtin: false,
      sort: 10 + i,
      icon: CATEGORY_ICON,
      title: { 'en-US': cat, 'zh-CN': cat },
      description: {},
    })),
  ];
  const known = new Set(Object.values(catalog.summaries as Record<string, { name: string }>).map((a) => a.name));
  const topics = DISCOVER_BANNERS.filter((b) => known.has(b.app)).map((b) => {
    const img = bannerImages(b);
    const one = { apps: [b.app], group: b.group, title: b.title, description: b.des,
      rich_text: discoverRichtext(b.title, b.body, img.cover), mobile_rich_text: discoverRichtext(b.title, b.body, img.cover),
      icon_image: img.cover, detail_image: img.detail, mobile_detail_image: img.detail, background_color: '#2E2E2E', is_deleted: false };
    return { name: b.id, data: { 'en-US': one, 'zh-CN': one } };
  });
  const picksTitle = { 'en-US': 'Our picks', 'fr-FR': 'Notre sélection', 'zh-CN': 'Our picks' };

  return json({
    code: 0,
    msg: 'success',
    data: {
      last_modify_time: stamp,
      source: {
        source_id: SOURCE_ID,
        short_label: 'Olares One',
        display_name: { 'en-US': 'Olares One', 'fr-FR': 'Olares One', 'zh-CN': 'Olares One' },
        icon: CATEGORY_ICON,
        is_official: false,
      },
      languages: [
        { code: 'en-US', display_name: 'English', sort: 1, enabled: true },
        { code: 'zh-CN', display_name: '简体中文', sort: 2, enabled: true },
      ],
      categories,
      nav: ['recommended', ...cats],
      pages: [
        { category_id: 'recommended', items: [
          { id: 'discover', type: 'topic_list' },
          { id: 'our-picks', type: 'recommend' },
          { id: 'newest', type: 'dynamic' },
        ] },
        // Every category lists all of its apps.
        ...cats.map((cat) => ({ category_id: cat, items: [{ id: 'all', type: 'all' }] })),
      ],
      tags: [],
      topic_lists: [{ name: 'discover', type: 'grid', description: {}, topics: topics.map((t) => t.name),
        title: { 'en-US': 'Optimized for the Olares One', 'fr-FR': 'Optimisé pour l\'Olares One', 'zh-CN': 'Optimized for the Olares One' } }],
      topics,
      recommends: [{ name: 'our-picks', title: picksTitle, description: picksTitle,
        apps: DISCOVER_PICKS.filter((n) => known.has(n)) }],
    },
  });
}

// GET /api/v2/applications
// Step 3 of the v2 sync: the app list. This is the summary tier — the device
// still pulls full entries from the v1 POST /applications/info afterwards
// (API_DETAIL_PATH is deliberately left on v1 in the Olares deployment).
//
// `last_modify_time` is per-app in the schema, but our catalog only tracks a
// single content stamp, so every app carries it. That is correct-but-coarse:
// the device refetches all details whenever any app changed. With 43 apps the
// extra work is negligible, and it can never miss a change.
function handleApplicationsV2(url: URL): Response {
  const stamp = (catalog as { generated_at?: number }).generated_at || 0;
  const details = catalog.details as Record<string, Record<string, unknown>>;

  const all = Object.values(details).map((d) => ({
    app_id: d.id,
    name: d.name,
    title: d.title,
    version: d.version,
    icon: d.icon,
    featured_image: d.featuredImage ?? '',
    cfg_type: d.cfgType ?? 'app',
    categories: d.categories ?? [],
    categories_v2: d.categories ?? [],
    tags: d.tags ?? [],
    app_labels: [],
    olares_version_constraint: OLARES_CONSTRAINT,
    // Mind the units: v2 wants `last_modify_time` in epoch MILLIseconds and
    // `updated_at` in epoch SECONDS (both int64). v1 sent updated_at as an ISO
    // string, which the Go decoder rejects outright.
    last_modify_time: stamp,
    updated_at: Math.floor(stamp / 1000),
  }));

  // Paginate only when asked; an absent `size` means "give me everything".
  const size = parseInt(url.searchParams.get('size') || '0', 10);
  const page = Math.max(1, parseInt(url.searchParams.get('page') || '1', 10));
  const items = size > 0 ? all.slice((page - 1) * size, page * size) : all;

  return json({
    code: 0,
    msg: 'success',
    data: {
      items,
      // We never tombstone apps: a chart removed from the repo simply stops
      // being published. Nothing to report as explicitly removed.
      removed: [],
      has_more: size > 0 ? page * size < all.length : false,
      max_last_modify_time: stamp,
      total: all.length,
      page,
      page_size: size > 0 ? size : all.length,
    },
  });
}

// POST /api/v1/applications/info
async function handleDetail(request: Request): Promise<Response> {
  const body = (await request.json()) as { app_ids: string[]; version: string };
  const version = body.version || '1.12.3';
  const apps: Record<string, unknown> = {};
  const notFound: string[] = [];

  const details = catalog.details as Record<string, unknown>;

  for (const id of body.app_ids || []) {
    if (details[id]) {
      apps[id] = details[id];
    } else {
      notFound.push(id);
    }
  }

  return json({
    apps,
    version,
    ...(notFound.length > 0 ? { not_found: notFound } : {}),
  });
}

export default {
  async fetch(request: Request, _env: Env): Promise<Response> {
    // CORS preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    // Olares 1.12.7+ fetches charts via /api/v2/... and only falls back to /api/v1
    // on a 404 (beclab/Olares PR #3958, merged 2026-08-19). Accept both prefixes so
    // we answer on the first try, and keep working if the v1 fallback is ever dropped.
    const path = url.pathname.replace(/^\/api\/v2\//, '/api/v1/');

    if (url.pathname === '/api/v2/catalog' && request.method === 'GET') {
      return handleCatalogV2(url);
    }

    if (url.pathname === '/api/v2/taxonomy' && request.method === 'GET') {
      return handleTaxonomyV2();
    }

    // /browse/applications is the SPA's paginated view; same rows, so it shares
    // the handler. Must be tested before /applications — the chart route below
    // would otherwise swallow it.
    if (
      (url.pathname === '/api/v2/applications' || url.pathname === '/api/v2/browse/applications') &&
      request.method === 'GET'
    ) {
      return handleApplicationsV2(url);
    }

    if (path === '/api/v1/appstore/hash' && request.method === 'GET') {
      return handleHash(url);
    }

    if (path === '/api/v1/appstore/info' && request.method === 'GET') {
      return handleInfo(url);
    }

    if (path === '/api/v1/applications/info' && request.method === 'POST') {
      return handleDetail(request);
    }

    // Serve charts: /api/v1/applications/{app_name}/chart?fileName=xxx.tgz
    const chartMatch = path.match(/^\/api\/v1\/applications\/(.+)\/chart$/);
    if (chartMatch && request.method === 'GET') {
      const fileName = url.searchParams.get('fileName') || chartMatch[1];
      const data = (charts as Record<string, string>)[fileName];
      if (data) {
        const binary = Uint8Array.from(atob(data), c => c.charCodeAt(0));
        return new Response(binary, {
          headers: {
            'Content-Type': 'application/gzip',
            'Content-Disposition': `attachment; filename="${fileName}"`,
            'Cache-Control': 'public, max-age=86400',
            'Access-Control-Allow-Origin': '*',
          },
        });
      }
      return json({ error: 'Chart not found' }, 404);
    }

    // /icons/ and /screenshots/ are served by Cloudflare Static Assets (see wrangler.toml [assets])

    // Health check
    if (path === '/' || path === '/health') {
      return json({
        name: 'orales-one-market',
        status: 'ok',
        apps: Object.keys(catalog.summaries).length,
      });
    }

    return json({ error: 'Not Found' }, 404);
  },
} satisfies ExportedHandler<Env>;

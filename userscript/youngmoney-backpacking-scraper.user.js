// ==UserScript==
// @name         Young Money Backpacking Scraper
// @namespace    http://tampermonkey.net/
// @version      1.0
// @description  Scrape all backpacking articles from youngmoney.co — titles and full body text
// @match        https://www.youngmoney.co/*
// @match        https://youngmoney.co/*
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_deleteValue
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @connect      youngmoney.co
// @connect      www.youngmoney.co
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  // ============================================================
  // Constants
  // ============================================================
  const BASE = 'https://www.youngmoney.co';
  const STATE_KEY = 'ymScrapeState';
  const DELAY_MIN = 800;
  const DELAY_MAX = 1500;
  const MAX_RETRIES = 3;
  const RETRY_DELAY = 5000;

  // ============================================================
  // State management
  // ============================================================
  function defaultState() {
    return {
      phase: 'idle',           // idle | collecting_urls | scraping_articles | paused | done
      articleUrls: [],
      scrapedArticles: [],
      currentIndex: 0,
      errors: [],
      urlsReversed: false,
      startedAt: null,
      lastUpdatedAt: null
    };
  }

  function loadState() {
    try {
      const raw = GM_getValue(STATE_KEY, null);
      if (raw) return JSON.parse(raw);
    } catch (e) {
      log('State corrupted, resetting: ' + e.message);
    }
    return defaultState();
  }

  function saveState(state) {
    state.lastUpdatedAt = new Date().toISOString();
    GM_setValue(STATE_KEY, JSON.stringify(state));
  }

  function resetState() {
    GM_deleteValue(STATE_KEY);
    return defaultState();
  }

  // ============================================================
  // Utilities
  // ============================================================
  function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  function randomDelay() {
    return DELAY_MIN + Math.floor(Math.random() * (DELAY_MAX - DELAY_MIN));
  }

  /**
   * GM_xmlhttpRequest wrapped as a promise.
   * Returns {status, responseText, finalUrl}.
   */
  function gmFetch(url, opts = {}) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: opts.method || 'GET',
        url: url,
        headers: opts.headers || {},
        timeout: opts.timeout || 30000,
        onload(resp) {
          resolve({
            status: resp.status,
            responseText: resp.responseText,
            finalUrl: resp.finalUrl || url
          });
        },
        onerror(err) {
          reject(new Error('Network error: ' + (err.statusText || 'unknown')));
        },
        ontimeout() {
          reject(new Error('Timeout fetching ' + url));
        }
      });
    });
  }

  /**
   * Fetch JSON via GM_xmlhttpRequest with retry on 403/503.
   */
  async function gmFetchJson(url) {
    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      const resp = await gmFetch(url, {
        headers: { 'Accept': 'application/json' }
      });
      if (resp.status >= 200 && resp.status < 300) {
        return JSON.parse(resp.responseText);
      }
      if ((resp.status === 403 || resp.status === 503) && attempt < MAX_RETRIES) {
        log(`  Got ${resp.status}, retry ${attempt}/${MAX_RETRIES} in ${RETRY_DELAY}ms...`);
        await sleep(RETRY_DELAY);
        continue;
      }
      throw new Error(`HTTP ${resp.status} for ${url}`);
    }
  }

  /**
   * Fetch HTML via GM_xmlhttpRequest with retry on 403/503.
   */
  async function gmFetchHtml(url) {
    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      const resp = await gmFetch(url, {
        headers: { 'Accept': 'text/html' }
      });
      if (resp.status >= 200 && resp.status < 300) {
        return resp.responseText;
      }
      if ((resp.status === 403 || resp.status === 503) && attempt < MAX_RETRIES) {
        log(`  Got ${resp.status}, retry ${attempt}/${MAX_RETRIES} in ${RETRY_DELAY}ms...`);
        await sleep(RETRY_DELAY);
        continue;
      }
      throw new Error(`HTTP ${resp.status} for ${url}`);
    }
  }

  // ============================================================
  // Logging (writes to the UI panel)
  // ============================================================
  const logLines = [];

  function log(msg) {
    const ts = new Date().toLocaleTimeString();
    const line = `[${ts}] ${msg}`;
    logLines.push(line);
    if (logLines.length > 200) logLines.shift();
    console.log('[YM Scraper] ' + msg);
    updateLogUI();
  }

  function updateLogUI() {
    const el = document.getElementById('ym-log');
    if (el) {
      el.textContent = logLines.join('\n');
      el.scrollTop = el.scrollHeight;
    }
  }

  // ============================================================
  // Phase 1: Collect article URLs
  // ============================================================

  /**
   * Try to extract __NEXT_DATA__ JSON from the page.
   */
  function extractNextData() {
    const el = document.getElementById('__NEXT_DATA__');
    if (!el) return null;
    try {
      return JSON.parse(el.textContent);
    } catch {
      return null;
    }
  }

  /**
   * Recursively search an object for a key, returning the first match.
   */
  function deepFind(obj, targetKey, maxDepth = 10) {
    if (!obj || typeof obj !== 'object' || maxDepth <= 0) return undefined;
    if (targetKey in obj) return obj[targetKey];
    for (const key of Object.keys(obj)) {
      const result = deepFind(obj[key], targetKey, maxDepth - 1);
      if (result !== undefined) return result;
    }
    return undefined;
  }

  /**
   * Strategy A: Use __NEXT_DATA__ to find section_id, then paginate the API.
   */
  async function strategyA_ApiWithSection() {
    log('Strategy A: Looking for section_id in __NEXT_DATA__...');
    const nextData = extractNextData();
    if (!nextData) throw new Error('__NEXT_DATA__ not found');

    // Try to find section ID
    let sectionId = null;
    const section = deepFind(nextData, 'section');
    if (section && typeof section === 'object' && section.id) {
      sectionId = section.id;
    }
    if (!sectionId) {
      sectionId = deepFind(nextData, 'section_id');
    }
    if (!sectionId) {
      sectionId = deepFind(nextData, 'sectionId');
    }
    if (!sectionId) throw new Error('section_id not found in __NEXT_DATA__');

    log(`  Found section_id: ${sectionId}`);
    return await paginateApi(sectionId);
  }

  /**
   * Strategy B: Fetch all posts from API, filter by backpacking section client-side.
   */
  async function strategyB_ApiFilterClientSide() {
    log('Strategy B: Fetching all posts, filtering for backpacking...');
    const allPosts = await paginateApi(null);

    const filtered = allPosts.filter(p => {
      const secName = (p.section && p.section.name || '').toLowerCase();
      const secSlug = (p.section && p.section.slug || p.section_slug || '').toLowerCase();
      return secName === 'backpacking' || secSlug === 'backpacking';
    });

    if (filtered.length === 0) {
      // If section metadata is missing, we can't filter — return all and let user decide
      log(`  Warning: No section metadata found. Returning all ${allPosts.length} posts.`);
      return allPosts.map(p => p.canonical_url || `${BASE}/p/${p.slug}`);
    }

    log(`  Filtered ${filtered.length} backpacking articles from ${allPosts.length} total.`);
    return filtered.map(p => p.canonical_url || `${BASE}/p/${p.slug}`);
  }

  /**
   * Paginate the Substack archive API.
   * If sectionId is provided, adds &section_id= parameter.
   * Returns either raw post objects (for Strategy B filtering) or URLs (for Strategy A).
   */
  async function paginateApi(sectionId) {
    const allPosts = [];
    let offset = 0;
    const limit = 25;

    while (true) {
      let url = `${BASE}/api/v1/archive?sort=new&offset=${offset}&limit=${limit}`;
      if (sectionId) url += `&section_id=${sectionId}`;

      log(`  Fetching: offset=${offset}...`);
      const batch = await gmFetchJson(url);

      if (!batch || !Array.isArray(batch) || batch.length === 0) break;
      allPosts.push(...batch);
      offset += limit;

      if (batch.length < limit) break;
      await sleep(randomDelay());
    }

    log(`  API returned ${allPosts.length} posts total.`);

    // If called from Strategy A, convert to URLs directly
    if (sectionId) {
      return allPosts.map(p => p.canonical_url || `${BASE}/p/${p.slug}`);
    }
    // If called from Strategy B, return raw objects for filtering
    return allPosts;
  }

  /**
   * Strategy C: DOM scraping fallback — parse article links from the archive page.
   * Only works when the user is on the /s/backpacking/archive page.
   */
  async function strategyC_DomScraping() {
    log('Strategy C: DOM scraping fallback...');

    if (!location.pathname.includes('/s/backpacking/archive')) {
      throw new Error('DOM scraping requires being on the /s/backpacking/archive page');
    }

    let previousCount = 0;
    let stableRounds = 0;

    // Keep clicking "Load More" or scrolling until no new articles appear
    for (let round = 0; round < 50; round++) {
      // Try clicking any "Load more" style button
      const buttons = document.querySelectorAll('button, a.button');
      for (const btn of buttons) {
        if (/load\s*more/i.test(btn.textContent)) {
          btn.click();
          log(`  Clicked "Load More" button (round ${round + 1})`);
          await sleep(2000);
          break;
        }
      }

      // Also scroll to bottom to trigger intersection observer
      window.scrollTo(0, document.body.scrollHeight);
      await sleep(1500);

      // Count current article links
      const links = getArticleLinksFromDom();
      log(`  Round ${round + 1}: Found ${links.length} article links`);

      if (links.length === previousCount) {
        stableRounds++;
        if (stableRounds >= 3) {
          log('  No new articles after 3 rounds — done.');
          break;
        }
      } else {
        stableRounds = 0;
        previousCount = links.length;
      }
    }

    const urls = getArticleLinksFromDom();
    if (urls.length === 0) throw new Error('No article links found via DOM scraping');

    log(`  DOM scraping found ${urls.length} articles.`);
    return urls;
  }

  /**
   * Extract unique article URLs from the current DOM.
   */
  function getArticleLinksFromDom() {
    const anchors = document.querySelectorAll('a[href*="/p/"]');
    const seen = new Set();
    const urls = [];

    for (const a of anchors) {
      const href = a.href;
      // Only include youngmoney.co article URLs
      if (!href.includes('youngmoney.co/p/')) continue;
      // Normalize: strip query params and hash
      const clean = href.split('?')[0].split('#')[0];
      if (!seen.has(clean)) {
        seen.add(clean);
        urls.push(clean);
      }
    }
    return urls;
  }

  /**
   * Master URL collection: tries Strategy A, then B, then C.
   */
  async function collectArticleUrls() {
    let urls = [];

    // Strategy A
    try {
      urls = await strategyA_ApiWithSection();
      if (urls.length > 0) {
        log(`Strategy A succeeded: ${urls.length} URLs`);
        return [...new Set(urls)];
      }
    } catch (e) {
      log(`Strategy A failed: ${e.message}`);
    }

    // Strategy B
    try {
      urls = await strategyB_ApiFilterClientSide();
      if (urls.length > 0) {
        log(`Strategy B succeeded: ${urls.length} URLs`);
        return [...new Set(urls)];
      }
    } catch (e) {
      log(`Strategy B failed: ${e.message}`);
    }

    // Strategy C
    try {
      urls = await strategyC_DomScraping();
      if (urls.length > 0) {
        log(`Strategy C succeeded: ${urls.length} URLs`);
        return [...new Set(urls)];
      }
    } catch (e) {
      log(`Strategy C failed: ${e.message}`);
    }

    throw new Error('All URL collection strategies failed. Are you on youngmoney.co?');
  }

  // ============================================================
  // Phase 2: Scrape individual articles
  // ============================================================

  function extractTitle(doc) {
    const selectors = [
      'h1.post-title',
      'h1[class*="post-title"]',
      'article h1',
      'h1'
    ];
    for (const sel of selectors) {
      const el = doc.querySelector(sel);
      if (el && el.textContent.trim()) return el.textContent.trim();
    }
    const ogTitle = doc.querySelector('meta[property="og:title"]');
    if (ogTitle) return ogTitle.getAttribute('content');
    const titleTag = doc.querySelector('title');
    if (titleTag) return titleTag.textContent.trim();
    return 'Unknown Title';
  }

  function extractBody(doc) {
    const selectors = [
      'div.body.markup',
      'div.available-content',
      'div.post-content',
      'div[class*="body"] div[class*="markup"]',
      'article div.body',
      'div.entry-content'
    ];
    for (const sel of selectors) {
      const el = doc.querySelector(sel);
      if (el && el.textContent.trim().length > 50) return el.textContent.trim();
    }
    // Broad fallback
    const article = doc.querySelector('article');
    if (article) return article.textContent.trim();
    return '';
  }

  async function scrapeArticle(url) {
    const html = await gmFetchHtml(url);
    const parser = new DOMParser();
    const doc = parser.parseFromString(html, 'text/html');

    const title = extractTitle(doc);
    const body = extractBody(doc);

    return { url, title, body };
  }

  // ============================================================
  // Main orchestration
  // ============================================================
  let isPaused = false;

  async function startScraping() {
    isPaused = false;
    let state = loadState();

    // If we have a previous incomplete run, offer to resume
    if (state.phase === 'scraping_articles' && state.currentIndex > 0) {
      log(`Resuming from article ${state.currentIndex + 1}/${state.articleUrls.length}`);
    } else if (state.phase === 'done') {
      log('Previous scrape is complete. Reset to start again.');
      updateStatusUI(state);
      return;
    } else {
      // Fresh start
      state = defaultState();
      state.phase = 'collecting_urls';
      state.startedAt = new Date().toISOString();
      saveState(state);

      log('Starting URL collection...');
      updateStatusUI(state);

      try {
        state.articleUrls = await collectArticleUrls();
      } catch (e) {
        log('FATAL: ' + e.message);
        state.phase = 'idle';
        saveState(state);
        updateStatusUI(state);
        return;
      }

      // Reverse so oldest (Pre-Travel) comes first
      state.articleUrls.reverse();
      state.urlsReversed = true;
      state.currentIndex = 0;
      state.phase = 'scraping_articles';
      saveState(state);

      log(`Collected ${state.articleUrls.length} URLs. Starting article scraping (oldest first)...`);
    }

    // Phase 2: scrape each article
    updateStatusUI(state);
    const total = state.articleUrls.length;

    for (let i = state.currentIndex; i < total; i++) {
      if (isPaused) {
        state.phase = 'paused';
        saveState(state);
        log('Paused.');
        updateStatusUI(state);
        return;
      }

      const url = state.articleUrls[i];
      log(`[${i + 1}/${total}] Scraping: ${url}`);
      updateProgressUI(i + 1, total);

      try {
        const article = await scrapeArticle(url);
        state.scrapedArticles.push(article);
        log(`  -> "${article.title}" (${article.body.length} chars)`);

        if (article.body.length < 50) {
          log('  -> WARNING: Body is very short — possible paywall or extraction issue');
        }
      } catch (e) {
        log(`  -> ERROR: ${e.message}`);
        state.errors.push({
          url,
          error: e.message,
          timestamp: new Date().toISOString()
        });
      }

      state.currentIndex = i + 1;
      saveState(state);

      if (i < total - 1) {
        const delay = randomDelay();
        await sleep(delay);
      }
    }

    state.phase = 'done';
    saveState(state);
    log(`Done! Scraped ${state.scrapedArticles.length} articles. ${state.errors.length} errors.`);
    updateStatusUI(state);
  }

  function pauseScraping() {
    isPaused = true;
    log('Pause requested — will stop after current article finishes.');
  }

  function doReset() {
    if (!confirm('Reset all scraped data? This cannot be undone.')) return;
    resetState();
    isPaused = false;
    logLines.length = 0;
    log('State reset.');
    updateStatusUI(defaultState());
    updateProgressUI(0, 0);
  }

  // ============================================================
  // Export
  // ============================================================
  function exportJson() {
    const state = loadState();
    if (state.scrapedArticles.length === 0) {
      log('Nothing to export yet.');
      return;
    }

    const output = {
      metadata: {
        source: `${BASE}/s/backpacking/archive?sort=new`,
        scrapedAt: new Date().toISOString(),
        totalArticles: state.scrapedArticles.length,
        errors: state.errors.length
      },
      articles: state.scrapedArticles.map((a, i) => ({
        index: i + 1,
        url: a.url,
        title: a.title,
        body: a.body
      }))
    };

    const blob = new Blob([JSON.stringify(output, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'youngmoney_backpacking_articles.json';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);

    log(`Exported ${output.articles.length} articles to JSON.`);
  }

  // ============================================================
  // UI: Floating control panel
  // ============================================================
  function createPanel() {
    const panel = document.createElement('div');
    panel.id = 'ym-scraper-panel';
    panel.innerHTML = `
      <style>
        #ym-scraper-panel * { box-sizing: border-box; }
        #ym-panel-wrap {
          position: fixed; bottom: 20px; right: 20px; width: 420px;
          background: #1a1a2e; color: #e0e0e0;
          border: 2px solid #16213e; border-radius: 10px;
          padding: 16px; z-index: 999999;
          font-family: 'Courier New', monospace; font-size: 13px;
          box-shadow: 0 4px 24px rgba(0,0,0,0.6);
        }
        #ym-panel-wrap h3 {
          margin: 0 0 10px 0; font-size: 15px; color: #e94560;
        }
        #ym-panel-wrap .ym-row { margin-bottom: 8px; }
        #ym-panel-wrap button {
          background: #16213e; color: #e0e0e0; border: 1px solid #0f3460;
          padding: 6px 14px; border-radius: 4px; cursor: pointer;
          font-family: inherit; font-size: 12px; margin-right: 6px;
        }
        #ym-panel-wrap button:hover { background: #0f3460; }
        #ym-panel-wrap button:disabled {
          opacity: 0.4; cursor: default;
        }
        #ym-panel-wrap button.ym-danger { border-color: #e94560; }
        #ym-panel-wrap button.ym-danger:hover { background: #e94560; color: #fff; }
        #ym-log {
          max-height: 200px; overflow-y: auto;
          background: #0f0f23; padding: 8px; border-radius: 6px;
          font-size: 11px; white-space: pre-wrap; line-height: 1.4;
          color: #9ca3af;
        }
        #ym-progress-bar {
          height: 6px; background: #16213e; border-radius: 3px;
          overflow: hidden; margin-top: 4px;
        }
        #ym-progress-fill {
          height: 100%; background: #e94560; width: 0%;
          transition: width 0.3s ease;
        }
        #ym-minimize-btn {
          position: absolute; top: 8px; right: 12px;
          background: none; border: none; color: #e0e0e0;
          font-size: 18px; cursor: pointer; padding: 0; margin: 0;
        }
      </style>
      <div id="ym-panel-wrap">
        <button id="ym-minimize-btn" title="Minimize">_</button>
        <h3>YM Backpacking Scraper</h3>
        <div class="ym-row" id="ym-status">Status: Idle</div>
        <div class="ym-row" id="ym-progress-text"></div>
        <div id="ym-progress-bar"><div id="ym-progress-fill"></div></div>
        <div class="ym-row" style="margin-top:10px;">
          <button id="ym-start-btn">Start</button>
          <button id="ym-pause-btn" disabled>Pause</button>
          <button id="ym-export-btn">Export JSON</button>
          <button id="ym-reset-btn" class="ym-danger">Reset</button>
        </div>
        <pre id="ym-log"></pre>
      </div>
    `;
    document.body.appendChild(panel);

    // Minimize/expand toggle
    let minimized = false;
    document.getElementById('ym-minimize-btn').addEventListener('click', () => {
      const wrap = document.getElementById('ym-panel-wrap');
      minimized = !minimized;
      if (minimized) {
        wrap.style.height = '42px';
        wrap.style.overflow = 'hidden';
        document.getElementById('ym-minimize-btn').textContent = '+';
      } else {
        wrap.style.height = 'auto';
        wrap.style.overflow = 'visible';
        document.getElementById('ym-minimize-btn').textContent = '_';
      }
    });

    // Button handlers
    document.getElementById('ym-start-btn').addEventListener('click', () => {
      document.getElementById('ym-start-btn').disabled = true;
      document.getElementById('ym-pause-btn').disabled = false;
      startScraping().finally(() => {
        document.getElementById('ym-start-btn').disabled = false;
        document.getElementById('ym-pause-btn').disabled = true;
      });
    });

    document.getElementById('ym-pause-btn').addEventListener('click', () => {
      pauseScraping();
      document.getElementById('ym-pause-btn').disabled = true;
    });

    document.getElementById('ym-export-btn').addEventListener('click', exportJson);
    document.getElementById('ym-reset-btn').addEventListener('click', () => {
      doReset();
      document.getElementById('ym-start-btn').disabled = false;
      document.getElementById('ym-pause-btn').disabled = true;
    });

    // Initialize display with current state
    const state = loadState();
    updateStatusUI(state);
    if (state.phase === 'scraping_articles' || state.phase === 'paused') {
      updateProgressUI(state.currentIndex, state.articleUrls.length);
    }
    if (state.phase === 'done') {
      updateProgressUI(state.scrapedArticles.length, state.scrapedArticles.length);
    }
  }

  function updateStatusUI(state) {
    const el = document.getElementById('ym-status');
    if (!el) return;

    const phaseLabels = {
      idle: 'Idle — click Start to begin',
      collecting_urls: 'Collecting article URLs...',
      scraping_articles: 'Scraping articles...',
      paused: `Paused at ${state.currentIndex}/${state.articleUrls.length} — click Start to resume`,
      done: `Done! ${state.scrapedArticles.length} articles scraped. Click Export JSON to download.`
    };
    el.textContent = 'Status: ' + (phaseLabels[state.phase] || state.phase);

    // Enable/disable export button based on data availability
    const exportBtn = document.getElementById('ym-export-btn');
    if (exportBtn) {
      exportBtn.disabled = state.scrapedArticles.length === 0;
    }
  }

  function updateProgressUI(current, total) {
    const textEl = document.getElementById('ym-progress-text');
    const fillEl = document.getElementById('ym-progress-fill');
    if (textEl) {
      textEl.textContent = total > 0 ? `Progress: ${current} / ${total} articles` : '';
    }
    if (fillEl) {
      fillEl.style.width = total > 0 ? `${Math.round((current / total) * 100)}%` : '0%';
    }
  }

  // ============================================================
  // Tampermonkey menu commands (accessible from extension icon)
  // ============================================================
  GM_registerMenuCommand('Export scraped data', exportJson);
  GM_registerMenuCommand('Reset scraper state', doReset);

  // ============================================================
  // Initialize
  // ============================================================
  createPanel();
  log('Young Money Backpacking Scraper loaded.');

  const state = loadState();
  if (state.phase === 'paused') {
    log(`Previous run paused at article ${state.currentIndex}/${state.articleUrls.length}. Click Start to resume.`);
  } else if (state.phase === 'done') {
    log(`Previous run complete: ${state.scrapedArticles.length} articles. Export or Reset.`);
  } else if (state.phase === 'scraping_articles' && state.currentIndex > 0) {
    log(`Previous run interrupted at article ${state.currentIndex}/${state.articleUrls.length}. Click Start to resume.`);
  }

})();

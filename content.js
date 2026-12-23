// Cache configuration
const CACHE_PREFIX = 'justnews_cache_';
const CACHE_TTL_DAYS = 1; // Cache expires after 1 day
const MAX_CACHE_ENTRIES = 500; // Limit cache size to prevent storage bloat
const CACHE_VERSION = 'v2'; // Increment to invalidate old cache format
const MAX_CACHE_ENTRY_SIZE = 3000; // Max bytes per cache entry

const DEFAULT_PROVIDER = 'gemini';
const DEFAULT_MODEL = 'gemini-3.5-flash-lite';
const MAX_CONCURRENT_REQUESTS = 4;
// Gemini's free tier allows 15 requests and 250K input tokens per minute, and 500 requests per day.
// Batching keeps the request count low, and the article length cap keeps full batches within the token limit.
const GEMINI_BATCH_SIZE = 5; // Headlines per request
const MAX_ARTICLE_LENGTH = 6000; // Characters sent per article
const MIN_ARTICLE_LENGTH = 250; // Shorter text is usually a news flash, an ad or a login message, not a full article
const MIN_PAID_ARTICLE_LENGTH = 1200; // Less than this from a paid article is only its preview
const ARTICLE_TIMEOUT_MS = 10 * 1000;
const MAX_RATE_LIMIT_WAIT_MS = 65 * 1000; // Google's per-minute limits clear within this time
const OVERLOAD_RETRY_DELAYS_MS = [1500, 4000];
const OVERLOAD_AUTO_RETRY_SECONDS = 30;
const NO_SUMMARY = 'Summary not available';

let premium = false; // Track premium status
let isInitialized = false;
let articleSummaries = new Map(); // Cache for article summaries
let ipu = false;
let autoReplaceHeadlines = false; // Default: disabled
let lastScrollY = 0;
let scrollProcessingTimeout = null;
const headlinesInProgress = new WeakSet(); // Keeps overlapping runs from paying twice for the same headline
let outstandingSlots = null; // Daily slots reserved by this page that haven't produced a headline yet
let rateLimitedUntil = 0;
let autoRetryTimeout = null;
const RATE_LIMIT_COOLDOWN_MS = 20 * 1000;
const DAILY_RATE_LIMIT_COOLDOWN_MS = 60 * 60 * 1000;

// ============= CACHE UTILITIES =============

function generateCacheKey(url, headline, apiOptions = {}) {
  const normalizedUrl = url.split('?')[0].split('#')[0];
  const headlineHash = simpleHash(headline.trim().toLowerCase());
  
  const settingsString = JSON.stringify({
    mode: apiOptions.mode || 'robot',
    customPrompt: apiOptions.customPrompt || '',
    systemPrompt: apiOptions.systemPrompt || '',
    preferedLang: apiOptions.preferedLang || 'english'
  });
  const settingsHash = simpleHash(settingsString);
  
  return `${CACHE_PREFIX}${CACHE_VERSION}_${normalizedUrl}_${headlineHash}_${settingsHash}`;
}

function simpleHash(str) {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash = hash & hash;
  }
  return Math.abs(hash).toString(36);
}

async function getCachedHeadline(url, originalHeadline, apiOptions = {}) {
  try {
    const cacheKey = generateCacheKey(url, originalHeadline, apiOptions);
    const result = await chrome.storage.local.get(cacheKey);
    
    if (!result[cacheKey]) {
      return null;
    }
    
    const cached = result[cacheKey];
    const now = Date.now();
    const age = now - cached.timestamp;
    const maxAge = CACHE_TTL_DAYS * 24 * 60 * 60 * 1000;
    
    if (age > maxAge) {
      await chrome.storage.local.remove(cacheKey);
      return null;
    }
    
    return cached;
  } catch (error) {
    console.error('Error reading cache:', error);
    return null;
  }
}

async function setCachedHeadline(url, originalHeadline, newHeadline, summary, apiOptions = {}) {
  try {
    const cacheKey = generateCacheKey(url, originalHeadline, apiOptions);
    const cacheData = {
      url,
      originalHeadline,
      newHeadline,
      summary,
      timestamp: Date.now(),
      version: CACHE_VERSION
    };
    
    const approximateSize = JSON.stringify(cacheData).length;
    if (approximateSize > MAX_CACHE_ENTRY_SIZE) {
      return;
    }
    
    await chrome.storage.local.set({ [cacheKey]: cacheData });
    await cleanupCacheIfNeeded();
  } catch (error) {
    console.error('Error writing cache:', error);
  }
}

async function cleanupCacheIfNeeded() {
  try {
    const allData = await chrome.storage.local.get(null);
    const cacheKeys = Object.keys(allData).filter(key => key.startsWith(CACHE_PREFIX));
    
    if (cacheKeys.length < MAX_CACHE_ENTRIES) {
      return;
    }
    
    const now = Date.now();
    const maxAge = CACHE_TTL_DAYS * 24 * 60 * 60 * 1000;
    const entriesToRemove = [];
    const validEntries = [];
    
    for (const key of cacheKeys) {
      const entry = allData[key];
      if (!entry || !entry.timestamp) {
        entriesToRemove.push(key);
        continue;
      }
      
      const age = now - entry.timestamp;
      if (age > maxAge || entry.version !== CACHE_VERSION) {
        entriesToRemove.push(key);
      } else {
        validEntries.push({ key, timestamp: entry.timestamp });
      }
    }
    
    if (validEntries.length > MAX_CACHE_ENTRIES) {
      validEntries.sort((a, b) => a.timestamp - b.timestamp);
      const toRemove = validEntries.length - MAX_CACHE_ENTRIES;
      for (let i = 0; i < toRemove; i++) {
        entriesToRemove.push(validEntries[i].key);
      }
    }
    
    if (entriesToRemove.length > 0) {
      await chrome.storage.local.remove(entriesToRemove);
    }
  } catch (error) {
    console.error('Error during cache cleanup:', error);
  }
}

// ============= END CACHE UTILITIES =============

// What the page says it is in its structured data. Only looks at the page's own entries, because section pages
// often describe each of the articles they link to as well.
function readPageTypes() {
  const articles = new Set();
  let isListing = false;
  const visit = (value) => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (!value || typeof value !== 'object') return;
    const types = [].concat(value['@type'] || []).map(String);
    if (types.some(type => /^(CollectionPage|SearchResultsPage|ItemList)$/.test(type))) {
      isListing = true;
      return;
    }
    if (types.some(type => /(Article|BlogPosting)$/.test(type))) articles.add(String(value.headline || value.url || ''));
    visit(value['@graph']);
    visit(value.mainEntity);
  };
  document.querySelectorAll('script[type="application/ld+json"]').forEach(script => {
    try {
      visit(JSON.parse(script.textContent));
    } catch (error) {
      // Some sites publish invalid JSON, but the first type in it is still the page's own
      visit({ '@type': script.textContent.match(/"@type"\s*:\s*"(\w+)"/)?.[1] });
    }
  });
  return { isListing, isSingleArticle: articles.size === 1 };
}

// An article has several paragraphs in a row below its title, while the teasers of a section page are each in their own card
function hasParagraphsInARow(title) {
  const textByParent = new Map();
  for (const block of document.querySelectorAll('p, div')) {
    if (!(title.compareDocumentPosition(block) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
    if (block.querySelector('p, div, h1, h2, h3, h4, ul')) continue;
    if (block.closest('a, nav, header, footer, aside, form, button, [role="dialog"]') || block.querySelector('a[href] img')) continue;
    const length = block.textContent.trim().length;
    if (length < 50 || !isShown(block)) continue;
    const row = textByParent.get(block.parentElement) || { count: 0, length: 0 };
    row.count++;
    row.length += length;
    if (row.count >= 3 && row.length >= 500) return true;
    textByParent.set(block.parentElement, row);
  }
  return false;
}

// Detect if we're on an article page, and not on a homepage or a section page that lists articles
function isArticlePage() {
  const path = window.location.pathname;
  if (path === '/' || path === '' || path === '/index.html') return false;

  const { isListing, isSingleArticle } = readPageTypes();
  if (isSingleArticle !== isListing) return isSingleArticle;

  // No clear answer, so check the content. The og:type tag isn't enough, some sites use "article" for section pages too
  const title = Array.from(document.querySelectorAll('h1')).find(h1 => h1.textContent.trim() && isShown(h1));
  if (!title || title.closest('a') || title.querySelector('a') || countWords(title.textContent) < 3) return false;

  const isDatedArticle = document.querySelector('meta[property="og:type"]')?.content === 'article'
    && !!document.querySelector('meta[property="article:published_time"]');
  return isDatedArticle || hasParagraphsInARow(title);
}

// Extract article headline from article page
function extractArticleHeadline() {
  // Any visible h1 counts, even a very short one
  const selectors = [
    'h1[itemprop="headline"]',
    'h1.article-title',
    'h1.entry-title',
    'h1.post-title',
    'article h1',
    '[role="article"] h1',
    '.article-header h1',
    '.post-header h1',
    'h1',
  ];
  
  for (const selector of selectors) {
    const element = document.querySelector(selector);
    const headline = element && findHeadline(element, 1);
    if (headline) return headline;
  }
  
  return null;
}

// ============= FINDING HEADLINES =============

const NOT_HEADLINE_TEXT = 'button, [role="button"], time, script, style, noscript, svg, figcaption, [class*="vjs-"]';
const NOT_HEADLINE_AREA = 'nav, footer, [role="navigation"], [role="menu"], [role="menubar"], [role="dialog"], [role="contentinfo"]';
const NOT_ARTICLE_PATH = /\/(log-?in|log-?out|sign-?in|sign-?up|connexion|register|subscribe|subscriptions?|account|privacy[^/]*|terms[^/]*|preferences|authors?|writers?|tags?)(\/|\.|$)/i;
const SUPPORTED_HOSTS = chrome.runtime.getManifest().content_scripts[0].matches
  .map(pattern => pattern.replace(/^https:\/\/(\*\.)?/, '').replace(/\/.*$/, ''));

function countWords(text) {
  return text.split(/\s+/).filter(Boolean).length;
}

function isArticleLink(link) {
  let url;
  try {
    url = new URL(link.href);
  } catch (error) {
    return false;
  }
  if (!/^https?:$/.test(url.protocol)) return false;

  const isHomepage = url.pathname === '/' && !url.search;
  const isCurrentPage = url.origin === location.origin && url.pathname === location.pathname && url.search === location.search;
  if (isHomepage || isCurrentPage || NOT_ARTICLE_PATH.test(url.pathname)) return false;

  // Other sites are mostly ads, and their articles can't be loaded anyway
  if (!SUPPORTED_HOSTS.some(host => url.hostname === host || url.hostname.endsWith('.' + host))) return false;

  return !link.closest(NOT_HEADLINE_AREA);
}

function isShown(element) {
  return element.checkVisibility
    ? element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
    : element.getClientRects().length > 0 && getComputedStyle(element).visibility !== 'hidden';
}

function isInViewport(textNode) {
  const range = document.createRange();
  range.selectNodeContents(textNode);
  const rect = range.getBoundingClientRect();
  return rect.width > 2 && rect.height > 2
    && rect.bottom > 0 && rect.top < window.innerHeight
    && rect.right > 0 && rect.left < window.innerWidth;
}

// A link often holds a label, a time, a headline, a subtitle and an author. Splits its text into those parts
// by position and style, and returns the part that looks like the headline, or null if there isn't one.
function findHeadline(root, minWords = 4) {
  const parts = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode())) {
    const parent = node.parentElement;
    if (!node.data.trim()) continue;
    const excluded = parent.closest(NOT_HEADLINE_TEXT);
    if (excluded && excluded !== root && root.contains(excluded)) continue;
    if (!isShown(parent)) continue;

    let container = parent;
    while (container !== root && ['inline', 'contents'].includes(getComputedStyle(container).display)) {
      container = container.parentElement;
    }

    const style = getComputedStyle(parent);
    let part = parts.find(p => p.container === container && p.fontSize === parseFloat(style.fontSize) && p.color === style.color);
    if (!part) {
      const heading = parent.closest('h1, h2, h3, h4, h5, h6');
      const fontSize = parseFloat(style.fontSize);
      part = {
        root,
        container,
        fontSize,
        color: style.color,
        score: fontSize + (heading ? 2 : 0) + (parseInt(style.fontWeight, 10) >= 600 ? 1 : 0),
        nodes: [],
        text: ''
      };
      parts.push(part);
    }
    part.nodes.push(node);
    part.text += (node.previousSibling?.nodeName === 'BR' ? ' ' : '') + node.data;
  }

  parts.forEach(part => { part.text = part.text.replace(/\s+/g, ' ').trim(); });
  const topScore = Math.max(...parts.map(part => part.score));
  // Parts that are clearly less prominent than the top one are subtitles or authors, not the headline
  return parts
    .filter(part => part.score >= topScore - 1.5 && countWords(part.text) >= minWords)
    .sort((a, b) => b.score - a.score || b.text.length - a.text.length)[0] || null;
}

// Headlines currently on screen, most prominent first. The same headline may appear in several links.
function findVisibleHeadlines(isArticle) {
  const byText = new Map();
  document.querySelectorAll('a[href]').forEach(link => {
    // An empty link inside a heading makes the whole heading clickable
    const root = link.textContent.trim() ? link : link.closest('h1, h2, h3, h4, h5, h6');
    if (!root || root.textContent.includes('~') || countWords(root.textContent) < 4) return;
    if (!isArticleLink(link)) return;
    if (isArticle && isInsideArticleParagraph(link)) return;

    const headline = findHeadline(root);
    if (!headline || !headline.nodes.some(isInViewport)) return;

    const existing = byText.get(headline.text);
    if (existing) {
      if (!existing.headlines.some(({ nodes }) => nodes[0] === headline.nodes[0])) existing.headlines.push(headline);
    } else {
      byText.set(headline.text, { root: headline.root, headlines: [headline], sourceHeadline: headline.text, articleUrl: link.href });
    }
  });
  return [...byText.values()].sort((a, b) => b.headlines[0].fontSize - a.headlines[0].fontSize);
}

// ============= SOCIAL MEDIA POSTS =============

// X is replacing its site with a new version, and users may get either of them
const SOCIAL_SITES = {
  'x.com': {
    post: 'article',
    text: '[data-testid="tweetText"], [dir="auto"][lang]:not(button)',
    link: 'a[href^="http"]',
    privatePages: /^\/(messages|i\/chat)/
  },
  'facebook.com': {
    post: '[aria-posinset], [role="article"]',
    text: '[data-ad-rendering-role="story_message"], [data-ad-preview="message"], [data-ad-comet-preview="message"]',
    link: 'a[href*="l.facebook.com/l.php"]',
    privatePages: /^\/messages/
  }
};
const SOCIAL_SITE = SOCIAL_SITES[location.hostname.replace(/^(www|web|m)\./, '')] || null;
const IS_SOCIAL_PAGE = !!SOCIAL_SITE || /(^|\.)(x|facebook)\.com$/.test(location.hostname);
// Posts mostly show a short link like bbc.in, and the extension may only open the ones in its manifest
const READABLE_HOSTS = [...SUPPORTED_HOSTS, ...chrome.runtime.getManifest().permissions
  .filter(permission => permission.startsWith('https://'))
  .map(pattern => pattern.replace(/^https:\/\/(\*\.)?/, '').replace(/\/.*$/, ''))
  .filter(host => host !== 't.co')];
const socialResults = new Map(); // These sites remove posts while scrolling, so results are kept to show them again

function cleanText(element) {
  return (element?.innerText || '').replace(/\s+/g, ' ').trim();
}

function isBefore(a, b) {
  return !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
}

// Facebook wraps outgoing links in its own redirect
function getLinkTarget(link) {
  const url = new URL(link.href);
  return url.pathname === '/l.php' ? url.searchParams.get('u') || link.href : link.href;
}

// The visible site name is checked too, because X hides the real address behind its own short link
function findArticleUrl(links) {
  const targets = [...new Set(links.map(getLinkTarget))];
  return targets.find(target => {
    const shown = links.filter(link => getLinkTarget(link) === target)
      .map(link => `${link.getAttribute('aria-label') || ''} ${link.innerText}`)
      .concat(new URL(target).hostname).join(' ').toLowerCase();
    const domains = shown.match(/[a-z0-9-]+(\.[a-z0-9-]+)+/g) || [];
    return domains.some(domain => READABLE_HOSTS.some(host => domain === host || domain.endsWith('.' + host)));
  }) || null;
}

// The button that opens the rest of a long post, or null if the whole post is already shown
function findMoreButton(post, textElement) {
  const oldXButton = post.querySelector('button[data-testid="tweet-text-show-more-link"]');
  if (oldXButton) return oldXButton;
  const button = Array.from(textElement.querySelectorAll('button, [role="button"]')).pop();
  const text = cleanText(textElement);
  const label = cleanText(button);
  if (!label || !text.endsWith(label)) return null;
  // On Facebook the same place later has a "See less" button
  return button.tagName === 'BUTTON' || /(…|\.\.\.)$/.test(text.slice(0, -label.length).trim()) ? button : null;
}

function readPostText(textElement) {
  const text = cleanText(textElement);
  const label = cleanText(Array.from(textElement.querySelectorAll('button, [role="button"]')).pop());
  return label && text.endsWith(label) ? text.slice(0, -label.length).trim() : text;
}

// Facebook doesn't mark the text of every kind of post, for example short text on a colored background
function findUnmarkedText(post) {
  const author = post.querySelector('[data-ad-rendering-role="profile_name"]');
  if (!author) return null;
  return Array.from(post.querySelectorAll('[dir="auto"]')).filter(element => (
    isBefore(author, element) && !author.contains(element)
    && !element.querySelector('[dir="auto"]')
    && !element.closest('a, button, [role="button"], [role="toolbar"], h2, h3, h4, form, [data-ad-rendering-role="title"], [data-ad-rendering-role="meta"]')
    && element.closest(SOCIAL_SITE.post) === post
    && isShown(element) && parseFloat(getComputedStyle(element).fontSize) >= 15
    && /\p{L}{2}/u.test(element.innerText)
  ))[0] || null;
}

function findPostElements() {
  const { post, text } = SOCIAL_SITE;
  // A post that is opened in a dialog covers the feed behind it
  const dialog = Array.from(document.querySelectorAll('[role="dialog"]')).find(d => d.querySelector(text) && isShown(d));
  const scope = dialog || document;
  // Quoted posts and comments are inside the post they belong to
  const posts = Array.from(scope.querySelectorAll(post)).filter(element => !element.parentElement.closest(post));

  // A post on a page of its own has no element that marks it, so take the largest one that holds only its text
  const texts = Array.from(scope.querySelectorAll(text)).filter(element => !element.closest(post));
  if (location.hostname.endsWith('facebook.com')) {
    texts.filter(element => !texts.some(other => other !== element && other.contains(element))).forEach(element => {
      let root = element.parentElement;
      while (root.parentElement && !root.parentElement.matches('[role="dialog"], [role="main"], body')
        && !texts.some(other => !root.contains(other) && root.parentElement.contains(other))) root = root.parentElement;
      posts.push(root);
    });
  }
  return posts;
}

// Every post on screen and right below it, from top to bottom
function findSocialPosts() {
  if (!SOCIAL_SITE || SOCIAL_SITE.privatePages.test(location.pathname)) return [];
  const { post: postSelector, text, link } = SOCIAL_SITE;
  const items = [];

  findPostElements().forEach(post => {
    const rect = post.getBoundingClientRect();
    if (rect.height < 2 || rect.bottom <= 0 || rect.top >= window.innerHeight * 2) return;
    if (post.querySelector('.just-news-post-box')) return;

    const isMarked = post.matches(postSelector);
    const isOwn = element => !isMarked || element.closest(postSelector) === post;
    const texts = Array.from(post.querySelectorAll(text)).filter((element, i, all) => !all.some(other => other !== element && other.contains(element)));
    const isQuote = element => !isOwn(element) || !!element.closest('[role="link"]');
    const textElement = texts.find(element => !isQuote(element)) || (isMarked && !texts.length ? findUnmarkedText(post) : null);
    const links = Array.from(post.querySelectorAll(link)).filter(l => (
      isOwn(l) && isShown(l) && !/(^|\.)(x|twitter)\.com$/.test(new URL(l.href).hostname)
      && (isMarked || !textElement || textElement.contains(l) || isBefore(textElement, l))
    ));

    // Without words of its own, the box goes above the whole quoted post and not inside it
    const quotes = Array.from(post.querySelectorAll(`${postSelector}, [role="link"]`)).filter(element => element.contains(texts[0]));
    const boxTarget = textElement || quotes[0] || texts[0] || links[0];
    const postText = textElement ? readPostText(textElement) : '';
    const sourceHeadline = [postText, readPreview(links, textElement), ...texts.filter(t => t !== textElement).map(cleanText)]
      .find(t => /\p{L}{2}/u.test(t.replace(/https?:\/\/\S+/g, '')));
    if (!boxTarget || !sourceHeadline) return; // Only a photo or a video

    const permalink = Array.from(post.querySelectorAll('a[href*="/status/"]')).find(isOwn)?.href.match(/^.*?\/status\/\d+/)?.[0];
    items.push({
      root: post,
      headlines: [],
      boxTarget,
      isPost: true,
      sourceHeadline: sourceHeadline.slice(0, 200),
      articleUrl: permalink || location.origin,
      top: rect.top,
      loadContent: () => readPost({ post, textElement, texts, links, link })
    });
  });
  // Posts that are already on screen come before the ones below it
  return items.sort((a, b) => a.top - b.top);
}

// What the post shows about its link: the article's own headline, and sometimes a description
function readPreview(links, textElement) {
  const lines = links.filter(link => !textElement?.contains(link)).flatMap(link => [
    ...link.innerText.split('\n'),
    link.getAttribute('aria-label') || ''
  ]).map(line => line.replace(/\s+/g, ' ').trim());
  return [...new Set(lines)].filter(line => countWords(line) >= 3).join('. ').slice(0, 600);
}

// Everything there is to know about a post: its full text, the post it quotes and the article it links to
async function readPost({ post, textElement, texts, links, link }) {
  const moreButton = textElement && findMoreButton(post, textElement);
  if (moreButton) {
    const shownLength = readPostText(textElement).length;
    moreButton.click();
    for (let i = 0; i < 15 && moreButton.isConnected && readPostText(textElement).length <= shownLength + 5; i++) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }

  const text = textElement ? readPostText(textElement) : '';
  const preview = readPreview(links, textElement);
  const parts = [text && `The post: ${text}`, preview && `Preview of the article it links to: ${preview}`];
  texts.filter(t => t !== textElement).forEach(quote => parts.push(`Another post that it quotes: ${readPostText(quote).slice(0, 1500)}`));

  // Opening the rest of a post often reveals the link to the article
  const allLinks = [...links, ...(textElement ? Array.from(textElement.querySelectorAll(link)) : [])];
  const articleUrl = findArticleUrl(allLinks);
  const article = articleUrl ? dropUnrelatedText(await fetchContent(articleUrl), `${text} ${preview}`) : null;
  if (article?.text) {
    parts.push(`The article it links to${article.isFull ? '' : ' (only its beginning)'}: ${article.text}`);
  } else if (allLinks.length > 0) {
    parts.push('(The page it links to could not be read. Do not guess what it says.)');
  }
  return { text: parts.filter(Boolean).join('\n').slice(0, MAX_ARTICLE_LENGTH), isFull: true };
}

function getSocialKey({ articleUrl, sourceHeadline }) {
  // On X the address is enough, and the text may change when the post is opened
  return articleUrl.includes('/status/') ? articleUrl : sourceHeadline;
}

// People's own words are never changed, so what we have to say about a post goes in a box above it
function showPostBox({ root, boxTarget }, headline, summary) {
  if (!boxTarget.isConnected || root.querySelector('.just-news-post-box')) return;
  const box = document.createElement('div');
  box.className = 'just-news-post-box';
  box.dir = 'auto';
  box.style.cssText = `margin: 6px ${location.hostname.endsWith('facebook.com') ? '12px' : '0'} 10px; padding: 8px 12px; border-inline-start: 3px solid #4285F4; border-radius: 6px; background: rgba(66, 133, 244, 0.1); color: inherit; font-size: 15px; line-height: 1.4; white-space: normal; cursor: text;`;
  const title = document.createElement('div');
  title.style.fontWeight = '700';
  title.textContent = headline;
  box.appendChild(title);
  if (summary && summary !== NO_SUMMARY && summary !== 'Summary unavailable') {
    const text = document.createElement('div');
    text.style.marginTop = '4px';
    text.textContent = summary;
    box.appendChild(text);
  }
  box.addEventListener('click', event => event.stopPropagation());
  boxTarget.parentElement.insertBefore(box, boxTarget);
}

function showResult(item, newHeadline, summary, fromCache) {
  item.headlines.forEach(headline => {
    typeHeadline(headline, `~${newHeadline}`, fromCache);
    const link = headline.root.closest('a[href]') || headline.root.querySelector('a[href]');
    if (link) articleSummaries.set(getSummaryKey(link.href), summary);
  });
  if (!item.isPost) return;
  showPostBox(item, `~${newHeadline}`, summary);
  socialResults.set(getSocialKey(item), { newHeadline, summary });
}

// The site may redraw a post at any time, which removes its box
function keepSocialResultsVisible() {
  let timeout = null;
  new MutationObserver(() => {
    if (timeout || socialResults.size === 0) return;
    timeout = setTimeout(() => {
      timeout = null;
      findSocialPosts().forEach(item => {
        const result = socialResults.get(getSocialKey(item));
        if (result && !headlinesInProgress.has(item.root)) showResult(item, result.newHeadline, result.summary, true);
      });
    }, 300);
  }).observe(document.documentElement, { childList: true, subtree: true });
}

// ============= READING ARTICLES =============

const ARTICLE_BODY_SELECTORS = [
  '.article-body',
  '.ArticleBodyComponent',
  '#ArticleBodyComponent',
  '.art_body',
  '.public-DraftEditor-content',
  '[data-testid="article-body"]',
  '[itemprop="articleBody"]',
  '.caas-body',
  'article .content',
  '.article-content',
  '.post-content',
  '.entry-content',
  '.story-body',
  'article',
  '[role="article"]',
  'main',
];

const NOT_ARTICLE_CONTENT = [
  'script', 'style', 'noscript', 'nav', 'header', 'footer', 'aside', 'button',
  '.nav', '.header', '.footer', '.sidebar', '.advertisement', '.ad', '.promo',
  '.comments', '.related-articles',
  '[class*="taboola"]', '[id*="taboola"]',
  '[class*="outbrain"]', '[id*="outbrain"]',
  '.social-share', '.share-bar',
  '.newsletter', '.subscription',
  '.just-news-summary-panel',
].join(', ');

function joinText(elements) {
  const texts = [];
  elements.forEach(element => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) texts.push(node.data);
  });
  return texts.join(' ').replace(/\s+/g, ' ').trim();
}

// Many sites publish the full text for search engines as JSON-LD. For paid articles that text isn't meant
// for readers without a subscription, so it's ignored and only what the page itself shows is used.
function readStructuredData(doc) {
  let articleBody = '';
  let isPaid = false;
  const visit = (value) => {
    if (!value || typeof value !== 'object') return;
    if (/^false$/i.test(String(value.isAccessibleForFree))) isPaid = true;
    if (typeof value.articleBody === 'string' && value.articleBody.length > articleBody.length) articleBody = value.articleBody;
    Object.values(value).forEach(visit);
  };
  doc.querySelectorAll('script[type="application/ld+json"]').forEach(script => {
    try {
      visit(JSON.parse(script.textContent));
    } catch (error) {
      // Some sites publish invalid JSON
      if (/"isAccessibleForFree"\s*:\s*"?false/i.test(script.textContent)) isPaid = true;
    }
  });
  return {
    isPaid,
    structured: articleBody && !isPaid ? joinText([new DOMParser().parseFromString(articleBody, 'text/html').body]) : ''
  };
}

function getArticleDescription(doc) {
  const meta = doc.querySelector('meta[property="og:description"], meta[name="description"]');
  return (meta?.content || '').replace(/\s+/g, ' ').trim();
}

// Returns the article text, or whatever little there is when the page has no readable article.
// isFull is false if the text is missing or may be only a preview, a news flash or an unrelated message.
function extractArticle(doc, maxLength) {
  const { isPaid, structured } = readStructuredData(doc);
  const body = extractArticleText(doc, structured, maxLength);
  // The site's own description says what the page is mainly about, which isn't always clear from the text (live pages)
  const description = getArticleDescription(doc);
  const text = (body.includes(description) ? body : `${description} ${body}`).trim().slice(0, maxLength);
  return { text, isFull: body.length >= (isPaid ? MIN_PAID_ARTICLE_LENGTH : MIN_ARTICLE_LENGTH) };
}

function extractArticleText(doc, structured, maxLength) {
  // The current page may have switched to another article without updating its structured data, so check that last
  const isLivePage = doc === document;
  if (!isLivePage && structured.length >= MIN_ARTICLE_LENGTH) return structured.slice(0, maxLength);

  const body = doc.body.cloneNode(true);
  body.querySelectorAll(NOT_ARTICLE_CONTENT).forEach(element => element.remove());

  let best = '';
  for (const selector of ARTICLE_BODY_SELECTORS) {
    const texts = Array.from(body.querySelectorAll(selector))
      .filter(container => !container.parentElement.closest(selector))
      .map(container => {
        const paragraphs = joinText(container.querySelectorAll('p'));
        return paragraphs.length >= MIN_ARTICLE_LENGTH ? paragraphs : joinText([container]);
      });
    // Live pages have a container for each post, while short ones are usually links to other articles
    const text = texts.filter(t => t.length >= MIN_ARTICLE_LENGTH).join(' ');
    if (text) return text.slice(0, maxLength);
    best = [best, ...texts].reduce((a, b) => b.length > a.length ? b : a);
  }

  const paragraphs = joinText(body.querySelectorAll('p'));
  if (paragraphs.length >= MIN_ARTICLE_LENGTH) return paragraphs.slice(0, maxLength);
  if (structured.length >= MIN_ARTICLE_LENGTH) return structured.slice(0, maxLength);
  return (paragraphs.length > best.length ? paragraphs : best).slice(0, maxLength);
}

// Helper function to check if a headline is inside article paragraph content
function isInsideArticleParagraph(headline) {
  let element = headline;
  if (element.tagName === 'P') return true;
  
  let parent = element.parentElement;
  while (parent && parent !== document.body) {
    if (parent.tagName === 'P') return true;
    parent = parent.parentElement;
  }
  
  return false;
}

// Function to initialize premium status - only called once during startup
async function initializePremiumStatus() {
  try {
    const response = await chrome.runtime.sendMessage({ action: 'checkPremium' });
    ipu = response.ipb;
  } catch (error) {
    ipu = false;
  }
}

// Sync function to check premium status - uses cached value
function ipb() {
  return ipu;
}

// Free users reserve daily slots before each AI call, so parallel calls can't exceed the limit.
// Fewer slots than requested may be granted when the limit is close.
async function reserveDailySlots(count) {
  if (ipb()) return { granted: count };
  const slots = await chrome.runtime.sendMessage({ action: 'reserveDailySlots', count });
  if (!slots || slots.error) {
    throw new Error('Error checking daily limit');
  }
  const outstanding = outstandingSlots?.day === slots.day ? outstandingSlots.count : 0;
  outstandingSlots = { day: slots.day, count: outstanding + slots.granted };
  return slots;
}

// A reserved slot produced a headline, so it can't be given back anymore
function useDailySlot() {
  if (outstandingSlots) outstandingSlots.count--;
}

// Give back slots that didn't end up producing a headline
async function releaseDailySlots(slots, count) {
  const refund = slots?.day && slots.day === outstandingSlots?.day ? Math.min(count, outstandingSlots.count) : 0;
  if (refund <= 0) return;
  outstandingSlots.count -= refund;
  try {
    await chrome.runtime.sendMessage({ action: 'releaseDailySlots', day: slots.day, count: refund });
  } catch (error) {}
}

// Users can't choose a model, but settings saved by older versions may still hold an outdated Gemini one
function getModel(settings) {
  const provider = settings.apiProvider || DEFAULT_PROVIDER;
  return provider === 'gemini' ? DEFAULT_MODEL : (settings.model || DEFAULT_MODEL);
}

// Waiting here for a turn is what keeps us below Gemini's per-minute limit
async function waitForRequestTurn(apiProvider) {
  if (apiProvider !== 'gemini') return;
  const deadline = Date.now() + MAX_RATE_LIMIT_WAIT_MS;
  while (true) {
    const turn = await chrome.runtime.sendMessage({ action: 'reserveGeminiRequest' });
    if (!turn || turn.error) {
      throw new Error('Error checking rate limit');
    }
    if (!turn.waitMs) return;
    if (Date.now() + turn.waitMs > deadline) {
      throw new Error(`Rate limit. Try again in ${Math.ceil(turn.waitMs / 1000)} seconds`);
    }
    await new Promise(resolve => setTimeout(resolve, turn.waitMs));
  }
}

function isDailyQuotaError(error) {
  return (error?.message || '').includes('Daily quota reached');
}

// Google resets daily quotas at midnight Pacific time
function hoursUntilGeminiReset() {
  const pacificNow = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }));
  return Math.ceil(24 - pacificNow.getHours() - pacificNow.getMinutes() / 60);
}

// The background only keeps these totals if the user agreed to share statistics
function countUsage(counts) {
  chrome.runtime.sendMessage({ action: 'countUsage', counts }).catch(() => {});
}

function countErrors(errors) {
  const rateLimits = errors.filter(isRateLimitError).length;
  return { rateLimits, errors: errors.length - rateLimits };
}

async function clearLoadingBadge() {
  try {
    await chrome.runtime.sendMessage({ action: 'headlineChanged' });
  } catch (error) {}
}

function isRateLimitError(error) {
  const msg = error?.message || '';
  return msg.includes('Rate limit') || msg.includes('exceeded');
}

// Like Promise.allSettled, but runs a few tasks at a time and starts no new ones once shouldStop() is true
async function runWithConcurrency(items, concurrency, shouldStop, task) {
  const queue = [...items];
  const results = [];
  const worker = async () => {
    while (queue.length > 0 && !shouldStop()) {
      const item = queue.shift();
      try {
        results.push({ status: 'fulfilled', value: await task(item) });
      } catch (reason) {
        results.push({ status: 'rejected', reason });
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  return results;
}

// In auto-replace mode there's no guarantee the user will scroll again, so a rate limit
// needs a self-triggered retry instead of waiting indefinitely for the next scroll event.
function scheduleAutoRetry(retryAfterSeconds) {
  if (!autoReplaceHeadlines || autoRetryTimeout) return;

  const delayMs = (retryAfterSeconds ? retryAfterSeconds * 1000 : RATE_LIMIT_COOLDOWN_MS) + 1000;
  autoRetryTimeout = setTimeout(async () => {
    autoRetryTimeout = null;
    if (Date.now() < rateLimitedUntil) return; // a newer rate limit pushed the cooldown further out

    await summarizeHeadlines({ automatic: true });
  }, delayMs);
}

// Setup scroll listener to process headlines as user scrolls
function setupScrollListener() {
  let isProcessing = false;

  const processIfScrolled = () => {
    if (!autoReplaceHeadlines || isProcessing) return;
    if (Date.now() < rateLimitedUntil) return;

    const scrollDifference = Math.abs(window.scrollY - lastScrollY);

    if (scrollDifference > 300) {
      clearTimeout(scrollProcessingTimeout);
      scrollProcessingTimeout = setTimeout(async () => {
        isProcessing = true;
        lastScrollY = window.scrollY;
        try {
          await summarizeHeadlines({ automatic: true });
        } finally {
          isProcessing = false;
        }
        // Catch up if the user scrolled further while this run was in progress
        processIfScrolled();
      }, 500);
    }
  };

  window.addEventListener('scroll', processIfScrolled, { passive: true });
}

async function initializeContentScript() {
  if (isInitialized) return;

  // Firefox premium activation via success page
  if (window.location.href.includes('tsurdan.github.io/Just-News/success.html')) {
    (async () => {
      const params = new URLSearchParams(location.search);
      const token = params.get('token');
      const checkout = params.get('checkout');
      if (checkout !== 'success' || !token) return;
      try {
        await browser.runtime.sendMessage({ type: 'activatePremium', token: token });
      } catch (e) {
        console.error('Failed to activate premium:', e);
      }
    })();
  }

  // Legacy Groq keys (format "gsk_...") saved before Gemini became the default would otherwise get
  // silently sent to the Gemini API and fail. Clearing it makes the "no key" flow below prompt a fresh one.
  const { apiKey: existingKey, apiProvider: savedProvider } = await chrome.storage.sync.get(['apiKey', 'apiProvider']);
  if (existingKey && existingKey.startsWith('gsk_') && (savedProvider || 'gemini') === 'gemini') {
    await chrome.storage.sync.set({ apiKey: '' });
  }

  // Initialize premium status
  await initializePremiumStatus();
  
  // Load auto-replace setting (premium only)
  if (ipb()) {
    const data = await chrome.storage.sync.get(['autoReplaceHeadlines']);
    if (typeof data.autoReplaceHeadlines === 'boolean') {
      autoReplaceHeadlines = data.autoReplaceHeadlines;
    }
    
    if (autoReplaceHeadlines) {
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => {
          setTimeout(() => summarizeHeadlines({ automatic: true }), 500);
        });
      } else {
        setTimeout(() => summarizeHeadlines({ automatic: true }), 500);
      }
      setupScrollListener();

      // Automatic runs never open the key prompt, so without a key point the user to the icon instead
      const { apiKey } = await chrome.storage.sync.get('apiKey');
      if (!apiKey) {
        checkAndShowReminderToast();
      }
    } else {
      // Premium user with auto-replace off - remind them (once per day)
      checkAndShowReminderToast();
    }
  } else {
    // Non-premium user with API key - remind them (once per day)
    const { apiKey } = await chrome.storage.sync.get('apiKey');
    if (apiKey) {
      checkAndShowReminderToast();
    }
  }
  
  // Add tooltip styles to the page
  addTooltipStyles();
  setupTooltips();
  if (SOCIAL_SITE) keepSocialResultsVisible();

  // Leaving the page stops the run, so headlines that weren't shown yet shouldn't count
  window.addEventListener('pagehide', () => releaseDailySlots(outstandingSlots, outstandingSlots?.count));

  // Listen for messages from the background script
  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action === 'summarizeHeadlines') {
      rateLimitedUntil = 0;
      summarizeHeadlines();
      sendResponse({status: 'Processing started'});
    } else if (request.action === 'premiumStatusChanged') {
      ipu = request.ipb;
      sendResponse({status: 'premium status updated'});
    }
  });

  isInitialized = true;
}

// Add CSS styles for tooltips
function addTooltipStyles() {
  if (document.getElementById('just-news-tooltip-styles')) return;
  
  const style = document.createElement('style');
  style.id = 'just-news-tooltip-styles';
  style.textContent = `
    .just-news-tooltip {
      position: fixed;
      background: rgba(0, 0, 0, 0.9);
      color: white;
      padding: 12px 16px;
      border-radius: 8px;
      font-size: 14px;
      line-height: 1.4;
      max-width: 350px;
      z-index: 10000;
      box-shadow: 0 4px 20px rgba(0, 0, 0, 0.3);
      border: 1px solid rgba(255, 255, 255, 0.2);
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      opacity: 0;
      transition: opacity 0.3s ease;
      pointer-events: none;
      word-wrap: break-word;
    }
    .just-news-tooltip.show {
      opacity: 1;
    }
    .just-news-tooltip-loading {
      color: #aaa;
      font-style: italic;
    }
    .just-news-processed-headline {
      cursor: help;
    }
  `;
  document.head.appendChild(style);
}

// automatic: true for runs the user didn't start by clicking the icon - these never open popups
async function summarizeHeadlines({ automatic = false } = {}) {
  try {
    // Check if this is an article page
    const isArticle = !IS_SOCIAL_PAGE && isArticlePage();
    
    // STEP 1: Always process linked headlines (homepage-style processing)
    try {
      await summarizeHomepageHeadlines(isArticle, automatic);
    } catch (error) {
      console.log('Error processing headlines: ' + error.message);
    }
    
    // STEP 2: Additionally check if this is an article page and process the main headline
    if (isArticle && await summarizeArticleHeadline(automatic)) {
      // The summary replaced the long article, so headlines from below it are on screen now
      await summarizeHomepageHeadlines(isArticle, automatic);
    }
  } finally {
    // Only a click shows the loading badge
    if (!automatic) await clearLoadingBadge();
  }
}

// Handle article page headline replacement. Returns true if the summary panel was opened.
async function summarizeArticleHeadline(automatic) {
  let apiKey = "";
  let apiProvider = "gemini";
  let model = "";
  let customPrompt = "";
  let systemPrompt = "";
  let preferedLang = "english";
  const defaultSystemPrompt = `Generate an objective, non-clickbait headline for a given article. Keep it robotic, purely informative, and in the article's language. Match the original title's length. If the original title asks a question, provide a direct answer. The goal is for the user to understand the article's main takeaway without needing to read it.`;
  const defaultPrompt = `Rewrite the headline with these rules:

- Robotic, factual, no clickbait
- Summarize the key point of the article
- Keep the original language (if Hebrew, give new Hebrew title) and similar length
- Be objective and informative`;

  try {
    const settings = await chrome.storage.sync.get(['apiKey', 'apiProvider', 'model', 'customPrompt', 'systemPrompt', 'preferedLang', 'characterMode']);
    apiKey = settings.apiKey || "";
    apiProvider = settings.apiProvider || "gemini";
    model = getModel(settings);
    customPrompt = settings.customPrompt || defaultPrompt;
    systemPrompt = settings.systemPrompt || defaultSystemPrompt;
    preferedLang = settings.preferedLang || "english";
    var characterMode = settings.characterMode || "robot";
    if (!apiKey) return; // No API key, skip article headline
  } catch (error) {
    return;
  }
  
  const articleUrl = window.location.href;
  const apiOptions = {"apiKey": apiKey, "apiProvider": apiProvider, "model": model, "customPrompt": customPrompt, "systemPrompt": systemPrompt, "preferedLang": preferedLang, "characterMode": characterMode};
  
  const headline = extractArticleHeadline();
  if (!headline) return;
  if (headline.text.startsWith('~')) return; // Already processed
  
  const sourceHeadline = headline.text;
  const content = dropUnrelatedText(extractArticle(document, 4000), sourceHeadline);
  
  let panelOpened = false;

  // Check cache first
  const cached = await getCachedHeadline(articleUrl, sourceHeadline, apiOptions);
  if (cached) {
    typeHeadline(headline, `~${cached.newHeadline}`, true);
    countUsage({ cached: 1 });
    if (cached.summary) {
      articleSummaries.set(getSummaryKey(articleUrl), cached.summary);
      // The panel covers the article, so a summary of only a part of it isn't enough
      if (content.isFull) panelOpened = showArticleSummaryPanel(cached.summary);
    }
    chrome.runtime.sendMessage({ action: 'headlineChanged' });
    return panelOpened;
  }
  
  // The linked headlines of this same run may have just hit the provider's rate limit
  if (Date.now() < rateLimitedUntil) return;
  
  let slots = null;
  try {
    await waitForRequestTurn(apiProvider);
    slots = await reserveDailySlots(1);
    if (slots.granted < 1) return;
    
    const { newHeadline, summary: articleSummary } = await summarizeContnet({ sourceHeadline, content }, apiOptions);
    
    typeHeadline(headline, `~${newHeadline}`, false);
    countUsage({ headlines: 1 });
    useDailySlot();
    await setCachedHeadline(articleUrl, sourceHeadline, newHeadline, articleSummary, apiOptions);
    
    if (articleSummary) {
      articleSummaries.set(getSummaryKey(articleUrl), articleSummary);
      if (content.isFull) panelOpened = showArticleSummaryPanel(articleSummary);
    }
    
    chrome.runtime.sendMessage({ action: 'headlineChanged' });
  } catch (error) {
    await releaseDailySlots(slots, 1);
    countUsage(countErrors([error]));
    if (!automatic) showReminderToast(describeError(error));
  }
  return panelOpened;
}

function describeError(error) {
  if (isDailyQuotaError(error)) return `Your Google API key has reached its daily limit. Google resets it in about ${hoursUntilGeminiReset()} hours.`;
  if (isRateLimitError(error)) return 'Rate limit. Try again in a few moments';
  if (error.isOverloaded) return 'The AI service is very busy right now. Please try again in a minute.';
  return error.message;
}

// Hides the article's own content below the title, and keeps the headlines of other articles beside and below it
function findArticleContent(elements) {
  const content = [];
  const headlines = Array.from(document.querySelectorAll('a[href]')).filter(link => (
    countWords(link.textContent) >= 4 && isArticleLink(link) && !isInsideArticleParagraph(link)
  ));
  // Text in several blocks in a row is the article. A single block is usually the teaser of another one.
  const blocks = elements.flatMap(element => [element, ...element.querySelectorAll('p, div')]).filter(block => (
    /^(P|DIV)$/.test(block.tagName)
    && block.textContent.trim().length >= 50
    && !block.querySelector('p, div, h1, h2, h3, h4, ul')
    && !block.closest('a')
  ));
  // Some sites wrap each paragraph in an element of its own, so the row is then one level higher
  const getOuterRow = ({ parentElement: wrapper }) => (
    headlines.some(link => wrapper.contains(link)) ? null : wrapper.parentElement
  );
  const count = new Map();
  blocks.forEach(block => [block.parentElement, getOuterRow(block)].forEach(row => {
    if (row) count.set(row, (count.get(row) || 0) + 1);
  }));
  const paragraphs = blocks.filter(block => count.get(block.parentElement) >= 2 || count.get(getOuterRow(block)) >= 3);

  const visit = (siblings) => {
    const hasText = siblings.map(element => paragraphs.some(paragraph => element.contains(paragraph)));
    siblings.forEach((element, i) => {
      const hasHeadlines = headlines.some(link => element.contains(link));
      if (hasHeadlines && hasText[i]) {
        visit(Array.from(element.children));
        return;
      }
      // Links to related articles between two paragraphs are a part of the article
      const isInsideText = hasText.slice(0, i).includes(true) && hasText.slice(i + 1).includes(true);
      if (!hasHeadlines || isInsideText) content.push(element);
    });
  };
  visit(elements);
  return content;
}

// Show article summary prominently by replacing article body. Returns true if it was shown.
function showArticleSummaryPanel(summaryText) {
  if (!summaryText || summaryText === 'Summary unavailable' || summaryText === 'Summary not available') return false;
  if (document.querySelector('.just-news-summary-panel')) return false; // Already shown
  
  // Step 1: Find the article headline (h1) on the page
  // (an h1 without text is usually the site's logo)
  const h1 = ['article h1', '[role="article"] h1', 'main h1', 'h1']
    .flatMap(selector => Array.from(document.querySelectorAll(selector)))
    .find(title => title.textContent.trim() && isShown(title));
  if (!h1) return false;
  
  // Step 2: Walk up from h1 to find a wrapper that contains the article body content
  const findWrapper = (minParagraphs) => {
    let wrapper = h1.parentElement;
    while (wrapper && wrapper !== document.body) {
      const pCount = wrapper.querySelectorAll('p').length;
      const hasBody = wrapper.querySelector('.article-body, .ArticleBodyComponent, .art_body, .public-DraftEditor-content');
      if (pCount >= minParagraphs || hasBody) return wrapper;
      wrapper = wrapper.parentElement;
    }
    return null;
  };
  // Two paragraphs may be only the subtitle and the author, so look for more first
  const articleWrapper = findWrapper(4) || findWrapper(2);
  if (!articleWrapper) return false;
  
  // Create the panel
  const panel = document.createElement('div');
  panel.className = 'just-news-summary-panel';
  panel.style.cssText = `
    background: white;
    border: 1px solid #e0e0e0;
    border-radius: 12px;
    margin: 16px auto;
    width: 100%;
    max-width: 780px;
    box-sizing: border-box;
    box-shadow: 0 2px 12px rgba(0, 0, 0, 0.08);
    overflow: hidden;
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
  `;
  
  // Tab bar
  const tabBar = document.createElement('div');
  tabBar.style.cssText = `
    display: flex;
    border-bottom: 1px solid #e0e0e0;
    background: #fafafa;
  `;
  
  const tabSummary = document.createElement('button');
  tabSummary.textContent = 'AI Summary';
  tabSummary.style.cssText = `
    flex: 1;
    padding: 12px 16px;
    border: none;
    outline: none;
    background: white;
    font-size: 14px;
    font-weight: 600;
    color: #4285F4;
    cursor: pointer;
    transition: all 0.2s ease;
    border-bottom: 3px solid #4285F4;
    font-family: inherit;
  `;
  
  const tabOriginal = document.createElement('button');
  tabOriginal.textContent = 'Original Article';
  tabOriginal.style.cssText = `
    flex: 1;
    padding: 12px 16px;
    border: none;
    outline: none;
    background: #fafafa;
    font-size: 14px;
    font-weight: 600;
    color: #888;
    cursor: pointer;
    transition: all 0.2s ease;
    border-bottom: 3px solid transparent;
    font-family: inherit;
  `;
  
  tabBar.appendChild(tabSummary);
  tabBar.appendChild(tabOriginal);
  
  // Content area
  const contentArea = document.createElement('div');
  contentArea.style.cssText = `
    padding: 24px;
    min-height: 100px;
  `;
  
  const summaryContent = document.createElement('p');
  summaryContent.style.cssText = `
    font-size: 16px;
    line-height: 1.7;
    color: #333;
    margin: 0;
    font-weight: 400;
  `;
  summaryContent.textContent = summaryText;
  contentArea.appendChild(summaryContent);
  
  panel.appendChild(tabBar);
  panel.appendChild(contentArea);
  
  // Step 4: Insert panel right after h1 itself (before sub-title)
  h1.parentNode.insertBefore(panel, h1.nextSibling);
  
  // Step 5: Hide the article content after the panel, also when it's next to one of the title's parents
  const following = [];
  for (let element = panel; element && element !== articleWrapper; element = element.parentElement) {
    let sibling = element.nextElementSibling;
    while (sibling && !/^(footer|nav)$/i.test(sibling.tagName)) {
      following.push(sibling);
      sibling = sibling.nextElementSibling;
    }
  }
  const hiddenElements = findArticleContent(following).map(el => ({ el, origDisplay: el.style.display }));
  hiddenElements.forEach(({ el }) => el.style.setProperty('display', 'none', 'important'));
  
  let showingSummary = true;
  
  tabSummary.onclick = () => {
    if (showingSummary) return;
    showingSummary = true;
    tabSummary.style.background = 'white';
    tabSummary.style.color = '#4285F4';
    tabSummary.style.borderBottom = '3px solid #4285F4';
    tabOriginal.style.background = '#fafafa';
    tabOriginal.style.color = '#888';
    tabOriginal.style.borderBottom = '3px solid transparent';
    contentArea.style.display = '';
    hiddenElements.forEach(item => item.el.style.setProperty('display', 'none', 'important'));
  };
  
  tabOriginal.onclick = () => {
    if (!showingSummary) return;
    showingSummary = false;
    tabOriginal.style.background = 'white';
    tabOriginal.style.color = '#4285F4';
    tabOriginal.style.borderBottom = '3px solid #4285F4';
    tabSummary.style.background = '#fafafa';
    tabSummary.style.color = '#888';
    tabSummary.style.borderBottom = '3px solid transparent';
    contentArea.style.display = 'none';
    hiddenElements.forEach(item => item.el.style.display = item.origDisplay || '');
  };
  return true;
}

// Original function renamed to handle homepage headlines
async function summarizeHomepageHeadlines(isArticle = false, automatic = false) {
  let apiKey = "";
  let apiProvider = "gemini";
  let model = "";
  let customPrompt = "";
  let systemPrompt = "";
  let preferedLang = "english";
  const defaultSystemPrompt = `Generate an objective, non-clickbait headline for a given article. Keep it robotic, purely informative, and in the article's language. Match the original title's length. If the original title asks a question, provide a direct answer. The goal is for the user to understand the article's main takeaway without needing to read it.`;
  const defaultPrompt = `Rewrite the headline with these rules:

- Robotic, factual, no clickbait
- Summarize the key point of the article
- Keep the original language (if Hebrew, give new Hebrew title) and similar length
- Be objective and informative`;

  try {
    const settings = await chrome.storage.sync.get(['apiKey', 'apiProvider', 'model', 'customPrompt', 'systemPrompt', 'preferedLang', 'characterMode']);
    apiKey = settings.apiKey || "";
    apiProvider = settings.apiProvider || "gemini";
    model = getModel(settings);
    customPrompt = settings.customPrompt || defaultPrompt;
    systemPrompt = settings.systemPrompt || defaultSystemPrompt;
    preferedLang = settings.preferedLang || "english";
    var characterMode = settings.characterMode || "robot";
    if (!apiKey) {
      if (!automatic) {
        await promptForApiKey('Enter key (one-time setup)');
      }
      return;
    }
  } catch (error) {
    if (!automatic) {
      await createNotification('Error checking API key. Please try again.');
    }
    return;
  }
  const apiOptions = {"apiKey": apiKey, "apiProvider": apiProvider, "model": model, "customPrompt": customPrompt, "systemPrompt": systemPrompt, "preferedLang": preferedLang, "characterMode": characterMode}; 
  
  const limit = 20; // Maximum headlines per click
  let firstHeadlineChanged = false;

  const candidates = (IS_SOCIAL_PAGE ? findSocialPosts() : findVisibleHeadlines(isArticle))
    .slice(0, limit)
    .filter(({ root }) => !headlinesInProgress.has(root));

  if (IS_SOCIAL_PAGE && !automatic && candidates.length === 0) {
    showReminderToast(document.querySelector('.just-news-post-box')
      ? 'These posts are already done. Scroll down and click again.'
      : 'No posts with text on screen. Scroll to one and click again.');
    return;
  }

  // Notify background to clear badge after first headline changes
  const onHeadlineChanged = () => {
    if (firstHeadlineChanged) return;
    firstHeadlineChanged = true;
    clearLoadingBadge();
  };

  let rateLimitHit = false;
  let dailyLimitHit = false;
  let cacheHitCount = 0;
  let results = [];
  candidates.forEach(({ root }) => headlinesInProgress.add(root));

  try {
    // Cached headlines are free and instant, so show them all before any AI call
    const cacheHits = await Promise.all(candidates.map(async (item) => {
      const { sourceHeadline, articleUrl } = item;
      const cached = await getCachedHeadline(articleUrl, sourceHeadline, apiOptions);
      if (!cached) return false;

      showResult(item, cached.newHeadline, cached.summary, true);
      onHeadlineChanged();
      return true;
    }));

    cacheHitCount = cacheHits.filter(Boolean).length;
    const uncached = candidates.filter((_, i) => !cacheHits[i]);
    const shouldStop = () => rateLimitHit || dailyLimitHit;

    const batchSize = apiProvider === 'gemini' ? GEMINI_BATCH_SIZE : 1;
    const batches = [];
    for (let i = 0; i < uncached.length; i += batchSize) {
      batches.push(uncached.slice(i, i + batchSize));
    }

    const processBatch = async (batch) => {
      const outcomes = [];
      let slots = null;
      let unusedSlots = 0;
      try {
        // Wait before reserving daily slots, so leaving the page while waiting doesn't use them up
        await waitForRequestTurn(apiProvider);
        if (shouldStop()) return outcomes;

        const current = batch.filter(({ root, headlines }) => root.isConnected || headlines.some(headline => headline.root.isConnected));
        slots = await reserveDailySlots(current.length);
        unusedSlots = slots.granted;
        if (slots.granted < current.length) {
          dailyLimitHit = true;
        }

        // Keeps the most prominent headline first, so it's also the first one to be written
        const loaded = await Promise.all(current.slice(0, slots.granted).map(async (item) => (
          {
            ...item,
            content: item.loadContent
              ? await item.loadContent()
              : dropUnrelatedText(await fetchContent(item.articleUrl), item.sourceHeadline)
          }
        )));
        const articles = loaded.filter(({ content }) => content);
        if (articles.length === 0) return outcomes;

        await summarizeArticles(articles, apiOptions, ({ article, newHeadline, summary }) => {
          showResult(article, newHeadline, summary, false);
          unusedSlots--;
          useDailySlot();
          outcomes.push({ status: 'fulfilled', value: true });
          onHeadlineChanged();

          // Save to cache
          setCachedHeadline(article.articleUrl, article.sourceHeadline, newHeadline, summary, apiOptions);
        });
      } catch (error) {
        if (isRateLimitError(error)) {
          rateLimitHit = true;
        }
        if (!error.message.includes('skipping')) {
          outcomes.push({ status: 'rejected', reason: error });
        }
      } finally {
        await releaseDailySlots(slots, unusedSlots);
      }
      return outcomes;
    };

    const batchResults = await runWithConcurrency(batches, MAX_CONCURRENT_REQUESTS, shouldStop, processBatch);

    results = [
      ...cacheHits.filter(Boolean).map(() => ({ status: 'fulfilled', value: true })),
      ...batchResults.flatMap(result => result.status === 'fulfilled' ? result.value : [result])
    ];
  } finally {
    candidates.forEach(({ root }) => headlinesInProgress.delete(root));
  }

  const succes = results.filter(result => result.status === 'fulfilled' && result.value);
  const errors = results.filter(result => result.status === 'rejected');
  if (results.length > 0) {
    countUsage({ headlines: succes.length - cacheHitCount, cached: cacheHitCount, ...countErrors(errors.map(({ reason }) => reason)) });
  }
  
  // Show Lashon Hara learning suggestion for clean mode users on Hebrew sites
  if (succes.length > 0 && apiOptions.characterMode === 'clean' && window.location.hostname.endsWith('.co.il')) {
    checkAndShowLashonHaraToast();
  }
  
  if (dailyLimitHit) {
    if (!automatic) {
      await createNotification('Daily limit reached. \n\nTo remove the limit, upgrade to premium!');
    }
    return;
  }

  if (errors.length > 0) {
    // Detect rate limits even on partial failures - otherwise a headline that got rate-limited
    // in a batch where others succeeded would never get a cooldown or retry scheduled at all
    let hasRateLimit = false;
    let minRetryAfter = null;
    errors.forEach(e => {
      let msg = e.reason.message || '';
      if (isRateLimitError(e.reason)) {
        hasRateLimit = true;
        const match = msg.match(/Try again in (\d+)/);
        if (match) {
          const retry = parseInt(match[1], 10);
          if (minRetryAfter === null || retry < minRetryAfter) minRetryAfter = retry;
        }
      }
    });

    const dailyQuotaReached = errors.some(e => isDailyQuotaError(e.reason));

    if (dailyQuotaReached) {
      // Retrying every few seconds can't help until Google resets the quota
      rateLimitedUntil = Date.now() + DAILY_RATE_LIMIT_COOLDOWN_MS;
      scheduleAutoRetry(DAILY_RATE_LIMIT_COOLDOWN_MS / 1000);
    } else if (hasRateLimit) {
      rateLimitedUntil = Date.now() + (minRetryAfter ? minRetryAfter * 1000 : RATE_LIMIT_COOLDOWN_MS);
      scheduleAutoRetry(minRetryAfter);
    } else if (errors.some(e => e.reason.isOverloaded)) {
      scheduleAutoRetry(OVERLOAD_AUTO_RETRY_SECONDS);
    }

    if (automatic) return;

    // A popup would hold back the article itself until it's closed
    if (isArticle) {
      showReminderToast(succes.length > 0
        ? "Some headlines couldn't be replaced. Click the icon to try again."
        : describeError(errors[0].reason));
      return;
    }

    if (dailyQuotaReached) {
      await createNotification(`Your Google API key has reached its daily limit.\n\nGoogle resets it in about ${hoursUntilGeminiReset()} hours.`);
    } else if (hasRateLimit) {
      let summary = minRetryAfter !== null
        ? `Rate limit. Try again in ${minRetryAfter} seconds`
        : 'Rate limit. Try again in a few moments';
      await createNotification(summary);
    } else if (succes.length === 0) {
      const messages = new Set(errors.map(({ reason }) => reason.isOverloaded
        ? 'The AI service is very busy right now. Please try again in a minute.'
        : reason.message));
      await createNotification(Array.from(messages).join('\n'));
    } else {
      showReminderToast("Some headlines couldn't be replaced. Click the icon to try again.");
    }
  }
}

// Function to parse AI response and extract headline and summary
function parseAIResponseOld(result) {
  let newHeadline, summary;
  
  let cleanResult = result.trim();
  if (cleanResult.startsWith('```json')) {
    cleanResult = cleanResult.replace(/```json\s*/, '').replace(/\s*```$/, '');
  }
  if (cleanResult.startsWith('```')) {
    cleanResult = cleanResult.replace(/```\s*/, '').replace(/\s*```$/, '');
  }
  
  try {
    const parsed = JSON.parse(cleanResult);
    newHeadline = parsed.new_headline || parsed.headline || parsed.title;
    summary = parsed.article_summary || parsed.summary || parsed.description;
    
    if (!newHeadline || !summary) {
      throw new Error('Missing required fields in JSON');
    }
    
  } catch (e) {
    const jsonPatterns = [
      /\{[^{}]*"new_headline"[^{}]*"article_summary"[^{}]*\}/s,
      /\{[^{}]*"headline"[^{}]*"summary"[^{}]*\}/s,
      /\{.*?"new_headline".*?"article_summary".*?\}/s,
      /\{.*?"headline".*?"summary".*?\}/s,
      /\{[\s\S]*?"new_headline"[\s\S]*?"article_summary"[\s\S]*?\}/,
      /\{[\s\S]*?"headline"[\s\S]*?"summary"[\s\S]*?\}/
    ];
    
    let jsonFound = false;
    for (const pattern of jsonPatterns) {
      const match = result.match(pattern);
      if (match) {
        try {
          const extracted = JSON.parse(match[0]);
          newHeadline = extracted.new_headline || extracted.headline || extracted.title;
          summary = extracted.article_summary || extracted.summary || extracted.description;
          
          if (newHeadline && summary) {
            jsonFound = true;
            break;
          }
        } catch (e2) {
          continue;
        }
      }
    }
    
    if (!jsonFound) {
      throw new Error('Unable to parse AI response - skipping headline');
    }
  }
  
  if (newHeadline.includes('{') || newHeadline.includes('"new_headline"')) {
    throw new Error('Headline appears to be malformed JSON - skipping');
  }
  
  if (typeof newHeadline !== 'string' || newHeadline.trim() === '') {
    throw new Error('Invalid headline format - skipping');
  }
  
  let sanitizedHeadline = newHeadline
    .replace(/[\r\n]+/g, ' ')
    .trim();
  
  if (typeof summary === 'string') {
    summary = summary.replace(/[\r\n]+/g, ' ').trim();
  } else {
    summary = 'Summary unavailable';
  }
  
  return { headline: sanitizedHeadline, summary: summary };
}

function parseAIResponseNew(result){
  const text = typeof result === 'string' ? result : result?.text || result;
  
  if (!text) {
    throw new Error('No text to parse');
  }
  
  // Step 1: Try as valid JSON directly
  try {
    const parsed = JSON.parse(text);
    if (parsed.new_headline || parsed.headline || parsed.title) {
      return {
        headline: parsed.new_headline || parsed.headline || parsed.title,
        summary: parsed.article_summary || parsed.summary || parsed.description || 'Summary not available'
      };
    }
  } catch (e) {}
  
  // Step 2: Clean up markdown and try parsing JSON
  let cleanedText = text
    .replace(/```json\s*/g, '')
    .replace(/```\s*/g, '')
    .replace(/,\s*}/g, '}')
    .trim();
  
  try {
    const parsed = JSON.parse(cleanedText);
    if (parsed.new_headline || parsed.headline || parsed.title) {
      return {
        headline: parsed.new_headline || parsed.headline || parsed.title,
        summary: parsed.article_summary || parsed.summary || parsed.description || 'Summary not available'
      };
    }
  } catch (e) {
    let fixedText = cleanedText;
    if (!fixedText.endsWith('}')) {
      if (!fixedText.endsWith('"')) fixedText += '"';
      fixedText += '}';
    }
    
    try {
      const parsed = JSON.parse(fixedText);
      if (parsed.new_headline || parsed.headline || parsed.title) {
        return {
          headline: parsed.new_headline || parsed.headline || parsed.title,
          summary: parsed.article_summary || parsed.summary || parsed.description || 'Summary not available'
        };
      }
    } catch (e2) {}
  }
    
  // Step 3: Try to find and parse just the JSON part
  const jsonMatch = cleanedText.match(/\{.*\}/s);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]);
      if (parsed.new_headline || parsed.headline || parsed.title) {
        return {
          headline: parsed.new_headline || parsed.headline || parsed.title,
          summary: parsed.article_summary || parsed.summary || parsed.description || 'Summary not available'
        };
      }
    } catch (e) {}
  }
  
  // Step 4: Manual text extraction
  const headline = extractFirstFieldValue(text, 'new_headline');
  
  if (headline) {
    const summary = extractSecondFieldValue(text, 'article_summary');
    return { headline, summary: summary || 'Summary not available' };
  }
  
  throw new Error('Could not extract headline from AI response');
}

const ARABIC_TO_HEBREW = {
  'ا': 'א', 'ب': 'ב', 'ج': 'ג', 'د': 'ד', 'ه': 'ה', 'و': 'ו', 'ز': 'ז', 'ح': 'ח', 'ط': 'ט', 'ي': 'י', 'ك': 'כ',
  'ل': 'ל', 'م': 'מ', 'ن': 'נ', 'س': 'ס', 'ع': 'ע', 'ف': 'פ', 'ص': 'צ', 'ق': 'ק', 'ر': 'ר', 'ش': 'ש', 'ت': 'ת'
};

// Gemini sometimes writes a few letters of a Hebrew word with the matching Arabic letters
function fixMixedLetters(text) {
  if (typeof text !== 'string') return text;
  return text.replace(/[\u05D0-\u05EA\u0621-\u064A]+/g, word => (
    /[\u05D0-\u05EA]/.test(word) ? word.replace(/[\u0621-\u064A]/g, letter => ARABIC_TO_HEBREW[letter] || letter) : word
  ));
}

// Single choke point for quote/backslash cleanup, regardless of which parser above produced the result.
// Models sometimes over-escape a quote (e.g. \\" instead of \"); this always resolves to a plain " with no leftover backslash.
// Hebrew text gets the plain " that Hebrew sites use, instead of the special quotes we ask the model for.
function normalizeQuotes(text) {
  if (typeof text !== 'string') return text;
  const cleaned = text.replace(/\\"/g, '"').replace(/\\/g, '');
  return /[\u05D0-\u05EA]/.test(cleaned) ? cleaned.replace(/[״“”„]/g, '"') : cleaned;
}

function parseAIResponse(result) {
  let parsed;
  try {
    parsed = parseAIResponseOld(result);
  } catch {
    parsed = parseAIResponseNew(result);
  }
  return {
    headline: fixMixedLetters(normalizeQuotes(parsed.headline)),
    summary: fixMixedLetters(normalizeQuotes(parsed.summary))
  };
}

function extractFirstFieldValue(text, fieldName) {
  const fieldPattern = `"${fieldName}": "`;
  const fieldStart = text.indexOf(fieldPattern);
  if (fieldStart === -1) return null;
  
  const valueStart = fieldStart + fieldPattern.length;
  
  let valueEnd = text.indexOf('", "article_summary"', valueStart);
  if (valueEnd === -1) {
    valueEnd = text.indexOf('",\n  "article_summary"', valueStart);
  }
  if (valueEnd === -1) {
    valueEnd = text.indexOf('"\n}', valueStart);
  }
  if (valueEnd === -1) {
    valueEnd = text.length;
  }
  
  let value = text.substring(valueStart, valueEnd);
  
  return value;
}

function extractSecondFieldValue(text, fieldName) {
  const fieldPattern = `"${fieldName}": "`;
  const fieldStart = text.indexOf(fieldPattern);
  if (fieldStart === -1) return null;
  
  const valueStart = fieldStart + fieldPattern.length;
  
  let valueEnd = text.indexOf('"\n}', valueStart);
  if (valueEnd === -1) {
    valueEnd = text.indexOf('"}', valueStart);
  }
  if (valueEnd === -1) {
    valueEnd = text.length;
  }
  
  let value = text.substring(valueStart, valueEnd);
  
  return value;
}


// Changes only the headline's own text, so images, labels and styles around it stay as they are
function setHeadlineText({ nodes }, text) {
  const leadingSpace = nodes[0].data.match(/^\s*/)[0];
  nodes[0].data = leadingSpace + text;
  nodes.slice(1).forEach(node => { node.data = ''; });
}

// Widgets like "recommended articles" put their original text back, sometimes more than once
function keepHeadline(root, original, text) {
  let restoresLeft = 10;
  const observer = new MutationObserver(() => {
    if (!root.isConnected || root.textContent.includes('~')) return;
    const restored = findHeadline(root, 1);
    // The widget may cut the text at a different place than before
    if (!restored || restored.text.slice(0, 20) !== original.slice(0, 20)) return;
    setHeadlineText(restored, text);
    restored.container.classList.add('just-news-processed-headline');
    if (--restoresLeft === 0) observer.disconnect();
  });
  observer.observe(root, { childList: true, characterData: true, subtree: true });
  setTimeout(() => observer.disconnect(), 60 * 1000);
}

function typeHeadline(headline, text, fromCache = false) {
  // Some sites redraw their headlines, which leaves us holding text that is no longer on the page
  const findCurrent = (target) => {
    if (target.nodes[0].isConnected) return target;
    const redrawn = target.root.isConnected ? findHeadline(target.root, 1) : null;
    return redrawn?.text === headline.text ? redrawn : null;
  };

  const target = findCurrent(headline);
  if (!target) return;

  const finish = (shown) => {
    shown.container.classList.add('just-news-processed-headline');
    keepHeadline(shown.root, headline.text, text);
  };

  // If from cache, replace immediately without animation
  if (fromCache) {
    setHeadlineText(target, text);
    finish(target);
    return;
  }

  // The first character is the ~ that marks this headline as processed
  let index = 1;
  setHeadlineText(target, text.slice(0, index));
  target.container.classList.add('just-news-processed-headline');

  const interval = setInterval(() => {
    if (!target.nodes[0].isConnected) {
      clearInterval(interval);
      const redrawn = findCurrent(target);
      if (redrawn) {
        setHeadlineText(redrawn, text);
        finish(redrawn);
      }
      return;
    }

    index++;
    setHeadlineText(target, text.slice(0, index));
    if (index >= text.length) {
      clearInterval(interval);
      finish(target);
    }
  }, 50);
}

// The part after # only marks a place in the page
function getSummaryKey(url) {
  return url.split('#')[0];
}

// The rewritten headline under the mouse, or any other link to the same article, like its photo
function findTooltipTarget(hovered) {
  const link = hovered.closest?.('a[href]');
  if (link) {
    const key = getSummaryKey(link.href);
    return articleSummaries.has(key) ? { element: link, summary: articleSummaries.get(key) } : null;
  }
  const headline = hovered.closest?.('.just-news-processed-headline');
  if (!headline) return null;
  // An empty link beside the text can make a whole heading clickable
  const innerLink = (headline.closest('h1, h2, h3, h4, h5, h6') || headline).querySelector('a[href]');
  return {
    element: headline,
    summary: articleSummaries.get(getSummaryKey(innerLink ? innerLink.href : location.href)),
    isPageTitle: !innerLink
  };
}

// Many sites keep the original headline in a "title" attribute, which the browser shows as a tooltip of its own
function removeNativeTooltips(element) {
  const elements = [element, ...element.querySelectorAll('[title]')];
  for (let parent = element.parentElement; parent && parent !== document.body; parent = parent.parentElement) elements.push(parent);
  elements.forEach(e => {
    if (countWords(e.getAttribute('title') || '') >= 3) e.removeAttribute('title');
  });
}

// Listens on the whole page, because sites often replace the headline's element after it was rewritten
function setupTooltips() {
  let current = null;
  let tooltip = null;
  let timeout = null;

  const hide = () => {
    clearTimeout(timeout);
    current = null;
    if (!tooltip) return;
    const old = tooltip;
    tooltip = null;
    old.classList.remove('show');
    setTimeout(() => old.remove(), 300);
  };

  document.addEventListener('mouseover', event => {
    const target = findTooltipTarget(event.target);
    if (target && target.element === current) return;
    hide();
    if (!target) return;
    current = target.element;
    removeNativeTooltips(current);
    // The page's own summary is already shown in the panel
    if (!ipb() || (target.isPageTitle && document.querySelector('.just-news-summary-panel'))) return;

    timeout = setTimeout(() => {
      if (!target.element.isConnected) return;
      tooltip = document.createElement('div');
      tooltip.className = 'just-news-tooltip';
      tooltip.dir = 'auto';
      tooltip.textContent = target.summary || 'Summary unavailable';
      document.body.appendChild(tooltip);
      positionTooltip(target.element.querySelector('.just-news-processed-headline') || target.element, tooltip);
      requestAnimationFrame(() => tooltip?.classList.add('show'));
    }, 500);
  }, true);
  document.documentElement.addEventListener('mouseleave', hide);
  window.addEventListener('scroll', hide, { passive: true });
}

// Position tooltip below the element, or above it if there is no room
function positionTooltip(element, tooltip) {
  tooltip.style.position = 'fixed';
  tooltip.style.zIndex = '2147483646';
  const rect = element.getBoundingClientRect();
  const { offsetWidth: width, offsetHeight: height } = tooltip;
  const fit = (value, size, available) => Math.max(10, Math.min(value, available - size - 10));

  let y = rect.bottom + 10;
  if (y + height > window.innerHeight - 10 && rect.top - height - 10 >= 10) y = rect.top - height - 10;
  tooltip.style.left = `${fit(rect.left + rect.width / 2 - width / 2, width, window.innerWidth)}px`;
  tooltip.style.top = `${fit(y, height, window.innerHeight)}px`;
}

// Calls onResult once for each article, as soon as its result is ready
async function summarizeArticles(articles, options, onResult) {
  const done = new Set();
  const report = (result) => {
    if (done.has(result.article)) return; // Streamed results are repeated in the complete response
    done.add(result.article);
    onResult(result);
  };

  // The caller already waited for the first request's turn
  let hasTurn = true;
  const takeTurn = async () => {
    if (!hasTurn) await waitForRequestTurn(options.apiProvider);
    hasTurn = false;
  };

  let pending = articles;
  for (let round = 0; pending.length > 1 && round < 3; round++) {
    await takeTurn();
    const { incomplete } = await summarizeBatch(pending, options, report);
    pending = articles.filter(article => !done.has(article));
    if (!incomplete) break;
    if (pending.length > 0) await pause(OVERLOAD_RETRY_DELAYS_MS[0]);
  }

  // Google stops writing when it blocks the content, so one article could keep blocking its whole batch
  let lastError = null;
  for (const article of pending) {
    try {
      await takeTurn();
      const result = await summarizeContnet(article, options);
      report({ article, ...result });
    } catch (error) {
      if (isRateLimitError(error) || error.isOverloaded) throw error;
      lastError = error;
    }
  }
  if (lastError) throw lastError;
}

// Adds random variation so that parallel requests don't all come back at the same moment
function pause(ms) {
  return new Promise(resolve => setTimeout(resolve, ms * (0.75 + Math.random() * 0.5)));
}

function describeOriginal(headline, isPost) {
  return isPost
    ? '(none. This is a social media post: write the headline that the post should have had. If it links to an article, give the key fact or answer from the article, especially when the post only hints at it. Otherwise say what its author claims or tells, without presenting opinions as facts. "article_summary" is a summary of the post together with its article. For a post of one or two sentences without an article, make it one short sentence that does not repeat the headline)'
    : headline;
}

// The model copies the " of words like יו"ר into its answer, where it ends the JSON string in the middle of the text
function replaceStraightQuotes(text) {
  return text
    .replace(/([\u05D0-\u05EA])"(?=[\u05D0-\u05EA])/g, '$1״')
    .replace(/(^|[\s([\-–—])"/g, '$1“')
    .replace(/"/g, '”');
}

// A headline that was cut in the middle anyway is much shorter than the one it replaces
function isCutOff(newHeadline, { sourceHeadline }) {
  return String(newHeadline || '').trim().length < Math.min(6, sourceHeadline.length * 0.3);
}

function describeLanguage(headline) {
  return /[\u05D0-\u05EA]/.test(headline) ? 'Hebrew' : `the language of "${replaceStraightQuotes(headline.slice(0, 60))}", and not Hebrew`;
}

// Models tend to go a few characters over the limit, so ask for slightly less than what fits
function describeLength(headline, isPost) {
  if (isPost) return 'up to 110 characters, and shorter for a very short post';
  const max = Math.max(15, Math.floor(headline.length * 0.92));
  return `between ${Math.floor(max * 0.7)} and ${max} characters, never longer`;
}

// A page without a readable article may still show unrelated text, like a news feed. That would only mislead
// the AI, so text that isn't the full article is kept only if it shares a word with the headline.
function dropUnrelatedText(content, headline) {
  if (content.isFull) return content;
  const text = content.text.toLowerCase();
  const words = headline.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) || [];
  const isRelated = words.some(word => {
    const isLongHebrew = /^[\u05D0-\u05EA]{5,}$/.test(word);
    // The same Hebrew word may appear with a different prefix, like ה or ב
    return text.includes(isLongHebrew ? word.replace(/^[והבלמשכ]{1,2}/, '') : word);
  });
  return isRelated ? content : { text: '', isFull: false };
}

function describeArticle({ text, isFull }) {
  if (isFull) return text;
  return `${text || '(none)'}
NOTE: The full article is not available. The text above may be only its beginning, a short news flash, or an unrelated ad, login or site message that you must ignore. Still write a new headline, but use only facts stated in the original headline or in relevant text above. Do not guess, explain or add anything else, and don't pretend to reveal what the original headline hides. If none of the text above is about the original headline, set "article_summary" to exactly "${NO_SUMMARY}".`;
}

async function summarizeBatch(articles, options, onResult) {
  const articlesText = articles.map(({ sourceHeadline, content, isPost }, i) => `=== Article id ${i + 1} ===
Original: ${replaceStraightQuotes(describeOriginal(sourceHeadline, isPost))}
Length of "new_headline": ${describeLength(sourceHeadline, isPost)}
Language of "new_headline" and "article_summary": ${describeLanguage(sourceHeadline)}
Article: ${replaceStraightQuotes(describeArticle(content))}`).join('\n\n');

  const prompt = `${getUserPrompt(options)}

There are ${articles.length} separate articles below. Follow the instructions above for each article on its own, and never use facts from one article in the result of another.

${articlesText}
${getAccuracyRules(options)}
IMPORTANT: You must return your response in this exact JSON format, with exactly one item per article:
[{"id": <the article id>, "new_headline": "<your rewritten headline>", "article_summary": "${getSummaryInstruction(options)}"}]

Never use the " character inside the text of "new_headline" or "article_summary", because it ends the JSON string early. In Hebrew abbreviations use ״ instead (for example שב״כ or מו״מ), and for quotations use “ and ”.

Do not add any text before or after the JSON. Only return the JSON array.`;

  const showResults = (text) => parseBatchResponse(text, articles).forEach(onResult);
  const { text, incomplete } = await callAI(prompt, options, { batchSize: articles.length, onPartialText: showResults });
  showResults(text);
  return { incomplete };
}

function parseBatchResponse(text, articles) {
  let items;
  try {
    items = JSON.parse(text);
  } catch (error) {
    // A partial or cut-off response still contains the complete items before the cut
    items = (text.match(/\{[^{}]*\}/g) || []).flatMap(item => {
      try {
        return [JSON.parse(item)];
      } catch (e) {
        return [];
      }
    });
  }
  if (!Array.isArray(items)) return [];

  const results = new Map();
  items.forEach(item => {
    const article = articles[Number(item?.id) - 1];
    if (!article || results.has(article)) return;
    try {
      const { headline, summary } = parseAIResponse(JSON.stringify(item));
      if (isCutOff(headline, article)) return; // It will be tried again on its own
      results.set(article, { article, newHeadline: headline, summary: article.content.text ? summary : NO_SUMMARY });
    } catch (error) {}
  });
  return [...results.values()];
}

function getSummaryInstruction({ characterMode }) {
  return characterMode === 'clean'
    ? '<2-3 sentence summary of the article that follows the same clean speech rules - no names, no negativity, no inappropriate content, but still informative with key facts>'
    : '<2-3 sentence objective summary of the article>';
}

function getUserPrompt({ customPrompt, preferedLang }) {
  return preferedLang != 'english'
    ? `${customPrompt}(if content in ${preferedLang} generate ${preferedLang} headline).`
    : customPrompt;
}

function getAccuracyRules({ characterMode, customPrompt }) {
  if (characterMode !== 'robot' && characterMode !== 'clean') {
    // With several articles in one request the model tends to forget the style and just shorten the headlines
    return `
Rules for every "new_headline":
- Its style is the most important thing: ${customPrompt.trim()}
- A neutral headline that any news site could publish is a wrong answer. The style must be obvious from the headline alone.
- Exaggerate the tone and not the facts: who did what to whom, and the numbers, must stay as they are in the article.
`;
  }
  const rules = [
    'It must be about the same event as its original headline, even if the article text also covers other events or places.',
    'Something that has not happened yet must be described as planned or expected ("will", "is expected to"), never as already happening or done.'
  ];
  if (characterMode === 'robot') {
    rules.push('Be specific: give the names, numbers and places that matter. If the original headline hides the key fact or answer, state it when the article gives it.');
  }
  return `
Rules for every "new_headline":
${rules.map(rule => `- ${rule}`).join('\n')}
`;
}

// Callers must get a turn from waitForRequestTurn first.
// onPartialText gets the text written so far, each time another part of it is complete.
async function callAI(prompt, { apiKey, apiProvider, model, systemPrompt }, { batchSize = 1, onPartialText } = {}) {
  const streamId = onPartialText ? `${Date.now()}-${Math.random()}` : null;
  const onMessage = (message, sender, sendResponse) => {
    if (message.action !== 'AIpartial' || message.streamId !== streamId) return;
    sendResponse({ status: 'received' });
    onPartialText(message.text);
  };

  const send = () => chrome.runtime.sendMessage({
    action: 'AIcall',
    prompt,
    apiKey,
    model,
    systemPrompt,
    apiProvider,
    batchSize,
    streamId
  });

  let response;
  let waitedForRateLimit = false;
  let overloadRetries = 0;
  if (streamId) chrome.runtime.onMessage.addListener(onMessage);
  try {
    while (true) {
      response = await send();
      if (response?.retryable && !waitedForRateLimit) {
        // The key is also used elsewhere (another device or app). Wait as long as Google asked and try once more
        waitedForRateLimit = true;
      } else if (response?.overloaded && overloadRetries < OVERLOAD_RETRY_DELAYS_MS.length) {
        await pause(OVERLOAD_RETRY_DELAYS_MS[overloadRetries]);
        overloadRetries++;
      } else {
        break;
      }
      await waitForRequestTurn(apiProvider);
    }
  } finally {
    if (streamId) chrome.runtime.onMessage.removeListener(onMessage);
  }

  if (!response || response.error) {
    const error = new Error(response?.error || 'No response from the AI service');
    error.isOverloaded = !!response?.overloaded;
    throw error;
  }
  return { text: response.summary, incomplete: response.incomplete };
}

// Returns the article (see extractArticle), with empty text if it can't be loaded
async function fetchContent(url) {
  const parse = (html) => html
    ? extractArticle(new DOMParser().parseFromString(html, 'text/html'), MAX_ARTICLE_LENGTH)
    : { text: '', isFull: false };

  const response = await chrome.runtime.sendMessage({ action: 'fetchContent', url: url });
  let content = parse(response?.html);

  if (!content.isFull && new URL(url).origin === location.origin) {
    // Some sites only give the article to a visitor's own browser session, which the page has and the background doesn't
    try {
      const pageResponse = await fetch(url, { signal: AbortSignal.timeout(ARTICLE_TIMEOUT_MS) });
      const pageContent = parse(pageResponse.ok ? await pageResponse.text() : '');
      if (pageContent.text.length > content.text.length) content = pageContent;
    } catch (error) {}
  }
  return content;
}

async function summarizeContnet({ sourceHeadline, content, isPost }, options) {
  const systemInstructions = `

Original: ${replaceStraightQuotes(describeOriginal(sourceHeadline, isPost))}
Article: ${replaceStraightQuotes(describeArticle(content))}

IMPORTANT: You must return your response in this exact JSON format:
{"new_headline": "<your rewritten headline>", "article_summary": "${getSummaryInstruction(options)}"}

Length of "new_headline": ${describeLength(sourceHeadline, isPost)}.
Language of "new_headline" and "article_summary": ${describeLanguage(sourceHeadline)}.
${getAccuracyRules(options)}
Never use the " character inside the text of "new_headline" or "article_summary", because it ends the JSON string early. In Hebrew abbreviations use ״ instead (for example שב״כ or מו״מ), and for quotations use “ and ”.

Do not add any text before or after the JSON. Only return the JSON object.`;

  const { text } = await callAI(getUserPrompt(options) + systemInstructions, options);
  if (!text) throw new Error('The AI returned an empty response');
  const { headline, summary } = parseAIResponse(text);
  if (isCutOff(headline, { sourceHeadline })) throw new Error('The AI returned only a part of the headline');
  return { newHeadline: headline, summary: content.text ? summary : NO_SUMMARY };
}

async function getApiKey() {
  const result = await chrome.storage.sync.get(['apiKey']);
  return result.apiKey;
}

function createApiKeyPrompt(message, currentKey = '') {
  const overlay = document.createElement('div');
  overlay.style.cssText = `
    position: fixed;
    top: 0;
    left: 0;
    width: 100%;
    height: 100%;
    background: rgba(0, 0, 0, 0.5);
    display: flex;
    justify-content: center;
    align-items: center;
    z-index: 10000;
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    backdrop-filter: blur(3px);
    direction: ltr;
    color-scheme: light;
  `;

  const promptBox = document.createElement('div');
  promptBox.style.cssText = `
    background: white;
    padding: 32px 28px;
    border-radius: 16px;
    box-shadow: 0 12px 40px rgba(0, 0, 0, 0.15);
    width: 90%;
    max-width: 480px;
    box-sizing: border-box;
    animation: slideIn 0.3s ease;
    max-height: 90vh;
    overflow-y: auto;
    direction: ltr;
    text-align: left;
  `;

  const title = document.createElement('h3');
  title.textContent = 'One-Time Setup';
  title.style.cssText = `
    text-align: center;
    font-size: 18px;
    color: #333;
    font-weight: 700;
    margin-bottom: 16px;
    line-height: 1.3;
  `;

  const stepsContainer = document.createElement('div');
  stepsContainer.style.cssText = `
    margin-bottom: 20px;
    direction: ltr;
  `;

  function createStepLabel(number, text) {
    const label = document.createElement('div');
    label.style.cssText = `
      display: flex;
      align-items: center;
      gap: 8px;
      margin-bottom: 8px;
      direction: ltr;
    `;
    label.innerHTML = `
      <span style="background: #4285F4; color: white; border-radius: 50%; width: 20px; height: 20px; display: flex; align-items: center; justify-content: center; font-size: 11px; font-weight: 700; flex-shrink: 0;">${number}</span>
      <span style="font-size: 13px; font-weight: 600; color: #333;">${text}</span>
    `;
    return label;
  }

  const step1Label = createStepLabel(1, 'Get your key');

  const step1 = document.createElement('a');
  step1.href = 'https://aistudio.google.com/apikey';
  step1.target = '_blank';
  step1.style.cssText = `
    display: flex;
    align-items: center;
    font-size: 14px;
    color: #333;
    direction: ltr;
    text-decoration: none;
    margin-bottom: 20px;
    padding: 12px;
    border-radius: 8px;
    transition: all 0.2s ease;
    cursor: pointer;
    background: rgba(66, 133, 244, 0.05);
    border: 2px solid rgba(66, 133, 244, 0.2);
    box-shadow: 0 2px 4px rgba(66, 133, 244, 0.1);
  `;
  
  const geminiIconUrl = chrome.runtime.getURL('more-icons/gemini.png');
  step1.innerHTML = `
    <img src="${geminiIconUrl}" alt="" style="width: 28px; height: 28px; margin-right: 12px; flex-shrink: 0;">
    <div style="flex: 1;">
      <div style="font-weight: 600; color: #333; margin-bottom: 2px;">Get a free Gemini API key</div>
      <div style="font-size: 12px; color: #666;">100% free, no credit card needed</div>
    </div>
    <span style="color: #4285F4; font-size: 16px; margin-left: 8px;">&#8599;</span>
  `;

  step1.onmouseover = () => {
    step1.style.background = 'rgba(66, 133, 244, 0.1)';
    step1.style.borderColor = '#4285F4';
    step1.style.transform = 'translateY(-2px)';
    step1.style.boxShadow = '0 4px 12px rgba(66, 133, 244, 0.2)';
  };
  step1.onmouseout = () => {
    step1.style.background = 'rgba(66, 133, 244, 0.05)';
    step1.style.borderColor = 'rgba(66, 133, 244, 0.2)';
    step1.style.transform = 'translateY(0)';
    step1.style.boxShadow = '0 2px 4px rgba(66, 133, 244, 0.1)';
  };

  const step2Label = createStepLabel(2, 'Paste it below');

  stepsContainer.appendChild(step1Label);
  stepsContainer.appendChild(step1);
  stepsContainer.appendChild(step2Label);

  const input = document.createElement('input');
  input.type = 'text';
  input.value = currentKey;
  input.placeholder = 'AIzaSy...';
  input.style.cssText = `
    width: 100%;
    padding: 12px;
    margin-bottom: 8px;
    border: 2px solid #e0e0e0;
    border-radius: 8px;
    box-sizing: border-box;
    background: white;
    color: #333;
    font-size: 14px;
    transition: all 0.2s ease;
    outline: none;
    font-family: monospace;
    direction: ltr;
    text-align: left;
  `;

  const helpText = document.createElement('p');
  helpText.textContent = 'Your key is saved in your browser and synced to your own devices';
  helpText.style.cssText = `
    font-size: 12px;
    color: #666;
    margin-bottom: 20px;
    text-align: center;
    font-style: italic;
  `;

  input.onfocus = () => {
    input.style.borderColor = '#4285F4';
    input.style.boxShadow = '0 0 0 2px rgba(66, 133, 244, 0.1)';
  };
  input.onblur = () => {
    input.style.borderColor = '#e0e0e0';
    input.style.boxShadow = 'none';
  };

  const buttonContainer = document.createElement('div');
  buttonContainer.style.cssText = `
    display: flex;
    justify-content: center;
    align-items: center;
    gap: 12px;
  `;

  const submitButton = document.createElement('button');
  submitButton.textContent = 'Save';
  submitButton.style.cssText = `
    background: #4285F4;
    color: white;
    border: none;
    padding: 12px 24px;
    border-radius: 6px;
    font-size: 14px;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.2s ease;
  `;

  submitButton.onmouseover = () => {
    submitButton.style.background = '#1a73e8';
    submitButton.style.transform = 'translateY(-1px)';
  };
  submitButton.onmouseout = () => {
    submitButton.style.background = '#4285F4';
    submitButton.style.transform = 'translateY(0)';
  };

  const cancelButton = document.createElement('button');
  cancelButton.textContent = 'Cancel';
  cancelButton.style.cssText = `
    background: transparent;
    color: #666;
    border: none;
    padding: 12px 24px;
    border-radius: 6px;
    font-size: 14px;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.2s ease;
  `;

  cancelButton.onmouseover = () => {
    cancelButton.style.background = '#f5f5f5';
    cancelButton.style.transform = 'translateY(-1px)';
  };
  cancelButton.onmouseout = () => {
    cancelButton.style.background = 'transparent';
    cancelButton.style.transform = 'translateY(0)';
  };

  buttonContainer.appendChild(submitButton);
  buttonContainer.appendChild(cancelButton);
  
  stepsContainer.appendChild(input);

  promptBox.appendChild(title);
  promptBox.appendChild(stepsContainer);
  promptBox.appendChild(helpText);
  promptBox.appendChild(buttonContainer);
  overlay.appendChild(promptBox);

  const style = document.createElement('style');
  style.textContent = `
    @keyframes slideIn {
      from { opacity: 0; transform: translateY(20px); }
      to { opacity: 1; transform: translateY(0); }
    }
  `;
  document.head.appendChild(style);

  return { overlay, input, submitButton, cancelButton };
}

// Check if we should show Lashon Hara learning toast (once ever)
async function checkAndShowLashonHaraToast() {
  try {
    const { lashonHaraToastShown, cleanModeUseCount } = await chrome.storage.local.get(['lashonHaraToastShown', 'cleanModeUseCount']);
    if (lashonHaraToastShown) return;
    
    const newCount = (cleanModeUseCount || 0) + 1;
    await chrome.storage.local.set({ cleanModeUseCount: newCount });
    
    if (newCount >= 3) {
      await chrome.storage.local.set({ lashonHaraToastShown: true });
      showLashonHaraToast();
    }
  } catch (error) {
    // Silently ignore
  }
}

function showLashonHaraToast() {
  const host = document.createElement('div');
  host.style.cssText = `
    position: fixed !important;
    top: 4px !important;
    right: 20px !important;
    z-index: 2147483646 !important;
    pointer-events: auto !important;
  `;
  
  const toast = document.createElement('div');
  toast.style.cssText = `
    display: flex;
    align-items: center;
    gap: 10px;
    background: white;
    color: #333;
    padding: 12px 16px;
    border-radius: 10px;
    box-shadow: 0 4px 20px rgba(0, 0, 0, 0.15);
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    font-size: 14px;
    opacity: 0;
    transform: translateY(-20px);
    transition: all 0.3s ease;
    border-left: 4px solid #4285F4;
    max-width: 380px;
    direction: rtl;
  `;
  
  const icon = document.createElement('img');
  icon.src = chrome.runtime.getURL('icons/icon48.png');
  icon.style.cssText = 'width: 24px; height: 24px; border-radius: 4px;';
  
  const text = document.createElement('span');
  text.style.cssText = 'flex: 1; line-height: 1.6;';
  text.innerHTML = '\u05E8\u05D5\u05E6\u05D4 \u05DC\u05D4\u05E8\u05D7\u05D9\u05D1 \u05D0\u05EA \u05D4\u05D9\u05D3\u05E2 \u05E9\u05DC\u05DA \u05D1\u05D4\u05DC\u05DB\u05D5\u05EA \u05DC\u05E9\u05D5\u05DF \u05D4\u05E8\u05E2 \u05D5\u05E8\u05DB\u05D9\u05DC\u05D5\u05EA? \u05D9\u05DB\u05D5\u05DC \u05DC\u05E2\u05D9\u05D9\u05DF <a href="https://www.makorrishon.co.il/lashon" target="_blank" style="color: #4285F4; text-decoration: underline;">\u05DB\u05D0\u05DF</a>';
  
  const closeBtn = document.createElement('button');
  closeBtn.innerHTML = '&times;';
  closeBtn.style.cssText = `
    background: none;
    border: none;
    color: #999;
    font-size: 18px;
    cursor: pointer;
    padding: 0 0 0 8px;
    line-height: 1;
  `;
  closeBtn.onmouseover = () => closeBtn.style.color = '#666';
  closeBtn.onmouseout = () => closeBtn.style.color = '#999';
  
  toast.appendChild(closeBtn);
  toast.appendChild(text);
  toast.appendChild(icon);
  host.appendChild(toast);
  document.body.appendChild(host);
  
  setTimeout(() => {
    toast.style.opacity = '1';
    toast.style.transform = 'translateY(0)';
  }, 100);
  
  const autoHideTimeout = setTimeout(() => {
    hideToast();
  }, 10000);
  
  closeBtn.onclick = () => {
    clearTimeout(autoHideTimeout);
    hideToast();
  };
  
  function hideToast() {
    toast.style.opacity = '0';
    toast.style.transform = 'translateY(-20px)';
    setTimeout(() => {
      host.remove();
    }, 300);
  }
}

// Check if we should show the reminder toast (once per day)
async function checkAndShowReminderToast() {
  const REMINDER_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000; // once a week - daily was too naggy

  try {
    const { lastReminderToastShown } = await chrome.storage.local.get('lastReminderToastShown');
    const now = Date.now();
    if (lastReminderToastShown && (now - lastReminderToastShown) < REMINDER_INTERVAL_MS) return;

    // Small random delay + re-check guards against several tabs opened at once all winning the race
    await new Promise(resolve => setTimeout(resolve, Math.random() * 500));
    const recheck = await chrome.storage.local.get('lastReminderToastShown');
    if (recheck.lastReminderToastShown && (Date.now() - recheck.lastReminderToastShown) < REMINDER_INTERVAL_MS) return;

    await chrome.storage.local.set({ lastReminderToastShown: Date.now() });
    showReminderToast();
  } catch (error) {
    // Don't show on error - defaulting to "always show" on failure is how this became too frequent
  }
}

// Show a small, non-intrusive toast reminder
function showReminderToast(message = 'Click the Just News icon to transform headlines') {
  document.querySelector('.just-news-toast-host')?.remove();
  const host = document.createElement('div');
  host.className = 'just-news-toast-host';
  host.style.cssText = `
    position: fixed !important;
    top: 4px !important;
    right: 20px !important;
    z-index: 2147483646 !important;
    pointer-events: auto !important;
  `;
  
  const toast = document.createElement('div');
  toast.style.cssText = `
    display: flex;
    align-items: center;
    gap: 8px;
    background: white;
    color: #333;
    padding: 8px 12px;
    border-radius: 8px;
    box-shadow: 0 2px 10px rgba(0, 0, 0, 0.15);
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    font-size: 12.5px;
    opacity: 0;
    transform: translateY(-20px);
    transition: all 0.3s ease;
    border-left: 3px solid #4285F4;
    max-width: 240px;
  `;
  
  const icon = document.createElement('img');
  icon.src = chrome.runtime.getURL('icons/icon48.png');
  icon.style.cssText = 'width: 18px; height: 18px; border-radius: 4px; flex-shrink: 0;';
  
  const text = document.createElement('span');
  text.textContent = message;
  text.style.cssText = 'flex: 1; line-height: 1.35;';
  
  const closeBtn = document.createElement('button');
  closeBtn.innerHTML = '&times;';
  closeBtn.style.cssText = `
    background: none;
    border: none;
    color: #999;
    font-size: 18px;
    cursor: pointer;
    padding: 0 0 0 8px;
    line-height: 1;
  `;
  closeBtn.onmouseover = () => closeBtn.style.color = '#666';
  closeBtn.onmouseout = () => closeBtn.style.color = '#999';
  
  toast.appendChild(icon);
  toast.appendChild(text);
  toast.appendChild(closeBtn);
  host.appendChild(toast);
  document.body.appendChild(host);
  
  setTimeout(() => {
    toast.style.opacity = '1';
    toast.style.transform = 'translateY(0)';
  }, 100);
  
  const autoHideTimeout = setTimeout(() => {
    hideToast();
  }, 6000);
  
  closeBtn.onclick = () => {
    clearTimeout(autoHideTimeout);
    hideToast();
  };
  
  function hideToast() {
    toast.style.opacity = '0';
    toast.style.transform = 'translateY(-20px)';
    setTimeout(() => {
      host.remove();
    }, 300);
  }
}

function createNotificationPrompt(message) {
  const overlay = document.createElement('div');
  overlay.style.cssText = `
    position: fixed;
    top: 0;
    left: 0;
    width: 100%;
    height: 100%;
    background: rgba(0, 0, 0, 0.5);
    display: flex;
    justify-content: center;
    align-items: center;
    z-index: 10000;
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    backdrop-filter: blur(3px);
    direction: ltr;
    color-scheme: light;
  `;

  const promptBox = document.createElement('div');
  promptBox.style.cssText = `
    background: white;
    padding: 28px 24px;
    border-radius: 12px;
    box-shadow: 0 8px 32px rgba(0, 0, 0, 0.2);
    width: 90%;
    max-width: 400px;
    box-sizing: border-box;
    animation: slideIn 0.3s ease;
    min-height: 160px;
    display: flex;
    flex-direction: column;
    justify-content: center;
    direction: ltr;
    text-align: left;
  `;

  const title = document.createElement('h3');
  title.textContent = message;
  title.style.cssText = `
    text-align: center;
    color: #333;
    margin: 0 0 20px 0;
    font-size: 16px;
    line-height: 1.6;
    font-weight: normal;
    white-space: pre-line;
    direction: ltr;
  `;

  const buttonContainer = document.createElement('div');
  buttonContainer.style.cssText = `
    display: flex;
    direction: ltr;
    justify-content: center;
    align-items: center;
    gap: 12px;
  `;

  if (message === "Daily limit reached. \n\nTo remove the limit, upgrade to premium!") {
    const upgradeButton = document.createElement('a');
    upgradeButton.href = 'https://tsurdan.github.io/Just-News/premium.html';
    upgradeButton.target = '_blank';
    upgradeButton.style.cssText = `
      position: relative;
      padding: 2px;
      border-radius: 30px;
      background: linear-gradient(135deg, #8A2BE2 0%, #58CC02 25%, #6200EE 50%, #58CC02 75%, #8A2BE2 100%);
      background-size: 300% 300%;
      animation: gradientShift 8s linear infinite;
      text-decoration: none;
      cursor: pointer;
      direction: ltr;
    `;

    const upgradeSpan = document.createElement('span');
    upgradeSpan.textContent = 'Upgrade to Premium';
    upgradeSpan.style.cssText = `
      display: block;
      background: transparent;
      color: white;
      padding: 10px 20px;
      border-radius: 28px;
      font-size: 14px;
      font-weight: 600;
      transition: all 0.3s ease;
      direction: ltr;
      text-align: center;
    `;

    upgradeButton.appendChild(upgradeSpan);
    upgradeButton.onmouseover = () => {
      upgradeSpan.style.background = 'white';
      upgradeSpan.style.color = '#6200EE';
    };
    upgradeButton.onmouseout = () => {
      upgradeSpan.style.background = 'transparent';
      upgradeSpan.style.color = 'white';
    };
    buttonContainer.appendChild(upgradeButton);
  }

  const cancelButton = document.createElement('button');
  cancelButton.textContent = 'OK';
  cancelButton.style.cssText = `
    background: #4285F4;
    color: white;
    border: none;
    padding: 10px 24px;
    border-radius: 6px;
    font-size: 14px;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.2s ease;
    direction: ltr;
  `;

  cancelButton.onmouseover = () => {
    cancelButton.style.background = '#1a73e8';
    cancelButton.style.transform = 'translateY(-1px)';
  };
  cancelButton.onmouseout = () => {
    cancelButton.style.background = '#4285F4';
    cancelButton.style.transform = 'translateY(0)';
  };

  const style = document.createElement('style');
  style.textContent = `
    @keyframes slideIn {
      from { transform: translateY(20px); opacity: 0; }
      to { transform: translateY(0); opacity: 1; }
    }
    @keyframes gradientShift {
      0% { background-position: 0% 50% }
      50% { background-position: 100% 50% }
      100% { background-position: 0% 50% }
    }
  `;
  document.head.appendChild(style);

  buttonContainer.appendChild(cancelButton);
  promptBox.appendChild(title);
  promptBox.appendChild(buttonContainer);
  overlay.appendChild(promptBox);

  return { overlay, cancelButton };
}

async function promptForApiKey(message, currentKey = '') {
  clearLoadingBadge();
  return new Promise((resolve, reject) => {
    const { overlay, input, submitButton, cancelButton } = createApiKeyPrompt(message, currentKey);
    document.body.appendChild(overlay);

    submitButton.onclick = async () => {
      const apiKey = input.value.trim();
      if (apiKey) {
        // This prompt only offers Gemini keys, so a previously selected provider must not stay active
        await chrome.storage.sync.set({ apiKey, apiProvider: DEFAULT_PROVIDER, model: DEFAULT_MODEL });
        // Show step 2: mode selection
        showModeSelectionStep(overlay, () => {
          summarizeHeadlines();
          resolve(apiKey);
        });
      } else {
        input.style.border = '1px solid red';
      }
    };

    cancelButton.onclick = () => {
      try {
        document.body.removeChild(overlay);
      } catch (error) {}
      resolve(null);
    };
  });
}

// Step 2: Mode selection after API key is saved
function showModeSelectionStep(overlay, onComplete) {
  // Clear the overlay content - find the direct child promptBox
  const promptBox = overlay.firstElementChild;
  if (!promptBox) return;
  promptBox.innerHTML = '';
  promptBox.style.animation = 'slideIn 0.3s ease';
  promptBox.style.maxWidth = '480px';

  const stepIndicator = document.createElement('div');
  stepIndicator.style.cssText = `
    text-align: center;
    font-size: 12px;
    color: #888;
    margin-bottom: 8px;
    letter-spacing: 0.5px;
  `;
  stepIndicator.textContent = 'STEP 2 OF 2';

  const title = document.createElement('h3');
  title.textContent = 'Choose Your Mode';
  title.style.cssText = `
    text-align: center;
    font-size: 18px;
    color: #333;
    font-weight: 700;
    margin-bottom: 8px;
    line-height: 1.3;
  `;

  const subtitle = document.createElement('p');
  subtitle.textContent = 'How should your headlines be rewritten?';
  subtitle.style.cssText = `
    text-align: center;
    font-size: 13px;
    color: #666;
    margin-bottom: 20px;
  `;

  const modesContainer = document.createElement('div');
  modesContainer.style.cssText = `
    display: flex;
    gap: 16px;
    justify-content: center;
    margin-bottom: 20px;
  `;

  const modes = [
    { id: 'robot', name: 'Robot', desc: 'Factual & objective', icon: 'robot' },
    { id: 'clean', name: 'Clean', desc: 'Family-friendly & ethical', icon: 'clean' }
  ];

  let selectedMode = 'robot';

  modes.forEach(mode => {
    const modeCard = document.createElement('div');
    modeCard.style.cssText = `
      flex: 1;
      max-width: 180px;
      padding: 20px 16px;
      border-radius: 12px;
      border: 2px solid ${mode.id === 'robot' ? '#4285F4' : '#e0e0e0'};
      background: ${mode.id === 'robot' ? '#f0f4ff' : 'white'};
      cursor: pointer;
      transition: all 0.2s ease;
      text-align: center;
      box-shadow: ${mode.id === 'robot' ? '0 4px 12px rgba(66, 133, 244, 0.2)' : '0 2px 8px rgba(0,0,0,0.05)'};
    `;

    const iconImg = document.createElement('img');
    iconImg.src = chrome.runtime.getURL('more-icons/' + mode.icon + '.png');
    iconImg.style.cssText = 'width: 44px; height: 44px; margin: 0 auto 8px auto; display: block;';
    iconImg.alt = mode.name;
    iconImg.onerror = () => { iconImg.style.display = 'none'; };
    const nameDiv = document.createElement('div');
    nameDiv.style.cssText = 'font-weight: 600; font-size: 15px; color: #333; margin-bottom: 4px;';
    nameDiv.textContent = mode.name;
    const descDiv = document.createElement('div');
    descDiv.style.cssText = 'font-size: 12px; color: #666;';
    descDiv.textContent = mode.desc;
    modeCard.appendChild(iconImg);
    modeCard.appendChild(nameDiv);
    modeCard.appendChild(descDiv);

    modeCard.onmouseover = () => {
      if (selectedMode !== mode.id) {
        modeCard.style.borderColor = '#4285F4';
        modeCard.style.transform = 'translateY(-2px)';
      }
    };
    modeCard.onmouseout = () => {
      if (selectedMode !== mode.id) {
        modeCard.style.borderColor = '#e0e0e0';
        modeCard.style.transform = 'translateY(0)';
      }
    };

    modeCard.onclick = () => {
      selectedMode = mode.id;
      // Update all cards
      modesContainer.querySelectorAll('div[data-mode]').forEach(card => {
        card.style.borderColor = '#e0e0e0';
        card.style.background = 'white';
        card.style.boxShadow = '0 2px 8px rgba(0,0,0,0.05)';
      });
      modeCard.style.borderColor = '#4285F4';
      modeCard.style.background = '#f0f4ff';
      modeCard.style.boxShadow = '0 4px 12px rgba(66, 133, 244, 0.2)';
    };

    modeCard.setAttribute('data-mode', mode.id);
    modesContainer.appendChild(modeCard);
  });

  const premiumHint = document.createElement('p');
  premiumHint.innerHTML = 'More modes available with <a href="https://tsurdan.github.io/Just-News/premium.html" target="_blank" style="color: #58CC02; font-weight: 600; text-decoration: none;">Premium</a>';
  premiumHint.style.cssText = `
    text-align: center;
    font-size: 12px;
    color: #888;
    margin-bottom: 20px;
  `;

  const statsRow = document.createElement('label');
  statsRow.style.cssText = `
    display: flex;
    justify-content: center;
    align-items: center;
    gap: 8px;
    margin: 0 0 16px;
    font-size: 12px;
    font-weight: 400;
    color: #666;
    cursor: pointer;
  `;
  const statsCheckbox = document.createElement('input');
  statsCheckbox.type = 'checkbox';
  statsCheckbox.style.cssText = 'appearance: auto; position: static; opacity: 1; width: 14px; height: 14px; margin: 0; flex-shrink: 0; accent-color: #4285F4; cursor: pointer;';
  const statsText = document.createElement('span');
  statsText.innerHTML = 'Share anonymous usage statistics (<a href="https://github.com/tsurdan/Just-News/blob/main/privacy%20policy.md#usage-statistics" target="_blank" style="color: #4285F4; text-decoration: none;">details</a>)';
  statsRow.appendChild(statsCheckbox);
  statsRow.appendChild(statsText);

  const doneButton = document.createElement('button');
  doneButton.textContent = "Let's Go!";
  doneButton.style.cssText = `
    display: block;
    width: 100%;
    background: #4285F4;
    color: white;
    border: none;
    padding: 14px 24px;
    border-radius: 8px;
    font-size: 15px;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.2s ease;
  `;

  doneButton.onmouseover = () => {
    doneButton.style.background = '#1a73e8';
    doneButton.style.transform = 'translateY(-1px)';
    doneButton.style.boxShadow = '0 4px 12px rgba(66, 133, 244, 0.3)';
  };
  doneButton.onmouseout = () => {
    doneButton.style.background = '#4285F4';
    doneButton.style.transform = 'translateY(0)';
    doneButton.style.boxShadow = 'none';
  };

  doneButton.onclick = async () => {
    // Save mode and its corresponding prompts
    const modePrompts = {
      robot: {
        systemPrompt: "Generate an objective, non-clickbait headline for a given article. Keep it robotic, purely informative, and in the article's language. Match the original title's length. If the original title asks a question, provide a direct answer. The goal is for the user to understand the article's main takeaway without needing to read it.",
        customPrompt: "Rewrite the headline, based on the article, with these rules:\n\n- Robotic, factual, no clickbait\n- Summarize the key point of the article\n- Be objective and informative\n Keep the original headline length and language"
      },
      clean: {
        systemPrompt: "You are a guardian of ethical and family-friendly speech according to Jewish laws of Lashon Hara (evil speech). You rewrite headlines to remove gossip, slander, negativity about individuals, harmful speech, profanity, swear words, violence, sexual content, and any content inappropriate for all ages. Focus on constructive, respectful, and clean language that avoids speaking negatively about people. Even don't write any name of person, just generalize it. Still make the headline informative and summarizing the main point of the article and facts, informative no clickbate, while adhering to these ethical guidelines.",
        customPrompt: "Rewrite this headline according to Jewish laws against Lashon Hara (evil speech) and remove all inappropriate content. Remove:\n- Gossip, slander, or negative speech about individuals\n- Profanity and swear words\n- Violent or graphic descriptions\n- Sexual content or references\n- Any content not suitable for all ages\n\nFocus only on essential facts presented respectfully and appropriately, informative no clickbate. If the article contains only inappropriate content with no constructive value, note that it violates speech ethics.\n\nYour answer must be in the original headline length and in the article language."
      }
    };
    const prompts = modePrompts[selectedMode] || modePrompts.robot;
    await chrome.storage.sync.set({
      characterMode: selectedMode,
      systemPrompt: prompts.systemPrompt,
      customPrompt: prompts.customPrompt,
      sendStats: statsCheckbox.checked
    });
    try {
      overlay.remove();
    } catch (e) {}
    onComplete();
  };

  promptBox.appendChild(stepIndicator);
  promptBox.appendChild(title);
  promptBox.appendChild(subtitle);
  promptBox.appendChild(modesContainer);
  promptBox.appendChild(premiumHint);
  promptBox.appendChild(statsRow);
  promptBox.appendChild(doneButton);
}

async function createNotification(message) {
  clearLoadingBadge();
  return new Promise((resolve, reject) => {
    const { overlay, cancelButton } = createNotificationPrompt(message);
    document.body.appendChild(overlay);

    cancelButton.onclick = () => {
      document.body.removeChild(overlay);
      resolve(null);
    };
  });
}

// Initialize cache cleanup on startup
cleanupCacheIfNeeded().catch(err => console.error('Initial cache cleanup failed:', err));

initializeContentScript();

// limit for non-premium users
const DAILY_LIMIT = 30;

// Firefox for Android has no badges
function setBadge(tabId, text) {
  try {
    browser.browserAction.setBadgeText({ tabId, text })?.catch(() => {});
    browser.browserAction.setBadgeBackgroundColor({ tabId, color: '#4285F4' })?.catch(() => {});
  } catch (error) {}
}

browser.browserAction.onClicked.addListener(async (tab) => {
  // Show loading badge
  setBadge(tab.id, '...');
  try {
    await browser.tabs.sendMessage(tab.id, { action: 'summarizeHeadlines' });
    countUsage({ clicks: 1 });
  } catch (error) {
    // No content script on this page (unsupported site), so nothing else will clear the badge
    setBadge(tab.id, '');
  }
});
const dl = 5 * 6;

// Gemini's free tier allows 15 requests per minute; stay a bit below it
const GEMINI_REQUESTS_PER_MINUTE = 12;
const DEFAULT_RATE_LIMIT_SECONDS = 20;
const OVERLOAD_STATUSES = [500, 502, 503, 504, 529]; // Temporary provider problems, worth trying again
const ARTICLE_TIMEOUT_MS = 10 * 1000;

// Storage updates run one at a time, otherwise parallel calls read the same value and overwrite each other
let storageQueue = Promise.resolve();

function runExclusive(task) {
  const result = storageQueue.then(task);
  storageQueue = result.catch(() => {});
  return result;
}

// Shared by all tabs, since they all use the same quota. Kept in storage because the service worker can be
// shut down between requests. Returns how long to wait before asking again, or 0 if the request may be sent now.
function reserveGeminiRequest() {
  return runExclusive(async () => {
    const { geminiRequests = [], geminiBlockedUntil = 0 } = await browser.storage.local.get(['geminiRequests', 'geminiBlockedUntil']);
    const now = Date.now();
    if (geminiBlockedUntil > now) {
      return { waitMs: geminiBlockedUntil - now };
    }

    const recent = geminiRequests.filter(time => time > now - 60000 && time <= now);
    if (recent.length >= GEMINI_REQUESTS_PER_MINUTE) {
      return { waitMs: recent[recent.length - GEMINI_REQUESTS_PER_MINUTE] + 60000 - now + 100 };
    }

    await browser.storage.local.set({ geminiRequests: [...recent, now] });
    return { waitMs: 0 };
  });
}

function blockGeminiRequests(seconds) {
  return runExclusive(() => browser.storage.local.set({ geminiBlockedUntil: Date.now() + seconds * 1000 }));
}

// Gemini reports the wait time and which quota was hit in the error body, other providers use the retry-after header
function parseRateLimit(response, data) {
  const details = Array.isArray(data?.error?.details) ? data.error.details : [];
  const retryDelay = details.find(detail => detail.retryDelay)?.retryDelay
    || response.headers.get('retry-after')
    || String(data?.error?.message || '').match(/retry in ([\d.]+)s/i)?.[1];
  const quotaIds = details.flatMap(detail => detail.violations || []).map(violation => violation.quotaId || '');
  return {
    isDaily: quotaIds.some(id => /PerDay/i.test(id)),
    retrySeconds: Math.ceil(parseFloat(retryDelay)) || null
  };
}

// Reads a streamed Gemini answer, calling onText with everything written so far each time an item may be complete.
// Returns the same shape as a regular Gemini response, plus incomplete: true if the answer was cut off by an error.
async function readGeminiStream(response, onText) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let text = '';
  let incomplete = false;

  const readLine = (line) => {
    if (!line.startsWith('data:')) return;
    const chunk = JSON.parse(line.slice(5));
    if (chunk.error) {
      throw OVERLOAD_STATUSES.includes(chunk.error.code)
        ? overloadedError(chunk.error.message)
        : new Error(chunk.error.message || 'Error fetching summary');
    }
    const parts = chunk.candidates?.[0]?.content?.parts || [];
    const added = parts.filter(part => !part.thought).map(part => part.text || '').join('');
    text += added;
    if (added.includes('}')) onText(text);
  };

  try {
    let done = false;
    while (!done) {
      const result = await reader.read();
      done = result.done;
      buffer += done ? decoder.decode() : decoder.decode(result.value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = done ? '' : lines.pop();
      lines.forEach(readLine);
    }
  } catch (error) {
    // If the connection breaks in the middle, what already arrived is still usable
    if (!text) throw error;
    incomplete = true;
  }
  return { candidates: [{ content: { parts: [{ text }] } }], incomplete };
}

function overloadedError(message) {
  const error = new Error(message || 'The AI service is overloaded');
  error.overloaded = true;
  return error;
}

function updateDailyUsage(update) {
  return runExclusive(async () => {
    const { dailyUsage = {} } = await browser.storage.local.get('dailyUsage');
    const today = new Date().toDateString();
    const count = dailyUsage[today] || 0;
    const { newCount, response } = update(count, today);
    if (newCount !== count) {
      // Writing only today's entry also drops old dates
      await browser.storage.local.set({ dailyUsage: { [today]: newCount } });
    }
    return response;
  });
}

// ============= USAGE STATISTICS =============
// Only for users who agreed to it. Totals of a whole day are sent once, without sites, headlines, keys or any user id.

const STATS_URL = 'https://us.aptabase.com/api/v0/events';
const STATS_APP_KEY = 'A-US-7434703902'; // Public by design, it can only be used to send events
const STATS_COUNTERS = ['clicks', 'headlines', 'cached', 'errors', 'rateLimits'];

// Firefox 140 and later also has a data permission of its own, which the user can turn off at any time
async function isDataCollectionAllowed() {
  const { data_collection: granted } = await browser.permissions.getAll();
  return !granted || granted.includes('technicalAndInteraction');
}

// Adds to today's totals, and sends the previous totals when a new day starts
async function countUsage(added = {}) {
  try {
    const settings = await browser.storage.sync.get(['sendStats', 'characterMode', 'apiProvider', 'premium', 'autoReplaceHeadlines']);
    if (settings.sendStats !== true || !(await isDataCollectionAllowed())) return;

    const finished = await runExclusive(async () => {
      const { usageStats } = await browser.storage.local.get('usageStats');
      const today = new Date().toDateString();
      const isNewDay = usageStats?.day !== today;
      const stats = isNewDay ? { day: today } : usageStats;
      STATS_COUNTERS.forEach(name => {
        stats[name] = (stats[name] || 0) + (Number(added[name]) || 0);
      });
      await browser.storage.local.set({ usageStats: stats });
      return isNewDay ? usageStats : null;
    });
    if (finished && STATS_COUNTERS.some(name => finished[name] > 0)) await sendUsage(finished, settings);
  } catch (error) {
    // Statistics must never get in the way of the extension itself
  }
}

// Firefox adds an address that is unique to each installation to every request. Without this rule it would work
// as a user id, so if the rule can't be added (before Firefox 113) nothing is sent.
function hideInstallationId() {
  return browser.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [1],
    addRules: [{
      id: 1,
      action: { type: 'modifyHeaders', requestHeaders: [{ header: 'origin', operation: 'remove' }] },
      condition: { requestDomains: [new URL(STATS_URL).hostname], resourceTypes: ['xmlhttprequest'], tabIds: [-1] }
    }]
  });
}

async function sendUsage(stats, settings) {
  await hideInstallationId();
  const manifest = browser.runtime.getManifest();
  const { installType } = await browser.management.getSelf();
  return fetch(STATS_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'App-Key': STATS_APP_KEY },
    credentials: 'omit',
    body: JSON.stringify([{
      timestamp: new Date().toISOString(),
      // Required by the service. A new random one each time, so days can't be linked to each other
      sessionId: `${Math.floor(Date.now() / 1000)}${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`,
      eventName: 'daily_usage',
      systemProps: {
        isDebug: installType === 'development', // Not installed from the store
        engineName: 'Firefox',
        appVersion: manifest.version,
        sdkVersion: 'just-news@1'
      },
      props: {
        clicks: stats.clicks,
        headlines: stats.headlines,
        cached: stats.cached,
        errors: stats.errors,
        rate_limits: stats.rateLimits,
        mode: settings.characterMode || 'robot',
        provider: settings.apiProvider || 'gemini',
        plan: settings.premium ? 'premium' : 'free',
        auto_mode: settings.premium && settings.autoReplaceHeadlines ? 'on' : 'off'
      }
    }])
  });
}

// Sends yesterday's totals even if the extension isn't used today
browser.runtime.onStartup.addListener(() => countUsage());

// Changing your mind also deletes what was counted and not sent yet
browser.permissions.onRemoved.addListener(({ data_collection: removed }) => {
  if (removed?.includes('technicalAndInteraction')) runExclusive(() => browser.storage.local.remove('usageStats'));
});
browser.storage.onChanged.addListener((changes, area) => {
  if (area === 'sync' && changes.sendStats && changes.sendStats.newValue !== true) {
    runExclusive(() => browser.storage.local.remove('usageStats'));
  }
});

async function fetchPage(url) {
  const load = async (address) => {
    const response = await fetch(address, { signal: AbortSignal.timeout(ARTICLE_TIMEOUT_MS) });
    return { ok: response.ok, status: response.status, html: await response.text() };
  };
  const page = await load(url);
  // X's short links redirect from inside the page, which fetch doesn't follow
  const target = new URL(url).hostname === 't.co' && page.html.match(/URL=(https?:\/\/[^"'>]+)/i)?.[1];
  return target ? load(target.replace(/&amp;/g, '&')) : page;
}

// Listen for messages from the content script
browser.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === 'fetchContent') {
    fetchPage(request.url)
      .then(({ ok, status, html }) => {
        if (html.includes("Please enable JS and disable any ad blocker")) {
          // Fallback to injecting script if direct fetch fails
          browser.scripting.executeScript(
            {
              target: { tabId: sender.tab.id },
              func: (url) => {
                return new Promise((resolve, reject) => {
                  const fetchContent = () => {
                    fetch(url)
                      .then(response => response.text())
                      .then(html => {
                        resolve(html);
                      })
                      .catch(error => {
                        reject('Error fetching article content: ' + error.message);
                      });
                  };

                  const checkReadyState = () => {
                    if (document.readyState === 'complete') {
                      fetchContent();
                    } else {
                      setTimeout(checkReadyState, 100);
                    }
                  };
                  checkReadyState();
                });
              },
              args: [request.url],
            }
          ).then(([result]) => {
            sendResponse(result?.result ? { html: result.result } : { error: 'Error fetching article content' });
          }, error => sendResponse({ error: error.message }));
        } else if (!ok) {
          // The body is an error page, not the article
          sendResponse({ error: `HTTP ${status}` });
        } else {
          sendResponse({ html: html });
        }
      })
      .catch(error => {
        sendResponse({ error: error.message });
      });
    return true; // Will respond asynchronously
  } else if (request.action === 'AIcall') {
    const apiKey = request.apiKey;
    const model = request.model;
    const apiProvider = request.apiProvider || "gemini";
    const systemPrompt = request.systemPrompt && request.systemPrompt.trim().length > 0
      ? request.systemPrompt
      : `Generate an objective, non-clickbait headline for a given article. Keep it robotic, purely informative, and in the article’s language. Match the original title's length. If the original title asks a question, provide a direct answer. The goal is for the user to understand the article’s main takeaway without needing to read it.`;

    // Set baseURL based on provider
    let baseURL;
    if (apiProvider === "groq") {
      baseURL = "https://api.groq.com/openai/v1/chat/completions";
    } else if (apiProvider === "openai") {
      baseURL = "https://api.openai.com/v1/chat/completions";
    } else if (apiProvider === "claude") {
      baseURL = "https://api.anthropic.com/v1/messages";
    } else if (apiProvider === "gemini") {
      // Gemini API key is in the URL as ?key=API_KEY
      baseURL = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
    } else {
      baseURL = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
    }

    let prompt = request.prompt;
    console.log(prompt);

    let body, headers;
    if (apiProvider === "claude") {
      body = JSON.stringify({
        model: model,
        max_tokens: 300,
        system: systemPrompt,
        messages: [{ role: "user", content: prompt }]
      });
      headers = {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01"
      };
    } else if (apiProvider === "gemini") {
      // Enforces the {new_headline, article_summary} shape at the API level instead of relying on prompt wording alone.
      // Field descriptions matter here: without them the model can emit a raw " for text like שב"כ,
      // which the JSON grammar reads as end-of-string and silently truncates the value.
      const noQuotes = 'Never use the " character in the text, because it ends the string early: use ״ in Hebrew abbreviations and “ ” for quotations.';
      const headlineSchema = {
        type: "OBJECT",
        properties: {
          new_headline: { type: "STRING", description: `The rewritten headline. ${noQuotes}` },
          article_summary: { type: "STRING", description: `The article summary. ${noQuotes}` }
        },
        required: ["new_headline", "article_summary"]
      };
      const batchSchema = {
        type: "ARRAY",
        items: {
          type: "OBJECT",
          properties: {
            id: { type: "INTEGER", description: "The id of the article this result belongs to." },
            ...headlineSchema.properties
          },
          required: ["id", ...headlineSchema.required]
        }
      };
      const batchSize = request.batchSize || 1;
      body = JSON.stringify({
        contents: [
          { role: "user", parts: [{ text: prompt }] }
        ],
        systemInstruction: { parts: [{ text: systemPrompt }] },
        generationConfig: {
          temperature: 0.0,
          topP: 0.4,
          maxOutputTokens: 500 * batchSize,
          responseMimeType: "application/json",
          responseSchema: batchSize > 1 ? batchSchema : headlineSchema
        }
      });
      headers = {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey
        // No Authorization header for Gemini, key is in URL
      };
    } else {
      // OpenAI, Groq (OpenAI compatible)
      // gpt-oss models spend tokens on hidden reasoning before content, so they need a bigger budget + low reasoning effort
      const isGptOss = typeof model === "string" && model.includes("gpt-oss");
      const requestBody = {
        model: model,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: prompt }
        ],
        temperature: 0.0,
        max_tokens: isGptOss ? 1200 : 300,
        top_p: 0.4,
        frequency_penalty: 0.0,
        presence_penalty: 0.0,
        // Prompt already asks for the {new_headline, article_summary} JSON shape; this enforces it at the API level
        response_format: { type: "json_object" }
      };
      if (isGptOss) {
        requestBody.reasoning_effort = "low";
      }
      body = JSON.stringify(requestBody);
      headers = {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${apiKey}`
      };
    }

    const useStream = apiProvider === "gemini" && !!request.streamId;
    if (useStream) {
      baseURL = `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse`;
    }
    const sendPartialText = (text) => {
      // The page may be gone by now. The complete text is also sent at the end, so a lost part is fine
      browser.tabs.sendMessage(sender.tab.id, { action: 'AIpartial', streamId: request.streamId, text }).catch(() => {});
    };

    fetch(baseURL, {
      method: "POST",
      headers: headers,
      body: body,
    })
      .then(async (response) => {
        const data = useStream && response.ok
          ? await readGeminiStream(response, sendPartialText)
          : await response.json().catch(() => ({}));
        return { response, data };
      })
      .then(async ({ response, data }) => {
        if (!response.ok) {
          const errMsg = (data && data.error && (data.error.message || data.error)) || '';
          if (response.status === 429) {
            const { isDaily, retrySeconds } = parseRateLimit(response, data);
            if (isDaily) {
              throw new Error('Rate limit. Daily quota reached');
            }
            const error = new Error(`Rate limit. Try again in ${retrySeconds || 'a few'} seconds`);
            if (apiProvider === "gemini") {
              // Hold back all tabs until Google accepts requests again
              await blockGeminiRequests(retrySeconds || DEFAULT_RATE_LIMIT_SECONDS);
              error.retryable = true;
            }
            throw error;
          }
          // Groq/OpenAI/Claude use 401 for a bad key; Gemini uses 400/403 with an "API key" message instead
          const isInvalidKey = response.status === 401
            || ((response.status === 400 || response.status === 403) && /api key/i.test(String(errMsg)));
          if (isInvalidKey) {
            throw new Error('Invalid API key');
          }
          if (OVERLOAD_STATUSES.includes(response.status)) {
            throw overloadedError(errMsg);
          }
          throw new Error(errMsg || 'Error fetching summary');
        }
        return data;
      })
      .then(data => {
        let summary;
        if (apiProvider === "claude") {
          summary = data.content?.[0]?.text || data.completion || "";
        } else if (apiProvider === "gemini") {
          summary = data.candidates?.[0]?.content?.parts?.[0]?.text || "";
        } else {
          summary = data.choices?.[0]?.message?.content || "";
        }
        // Don't clean the JSON - let content script parse it
        sendResponse({ summary: summary, incomplete: !!data.incomplete });
      })
      .catch(error => {
        sendResponse({ error: error.message, retryable: !!error.retryable, overloaded: !!error.overloaded });
      });
    return true; // Will respond asynchronously
  } else if (request.action === 'checkPremium') {
    // Check premium status from storage
    browser.storage.sync.get(['premium'], (result) => {
      sendResponse({ ipb: !!result.premium });
    });
    return true; // Will respond asynchronously
  } else if (request.action === 'headlineChanged') {
    // Remove loading badge when first headline changes
    setBadge(sender.tab.id, '');
    sendResponse({ status: 'badge cleared' });
    return;
  } else if (request.action === 'countUsage') {
    countUsage(request.counts).then(() => sendResponse({ status: 'counted' }));
    return true;
  } else if (request.action === 'reserveGeminiRequest') {
    reserveGeminiRequest().then(sendResponse, error => sendResponse({ error: error.message }));
    return true;
  } else if (request.action === 'reserveDailySlots') {
    updateDailyUsage((count, today) => {
      const granted = Math.min(request.count, Math.max(0, dl - count));
      return { newCount: count + granted, response: { granted, day: today } };
    }).then(sendResponse, error => sendResponse({ error: error.message }));
    return true;
  } else if (request.action === 'releaseDailySlots') {
    // Slots reserved before midnight must not be refunded to the new day
    updateDailyUsage((count, today) => ({
      newCount: request.day === today ? Math.max(0, count - request.count) : count,
      response: { released: true }
    })).then(sendResponse, error => sendResponse({ error: error.message }));
    return true;
  }
});

const REQUIRED_TOKEN = 'e23de-32dd3-d2fg3fw-f34f3w';

// Firefox pages can't message the add-on directly, so content.js passes it on from the success page
browser.runtime.onMessage.addListener((message, sender) => {
  if (message.type !== 'activatePremium' || message.token !== REQUIRED_TOKEN) return;
  browser.storage.sync.set({ premium: true });
  setTimeout(() => browser.runtime.openOptionsPage(), 10000);
});

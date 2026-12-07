import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * Replaces the uploaded n8n flow:
 * Publisher RSS feeds -> Gemini -> JSON validation -> Supabase Edge Function.
 * Secrets are supplied by GitHub Actions, never stored in this file.
 */

const MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
const ARTICLE_COUNT = 1; // Hard cap: one article per automation run.
const ARTICLE_TARGET_CHARS = Math.max(2500, positiveInteger(process.env.ARTICLE_TARGET_CHARS, 2500));
const MIN_SOURCE_EVIDENCE_CHARS = 2000;
const DAILY_PUBLISH_LIMIT = positiveInteger(process.env.DAILY_PUBLISH_LIMIT, 12);
const MIN_PUBLISH_INTERVAL_MINUTES = positiveInteger(process.env.MIN_PUBLISH_INTERVAL_MINUTES, 120);
const PUBLISH_TIME_ZONE = process.env.PUBLISH_TIME_ZONE || "Africa/Nairobi";
const PUBLISH_STATE_FILE = process.env.PUBLISH_STATE_FILE || ".github/publish-state/daily-count.json";
const PUBLISH_ENABLED = String(process.env.PUBLISH_ENABLED).toLowerCase() === "true";

function positiveInteger(value, fallback) {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function requiredEnv(name) {
  const value = process.env[name];
  if (!value || !value.trim()) {
    throw new Error(`Missing required GitHub secret/environment variable: ${name}`);
  }
  return value.trim();
}

function publishingDay() {
  const suppliedDay = process.env.PUBLISH_DAY || "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(suppliedDay)) return suppliedDay;

  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: PUBLISH_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return values.year + "-" + values.month + "-" + values.day;
}

async function readDailyPublishState() {
  const today = publishingDay();
  let raw;
  try {
    raw = await readFile(PUBLISH_STATE_FILE, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return { date: today, count: 0, lastPublishedAt: null };
    throw error;
  }

  let state;
  try {
    state = JSON.parse(raw);
  } catch {
    throw new Error("The daily publishing counter is invalid JSON. Refusing to publish until the counter can be read safely.");
  }
  if (!state || typeof state.date !== "string" || !Number.isInteger(state.count) || state.count < 0 ||
      (state.lastPublishedAt != null && (typeof state.lastPublishedAt !== "string" || !Number.isFinite(Date.parse(state.lastPublishedAt))))) {
    throw new Error("The daily publishing counter is malformed. Refusing to publish until it is repaired.");
  }
  return state.date === today
    ? { date: today, count: state.count, lastPublishedAt: state.lastPublishedAt || null }
    : { date: today, count: 0, lastPublishedAt: null };
}

async function ensureDailyPublishCapacity() {
  const state = await readDailyPublishState();
  if (state.count >= DAILY_PUBLISH_LIMIT) {
    console.log(`Daily publication limit reached for ${state.date}: ${state.count}/${DAILY_PUBLISH_LIMIT}. This run will not generate or publish another article.`);
    return false;
  }
  if (state.lastPublishedAt) {
    const nextEligibleAt = Date.parse(state.lastPublishedAt) + MIN_PUBLISH_INTERVAL_MINUTES * 60 * 1000;
    const remainingMs = nextEligibleAt - Date.now();
    if (remainingMs > 0) {
      console.log(`Publishing pace limit: the last article was reserved at ${state.lastPublishedAt}. The next article is eligible in about ${Math.ceil(remainingMs / 60000)} minute(s), at ${new Date(nextEligibleAt).toISOString()}.`);
      return false;
    }
  }
  console.log(`Daily publication capacity for ${state.date}: ${state.count}/${DAILY_PUBLISH_LIMIT} articles reserved; minimum spacing is ${MIN_PUBLISH_INTERVAL_MINUTES} minutes.`);
  return true;
}

async function reserveDailyPublishSlot() {
  const state = await readDailyPublishState();
  if (state.count >= DAILY_PUBLISH_LIMIT) {
    throw new Error(`Daily publication limit reached for ${state.date}: ${state.count}/${DAILY_PUBLISH_LIMIT}. Publishing is blocked.`);
  }
  const nextState = { date: state.date, count: state.count + 1, lastPublishedAt: new Date().toISOString() };
  await mkdir(dirname(PUBLISH_STATE_FILE), { recursive: true });
  await writeFile(PUBLISH_STATE_FILE, JSON.stringify(nextState, null, 2) + "\n", "utf8");
  console.log(`Reserved daily publication slot ${nextState.count}/${DAILY_PUBLISH_LIMIT} for ${nextState.date}.`);
}

async function fetchWithRetry(url, options = {}, label = "request", attempts = 5) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetch(url, options);
      if (response.ok) return response;

      const body = await response.text();
      const message = `${label} failed (HTTP ${response.status}): ${body.slice(0, 1200)}`;
      if ((response.status === 429 || response.status >= 500) && attempt < attempts) {
        await new Promise((resolve) => setTimeout(resolve, attempt * 2500));
        lastError = new Error(message);
        continue;
      }
      throw new Error(message);
    } catch (error) {
      lastError = error;
      if (attempt < attempts && !(error instanceof Error && /HTTP 4\d\d/.test(error.message) && !/HTTP 429/.test(error.message))) {
        await new Promise((resolve) => setTimeout(resolve, attempt * 2500));
        continue;
      }
      throw error;
    }
  }
  throw lastError ?? new Error(`${label} failed after retries.`);
}

function normalizedUrl(value) {
  if (typeof value !== "string" || !value.trim()) return "";
  try {
    const url = new URL(value.trim());
    url.hash = "";
    return url.toString().replace(/\/$/, "");
  } catch {
    return value.trim().replace(/\/$/, "");
  }
}

function parseModelJson(text, providerName = "AI provider") {
  const cleaned = String(text ?? "")
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/```\s*$/, "")
    .trim();
  let data;
  try {
    data = JSON.parse(cleaned);
  } catch (error) {
    throw new Error(providerName + " did not return valid JSON: " + error.message);
  }
  if (!Array.isArray(data)) data = Array.isArray(data?.articles) ? data.articles : [data];
  return data;
}

const RSS_FEEDS = [
  // United States: national headlines and public affairs.
  // CNN replaced its discontinued section feeds with a current CNN-hosted feed.
  { name: "CNN", url: "https://feeds.cnn.com/feed/faurecia/all.rss", category: "Politics", country: "United States" },
  // Yahoo Finance retired its general RSS endpoint; use current Yahoo Finance economy coverage via Google News RSS.
  { name: "Yahoo Finance", url: "https://news.google.com/rss/search?q=when:24h+site:finance.yahoo.com/economy&hl=en-US&gl=US&ceid=US:en", category: "Economy", country: "United States" },
  // Current ESPN.com RSS endpoints are used below; legacy sports.espn.go.com URLs were not parsed by the automation runtime.
  { name: "ESPN Top News", url: "https://www.espn.com/espn/rss/news", category: "Sports", country: "United States" },
  { name: "ESPN NFL", url: "https://www.espn.com/espn/rss/nfl/news", category: "Sports", country: "United States" },
  { name: "ESPN NBA", url: "https://www.espn.com/espn/rss/nba/news", category: "Sports", country: "United States" },
  { name: "ESPN MLB", url: "https://www.espn.com/espn/rss/mlb/news", category: "Sports", country: "United States" },
  { name: "ESPN NHL", url: "https://www.espn.com/espn/rss/nhl/news", category: "Sports", country: "United States" },
  { name: "ESPN College Football", url: "https://www.espn.com/espn/rss/ncf/news", category: "Sports", country: "United States" },
  { name: "ESPN College Basketball", url: "https://www.espn.com/espn/rss/ncb/news", category: "Sports", country: "United States" },
  { name: "NPR", url: "https://feeds.npr.org/1001/rss.xml", category: "Politics", country: "United States" },
  { name: "NBC News", url: "https://feeds.nbcnews.com/nbcnews/public/news", category: "Politics", country: "United States" },
  { name: "ABC News", url: "https://abcnews.go.com/abcnews/topstories", category: "Politics", country: "United States" },
  { name: "CBS News", url: "https://www.cbsnews.com/latest/rss/main", category: "Politics", country: "United States" },
  { name: "PBS NewsHour", url: "https://www.pbs.org/newshour/feeds/rss/headlines", category: "Politics", country: "United States" },
  { name: "Fox News", url: "https://moxie.foxnews.com/google-publisher/latest.xml", category: "Politics", country: "United States" },
  { name: "Politico", url: "https://rss.politico.com/politics-news.xml", category: "Politics", country: "United States" },
  { name: "The Hill", url: "https://thehill.com/feed/", category: "Politics", country: "United States" },
  { name: "Axios", url: "https://api.axios.com/feed/", category: "Politics", country: "United States" },



  { name: "NPR Politics", url: "https://feeds.npr.org/1014/rss.xml", category: "Politics", country: "United States" },
  { name: "New York Times US", url: "https://rss.nytimes.com/services/xml/rss/nyt/US.xml", category: "Politics", country: "United States" },
  { name: "New York Times Politics", url: "https://rss.nytimes.com/services/xml/rss/nyt/Politics.xml", category: "Politics", country: "United States" },
  { name: "Associated Press via Flipboard", url: "https://flipboard.com/@associatedpress/top-stories-u7govdf1z.rss", category: "Politics", country: "United States" },

  // United States: business, finance and the economy.
  { name: "CNBC Top News", url: "https://www.cnbc.com/id/100003114/device/rss/rss.html", category: "Economy", country: "United States" },
  { name: "CNBC Economy", url: "https://www.cnbc.com/id/20910258/device/rss/rss.html", category: "Economy", country: "United States" },
  { name: "New York Times Business", url: "https://rss.nytimes.com/services/xml/rss/nyt/Business.xml", category: "Economy", country: "United States" },
  { name: "MarketWatch Top Stories", url: "https://feeds.content.dowjones.io/public/rss/mw_topstories", category: "Economy", country: "United States" },
  { name: "Fortune", url: "https://fortune.com/feed/", category: "Economy", country: "United States" },


  // United States: technology, science and health.
  { name: "TechCrunch", url: "https://techcrunch.com/feed/", category: "Tech", country: "United States" },
  { name: "The Verge", url: "https://www.theverge.com/rss/index.xml", category: "Tech", country: "United States" },
  { name: "Wired", url: "https://www.wired.com/feed/rss", category: "Tech", country: "United States" },
  { name: "Ars Technica", url: "https://feeds.arstechnica.com/arstechnica/index", category: "Tech", country: "United States" },

  { name: "New York Times Technology", url: "https://rss.nytimes.com/services/xml/rss/nyt/Technology.xml", category: "Tech", country: "United States" },
  { name: "New York Times Science", url: "https://rss.nytimes.com/services/xml/rss/nyt/Science.xml", category: "Tech", country: "United States" },
  { name: "ScienceDaily", url: "https://www.sciencedaily.com/rss/top/science.xml", category: "Tech", country: "United States" },

  { name: "New York Times Health", url: "https://rss.nytimes.com/services/xml/rss/nyt/Health.xml", category: "Culture", country: "United States" },

  // United States: entertainment, film, television, music and culture.
  { name: "Variety", url: "https://variety.com/feed/", category: "Culture", country: "United States" },
  { name: "Deadline", url: "https://deadline.com/feed/", category: "Culture", country: "United States" },
  { name: "The Hollywood Reporter", url: "https://www.hollywoodreporter.com/feed/", category: "Culture", country: "United States" },
  { name: "Rolling Stone", url: "https://www.rollingstone.com/music/music-news/feed/", category: "Culture", country: "United States" },
  { name: "Billboard", url: "https://www.billboard.com/feed/", category: "Culture", country: "United States" },
  { name: "People", url: "https://people.com/feed/", category: "Culture", country: "United States" },
  { name: "New York Times Arts", url: "https://rss.nytimes.com/services/xml/rss/nyt/Arts.xml", category: "Culture", country: "United States" },
  { name: "New York Times Movies", url: "https://rss.nytimes.com/services/xml/rss/nyt/Movies.xml", category: "Culture", country: "United States" },


  // United States: sports across major leagues and college sports.







  { name: "Fox Sports", url: "https://feeds.foxnews.com/foxnews/sports", category: "Sports", country: "United States" },
  { name: "Yahoo Sports", url: "https://sports.yahoo.com/rss/", category: "Sports", country: "United States" },
  { name: "CBS Sports", url: "https://www.cbssports.com/rss/headlines/", category: "Sports", country: "United States" },
  { name: "New York Times Sports", url: "https://rss.nytimes.com/services/xml/rss/nyt/Sports.xml", category: "Sports", country: "United States" },


  // United Kingdom: national news, politics, business, technology, culture and sport.
  { name: "BBC World", url: "https://feeds.bbci.co.uk/news/world/rss.xml", category: "World", country: "United Kingdom" },
  { name: "BBC UK", url: "https://feeds.bbci.co.uk/news/uk/rss.xml", category: "World", country: "United Kingdom" },
  { name: "BBC Business", url: "https://feeds.bbci.co.uk/news/business/rss.xml", category: "Economy", country: "United Kingdom" },
  { name: "BBC Technology", url: "https://feeds.bbci.co.uk/news/technology/rss.xml", category: "Tech", country: "United Kingdom" },
  { name: "BBC Science and Environment", url: "https://feeds.bbci.co.uk/news/science_and_environment/rss.xml", category: "Tech", country: "United Kingdom" },
  { name: "BBC Entertainment and Arts", url: "https://feeds.bbci.co.uk/news/entertainment_and_arts/rss.xml", category: "Culture", country: "United Kingdom" },
  { name: "BBC Sport", url: "https://feeds.bbci.co.uk/sport/rss.xml", category: "Sports", country: "United Kingdom" },
  { name: "BBC Football", url: "https://feeds.bbci.co.uk/sport/football/rss.xml", category: "Sports", country: "United Kingdom" },
  { name: "The Guardian UK News", url: "https://www.theguardian.com/uk-news/rss", category: "World", country: "United Kingdom" },
  { name: "The Guardian UK Politics", url: "https://www.theguardian.com/politics/rss", category: "Politics", country: "United Kingdom" },
  { name: "The Guardian UK Business", url: "https://www.theguardian.com/uk/business/rss", category: "Economy", country: "United Kingdom" },
  { name: "The Guardian UK Technology", url: "https://www.theguardian.com/uk/technology/rss", category: "Tech", country: "United Kingdom" },
  { name: "The Guardian UK Culture", url: "https://www.theguardian.com/uk/culture/rss", category: "Culture", country: "United Kingdom" },
  { name: "The Guardian Football", url: "https://www.theguardian.com/football/rss", category: "Sports", country: "United Kingdom" },
  { name: "The Guardian UK Sport", url: "https://www.theguardian.com/uk/sport/rss", category: "Sports", country: "United Kingdom" },
  { name: "Sky News World", url: "https://feeds.skynews.com/feeds/rss/world.xml", category: "World", country: "United Kingdom" },
  { name: "Sky News UK", url: "https://feeds.skynews.com/feeds/rss/uk.xml", category: "World", country: "United Kingdom" },
  { name: "Sky News Business", url: "https://feeds.skynews.com/feeds/rss/business.xml", category: "Economy", country: "United Kingdom" },
  { name: "Sky News Politics", url: "https://feeds.skynews.com/feeds/rss/politics.xml", category: "Politics", country: "United Kingdom" },
  { name: "Sky News Technology", url: "https://feeds.skynews.com/feeds/rss/technology.xml", category: "Tech", country: "United Kingdom" },
  { name: "Sky News Entertainment", url: "https://feeds.skynews.com/feeds/rss/entertainment.xml", category: "Culture", country: "United Kingdom" },
  { name: "The Independent UK", url: "https://www.independent.co.uk/news/uk/rss", category: "World", country: "United Kingdom" },
  { name: "RTÉ News", url: "https://www.rte.ie/feeds/rss/?index=/news/", category: "World", country: "Ireland" },

  // Canada: national news, politics, business, technology, arts, health and sports.
  { name: "CBC Top Stories", url: "https://www.cbc.ca/webfeed/rss/rss-topstories", category: "World", country: "Canada" },
  { name: "CBC Canada", url: "https://www.cbc.ca/webfeed/rss/rss-canada", category: "World", country: "Canada" },
  { name: "CBC Politics", url: "https://www.cbc.ca/webfeed/rss/rss-politics", category: "Politics", country: "Canada" },
  { name: "CBC Business", url: "https://www.cbc.ca/webfeed/rss/rss-business", category: "Economy", country: "Canada" },
  { name: "CBC Technology", url: "https://www.cbc.ca/webfeed/rss/rss-technology", category: "Tech", country: "Canada" },
  { name: "CBC Arts", url: "https://www.cbc.ca/webfeed/rss/rss-arts", category: "Culture", country: "Canada" },
  { name: "CBC Health", url: "https://www.cbc.ca/webfeed/rss/rss-health", category: "Culture", country: "Canada" },
  { name: "CBC Sports", url: "https://www.cbc.ca/webfeed/rss/rss-sports", category: "Sports", country: "Canada" },
  { name: "CBC NHL", url: "https://www.cbc.ca/webfeed/rss/rss-sports-nhl", category: "Sports", country: "Canada" },
  { name: "CBC NBA", url: "https://www.cbc.ca/webfeed/rss/rss-sports-nba", category: "Sports", country: "Canada" },
  { name: "CBC Soccer", url: "https://www.cbc.ca/webfeed/rss/rss-sports-soccer", category: "Sports", country: "Canada" },
  { name: "CTV News Canada", url: "https://www.ctvnews.ca/rss/ctvnews-ca-top-stories-public-rss-1.822009", category: "World", country: "Canada" },
  { name: "Global News Canada", url: "https://globalnews.ca/feed/", category: "World", country: "Canada" },
  { name: "Financial Post", url: "https://financialpost.com/feed/", category: "Economy", country: "Canada" },
  { name: "National Post", url: "https://nationalpost.com/feed/", category: "World", country: "Canada" },

  // Additional Canadian regional and specialist coverage from Global News.
  { name: "Global News BC", url: "https://globalnews.ca/bc/feed/", category: "World", country: "Canada" },
  { name: "Global News Calgary", url: "https://globalnews.ca/calgary/feed/", category: "World", country: "Canada" },
  { name: "Global News Edmonton", url: "https://globalnews.ca/edmonton/feed/", category: "World", country: "Canada" },
  { name: "Global News Halifax", url: "https://globalnews.ca/halifax/feed/", category: "World", country: "Canada" },
  { name: "Global News Montreal", url: "https://globalnews.ca/montreal/feed/", category: "World", country: "Canada" },
  { name: "Global News Ottawa", url: "https://globalnews.ca/ottawa/feed/", category: "World", country: "Canada" },
  { name: "Global News Toronto", url: "https://globalnews.ca/toronto/feed/", category: "World", country: "Canada" },
  { name: "Global News Winnipeg", url: "https://globalnews.ca/winnipeg/feed/", category: "World", country: "Canada" },
  { name: "Global News Politics", url: "https://globalnews.ca/politics/feed/", category: "Politics", country: "Canada" },
  { name: "Global News Money", url: "https://globalnews.ca/money/feed/", category: "Economy", country: "Canada" },
  { name: "Global News Health", url: "https://globalnews.ca/health/feed/", category: "Culture", country: "Canada" },
  { name: "Global News Entertainment", url: "https://globalnews.ca/entertainment/feed/", category: "Culture", country: "Canada" },
  { name: "Global News Sports", url: "https://globalnews.ca/sports/feed/", category: "Sports", country: "Canada" },
  { name: "Global News Environment", url: "https://globalnews.ca/environment/feed/", category: "Tech", country: "Canada" },
  { name: "CBC World", url: "https://www.cbc.ca/webfeed/rss/rss-world", category: "World", country: "Canada" },

  // Australia: national news, business, technology, culture and sport.
  { name: "ABC News Australia", url: "https://www.abc.net.au/news/feed/51120/rss.xml", category: "World", country: "Australia" },
  { name: "ABC News Australia Top Stories", url: "https://www.abc.net.au/news/feed/1948/rss.xml", category: "World", country: "Australia" },
  { name: "The Guardian Australia News", url: "https://www.theguardian.com/australia-news/rss", category: "World", country: "Australia" },
  { name: "The Guardian Australia Business", url: "https://www.theguardian.com/au/business/rss", category: "Economy", country: "Australia" },
  { name: "The Guardian Australia Technology", url: "https://www.theguardian.com/au/technology/rss", category: "Tech", country: "Australia" },
  { name: "The Guardian Australia Culture", url: "https://www.theguardian.com/au/culture/rss", category: "Culture", country: "Australia" },
  { name: "The Guardian Australia Sport", url: "https://www.theguardian.com/au/sport/rss", category: "Sports", country: "Australia" },
  { name: "The Guardian Australia Football", url: "https://www.theguardian.com/football/rss", category: "Sports", country: "Australia" },
  { name: "Sydney Morning Herald", url: "https://www.smh.com.au/rss/feed.xml", category: "World", country: "Australia" },
  { name: "The Age Australia", url: "https://www.theage.com.au/rss/feed.xml", category: "World", country: "Australia" },
  { name: "SBS News Australia", url: "https://www.sbs.com.au/news/feed", category: "World", country: "Australia" },

  { name: "BBC England", url: "https://feeds.bbci.co.uk/news/england/rss.xml", category: "World", country: "United Kingdom" },
  { name: "BBC Scotland", url: "https://feeds.bbci.co.uk/news/scotland/rss.xml", category: "World", country: "United Kingdom" },
  { name: "BBC Wales", url: "https://feeds.bbci.co.uk/news/wales/rss.xml", category: "World", country: "United Kingdom" },

  // Additional UK coverage: devolved nations, public services and specialist sport.
  { name: "BBC Northern Ireland", url: "https://feeds.bbci.co.uk/news/northern_ireland/rss.xml", category: "World", country: "United Kingdom" },
  { name: "BBC Politics", url: "https://feeds.bbci.co.uk/news/politics/rss.xml", category: "Politics", country: "United Kingdom" },
  { name: "BBC Health", url: "https://feeds.bbci.co.uk/news/health/rss.xml", category: "Culture", country: "United Kingdom" },
  { name: "BBC Education", url: "https://feeds.bbci.co.uk/news/education/rss.xml", category: "Culture", country: "United Kingdom" },
  { name: "BBC Cricket", url: "https://feeds.bbci.co.uk/sport/cricket/rss.xml", category: "Sports", country: "United Kingdom" },
  { name: "BBC Golf", url: "https://feeds.bbci.co.uk/sport/golf/rss.xml", category: "Sports", country: "United Kingdom" },
  { name: "BBC Rugby Union", url: "https://feeds.bbci.co.uk/sport/rugby-union/rss.xml", category: "Sports", country: "United Kingdom" },

  // Additional Australian national, state, politics, science, culture and sport feeds.
  { name: "ABC Australia Politics", url: "https://www.abc.net.au/news/feed/1534/rss.xml", category: "Politics", country: "Australia" },
  { name: "ABC Australia Sport", url: "https://www.abc.net.au/news/feed/2942460/rss.xml", category: "Sports", country: "Australia" },
  { name: "ABC Australia Science", url: "https://www.abc.net.au/news/feed/8132426/rss.xml", category: "Tech", country: "Australia" },
  { name: "ABC Australia Health", url: "https://www.abc.net.au/news/feed/9167762/rss.xml", category: "Culture", country: "Australia" },
  { name: "ABC Australia Arts and Entertainment", url: "https://www.abc.net.au/news/feed/472/rss.xml", category: "Culture", country: "Australia" },
  { name: "ABC Australia Queensland", url: "https://www.abc.net.au/news/feed/5555988/rss.xml", category: "World", country: "Australia" },
  { name: "ABC Australia Adelaide", url: "https://www.abc.net.au/news/feed/8057540/rss.xml", category: "World", country: "Australia" },
  { name: "ABC Australia Brisbane", url: "https://www.abc.net.au/news/feed/8053540/rss.xml", category: "World", country: "Australia" },
  { name: "ABC Australia Canberra", url: "https://www.abc.net.au/news/feed/8057234/rss.xml", category: "World", country: "Australia" },
  { name: "ABC Australia Darwin", url: "https://www.abc.net.au/news/feed/8057648/rss.xml", category: "World", country: "Australia" },
  { name: "ABC Australia Hobart", url: "https://www.abc.net.au/news/feed/8054562/rss.xml", category: "World", country: "Australia" },
  { name: "ABC Australia Melbourne", url: "https://www.abc.net.au/news/feed/8057136/rss.xml", category: "World", country: "Australia" },
  { name: "ABC Australia Perth", url: "https://www.abc.net.au/news/feed/8057096/rss.xml", category: "World", country: "Australia" },
  { name: "ABC Australia Sydney", url: "https://www.abc.net.au/news/feed/8055316/rss.xml", category: "World", country: "Australia" },

  // New Zealand.
  { name: "RNZ", url: "https://www.rnz.co.nz/rss/national.xml", category: "World", country: "New Zealand" },

  // Continental Europe.
  { name: "Deutsche Welle", url: "https://rss.dw.com/xml/rss-en-all", category: "World", country: "Germany" },
  { name: "tagesschau", url: "https://www.tagesschau.de/index~rss2.xml", category: "World", country: "Germany" },
  { name: "France 24", url: "https://www.france24.com/en/rss", category: "World", country: "France" },
  { name: "Le Monde English", url: "https://www.lemonde.fr/en/rss/une.xml", category: "World", country: "France" },
  { name: "ARTE News", url: "https://www.arte.tv/sites/news/feed/", category: "World", country: "France" },
  { name: "Euronews", url: "https://www.euronews.com/rss", category: "World", country: "European Union" },
  { name: "Politico Europe", url: "https://www.politico.eu/feed/", category: "World", country: "European Union" },
  { name: "NOS News", url: "https://feeds.nos.nl/nosnieuwsalgemeen", category: "World", country: "Netherlands" },
  { name: "ANSA English", url: "https://www.ansa.it/english/news/english_rss.xml", category: "World", country: "Italy" },

  // Asia-Pacific and international publishers.
  { name: "NHK World", url: "https://www3.nhk.or.jp/rssxml/news/globalnewsroom.xml", category: "World", country: "Japan" },
  { name: "CNA", url: "https://www.channelnewsasia.com/api/v1/rss-outbound-feed?_format=xml", category: "World", country: "Singapore" },
  { name: "Yonhap News", url: "https://en.yna.co.kr/RSS/news.xml", category: "World", country: "South Korea" },
  { name: "Times of India", url: "https://timesofindia.indiatimes.com/rssfeedstopstories.cms", category: "World", country: "India" },
  { name: "Al Jazeera English", url: "https://www.aljazeera.com/xml/rss/all.xml", category: "World", country: "Qatar" },
  { name: "TRT World", url: "https://www.trtworld.com/rss", category: "World", country: "Türkiye" },
];

function decodeXml(value = "") {
  return value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}

function cleanFeedText(value = "") {
  return decodeXml(value)
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

function isUsableArticleImage(value) {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" || !url.hostname || url.username || url.password) return false;
    if (/(?:^|[\/_-])(?:logo|avatar|favicon|sprite|placeholder|spacer|tracking[-_]?pixel)(?:[\/_-]|$)/i.test(url.pathname)) return false;
    if (/\.(?:svg|gif|ico)(?:[?#]|$)/i.test(url.pathname)) return false;
    return true;
  } catch {
    return false;
  }
}
function isPromotionalStory(article) {
  const text = [article?.title, article?.description, article?.url].filter(Boolean).join(" ");
  let pathname = "";
  try { pathname = new URL(article?.url || "").pathname.toLowerCase(); } catch { /* invalid URLs are rejected elsewhere */ }
  if (/\/(?:betting|sportsbook|casino|deals|shopping|gift-guides|buying-guides)(?:\/|$)/i.test(pathname)) return true;

  const bettingPromotion =
    /\b(?:sportsbook|sports betting|casino)\b.{0,100}\b(?:bonuses?|promos?|offers?|claim up to|free bets?)\b/i.test(text) ||
    /\b(?:claim up to \$?[\d,]+|free bets?|promo codes?)\b/i.test(text);
  const shoppingPromotion =
    /\b(?:black friday|cyber monday|prime day)\b.{0,100}\b(?:deals?|discounts?|offers?|price cuts?)\b/i.test(text) ||
    /\b(?:best deals?|deal roundup|deals roundup|deals you can|discount codes?|coupon codes?|gift guides?|shopping guides?|buying guides?|where to buy|what to buy|products worth buying|price comparison|price tracker)\b/i.test(text);
  return bettingPromotion || shoppingPromotion;
}

function plainDescriptionText(value) {
  return String(value || "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]*>/g, " ")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/[#*_>`]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function hasCompleteSeoEnding(value) {
  const text = String(value || "").trim().replace(/[”’"')\]]+$/u, "").trim();
  if (!/[.!?]$/.test(text) || /(?:…|\.\.\.)$/.test(text)) return false;
  return !/\b(?:U\.S|U\.K|Mr|Mrs|Ms|Dr|Sen|Rep|Gov|Prof|St|Jr|Sr|vs|No|Inc|Ltd|Co|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec|e\.g|i\.e)\.$/i.test(text);
}

function completeArticleSentences(value) {
  const marker = "__USA_DOT__";
  const protectedText = plainDescriptionText(value).replace(
    /\b(?:U\.S|U\.K|Mr|Mrs|Ms|Dr|Sen|Rep|Gov|Prof|St|Jr|Sr|vs|No|Inc|Ltd|Co|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec|e\.g|i\.e)\./gi,
    (match) => match.replace(/\./g, marker)
  );
  return (protectedText.match(/[^.!?]+[.!?]+[”’"'\)\]]*(?=\s|$)|[^.!?]+$/g) || [])
    .map((sentence) => sentence.replaceAll(marker, ".").trim())
    .filter((sentence) => hasCompleteSeoEnding(sentence));
}

function isValidSeoDescription(value) {
  const text = plainDescriptionText(value);
  const normalized = text.toLowerCase().replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
  const words = normalized.split(" ").filter(Boolean);
  const repeatedFourWordPhrase = new Set(
    words.slice(0, -3).map((_, index) => words.slice(index, index + 4).join(" "))
  ).size < Math.max(1, words.length - 5);
  const genericOrPadded = /\b(?:current ad|advertisement|sponsored content|subscribe now|sign up now|download our app|click here to continue|in today's (?:fast paced|rapidly changing|ever changing) world|only time will tell|it remains to be seen|as the situation continues to unfold|the implications are far reaching|at the end of the day|this serves as a reminder)\b/i.test(text);
  return text.length >= 140 && text.length <= 155 &&
    hasCompleteSeoEnding(text) &&
    !/(?:…|\.\.\.)$/.test(text) &&
    !genericOrPadded &&
    !repeatedFourWordPhrase;
}

function descriptionMatchesArticle(description, title, content) {
  const stopWords = new Set([
    "about", "after", "again", "against", "also", "among", "around", "because",
    "before", "being", "between", "both", "during", "each", "from", "have",
    "into", "just", "more", "most", "other", "over", "since", "some", "than",
    "that", "their", "them", "then", "there", "these", "they", "this", "those",
    "through", "under", "very", "were", "what", "when", "where", "which",
    "while", "with", "within", "without", "year", "years", "according", "reports",
    "reported", "report", "says", "said", "latest", "news", "today"
  ]);
  const descriptionTerms = [...new Set(
    (plainDescriptionText(description).toLowerCase().match(/[a-z0-9]{4,}/g) || [])
      .filter((term) => !stopWords.has(term))
  )];
  if (descriptionTerms.length < 5) return false;

  const sourceTerms = new Set(
    plainDescriptionText(title + " " + content).toLowerCase().match(/[a-z0-9]{4,}/g) || []
  );
  const matched = descriptionTerms.filter((term) => sourceTerms.has(term)).length;
  const minimumMatches = Math.min(descriptionTerms.length, Math.max(3, Math.ceil(descriptionTerms.length * 0.5)));
  return matched >= minimumMatches;
}

function normalizeSeoDescription(candidate, content, title = "") {
  const candidateText = plainDescriptionText(candidate);
  // A correctly sized sentence is accepted only when its wording is demonstrably
  // tied to this headline and article, not merely because the character count fits.
  if (isValidSeoDescription(candidateText) && descriptionMatchesArticle(candidateText, title, content)) {
    return candidateText;
  }

  const sentences = completeArticleSentences(content);
  // Recover an extractive description from the article itself when a provider's
  // metadata is too long, incomplete, generic, or semantically mismatched.
  for (let start = 0; start < Math.min(sentences.length, 12); start += 1) {
    let combined = "";
    for (let end = start; end < Math.min(sentences.length, start + 4); end += 1) {
      combined = combined ? combined + " " + sentences[end] : sentences[end];
      if (isValidSeoDescription(combined) && descriptionMatchesArticle(combined, title, content)) return combined;
      if (combined.length > 155) break;
    }
  }
  return "";
}

function getXmlTag(block, tagNames) {
  for (const tag of tagNames) {
    const match = block.match(new RegExp("<" + tag + "\\b[^>]*>([\\s\\S]*?)<\\/" + tag + "\\s*>", "i"));
    if (match) return match[1].trim();
  }
  return "";
}

function extractArticleText(html) {
  const jsonLdBodies = [...html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)]
    .map((match) => match[1])
    .flatMap((raw) => {
      try {
        const parsed = JSON.parse(raw);
        const objects = Array.isArray(parsed) ? parsed : [parsed, ...(parsed["@graph"] || [])];
        return objects.map((item) => item?.articleBody || "").filter(Boolean);
      } catch { return []; }
    });
  const articleBody = jsonLdBodies.join(" ");
  const articleHtml = html.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i)?.[1] || "";
  const raw = articleBody || articleHtml || html;
  return cleanFeedText(raw
    .replace(/<(script|style|nav|footer|header|aside|form)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--([\s\S]*?)-->/g, " ")
  ).slice(0, 6000);
}

function extractArticleImage(html, pageUrl) {
  const values = [];
  const add = (value) => {
    if (typeof value !== "string" || !value.trim()) return;
    const candidate = decodeXml(value.trim()).replace(/^["']|["']$/g, "");
    if (!candidate || /^(?:data:|blob:|javascript:)/i.test(candidate)) return;
    let url;
    try { url = new URL(candidate, pageUrl); } catch { return; }
    if (!isUsableArticleImage(url.toString())) return;
    const normalized = url.toString();
    if (!values.includes(normalized)) values.push(normalized);
  };
  const attributes = (tag) => Object.fromEntries(
    [...tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)]
      .map((match) => [match[1].toLowerCase(), match[2] ?? match[3] ?? match[4] ?? ""])
  );
  for (const match of html.matchAll(/<meta\b[^>]*>/ig)) {
    const attrs = attributes(match[0]);
    const key = String(attrs.property || attrs.name || "").toLowerCase();
    if (/^(?:og:image(?::url)?|twitter:image(?::src)?)$/.test(key)) add(attrs.content);
  }
  for (const match of html.matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/ig)) {
    try {
      const parsed = JSON.parse(match[1]);
      const queue = Array.isArray(parsed) ? [...parsed] : [parsed];
      while (queue.length) {
        const item = queue.shift();
        if (!item || typeof item !== "object") continue;
        if (Array.isArray(item)) { queue.push(...item); continue; }
        for (const key of ["@graph", "image", "thumbnailUrl", "primaryImageOfPage", "associatedMedia"]) {
          const value = item[key];
          if (Array.isArray(value)) queue.push(...value);
          else if (value && typeof value === "object") queue.push(value);
          else if (typeof value === "string") add(value);
        }
        for (const key of ["url", "contentUrl"]) if (typeof item[key] === "string") add(item[key]);
      }
    } catch { /* Ignore invalid publisher metadata. */ }
  }
  const articleHtml = html.match(/<(?:article|main)\b[^>]*>([\s\S]*?)<\/(?:article|main)>/i)?.[1] || html;
  for (const match of articleHtml.matchAll(/<(?:img|source)\b[^>]*>/ig)) {
    const attrs = attributes(match[0]);
    for (const key of ["src", "data-src", "data-original", "data-lazy-src", "data-image", "content"]) add(attrs[key]);
    for (const key of ["srcset", "data-srcset"]) {
      for (const candidate of String(attrs[key] || "").split(",").map((part) => part.trim().split(/\s+/)[0])) add(candidate);
    }
  }
  return values[0] || null;
}
async function backfillMissingArticleImages(functionUrl, bearerToken) {
  const lookupUrl = new URL(functionUrl);
  lookupUrl.searchParams.set('missing_images', 'true');
  const lookup = await fetchWithRetry(lookupUrl.toString(), {
    method: 'GET',
    headers: { Authorization: 'Bearer ' + bearerToken, Accept: 'application/json' },
  }, 'Missing article image lookup', 2);
  const payload = await lookup.json();
  const missing = Array.isArray(payload?.articles) ? payload.articles : [];
  if (!missing.length) { console.log('Image backfill: no existing articles are missing images.'); return; }
  console.log('Image backfill: checking ' + missing.length + ' existing article(s) without images.');
  const updates = (await Promise.all(missing.map(async (article) => {
    if (!article?.id || !article?.source_url || !/^https?:\/\//i.test(article.source_url)) return null;
    try {
      const response = await fetch(article.source_url, {
        headers: { Accept: 'text/html,application/xhtml+xml', 'User-Agent': 'Mozilla/5.0 (compatible; USADailyNewsBot/1.0)' },
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) return null;
      const html = (await response.text()).slice(0, 1000000);
      const publisherImageUrl = extractArticleImage(html, article.source_url);
      const imageUrl = publisherImageUrl || "https://usadailynews.space/substack-fallback.webp";
      if (publisherImageUrl) {
        console.log('Recovered publisher image for existing article ' + article.id + '.');
      } else {
        console.warn('No usable publisher image found for existing article ' + article.id + '; assigning the USA Daily News fallback image.');
      }
      return { id: article.id, image_url: imageUrl };
    } catch (error) {
      console.warn('Image recovery failed for existing article ' + article.id + ': ' + (error?.message || error));
      return null;
    }
  }))).filter(Boolean);
  if (!updates.length) { console.log('Image backfill: no publisher images could be recovered.'); return; }
  const saved = await fetchWithRetry(functionUrl, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + bearerToken, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ image_updates: updates }),
  }, 'Save recovered article images', 2);
  const result = await saved.json();
  console.log('Image backfill saved ' + Number(result.updated || 0) + ' of ' + updates.length + ' recovered image(s).');
  if (result.rejected?.length) console.warn('Image backfill rejections: ' + JSON.stringify(result.rejected.slice(0, 5)));
}
async function enrichSourceArticles(articles) {
  const selected = [];
  for (const feed of RSS_FEEDS) {
    // Try up to ten newest stories per feed, subject to the overall balanced candidate limits below.
    selected.push(...articles.filter((item) => item.source?.name === feed.name).slice(0, 10));
  }
  // Keep the load on publishers controlled instead of opening every article page at once.
  const enriched = new Array(selected.length);
  let cursor = 0;
  async function worker() {
    while (cursor < selected.length) {
      const index = cursor++;
      const article = selected[index];
      try {
        const response = await fetchWithRetry(article.url, {
          headers: {
            Accept: "text/html,application/xhtml+xml",
            "User-Agent": "USA-Daily-News-Article-Reader/1.0 (+https://usadailynews.space)",
          },
          signal: AbortSignal.timeout(10000),
        }, "Publisher article page", 1);
        const html = (await response.text()).slice(0, 1000000);
        const articleText = extractArticleText(html);
        const pageImage = article.urlToImage || extractArticleImage(html, article.url);
        if (!article.urlToImage && pageImage) console.log("Recovered publisher image for: " + article.title);
        enriched[index] = { ...article, urlToImage: pageImage, article_text: articleText.length >= 500 ? articleText : "" };
      } catch (error) {
        const message = String(error?.message || error);
        if (/HTTP 403/.test(message)) {
          console.warn("Publisher article-page access was denied (HTTP 403) by " + article.source?.name + ". No access workaround will be attempted; this story can qualify only if its own RSS text meets the evidence threshold: " + article.title);
        } else {
          console.warn("Could not retrieve full article text for " + article.source?.name + ": " + message);
        }
        // Keep only the publisher's supplied RSS text; the evidence gate below decides
        // whether that public excerpt is substantial enough to support publication.
        enriched[index] = { ...article, article_text: "" };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(8, selected.length) }, () => worker()));
  const byUrl = new Map(enriched.filter(Boolean).map((item) => [normalizedUrl(item.url), item]));
  return articles.map((item) => byUrl.get(normalizedUrl(item.url)) || item);
}

function titleTokens(value) {
  return new Set(String(value || "").toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter((word) => word.length > 3));
}

function relatedCoverageFor(article, allArticles) {
  const own = titleTokens(article.title);
  if (!own.size) return [];
  return allArticles
    .filter((other) => other.url !== article.url && other.source?.name !== article.source?.name)
    .map((other) => {
      const tokens = titleTokens(other.title);
      const overlap = [...own].filter((token) => tokens.has(token)).length / own.size;
      return { other, overlap };
    })
    .filter((item) => item.overlap >= 0.35)
    .sort((a, b) => b.overlap - a.overlap)
    .slice(0, 3)
    .map(({ other }) => ({ source: other.source?.name, title: other.title, summary: other.description, url: other.url }));
}

function sourceEvidenceText(article) {
  // The RSS publication timestamp is trusted source metadata. Include it so
  // dates/years in an article can be checked against the publisher's feed date
  // instead of being falsely rejected as unsupported numbers.
  return [article.title, article.description, article.content, article.article_text, article.publishedAt]
    .filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
}

function highImpactTopic(generatedText, headline = "") {
  const groups = [
    // Hold reports about actual deaths and fatal incidents. Scientific or
    // archaeological stories about ancient remains/long-extinct populations
    // can mention death without reporting a current fatality event.
    ["death or fatality", /\b(died|death(?!\s+(?:row|penalty|sentence))|dead|killed|kills|fatal|fatalities)\b/i],
    ["injury or hospitalization", /\b(injured|wounded|hospitali[sz]ed|critical condition|surgery)\b/i],
    ["arrest or detention", /\b(arrested|detained|taken into custody)\b/i],
    ["criminal charge or conviction", /\b(charged|indicted|convicted|sentenced|acquitted)\b/i],
    ["court ruling", /\b(court ruling|judge (?:rules?|ruled)|court (?:rules?|ruled)|court blocked|throws? out (?:the )?(?:case|lawsuit|challenge)|dismissed (?:the )?(?:case|lawsuit|charges)|overturned (?:the )?(?:ruling|decision|verdict)|injunction)\b/i],
    ["election result", /\b(?:election\s+(?:results?|winner)|(?:won|wins|lost|loses|defeated)\s+(?:the\s+)?(?:(?:presidential|gubernatorial|mayoral|senate|congressional)\s+)?(?:election|race|primary|runoff)|elects?\s+(?:(?:the|its|his|her|their)\s+)?(?:(?:first|new)\s+)?(?:(?:woman|female|male)\s+)?(?:president|governor|mayor|senator|representative|leader)|(?:elected|reelected|re-elected)\s+(?:(?:as|to)\s+)?(?:president|governor|mayor|senator|representative|leader))\b/i],
    ["endorsement", /\b(endorsed|endorsement|endorses)\b/i],
    ["job losses", /\b(layoffs?|laid off|job cuts|cuts? jobs)\b/i],
    ["financial distress", /\b(bankrupt|bankruptcy|insolvent|defaulted)\b/i],
  ];
  const historicalScienceStory = /\b(?:\d[\d,]*-year-old|ancient|prehistoric|fossil|archaeolog(?:y|ical|ist)|paleontolog(?:y|ical)|hominin|hominid)\b/i.test(
    String(headline) + " " + String(generatedText).slice(0, 1800)
  );
  for (const [label, pattern] of groups) {
    if (!pattern.test(generatedText)) continue;
    // Do not send palaeontology/archaeology stories to the breaking-death review
    // queue merely because the report discusses long-deceased ancient humans.
    if (label === "death or fatality" && historicalScienceStory) continue;
    return label;
  }
  return "";
}

function hasUnsupportedHighImpactClaim(generatedText, evidenceText) {
  const groups = [
    ["death or fatality", /\b(died|death|dead|killed|fatal|fatalities)\b/i],
    ["injury or hospitalization", /\b(injured|wounded|hospitali[sz]ed|critical condition|surgery)\b/i],
    ["arrest or detention", /\b(arrested|detained|taken into custody)\b/i],
    ["criminal charge or conviction", /\b(charged|indicted|convicted|sentenced|acquitted)\b/i],
    ["court ruling", /\b(?:court|judge|tribunal|appeals court|supreme court)\s+(?:has\s+)?(?:ruled|rules|ruling|blocked|dismissed|overturned)|\b(?:court|judge)\s+(?:decision|order|ruling)\b|\b(?:lawsuit|legal challenge|case|charges?)\s+(?:was|were|has been|have been)?\s*(?:dismissed|thrown out|overturned)\b|\b(?:judge|court)\s+(?:threw out|dismissed|overturned)\b|\binjunction\b/i],
    ["election result", /\b(?:election\s+(?:results?|winner)|(?:won|wins|lost|loses|defeated)\s+(?:the\s+)?(?:(?:presidential|gubernatorial|mayoral|senate|congressional)\s+)?(?:election|race|primary|runoff)|elects?\s+(?:(?:the|its|his|her|their)\s+)?(?:(?:first|new)\s+)?(?:(?:woman|female|male)\s+)?(?:president|governor|mayor|senator|representative|leader)|(?:elected|reelected|re-elected)\s+(?:(?:as|to)\s+)?(?:president|governor|mayor|senator|representative|leader))\b/i],
    ["endorsement", /\b(endorsed|endorsement|backs|backed)\b/i],
    ["job losses", /\b(layoffs?|laid off|job cuts|cuts? jobs)\b/i],
    ["financial distress", /\b(bankrupt|bankruptcy|insolvent|defaulted)\b/i],
  ];

  for (const [label, pattern] of groups) {
    if (pattern.test(generatedText) && !pattern.test(evidenceText)) return label;
  }
  return "";
}

function hasUnsupportedNumbers(generatedText, evidenceText) {
  // Numbers in a hyperlink destination are URL identifiers, dates or tracking
  // parameters, not claims made in the article. Keep the visible link text and
  // remove only the URL target before checking factual numbers.
  const stripLinkDestinations = (value) => String(value || "")
    .replace(/\[([^\]]+)\]\(\s*https?:\/\/[^\s)]+\s*\)/gi, "$1")
    .replace(/\bhttps?:\/\/[^\s)>]+/gi, "");

  // Compare numeric values rather than their formatting. Gemini can write a
  // calendar day as "06" while the source feed uses "6"; those are the same
  // number, not an unsupported new fact. Currency and percentage markers are
  // retained so "$6" and "6%" are not treated as interchangeable.
  const normalizeNumber = (value) => {
    const cleaned = String(value).replace(/,/g, "").replace(/\s+/g, "");
    const currency = cleaned.startsWith("$") ? "$" : "";
    const percent = cleaned.endsWith("%") ? "%" : "";
    const numericText = cleaned.slice(currency.length, percent ? -1 : undefined);
    const numericValue = Number(numericText);
    return Number.isFinite(numericValue)
      ? `${currency}${numericValue}${percent}`
      : cleaned;
  };
  const evidenceNumbers = new Set(
    (evidenceText.match(/\b\d[\d,]*(?:\.\d+)?%?\b|\$\s?\d[\d,]*(?:\.\d+)?/g) || [])
      .map(normalizeNumber)
  );

  // Publishers often spell out a number ("seven") while an article renders it
  // as a digit ("7"). Treat those as the same evidence, including common
  // ordinal words, without treating vague words such as "several" as numbers.
  const numberWords = {
    zero: "0", one: "1", two: "2", three: "3", four: "4", five: "5",
    six: "6", seven: "7", eight: "8", nine: "9", ten: "10",
    eleven: "11", twelve: "12", thirteen: "13", fourteen: "14",
    fifteen: "15", sixteen: "16", seventeen: "17", eighteen: "18",
    nineteen: "19", twenty: "20", thirty: "30", forty: "40",
    fifty: "50", sixty: "60", seventy: "70", eighty: "80", ninety: "90",
    first: "1", second: "2", third: "3", fourth: "4", fifth: "5",
    sixth: "6", seventh: "7", eighth: "8", ninth: "9", tenth: "10",
    eleventh: "11", twelfth: "12", thirteenth: "13", fourteenth: "14",
    fifteenth: "15", sixteenth: "16", seventeenth: "17", eighteenth: "18",
    nineteenth: "19", twentieth: "20",
  };
  for (const match of String(evidenceText || "").toLowerCase().matchAll(
    /\b(zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth|thirteenth|fourteenth|fifteenth|sixteenth|seventeenth|eighteenth|nineteenth|twentieth)\b/g
  )) {
    evidenceNumbers.add(normalizeNumber(numberWords[match[1]]));
  }

  const factualText = stripLinkDestinations(generatedText);
  const numberPattern = /\b\d[\d,]*(?:\.\d+)?%?\b|\$\s?\d[\d,]*(?:\.\d+)?/g;
  for (const match of factualText.matchAll(numberPattern)) {
    const number = normalizeNumber(match[0]);
    if (!evidenceNumbers.has(number)) {
      const start = Math.max(0, match.index - 45);
      const end = Math.min(factualText.length, match.index + match[0].length + 45);
      const context = factualText.slice(start, end).replace(/\s+/g, " ").trim();
      return number + ' near "' + context + '"';
    }
  }
  return "";
}

function titleSimilarity(first, second) {
  const a = titleTokens(first);
  const b = titleTokens(second);
  if (!a.size || !b.size) return 0;
  const intersection = [...a].filter((token) => b.has(token)).length;
  return intersection / new Set([...a, ...b]).size;
}

function parseRssFeed(xml, feed) {
  const itemBlocks = [...xml.matchAll(/<(item|entry)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi)];
  return itemBlocks.map((match) => {
    const block = match[2];
    const title = cleanFeedText(getXmlTag(block, ["title"]));
    const description = cleanFeedText(getXmlTag(block, ["description", "summary", "content:encoded", "content"]));
    const content = cleanFeedText(getXmlTag(block, ["content:encoded", "content", "description", "summary"]));
    const rawLink = getXmlTag(block, ["link"]);
    const href = rawLink.match(/\bhref=["']([^"']+)["']/i)?.[1];
    const atomHref = block.match(/<link\b[^>]*\bhref=["']([^"']+)["'][^>]*\/?\s*>/i)?.[1];
    const link = decodeXml(rawLink.replace(/<[^>]+>/g, "").trim() || href || atomHref || "");
    const rawDate = getXmlTag(block, ["pubDate", "published", "updated", "dc:date"]);
    const imageCandidates = [];
    const addImage = (value) => {
      if (typeof value !== "string" || !value.trim()) return;
      const candidate = decodeXml(value.trim());
      if (isUsableArticleImage(candidate) && !imageCandidates.includes(candidate)) imageCandidates.push(candidate);
    };
    for (const tag of block.matchAll(/<(?:media:content|media:thumbnail|enclosure|itunes:image)\b[^>]*>/ig)) {
      const attrs = Object.fromEntries([...tag[0].matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)]
        .map((item) => [item[1].toLowerCase(), item[2] ?? item[3] ?? item[4] ?? ""]));
      addImage(attrs.url || attrs.href || attrs.src);
    }
    for (const tag of block.matchAll(/<img\b[^>]*>/ig)) {
      const attrs = Object.fromEntries([...tag[0].matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)]
        .map((item) => [item[1].toLowerCase(), item[2] ?? item[3] ?? item[4] ?? ""]));
      addImage(attrs.src || attrs["data-src"] || attrs["data-original"] || attrs["data-lazy-src"]);
    }
    const image = imageCandidates[0] || null;
    let publishedAt = null;
    if (rawDate) {
      const parsedDate = Date.parse(cleanFeedText(rawDate));
      if (Number.isFinite(parsedDate)) publishedAt = new Date(parsedDate).toISOString();
    }
    return {
      title, description: description.slice(0, 3000), content: content.slice(0, 5000),
      url: normalizedUrl(link), publishedAt, source: { name: feed.name, country: feed.country },
      source_category: feed.category, urlToImage: image ? decodeXml(image) : null,
    };
  }).filter((article) => {
    if (!article.title || !article.url || !/^https?:\/\//i.test(article.url)) return false;
    if (article.publishedAt) return Date.now() - Date.parse(article.publishedAt) <= 48 * 60 * 60 * 1000;
    return true;
  });
}

function selectBalancedByCountry(items, limit, priorityScore = null) {
  const groups = new Map();
  for (const item of items) {
    const country = item.source?.country || "International";
    if (!groups.has(country)) groups.set(country, []);
    groups.get(country).push(item);
  }
  for (const group of groups.values()) {
    group.sort((a, b) => {
      const priorityDifference = priorityScore ? priorityScore(b) - priorityScore(a) : 0;
      const evidenceA = [a.article_text, a.content, a.description].filter(Boolean).join(" ").length;
      const evidenceB = [b.article_text, b.content, b.description].filter(Boolean).join(" ").length;
      // Trend relevance can move a matching story forward, but evidence quality remains the next criterion.
      return priorityDifference || evidenceB - evidenceA || (Date.parse(b.publishedAt || "") || 0) - (Date.parse(a.publishedAt || "") || 0);
    });
  }
  const countries = [...groups.keys()].sort((a, b) => {
    const timeA = Date.parse(groups.get(a)[0]?.publishedAt || "") || 0;
    const timeB = Date.parse(groups.get(b)[0]?.publishedAt || "") || 0;
    return timeB - timeA || a.localeCompare(b);
  });
  const selected = [];
  for (let round = 0; selected.length < limit; round += 1) {
    let added = false;
    for (const country of countries) {
      const candidate = groups.get(country)[round];
      if (candidate) {
        selected.push(candidate);
        added = true;
        if (selected.length >= limit) break;
      }
    }
    if (!added) break;
  }
  return selected;
}

function editorialCandidateScore(article, trendTopics = []) {
  const text = String(article.title || "") + " " + String(article.description || "");
  const normalized = text.toLowerCase();
  const trendScore = trendingMatchScore(article, trendTopics);
  const clearDevelopment = /\b(?:announces?|approves?|approved|rejects?|rejected|signs?|signed|blocks?|blocked|rules?|ruled|votes?|voted|election|wins?|won|defeats?|defeated|resigns?|resigned|recalls?|recalled|files?|filed|sues?|sued|strikes?|struck|outage|shutdown|launches?|launched|reports?|reported|investigation|charges?|charged|indicts?|indicted|layoffs?|laid off)\b/i.test(normalized) ? 3 : 0;
  const directUsRelevance = /\b(?:u\.s\.?|u\.s\.a\.?|usa|uswnt|united states|american|white house|congress|senate|house of representatives|supreme court|federal|pentagon|state department|governor|mayor|nfl|nba|mlb|nhl|ncaa)\b/i.test(normalized);
  const foreignLocalPenalty = article.source?.country !== "United States" && !directUsRelevance ? -8 : 0;
  const evidenceLength = [article.article_text, article.content, article.description].filter(Boolean).join(" ").length;
  const evidenceScore = Math.min(4, Math.floor(evidenceLength / 2500));
  return trendScore * 2 + clearDevelopment + (directUsRelevance ? 2 : 0) + evidenceScore + foreignLocalPenalty;
}

function selectUsPublisherFirst(items, limit, trendTopics = []) {
  const usPublishers = items.filter((item) => item.source?.country === "United States");
  const otherPublishers = items.filter((item) => item.source?.country !== "United States");
  const preferredUsCount = Math.min(usPublishers.length, Math.ceil(limit * 0.8));
  const score = (article) => editorialCandidateScore(article, trendTopics);
  const usSelection = selectBalancedByCountry(usPublishers, preferredUsCount, score);
  const internationalSelection = selectBalancedByCountry(otherPublishers, limit - usSelection.length, score);
  const evidenceLength = (article) => [article.article_text, article.content, article.description].filter(Boolean).join(" ").length;
  return [...usSelection, ...internationalSelection]
    .sort((a, b) =>
      score(b) - score(a) ||
      evidenceLength(b) - evidenceLength(a) ||
      (Date.parse(b.publishedAt || "") || 0) - (Date.parse(a.publishedAt || "") || 0)
    );
}

function trendingMatchScore(article, trendTopics = []) {
  const text = String(article.title || "") + " " + String(article.description || "");
  const normalized = text.toLowerCase();
  const titleWords = new Set(normalized.split(/[^a-z0-9]+/).filter((word) => word.length > 2));
  let best = 0;
  for (const trend of trendTopics) {
    const topic = String(trend.topic || "").toLowerCase().trim();
    const topicWords = topic.split(/[^a-z0-9]+/).filter((word) => word.length > 2);
    if (!topicWords.length) continue;
    const exact = normalized.includes(topic);
    const overlap = topicWords.filter((word) => titleWords.has(word)).length;
    if (!exact && overlap < Math.min(2, topicWords.length)) continue;
    const priorityWeight = trend.editorial?.priority === "High" ? 3 : trend.editorial?.priority === "Medium" ? 2 : 1;
    best = Math.max(best, priorityWeight * (exact ? 3 : 1 + overlap));
  }
  return best;
}

async function getHeadlines(publishedArticles = [], trendTopics = []) {
  const publishedUrls = new Set(publishedArticles.map((item) => normalizedUrl(item.source_url)).filter(Boolean));
  const publishedTitles = publishedArticles.map((item) => String(item.title || "")).filter(Boolean);
  const results = await Promise.allSettled(RSS_FEEDS.map(async (feed) => {
    const response = await fetchWithRetry(feed.url, {
      headers: {
        Accept: "application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8",
        "User-Agent": "USA-Daily-News-RSS-Reader/1.0 (+https://usadailynews.space)",
      },
      signal: AbortSignal.timeout(15000),
    }, feed.name + " RSS feed", 1);
    const xml = await response.text();
    if (!/<(rss|feed|rdf:RDF)\b/i.test(xml)) throw new Error(feed.name + " did not return recognizable RSS/XML.");
    const articles = parseRssFeed(xml, feed).slice(0, 15);
    console.log(feed.name + " RSS: " + articles.length + " recent usable stories.");
    return articles;
  }));

  const articles = [];
  const seen = new Set();
  const failures = [];
  for (const result of results) {
    if (result.status === "rejected") {
      failures.push(result.reason?.message || String(result.reason));
      continue;
    }
    for (const article of result.value) {
      const key = normalizedUrl(article.url);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      articles.push(article);
    }
  }
  console.log("RSS collection finished: " + articles.length + " unique stories from " + RSS_FEEDS.length + " feeds; " + failures.length + " feed(s) unavailable.");
  if (failures.length) console.warn("RSS feed warnings:", failures.join(" | "));
  if (articles.length === 0) {
    throw new Error("No usable RSS stories were collected. Feed errors: " + (failures.join(" | ") || "Feeds returned no recent stories."));
  }
  // Exclude commercial betting/affiliate roundups: this is a news publication, not a promotions feed.
  const editorialArticles = articles.filter((article) => !isPromotionalStory(article));
  console.log("Commercial betting/promotion stories skipped: " + (articles.length - editorialArticles.length) + ".");
  if (editorialArticles.length === 0) {
    throw new Error("No editorial news stories remained after excluding promotional content.");
  }
  // Keep the Gemini/free-tier workload bounded while prioritizing U.S.-relevant coverage.
  const recent = [...editorialArticles].sort((a, b) => (Date.parse(b.publishedAt || "") || 0) - (Date.parse(a.publishedAt || "") || 0));
  // Build a US-first candidate pool for this US-focused publication. The previous
  // country round-robin often pushed most US reporting out before Gemini could assess it.
  // Keep some international coverage for stories with a demonstrable US connection.
  const generalNews = selectUsPublisherFirst(recent.filter((item) => item.source_category !== "Sports"), 20, trendTopics);
  const sports = selectUsPublisherFirst(recent.filter((item) => item.source_category === "Sports"), 20, trendTopics);
  const selected = [...generalNews, ...sports].sort((a, b) => (Date.parse(b.publishedAt || "") || 0) - (Date.parse(a.publishedAt || "") || 0));
  const countries = [...new Set(selected.map((item) => item.source?.country).filter(Boolean))];
  console.log("Gemini candidate limit: " + selected.length + " stories (maximum 20 general news + 20 sports) from " + countries.length + " countries/regions: " + countries.join(", ") + ".");
  const enriched = await enrichSourceArticles(selected);
  const withCoverage = enriched.map((article) => ({ ...article, related_coverage: relatedCoverageFor(article, selected) }));
  const fullTextCount = withCoverage.filter((article) => article.article_text).length;
  const evidenceQualified = withCoverage.filter((article) => {
    const parts = [article.article_text, article.content, article.description]
      .filter((part) => typeof part === "string" && part.trim().length > 0)
      .map((part) => part.trim());
    return [...new Set(parts)].join(" ").length >= MIN_SOURCE_EVIDENCE_CHARS;
  });
  // Balance again after enrichment so accessible publishers do not create a new country bias.
  const notPreviouslyPublished = evidenceQualified.filter((article) => {
    if (publishedUrls.has(normalizedUrl(article.url))) return false;
    return !publishedTitles.some((title) => titleSimilarity(title, article.title) >= 0.65);
  });
  // Give the models a wider set of evidence-qualified options so one weak trend match
  // cannot crowd out the strongest U.S. reporting.
  const evidenceEligible = selectUsPublisherFirst(notPreviouslyPublished, 16, trendTopics);
  console.log("Previously published stories skipped: " + (evidenceQualified.length - notPreviouslyPublished.length) + ".");
  const evidenceCountries = [...new Set(evidenceEligible.map((article) => article.source?.country).filter(Boolean))];
  console.log("Evidence-qualified country coverage: " + evidenceCountries.length + " countries/regions: " + evidenceCountries.join(", "));
  console.log("Publisher page enrichment: " + fullTextCount + " of " + withCoverage.length + " stories have full article text.");
  console.log("Evidence-qualified stories sent to Gemini: " + evidenceEligible.length + " (minimum " + MIN_SOURCE_EVIDENCE_CHARS + " distinct source characters).");
  console.log("Selected story evidence: " + evidenceEligible.map((item) => ({
    publisher: item.source?.name || "Unknown",
    publisherCountry: item.source?.country || "Unknown",
    characters: sourceEvidenceText(item).length,
    title: item.title,
  })).map((item) => item.publisher + " [" + item.publisherCountry + ", " + item.characters + " chars]: " + item.title).join(" | "));
  if (evidenceEligible.length === 0) {
    console.warn("No candidate had enough distinct source evidence after duplicate and editorial filtering. This run will finish without publishing rather than publish an unsupported article.");
    return [];
  }
  return evidenceEligible;
}

async function generateArticles(geminiApiKey, sourceArticles, retryFeedback = "", provider = "gemini", trendTopics = []) {
  // Give Groq a meaningful fallback evidence package instead of only four short summaries.
  // Twelve candidates with up to 3,500 source characters each stay compact while retaining enough detail.
  const fallbackMode = provider !== "gemini";
  const candidateLimit = fallbackMode ? Math.min(4, sourceArticles.length) : sourceArticles.length;
  const evidenceLimit = fallbackMode ? 3500 : 4500;
  const selectedSources = sourceArticles.slice(0, candidateLimit);
  const candidates = selectedSources.map((article, index) => {
    const evidenceParts = [article.article_text, article.content, article.description]
      .filter((part) => typeof part === "string" && part.trim())
      .map((part) => part.trim());
    const uniqueEvidence = [...new Set(evidenceParts)];
    const evidence = uniqueEvidence.join("\n").slice(0, evidenceLimit);
    return {
      id: index + 1,
      publisher: article.source?.name || "Unknown publisher",
      source_country: article.source?.country || "International",
      category: article.source_category,
      headline: article.title,
      published_at: article.publishedAt,
      source_url: article.url,
      evidence,
      trending_topics: trendTopics.filter((trend) => {
        const topic = String(trend.topic || "").toLowerCase();
        const headline = String(article.title || "").toLowerCase();
        const topicWords = topic.split(/[^a-z0-9]+/).filter((word) => word.length > 2);
        if (!topicWords.length) return false;
        if (headline.includes(topic)) return true;
        const overlap = topicWords.filter((word) => headline.split(/[^a-z0-9]+/).includes(word));
        return overlap.length >= Math.min(2, topicWords.length);
      }).map((trend) => ({ topic: trend.topic, category: trend.editorial?.category, priority: trend.editorial?.priority, score: trend.editorial?.score })),
    };
  });

  const trendBrief = trendTopics.length
    ? JSON.stringify(trendTopics.slice(0, fallbackMode ? 5 : trendTopics.length).map((trend) => ({
        topic: trend.topic,
        category: trend.editorial?.category,
        priority: trend.editorial?.priority,
        score: trend.editorial?.score,
        ...(fallbackMode ? {} : {
          coverage: trend.coverage?.status,
          related_reporting: (trend.related || []).slice(0, 2).map((item) => ({ title: item.title, publisher: item.source, url: item.url })),
        }),
      })))
    : "No current trending-topic report is available.";

  const compactRetryFeedback = fallbackMode ? String(retryFeedback || "").slice(0, 1000) : retryFeedback;
  const fullPrompt = `You are an evidence-led news editor for USA Daily News.
Review every numbered source candidate independently. Select at most ${ARTICLE_COUNT} strongest story that provides genuine reader value. Returning no story is acceptable when the evidence is insufficient. Never force an article and never return an empty array if a candidate genuinely meets every evidence, originality and length requirement.
${retryFeedback ? "- EDITORIAL RETRY MODE: Apply any explicit source exclusions listed in the retry guidance below. If the guidance only describes a response-format or JSON error, do not exclude any source candidate." : ""}

U.S. audience and editorial focus:
- USA Daily News is primarily a U.S. news publication. Prioritize U.S. domestic news and stories with a clear, material connection to people in the United States.
- Each candidate includes source_country, which identifies the publisher's country, not necessarily the location of the story.
- Include international stories only when the supplied evidence shows a meaningful U.S. connection, such as U.S. policy, diplomacy, people, markets, national security, or a major direct impact on U.S. readers.
- Do not publish unrelated local developments from foreign countries simply because they are recent or trending. If fewer than the target number qualify, return fewer.

Advertising and deceptive-content safeguards:
- Exclude advertisements, sponsored posts, affiliate roundups, sportsbook or casino promotions, shopping deals, newsletter blurbs, cookie notices, navigation text, and publisher page boilerplate.
- Never include fragments such as "current ad" or incomplete advertising text in a headline, article, or meta description.
- Do not include instructions that ask readers to download software, install extensions, enter passwords, verify accounts, or click deceptive prompts. Omit a candidate if its evidence is mainly promotional or deceptive.

Trending US topic context (editorial prioritization only; NOT source evidence):
${trendBrief}
- When a candidate genuinely matches a high- or medium-priority trend, prioritize it over an otherwise similar non-trending candidate.
- Do not create an article from a trend alone. Every published fact must still come from that candidate's own supplied publisher evidence.
- Do not claim that a trend is newsworthy merely because it is popular. Ignore unrelated or weak matches.
- Use only facts explicitly supported by that candidate's own evidence. Do not use another candidate as corroboration or borrow facts from it.
- Attribute the central report to the named publisher in the opening paragraph. Make the publisher's name itself a natural, clickable Markdown hyperlink to that candidate's exact supplied source_url, for example: 'according to [Reuters](https://the-exact-source-article-url)'. The link must appear inside the opening paragraph as part of an ordinary sentence, not only in a separate source list or footer. Do not link to a publisher homepage, invent a URL, or link a different publisher.
- Do not invent an author, reporter, eyewitness, exclusive access, interview, or original on-the-ground reporting. Do not imply USA Daily News independently witnessed or verified events unless the evidence says so.
- Write in original wording; do not copy or closely paraphrase publisher sentences. Use direct quotations only when essential, accurately attributed, and supported by the evidence.
- Add clear reader value beyond a rewritten headline or a short paraphrase: explain what changed, who is affected, why it matters to U.S. readers, and what is known about next steps, but only when the supplied evidence supports those points.
- ORIGINALITY STANDARD: Do not produce a sentence-by-sentence rewrite of the publisher's article. Reorganize the reporting around the most useful confirmed development, explain relationships among documented facts, clarify what is confirmed versus unknown, and add concise, evidence-based context only when it genuinely helps readers.
- If the only available material is one publisher's report, be transparent through attribution and do not pretend the newsroom independently verified it. Do not invent original reporting, interviews, local observations, exclusive findings, or a second-source consensus.
- If related coverage is supplied, treat it only as a lead to corroborate facts; never treat a headline alone as proof. Attribute any additional factual detail to the publisher that reported it and preserve disagreements between sources.
- Every paragraph must contribute a distinct fact, explanation, verified timeline point, or clearly identified uncertainty. Remove generic scene-setting, repeated conclusions, empty transitions, and stock phrases.
- Do not manufacture an opinion, analysis, context, or "what it means" section from assumptions. If the evidence supports no useful explanation beyond repeating the source, omit the candidate.
- STRICT LENGTH ACCEPTANCE GATE: A published article must contain at least ${ARTICLE_TARGET_CHARS} characters and 350 words. When the selected evidence genuinely supports it, aim for 3,100-3,600 characters and 420-500 words so the draft clears validation with room to spare.
- Write only what the supplied, verified source evidence can genuinely support. Do not stretch a short source summary into a long report, infer missing context, repeat facts, add generic background, speculate about consequences, or invent next steps to reach the character threshold.
- If the source evidence cannot support a complete, distinct, useful report of at least ${ARTICLE_TARGET_CHARS} characters, omit that candidate. Return [] when no candidate qualifies. Prefer no publication over a short, repetitive or padded article.
- Do not perform or request a second-pass expansion of a short draft. Short drafts are rejected by the publishing validator rather than inflated.
- Every paragraph must add a different source-supported fact, meaningful explanation, verified timeline point or clearly stated uncertainty. Do not add sections merely to increase length.
- Explain the confirmed event, the key people or organizations involved, relevant dates/locations, verified details, and any stated next steps or implications, but include each only when the candidate's evidence supports it.
- Use natural paragraphs with clear transitions. Do not follow a fixed paragraph count. H2 subheadings are optional; use concise descriptive headings only when they genuinely improve navigation, especially for longer reports. Do not add headings merely to satisfy a count.

Basic SEO and presentation:
- Write one complete, factual meta description of 140-155 characters. It must accurately summarize the specific article, include the main subject when appropriate, and end as a complete sentence.
- Identify one clear primary search phrase and a small set of closely related terms from the actual story. Use the primary phrase naturally in the headline, opening paragraph and, where it reads naturally, one descriptive H2; use related terms only where factually relevant.
- When the supplied evidence supports the required length, structure the report with a direct opening, coherent paragraphs and a concise ending that explains what is confirmed and what remains unknown. Use H2s only to organize real subtopics, never to inflate length.
- Write a unique, accurate SEO title and a compelling but factual meta description that summarizes the specific development. Avoid keyword stuffing, repeated conclusions, generic introductions, padded background, sensational language and vague phrases that add no factual value.
- Where the supplied evidence supports it, explain relevant entities, dates, locations, figures and context clearly so readers can understand the story without opening another article. Never add unsupported FAQ answers or fabricated internal links.
- Use an image only when the supplied source image is relevant to the exact story; otherwise use null.
- Make the report easy to read and explain what happened near the beginning.

Accuracy and safety:
- Preserve uncertainty and attribution. Never invent quotes, names, statistics, dates, causes, motives, reactions, context or details.
- Keep every number, percentage, amount and date traceable to that candidate's evidence.
- Omit a candidate if its evidence is contradictory, unclear, too thin for a useful report, or if it would require speculation.
- Hold for human review and omit any candidate whose central event involves death, serious injury, hospitalization, arrest, criminal charges, conviction, court ruling, election outcome, endorsement, layoffs or financial distress.
- Categorize each article as Politics, Tech, Economy, Culture or Sports.
- Return content as Markdown. Return only these existing fields: title, content, category, source_url, image_url, seo_description.

Return ONLY a valid JSON array. Each object must contain exactly these keys: title, content, category, source_url, image_url, seo_description.
Before returning, check that each report is factual, useful, clearly written, sufficiently developed for its evidence, and attributed in the opening. Check that each meta description is unique, accurate, 140–155 characters, and describes the specific article rather than repeating its headline. Use only facts present in the supplied source evidence and article. It must be a complete sentence ending with a period, question mark or exclamation mark; never end with an ellipsis or abbreviation fragment. Do not pad, invent details, or truncate a sentence. If a complete supported description cannot be written within 140–155 characters, reject that story. Use Markdown ## for article section headings and ### for subsections; never use a single # heading because the page template supplies the only H1 from the article title. Keep headings descriptive and in logical order. Do not enforce a fixed word, paragraph or heading count. Use the exact source_url from the selected candidate. Use null for image_url when no image URL is supplied. If no candidate is suitable, return [].

SOURCE CANDIDATES:
${JSON.stringify(candidates)}
${compactRetryFeedback ? "\nRETRY GUIDANCE FROM THE PREVIOUS ATTEMPT:\n" + compactRetryFeedback + "\nCorrect the stated issues while reassessing the full candidate list. Exclude all previously rejected source URLs/headlines. Do not weaken evidence or safety rules." : ""}`;
  // Groq uses the smaller, equivalent editorial brief so the request stays within
  // the free on-demand 8,000-token-per-minute allowance.
  const compactFallbackPrompt = [
    "You are an evidence-led news editor for USA Daily News. Select at most " + ARTICLE_COUNT + " genuinely useful, source-grounded article for a U.S. audience.",
    "Choose U.S. domestic reporting first. Select an international story only when the supplied evidence shows a clear, material U.S. connection. A publisher country is not proof of the story location.",
    "Exclude advertising, sponsored or affiliate content, betting/casino promotions, shopping or deal roundups, gift guides, coupon content, listicles, and publisher boilerplate.",
    "Use only facts from the selected candidate evidence. Do not use another candidate as corroboration. Never invent numbers, dates, quotes, causes, motives, reactions, context, interviews, or next steps.",
    "Write original reporting structure and wording, not a sentence-by-sentence rewrite. Attribute the central report in the opening paragraph with the publisher name linked to that candidate exact source_url. Do not imply independent verification.",
    "Each paragraph must add a distinct supported fact or explanation. Do not pad, repeat, speculate, or add generic background. The hard minimum is " + ARTICLE_TARGET_CHARS + " characters and 350 words. When the selected evidence genuinely supports it, aim for roughly 3,100-3,600 characters and 420-500 words so the draft clears validation with room to spare. If the evidence cannot support the minimum, return no article.",
    "Hold for human review and omit stories about death, serious injury, hospitalization, arrest, criminal charges, conviction, court rulings, election outcomes, endorsements, layoffs, or financial distress.",
    "Headline: accurate, factual, no more than 110 characters. Category must be exactly Politics, Tech, Economy, Culture, or Sports.",
    "SEO description: one complete, specific factual sentence of 140-155 characters. It must accurately describe this article and reuse its actual names, places, events or subject terms. Before output, count characters and correct the sentence without adding unsupported facts or filler. Use Markdown ## headings only when useful; never use #.",
    'Return one valid JSON object with exactly one top-level "articles" array. Put article objects inside that array; each object must have exactly: title, content, category, source_url, image_url, seo_description. Use the exact source_url and use null for image_url if unavailable. If no candidate qualifies, return {"articles":[]}.',
    compactRetryFeedback ? "RETRY GUIDANCE: " + compactRetryFeedback + " Keep all evidence, originality, safety, and length rules unchanged." : "",
    "SOURCE CANDIDATES:",
    JSON.stringify(candidates)
  ].filter(Boolean).join("\n\n");
  const prompt = fallbackMode ? compactFallbackPrompt : fullPrompt;

  const config = provider === "groq" ? {
    name: "Groq",
    apiKey: process.env.GROQ_API_KEY?.trim(),
    url: "https://api.groq.com/openai/v1/chat/completions",
    model: process.env.GROQ_MODEL || "openai/gpt-oss-120b",
  } : null;
  if (provider !== "gemini" && !config) throw new Error("Unsupported article-generation provider: " + provider);
  const apiKey = config?.apiKey || geminiApiKey;
  if (!apiKey) throw new Error(config ? config.name + " API key is not configured." : "GEMINI_API_KEY is not configured.");
  const openAiCompatible = provider !== "gemini";
  const jsonContainerCorrection = openAiCompatible
    ? 'Return one JSON object with exactly one top-level "articles" array; place article objects inside it. Use {"articles":[]} when no candidate qualifies.'
    : "Return one valid JSON array. Use [] when no candidate qualifies.";

  const maximumJsonAttempts = 3;
  let lastJsonError = null;

  for (let jsonAttempt = 1; jsonAttempt <= maximumJsonAttempts; jsonAttempt += 1) {
    const formatCorrection = jsonAttempt === 1 ? "" : `

STRICT JSON REPAIR — ATTEMPT ${jsonAttempt}/${maximumJsonAttempts}:
Your previous response could not be parsed as valid JSON. Error: ${String(lastJsonError?.message || "invalid JSON").slice(0, 300)}
Return a fresh, complete response now. Do not repeat the malformed response.
- ${jsonContainerCorrection} Output no Markdown fences, commentary or text before or after the JSON.
- Use double quotes for every JSON key and string value.
- Escape every double quote and backslash inside article text correctly.
- Represent paragraph breaks inside JSON strings with \\n, not literal unescaped line breaks.
- Do not use trailing commas, comments, or incomplete objects.
- Finish every object and close the full array. Do not truncate the JSON.
- Keep all existing editorial requirements, source attribution rules and the hard ${ARTICLE_TARGET_CHARS}-character minimum unchanged.
- Do not exclude otherwise eligible source candidates merely because the previous response had a formatting error.
`;

    const response = await fetchWithRetry(
      openAiCompatible
        ? config.url
        : `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(MODEL)}:generateContent`,
      {
        method: "POST",
        headers: openAiCompatible
          ? { "Content-Type": "application/json", Authorization: "Bearer " + apiKey }
          : { "Content-Type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify(openAiCompatible
          ? {
              model: config.model,
              messages: [{ role: "user", content: prompt + formatCorrection }],
              response_format: { type: "json_object" },
              reasoning_effort: "low",
              max_completion_tokens: 2200,
            }
          : {
              contents: [{ role: "user", parts: [{ text: prompt + formatCorrection }] }],
              generationConfig: { responseMimeType: "application/json", maxOutputTokens: 30000 },
            }),
      },
      (config?.name || "Gemini") + " article generation",
      1,
    );

    const data = await response.json();
    const responseText = openAiCompatible
      ? String(data?.choices?.[0]?.message?.content || "").trim()
      : (data?.candidates?.[0]?.content?.parts ?? []).map((part) => part.text || "").join("").trim();

    if (!responseText) {
      lastJsonError = new Error(data?.error?.message || data?.promptFeedback?.blockReason || "The provider returned no text.");
      console.warn((config?.name || "Gemini") + " returned an empty response on JSON attempt " +
        jsonAttempt + "/" + maximumJsonAttempts + ".");
      if (jsonAttempt < maximumJsonAttempts) continue;
      throw new Error((config?.name || "Gemini") + " returned no usable response after " +
        maximumJsonAttempts + " attempts: " + lastJsonError.message);
    }

    let parsed;
    try {
      parsed = parseModelJson(responseText, config?.name || "Gemini");
    } catch (error) {
      lastJsonError = error;
      console.warn((config?.name || "Gemini") + " returned malformed JSON on attempt " +
        jsonAttempt + "/" + maximumJsonAttempts + " (" + responseText.length +
        " response characters; finish reason: " +
        (openAiCompatible ? data?.choices?.[0]?.finish_reason || "unknown" : data?.candidates?.[0]?.finishReason || "unknown") +
        "). Requesting a clean JSON response.");
      if (jsonAttempt < maximumJsonAttempts) continue;
      throw new Error((config?.name || "Gemini") + " returned invalid JSON after " +
        maximumJsonAttempts + " attempts: " + error.message);
    }

    if (parsed.length === 0) {
      console.error((config?.name || "Gemini") + " diagnostic:", JSON.stringify({
        model: openAiCompatible ? config.model : MODEL,
        finishReason: openAiCompatible ? data?.choices?.[0]?.finish_reason : data?.candidates?.[0]?.finishReason,
        promptFeedback: openAiCompatible ? undefined : data?.promptFeedback,
        candidateCount: openAiCompatible ? data?.choices?.length ?? 0 : data?.candidates?.length ?? 0,
        responseTextLength: responseText.length,
        responsePreview: responseText.slice(0, 500),
        candidateCountSent: candidates.length,
        provider,
      }, null, 2));
      throw new Error((config?.name || "Gemini") + " found no publishable stories in the supplied evidence. No articles were published.");
    }

    return parsed;
  }

  throw new Error((config?.name || "Gemini") + " could not return valid JSON: " +
    String(lastJsonError?.message || "unknown formatting error"));
}


function ensureInlineSourceLink(markdown, publisherName, sourceUrl) {
  const text = String(markdown || "");
  const name = String(publisherName || "").trim();
  const url = String(sourceUrl || "").trim();
  if (!name || !/^https?:\/\//i.test(url)) return text;

  const index = text.toLowerCase().indexOf(name.toLowerCase());
  if (index < 0) return text;
  const afterName = index + name.length;

  // If the publisher is already linked, make sure it points to this exact source article.
  if (text[index - 1] === "[" && text.slice(afterName, afterName + 2) === "](") {
    const close = text.indexOf(")", afterName + 2);
    if (close !== -1) return text.slice(0, afterName + 2) + url + ")" + text.slice(close + 1);
  }

  return text.slice(0, index) + "[" + text.slice(index, afterName) + "](" + url + ")" + text.slice(afterName);
}

function normalizedParagraphs(markdown) {
  return String(markdown || "").split(/\n{2,}/)
    .map((part) => part.replace(/[#*_>]/g, " ").replace(/[^a-z0-9 ]/gi, " ").replace(/\s+/g, " ").trim().toLowerCase())
    .filter((part) => part.length >= 80);
}

function fiveWordShingleOverlap(articleText, sourceText) {
  const normalize = (value) => String(value || "")
    .replace(/\[([^\]]+)\]\(https?:\/\/[^\s)]+\)/gi, "$1")
    .replace(/https?:\/\/[^\s)>]+/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .toLowerCase()
    .replace(/[^a-z0-9' ]/g, " ")
    .split(/\s+/)
    .filter((word) => word.length > 2);
  const shingles = (words) => {
    const result = new Set();
    for (let i = 0; i <= words.length - 5; i += 1) result.add(words.slice(i, i + 5).join(" "));
    return result;
  };
  const article = shingles(normalize(articleText));
  const source = shingles(normalize(sourceText));
  if (article.size < 20 || source.size < 20) return 0;
  let shared = 0;
  for (const shingle of article) if (source.has(shingle)) shared += 1;
  return shared / article.size;
}

function genericFillerCount(value) {
  const text = String(value || "").toLowerCase();
  const fillerPatterns = [
    /in today's (?:fast-paced|rapidly changing|ever-changing) world/g,
    /only time will tell/g,
    /it remains to be seen/g,
    /as the situation continues to unfold/g,
    /this development (?:highlights|underscores) the importance/g,
    /the implications are far-reaching/g,
    /at the end of the day/g,
    /this serves as a reminder/g,
    /in a broader context/g,
    /the full impact remains unclear/g,
  ];
  return fillerPatterns.reduce((count, pattern) => count + (text.match(pattern) || []).length, 0);
}

function validateAndNormalize(generated, sourceArticles) {
  const sourceByUrl = new Map(sourceArticles.map((article) => [normalizedUrl(article.url), article]));
  const allowedCategories = new Set(["Politics", "Tech", "Economy", "Culture", "Sports"]);
  const seenSources = new Set();
  const validated = [];
  const rejectionReasons = [];

  for (const article of generated) {
    if (!article || typeof article !== "object") continue;
    const sourceKey = normalizedUrl(article.source_url);
    const original = sourceByUrl.get(sourceKey);
    if (!original) {
      const reason = "Returned source_url did not match one of the collected RSS source URLs.";
      console.warn("Skipping an article: " + reason);
      rejectionReasons.push(reason);
      continue;
    }
    if (seenSources.has(sourceKey)) {
      const reason = `Duplicate source article: ${original.title}`;
      console.warn("Skipping an article: " + reason);
      rejectionReasons.push(reason);
      continue;
    }

    const title = typeof article.title === "string" ? article.title.trim() : "";
    const content = typeof article.content === "string" ? article.content.trim() : "";
    const rawSeoDescription = typeof article.seo_description === "string" ? article.seo_description.trim() : "";
    const seoDescription = normalizeSeoDescription(rawSeoDescription, content, title);
    const seoDescriptionValid = isValidSeoDescription(seoDescription);
    const seoDescriptionMatches = descriptionMatchesArticle(seoDescription, title, content);
    if (!seoDescriptionValid || !seoDescriptionMatches) {
      const reason = "SEO description must be complete, article-specific, supported by the article text, and 140-155 characters (received " + seoDescription.length + " characters; complete=" + hasCompleteSeoEnding(seoDescription) + "; articleMatch=" + seoDescriptionMatches + ").";
      console.warn("Skipping article '" + title + "': " + reason);
      rejectionReasons.push(reason);
      continue;
    }
    const requestedCategory = typeof article.category === "string" ? article.category.trim() : "";
    const category = [...allowedCategories].find((allowed) => allowed.toLowerCase() === requestedCategory.toLowerCase());

    const evidenceParts = [original.article_text, original.content, original.description]
      .filter((part) => typeof part === "string" && part.trim().length > 0)
      .map((part) => part.trim());
    const uniqueEvidence = [...new Set(evidenceParts)];
    const evidenceLength = uniqueEvidence.join(" ").length;
    const evidenceText = sourceEvidenceText(original);
    // Publisher article text is preferred; substantial RSS content is an acceptable fallback.
    const hasSubstantialEvidence = evidenceLength >= MIN_SOURCE_EVIDENCE_CHARS;
    const generatedText = title + " " + content + " " + seoDescription;
    const heldForHumanReview = highImpactTopic(generatedText, title);
    const unsupportedClaim = hasUnsupportedHighImpactClaim(generatedText, evidenceText);
    const unsupportedNumber = hasUnsupportedNumbers(generatedText, evidenceText);
    const sourceName = String(original.source?.name || "").replace(/\s*\(.+\)\s*$/, "").trim();
    const attributedInOpening = sourceName && content.slice(0, 700).toLowerCase().includes(sourceName.toLowerCase());
    const contentWithInlineSource = ensureInlineSourceLink(content, sourceName, original.url);
    const duplicateCoverage = validated.some((existing) => titleSimilarity(existing.title, title) >= 0.7);
    const paragraphs = normalizedParagraphs(content);
    const repeatedParagraphs = paragraphs.length > 1 && new Set(paragraphs).size < paragraphs.length;

    const normalizedParagraphText = content.replace(/<[^>]*>/g, " ").trim();
    const wordCount = normalizedParagraphText.split(/\s+/).filter(Boolean).length;
    const characterCount = content.trim().length;
    const descriptionLength = seoDescription.length;
    const titleLength = title.length;
    const primaryTerms = title.toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter((term) => term.length > 3);
    const openingText = normalizedParagraphText.slice(0, 700).toLowerCase();
    const primaryTermCoverage = primaryTerms.length
      ? primaryTerms.filter((term) => openingText.includes(term)).length / primaryTerms.length
      : 0;

    const qualityIssues = [];
    if (!title) qualityIssues.push("missing headline");
    if (title.length > 110) qualityIssues.push("headline exceeds Google's 110-character News headline guidance");
    if (/[!?]{2,}|\b(you won.t believe|shocking|must see|unbelievable)\b/i.test(title)) qualityIssues.push("headline uses clickbait wording");
    if (!content || characterCount < ARTICLE_TARGET_CHARS) qualityIssues.push(`article body is shorter than the ${ARTICLE_TARGET_CHARS}-character minimum (${characterCount} characters)`);
    if (descriptionLength < 50 || !/[.!?…][”’"')\]]?$/.test(seoDescription)) qualityIssues.push("meta description is missing, incomplete, or too short");
    if (!category) qualityIssues.push("category is missing or unsupported");
    if (!isUsableArticleImage(original.urlToImage)) qualityIssues.push("a usable publisher image could not be found; article held back to prevent image-less publication");
    if (isPromotionalStory(original)) qualityIssues.push("source is a commercial betting or affiliate promotion");
    if (!hasSubstantialEvidence) qualityIssues.push("source evidence is below the " + MIN_SOURCE_EVIDENCE_CHARS + "-character threshold");
    if (repeatedParagraphs) qualityIssues.push("article repeats one or more paragraphs");
    const sourceOverlap = fiveWordShingleOverlap(content, evidenceText);
    if (sourceOverlap > 0.32) qualityIssues.push("article is too close to the source wording (" + Math.round(sourceOverlap * 100) + "% shared five-word phrases)");
    const fillerCount = genericFillerCount(content);
    if (fillerCount >= 2) qualityIssues.push("article contains generic filler phrases (" + fillerCount + ")");
    if (wordCount < 350) qualityIssues.push("article lacks sufficient substantive detail (fewer than 350 words)");
    if (qualityIssues.length) {
      const reason = `${original.title}: ${qualityIssues.join("; ")}`;
      console.warn("Skipping an article that fails editorial/on-page checks (" + reason + ").");
      rejectionReasons.push(reason);
      continue;
    }
    if (heldForHumanReview) {
      const reason = `${original.title}: held for human review because it concerns ${heldForHumanReview}`;
      console.warn(reason);
      rejectionReasons.push(reason);
      continue;
    }
    if (!attributedInOpening) {
      const reason = `${original.title}: identify ${original.source?.name || "the publisher"} in the opening paragraph`;
      console.warn(reason);
      rejectionReasons.push(reason);
      continue;
    }
    if (unsupportedClaim) {
      const reason = `${original.title}: unsupported high-impact claim (${unsupportedClaim}); remove it or omit the story`;
      console.warn(reason);
      rejectionReasons.push(reason);
      continue;
    }
    if (unsupportedNumber) {
      const reason = `${original.title}: unsupported number (${unsupportedNumber}); remove it or omit the story`;
      console.warn(reason);
      rejectionReasons.push(reason);
      continue;
    }
    if (duplicateCoverage) {
      const reason = `${original.title}: likely duplicate coverage of another selected story`;
      console.warn(reason);
      rejectionReasons.push(reason);
      continue;
    }

    seenSources.add(sourceKey);
    validated.push({
      title,
      content: contentWithInlineSource,
      category,
      source_url: original.url,
      image_url: isUsableArticleImage(original.urlToImage) ? original.urlToImage : null,
      seo_description: seoDescription,
    });
    if (validated.length >= ARTICLE_COUNT) break;
  }

  if (validated.length === 0) {
    const details = rejectionReasons.slice(0, 8).join(" | ");
    throw new Error("No articles passed the editorial checks. " + (details || "Gemini returned no usable article objects."));
  }
  return validated;
}


const X_KEYWORD_STOPWORDS = new Set([
  "about", "after", "against", "also", "among", "another", "around", "because",
  "before", "being", "between", "could", "first", "from", "have", "into", "just",
  "more", "most", "news", "over", "said", "says", "than", "that", "their",
  "there", "these", "they", "this", "those", "through", "today", "under",
  "until", "were", "what", "when", "where", "which", "while", "will", "with",
  "would", "your", "amid", "amidst", "report", "reports", "update", "updates",
  "latest", "video", "photos", "explained"
]);

function extractArticleKeywords(article, maximum = 4) {
  const title = String(article.title || "");
  const description = String(article.seo_description || "");
  const words = (title + " " + description).match(/[A-Za-z][A-Za-z0-9'-]{2,}/g) || [];
  const titleWords = title.match(/[A-Za-z][A-Za-z0-9'-]{2,}/g) || [];
  const seen = new Set();
  const keywords = [];

  for (const rawWord of [...titleWords, ...words]) {
    const word = rawWord.replace(/^['-]+|['-]+$/g, "");
    const normalized = word.toLowerCase();
    if (word.length < 3 || X_KEYWORD_STOPWORDS.has(normalized) || seen.has(normalized) || /^\d+$/.test(word)) continue;
    seen.add(normalized);
    keywords.push(word);
    if (keywords.length >= maximum) break;
  }
  return keywords;
}

function articleHashtag(value) {
  const words = String(value || "").match(/[A-Za-z0-9]+/g) || [];
  if (!words.length) return "";
  const tag = words.map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join("");
  return tag.length >= 3 && tag.length <= 30 ? "#" + tag : "";
}

function buildXPostText(article, articleUrl) {
  // Keep the exact headline published on the website; do not generate a different story.
  const headline = String(article.title || "Latest news").replace(/\s+/g, " ").trim();
  const keywords = extractArticleKeywords(article, 4);
  const categoryTags = {
    Politics: "#Politics",
    Tech: "#Technology",
    Economy: "#Business",
    Culture: "#Entertainment",
    Sports: "#Sports",
  };
  const hashtags = [];
  const categoryTag = categoryTags[article.category];
  if (categoryTag) hashtags.push(categoryTag);
  const subjectTag = articleHashtag(keywords[0]);
  if (subjectTag && !hashtags.includes(subjectTag)) hashtags.push(subjectTag);

  const formatTopics = () => [...keywords, ...hashtags];
  const makeSuffix = () => {
    const items = formatTopics();
    const line = items.length ? "Topics: " + items.join(", ") : "";
    return (line ? "\n" + line : "") + "\n" + articleUrl;
  };

  let suffix = makeSuffix();
  let headlineBudget = Math.max(35, 280 - suffix.length - 1);
  let postText = (headline.length > headlineBudget
    ? headline.slice(0, Math.max(1, headlineBudget - 1)).trimEnd() + "…"
    : headline) + suffix;

  // Remove optional terms before shortening the headline further.
  while (postText.length > 280 && hashtags.length > 1) {
    hashtags.pop();
    suffix = makeSuffix();
    headlineBudget = Math.max(35, 280 - suffix.length - 1);
    postText = (headline.length > headlineBudget
      ? headline.slice(0, Math.max(1, headlineBudget - 1)).trimEnd() + "…"
      : headline) + suffix;
  }
  while (postText.length > 280 && keywords.length) {
    keywords.pop();
    suffix = makeSuffix();
    headlineBudget = Math.max(35, 280 - suffix.length - 1);
    postText = (headline.length > headlineBudget
      ? headline.slice(0, Math.max(1, headlineBudget - 1)).trimEnd() + "…"
      : headline) + suffix;
  }
  if (postText.length > 280) {
    suffix = "\n" + articleUrl;
    headlineBudget = Math.max(1, 280 - suffix.length);
    postText = (headline.length > headlineBudget
      ? headline.slice(0, Math.max(1, headlineBudget - 1)).trimEnd() + "…"
      : headline) + suffix;
  }
  return postText;
}


async function bufferGraphQL(apiKey, query, variables = {}) {
  const response = await fetchWithRetry(
    "https://api.buffer.com",
    {
      method: "POST",
      headers: {
        Authorization: "Bearer " + apiKey,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ query, variables }),
    },
    "Buffer API request",
    1, // Do not retry a 30-day quota 429; repeated retries cannot clear the monthly limit.
  );

  const payload = await response.json();
  if (Array.isArray(payload?.errors) && payload.errors.length) {
    throw new Error("Buffer GraphQL error: " + payload.errors.map((item) => item.message).join("; ").slice(0, 900));
  }
  return payload?.data ?? {};
}

async function discoverBufferChannels(apiKey) {
  const organizationsData = await bufferGraphQL(
    apiKey,
    "query GetOrganizations { account { organizations { id name } } }",
  );
  const organizations = organizationsData?.account?.organizations || [];
  const discovered = [];

  for (const organization of organizations) {
    const channelsData = await bufferGraphQL(
      apiKey,
      "query GetChannels($organizationId: OrganizationId!) { channels(input: { organizationId: $organizationId }) { id name displayName service } }",
      { organizationId: organization.id },
    );
    for (const channel of channelsData?.channels || []) {
      discovered.push({ ...channel, organizationName: organization.name });
    }
  }

  const serviceOf = (channel) => String(channel.service || "").toLowerCase().replace(/[^a-z]/g, "");
  const xChannels = discovered.filter((channel) => ["x", "twitter", "twitterx"].includes(serviceOf(channel)));
  const substackChannels = discovered.filter((channel) => serviceOf(channel).includes("substack"));
  const xChannel = xChannels[0] || null;
  const substackChannel = substackChannels[0] || null;

  console.log("Buffer channels discovered: " + discovered.map((channel) =>
    String(channel.displayName || channel.name || "Unnamed") + " [" + String(channel.service || "unknown") + "]"
  ).join(", "));
  return [
    ...(xChannel ? [{ name: "X", id: xChannel.id }] : []),
    ...(substackChannel ? [{ name: "Substack", id: substackChannel.id }] : []),
  ];
}

async function createBufferPost(apiKey, channelId, text, imageUrl = "", options = {}) {
  const input = {
    text,
    channelId,
    needsApproval: false,
    schedulingType: "automatic",
    mode: options.mode || "shareNow",
  };
  if (imageUrl) input.assets = [{ image: { url: imageUrl } }];
  if (options.metadata) input.metadata = options.metadata;

  const query = "mutation CreatePost($input: CreatePostInput!) { createPost(input: $input) { ... on PostActionSuccess { post { id text status } } ... on MutationError { message } } }";
  const data = await bufferGraphQL(apiKey, query, { input });
  const result = data?.createPost;

  if (result?.message) throw new Error("Buffer could not create the post: " + result.message);
  if (!result?.post?.id) {
    throw new Error("Buffer did not confirm the post was created: " + JSON.stringify(result).slice(0, 700));
  }
  return result.post;
}

async function discoverPinterestTarget(apiKey) {
  const organizationsData = await bufferGraphQL(
    apiKey,
    "query GetOrganizations { account { organizations { id name } } }",
  );
  const organizations = organizationsData?.account?.organizations || [];
  for (const organization of organizations) {
    const channelsData = await bufferGraphQL(
      apiKey,
      "query GetChannels($organizationId: OrganizationId!) { channels(input: { organizationId: $organizationId }) { id name displayName service } }",
      { organizationId: organization.id },
    );
    const channels = channelsData?.channels || [];
    const channel = channels.find((item) => String(item.service || "").toLowerCase().includes("pinterest"));
    if (!channel) continue;

    const channelDetails = await bufferGraphQL(
      apiKey,
      "query GetChannelWithSubprofiles($channelId: ChannelId!) { channel(input: { id: $channelId }) { id metadata { ... on PinterestMetadata { boards { name serviceId } } } } }",
      { channelId: channel.id },
    );
    const boards = channelDetails?.channel?.metadata?.boards || [];
    if (!boards.length) throw new Error("Pinterest is connected in Buffer, but no Pinterest boards were returned.");

    const boardNames = [
      "US Breaking News",
      "US Politics & Government",
      "American Business & Economy",
      "US Sports News",
      "Entertainment & Celebrity News",
      "Technology & Innovation",
    ];
    const boardsByName = {};
    for (const name of boardNames) {
      const board = boards.find((item) => String(item.name || "").trim().toLowerCase() === name.toLowerCase());
      if (!board?.serviceId) {
        throw new Error("Pinterest board not found in Buffer: '" + name + "'. Boards returned: " + boards.map((item) => item.name).join(", "));
      }
      boardsByName[name] = { serviceId: board.serviceId, name: board.name };
    }
    return { channelId: channel.id, boardsByName };
  }
  throw new Error("No Pinterest channel was found in the Buffer organizations connected to this API key.");
}

function buildPinterestDescription(article) {
  const base = String(article.seo_description || article.title || "Read the latest story at USA Daily News.")
    .replace(/\s+/g, " ").trim();
  const keywords = extractArticleKeywords(article, 5);
  const categoryTags = {
    Politics: "#USPolitics",
    Tech: "#Technology",
    Economy: "#BusinessNews",
    Culture: "#EntertainmentNews",
    Sports: "#SportsNews",
  };
  const tags = [];
  if (categoryTags[article.category]) tags.push(categoryTags[article.category]);
  for (const keyword of keywords.slice(0, 3)) {
    const tag = articleHashtag(keyword);
    if (tag && !tags.includes(tag)) tags.push(tag);
  }
  return (base + (tags.length ? "\n\n" + tags.join(" ") : "")).slice(0, 500);
}

async function postArticleToPinterest(article, articleUrl, apiKey, target) {
  const categoryBoardNames = {
    Politics: "US Politics & Government",
    Economy: "American Business & Economy",
    Sports: "US Sports News",
    Culture: "Entertainment & Celebrity News",
    Tech: "Technology & Innovation",
  };
  const requestedBoardName = categoryBoardNames[article.category] || "US Breaking News";
  const board = target.boardsByName[requestedBoardName] || target.boardsByName["US Breaking News"];
  const imageUrl = typeof article.image_url === "string" && /^https:\/\/\S+$/i.test(article.image_url.trim())
    ? article.image_url.trim()
    : "https://usadailynews.space/substack-fallback.webp";
  const title = String(article.title || "USA Daily News").replace(/\s+/g, " ").trim().slice(0, 100);
  const description = buildPinterestDescription(article);
  const post = await createBufferPost(apiKey, target.channelId, description, imageUrl, {
    mode: "addToQueue",
    metadata: {
      pinterest: {
        boardServiceId: board.serviceId,
        title,
        url: articleUrl,
      },
    },
  });
  console.log("Created Pinterest Pin for board '" + board.name + "': " + post.id);
  console.log("Pinterest image URL: " + imageUrl);
}

async function postArticleToBuffer(article, articleUrl, apiKey, channelId, channelName) {
  const text = buildXPostText(article, articleUrl);
  const isSubstack = String(channelName).toLowerCase() === "substack";
  const fallbackImageUrl = "https://usadailynews.space/substack-fallback.webp";

  let post;
  let usedImageUrl = "";

  if (isSubstack) {
    const articleImageUrl = typeof article.image_url === "string" && /^https:\/\/\S+$/i.test(article.image_url.trim())
      ? article.image_url.trim()
      : "";
    usedImageUrl = articleImageUrl || fallbackImageUrl;

    try {
      post = await createBufferPost(apiKey, channelId, text, usedImageUrl);
    } catch (error) {
      const isImageFailure = /image|asset|media|dimension|format|file|not found|fetch/i.test(String(error?.message || error));
      if (!articleImageUrl || !isImageFailure) throw error;

      console.warn("Substack could not use the article's source image; retrying with the USA Daily News branded fallback image: " + (error?.message || error));
      usedImageUrl = fallbackImageUrl;
      post = await createBufferPost(apiKey, channelId, text, usedImageUrl);
    }

    console.log("Created Substack Note with image: " + post.id);
    console.log("Substack image URL: " + usedImageUrl);
  } else {
    post = await createBufferPost(apiKey, channelId, text);
    console.log("Created X post: " + post.id);
  }

  console.log("Buffer post text: " + text);
}

async function publishArticles(articles, supabaseUrl, bearerToken) {
  let successCount = 0;
  const publishedUrls = [];
  const bufferApiKey = process.env.BUFFER_API_KEY?.trim() || "";

  // These channel IDs are already configured as GitHub Actions environment
  // variables. Use them directly instead of querying Buffer for organizations,
  // channels and Pinterest boards on every automation run. This protects the
  // Free plan's limited 30-day API request allowance for actual post creation.
  const bufferChannels = [
    ...(process.env.BUFFER_X_CHANNEL_ID?.trim()
      ? [{ name: "X", id: process.env.BUFFER_X_CHANNEL_ID.trim() }]
      : []),
    ...(process.env.BUFFER_SUBSTACK_CHANNEL_ID?.trim()
      ? [{ name: "Substack", id: process.env.BUFFER_SUBSTACK_CHANNEL_ID.trim() }]
      : []),
  ];

  if (!bufferApiKey || bufferChannels.length === 0) {
    console.log("Buffer auto-posting is disabled: confirm BUFFER_API_KEY and the saved X/Substack channel IDs in GitHub Actions.");
  } else {
    console.log("Buffer auto-posting enabled using saved channel IDs: " +
      bufferChannels.map((channel) => channel.name).join(" and ") +
      ". No channel-discovery API calls will be made.");
  }

  for (const [index, article] of articles.entries()) {
    const response = await fetchWithRetry(
      supabaseUrl,
      {
        method: "POST",
        headers: {
          Authorization: "Bearer " + bearerToken,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(article),
      },
      "Supabase publish for article " + (index + 1),
    );
    const responseText = await response.text();
    let result = {};
    try { result = responseText ? JSON.parse(responseText) : {}; } catch { /* keep publishing diagnostics below */ }
    console.log("Published " + (index + 1) + "/" + articles.length + ": " + article.title + " (HTTP " + response.status + ")");
    if (responseText.trim()) console.log("Supabase response: " + responseText.slice(0, 300));

    const inserted = Array.isArray(result.articles) ? result.articles : [];
    for (const saved of inserted) {
      if (!Number.isFinite(Number(saved.id))) {
        console.warn("Website published the article but did not return an ID; skipping social posts.");
        continue;
      }

      const articleUrl = "https://usadailynews.space/article/" + Number(saved.id);
      publishedUrls.push(articleUrl);

      if (bufferApiKey) {
        for (const channel of bufferChannels) {
          try {
            await postArticleToBuffer(article, articleUrl, bufferApiKey, channel.id, channel.name);
            console.log("Queued website article for " + channel.name + ".");
          } catch (error) {
            // Keep successful website publication successful even if a social channel is unavailable.
            console.error("BUFFER AUTO-POST FAILED (" + channel.name + ") for " + articleUrl + ": " + (error?.message || error));
          }
        }
        // Pinterest channel discovery is intentionally not run here. It used
        // several Buffer API requests per publishing cycle and exhausted free
        // request quota. X and Substack use the saved IDs above.
      }
    }
    successCount += 1;
  }
  return { successCount, publishedUrls };
}
async function submitToIndexNow(urls) {
  const uniqueUrls = [...new Set(urls)].filter((url) => {
    try { return new URL(url).origin === "https://usadailynews.space"; } catch { return false; }
  });
  if (uniqueUrls.length === 0) {
    console.log("IndexNow: no newly published article URLs to submit.");
    return;
  }

  const key = "67ea1ee29eb144169b730af2f82ab722";
  const response = await fetchWithRetry("https://api.indexnow.org/IndexNow", {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({
      host: "usadailynews.space",
      key,
      keyLocation: `https://usadailynews.space/${key}.txt`,
      urlList: uniqueUrls,
    }),
  }, "IndexNow URL submission", 3);

  console.log(`IndexNow accepted ${uniqueUrls.length} newly published URL(s) (HTTP ${response.status}).`);
}

function isNoPublishableStoryError(error) {
  const message = typeof error === "string" ? error : String(error?.message || error || "");
  return /found no publishable stories in the supplied evidence|no articles passed the editorial checks|no stories have enough source material/i.test(message);
}

async function main() {
  const supabaseUrl = requiredEnv("SUPABASE_FUNCTION_URL");
  const bearerToken = requiredEnv("SUPABASE_BEARER_TOKEN");
  const publishedResponse = await fetchWithRetry(supabaseUrl, { method: "GET", headers: { Authorization: "Bearer " + bearerToken, Accept: "application/json" } }, "Previously published article lookup");
  const publishedData = await publishedResponse.json();
  const publishedArticles = Array.isArray(publishedData?.articles) ? publishedData.articles : [];
  let trendTopics = [];
  try {
    const trendReport = JSON.parse(await readFile("reports/us-trends/trending-us-topics.json", "utf8"));
    trendTopics = Array.isArray(trendReport.trends)
      ? trendReport.trends.filter((trend) => trend?.topic && trend?.editorial && trend.editorial.filtered !== true)
      : [];
    console.log("Loaded " + trendTopics.length + " editorially qualified US trending topics for article prioritization.");
  } catch (error) {
    console.warn("US trending-topic report unavailable; continuing with the normal RSS workflow: " + (error?.message || error));
  }
  console.log("Loaded " + publishedArticles.length + " previously published articles for duplicate protection.");
  await backfillMissingArticleImages(supabaseUrl, bearerToken);
  if (process.env.IMAGE_BACKFILL_ONLY === "true") {
    console.log("Image-only backfill completed; skipping news generation and publishing.");
    return;
  }
  const geminiApiKey = requiredEnv("GEMINI_API_KEY");
  if (!(await ensureDailyPublishCapacity())) return;
  // One run can publish no more than one source-grounded article.
  // The persistent daily counter applies to scheduled runs, manual runs and retries.
  console.log("Starting the evidence-led publishing check (one article maximum per run).");
  const sourceArticles = await getHeadlines(publishedArticles, trendTopics);
  if (sourceArticles.length === 0) {
    console.log("No stories passed the source-evidence threshold. This publishing check is complete; nothing was published.");
    return;
  }

  let generated;
  let articles;
  let generationProvider = "Gemini";

  // Groq is a real fallback for empty Gemini selections, provider errors,
  // and drafts rejected by the independent editorial validator.
  try {
    console.log("Generating one evidence-led article with Gemini.");
    generated = await generateArticles(geminiApiKey, sourceArticles, "", "gemini", trendTopics);
    articles = validateAndNormalize(generated, sourceArticles);
  } catch (geminiError) {
    const geminiMessage = String(geminiError?.message || geminiError);
    console.warn("Gemini did not produce an article that passed the publishing checks: " + geminiMessage);

    if (!process.env.GROQ_API_KEY?.trim()) {
      if (isNoPublishableStoryError(geminiMessage)) {
        console.log("No article met the source and quality requirements, and Groq is not configured. Nothing was published; the run completed normally.");
        return;
      }
      throw geminiError;
    }

    try {
      console.log("Trying Groq fallback with up to four best-ranked source candidates and expanded source evidence.");
      generated = await generateArticles(
        geminiApiKey,
        sourceArticles,
        "The Gemini attempt did not produce an article that passed independent validation. Reason: " +
          geminiMessage.slice(0, 1800) +
          "\nChoose a different eligible candidate when possible. Do not reuse a candidate rejected for a factual, originality, length, or source-evidence problem. Keep every existing editorial requirement and hard length rule.",
        "groq",
        trendTopics
      );
      try {
        articles = validateAndNormalize(generated, sourceArticles);
      } catch (firstGroqValidationError) {
        const validationMessage = String(firstGroqValidationError?.message || firstGroqValidationError);
        const retryableQualityFailure = /article body is shorter than|fewer than 350 words|SEO description must be complete/i.test(validationMessage);
        if (!retryableQualityFailure) throw firstGroqValidationError;

        // Do one evidence-preserving correction attempt with a different source.
        // The rejected source is excluded instead of being expanded or padded.
        const rejectedUrls = new Set(generated.map((item) => normalizedUrl(item?.source_url)).filter(Boolean));
        const retrySources = sourceArticles.filter((item) => !rejectedUrls.has(normalizedUrl(item.url)));
        if (!retrySources.length) throw firstGroqValidationError;
        console.warn("Groq draft failed a correctable length/SEO validation check. Retrying once with the rejected source excluded: " + validationMessage.slice(0, 800));
        generated = await generateArticles(
          geminiApiKey,
          retrySources,
          "A previous Groq draft failed independent validation: " + validationMessage.slice(0, 800) +
            "\nThe previous source URL is excluded. Select a different source. The article must contain at least " + ARTICLE_TARGET_CHARS +
            " characters and 350 words; aim for 3,100-3,600 characters and 420-500 words only when the evidence supports every paragraph. Write a complete, article-specific SEO sentence of 140-155 characters. Do not pad, truncate a sentence, or add facts.",
          "groq",
          trendTopics
        );
        articles = validateAndNormalize(generated, retrySources);
      }
      generationProvider = "Groq";
    } catch (groqError) {
      const groqMessage = String(groqError?.message || groqError);
      console.warn("Groq fallback did not produce an article that passed the publishing checks: " + groqMessage);

      if (isNoPublishableStoryError(groqMessage)) {
        console.log("Neither provider found an article that met every source, originality and length requirement. Nothing was published; this is a completed editorial skip, not a workflow failure.");
        console.log("Gemini result: " + geminiMessage.slice(0, 900));
        console.log("Groq result: " + groqMessage.slice(0, 900));
        return;
      }

      throw new Error(
        "Article generation failed. Gemini: " + geminiMessage.slice(0, 900) +
        " | Groq fallback: " + groqMessage.slice(0, 1200)
      );
    }
  }

  // Final non-bypassable publishing gate: every article body must contain at least
  // 2,500 characters, regardless of provider or any earlier validation path.
  const shortArticles = articles.filter((article) =>
    typeof article.content !== "string" || article.content.trim().length < ARTICLE_TARGET_CHARS
  );
  if (shortArticles.length > 0) {
    throw new Error(
      "Publishing blocked: " + shortArticles.length + " article(s) are below the absolute " + ARTICLE_TARGET_CHARS + "-character minimum. Nothing will be published."
    );
  }

  const minimumArticles = positiveInteger(process.env.MIN_ARTICLES, 1);
  console.log(`${generationProvider} generated ${generated.length} result(s); ${articles.length} article(s) passed validation.`);
  if (articles.length < minimumArticles) {
    throw new Error(`Only ${articles.length} article(s) passed validation; at least ${minimumArticles} are required. Nothing will be published this run.`);
  }
  console.log("Article preview:");
  for (const [index, article] of articles.entries()) {
    console.log(`${index + 1}. [${article.category}] ${article.title}`);
  }

  if (!PUBLISH_ENABLED) {
    console.log("DRY RUN ONLY: Publishing is disabled. Nothing was sent to the website.");
    console.log("To publish manually, run the workflow again and check the publish box. To enable scheduled publishing, set repository variable PUBLISH_ENABLED to true after testing.");
    return;
  }

  if (articles.length !== 1) {
    throw new Error("Publishing blocked: each run must contain exactly one validated article.");
  }
  // Reserve the daily slot before sending the write request. Failed or uncertain writes
  // still consume a slot, preventing a retry from exceeding the daily ceiling.
  await reserveDailyPublishSlot();
  const { successCount, publishedUrls } = await publishArticles(articles, supabaseUrl, bearerToken);
  console.log(`Finished publishing: ${successCount} article(s) sent to the website.`);
  await submitToIndexNow(publishedUrls);
}

main().catch((error) => {
  console.error(`NEWS AUTOMATION FAILED: ${error?.message || error}`);
  process.exitCode = 1;
});

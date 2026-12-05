// @ts-check

const API_BASE = "https://www.tabnews.com.br/api/v1";
const SITE_BASE = "https://www.tabnews.com.br";
const MAX_LIST_ITEMS = 100; // Lintel list component limit
const TAB_CACHE_TTL_MS = 3 * 60 * 1000; // 3 min per tab
const USER_CACHE_TTL_MS = 15 * 60 * 1000; // 15 min for /user
const POST_CACHE_TTL_MS = 10 * 60 * 1000; // 10 min for opened posts
const COMMENTS_CACHE_TTL_MS = 5 * 60 * 1000; // 5 min for post comments
const MAX_COMMENTS_RENDERED = 25;
const RATE_LIMIT_COOLDOWN_MS = 60 * 1000; // 60s backoff after HTTP 429

/**
 * @typedef {"relevant" | "new" | "old" | "mine"} FeedTab
 */

/**
 * @typedef {{
 *   id: string;
 *   owner_username: string;
 *   slug: string;
 *   title: string;
 *   subtitle: string;
 *   badge: string;
 *   badgeTone: "accent" | "danger" | "muted";
 *   tabcoins: number;
 *   children_deep_count: number;
 *   published_at: string;
 *   url: string;
 * }} FeedItem
 */

/**
 * @typedef {{
 *   id: string;
 *   owner_username: string;
 *   slug: string;
 *   title: string;
 *   body: string;
 *   source_url: string | null;
 *   tabcoins: number;
 *   children_deep_count: number;
 *   published_at: string;
 *   url: string;
 * }} PostDetail
 */

/**
 * @typedef {{
 *   username: string;
 *   tabcoins: number;
 *   tabcash: number;
 * }} AuthenticatedUser
 */

/**
 * @typedef {{
 *   activeTab: FeedTab;
 *   feeds: {
 *     relevant: FeedItem[];
 *     new: FeedItem[];
 *     old: FeedItem[];
 *     mine: FeedItem[];
 *   };
 *   tabFetchedAt: {
 *     relevant: number;
 *     new: number;
 *     old: number;
 *     mine: number;
 *   };
 *   tabPage: {
 *     relevant: number;
 *     new: number;
 *     old: number;
 *     mine: number;
 *   };
 *   tabHasMore: {
 *     relevant: boolean;
 *     new: boolean;
 *     old: boolean;
 *     mine: boolean;
 *   };
 *   postCache: Record<string, { post: PostDetail; fetchedAt: number }>;
 *   commentsCache: Record<string, { items: any[]; fetchedAt: number }>;
 *   readerTab: "article" | "comments";
 *   user: AuthenticatedUser | null;
 *   userFetchedAt: number;
 *   authError: string | null;
 *   selectedPost: PostDetail | null;
 *   replyTarget: { id: string; owner_username: string } | null;
 *   expandedThreads: Record<string, boolean>;
 *   voteStatus: { text: string; tone: "success" | "danger" | "muted" } | null;
 *   commentStatus: { text: string; tone: "success" | "danger" | "muted" } | null;
 *   lastUpdated: string | null;
 *   error: string | null;
 *   mineError: string | null;
 *   rateLimitedUntil: number;
 * }} TabNewsState
 */

/**
 * @param {number} n
 * @returns {string}
 */
function pad2(n) {
  return n < 10 ? "0" + n : String(n);
}

/**
 * @param {Date} date
 * @returns {string}
 */
function formatTime(date) {
  return pad2(date.getHours()) + ":" + pad2(date.getMinutes());
}

/**
 * @param {string | undefined | null} iso
 * @param {Date} now
 * @returns {string}
 */
function formatRelativeDate(iso, now) {
  if (!iso) return "";
  const published = new Date(iso);
  if (Number.isNaN(published.getTime())) return "";
  const diffMin = Math.max(0, Math.floor((now.getTime() - published.getTime()) / 60000));
  if (diffMin < 1) return "agora";
  if (diffMin < 60) return diffMin + "m";
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return diffHours + "h";
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 30) return diffDays + "d";
  return pad2(published.getDate()) + "/" + pad2(published.getMonth() + 1);
}

/**
 * @param {unknown} value
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function clampNumber(value, fallback, min, max) {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

/**
 * @param {unknown} raw
 * @returns {string}
 */
function sanitizeUsername(raw) {
  if (typeof raw !== "string") return "";
  return raw.trim().replace(/^@+/, "").replace(/[^a-zA-Z0-9_-]/g, "");
}

/**
 * @param {string | null} url
 * @returns {string}
 */
function extractHost(url) {
  if (!url) return "";
  const match = url.match(/^https?:\/\/([^/]+)/i);
  return match ? match[1] : url;
}

/**
 * @param {any[]} rows
 * @param {Date} now
 * @returns {FeedItem[]}
 */
function mapFeedItems(rows, now) {
  if (!Array.isArray(rows)) return [];
  /** @type {FeedItem[]} */
  const items = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (!r || !r.slug || !r.owner_username || !r.title) continue;
    const tabcoins = typeof r.tabcoins === "number" ? r.tabcoins : 0;
    const comments = typeof r.children_deep_count === "number" ? r.children_deep_count : 0;
    const when = formatRelativeDate(r.published_at, now);
    const subtitleParts = ["@" + r.owner_username, comments + " com"];
    if (when) subtitleParts.push(when);
    items.push({
      id: String(r.id || r.owner_username + "/" + r.slug),
      owner_username: String(r.owner_username),
      slug: String(r.slug),
      title: String(r.title).trim(),
      subtitle: subtitleParts.join(" · "),
      badge: (tabcoins >= 0 ? "+" : "") + tabcoins,
      badgeTone: tabcoins > 0 ? "accent" : tabcoins < 0 ? "danger" : "muted",
      tabcoins,
      children_deep_count: comments,
      published_at: String(r.published_at || ""),
      url: SITE_BASE + "/" + r.owner_username + "/" + r.slug,
    });
  }
  return items;
}

/**
 * Truncates long Markdown cleanly for the popover reader.
 * @param {string} markdown
 * @param {number} maxChars
 * @returns {{ body: string; isLong: boolean }}
 */
function prepareMarkdownBody(markdown, maxChars) {
  if (!markdown || typeof markdown !== "string" || !markdown.trim()) {
    return { body: "_Esta publicação não possui texto no corpo._", isLong: false };
  }
  const normalized = markdown.replace(/\r\n/g, "\n").trim();
  if (normalized.length <= maxChars) {
    return { body: normalized, isLong: false };
  }

  let cut = normalized.slice(0, maxChars);
  const lastParagraph = cut.lastIndexOf("\n\n");
  if (lastParagraph > Math.floor(maxChars * 0.6)) {
    cut = cut.slice(0, lastParagraph);
  } else {
    const lastSpace = cut.lastIndexOf(" ");
    if (lastSpace > Math.floor(maxChars * 0.7)) {
      cut = cut.slice(0, lastSpace);
    }
  }

  const fenceMatches = cut.match(/```/g);
  if (fenceMatches && fenceMatches.length % 2 === 1) {
    cut = cut.trimEnd() + "\n```";
  }

  return { body: cut.trimEnd() + "\n\n…", isLong: true };
}

/**
 * Counts all nested replies under a comment node.
 * @param {any} node
 * @returns {number}
 */
function countReplies(node) {
  if (!node || !Array.isArray(node.children) || node.children.length === 0) return 0;
  let total = 0;
  for (let i = 0; i < node.children.length; i++) {
    const child = node.children[i];
    if (child && child.id && child.body) {
      total += 1 + countReplies(child);
    }
  }
  return total;
}

/**
 * Flattens TabNews comments tree showing top-level comments by default,
 * revealing nested replies only for expanded threads.
 * @param {any[]} nodes
 * @param {Date} now
 * @param {Record<string, boolean>} expandedThreads
 * @param {string} postAuthor
 * @returns {Array<{ id: string; owner_username: string; depth: number; replyCount: number; label: string; subtitle: string; badge: string; badgeTone: "accent" | "danger" | "muted" }>}
 */
function flattenComments(nodes, now, expandedThreads, postAuthor) {
  if (!Array.isArray(nodes) || nodes.length === 0) return [];
  /** @type {Array<{ id: string; owner_username: string; depth: number; replyCount: number; label: string; subtitle: string; badge: string; badgeTone: "accent" | "danger" | "muted" }>} */
  const items = [];

  /**
   * @param {any[]} list
   * @param {number} depth
   */
  function walk(list, depth) {
    for (let i = 0; i < list.length; i++) {
      if (items.length >= MAX_COMMENTS_RENDERED) return;
      const c = list[i];
      if (!c || !c.id || !c.body) continue;

      const id = String(c.id);
      const author = c.owner_username ? String(c.owner_username) : "anon";
      const coins = typeof c.tabcoins === "number" ? c.tabcoins : 0;
      const when = formatRelativeDate(c.published_at, now);
      const replyCount = depth === 0 ? countReplies(c) : 0;
      const isExpanded = Boolean(expandedThreads[id]);

      const rawBody = String(c.body).replace(/\r\n/g, "\n").trim();
      const formattedBody = rawBody
        .replace(/```[\s\S]*?```/g, (block) => {
          const inner = block.replace(/^```[^\n]*\n?/, "").replace(/\n?```$/, "").trim();
          return "\n" + inner + "\n";
        })
        .replace(/!\[([^\]]*)\]\([^)]+\)/g, (_, alt) => (alt ? "[imagem: " + alt + "]" : "[imagem]"))
        .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
        .replace(/^#{1,6}\s+/gm, "")
        .replace(/^[-*]\s+/gm, "• ")
        .replace(/^>\s?/gm, "│ ")
        .replace(/[*_~]/g, "")
        .replace(/\n{3,}/g, "\n\n")
        .trim();

      const singleLine = formattedBody.replace(/\s+/g, " ").trim();
      const isTruncated = singleLine.length > 180 || formattedBody.indexOf("\n") !== -1;
      const indentUnit = "\u00A0\u00A0\u00A0\u00A0";
      const labelIndent = depth > 0 ? indentUnit.repeat(Math.min(depth, 3)) + "↳ " : "";
      const subIndent = depth > 0 ? indentUnit.repeat(Math.min(depth, 3)) + "\u00A0\u00A0" : "";

      let displayText;
      if (!isExpanded && isTruncated) {
        displayText = labelIndent + (singleLine.length > 180 ? singleLine.slice(0, 177).trimEnd() + "…" : singleLine);
      } else if (depth > 0) {
        const lines = formattedBody.split("\n");
        displayText = lines
          .map((line, idx) => (idx === 0 ? labelIndent + line : line ? subIndent + line : ""))
          .join("\n");
      } else {
        displayText = formattedBody;
      }

      const isAuthor = postAuthor && author.toLowerCase() === postAuthor.toLowerCase();
      const subtitleParts = [isAuthor ? "@" + author + " (Autor)" : "@" + author];
      if (when) subtitleParts.push(when);
      if (depth === 0 && replyCount > 0) {
        const label = replyCount === 1 ? "1 resposta" : replyCount + " respostas";
        subtitleParts.push(isExpanded ? "▾ " + label : "▸ " + label);
      }

      const hasVisibleChildren = Array.isArray(c.children) && c.children.length > 0 && (depth > 0 || isExpanded);
      const isLastInThread = (depth === 0 && !hasVisibleChildren) || (depth > 0 && i === list.length - 1 && !hasVisibleChildren);

      items.push({
        id,
        owner_username: author,
        depth,
        replyCount,
        label: displayText || "(sem texto)",
        subtitle: subIndent + subtitleParts.join(" · ") + (isLastInThread ? "\n\u00A0" : ""),
        badge: (coins >= 0 ? "+" : "") + coins,
        badgeTone: coins > 0 ? "accent" : coins < 0 ? "danger" : "muted",
      });

      if (hasVisibleChildren) {
        walk(c.children, depth + 1);
      }
    }
  }

  walk(nodes, 0);
  return items;
}

/**
 * Inserts a newly posted reply under its parent comment in the cached tree.
 * @param {any[]} nodes
 * @param {string} parentId
 * @param {any} newComment
 * @returns {boolean}
 */
function insertReplyInTree(nodes, parentId, newComment) {
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (!n) continue;
    if (String(n.id) === parentId) {
      if (!Array.isArray(n.children)) n.children = [];
      n.children.unshift(newComment);
      return true;
    }
    if (Array.isArray(n.children) && insertReplyInTree(n.children, parentId, newComment)) {
      return true;
    }
  }
  return false;
}

/**
 * Builds request headers, attaching the session_id cookie when configured.
 * @param {any} ctx
 * @param {boolean} withAuth
 * @returns {Record<string, any>}
 */
function buildHeaders(ctx, withAuth) {
  /** @type {Record<string, any>} */
  const headers = { Accept: "application/json" };
  if (withAuth && ctx.hasSecret("session")) {
    headers.Cookie = ctx.secret("session", "session_id={}");
  }
  return headers;
}

/**
 * @param {any} ctx
 * @param {string} url
 * @param {boolean} [withAuth]
 * @returns {Promise<{ ok: boolean; status: number; data: any; error: string | null }>}
 */
async function fetchJson(ctx, url, withAuth) {
  /** @type {TabNewsState} */
  const state = ctx.state;
  const nowMs = ctx.now().getTime();

  if (state.rateLimitedUntil > nowMs) {
    const waitSec = Math.ceil((state.rateLimitedUntil - nowMs) / 1000);
    return {
      ok: false,
      status: 429,
      data: null,
      error: "Limite de requisições do TabNews atingido — tente em " + waitSec + "s.",
    };
  }

  try {
    const res = await ctx.http.get(url, {
      headers: buildHeaders(ctx, Boolean(withAuth)),
    });
    if (res.status === 429) {
      const retryHeader = res.headers && res.headers["retry-after"] ? Number(res.headers["retry-after"]) : NaN;
      const cooldownMs =
        Number.isFinite(retryHeader) && retryHeader > 0
          ? Math.min(300, Math.ceil(retryHeader)) * 1000
          : RATE_LIMIT_COOLDOWN_MS;
      state.rateLimitedUntil = nowMs + cooldownMs;
      return {
        ok: false,
        status: 429,
        data: null,
        error: "Limite de requisições do TabNews atingido (HTTP 429) — aguardando " + Math.ceil(cooldownMs / 1000) + "s.",
      };
    }
    if (res.status < 200 || res.status >= 300) {
      const apiMsg = res.json && res.json.message ? String(res.json.message) : "HTTP " + res.status;
      return { ok: false, status: res.status, data: res.json, error: apiMsg };
    }
    if (res.json === null || res.json === undefined) {
      return { ok: false, status: res.status, data: null, error: "Resposta inválida da API" };
    }
    return { ok: true, status: res.status, data: res.json, error: null };
  } catch (err) {
    const msg = err && err.message ? String(err.message) : "Falha na requisição";
    return { ok: false, status: 0, data: null, error: msg };
  }
}

/**
 * @param {any} ctx
 * @param {string} url
 * @param {Record<string, any>} body
 * @returns {Promise<{ ok: boolean; status: number; data: any; error: string | null }>}
 */
async function postJson(ctx, url, body) {
  /** @type {TabNewsState} */
  const state = ctx.state;
  const nowMs = ctx.now().getTime();

  if (state.rateLimitedUntil > nowMs) {
    const waitSec = Math.ceil((state.rateLimitedUntil - nowMs) / 1000);
    return {
      ok: false,
      status: 429,
      data: null,
      error: "Aguarde " + waitSec + "s (limite da API).",
    };
  }

  try {
    const res = await ctx.http.post(url, {
      headers: buildHeaders(ctx, true),
      json: body,
    });
    if (res.status === 429) {
      state.rateLimitedUntil = nowMs + RATE_LIMIT_COOLDOWN_MS;
      return {
        ok: false,
        status: 429,
        data: null,
        error: "Limite de requisições atingido (HTTP 429) — aguarde 60s.",
      };
    }
    if (res.status < 200 || res.status >= 300) {
      const apiMsg = res.json && res.json.message ? String(res.json.message) : "HTTP " + res.status;
      return { ok: false, status: res.status, data: res.json, error: apiMsg };
    }
    return { ok: true, status: res.status, data: res.json, error: null };
  } catch (err) {
    const msg = err && err.message ? String(err.message) : "Falha na requisição";
    return { ok: false, status: 0, data: null, error: msg };
  }
}

/**
 * Fetches authenticated user info if session secret is set and cache is stale.
 * @param {any} ctx
 * @param {boolean} force
 */
async function ensureUser(ctx, force) {
  /** @type {TabNewsState} */
  const state = ctx.state;
  const nowMs = ctx.now().getTime();

  if (!ctx.hasSecret("session")) {
    state.user = null;
    state.authError = null;
    state.userFetchedAt = 0;
    return;
  }

  if (!force && state.user && nowMs - state.userFetchedAt < USER_CACHE_TTL_MS) {
    return;
  }

  const userRes = await fetchJson(ctx, API_BASE + "/user", true);
  if (userRes.ok && userRes.data && userRes.data.username) {
    state.user = {
      username: String(userRes.data.username),
      tabcoins: typeof userRes.data.tabcoins === "number" ? userRes.data.tabcoins : 0,
      tabcash: typeof userRes.data.tabcash === "number" ? userRes.data.tabcash : 0,
    };
    state.userFetchedAt = nowMs;
    state.authError = null;
  } else if (userRes.status === 401 || userRes.status === 403) {
    state.user = null;
    state.authError = userRes.error || "HTTP " + userRes.status;
  } else if (userRes.error) {
    state.authError = userRes.error;
  }
}

/**
 * Appends new items to an existing feed list without duplicates, capped at MAX_LIST_ITEMS.
 * @param {FeedItem[]} existing
 * @param {FeedItem[]} incoming
 * @returns {FeedItem[]}
 */
function mergeFeedItems(existing, incoming) {
  /** @type {Record<string, boolean>} */
  const seen = {};
  /** @type {FeedItem[]} */
  const merged = [];
  for (let i = 0; i < existing.length && merged.length < MAX_LIST_ITEMS; i++) {
    seen[existing[i].id] = true;
    merged.push(existing[i]);
  }
  for (let i = 0; i < incoming.length && merged.length < MAX_LIST_ITEMS; i++) {
    if (!seen[incoming[i].id]) {
      seen[incoming[i].id] = true;
      merged.push(incoming[i]);
    }
  }
  return merged;
}

/**
 * Fetches ONLY the requested tab page (1 HTTP request) to avoid TabNews 429 rate limits.
 * @param {any} ctx
 * @param {FeedTab} tab
 * @param {boolean} force
 * @param {boolean} [append]
 */
async function ensureTab(ctx, tab, force, append) {
  /** @type {TabNewsState} */
  const state = ctx.state;
  const now = ctx.now();
  const nowMs = now.getTime();
  const perPage = clampNumber(ctx.settings.perPage, 10, 5, 20);

  if (!append && !force && state.tabFetchedAt[tab] > 0 && nowMs - state.tabFetchedAt[tab] < TAB_CACHE_TTL_MS) {
    return;
  }

  if (append && state.feeds[tab].length >= MAX_LIST_ITEMS) {
    state.tabHasMore[tab] = false;
    return;
  }

  const nextPage = append ? (state.tabPage[tab] || 1) + 1 : 1;

  if (tab === "mine") {
    await ensureUser(ctx, force && !append);
    const effectiveUsername = state.user ? state.user.username : sanitizeUsername(ctx.settings.username);
    if (!effectiveUsername) {
      state.feeds.mine = [];
      state.tabPage.mine = 1;
      state.tabHasMore.mine = false;
      state.mineError = null;
      return;
    }

    const mineRes = await fetchJson(
      ctx,
      API_BASE +
        "/contents/" +
        encodeURIComponent(effectiveUsername) +
        "?page=" +
        nextPage +
        "&per_page=" +
        perPage +
        "&strategy=new",
      Boolean(ctx.hasSecret("session")),
    );

    if (mineRes.ok) {
      const rawRows = Array.isArray(mineRes.data) ? mineRes.data : [];
      const rootPosts = rawRows.filter((item) => item && !item.parent_id && item.title);
      const mapped = mapFeedItems(rootPosts, now);
      state.feeds.mine = append ? mergeFeedItems(state.feeds.mine, mapped) : mapped.slice(0, MAX_LIST_ITEMS);
      state.tabPage.mine = nextPage;
      state.tabHasMore.mine = rawRows.length >= perPage && state.feeds.mine.length < MAX_LIST_ITEMS;
      state.tabFetchedAt.mine = nowMs;
      state.mineError = null;
      state.error = null;
      state.lastUpdated = formatTime(now);
    } else {
      state.mineError = mineRes.error || "Erro desconhecido";
    }
    return;
  }

  const res = await fetchJson(
    ctx,
    API_BASE + "/contents?page=" + nextPage + "&per_page=" + perPage + "&strategy=" + tab,
    false,
  );

  if (res.ok) {
    const rawRows = Array.isArray(res.data) ? res.data : [];
    const mapped = mapFeedItems(rawRows, now);
    state.feeds[tab] = append ? mergeFeedItems(state.feeds[tab], mapped) : mapped.slice(0, MAX_LIST_ITEMS);
    state.tabPage[tab] = nextPage;
    state.tabHasMore[tab] = rawRows.length >= perPage && state.feeds[tab].length < MAX_LIST_ITEMS;
    state.tabFetchedAt[tab] = nowMs;
    state.error = null;
    state.lastUpdated = formatTime(now);
  } else {
    state.error = res.error || "Erro desconhecido";
  }
}

/**
 * @param {any} ctx
 * @param {TabNewsState} state
 */
function buildUi(ctx, state) {
  const now = ctx.now();
  const topPost = state.feeds.relevant[0] || state.feeds[state.activeTab][0];
  const barTooltip = topPost
    ? "TabNews · Top: " + topPost.title + (state.lastUpdated ? " (" + state.lastUpdated + ")" : "")
    : "TabNews";

  const barDisplay = typeof ctx.settings.barDisplay === "string" ? ctx.settings.barDisplay : "name";
  /** @type {string | undefined} */
  let barText = "TabNews";
  if (barDisplay === "icon_only") {
    barText = undefined;
  } else if (barDisplay === "tabcoins") {
    barText = state.user ? "TabNews · " + state.user.tabcoins : "TabNews";
  } else if (barDisplay === "tabcoins_only") {
    barText = state.user ? String(state.user.tabcoins) : "TabNews";
  } else if (barDisplay === "tabcash") {
    barText = state.user ? "TabNews · " + state.user.tabcash : "TabNews";
  } else if (barDisplay === "tabcoins_tabcash") {
    barText = state.user ? "TabNews · " + state.user.tabcoins + " · " + state.user.tabcash : "TabNews";
  } else if (barDisplay === "top_post") {
    if (topPost && topPost.title) {
      barText = topPost.title.length > 36 ? topPost.title.slice(0, 35).trimEnd() + "…" : topPost.title;
    } else {
      barText = "TabNews";
    }
  }

  /** @type {Record<string, any>} */
  const bar = {
    icon: "\uE8A5",
    tooltip: barTooltip,
    tone: state.error ? "warning" : "default",
  };
  if (barText !== undefined) {
    bar.text = barText;
  }

  // Reader View
  if (state.selectedPost) {
    const post = state.selectedPost;
    const maxPreviewChars = clampNumber(ctx.settings.maxPreviewChars, 3000, 800, 8000);
    const { body, isLong } = prepareMarkdownBody(post.body, maxPreviewChars);
    const when = formatRelativeDate(post.published_at, now);
    const subtitle =
      "@" +
      post.owner_username +
      " · " +
      (post.tabcoins >= 0 ? "+" : "") +
      post.tabcoins +
      " tabcoins · " +
      post.children_deep_count +
      " com" +
      (when ? " · " + when : "");

    const cacheKey = post.owner_username + "/" + post.slug;
    const cachedComments = state.commentsCache[cacheKey];
    const commentItems = cachedComments
      ? flattenComments(cachedComments.items, now, state.expandedThreads, post.owner_username)
      : [];

    /** @type {any[]} */
    const items = [
      {
        type: "header",
        title: post.title,
        subtitle,
        backAction: "script:closePost",
        actions: [
          { icon: "\uE8A7", label: "Abrir no site", action: "open:" + post.url },
          { icon: "\uE8C8", label: "Copiar link", action: "copy:" + post.url },
        ],
      },
      {
        type: "chips",
        selected: state.readerTab,
        action: "script:selectReaderTab",
        items: [
          { id: "article", label: "Artigo" },
          { id: "comments", label: "Comentários (" + post.children_deep_count + ")" },
        ],
      },
    ];

    const canInteract = Boolean(ctx.hasSecret("session") && state.user);

    if (state.readerTab === "comments") {
      if (commentItems.length > 0) {
        items.push({
          type: "list",
          source: commentItems,
          label: "{item.label}",
          subtitle: "{item.subtitle}",
          badge: "{item.badge}",
          badgeTone: "{item.badgeTone}",
          ellipsis: false,
          max: MAX_COMMENTS_RENDERED,
          maxHeight: 260,
          action: "script:toggleThread",
          actions: canInteract
            ? [{ label: "Responder", style: "secondary", action: "script:selectReplyTarget" }]
            : undefined,
        });
      } else {
        items.push({
          type: "empty",
          title: "Sem comentários",
          text: "Nenhum comentário encontrado nesta publicação.",
        });
      }

      if (canInteract) {
        if (state.replyTarget) {
          items.push({
            type: "row",
            label: "Respondendo a @" + state.replyTarget.owner_username,
            value: "Cancelar",
            valueTone: "muted",
            tone: "accent",
            action: "script:clearReplyTarget",
          });
        }
        items.push({
          type: "input",
          placeholder: state.replyTarget
            ? "Responder a @" + state.replyTarget.owner_username + "..."
            : "Escreva um comentário no artigo...",
          submitLabel: state.replyTarget ? "Responder" : "Comentar",
          maxLength: 500,
          action: "script:postComment",
        });
      } else {
        items.push({
          type: "text",
          text: "Configure o segredo session_id para comentar e responder threads direto pelo widget.",
          tone: "muted",
        });
      }

      if (state.commentStatus) {
        items.push({
          type: "text",
          text: state.commentStatus.text,
          tone: state.commentStatus.tone,
        });
      }
    } else {
      if (post.source_url) {
        items.push({
          type: "row",
          label: "Fonte",
          value: extractHost(post.source_url),
          valueTone: "accent",
          action: "open:" + post.source_url,
        });
      }

      items.push({
        type: "markdown",
        text: "{script.body}",
        maxHeight: 320,
        fontFamily: "{settings.fontFamily}",
        fontSize: "{settings.fontSize}",
        lineHeight: "{settings.lineHeight}",
      });

      if (isLong) {
        items.push({
          type: "text",
          text: "Publicação extensa — abra no TabNews para ler o texto completo e ver os comentários.",
          tone: "warning",
        });
      }
    }

    if (state.voteStatus) {
      items.push({
        type: "text",
        text: state.voteStatus.text,
        tone: state.voteStatus.tone,
      });
    }

    items.push({ type: "separator" });

    items.push({
      type: "buttons",
      items: canInteract
        ? [
            { label: "+1 TabCoin", style: "secondary", action: "script:voteUp" },
            { label: "-1 TabCoin", style: "secondary", action: "script:voteDown" },
            { label: "Ler no site", style: "primary", action: "open:" + post.url },
          ]
        : [
            { label: "Voltar", style: "secondary", action: "script:closePost" },
            { label: "Ler no site", style: "primary", action: "open:" + post.url },
            { label: "Copiar link", style: "secondary", action: "copy:" + post.url },
          ],
    });

    return {
      data: {
        mode: "reader",
        body: "# " + post.title + "\n\n" + body,
        lastUpdated: state.lastUpdated || "",
      },
      ui: {
        bar,
        popover: {
          width: 560,
          items,
        },
      },
    };
  }

  // Feed View
  const perPage = clampNumber(ctx.settings.perPage, 12, 5, 20);
  const effectiveUsername = state.user ? state.user.username : sanitizeUsername(ctx.settings.username);
  const headerSubtitle = state.user
    ? "@" + state.user.username + " · " + state.user.tabcoins + " TabCoins · " + state.user.tabcash + " TabCash"
    : state.lastUpdated
      ? "Atualizado às " + state.lastUpdated
      : "Feed público";

  /** @type {any[]} */
  const popoverItems = [
    {
      type: "header",
      title: "TabNews",
      subtitle: headerSubtitle,
      actions: [
        { icon: "\uE72C", label: "Atualizar aba", action: "script:refresh" },
        { icon: "\uE8A7", label: "Abrir TabNews", action: "open:" + SITE_BASE },
      ],
    },
    {
      type: "chips",
      selected: state.activeTab,
      action: "script:selectTab",
      items: [
        { id: "relevant", label: "Relevantes" },
        { id: "new", label: "Recentes" },
        { id: "old", label: "Antigos" },
        { id: "mine", label: "Meus posts" },
      ],
    },
  ];

  if (state.error) {
    popoverItems.push({
      type: "text",
      text: state.error,
      tone: "warning",
    });
  }

  if (state.authError && state.activeTab === "mine") {
    popoverItems.push({
      type: "text",
      text: "Sessão: " + state.authError,
      tone: "warning",
    });
  }

  const activeList = state.feeds[state.activeTab] || [];

  if (state.activeTab === "mine" && !effectiveUsername) {
    popoverItems.push({
      type: "empty",
      title: "Conta não configurada",
      text: "Configure o segredo session_id (para ver seus TabCoins, seus posts e votar) ou informe seu usuário nas configurações do widget.",
    });
  } else if (state.activeTab === "mine" && state.mineError && activeList.length === 0) {
    popoverItems.push({
      type: "empty",
      title: "Erro ao carregar @" + effectiveUsername,
      text: state.mineError,
    });
  } else if (activeList.length === 0) {
    popoverItems.push({
      type: "empty",
      title: "Nenhuma publicação carregada",
      text:
        state.activeTab === "mine"
          ? "Nenhuma publicação pública encontrada para @" + effectiveUsername + "."
          : "Clique em atualizar para tentar novamente.",
    });
  } else {
    popoverItems.push({
      type: "list",
      source: activeList,
      label: "{item.title}",
      subtitle: "{item.subtitle}",
      badge: "{item.badge}",
      badgeTone: "{item.badgeTone}",
      ellipsis: true,
      max: MAX_LIST_ITEMS,
      maxHeight: 340,
      action: "script:openPost",
      actions: [
        {
          label: "Site",
          icon: "\uE8A7",
          style: "secondary",
          action: "open:{item.url}",
        },
      ],
    });

    if (state.tabHasMore[state.activeTab] && activeList.length < MAX_LIST_ITEMS) {
      popoverItems.push({
        type: "button",
        label: "Ver mais (" + activeList.length + "/" + MAX_LIST_ITEMS + ")",
        style: "secondary",
        action: "script:loadMore",
      });
    }
  }

  popoverItems.push({ type: "separator" });
  popoverItems.push({
    type: "text",
    text:
      (state.lastUpdated ? "Atualizado às " + state.lastUpdated : "Aguardando atualização...") +
      (state.user ? " · Logado" : " · Modo público"),
    tone: "muted",
  });

  return {
    data: {
      mode: "feed",
      activeTab: state.activeTab,
      relevantCount: state.feeds.relevant.length,
      lastUpdated: state.lastUpdated || "",
    },
    ui: {
      bar,
      popover: {
        width: 560,
        items: popoverItems,
      },
    },
  };
}

/**
 * Votes on the currently opened post using TabCoins (requires session_id secret).
 * @param {any} ctx
 * @param {"credit" | "debit"} transactionType
 */
async function voteOnSelectedPost(ctx, transactionType) {
  /** @type {TabNewsState} */
  const state = ctx.state;
  const post = state.selectedPost;
  if (!post) return buildUi(ctx, state);
  if (!ctx.hasSecret("session")) {
    state.voteStatus = { text: "Configure o segredo session_id para votar.", tone: "danger" };
    return buildUi(ctx, state);
  }

  const url =
    API_BASE +
    "/contents/" +
    encodeURIComponent(post.owner_username) +
    "/" +
    encodeURIComponent(post.slug) +
    "/tabcoins";

  const res = await postJson(ctx, url, { transaction_type: transactionType });
  if (!res.ok) {
    state.voteStatus = {
      text: "Não foi possível votar: " + (res.error || "HTTP " + res.status),
      tone: "danger",
    };
    return buildUi(ctx, state);
  }

  if (res.data && typeof res.data.tabcoins === "number") {
    post.tabcoins = res.data.tabcoins;
  } else {
    post.tabcoins += transactionType === "credit" ? 1 : -1;
  }

  state.voteStatus = {
    text: transactionType === "credit" ? "+1 TabCoin enviado!" : "-1 TabCoin enviado!",
    tone: "success",
  };
  return buildUi(ctx, state);
}

export default defineWidget({
  /** @returns {TabNewsState} */
  initialState() {
    return {
      activeTab: "relevant",
      feeds: {
        relevant: [],
        new: [],
        old: [],
        mine: [],
      },
      tabFetchedAt: {
        relevant: 0,
        new: 0,
        old: 0,
        mine: 0,
      },
      tabPage: {
        relevant: 1,
        new: 1,
        old: 1,
        mine: 1,
      },
      tabHasMore: {
        relevant: false,
        new: false,
        old: false,
        mine: false,
      },
      postCache: {},
      commentsCache: {},
      readerTab: "article",
      user: null,
      userFetchedAt: 0,
      authError: null,
      selectedPost: null,
      replyTarget: null,
      expandedThreads: {},
      voteStatus: null,
      commentStatus: null,
      lastUpdated: null,
      error: null,
      mineError: null,
      rateLimitedUntil: 0,
    };
  },

  async update(ctx) {
    // Only fetch the active tab (1 request) + cached /user if session is configured
    await ensureTab(ctx, ctx.state.activeTab, false);
    if (ctx.hasSecret("session") && ctx.state.activeTab !== "mine") {
      await ensureUser(ctx, false);
    }
    return buildUi(ctx, ctx.state);
  },

  actions: {
    async refresh(ctx) {
      ctx.state.selectedPost = null;
      ctx.state.voteStatus = null;
      await ensureTab(ctx, ctx.state.activeTab, true, false);
      return buildUi(ctx, ctx.state);
    },

    async loadMore(ctx) {
      await ensureTab(ctx, ctx.state.activeTab, true, true);
      return buildUi(ctx, ctx.state);
    },

    async selectTab(ctx, payload) {
      const value = payload && typeof payload.value === "string" ? payload.value : "";
      if (value === "relevant" || value === "new" || value === "old" || value === "mine") {
        ctx.state.activeTab = value;
        await ensureTab(ctx, value, false);
      }
      return buildUi(ctx, ctx.state);
    },

    async openPost(ctx, payload) {
      const item = payload && typeof payload.item === "object" ? /** @type {any} */ (payload.item) : null;
      if (!item || !item.owner_username || !item.slug) {
        return buildUi(ctx, ctx.state);
      }

      const owner = String(item.owner_username);
      const slug = String(item.slug);
      const cacheKey = owner + "/" + slug;
      const nowMs = ctx.now().getTime();
      const cached = ctx.state.postCache[cacheKey];

      if (cached && nowMs - cached.fetchedAt < POST_CACHE_TTL_MS) {
        ctx.state.error = null;
        ctx.state.voteStatus = null;
        ctx.state.commentStatus = null;
        ctx.state.replyTarget = null;
        ctx.state.expandedThreads = {};
        ctx.state.readerTab = "article";
        ctx.state.selectedPost = cached.post;
        return buildUi(ctx, ctx.state);
      }

      const url =
        API_BASE +
        "/contents/" +
        encodeURIComponent(owner) +
        "/" +
        encodeURIComponent(slug);

      const res = await fetchJson(ctx, url, Boolean(ctx.hasSecret("session")));
      if (!res.ok || !res.data) {
        ctx.state.error = "Não foi possível carregar a publicação (" + (res.error || "erro") + ").";
        return buildUi(ctx, ctx.state);
      }

      const d = res.data;
      /** @type {PostDetail} */
      const post = {
        id: String(d.id || item.id || ""),
        owner_username: String(d.owner_username || owner),
        slug: String(d.slug || slug),
        title: String(d.title || item.title || "Sem título"),
        body: typeof d.body === "string" ? d.body : "",
        source_url: typeof d.source_url === "string" && d.source_url.startsWith("http") ? d.source_url : null,
        tabcoins: typeof d.tabcoins === "number" ? d.tabcoins : Number(item.tabcoins || 0),
        children_deep_count:
          typeof d.children_deep_count === "number"
            ? d.children_deep_count
            : Number(item.children_deep_count || 0),
        published_at: String(d.published_at || item.published_at || ""),
        url: SITE_BASE + "/" + String(d.owner_username || owner) + "/" + String(d.slug || slug),
      };

      // Keep postCache bounded to 15 entries
      const keys = Object.keys(ctx.state.postCache);
      if (keys.length >= 15) {
        delete ctx.state.postCache[keys[0]];
      }
      ctx.state.postCache[cacheKey] = { post, fetchedAt: nowMs };

      ctx.state.error = null;
      ctx.state.voteStatus = null;
      ctx.state.commentStatus = null;
      ctx.state.replyTarget = null;
      ctx.state.expandedThreads = {};
      ctx.state.readerTab = "article";
      ctx.state.selectedPost = post;
      return buildUi(ctx, ctx.state);
    },

    async selectReaderTab(ctx, payload) {
      const value = payload && typeof payload.value === "string" ? payload.value : "";
      if (value !== "article" && value !== "comments") {
        return buildUi(ctx, ctx.state);
      }
      ctx.state.readerTab = value;
      ctx.state.commentStatus = null;

      const post = ctx.state.selectedPost;
      if (value === "comments" && post) {
        const cacheKey = post.owner_username + "/" + post.slug;
        const nowMs = ctx.now().getTime();
        const cached = ctx.state.commentsCache[cacheKey];
        if (!cached || nowMs - cached.fetchedAt >= COMMENTS_CACHE_TTL_MS) {
          const url =
            API_BASE +
            "/contents/" +
            encodeURIComponent(post.owner_username) +
            "/" +
            encodeURIComponent(post.slug) +
            "/children";
          const res = await fetchJson(ctx, url, Boolean(ctx.hasSecret("session")));
          if (res.ok && Array.isArray(res.data)) {
            const keys = Object.keys(ctx.state.commentsCache);
            if (keys.length >= 15) {
              delete ctx.state.commentsCache[keys[0]];
            }
            ctx.state.commentsCache[cacheKey] = { items: res.data, fetchedAt: nowMs };
          } else if (res.error) {
            ctx.state.commentStatus = { text: "Erro ao carregar comentários: " + res.error, tone: "danger" };
          }
        }
      }
      return buildUi(ctx, ctx.state);
    },

    toggleThread(ctx, payload) {
      const item = payload && typeof payload.item === "object" ? /** @type {any} */ (payload.item) : null;
      if (item && item.id) {
        const id = String(item.id);
        ctx.state.expandedThreads[id] = !ctx.state.expandedThreads[id];
      }
      return buildUi(ctx, ctx.state);
    },

    selectReplyTarget(ctx, payload) {
      const item = payload && typeof payload.item === "object" ? /** @type {any} */ (payload.item) : null;
      if (item && item.id && item.owner_username) {
        ctx.state.replyTarget = {
          id: String(item.id),
          owner_username: String(item.owner_username),
        };
        ctx.state.commentStatus = null;
      }
      return buildUi(ctx, ctx.state);
    },

    clearReplyTarget(ctx) {
      ctx.state.replyTarget = null;
      return buildUi(ctx, ctx.state);
    },

    async postComment(ctx, payload) {
      const post = ctx.state.selectedPost;
      const text = payload && typeof payload.value === "string" ? payload.value.trim() : "";
      if (!post) return buildUi(ctx, ctx.state);
      if (!text) {
        ctx.state.commentStatus = { text: "Digite um comentário antes de enviar.", tone: "muted" };
        return buildUi(ctx, ctx.state);
      }
      if (!ctx.hasSecret("session")) {
        ctx.state.commentStatus = { text: "Configure o segredo session_id para comentar.", tone: "danger" };
        return buildUi(ctx, ctx.state);
      }

      const target = ctx.state.replyTarget;
      const parentId = target ? target.id : post.id;

      const res = await postJson(ctx, API_BASE + "/contents", {
        parent_id: parentId,
        body: text,
        status: "published",
      });

      if (!res.ok) {
        ctx.state.commentStatus = {
          text: "Não foi possível comentar: " + (res.error || "HTTP " + res.status),
          tone: "danger",
        };
        return buildUi(ctx, ctx.state);
      }

      const now = ctx.now();
      const cacheKey = post.owner_username + "/" + post.slug;
      const newComment = res.data || {
        id: "local-" + now.getTime(),
        owner_username: ctx.state.user ? ctx.state.user.username : "você",
        body: text,
        tabcoins: 1,
        published_at: now.toISOString(),
        children: [],
      };
      const existing = ctx.state.commentsCache[cacheKey] ? ctx.state.commentsCache[cacheKey].items : [];
      if (target) {
        const inserted = insertReplyInTree(existing, target.id, newComment);
        ctx.state.expandedThreads[target.id] = true;
        ctx.state.commentsCache[cacheKey] = {
          items: inserted ? existing : [newComment, ...existing],
          fetchedAt: now.getTime(),
        };
      } else {
        ctx.state.commentsCache[cacheKey] = {
          items: [newComment, ...existing],
          fetchedAt: now.getTime(),
        };
      }
      post.children_deep_count += 1;
      ctx.state.replyTarget = null;
      ctx.state.commentStatus = {
        text: target ? "Resposta publicada para @" + target.owner_username + "!" : "Comentário publicado!",
        tone: "success",
      };
      return buildUi(ctx, ctx.state);
    },

    closePost(ctx) {
      ctx.state.selectedPost = null;
      ctx.state.replyTarget = null;
      ctx.state.expandedThreads = {};
      ctx.state.voteStatus = null;
      ctx.state.commentStatus = null;
      ctx.state.readerTab = "article";
      return buildUi(ctx, ctx.state);
    },

    async voteUp(ctx) {
      return voteOnSelectedPost(ctx, "credit");
    },

    async voteDown(ctx) {
      return voteOnSelectedPost(ctx, "debit");
    },
  },
});

// @ts-check
import { captureScript, restoreScript, deleteScript, runPs } from "./clipboard.js";

const STORE_KEY = "history";
const HASH_RE = /^[0-9a-f]{16}$/;
const LABEL_MAX = 52;

/**
 * @typedef {{ id: string, kind: "text"|"image", preview?: string, length?: number,
 *   width?: number, height?: number, pinned: boolean, at: number }} Entry
 * @typedef {{ items: Entry[], lastSeen: string|null }} Store
 */

/** @param {any} ctx @returns {Promise<Store>} */
async function load(ctx) {
  const s = await ctx.storage.get(STORE_KEY);
  if (s && Array.isArray(s.items)) return { items: s.items, lastSeen: s.lastSeen ?? null };
  return { items: [], lastSeen: null };
}

/** @param {any} ctx @param {Store} s */
async function save(ctx, s) { await ctx.storage.set(STORE_KEY, s); }

/** @param {any} ctx */
function maxItems(ctx) {
  const n = parseInt(String(ctx.settings.maxItems ?? "30"), 10);
  return [15, 30, 50].includes(n) ? n : 30;
}

/** Pinned first, then newest. @param {Entry[]} items */
function sorted(items) {
  return [...items].sort((a, b) => (a.pinned === b.pinned ? b.at - a.at : a.pinned ? -1 : 1));
}

/** Trim non-pinned beyond the limit; returns removed ids. @param {Store} s @param {number} max */
function trim(s, max) {
  const loose = s.items.filter((i) => !i.pinned).sort((a, b) => b.at - a.at);
  const drop = loose.slice(max).map((i) => i.id);
  if (drop.length) s.items = s.items.filter((i) => !drop.includes(i.id));
  return drop;
}

/** @param {string} t */
function ellipsis(t) { return t.length > LABEL_MAX ? t.slice(0, LABEL_MAX - 1).trimEnd() + "…" : t; }

/** @param {number} at @param {Date} now */
function ago(at, now) {
  const s = Math.max(0, Math.round((now.getTime() - at) / 1000));
  if (s < 60) return "agora";
  if (s < 3600) return Math.floor(s / 60) + " min";
  if (s < 86400) return Math.floor(s / 3600) + " h";
  return Math.floor(s / 86400) + " d";
}

/** @param {Entry} e @param {Date} now */
function toRow(e, now) {
  const base = e.kind === "image"
    ? "🖼 Imagem " + (e.width ?? "?") + "×" + (e.height ?? "?")
    : ellipsis(e.preview || "(texto)");
  return { id: e.id, label: (e.pinned ? "★ " : "") + base, meta: ago(e.at, now) };
}

/** @param {any} ctx */
async function capture(ctx) {
  const r = await runPs(ctx, captureScript(ctx.settings.captureImages !== false));
  if (r.exitCode !== 0) throw new Error("capture failed (" + r.exitCode + ")");
  const line = String(r.stdout || "").trim().split(/\r?\n/).pop() || "{}";
  return JSON.parse(line);
}

/** @param {any} ctx @param {Store} s @param {string} [status] */
function render(ctx, s, status) {
  const now = ctx.now();
  const rows = sorted(s.items).map((e) => toRow(e, now));
  const chunks = [rows.slice(0, 20), rows.slice(20, 40), rows.slice(40, 60)];
  const pinned = s.items.filter((i) => i.pinned).length;
  const total = s.items.length;

  /** @param {string} action @param {string} empty */
  const lists = (action, empty) => chunks
    .map((c, i) => ({ i, c }))
    .filter(({ i, c }) => i === 0 || c.length > 0)
    .map(({ i }) => ({
      type: "list", source: "script.page" + i, label: "{item.label}", value: "{item.meta}",
      action, max: 20, ...(i === 0 ? { text: empty } : {})
    }));

  const summary = total === 0
    ? "Nada copiado ainda"
    : total + (total === 1 ? " item" : " itens") + (pinned ? " · " + pinned + " fixado" + (pinned > 1 ? "s" : "") : "") + " · limite " + maxItems(ctx);

  /** @type {any[]} */
  const items = [
    { type: "title", text: "Área de transferência" },
    { type: "text", text: status ?? summary, tone: status ? "warning" : "muted" },
    {
      type: "tabs",
      labels: "auto",
      tabs: [
        { id: "recent", title: "Copiar", icon: "Copy01Icon", children: [
          { type: "text", text: "Clique para copiar de volta", tone: "muted" },
          ...lists("script:copy", "Copie algum texto para começar") ] },
        { id: "pin", title: "Fixar", icon: "PinIcon", children: [
          { type: "text", text: "Clique para fixar ou desafixar", tone: "muted" },
          ...lists("script:togglePin", "Nenhum item") ] },
        { id: "remove", title: "Remover", icon: "Delete02Icon", children: [
          { type: "text", text: "Clique para remover o item", tone: "muted" },
          ...lists("script:remove", "Nenhum item") ] }
      ]
    },
    { type: "separator" },
    { type: "buttons", items: [
      { label: "Limpar histórico", action: "script:clear", icon: "Delete02Icon", style: "danger", disabled: total === pinned },
      { label: "Limpar tudo", action: "script:clearAll", style: "secondary", disabled: total === 0 }
    ] }
  ];

  const showCount = ctx.settings.showCount === true && total > 0;
  return {
    data: { page0: chunks[0], page1: chunks[1], page2: chunks[2], count: total },
    ui: {
      bar: {
        icon: "\uE77F",
        ...(showCount ? { text: String(total) } : {}),
        tooltip: "Histórico da área de transferência · " + summary
      },
      popover: { width: 340, items }
    }
  };
}

/** @param {any} payload */
function itemId(payload) {
  const id = payload && payload.item && payload.item.id;
  return typeof id === "string" && HASH_RE.test(id) ? id : null;
}

export default defineWidget({
  async update(ctx) {
    const s = await load(ctx);
    let status;
    try {
      const c = await capture(ctx);
      if ((c.kind === "text" || c.kind === "image") && HASH_RE.test(c.hash) && c.hash !== s.lastSeen) {
        s.lastSeen = c.hash;
        const now = ctx.now().getTime();
        const existing = s.items.find((i) => i.id === c.hash);
        if (existing) existing.at = now;
        else s.items.push({
          id: c.hash, kind: c.kind, pinned: false, at: now,
          ...(c.kind === "text" ? { preview: String(c.preview ?? ""), length: c.length } : { width: c.width, height: c.height })
        });
        const dropped = trim(s, maxItems(ctx));
        await save(ctx, s);
        if (dropped.length) await runPs(ctx, deleteScript(dropped));
      } else {
        const dropped = trim(s, maxItems(ctx));
        if (dropped.length) { await save(ctx, s); await runPs(ctx, deleteScript(dropped)); }
      }
    } catch (e) {
      ctx.log.warn("Falha ao ler a área de transferência: " + String(e && e.message || e));
      status = "Não foi possível ler a área de transferência";
    }
    return render(ctx, s, status);
  },

  actions: {
    async copy(ctx, payload) {
      const s = await load(ctx);
      const id = itemId(payload);
      const e = id && s.items.find((i) => i.id === id);
      if (!e) return render(ctx, s);
      const r = await runPs(ctx, restoreScript(e.id, e.kind));
      if (r.exitCode !== 0) {
        ctx.log.warn("Falha ao restaurar item (" + r.exitCode + ")");
        return render(ctx, s, "Arquivo do item não encontrado — remova-o");
      }
      e.at = ctx.now().getTime();
      s.lastSeen = e.id;
      await save(ctx, s);
      return render(ctx, s);
    },

    async togglePin(ctx, payload) {
      const s = await load(ctx);
      const e = s.items.find((i) => i.id === itemId(payload));
      if (e) { e.pinned = !e.pinned; await save(ctx, s); }
      return render(ctx, s);
    },

    async remove(ctx, payload) {
      const s = await load(ctx);
      const id = itemId(payload);
      if (id) {
        s.items = s.items.filter((i) => i.id !== id);
        await save(ctx, s);
        await runPs(ctx, deleteScript([id]));
      }
      return render(ctx, s);
    },

    async clear(ctx) {
      const s = await load(ctx);
      const drop = s.items.filter((i) => !i.pinned).map((i) => i.id);
      s.items = s.items.filter((i) => i.pinned);
      await save(ctx, s);
      if (drop.length) await runPs(ctx, deleteScript(drop));
      return render(ctx, s);
    },

    async clearAll(ctx) {
      const s = await load(ctx);
      const drop = s.items.map((i) => i.id);
      s.items = [];
      await save(ctx, s);
      if (drop.length) await runPs(ctx, deleteScript(drop));
      return render(ctx, s);
    }
  }
});

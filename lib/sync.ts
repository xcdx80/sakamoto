"use client";

/**
 * Account sync for signed-in readers. The browser stays the source of truth
 * while you read; this mirrors it to the account and back.
 *
 * - Push: what changed since the last push, found by comparing each entity's
 *   stable JSON with a baseline of what the server already has. Deletions are
 *   entities in the baseline that are gone locally, sent as tombstones.
 * - Pull: rows changed since the last pull, merged in with applyRemote. The
 *   baseline then records them, so they are not pushed straight back.
 * - Texts travel separately: pushed once with the shelf entry, fetched on
 *   another device only when it is opened there.
 *
 * Each account stores its own baseline alongside the local library snapshot.
 *
 * While a page watches the shelf (the library), it also pulls every few
 * seconds, so what an agent saves arrives while you look.
 */

import { OfflineSourceConflictError, preserveOfflineSource } from "./offline-source";
import { READER_METADATA_FIELDS } from "./library-ownership";
import { derivedDocumentMetadata } from "./source-edits";
import { accountEpoch, accountScope } from "./account-scope";
import { acknowledgeDocRevision, bindPendingSource, checkpointLibrary, cachedDocIds, forgetDocs, loadDoc, saveDoc, useStore, type RemoteChanges } from "./store";
import type { Article } from "./article";
import { forgetCover } from "./covers";
import {readLibraryCache,syncCacheKey} from "./library-cache";

const COLLECTIONS = ["articles", "highlights", "glosses", "briefs", "progress"] as const;
type Collection = (typeof COLLECTIONS)[number];

type Entity = { articleId: string; data: unknown; key: string };
type Snapshot = { entities: Record<Collection, Map<string, Entity>>; busy: Set<string> };
type Baseline = { complete?: boolean; since: string | null; seen: Record<Collection, Record<string, [key: string, articleId: string, revision?: number, sourceRevision?: number]>> };
type OutRow = {
  id: string;
  articleId: string;
  data: unknown;
  deleted?: boolean;
  doc?: Article;
  revision?: number;
  sourceRevision?: number;
  changedFields?: string[];
  manualFields?: string[];
};

/** Pushes are split to stay well under the 4.5MB request cap. */
const BATCH_BYTES = 1_500_000;
const MAX_BODY = 4_300_000;
const utf8 = new TextEncoder();
const uploadBytes = (row: OutRow) => utf8.encode(JSON.stringify(row)).byteLength;

/** JSON with sorted keys, so the same object always compares equal, whatever order Postgres hands keys back in. */
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.keys(v)
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  return JSON.stringify(v) ?? "null";
}

function snapshot(): Snapshot {
  const st = useStore.getState();
  const entities = Object.fromEntries(COLLECTIONS.map((c) => [c, new Map<string, Entity>()])) as Snapshot["entities"];
  const busy = new Set<string>();
  const put = (c: Collection, id: string, articleId: string, data: unknown) => {
    if(c!=="articles" && (data as {pendingSource?:string})?.pendingSource){busy.add(`${c}:${id}`);return;}
    entities[c].set(id, { articleId, data, key: stable(data) });
  };

  for (const item of st.library) put("articles", item.id, item.id, item);
  for (const [aid, list] of Object.entries(st.highlights)) for (const h of list) put("highlights", h.id, aid, h);
  for (const [aid, list] of Object.entries(st.glosses))
    for (const g of list) {
      // An answer still being written is left alone until it settles.
      if (g.turns.some((t) => t.streaming)) busy.add(`glosses:${g.id}`);
      else put("glosses", g.id, aid, g);
    }
  for (const [aid, b] of Object.entries(st.briefs)) {
    if (b.status === "ready") put("briefs", aid, aid, b);
    else busy.add(`briefs:${aid}`);
  }
  for (const [aid, p] of Object.entries(st.progress)) put("progress", aid, aid, p);
  return { entities, busy };
}

/** Pages that want arrivals as they happen, and how to tell the running sync. */
let watchers = 0;
let poke: (() => void) | null = null;
const WATCH_MS = 5000;

/** Pull now and every few seconds while the returned stop hasn't been called. */
export function retrySync() {
  poke?.();
}

export function watchShelf(): () => void {
  watchers++;
  poke?.();
  return () => {
    watchers--;
  };
}

const emptyBaseline = (): Baseline => ({ since: null, seen: Object.fromEntries(COLLECTIONS.map((c) => [c, {}])) as Baseline["seen"] });

export function startSync(userId: string) {
  const epoch = accountEpoch();
  const current = () => !stopped && accountEpoch() === epoch && accountScope() === userId;
  const storeKey = syncCacheKey(userId);
  let base: Baseline = emptyBaseline();
  try {
    const cached = readLibraryCache<Baseline>(storeKey);
    if (cached) base = structuredClone({ ...emptyBaseline(), ...cached });
  } catch {}
  let checkpointed = Boolean(base.complete);
  const save = async () => {
    if(!current())return;
    checkpointed=false;
    if (!(await checkpointLibrary([{key:storeKey,value:base}]))) throw new Error("Library cache could not be saved.");
    checkpointed=true;
  };

  let stopped = false;
  // One operation at a time: a pull never lands in the middle of a push.
  let chain: Promise<unknown> = Promise.resolve();
  const serial = (fn: () => Promise<void>) =>
    (chain = chain
      .then(() => (current() ? fn() : undefined))
      .catch((error: unknown) => {
        if (current())
          useStore.getState().setUI({ syncError: error instanceof OfflineSourceConflictError ? error.message : "Sync paused. Your local changes are retained for retry." });
      }));

  async function push() {
    const { entities, busy } = snapshot();
    const rows: { c: Collection; row: OutRow; key: string | null; size: number }[] = [];
    let oversizedText = false;
    let conflicted = false;
    for (const c of COLLECTIONS) {
      const seen = base.seen[c];
      for (const [id, e] of entities[c]) {
        if (seen[id]?.[0] === e.key) continue;
        const previous = seen[id];
        const before = previous ? JSON.parse(previous[0]) : {};
        const changedFields = [...new Set([...Object.keys(e.data as object), ...Object.keys(before)])].filter(
          (k) => stable((e.data as Record<string, unknown>)[k]) !== stable(before[k]),
        );
        const row: OutRow = {
          id,
          articleId: e.articleId,
          data: e.data,
          revision: previous?.[2] ?? 0,
          sourceRevision: previous?.[3] ?? 1,
          changedFields,
          manualFields: (e.data as { manualFields?: string[] }).manualFields ?? [],
        };
        // A text goes up with its first shelf entry, and again when it is replaced (its rev changes).
        // Samples ship with the app.
        if (c === "articles" && (e.data as { origin?: string }).origin !== "sample" && (!previous || (e.data as { rev?: number }).rev !== before.rev)) {
          const doc = await loadDoc(id, userId);
          if (!current()) return;
          if (doc) row.doc = doc;
        }
        const size = uploadBytes(row);
        if (size > MAX_BODY && row.doc) {
          // A metadata-only receipt would suppress retries for the missing text.
          oversizedText = true;
          continue;
        }
        rows.push({ c, row, key: e.key, size });
      }
      for (const [id, [, articleId]] of Object.entries(seen)) {
        if (entities[c].has(id) || busy.has(`${c}:${id}`)) continue;
        const row = { id, articleId, data: {}, deleted: true, revision: seen[id]?.[2] ?? 0 };
        rows.push({ c, row, key: null, size: uploadBytes(row) });
      }
    }
    if (!rows.length && !oversizedText) return;

    let batch: typeof rows = [];
    let bytes = 0;
    const flush = async () => {
      if (!batch.length) return;
      const changes: Partial<Record<Collection, OutRow[]>> = {};
      const committed=<T extends object>(value:T):T=>{const copy={...value} as T & {pendingSource?:unknown};delete copy.pendingSource;return copy;};
      for (const r of batch) (changes[r.c] ??= []).push({...r.row,data:committed(r.row.data as object),...(r.row.doc?{doc:committed(r.row.doc)}:{})});
      if (!current()) return;
      const res = await fetch("/api/sync", { method: "POST", headers: { "Content-Type": "application/json", "X-Sakamoto-Owner": userId }, body: JSON.stringify({ changes }) });
      if (!res.ok) throw new Error(`push ${res.status}`);
      const result = (await res.json()) as { accepted: { collection: Collection; id: string; revision: number; sourceRevision?: number }[]; conflicts: unknown[] };
      if (!current()) return;
      for (const r of batch) {
        const receipt = result.accepted.find((x) => x.collection === r.c && x.id === r.row.id);
        if (!receipt) continue;
        if (r.c === "articles" && r.row.doc && receipt.sourceRevision !== undefined) {
          if(r.row.doc.pendingSource)await bindPendingSource(r.row.id,r.row.doc.pendingSource,r.row.id,receipt.sourceRevision);
          const acknowledged = await acknowledgeDocRevision(r.row.doc, receipt.sourceRevision, userId);
          if (!current()) return;
          if (acknowledged) window.dispatchEvent(new CustomEvent("gloss:text-replaced", { detail: acknowledged }));
        }
        if (r.key === null) delete base.seen[r.c][r.row.id];
        else base.seen[r.c][r.row.id] = [r.key, r.row.articleId, receipt.revision, receipt.sourceRevision];
      }
      if (result.conflicts.length) conflicted = true;
      await save();
      batch = [];
      bytes = 0;
    };
    for (const r of rows) {
      if (batch.length >= 100 || bytes + r.size > BATCH_BYTES) await flush();
      batch.push(r);
      bytes += r.size;
    }
    await flush();
    if (!current()) return;
    const errors: string[] = [];
    if (oversizedText) errors.push("A text is too large to sync. It remains on this device.");
    if (conflicted) errors.push("Some changes conflicted. Your local edits are retained; syncing merges manual fields and keeps the newest source.");
    useStore.getState().setUI({syncError: errors.join(" ") || null});
  }

  async function pull() {
    let more = true, cursor = base.complete ? base.since : null;
    const latest = Object.fromEntries(COLLECTIONS.map(c=>[c,new Map()])) as Record<Collection,Map<string,NonNullable<RemoteChanges[Collection]>[number]>>;
    while (more && current()) {
      const res = await fetch(`/api/sync${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`, { headers: { "X-Sakamoto-Owner": userId } });
      if (!res.ok) throw new Error(`pull ${res.status}`);
      const page = (await res.json()) as { cursor: string; hasMore: boolean; changes: RemoteChanges };
      if (!current()) return;
      for(const c of COLLECTIONS)for(const row of page.changes[c]??[])latest[c].set(row.id,row);
      cursor=page.cursor;more=page.hasMore;
    }
    if(!current())return;
    if(checkpointed && base.complete && cursor===base.since && COLLECTIONS.every(c=>!latest[c].size)){useStore.getState().setUI({syncReady:true});return;}
    if (latest.articles.size) {
      // Store writes replace the shelf. Reuse its index between writes, but
      // check again after asynchronous reads to preserve concurrent edits.
      let indexed = useStore.getState().library;
      let byId = new Map(indexed.map(item => [item.id, item]));
      const currentItems = () => {
        const library = useStore.getState().library;
        if (indexed !== library) {
          indexed = library;
          byId = new Map(library.map(item => [item.id, item]));
        }
        return byId;
      };
      const initialItems = currentItems();
      let cached: Set<string> | null;
      try { cached = await cachedDocIds(userId); } catch { cached = null; }
      if (!current()) return;
      const invalidated = new Map<string, Article | null>();
      const beforeInspection = currentItems();
      const unchanged = () => {
        if (!current()) return false;
        const items = currentItems();
        if (items === beforeInspection) return true;
        for (const id of latest.articles.keys()) {
          const before = beforeInspection.get(id);
          const now = items.get(id);
          if (before === now) continue;
          if (!before || !now || before.rev !== now.rev ||
              before.pendingSource !== now.pendingSource || before.sourceRevision !== now.sourceRevision) return false;
        }
        return true;
      };
      for (const row of latest.articles.values()) {
        const prior = base.seen.articles[row.id],
          pending = initialItems.get(row.id);
        if (prior?.[3] !== row.sourceRevision) {
          const cachedSource = cached === null || cached.has(row.id) ? await loadDoc(row.id, userId) : null;
          if (!current()) return;
          let unknownCollision = false;
          if (!prior && pending) {
            const cached = cachedSource;
            if (!current()) return;
            if (cached) {
              const response = await fetch(`/api/articles/${encodeURIComponent(row.id)}`, { headers: { "X-Sakamoto-Owner": userId } });
              if (!current()) return;
              if (!response.ok && response.status !== 404) throw new OfflineSourceConflictError();
              const remote = response.ok ? ((await response.json()) as { doc: Article }).doc : null;
              if (!current()) return;
              const withoutRevision = (doc: Article) => {
                const value = { ...doc };
                delete value.sourceRevision;
                return value;
              };
              unknownCollision = !remote || stable(withoutRevision(cached)) !== stable(withoutRevision(remote));
            }
          }
          const latestItem = currentItems().get(row.id);
          const editedDuringRead = latestItem?.rev !== pending?.rev;
          if (latestItem && (unknownCollision || editedDuringRead || (prior && latestItem.rev !== JSON.parse(prior[0]).rev))) {
            const title = await preserveOfflineSource(row.id, userId);
            if (!current()) return;
            useStore.getState().setUI({ syncNotice: `The saved source changed. Your offline copy is saved separately as “${title}”.` });
          }
          if (cachedSource) invalidated.set(row.id, cachedSource);
        }
      }
      if (!current()) return;
      if (!(await forgetDocs(invalidated, userId, unchanged)) || !unchanged())
        throw new Error("A local source changed during sync. Retry with the retained local edit.");
      if (!current()) return;
    }

    // Rebase pending edits onto the latest metadata after all sources are safe.
    const local = snapshot();
    const rebased: RemoteChanges = {};
    for (const c of COLLECTIONS) {
      const list = [...latest[c].values()];
      (rebased[c] as unknown) = list.map((r) => {
        const prior = base.seen[c][r.id],
          pending = local.entities[c].get(r.id);

        if (r.deleted) {
          delete base.seen[c][r.id];
          void forgetCover(r.id);
          return r;
        }
        base.seen[c][r.id] = [stable(r.data), r.articleId, r.revision, r.sourceRevision];
        if (prior && !pending && !local.busy.has(`${c}:${r.id}`)) return { ...r, deleted: true, data: null };
        if (!prior || !pending || pending.key === prior[0] || !r.data) return r;
        if (c !== "articles") return { ...r, data: pending.data };
        const was = JSON.parse(prior[0]),
          want = pending.data as Record<string, unknown>;
        const manual = READER_METADATA_FIELDS;
        const patch = Object.fromEntries(manual.filter((k) => stable(want[k]) !== stable(was[k])).map((k) => [k, want[k]]));
        const localManual = Array.isArray(want.manualFields) ? want.manualFields : [];
        const remoteFields=(r.data as {manualFields?:string[]}).manualFields;
        const remoteManual = Array.isArray(remoteFields) ? remoteFields : [];
        patch.manualFields = READER_METADATA_FIELDS.filter((field) => localManual.includes(field) || remoteManual.includes(field));
        if (prior[3] === r.sourceRevision && want.rev !== was.rev) {
          patch.rev = want.rev;
          patch.words = want.words;
        }
        const data = { ...r.data, ...patch };
        return { ...r, data: prior[3] === r.sourceRevision && want.rev !== was.rev ? derivedDocumentMetadata(data) : data };
      });
    }
    useStore.getState().applyRemote(rebased);
    base.since = cursor;
    base.complete = true;
    await save();
    if(current())useStore.getState().setUI({syncReady:true});
  }

  const sync = () =>
    serial(async () => {
      await pull();
      if (current()) await push();
    });

  let timer: ReturnType<typeof setTimeout> | null = null;
  const unsubscribe = useStore.subscribe((st, prev) => {
    if (!st.hydrated || !current()) return;
    if (st.library === prev.library && st.highlights === prev.highlights && st.glosses === prev.glosses && st.briefs === prev.briefs && st.progress === prev.progress) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => serial(push), 2000);
  });

  let lastPull = 0;
  const pullIfStale = (ms: number) => {
    if (document.visibilityState === "hidden" || Date.now() - lastPull < ms) return;
    lastPull = Date.now();
    sync();
  };
  const onVisible = () => {
    if (document.visibilityState === "hidden") serial(push);
    else pullIfStale(watchers ? WATCH_MS : 20_000);
  };
  document.addEventListener("visibilitychange", onVisible);
  const ticker = setInterval(() => watchers && pullIfStale(WATCH_MS - 1000), WATCH_MS);
  poke = () => {
    lastPull = Date.now();
    sync();
  };

  lastPull = Date.now();
  sync();

  return {
    stop() {
      stopped = true;
      unsubscribe();
      if (timer) clearTimeout(timer);
      clearInterval(ticker);
      poke = null;
      document.removeEventListener("visibilitychange", onVisible);
    },
  };
}

/** Fetch one text from the account and keep it on this device. Null when signed out or not there. */
export async function fetchText(id: string, revision?: number): Promise<Article | null> {
  if (!accountScope()) return null;
  const epoch = accountEpoch();
  try {
    const res = await fetch(`/api/articles/${encodeURIComponent(id)}${revision ? `?revision=${revision}` : ""}`, {
      headers: accountScope() ? { "X-Sakamoto-Owner": accountScope()! } : {},
    });
    if (!res.ok) return null;
    const { doc } = (await res.json()) as { doc: Article };
    if (accountEpoch() !== epoch) return null;
    if (!revision) await saveDoc(doc);
    return doc;
  } catch {
    return null;
  }
}

"use client";

import { accountEpoch, accountScope } from "./account-scope";

import { sourceAddress } from "./source-revision";
import type { Action } from "./actions";
import type { BriefData } from "./article";
import { docPayload, type DocIndex } from "./doc";
import { uid, useStore, type Anchor, type Gloss, type Turn } from "./store";
import type { ModelKey, StreamEvent, Usage } from "./models";
import { MODELS } from "./models";

function readerHeaders() {
  return { "Content-Type": "application/json", "X-Sakamoto-Owner": accountScope() ?? "anonymous", "Idempotency-Key": crypto.randomUUID() };
}

const controllers = new Map<string, AbortController>();

export function stopGloss(id: string) {
  controllers.get(id)?.abort();
}

function lastAssistant(g: Gloss, fn: (t: Turn) => Turn): Gloss {
  const turns = g.turns.slice();
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i].role === "assistant") {
      turns[i] = fn(turns[i]);
      break;
    }
  }
  return { ...g, turns };
}

/** Streams the newest assistant turn of a gloss from /api/ask. */
async function stream(ix: DocIndex, glossId: string, modelKey: ModelKey) {
  const epoch = accountEpoch();
  const st = useStore.getState();
  const articleId = ix.article.id;
  const g = (st.glosses[articleId] ?? []).find((x) => x.id === glossId);
  if (!g) return;

  // History after the first answer: alternating user/assistant, ending with the new user turn.
  const history = g.turns
    .slice(1, -1)
    .slice(-12)
    .filter((t) => !t.error)
    .map((t) => ({ role: t.role, content: t.content }));

  const from = g.anchor ? ix.numbers.get(g.anchor.start.b) : undefined;
  const to = g.anchor ? ix.numbers.get(g.anchor.end.b) : undefined;
  const at = g.at ? ix.numbers.get(g.at) : undefined;

  const ctrl = new AbortController();
  stopGloss(glossId);
  controllers.set(glossId, ctrl);
  const update = (fn: (t: Turn) => Turn) => {
    if (controllers.get(glossId) === ctrl && accountEpoch() === epoch)
      useStore.getState().updateGloss(articleId, glossId, (x) => lastAssistant(x, fn));
  };
  let raf = 0;

  try {
    const res = await fetch("/api/ask", {
      method: "POST",
      headers: readerHeaders(),
      signal: ctrl.signal,
      body: JSON.stringify({
        model: modelKey,
        length: st.settings.length,
        doc: docPayload(ix, g.anchor?.start.b ?? g.at),
        thread: { action: g.action, quote: g.anchor?.quote, from, to, at, question: g.question },
        history,
        search: st.settings.search,
      }),
    });
    ctrl.signal.throwIfAborted();
    window.dispatchEvent(new Event("sakamoto:budget"));
    if (!res.ok || !res.body) {
      const { error, needKey, needSignIn } = await failure(res);
      update((t) => ({ ...t, streaming: false, error, needKey, needSignIn }));
      return;
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    let pending = "";
    let completed = false;
    const flush = () => {
      raf = 0;
      if (!pending) return;
      const chunk = pending;
      pending = "";
      update((t) => ({ ...t, content: t.content + chunk }));
    };
    while (true) {
      const { done, value } = await reader.read();
      ctrl.signal.throwIfAborted();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const frames = buf.split("\n\n");
      buf = frames.pop() ?? "";
      for (const f of frames) {
        if (!f.startsWith("data:")) continue;
        let e: StreamEvent;
        try {
          e = JSON.parse(f.slice(5).trim());
        } catch {
          continue;
        }
        if (e.type === "done") completed = true;
        else if (e.type === "content") {
          // Batch tokens into animation frames so a fast model never janks the page.
          pending += e.text;
          if (!raf) raf = requestAnimationFrame(flush);
        } else if (e.type === "meta") update((t) => ({ ...t, model: e.model }));
        else if (e.type === "reset") {
          // A line written before a web search ("Let me look that up") gives way to the answer.
          pending = "";
          update((t) => ({ ...t, content: "" }));
        } else if (e.type === "searching") update((t) => ({ ...t, searching: true }));
        else if (e.type === "sources") update((t) => ({ ...t, searching: false, sources: e.sources }));
        else if (e.type === "usage") update((t) => ({ ...t, usage: e.usage }));
        else if (e.type === "error") {
          flush();
          update((t) => ({ ...t, streaming: false, error: e.text }));
        }
      }
    }
    if (raf) cancelAnimationFrame(raf);
    flush();
    if (!completed) update((t) => ({ ...t, error: t.error ?? "The answer was interrupted. Potentially billed usage remains reserved." }));
  } catch (err) {
    if (ctrl.signal.aborted) update((t) => ({ ...t, streaming: false, error: "Stopped. Potentially billed usage remains reserved." }));
    else update((t) => ({ ...t, streaming: false, error: `Connection lost: ${String(err)}` }));
  } finally {
    if (raf) cancelAnimationFrame(raf);
    window.dispatchEvent(new Event("sakamoto:budget"));
    update((t) => ({ ...t, streaming: false, searching: false }));
    if (controllers.get(glossId) === ctrl) controllers.delete(glossId);
  }
}

export function startGloss(
  ix: DocIndex,
  opts: { anchor?: Anchor; at?: string; action: Action; question?: string }
): string {
  const st = useStore.getState();
  const modelKey: ModelKey = "luna";
  // The answer is written in the margin, which focus mode hides: step out of it.
  if (st.focusMode) st.setUI({ focusMode: false });
  const g: Gloss = {
    id: uid(),
    articleId: ix.article.id,
    ...sourceAddress(ix.article),
    anchor: opts.anchor,
    at: opts.at,
    action: opts.action,
    question: opts.question,
    createdAt: Date.now(),
    turns: [{ role: "assistant", content: "", streaming: true, modelKey, model: MODELS[modelKey].label }],
  };
  st.addGloss(g);
  void stream(ix, g.id, modelKey);
  return g.id;
}

export function followUp(ix: DocIndex, glossId: string, question: string) {
  const st = useStore.getState();
  const mk: ModelKey = "luna";
  st.updateGloss(ix.article.id, glossId, (g) => ({
    ...g,
    turns: [
      ...g.turns,
      { role: "user", content: question },
      { role: "assistant", content: "", streaming: true, modelKey: mk, model: MODELS[mk].label },
    ],
  }));
  void stream(ix, glossId, mk);
}

/** Intentionally starts a newly funded Luna attempt for the latest answer. */
export function retry(ix: DocIndex, glossId: string) {
  const st = useStore.getState();
  const mk: ModelKey = "luna";
  st.updateGloss(ix.article.id, glossId, (g) =>
    lastAssistant(g, () => ({ role: "assistant", content: "", streaming: true, modelKey: mk, model: MODELS[mk].label }))
  );
  void stream(ix, glossId, mk);
}

export async function fetchBrief(ix: DocIndex) {
  const epoch = accountEpoch();
  const st = useStore.getState();
  const id = ix.article.id;
  const modelKey: ModelKey = "luna";
  st.setBrief(id, { status: "loading", ...sourceAddress(ix.article) });
  try {
    const res = await fetch("/api/brief", {
      method: "POST",
      headers: readerHeaders(),
      body: JSON.stringify({ model: modelKey, doc: docPayload(ix) }),
    });
    window.dispatchEvent(new Event("sakamoto:budget"));
    const j = (await res.json()) as { brief?: BriefData; usage?: Usage; error?: string; code?: string };
    if (j.brief)
      accountEpoch() === epoch &&
        useStore.getState().setBrief(id, { status: "ready", ...sourceAddress(ix.article), data: j.brief, usage: j.usage, modelKey, at: Date.now() });
    else accountEpoch() === epoch && useStore.getState().setBrief(id, { status: "error", ...sourceAddress(ix.article), error: j.error ?? "Could not write the gloss.", needKey: j.code === "need_key", needSignIn: res.status === 401 });
  } catch (e) {
    accountEpoch() === epoch && useStore.getState().setBrief(id, { status: "error", ...sourceAddress(ix.article), error: `Connection lost: ${String(e)}` });
  }
}

/** Keep sign-in recovery separate from historical provider-key errors. */
async function failure(res: Response): Promise<{ error: string; needKey: boolean; needSignIn: boolean }> {
  try {
    const j = (await res.json()) as { error?: string; code?: string };
    return { error: j.error ?? `Request failed (${res.status}).`, needKey: j.code === "need_key", needSignIn: res.status === 401 };
  } catch {
    return { error: `Request failed (${res.status}).`, needKey: false, needSignIn: res.status === 401 };
  }
}

/** Open Processing budget; retain the existing event for saved clients. */
export function openKeyMenu() {
  window.dispatchEvent(new Event("gloss:key"));
}

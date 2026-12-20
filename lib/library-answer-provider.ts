import { runLibraryAnswer, libraryAnswerPrompts, type LibraryAnswerComplete, type LibraryAnswerInput } from "./library-answer-engine";
import { prepareReaderAttempt, runReaderAttempt } from "./reader-answers";
import type { Evidence } from "./retrieval";

type SavedAnswerEvidence = Pick<Evidence, "itemId" | "sourceRevision" | "address" | "contentType" | "coverage" | "excerpt"> & { id: string };
function withSavedMetadata(payload: unknown, saved: ReadonlyMap<string, SavedAnswerEvidence>, expectedCount: number) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("Invalid library answer stage input.");
  const value = payload as Record<string, unknown>;
  if (!Array.isArray(value.evidence) || value.evidence.length !== expectedCount) throw new Error("The library answer stage changed its evidence scope.");
  const seen = new Set<string>();
  const evidence = value.evidence.map(raw => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid library answer stage evidence.");
    const passage = raw as Record<string, unknown>, source = typeof passage.id === "string" ? saved.get(passage.id) : undefined;
    if (!source || source.itemId !== passage.sourceId || seen.has(source.id)) throw new Error("The library answer stage has an unknown or mismatched saved source identity.");
    seen.add(source.id);
    // These fields come from the same owner-scoped saved passage as this evidence ID. Span identities and text remain unchanged.
    return { ...passage, sourceRevision: source.sourceRevision, address: structuredClone(source.address), contentType: source.contentType,
      ...(source.coverage ? { coverage: structuredClone(source.coverage) } : {}) };
  });
  return { ...value, evidence };
}

/** The application provider adapter preserves the shared core and uses the existing durable paid-attempt operation for each stage. */
export async function verifiedLibraryAnswer(owner: string, input: LibraryAnswerInput, evidence: readonly SavedAnswerEvidence[], signal: AbortSignal, deadline: number) {
  const saved = new Map(evidence.map(item => [item.id, item]));
  if (saved.size !== evidence.length || saved.size !== input.evidence.length || input.evidence.some(item => {
    const source = saved.get(item.id); return !source || source.itemId !== item.sourceId || source.excerpt !== item.excerpt;
  })) throw new Error("Saved answer metadata does not match the current evidence identities and text.");
  const operationId = "library-answer:" + crypto.randomUUID(), prompts = libraryAnswerPrompts();
  let nextStage: keyof typeof prompts | "done" = "synthesis";
  let providerFailure: unknown;
  const complete: LibraryAnswerComplete = async (_policy, stage, payload, remainingMs) => {
    if (stage !== nextStage) throw new Error("Unexpected library answer stage.");
    nextStage = stage === "synthesis" ? "verification" : "done";
    const stageSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, Math.floor(remainingMs)))]);
    try {
      stageSignal.throwIfAborted();
      const providerInput = withSavedMetadata(payload, saved, input.evidence.length);
      const prepared = await prepareReaderAttempt(owner, operationId, stage + "-1", [
        { role: "system", content: prompts[stage] }, { role: "user", content: JSON.stringify(providerInput) },
      ], 4096, { response_format: { type: "json_object" } });
      let text = "", bytes = 0;
      for await (const event of runReaderAttempt(prepared, stageSignal)) {
        if (event.type === "content") {
          bytes += Buffer.byteLength(event.text);
          if (bytes > 96_000) throw new Error("The library answer stage exceeded its output bound.");
          text += event.text;
        }
        if (event.type === "tool") throw new Error("Library answers do not permit external tools.");
      }
      stageSignal.throwIfAborted(); return JSON.parse(text);
    } catch (error) { providerFailure = error; throw error; }
  };
  const result = await runLibraryAnswer(input, complete, 0, () => performance.now(), deadline, "sentence");
  // The shared decision module records failure states. Preserve the application's established paid-error classification as well.
  if (providerFailure) throw providerFailure;
  signal.throwIfAborted();
  return result.release;
}

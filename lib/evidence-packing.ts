// Active packing preserves the V3 selection policy without invoking historical selectors.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

export type PackingReaderInput = { question: string; evidence: readonly { id: string; sourceId: string; title: string; author?: string; excerpt: string }[];
  attachedSources?: readonly { sourceId: string; title: string }[]; completeSavedTextSourceIds?: readonly string[] };
export type CapturedPassage = { passageId: string; sourceId: string; sourceRevision: string; sourceSha256: string;
  title: string; author?: string; excerpt: string; excerptSha256: string; chunkId: string;
  datasetId?: string; documentId?: string; originalCodeUnits: number; trimmed: boolean };
export type PackingCapture = { id?: string; input: PackingReaderInput; inputSha256: string; selected: CapturedPassage[]; candidates: CapturedPassage[];
  trace: { retrievalMs: number; search: { passageIds: string[] }[]; expansion?: { passageIds: string[] }; [key: string]: unknown } };
export type PackingRequest = { originInput: PackingReaderInput; capture: PackingCapture };
export type PackingScorePassage = { passageId: string; sourceId: string; title: string; author?: string; excerpt: string };
export type PackingScoreRequest = { schemaVersion: 1; descriptorIndex: number; question: string; passages: PackingScorePassage[] };
export type PackingScoreReceipt = { schemaVersion: 1; requestSha256: string; question: string;
  passages: (PackingScorePassage & { score: number })[]; elapsedMs: number; windowCount: number; receipt: { path: string; sha256: string } };
export type PackingScorer = (request: PackingScoreRequest) => Promise<PackingScoreReceipt>;

const wholeSourceLimits = { passages: 64, excerptUtf8Bytes: 192000, excerptCodeUnits: 3000 } as const;
const additionLimits = { passages: 32, excerptUtf8Bytes: 96000 } as const;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

function object(value: unknown): Record<string, unknown> {
  assert.ok(value && typeof value === "object" && !Array.isArray(value), "Expected reader record");
  return value as Record<string, unknown>;
}
function fields(value: Record<string, unknown>, allowed: readonly string[]) {
  assert.ok(Object.keys(value).every(key => allowed.includes(key)), "Evaluation metadata cannot enter runtime input");
}
function text(value: unknown) {
  assert.ok(typeof value === "string" && value.trim(), "Expected nonempty reader text");
}
/** Validate the complete public reader input. Do not silently discard unknown fields. */
function publicInput(value: unknown): PackingReaderInput {
  const input = object(value);
  fields(input, ["question", "evidence", "attachedSources", "completeSavedTextSourceIds"]);
  text(input.question);
  assert.ok(Array.isArray(input.evidence), "Expected reader evidence");
  const ids = new Set<string>(), sources = new Set<string>();
  for (const raw of input.evidence) {
    const passage = object(raw);
    fields(passage, ["id", "sourceId", "title", "author", "excerpt"]);
    for (const key of ["id", "sourceId", "title", "excerpt"]) text(passage[key]);
    if (Object.hasOwn(passage, "author")) text(passage.author);
    assert.ok(!ids.has(passage.id as string), "Duplicate reader evidence ID");
    ids.add(passage.id as string); sources.add(passage.sourceId as string);
  }
  if (Object.hasOwn(input, "attachedSources")) {
    assert.ok(Array.isArray(input.attachedSources) && input.attachedSources.length > 0, "Invalid attached scope");
    const selected = new Set<string>();
    for (const raw of input.attachedSources) {
      const source = object(raw);
      fields(source, ["sourceId", "title"]); text(source.sourceId); text(source.title);
      assert.ok(!selected.has(source.sourceId as string), "Duplicate attached source");
      selected.add(source.sourceId as string);
    }
    assert.ok([...sources].every(id => selected.has(id)), "Evidence outside selected scope");
  }
  if (Object.hasOwn(input, "completeSavedTextSourceIds")) {
    const complete = input.completeSavedTextSourceIds;
    assert.ok(Array.isArray(complete) && new Set(complete).size === complete.length &&
      complete.every(id => typeof id === "string" && sources.has(id)), "Invalid complete saved-text scope");
  }
  return structuredClone(value) as PackingReaderInput;
}

function captureFields(value: unknown, allowed: readonly string[]) {
  assert.ok(value && typeof value === "object" && !Array.isArray(value), "Expected captured evidence record");
  const item = value as Record<string, unknown>;
  assert.ok(Object.keys(item).every(key => allowed.includes(key)), "Nonpublic field in captured evidence request");
  return item;
}

function validateCapture(request: PackingRequest) {
  captureFields(request, ["originInput", "capture"]);
  const originInput = publicInput(request.originInput), { capture } = request;
  captureFields(capture, ["id", "input", "inputSha256", "selected", "candidates", "trace"]);
  assert.ok(originInput.evidence.length <= wholeSourceLimits.passages && originInput.evidence.every(row =>
    row.excerpt.length <= wholeSourceLimits.excerptCodeUnits && row.excerpt.isWellFormed()) &&
    originInput.evidence.reduce((total, row) => total + Buffer.byteLength(row.excerpt), 0) <= wholeSourceLimits.excerptUtf8Bytes,
    "Invalid preserved reader evidence envelope");
  const capturedInput = publicInput(capture.input);
  assert.equal(capture.inputSha256, sha256(JSON.stringify(capture.input)), "Captured reader input hash changed");
  assert.equal(capturedInput.question, originInput.question, "Captured question differs from preserved question");
  assert.deepEqual(capturedInput.attachedSources, originInput.attachedSources, "Captured selected scope changed");
  assert.ok(Array.isArray(capture.candidates) && Array.isArray(capture.selected), "Missing captured passage arrays");
  validateCandidates(originInput, capture.candidates);
  const pool = new Map(capture.candidates.map(row => [row.passageId, row]));
  assert.equal(capture.selected.length, capturedInput.evidence.length, "Captured selection join length changed");
  assert.equal(new Set(capture.selected.map(row => row.passageId)).size, capture.selected.length, "Duplicate captured selected passage");
  capture.selected.forEach((row, index) => {
    assert.deepEqual(row, pool.get(row.passageId), "Captured selected passage differs from candidate");
    const evidence = capturedInput.evidence[index];
    assert.ok(evidence.sourceId === row.sourceId && evidence.title === row.title && evidence.author === row.author &&
      evidence.excerpt === row.excerpt, "Captured selected passage differs from reader input");
  });
  const trace = captureFields(capture.trace, ["embedding", "search", "expansion", "packing", "retrievalMs", "modelCalls", "indexWrites"]);
  assert.ok(Number.isFinite(trace.retrievalMs) && Number(trace.retrievalMs) >= 0 && Array.isArray(capture.trace.search), "Invalid captured retrieval trace");
  const ranks = (value: unknown) => {
    assert.ok(Array.isArray(value) && new Set(value).size === value.length && value.every(id => typeof id === "string" && pool.has(id)), "Invalid captured retrieval rank identities");
  };
  for (const route of capture.trace.search) {
    captureFields(route, ["routeId", "mode", "milliseconds", "passageIds"]); ranks(route.passageIds);
  }
  if (capture.trace.expansion) { captureFields(capture.trace.expansion, ["sourceIds", "passageIds", "milliseconds"]); ranks(capture.trace.expansion.passageIds); }
  if (trace.embedding) {
    const embedding = captureFields(trace.embedding, ["modelCalls", "cacheHits", "missingVectors"]);
    if (Array.isArray(embedding.missingVectors)) for (const vector of embedding.missingVectors) captureFields(vector, ["query", "querySha256"]);
  }
  if (trace.packing) captureFields(trace.packing, ["milliseconds", "excerptUtf8Bytes", "queryTerms", "representedTerms", "passageIds", "selectionPolicy", "semanticCompletenessProven"]);
  return originInput;
}

function validateCandidates(originInput: PackingReaderInput, candidates: readonly CapturedPassage[]) {
  const scope = originInput.attachedSources && new Set(originInput.attachedSources.map(source => source.sourceId));
  const identities = new Map<string, CapturedPassage>(), bindings = new Map<string, string>();
  for (const row of candidates) {
    captureFields(row, ["passageId", "sourceId", "sourceRevision", "sourceSha256", "title", "author", "excerpt", "excerptSha256", "chunkId", "datasetId", "documentId", "originalCodeUnits", "trimmed"]);
    assert.ok(!scope || scope.has(row.sourceId), "Captured candidate exceeds selected scope");
    assert.ok([row.sourceId, row.sourceRevision, row.sourceSha256, row.title, row.chunkId].every(value => typeof value === "string" && value.trim()) &&
      [row.author, row.datasetId, row.documentId].every(value => value === undefined || typeof value === "string" && value.trim()) &&
      Number.isSafeInteger(row.originalCodeUnits) && typeof row.trimmed === "boolean" &&
      /^[a-f0-9]{64}$/.test(row.sourceSha256) &&
      typeof row.excerpt === "string" && row.excerpt.trim() && row.excerpt.isWellFormed() && row.originalCodeUnits >= row.excerpt.length && row.excerpt.length <= wholeSourceLimits.excerptCodeUnits &&
      row.excerptSha256 === sha256(row.excerpt) && row.passageId === sha256(JSON.stringify([
        row.sourceId, row.sourceRevision, row.chunkId, row.excerptSha256])), "Invalid captured candidate provenance");
    const binding = JSON.stringify([row.sourceRevision, row.sourceSha256, row.title, row.author, row.datasetId, row.documentId]);
    assert.ok(!bindings.has(row.sourceId) || bindings.get(row.sourceId) === binding, "Conflicting captured source revision or metadata");
    bindings.set(row.sourceId, binding);
    if (identities.has(row.passageId)) assert.deepEqual(row, identities.get(row.passageId), "Conflicting captured passage identity");
    identities.set(row.passageId, row);
    assert.ok(originInput.evidence.filter(evidence => evidence.sourceId === row.sourceId).every(evidence =>
      evidence.title === row.title && evidence.author === row.author), "Captured metadata differs from preserved evidence");
  }
}

function exactFields(value: unknown, keys: readonly string[]) {
  assert.ok(value && typeof value === "object" && !Array.isArray(value), "Invalid local scorer receipt record");
  const item = value as Record<string, unknown>;
  assert.ok(Object.keys(item).length === keys.length && keys.every(key => Object.hasOwn(item, key)), "Invalid local scorer receipt fields");
  return item;
}
function validateScorerReceipt(request: PackingScoreRequest, value: unknown): PackingScoreReceipt {
  const receipt = exactFields(value, ["schemaVersion", "requestSha256", "question", "passages", "elapsedMs", "windowCount", "receipt"]);
  assert.equal(receipt.schemaVersion, 1, "Invalid local scorer receipt version");
  assert.equal(receipt.requestSha256, sha256(JSON.stringify(request)), "Local scorer receipt request mismatch");
  assert.equal(receipt.question, request.question, "Local scorer receipt question mismatch");
  assert.ok(Array.isArray(receipt.passages) && receipt.passages.length === request.passages.length, "Local scorer candidate population mismatch");
  receipt.passages.forEach((value, index) => {
    const expected = request.passages[index], score = exactFields(value, [...Object.keys(expected), "score"]);
    const { score: _number, ...echo } = score;
    assert.deepEqual(echo, expected, "Local scorer candidate metadata or text mismatch");
    assert.ok(typeof score.score === "number" && Number.isFinite(score.score), "Nonfinite local scorer score");
  });
  assert.ok(typeof receipt.elapsedMs === "number" && Number.isFinite(receipt.elapsedMs) && receipt.elapsedMs >= 0, "Invalid local scorer timing");
  assert.ok(typeof receipt.windowCount === "number" && Number.isSafeInteger(receipt.windowCount) && receipt.windowCount >= request.passages.length, "Invalid local scorer window count");
  const pin = exactFields(receipt.receipt, ["path", "sha256"]);
  assert.ok(typeof pin.path === "string" && pin.path.trim() && !pin.path.startsWith("/") &&
    !pin.path.split("/").some(part => part === ".." || part === ".") && typeof pin.sha256 === "string" && /^[a-f0-9]{64}$/.test(pin.sha256), "Invalid local scorer receipt pin");
  return structuredClone(value) as PackingScoreReceipt;
}

const functionWords = new Set("a an and are as at be before by can could do does for from how i in is it its of on or our saved attached named titled that the their this to versus was what when where which while with would your explain describe give show include including provide compare".split(" "));
const materialKinds = new Set("article catalog catalogue checklist collection document guide handbook library manual note paper post readme reference report repository resource source study tool".split(" "));
function words(value: string) {
  const tokens = value.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const terms: string[] = [];
  for (const word of tokens) {
    if (word.length <= 2 || functionWords.has(word)) continue;
    let term = word;
    if (word.length > 4) {
      if (term.endsWith("ies")) term = term.slice(0, -3) + "y";
      else if (term.endsWith("ing")) term = term.slice(0, -3);
      else if (term.endsWith("ed")) term = term.slice(0, -2);
      if (term.endsWith("s")) term = term.slice(0, -1);
      if (term.length <= 2 || (term !== word && functionWords.has(term))) continue;
    }
    terms.push(term);
  }
  return terms;
}
function descriptors(question: string) {
  const matches = [...question.matchAll(/\b(?:saved|attached|named|titled)\s+(.+?)(?=(?:['’]s\b)|[?.;]|(?:\s+(?:and|with|versus|whereas|while)\s+)|$)/giu)];
  const unique = new Map<string, { questionSpan: string; questionSpans: string[]; terms: string[]; operationTerms: string[] }>();
  for (const match of matches) {
    const questionSpan = match[1].trim(), spanWords = words(questionSpan);
    const terms = [...new Set(spanWords.filter(word => !materialKinds.has(word)))];
    const tail = question.slice(match.index + match[0].length);
    const immediate = /^['’]s\s+(.+?)(?=[?.;]|(?:\s+(?:and|with|versus|whereas|while)\s+)|$)/iu.exec(tail)?.[1];
    const kinds = spanWords.filter(word => materialKinds.has(word));
    const backReferences = kinds.flatMap(kind => [...tail.matchAll(new RegExp(`\\b${kind}['’]s\\s+(.+?)(?=[?.;]|(?:\\s+(?:and|with|versus|whereas|while)\\s+)|$)`, "giu"))].map(value => value[1]));
    const operationSpan = immediate ?? backReferences.join(" ");
    const operationTerms = [...new Set(words(operationSpan).filter(word => !terms.includes(word) && !materialKinds.has(word)))];
    if (terms.length) {
      const key = terms.join(" "), prior = unique.get(key);
      unique.set(key, { questionSpan: prior?.questionSpan ?? questionSpan,
        questionSpans: [...new Set([...(prior?.questionSpans ?? []), questionSpan])], terms,
        operationTerms: [...new Set([...(prior?.operationTerms ?? []), ...operationTerms])] });
    }
  }
  return [...unique.values()];
}
const descriptorWindowTerms = 24;
/** A match requires all descriptor terms in the same 24-token window. */
function supportsDescriptor(tokens: readonly string[], terms: ReadonlySet<string>) {
  if (terms.size < 2 || terms.size > descriptorWindowTerms || terms.size > tokens.length) return false;
  const latest = new Map<string, number>();
  for (let i = 0; i < tokens.length; i++) {
    const expired = i - descriptorWindowTerms;
    if (expired >= 0 && latest.get(tokens[expired]) === expired) latest.delete(tokens[expired]);
    const term = tokens[i];
    if (terms.has(term)) latest.set(term, i);
    if (latest.size === terms.size) return true;
  }
  return false;
}

export async function packEvidence(request: PackingRequest, scorer: PackingScorer) {
  const originInput = validateCapture(request), preservedEvidenceCount = originInput.evidence.length;
  const input = { ...originInput, evidence: originInput.evidence.slice() };
  const complete = new Set(input.completeSavedTextSourceIds ?? []);
  const candidates = [...new Map(request.capture.candidates.filter(row => !complete.has(row.sourceId) &&
    !input.evidence.some(evidence => evidence.sourceId === row.sourceId && evidence.excerpt.includes(row.excerpt)))
    .map(row => [row.passageId, row])).values()];
  const maxAdditions = Math.min(additionLimits.passages, wholeSourceLimits.passages - input.evidence.length);
  const byteRoom = Math.min(additionLimits.excerptUtf8Bytes, wholeSourceLimits.excerptUtf8Bytes -
    input.evidence.reduce((sum, row) => sum + Buffer.byteLength(row.excerpt), 0));
  const query = new Set(words(input.question));
  const covered = new Set<string>(), prefixTerms = new Map<string, Set<string>>();
  const titles = new Map<string, string[]>();
  const titleTokens = (title: string) => {
    let tokens = titles.get(title);
    if (!tokens) { tokens = words(title); titles.set(title, tokens); }
    return tokens;
  };
  for (const row of input.evidence) {
    const terms = prefixTerms.get(row.sourceId) ?? new Set<string>();
    for (const term of words(row.excerpt)) {
      terms.add(term);
      if (query.has(term)) covered.add(term);
    }
    prefixTerms.set(row.sourceId, terms);
  }
  const prefixCoveredTerms = [...covered], representedSources = new Set(prefixTerms.keys());
  const prefixRepresentedSourceCount = representedSources.size;
  const ranks = new Map<string, number>();
  for (const list of [...request.capture.trace.search, ...(request.capture.trace.expansion ? [request.capture.trace.expansion] : [])]) {
    list.passageIds.forEach((id, rank) => ranks.set(id, (ranks.get(id) ?? 0) + 1 / (20 + rank)));
  }

  // Keep query order for floating-point scoring and excerpt order for the coverage trace.
  const frequencies = new Map<string, number>();
  const queryOrder = [...query];
  const prepared = candidates.map(row => {
    const tokens = words(row.excerpt), terms = new Set(tokens);
    const queryTerms = queryOrder.filter(term => terms.has(term));
    for (const term of queryTerms) frequencies.set(term, (frequencies.get(term) ?? 0) + 1);
    return { row, tokens, terms, queryTerms, bytes: Buffer.byteLength(row.excerpt), rank: ranks.get(row.passageId) ?? 0 };
  });
  type Candidate = (typeof prepared)[number];
  const weights = new Map([...frequencies].map(([term, count]) => [term, 1 + Math.log(1 + candidates.length / (1 + count))]));
  const rankOrder = (a: Candidate, b: Candidate) => b.rank - a.rank || a.row.passageId.localeCompare(b.row.passageId);
  const appended: CapturedPassage[] = [], chosen = new Map<string, Set<string>>();
  let bytes = 0;
  const fits = ({ row, bytes: size }: Candidate) => appended.length < maxAdditions &&
    bytes + size <= byteRoom && !chosen.get(row.sourceId)?.has(row.excerpt);
  const add = ({ row, bytes: size, terms }: Candidate) => {
    const excerpts = chosen.get(row.sourceId) ?? new Set<string>();
    excerpts.add(row.excerpt);
    chosen.set(row.sourceId, excerpts);
    appended.push(structuredClone(row));
    bytes += size;
    for (const term of terms) if (query.has(term)) covered.add(term);
    representedSources.add(row.sourceId);
  };
  const conditionalRerankReceipts: { descriptorIndex: number; request: PackingScoreRequest; result: PackingScoreReceipt }[] = [];
  const descriptorTrace = [];
  for (const [descriptorIndex, descriptor] of descriptors(input.question).entries()) {
    const terms = new Set(descriptor.terms);
    const operationTerms = descriptor.operationTerms.length ? descriptor.operationTerms :
      [...query].filter(word => !terms.has(word) && !materialKinds.has(word));
    // Incidental body mentions cannot establish that an existing source covers this descriptor.
    const prefixCovered = descriptor.operationTerms.length > 0 && input.evidence.some(row =>
      supportsDescriptor(titleTokens(row.title), terms) && descriptor.operationTerms.every(term => prefixTerms.get(row.sourceId)!.has(term)));
    const phrases = descriptor.questionSpans.map(span => " " + words(span).join(" ") + " ");
    const literal = (tokens: readonly string[]) => {
      const text = " " + tokens.join(" ") + " ";
      return phrases.some(phrase => text.includes(phrase));
    };
    let matchingCandidateCount = 0, bestLiteral = -1, bestCoverage = -1;
    let tied: Candidate[] = [];
    if (!prefixCovered) for (const feature of prepared) {
      if (!fits(feature)) continue;
      const title = titleTokens(feature.row.title);
      if (!supportsDescriptor(title, terms) && !supportsDescriptor(feature.tokens, terms)) continue;
      matchingCandidateCount++;
      const support = literal(title) ? 2 : literal(feature.tokens) ? 1 : 0;
      const coverage = operationTerms.filter(term => feature.terms.has(term)).length;
      if (support < bestLiteral || (support === bestLiteral && coverage < bestCoverage)) continue;
      if (support > bestLiteral || coverage > bestCoverage) {
        bestLiteral = support; bestCoverage = coverage; tied = [];
      }
      tied.push(feature);
    }
    tied.sort(rankOrder);
    if (new Set(tied.map(({ row }) => row.sourceId)).size > 2) {
      const scoringRequest: PackingScoreRequest = { schemaVersion: 1, descriptorIndex, question: input.question,
        passages: tied.map(({ row }) => ({ passageId: row.passageId, sourceId: row.sourceId, title: row.title, ...(row.author && { author: row.author }), excerpt: row.excerpt })) };
      const scored = validateScorerReceipt(scoringRequest, await scorer(structuredClone(scoringRequest)));
      const scores = new Map(scored.passages.map(row => [row.passageId, row.score]));
      tied.sort((a, b) => scores.get(b.row.passageId)! - scores.get(a.row.passageId)!);
      conditionalRerankReceipts.push({ descriptorIndex, request: scoringRequest, result: structuredClone(scored) });
    }
    const reservedPassageIds: string[] = [], reservedSources = new Set<string>();
    for (const candidate of tied) {
      if (reservedSources.size >= 2) break;
      const { row } = candidate;
      if (reservedSources.has(row.sourceId) || !fits(candidate)) continue;
      add(candidate); reservedSources.add(row.sourceId); reservedPassageIds.push(row.passageId);
    }
    descriptorTrace.push({ ...descriptor, operationTerms, prefixCovered, matchingCandidateCount,
      tiedBestCandidateCount: tied.length, reservedPassageIds });
  }
  const fallbackSelectedPassageIds: string[] = [];
  const score = ({ row, rank, queryTerms }: Candidate) => {
    let novelty = 0;
    for (const term of queryTerms) {
      novelty += weights.get(term)! * (!covered.has(term) ? 1 : representedSources.has(row.sourceId) ? .05 : .25);
    }
    return (novelty + rank * 20) / Math.sqrt(1 + (chosen.get(row.sourceId)?.size ?? 0));
  };
  // Novelty changes after each addition. Only the next best passage needs to be selected.
  while (appended.length < maxAdditions) {
    let best: Candidate | undefined, bestScore = -Infinity;
    for (const candidate of prepared) {
      if (!fits(candidate)) continue;
      const value = score(candidate);
      if (!best || value > bestScore || (value === bestScore && rankOrder(candidate, best) < 0)) {
        best = candidate;
        bestScore = value;
      }
    }
    if (!best) break;
    add(best); fallbackSelectedPassageIds.push(best.row.passageId);
  }
  const ids = new Set(input.evidence.map(row => row.id)); let nextId = input.evidence.length + 1;
  const appendedEvidence = appended.map(row => {
    while (ids.has("E" + nextId)) nextId++;
    const evidenceId = "E" + nextId++; ids.add(evidenceId);
    input.evidence.push({ id: evidenceId, sourceId: row.sourceId, title: row.title, ...(row.author && { author: row.author }), excerpt: row.excerpt });
    return { evidenceId, passageId: row.passageId };
  });
  return { input, inputSha256: sha256(JSON.stringify(input)), appended,
    trace: { policyVersion: 3 as const, preservedEvidenceCount, addedPassages: appended.length,
      excerptUtf8Bytes: input.evidence.reduce((sum, row) => sum + Buffer.byteLength(row.excerpt), 0),
      appendedEvidence, descriptors: descriptorTrace, prefixCoveredTerms, prefixRepresentedSourceCount,
      representedTerms: [...covered], fallbackSelectedPassageIds, conditionalRerankReceipts,
      conditionalRerankMs: conditionalRerankReceipts.reduce((sum, receipt) => sum + receipt.result.elapsedMs, 0),
      scoredPairs: conditionalRerankReceipts.reduce((sum, receipt) => sum + receipt.request.passages.length, 0),
      scoredWindows: conditionalRerankReceipts.reduce((sum, receipt) => sum + receipt.result.windowCount, 0),
      modelCalls: conditionalRerankReceipts.length, providerCalls: 0 as const, paidCalls: 0 as const, indexWrites: 0 as const } };
}

/** Check a serialized active result against its captured evidence without changing its policy identity. */
export function validatePackedEvidence(request: PackingRequest, value: unknown) {
  const origin = validateCapture(request), result = object(value), input = publicInput(result.input), trace = object(result.trace);
  assert.equal(trace.policyVersion, 3, "Active packing requires the V3 selection policy");
  assert.equal(result.inputSha256, sha256(JSON.stringify(input)));
  assert.deepEqual(input.evidence.slice(0, origin.evidence.length), origin.evidence);
  for (const field of ["question", "attachedSources", "completeSavedTextSourceIds"] as const) assert.deepEqual(input[field], origin[field]);
  assert.ok(Array.isArray(result.appended) && Array.isArray(trace.appendedEvidence));
  assert.equal(trace.addedPassages, result.appended.length);
  assert.equal(input.evidence.length, origin.evidence.length + result.appended.length);
  assert.equal(trace.appendedEvidence.length, result.appended.length);
  const candidates = new Map(request.capture.candidates.map(passage => [passage.passageId, passage]));
  for (const [i, value] of result.appended.entries()) {
    const appended = object(value);
    assert.deepEqual(appended, candidates.get(appended.passageId as string));
    const evidence = input.evidence[origin.evidence.length + i]; assert.ok(evidence);
    assert.deepEqual(trace.appendedEvidence[i], { evidenceId: evidence.id, passageId: appended.passageId });
    assert.deepEqual(evidence, { id: evidence.id, sourceId: appended.sourceId, title: appended.title,
      ...(appended.author && { author: appended.author }), excerpt: appended.excerpt });
  }
  assert.ok(input.evidence.length <= wholeSourceLimits.passages &&
    input.evidence.every(row => row.excerpt.length <= wholeSourceLimits.excerptCodeUnits) &&
    input.evidence.reduce((sum, row) => sum + Buffer.byteLength(row.excerpt), 0) <= wholeSourceLimits.excerptUtf8Bytes);
  assert.ok(Array.isArray(trace.conditionalRerankReceipts));
  assert.ok(Array.isArray(trace.descriptors), "Missing saved descriptor trace");
  const savedDescriptors = trace.descriptors;
  const scoredDescriptors = new Set<number>();
  const scored = trace.conditionalRerankReceipts.map(value => {
    const item = exactFields(value, ["descriptorIndex", "request", "result"]);
    const scoringRequest = exactFields(item.request, ["schemaVersion", "descriptorIndex", "question", "passages"]);
    assert.equal(scoringRequest.schemaVersion, 1, "Invalid saved scorer request version");
    assert.ok(typeof item.descriptorIndex === "number" && Number.isSafeInteger(item.descriptorIndex) && item.descriptorIndex >= 0 &&
      item.descriptorIndex < savedDescriptors.length && !scoredDescriptors.has(item.descriptorIndex), "Invalid saved scorer descriptor");
    scoredDescriptors.add(item.descriptorIndex);
    assert.equal(scoringRequest.descriptorIndex, item.descriptorIndex, "Saved scorer descriptor changed");
    assert.equal(scoringRequest.question, origin.question, "Saved scorer question changed");
    assert.ok(Array.isArray(scoringRequest.passages) && scoringRequest.passages.length > 0, "Missing saved scorer candidates");
    const seen = new Set<string>(), sourceIds = new Set<string>();
    for (const value of scoringRequest.passages) {
      const passage = object(value), captured = candidates.get(passage.passageId as string);
      assert.ok(captured && !seen.has(captured.passageId), "Unknown or repeated saved scorer candidate");
      seen.add(captured.passageId); sourceIds.add(captured.sourceId);
      assert.deepEqual(passage, { passageId: captured.passageId, sourceId: captured.sourceId, title: captured.title,
        ...(captured.author && { author: captured.author }), excerpt: captured.excerpt }, "Saved scorer candidate differs from captured evidence");
    }
    assert.ok(sourceIds.size > 2, "Saved scorer request lacks an ambiguous source group");
    const receipt = validateScorerReceipt(scoringRequest as unknown as PackingScoreRequest, item.result);
    return { pairs: scoringRequest.passages.length, windows: receipt.windowCount, elapsedMs: receipt.elapsedMs };
  });
  assert.equal(trace.modelCalls, scored.length, "Local inference request count changed");
  assert.equal(trace.scoredPairs, scored.reduce((sum, item) => sum + item.pairs, 0));
  assert.equal(trace.scoredWindows, scored.reduce((sum, item) => sum + item.windows, 0));
  assert.equal(trace.conditionalRerankMs, scored.reduce((sum, item) => sum + item.elapsedMs, 0), "Saved local inference timing changed");
  assert.equal(trace.providerCalls, 0); assert.equal(trace.paidCalls, 0);
}

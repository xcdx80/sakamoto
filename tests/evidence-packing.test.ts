import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { packEvidence, validatePackedEvidence, type CapturedPassage, type PackingRequest, type PackingScoreRequest } from "../lib/evidence-packing";

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

// The original policy 3 selector produced these digests on the synthetic fixtures below.
// Each digest covers the serialized input, ordered additions and full trace, including scorer receipts.
const baseline = {
  scored: "112de4c124207557fa1b0a48bcd6c2ebd4f3093c48f4516c1d78a50876f2e948",
  full: "68c8f64e630feeb9b260d24db564dcf7c0cb6decbc136c022838b8d687f3d307",
  complete: "91e242307d82298c3b8a95ba3caa9549612280cb09d96b21ab8b60174169829c",
  unscored: "ec0ca272247d03c0707ea0c821721557a034a1280f3a350d5e04ad8ef5fec537",
  tied: "2d4554e15e1622ffb3968694ca7ad8f39b44fb58e5c72eccab51e3ad33172645",
  countLimited: "bb015d372caa700ce0b6f6609c98d55ba512bf77cac8fd9e1902671cf413806f",
  bytesLimited: "6ece9896cca4f128a279f3603b2b46bdd334df91dde779cc000282724f53ad05",
};

function passage(sourceId: string, excerpt: string, chunkId = sourceId): CapturedPassage {
  const excerptSha256 = sha256(excerpt);
  return { sourceId, title: sourceId === "retained" ? "Operations note" : "Nimbus synchronization reference",
    sourceRevision: "1", sourceSha256: sha256(sourceId), excerpt, excerptSha256, chunkId,
    passageId: sha256(JSON.stringify([sourceId, "1", chunkId, excerptSha256])), originalCodeUnits: excerpt.length, trimmed: false };
}
function fixture(count = 62): PackingRequest {
  const retained = passage("retained", "An existing note.");
  const candidates = ["first", "second", "third"].map((id, i) => passage(id, "Nimbus synchronization recovery examples continue from revision " + i + "."));
  const originInput = { question: "Explain the saved Nimbus synchronization handbook's recovery examples.",
    evidence: Array.from({ length: count }, (_, i) => ({ id: "E" + (i + 1), sourceId: retained.sourceId, title: retained.title,
      excerpt: i ? "Retained background " + i + "." : retained.excerpt })) };
  const input = { question: originInput.question, evidence: [originInput.evidence[0]] };
  return { originInput, capture: { input, inputSha256: sha256(JSON.stringify(input)), selected: [retained], candidates: [retained, ...candidates],
    trace: { retrievalMs: 1, search: [{ passageIds: [retained, ...candidates].map(row => row.passageId) }], modelCalls: 0, indexWrites: 0 } } };
}
function receipt(request: PackingScoreRequest) {
  return { schemaVersion: 1 as const, requestSha256: sha256(JSON.stringify(request)), question: request.question,
    passages: request.passages.map((row, i) => ({ ...row, score: [2, 1, 3][i] })), elapsedMs: 12, windowCount: request.passages.length,
    receipt: { path: ".local/synthetic/score.json", sha256: "e".repeat(64) } };
}

test("packing preserves the retained evidence and reserves the two highest scored sources within the remaining slots", async () => {
  const request = fixture(), before = structuredClone(request);
  const scored: PackingScoreRequest[] = [];
  const result = await packEvidence(request, async input => { scored.push(input); return receipt(input); });
  assert.deepEqual(result.appended.map(row => row.sourceId), ["third", "first"]);
  assert.deepEqual(result.input.evidence.slice(0, 62), request.originInput.evidence);
  assert.deepEqual(result.input.evidence.slice(62).map(row => row.id), ["E63", "E64"]);
  assert.equal(scored.length, 1);
  assert.equal(result.trace.policyVersion, 3);
  assert.equal(result.trace.scoredPairs, 3);
  assert.equal(result.trace.scoredWindows, 3);
  assert.equal(result.trace.conditionalRerankMs, 12);
  assert.equal(sha256(JSON.stringify(result)), baseline.scored);
  assert.deepEqual(request, before);
});

test("serialized policy 3 results preserve their prefix, captured passage joins and actual inference counts", async () => {
  const request = fixture(), result = await packEvidence(request, async input => receipt(input));
  assert.doesNotThrow(() => validatePackedEvidence(request, JSON.parse(JSON.stringify(result))));
  for (const kind of ["policy", "prefix", "question", "join", "provenance", "model-count", "pair-count", "window-count", "paid-count"]) {
    const invalid = structuredClone(result);
    if (kind === "policy") Object.assign(invalid.trace, { policyVersion: 2 });
    if (kind === "prefix") invalid.input.evidence[0].excerpt += " changed";
    if (kind === "question") invalid.input.question += " changed";
    if (kind === "join") invalid.trace.appendedEvidence[0].passageId = "not-captured";
    if (kind === "provenance") invalid.appended[0].sourceRevision = "2";
    if (kind === "model-count") invalid.trace.modelCalls = 0;
    if (kind === "pair-count") invalid.trace.scoredPairs = 0;
    if (kind === "window-count") invalid.trace.scoredWindows = 0;
    if (kind === "paid-count") Object.assign(invalid.trace, { paidCalls: 1 });
    assert.throws(() => validatePackedEvidence(request, invalid), kind);
  }
});

test("serialized scorer receipts retain their request, captured text, pins and finite inference evidence", async () => {
  const request = fixture(), saved = JSON.parse(JSON.stringify(await packEvidence(request, async input => receipt(input))));
  for (const kind of ["request-hash", "descriptor", "request-question", "candidate", "excerpt", "receipt-pin", "score", "timing", "windows", "elapsed-total"]) {
    const invalid = structuredClone(saved), item = invalid.trace.conditionalRerankReceipts[0];
    if (kind === "request-hash") item.result.requestSha256 = "0".repeat(64);
    if (kind === "descriptor") item.descriptorIndex += 1;
    if (kind === "request-question") item.request.question += " changed";
    if (kind === "candidate" || kind === "excerpt") {
      if (kind === "candidate") item.request.passages[0].sourceId = "invented";
      else item.request.passages[0].excerpt += " invented evidence";
      item.result.passages[0] = { ...item.request.passages[0], score: item.result.passages[0].score };
      item.result.requestSha256 = sha256(JSON.stringify(item.request));
    }
    if (kind === "receipt-pin") item.result.receipt.path = "../outside.json";
    if (kind === "score") item.result.passages[0].score = Number.NaN;
    if (kind === "timing") item.result.elapsedMs = Infinity;
    if (kind === "windows") { item.result.windowCount = -1; invalid.trace.scoredWindows = -1; }
    if (kind === "elapsed-total") invalid.trace.conditionalRerankMs += 1;
    assert.throws(() => validatePackedEvidence(request, invalid), kind);
  }
  assert.doesNotThrow(() => validatePackedEvidence(request, saved));
});

test("packing validates scope and provenance before scoring even when no more evidence fits", async () => {
  const failures = {
    scope: /selected scope changed/,
    hash: /candidate provenance/,
    revision: /candidate provenance/,
    "captured-input": /input hash changed/,
    rank: /rank identities/,
    "private-label": /Evaluation metadata/,
  };
  for (const count of [62, 64]) {
    for (const [kind, reason] of Object.entries(failures)) {
      const request = fixture(count);
      if (kind === "scope") request.originInput = { ...request.originInput, attachedSources: [{ sourceId: "retained", title: "Operations note" }] };
      if (kind === "hash") request.capture.candidates[1].excerpt += " changed";
      if (kind === "revision") request.capture.candidates[1].sourceRevision = "2";
      if (kind === "captured-input") request.capture.input.question += " changed";
      if (kind === "rank") request.capture.trace.search[0].passageIds.push("unknown");
      if (kind === "private-label") Object.assign(request.originInput, { goldSourceId: "first" });
      let calls = 0;
      await assert.rejects(packEvidence(request, async input => { calls++; return receipt(input); }), reason, kind);
      assert.equal(calls, 0, kind);
    }
  }
});

test("full envelopes and complete saved sources retain exact V3 no-op behavior without scoring", async () => {
  const full = fixture(64), complete = fixture();
  complete.originInput = { ...complete.originInput, completeSavedTextSourceIds: ["retained"] };
  complete.capture.candidates = [complete.capture.selected[0], passage("retained", "More retained content.", "extra")];
  complete.capture.trace.search[0].passageIds = complete.capture.candidates.map(row => row.passageId);
  for (const [request, expected] of [[full, baseline.full], [complete, baseline.complete]] as const) {
    const unused = async () => { throw new Error("Scoring must remain unused"); };
    const result = await packEvidence(request, unused);
    assert.deepEqual(result.input, request.originInput);
    assert.deepEqual(result.appended, []);
    assert.equal(result.trace.modelCalls, 0);
    assert.equal(sha256(JSON.stringify(result)), expected);
    validatePackedEvidence(request, result);
  }
});

test("scoring cannot change the question, ordered candidate text, source metadata or finite scores", async () => {
  const failures = {
    question: /question mismatch/,
    request: /request mismatch/,
    order: /candidate metadata or text mismatch/,
    source: /candidate metadata or text mismatch/,
    text: /candidate metadata or text mismatch/,
    score: /Nonfinite local scorer score/,
    windows: /window count/,
    pin: /receipt pin/,
  };
  for (const [kind, reason] of Object.entries(failures)) {
    const scorer = async (input: PackingScoreRequest) => {
      const result = receipt(input);
      if (kind === "question") result.question += " changed";
      if (kind === "request") result.requestSha256 = "0".repeat(64);
      if (kind === "order") result.passages.reverse();
      if (kind === "source") result.passages[0].sourceId = "invented";
      if (kind === "text") result.passages[0].excerpt += " changed";
      if (kind === "score") result.passages[0].score = Number.NaN;
      if (kind === "windows") result.windowCount = 0;
      if (kind === "pin") result.receipt.path = "../outside.json";
      return result;
    };
    await assert.rejects(packEvidence(fixture(), scorer), reason, kind);
  }
});

test("unscored selection, tied scores and scorer failures keep the frozen V3 behavior", async () => {
  const unscored = fixture();
  unscored.capture.candidates = unscored.capture.candidates.slice(0, 3);
  unscored.capture.trace.search[0].passageIds = unscored.capture.candidates.map(row => row.passageId);
  const unused = async () => { throw new Error("Scoring must remain unused"); };
  const result = await packEvidence(unscored, unused);
  assert.deepEqual(result.appended.map(row => row.sourceId), ["first", "second"]);
  assert.equal(result.trace.modelCalls, 0);
  assert.equal(sha256(JSON.stringify(result)), baseline.unscored);
  const tied = async (input: PackingScoreRequest) => ({ ...receipt(input), passages: input.passages.map(row => ({ ...row, score: -4 })) });
  const ranked = await packEvidence(fixture(), tied);
  assert.deepEqual(ranked.appended.map(row => row.sourceId), ["first", "second"]);
  assert.equal(ranked.trace.modelCalls, 1);
  assert.equal(sha256(JSON.stringify(ranked)), baseline.tied);
  await assert.rejects(packEvidence(fixture(), async () => { throw new Error("Local scoring unavailable"); }), /Local scoring unavailable/);
});

test("packing respects both the addition count and remaining UTF-8 byte budget", async () => {
  const countLimited = fixture(1);
  countLimited.originInput.question = countLimited.capture.input.question = "Which boundary notes are available?";
  countLimited.capture.inputSha256 = sha256(JSON.stringify(countLimited.capture.input));
  countLimited.capture.candidates = [countLimited.capture.selected[0], ...Array.from({ length: 33 }, (_, i) => passage("note-" + i, "A boundary note " + i + "."))];
  countLimited.capture.trace.search[0].passageIds = countLimited.capture.candidates.map(row => row.passageId);
  const unused = async () => { throw new Error("Scoring must remain unused"); };
  const counted = await packEvidence(countLimited, unused);
  assert.equal(counted.appended.length, 32);
  assert.equal(counted.input.evidence.length, 33);
  assert.equal(counted.trace.fallbackSelectedPassageIds.length, 32);
  assert.equal(sha256(JSON.stringify(counted)), baseline.countLimited);

  const bytesLimited = fixture(63);
  bytesLimited.capture.input = structuredClone(bytesLimited.capture.input);
  bytesLimited.originInput.evidence.forEach(row => { row.excerpt = (row.excerpt + "x".repeat(3000)).slice(0, 3000); });
  bytesLimited.capture.candidates = [bytesLimited.capture.selected[0], passage("large", "漢".repeat(1500)), passage("small", "Fits within the remaining byte budget.")];
  bytesLimited.capture.trace.search[0].passageIds = bytesLimited.capture.candidates.map(row => row.passageId);
  const packed = await packEvidence(bytesLimited, unused);
  assert.deepEqual(packed.appended.map(row => row.sourceId), ["small"]);
  assert.ok(packed.trace.excerptUtf8Bytes <= 192000);
  assert.equal(packed.trace.excerptUtf8Bytes, 189038);
  assert.equal(sha256(JSON.stringify(packed)), baseline.bytesLimited);
});

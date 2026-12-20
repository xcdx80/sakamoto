import assert from "node:assert/strict";
import test from "node:test";
import { runLibraryAnswer, libraryAnswerPrompts } from "../lib/library-answer-engine";

const input = { question: "What color and size?", evidence: [
  { id: "E1", sourceId: "note", title: "Note", excerpt: "The box is blue and small." },
] };
const draft = () => ({ facets: [
  { id: "f1", questionSpan: "What color", text: "State the color", status: "answered", claimIds: ["c1"] },
  { id: "f2", questionSpan: "size", text: "State the size", status: "answered", claimIds: ["c2"] },
], claims: [
  { id: "c1", text: "The box is blue.", citations: [{ spanId: "P1S1" }] },
  { id: "c2", text: "The box is small.", citations: [{ spanId: "P1S1" }] },
], checks: [] as unknown[] });
const verified = () => ({ ...draft(), checks: draft().claims.map(c => ({ claimId: c.id, supported: true, clearlyWorded: true, scope: "supported" })) });

test("both stages preserve the saved span and release two claims with exact citations", async () => {
  const calls: unknown[] = [];
  const result = await runLibraryAnswer(input, async (_policy, stage, payload) => {
    calls.push({ stage, payload: structuredClone(payload) });
    return stage === "synthesis" ? draft() : verified();
  }, 0, () => 0, 60_000);

  // Captured from the original reader with this synthetic two-claim fixture.
  const quote = "The box is blue and small.";
  const span = { id: "P1S1", text: quote, startCodeUnit: 0, endCodeUnit: 26 };
  const request = {
    question: "What color and size?",
    evidence: [{ id: "E1", sourceId: "note", title: "Note", spans: [span] }],
  };
  assert.deepEqual(calls, [
    { stage: "synthesis", payload: request },
    { stage: "verification", payload: { ...request, draft: draft(), draftCitationDiagnostics: [] } },
  ]);

  const claims = [
    { id: "c1", text: "The box is blue.", citations: [{ evidenceId: "E1", quote }] },
    { id: "c2", text: "The box is small.", citations: [{ evidenceId: "E1", quote }] },
  ];
  const proposal = { ...draft(), claims };
  const assessment = { ...verified(), claims };
  const citation = {
    spanId: "S_7ca0ee8f1cc097b049fa032e", spanAlias: "P1S1",
    evidenceId: "E1", sourceId: "note", title: "Note", quote,
    offsetScope: "evidence_excerpt", offsetUnit: "utf16_code_unit",
    startCodeUnit: 0, endCodeUnit: 26,
  };
  assert.deepEqual(result, {
    draft: proposal,
    release: {
      status: "complete",
      claims: [
        { id: "c1", text: "The box is blue.", citations: ["E1"] },
        { id: "c2", text: "The box is small.", citations: ["E1"] },
      ],
      gaps: [],
      answer: "The box is blue\\. [E1]\n\nThe box is small\\. [E1]",
      failureStage: null, synthesisMs: 0, verificationMs: 0, deadlineMs: 60_000,
      verification: { raw: assessment, assessment },
      diagnostics: {
        rawDraft: proposal, rawVerification: assessment,
        discardedClaims: [], quoteWhitespaceRepairs: [], error: null,
        facetMetadataBindingV2: {
          status: "unchanged",
          frozenFacetMetadata: [
            { id: "f1", questionSpan: "What color", text: "State the color" },
            { id: "f2", questionSpan: "size", text: "State the size" },
          ],
          rawVerification: assessment, restorations: [], additionalFacetIds: [], error: null,
        },
        rawSpanDraft: draft(), rawSpanVerification: verified(), spanCitationDiagnostics: [],
      },
      citationSpans: [{ ...citation, claimId: "c1" }, { ...citation, claimId: "c2" }],
    },
  });
  assert.ok(libraryAnswerPrompts().verification.includes('"facetIds"'));
});

test("unknown citations withhold their claim without borrowing a different source", async () => {
  const decision = verified(); decision.claims[1].citations = [{ spanId: "P99S1" }];
  const result = await runLibraryAnswer(input, async (_p, stage) => stage === "synthesis" ? draft() : decision, 0, () => 0, 60_000);
  assert.equal(result.release.status, "supported_partial");
  assert.deepEqual(result.release.claims.map(c => c.id), ["c1"]);
});

test("ambiguous verification claim identities reject the response", async () => {
  const decision = verified(); decision.checks[1].claimId = "c1";
  const result = await runLibraryAnswer(input, async (_p, stage) => stage === "synthesis" ? draft() : decision, 0, () => 0, 60_000);
  assert.equal(result.release.status, "error"); assert.deepEqual(result.release.claims, []);
});

test("a revised claim cannot inherit a discarded question link from its draft", async () => {
  const decision = verified(); decision.claims[1].text = "The box is rectangular.";
  decision.facets[1].status = "unverified"; decision.facets[1].claimIds = [];
  Object.assign(decision.checks[1], { facetIds: ["f2"] });
  const result = await runLibraryAnswer(input, async (_p, stage) => stage === "synthesis" ? draft() : decision, 0, () => 0, 60_000);
  assert.deepEqual(result.release.claims.map(c => c.id), ["c1"]);
});

test("a supported unchanged claim retains its question link without declaring the whole facet answered", async () => {
  const decision = verified();
  decision.facets[1].status = "unverified";
  decision.facets[1].claimIds = [];
  Object.assign(decision.checks[1], { facetIds: ["f2"] });
  const result = await runLibraryAnswer(input, async (_p, stage) => stage === "synthesis" ? draft() : decision, 0, () => 0, 60_000);
  assert.equal(result.release.status, "supported_partial");
  assert.deepEqual(result.release.claims.map(c => c.id), ["c1", "c2"]);
  assert.deepEqual(result.release.gaps, ["State the size"]);
  assert.equal(result.release.citationSpans.length, 2);
});

test("support alone cannot restore a link that verification removed", async () => {
  const decision = verified();
  decision.facets[1].status = "unverified";
  decision.facets[1].claimIds = [];
  const result = await runLibraryAnswer(input, async (_p, stage) => stage === "synthesis" ? draft() : decision, 0, () => 0, 60_000);
  assert.deepEqual(result.release.claims.map(c => c.id), ["c1"]);
});

test("malformed verification metadata with an unambiguous claim ID withholds only that claim", async () => {
  const decision = verified();
  Object.assign(decision.checks[1], { supported: "yes" });
  const result = await runLibraryAnswer(input, async (_p, stage) => stage === "synthesis" ? draft() : decision, 0, () => 0, 60_000);
  assert.equal(result.release.status, "supported_partial");
  assert.deepEqual(result.release.claims.map(c => c.id), ["c1"]);
  assert.deepEqual(result.release.gaps, ["State the size"]);
});

test("an unknown verification facet withholds only its identified claim", async () => {
  const decision = verified();
  Object.assign(decision.checks[1], { facetIds: ["missing"] });
  const result = await runLibraryAnswer(input, async (_p, stage) => stage === "synthesis" ? draft() : decision, 0, () => 0, 60_000);
  assert.equal(result.release.status, "supported_partial");
  assert.deepEqual(result.release.claims.map(c => c.id), ["c1"]);
  assert.deepEqual(result.release.gaps, ["State the size"]);
});

test("verification cannot drop the only span for a retained phrase and release the whole claim", async () => {
  const excerpt = "The box is small and blue. " + "Padding ".repeat(71) + "The finish is cobalt enamel.";
  const question = { ...input, evidence: [{ ...input.evidence[0], excerpt }] };
  const proposal = draft();
  proposal.claims[0].text = "The blue box has a cobalt enamel finish.";
  proposal.claims[0].citations.push({ spanId: "P1S2" });
  const decision = verified();
  decision.claims[0].text = "The box is blue with a cobalt enamel finish.";
  const { release } = await runLibraryAnswer(question, async (_policy, stage) =>
    stage === "synthesis" ? proposal : decision);
  assert.equal(release.status, "supported_partial");
  assert.deepEqual(release.claims.map(claim => claim.id), ["c2"]);
  assert.deepEqual(release.gaps, ["State the color"]);
  assert.deepEqual(release.citationSpans.map(span => span.claimId), ["c2"]);
});

test("dropping a whole passage can remove the only support for part of a claim", async () => {
  const question = { ...input, evidence: [
    input.evidence[0],
    { ...input.evidence[0], id: "E2", excerpt: "The finish is cobalt enamel." },
  ] };
  const proposal = draft(), decision = verified();
  proposal.claims[0].text = decision.claims[0].text = "The blue box has a cobalt enamel finish.";
  proposal.claims[0].citations.push({ spanId: "P2S1" });
  const { release } = await runLibraryAnswer(question, async (_policy, stage) =>
    stage === "synthesis" ? proposal : decision);
  assert.equal(release.status, "supported_partial");
  assert.deepEqual(release.claims.map(claim => claim.id), ["c2"]);
});

test("a supporting passage about enamel alone cannot establish that the enamel is cobalt", async () => {
  const question = { ...input, evidence: [
    { ...input.evidence[0], excerpt: "The small blue box has an enamel finish." },
    { ...input.evidence[0], id: "E2", excerpt: "The finish is cobalt enamel." },
  ] };
  const proposal = draft(), decision = verified();
  proposal.claims[0].text = decision.claims[0].text = "The blue box has a cobalt enamel finish.";
  proposal.claims[0].citations.push({ spanId: "P2S1" });
  const { release } = await runLibraryAnswer(question, async (_policy, stage) =>
    stage === "synthesis" ? proposal : decision);
  assert.equal(release.status, "supported_partial");
  assert.deepEqual(release.claims.map(claim => claim.id), ["c2"]);
});

test("a retained span can express the same detail in a different word order", async () => {
  const excerpt = "A small blue box with enamel made from cobalt. " + "Padding ".repeat(68) + "The finish is cobalt enamel.";
  const question = { ...input, evidence: [{ ...input.evidence[0], excerpt }] };
  const proposal = draft(), decision = verified();
  proposal.claims[0].text = decision.claims[0].text = "The blue box has a cobalt enamel finish.";
  proposal.claims[0].citations.push({ spanId: "P1S2" });
  const { release } = await runLibraryAnswer(question, async (_policy, stage) =>
    stage === "synthesis" ? proposal : decision);
  assert.equal(release.status, "complete");
  assert.deepEqual(release.claims[0].citations, ["E1"]);
});

test("verification can replace an inaccurate draft attribution with a different supporting source", async () => {
  const question = { ...input, evidence: [
    { ...input.evidence[0], excerpt: "The blue box has a cobalt enamel finish." },
    { id: "E2", sourceId: "exam", title: "Exam", excerpt: "A blue box with enamel made from cobalt." },
  ] };
  const proposal = draft(), decision = verified();
  proposal.claims[0].text = decision.claims[0].text = "The blue box has a cobalt enamel finish.";
  decision.claims[0].citations = [{ spanId: "P2S1" }];
  const { release } = await runLibraryAnswer(question, async (_policy, stage) =>
    stage === "synthesis" ? proposal : decision);
  assert.deepEqual(release.claims.find(claim => claim.id === "c1")?.citations, ["E2"]);
});

test("a retained source title can identify the author of an observation without repeating its name in the excerpt", async () => {
  const question = { ...input, evidence: [
    { ...input.evidence[0], title: "Workshop / Color-Guide" },
    { id: "E2", sourceId: "index", title: "Index", excerpt: "See the Color Guide." },
  ] };
  const proposal = draft(), decision = verified();
  proposal.claims[0].text = decision.claims[0].text = "The Color Guide says the box is blue.";
  proposal.claims[0].citations.push({ spanId: "P2S1" });
  const { release } = await runLibraryAnswer(question, async (_policy, stage) =>
    stage === "synthesis" ? proposal : decision);
  assert.equal(release.status, "complete");
  assert.deepEqual(release.claims[0].citations, ["E1"]);
});

test("verification can retain joint support from complementary passages that paraphrase an omitted summary", async () => {
  const question = { ...input, evidence: [
    input.evidence[0],
    { id: "E2", sourceId: "exam", title: "Exam", excerpt: "The finish is enamel colored by cobalt." },
    { id: "E3", sourceId: "index", title: "Index", excerpt: "The surface coating gives the box its color." },
  ] };
  const proposal = draft(), decision = verified();
  proposal.claims[0].text = decision.claims[0].text = "The surface coating gives the box its blue color.";
  proposal.claims[0].citations.push({ spanId: "P2S1" }, { spanId: "P3S1" });
  decision.claims[0].citations.push({ spanId: "P2S1" });
  const { release } = await runLibraryAnswer(question, async (_policy, stage) =>
    stage === "synthesis" ? proposal : decision);
  assert.equal(release.status, "complete");
  assert.deepEqual(release.claims[0].citations, ["E1", "E2"]);
});

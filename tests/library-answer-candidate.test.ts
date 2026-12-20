import assert from "node:assert/strict";
import { before, after, beforeEach, test } from "node:test";
import { pool, setupPostgres } from "./postgres";
import { makeToken } from "../lib/agent";
import { createToken, shelveForUser } from "../lib/db";
import { POST as ask } from "../app/api/library-answer/route";
import { libraryAnswerPrompts } from "../lib/library-answer-engine";
import type { AnswerCitation } from "../lib/library-answer";
import type { AnswerScope } from "../lib/answer-evidence";

type SourceScope = AnswerScope["sources"][number];
type ProviderPassage = {
  sourceId: string;
  spans: { id: string; text: string }[];
  address: { page?: number };
  contentType: string;
  coverage?: { status: string };
};

const originalFetch = globalThis.fetch;
const owner = "candidate-reader";
let token = "";
before(async () => {
  await setupPostgres();
  const identity = makeToken(); token = identity.token;
  await createToken(owner, identity.id, identity.hash, "Candidate fixture");
  process.env.OPENAI_API_KEY = "fixture-openai";
  delete process.env.GOOGLE_API_KEY; delete process.env.TYPESAFE_API_KEY;
  process.env.DATABASE_URL = "fixture-only-no-network";
});
beforeEach(() => { delete process.env.INVIEW_VERIFIED_LIBRARY_ANSWERS; globalThis.fetch = async () => { throw new Error("No provider is expected before fixture setup"); }; });
after(async () => { globalThis.fetch = originalFetch; delete process.env.INVIEW_VERIFIED_LIBRARY_ANSWERS; await pool.end(); });
const request = (body: unknown) => new Request("http://localhost/api/library-answer", { method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: JSON.stringify(body) });
function stream(value: unknown) {
  return new Response([
    { choices: [{ delta: { content: JSON.stringify(value) }, finish_reason: null }] },
    { choices: [{ delta: {}, finish_reason: "stop" }] },
    { choices: [], usage: { prompt_tokens: 1000, completion_tokens: 100 } },
  ].map(frame => "data: " + JSON.stringify(frame) + "\n\n").join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
}
async function save(id: string, text: string, extra: Record<string, unknown> = {}, sourceOwner = owner) {
  await shelveForUser(sourceOwner, { id, title: id, contentType: "document", topic: "science", tags: ["fixture"], ...extra },
    { id, title: id, contentType: "document", blocks: [{ id: "body", type: "p", runs: [{ text }] }] });
}
async function saveBeyondPassageLimit(id: string) {
  await shelveForUser(owner, { id, title: id, contentType: "document" }, {
    id, title: id, contentType: "document",
    blocks: Array.from({ length: 65 }, (_, index) => ({
      id: "block-" + index, type: "p", runs: [{ text: "The saved note says blue. Record " + index + "." }],
    })),
  });
}
function responseFor(question: string, text = "The saved note says blue.") {
  return { facets: [{ id: "f1", questionSpan: question, text: "Summarize the selected note.", status: "answered", claimIds: ["c1"] }],
    claims: [{ id: "c1", text, citations: [{ spanId: "P1S1" }] }], checks: [] };
}

test("the opt-in HTTP candidate summarizes an owned selected source without lexical overlap through two guarded shared-core stages", async () => {
  process.env.INVIEW_VERIFIED_LIBRARY_ANSWERS = "1";
  await save("selected-summary", "The saved note says blue.");
  await save("unselected-summary", "A private distraction says orange.");
  const query = "Summarize this document."; let calls = 0;
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), "https://api.openai.com/v1/chat/completions");
    const body = JSON.parse(String(init?.body)); calls++;
    assert.equal(body.messages[0].content, calls === 1 ? libraryAnswerPrompts().synthesis : libraryAnswerPrompts().verification);
    const input = JSON.parse(body.messages[1].content);
    assert.deepEqual(input.attachedSources, [{ sourceId: "selected-summary", title: "selected-summary" }]);
    assert.deepEqual(input.evidence.map((item: ProviderPassage) => item.sourceId), ["selected-summary"]);
    assert.doesNotMatch(JSON.stringify(input), /orange/);
    assert.equal(body.tools, undefined); assert.equal(body.max_completion_tokens, 4096);
    const value = responseFor(query);
    return stream(calls === 1 ? value : { ...value, checks: [{ claimId: "c1", supported: true, clearlyWorded: true, scope: "supported" }] });
  };
  const response = await ask(request({ query, selectedSourceIds: ["selected-summary"], semantic: false }));
  assert.equal(response.status, 200); const answer = await response.json();
  assert.equal(calls, 2); assert.deepEqual(answer.claims, [{ id: "c1", text: "The saved note says blue.", citationIds: ["E1"] }]);
  assert.deepEqual(answer.citations.map((item: AnswerCitation) => item.itemId), ["selected-summary"]);
  assert.equal(answer.scope.kind, "selected"); assert.equal(answer.scope.sources[0].includedPassages, 1);
  assert.equal(answer.scope.sources[0].semanticIndexReady, false); assert.deepEqual(answer.scope.completeSavedTextSourceIds, []);
  const span = answer.verification.citationSpans[0], citation = answer.citations.find((item: AnswerCitation) => item.id === span.evidenceId);
  assert.equal(span.claimId, answer.claims[0].id); assert.equal(span.sourceId, citation.itemId);
  assert.equal(span.quote, citation.excerpt.slice(span.startCodeUnit, span.endCodeUnit));
  const attempts = (await pool.query("select status,model from paid_attempts where owner_id=$1 and operation_id like 'library-answer:%'", [owner])).rows;
  assert.equal(attempts.length, 2); assert.ok(attempts.every(row => row.status === "settled" && row.model === "gpt-6-luna"));
});

test("the default library answer remains its existing single-stage baseline and callers cannot select a runtime", async () => {
  await save("baseline-only", "Baseline quasar measurement uses a ruler."); let calls = 0;
  globalThis.fetch = async (_url, init) => {
    calls++; const body = JSON.parse(String(init?.body)); assert.equal(body.response_format.json_schema.strict, true);
    return stream({ status: "answered", claims: [{ text: "Use the saved ruler measurement.", citations: ["E1"] }], gaps: [] });
  };
  const answer = await (await ask(request({ query: "Baseline quasar", semantic: false }))).json();
  assert.equal(answer.status, "answered"); assert.equal(calls, 1); assert.equal(answer.verification, undefined);
  const rejected = await ask(request({ query: "Baseline quasar", semantic: false, runtime: "verified" }));
  assert.equal(rejected.status, 400); assert.equal(calls, 1);
});

test("selected scope rejects malformed, unavailable, other-owner and filtered-out sources before provider dispatch", async () => {
  process.env.INVIEW_VERIFIED_LIBRARY_ANSWERS = "1";
  await save("private-selection", "Private other-account material.", {}, "other-candidate-owner");
  await save("filtered-selection", "Saved material outside these tags.", { tags: ["different"] });
  let calls = 0; globalThis.fetch = async () => { calls++; throw Error("No provider work is permitted"); };
  for (const selectedSourceIds of [[], [""], ["a", "a"], Array.from({ length: 21 }, (_, index) => "id-" + index), ["a".repeat(201)], [4], ["has\0nul"]]) {
    const response = await ask(request({ query: "Summarize.", selectedSourceIds })); assert.equal(response.status, 400);
  }
  for (const options of [{ selectedSourceIds: ["private-selection"] }, { selectedSourceIds: ["not-found"] },
    { selectedSourceIds: ["filtered-selection"], tags: ["fixture"] }]) {
    const answer = await (await ask(request({ query: "Summarize.", ...options }))).json();
    assert.equal(answer.status, "no_evidence"); assert.deepEqual(answer.claims, []); assert.deepEqual(answer.citations, []);
    assert.doesNotMatch(JSON.stringify(answer), /Private other-account material/);
  }
  assert.equal(calls, 0);
});

test("HTTP and MCP share the candidate selected-source contract and expose its selection schema", async () => {
  process.env.INVIEW_VERIFIED_LIBRARY_ANSWERS = "1"; await save("mcp-selection", "The saved note says blue.");
  const query = "Summarize the attached file."; let calls = 0;
  globalThis.fetch = async (_url, init) => {
    calls++; const body = JSON.parse(String(init?.body)), value = responseFor(query);
    assert.equal(body.messages[0].content, calls % 2 ? libraryAnswerPrompts().synthesis : libraryAnswerPrompts().verification);
    return stream(calls % 2 ? value : { ...value, checks: [{ claimId: "c1", supported: true, clearlyWorded: true, scope: "supported" }] });
  };
  const options = { query, selectedSourceIds: ["mcp-selection"], semantic: false };
  const web = await (await ask(request(options))).json(); const { handle } = await import("../lib/mcp");
  const rpc = async (method: string, params?: unknown) => (await handle(new Request("http://localhost/mcp", { method: "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 20, method, params }) }))).json();
  const answer = await rpc("tools/call", { name: "ask_library", arguments: options });
  assert.deepEqual(answer.result.structuredContent, web); assert.equal(calls, 4);
  const listing = await rpc("tools/list"); const schema = listing.result.tools.find((tool: { name: string }) => tool.name === "ask_library").inputSchema.properties.selectedSourceIds;
  assert.equal(schema.minItems, 1); assert.equal(schema.maxItems, 20); assert.equal(schema.uniqueItems, true);
});

test("a changed selected source whose oversized legacy passage was omitted still invalidates the completed answer", async () => {
  process.env.INVIEW_VERIFIED_LIBRARY_ANSWERS = "1";
  await saveBeyondPassageLimit("many-selected");
  await save("omitted-selected", "Another selected saved note.");
  await pool.query("update saved_passages set text=$3 where user_id=$1 and source_id=$2", [owner, "omitted-selected", "x".repeat(3001)]);
  const query = "Summarize the selected documents."; let calls = 0;
  globalThis.fetch = async (_url, init) => {
    calls++; const input = JSON.parse(JSON.parse(String(init?.body)).messages[1].content); assert.equal(input.evidence.length, 64);
    assert.ok(input.evidence.every((item: ProviderPassage) => item.sourceId === "many-selected")); assert.equal(input.completeSavedTextSourceIds, undefined);
    const value = responseFor(query);
    if (calls === 2) await pool.query("update articles set deleted=true where user_id=$1 and id=$2", [owner, "omitted-selected"]);
    return stream(calls === 1 ? value : { ...value, checks: [{ claimId: "c1", supported: true, clearlyWorded: true, scope: "supported" }] });
  };
  const answer = await (await ask(request({ query, selectedSourceIds: ["many-selected", "omitted-selected"], semantic: false }))).json();
  assert.equal(calls, 2); assert.equal(answer.status, "stale"); assert.deepEqual(answer.claims, []); assert.deepEqual(answer.citations, []);
});

test("library-wide candidate retrieval keeps its existing twelve-passage context and reports no whole-library completeness", async () => {
  process.env.INVIEW_VERIFIED_LIBRARY_ANSWERS = "1";
  for (let index = 0; index < 15; index++) await save("wide-" + index, "WidelyUniqueMetric says blue, record " + index + ".");
  const query = "WidelyUniqueMetric"; let calls = 0;
  globalThis.fetch = async (_url, init) => {
    calls++; const input = JSON.parse(JSON.parse(String(init?.body)).messages[1].content);
    assert.equal(input.evidence.length, 12); assert.equal(input.attachedSources, undefined); assert.equal(input.completeSavedTextSourceIds, undefined);
    const value = responseFor(query, "The saved metric says blue.");
    return stream(calls === 1 ? value : { ...value, checks: [{ claimId: "c1", supported: true, clearlyWorded: true, scope: "supported" }] });
  };
  const answer = await (await ask(request({ query, semantic: false }))).json();
  assert.equal(answer.status, "answered"); assert.equal(answer.matches.length, 12); assert.equal(answer.scope.kind, "library");
  assert.deepEqual(answer.scope.completeSavedTextSourceIds, []); assert.ok(answer.scope.sources.every((source: SourceScope) => source.availablePassages === null && !source.completeSavedPassages));
  assert.match(answer.notice, /may not include every relevant passage/);
});

test("bounded selected contexts disclose omitted passages and cannot claim complete saved-text coverage", async () => {
  process.env.INVIEW_VERIFIED_LIBRARY_ANSWERS = "1";
  const id = "verified-selected-bound";
  await saveBeyondPassageLimit(id);
  const query = "Summarize every saved paragraph."; let calls = 0;
  globalThis.fetch = async (_url, init) => {
    calls++; const input = JSON.parse(JSON.parse(String(init?.body)).messages[1].content);
    assert.equal(input.evidence.length, 64); assert.equal(input.completeSavedTextSourceIds, undefined);
    assert.ok(input.evidence.every((passage: ProviderPassage) => passage.spans.map((span: { text: string }) => span.text).join("").length <= 3000));
    assert.ok(Buffer.byteLength(input.evidence.flatMap((passage: ProviderPassage) => passage.spans.map((span: { text: string }) => span.text)).join("")) <= 192000);
    const value = responseFor(query);
    return stream(calls === 1 ? value : { ...value, checks: [{ claimId: "c1", supported: true, clearlyWorded: true, scope: "supported" }] });
  };
  const answer = await (await ask(request({ query, selectedSourceIds: [id], semantic: false }))).json();
  assert.equal(answer.status, "partial"); assert.equal(answer.scope.sources[0].availablePassages, 65);
  assert.equal(answer.scope.sources[0].includedPassages, 64); assert.equal(answer.scope.sources[0].omittedPassages, 1);
  assert.equal(answer.scope.sources[0].completeSavedPassages, false); assert.deepEqual(answer.scope.completeSavedTextSourceIds, []);
  assert.match(answer.gaps.join(" "), /omitted/);
});

test("candidate budget pauses and an already canceled selected request never dispatch either stage", async () => {
  process.env.INVIEW_VERIFIED_LIBRARY_ANSWERS = "1"; await save("paused-selected", "The saved note says blue.");
  let calls = 0; globalThis.fetch = async () => { calls++; throw Error("No paid provider work is allowed"); };
  try {
    await pool.query(`insert into paid_budget(id,cap_micros,halted) values(true,10000000,true)
      on conflict(id) do update set halted=true`);
    const paused = await (await ask(request({ query: "Summarize.", selectedSourceIds: ["paused-selected"], semantic: false }))).json();
    assert.equal(paused.status, "paused"); assert.deepEqual(paused.claims, []); assert.equal(calls, 0);
  } finally { await pool.query("update paid_budget set halted=false where id=true"); }
  const controller = new AbortController(); controller.abort();
  const canceled = await (await ask(new Request(request({ query: "Summarize.", selectedSourceIds: ["paused-selected"], semantic: false }), { signal: controller.signal }))).json();
  assert.equal(canceled.status, "failed"); assert.deepEqual(canceled.claims, []); assert.equal(calls, 0);
});

test("a verification provider rejection preserves the first generation attempt and never falls back to the baseline", async () => {
  process.env.INVIEW_VERIFIED_LIBRARY_ANSWERS = "1"; await save("failed-verification", "The saved note says blue.");
  const query = "Summarize this saved note."; let calls = 0;
  globalThis.fetch = async () => ++calls === 1 ? stream(responseFor(query)) : new Response(null, { status: 401 });
  const answer = await (await ask(request({ query, selectedSourceIds: ["failed-verification"], semantic: false }))).json();
  assert.equal(answer.status, "failed"); assert.equal(calls, 2); assert.deepEqual(answer.claims, []); assert.deepEqual(answer.citations, []);
  assert.equal(answer.matches[0].itemId, "failed-verification");
  const rows = (await pool.query("select status from paid_attempts where owner_id=$1 and operation_id like 'library-answer:%' order by created_at desc limit 2", [owner])).rows;
  assert.deepEqual(rows.map(row => row.status).sort(), ["released", "settled"]);
});

test("a bounded selected answer represents both long sources instead of letting the first selection consume the entire context", async () => {
  process.env.INVIEW_VERIFIED_LIBRARY_ANSWERS = "1";
  for (const id of ["round-robin-a", "round-robin-b"]) await shelveForUser(owner, { id, title: id, contentType: "document" }, { id, title: id, contentType: "document",
    blocks: Array.from({ length: 40 }, (_, index) => ({ id: "block-" + index, type: "p", runs: [{ text: "The saved note says blue. " + id + " record " + index + "." }] })) });
  const query = "Summarize both selected documents."; let calls = 0;
  globalThis.fetch = async (_url, init) => {
    calls++; const input = JSON.parse(JSON.parse(String(init?.body)).messages[1].content);
    assert.equal(input.evidence.length, 64);
    assert.equal(input.evidence.filter((passage: ProviderPassage) => passage.sourceId === "round-robin-a").length, 32);
    assert.equal(input.evidence.filter((passage: ProviderPassage) => passage.sourceId === "round-robin-b").length, 32);
    const value = responseFor(query);
    return stream(calls === 1 ? value : { ...value, checks: [{ claimId: "c1", supported: true, clearlyWorded: true, scope: "supported" }] });
  };
  const answer = await (await ask(request({ query, selectedSourceIds: ["round-robin-a", "round-robin-b"], semantic: false }))).json();
  assert.equal(answer.status, "partial"); assert.equal(calls, 2);
  assert.deepEqual(answer.scope.sources.map((source: SourceScope) => source.includedPassages), [32, 32]);
  assert.deepEqual(answer.scope.sources.map((source: SourceScope) => source.omittedPassages), [8, 8]);
  assert.deepEqual(answer.scope.completeSavedTextSourceIds, []);
});

test("page-address permutations change both HTTP candidate stages and select the answer from the requested saved PDF page", async () => {
  process.env.INVIEW_VERIFIED_LIBRARY_ANSWERS = "1";
  const id = "pdf-page-permutation", query = "Which colour appears on page 3?";
  const wires: { stage: string; evidence: ProviderPassage[] }[] = [];
  for (const swap of [false, true]) {
    await shelveForUser(owner, { id, title: "Saved colour PDF", contentType: "document" }, {
      id, title: "Saved colour PDF", contentType: "document",
      pdfSource: { extractor: "liteparse-text-2.15.1", status: "partial", totalPages: 5, parsedPages: [3, 4], missingPages: [1, 2, 5] },
      blocks: [{ id: "blue", type: "p", page: swap ? 4 : 3, runs: [{ text: "The colour is blue." }] },
        { id: "red", type: "p", page: swap ? 3 : 4, runs: [{ text: "The colour is red." }] }],
    });
    let calls = 0;
    globalThis.fetch = async (_url, init) => {
      calls++; const body = JSON.parse(String(init?.body)), input = JSON.parse(body.messages[1].content);
      wires.push({ stage: calls === 1 ? "synthesis" : "verification", evidence: structuredClone(input.evidence) });
      assert.deepEqual(input.evidence.map((passage: ProviderPassage) => passage.address.page), swap ? [4, 3] : [3, 4]);
      assert.ok(input.evidence.every((passage: ProviderPassage) => passage.contentType === "document" && passage.coverage?.status === "partial"));
      assert.deepEqual(input.evidence[0].coverage.missingPages, [1, 2, 5]);
      const page = input.evidence.find((passage: ProviderPassage) => passage.address.page === 3);
      const value = { facets: [{ id: "f1", questionSpan: query, text: "Identify the colour on saved page 3.", status: "answered", claimIds: ["c1"] }],
        claims: [{ id: "c1", text: page.spans[0].text, citations: [{ spanId: page.spans[0].id }] }], checks: [] };
      return stream(calls === 1 ? value : { ...value, checks: [{ claimId: "c1", supported: true, clearlyWorded: true, scope: "supported" }] });
    };
    const answer = await (await ask(request({ query, selectedSourceIds: [id], semantic: false }))).json();
    assert.equal(answer.status, "answered"); assert.equal(calls, 2);
    assert.equal(answer.claims[0].text, swap ? "The colour is red." : "The colour is blue.");
    assert.equal(answer.citations[0].address.page, 3); assert.equal(answer.citations[0].coverage.status, "partial");
    const span = answer.verification.citationSpans[0]; assert.equal(span.claimId, answer.claims[0].id);
    assert.equal(span.quote, answer.citations[0].excerpt.slice(span.startCodeUnit, span.endCodeUnit));
  }
  assert.deepEqual(wires.map(wire => wire.stage), ["synthesis", "verification", "synthesis", "verification"]);
  assert.notDeepEqual(wires[0].evidence, wires[2].evidence); assert.notDeepEqual(wires[1].evidence, wires[3].evidence);
  assert.deepEqual(wires[0].evidence.map(passage => passage.spans), wires[2].evidence.map(passage => passage.spans));
});

test("both candidate provider stages retain saved post addresses and agent-reported incomplete coverage", async () => {
  process.env.INVIEW_VERIFIED_LIBRARY_ANSWERS = "1";
  const id = "post-metadata", postId = "998877665544", text = "The saved note says blue.", query = "Summarize this saved post.";
  const coverage = { status: "unknown", verification: "agent_reported", reason: "The supplied post may have missing context." };
  await shelveForUser(owner, { id, title: "Saved post", author: "Saved author", contentType: "post" }, {
    id, title: "Saved post", author: "Saved author", contentType: "post", sourceUrl: "https://x.com/saved/status/" + postId,
    post: { postId, fullText: text, author: { name: "Saved author", handle: "saved" }, completeness: coverage },
    blocks: [{ id: "post-body", type: "p", runs: [{ text }] }],
  });
  let calls = 0;
  globalThis.fetch = async (_url, init) => {
    calls++; const input = JSON.parse(JSON.parse(String(init?.body)).messages[1].content), passage = input.evidence[0];
    assert.equal(passage.id, "E1"); assert.equal(passage.sourceId, id); assert.equal(passage.contentType, "post");
    assert.equal(passage.address.postId, postId); assert.equal(passage.address.blockId, "post-body"); assert.equal(passage.address.wholePost, true);
    assert.deepEqual(passage.coverage, coverage); assert.equal(passage.spans.map((span: { text: string }) => span.text).join(""), text);
    const value = responseFor(query); return stream(calls === 1 ? value : { ...value, checks: [{ claimId: "c1", supported: true, clearlyWorded: true, scope: "supported" }] });
  };
  const answer = await (await ask(request({ query, selectedSourceIds: [id], semantic: false }))).json();
  assert.equal(calls, 2); assert.equal(answer.status, "answered"); assert.deepEqual(answer.citations[0].coverage, coverage);
  assert.equal(answer.citations[0].address.postId, postId);
});

test("adding application metadata never lets a model invent another saved source or citation address", async () => {
  process.env.INVIEW_VERIFIED_LIBRARY_ANSWERS = "1"; await save("metadata-guard", "The saved note says blue.");
  const query = "Summarize the saved note."; let calls = 0;
  globalThis.fetch = async (_url, init) => {
    calls++; const input = JSON.parse(JSON.parse(String(init?.body)).messages[1].content);
    assert.deepEqual(input.evidence.map((passage: ProviderPassage) => passage.sourceId), ["metadata-guard"]);
    assert.equal(input.evidence[0].address.blockId, "body");
    const value = responseFor(query); value.claims[0].citations = [{ spanId: "FORGED_OTHER_SOURCE" }];
    return stream(calls === 1 ? value : { ...value, checks: [{ claimId: "c1", supported: true, clearlyWorded: true, scope: "supported" }] });
  };
  const answer = await (await ask(request({ query, selectedSourceIds: ["metadata-guard"], semantic: false }))).json();
  assert.ok(answer.status === "failed" || answer.status === "insufficient"); assert.deepEqual(answer.claims, []); assert.deepEqual(answer.citations, []);
  assert.doesNotMatch(JSON.stringify(answer), /FORGED_OTHER_SOURCE/); assert.ok(calls <= 2);
});

test("flag-off selected answers visibly report partial coverage when the saved source exceeds the passage bound", async () => {
  const id = "baseline-selected-bound";
  await saveBeyondPassageLimit(id);
  let calls = 0;
  globalThis.fetch = async (_url, init) => {
    calls++; const body = JSON.parse(String(init?.body)), input = JSON.parse(body.messages[1].content);
    assert.equal(body.response_format.json_schema.strict, true); assert.equal(input.evidence.length, 64);
    assert.ok(input.evidence.every((passage: { title: string }) => passage.title === id));
    return stream({ status: "answered", claims: [{ text: "The saved note says blue.", citations: ["E1"] }], gaps: [] });
  };
  const answer = await (await ask(request({ query: "Summarize every saved paragraph.", selectedSourceIds: [id], semantic: false }))).json();
  assert.equal(calls, 1); assert.equal(answer.status, "partial"); assert.match(answer.gaps.join(" "), /selected saved passages were omitted/);
  assert.deepEqual(answer.claims, [{ text: "The saved note says blue.", citationIds: ["E1"] }]);
  assert.equal(answer.scope.sources[0].includedPassages, 64); assert.equal(answer.scope.sources[0].omittedPassages, 1);
  assert.ok(answer.citations.every((citation: AnswerCitation) => citation.itemId === id)); assert.equal(answer.verification, undefined);
});

test("flag-off selected answers visibly report a saved passage omitted by the legacy excerpt size bound", async () => {
  const id = "baseline-selected-legacy";
  await shelveForUser(owner, { id, title: id, contentType: "document" }, { id, title: id, contentType: "document",
    blocks: [{ id: "short", type: "p", runs: [{ text: "The saved note says blue." }] }, { id: "oversized", type: "p", runs: [{ text: "Legacy second paragraph." }] }] });
  await pool.query("update saved_passages set text=$3 where user_id=$1 and source_id=$2 and ordinal=1", [owner, id, "x".repeat(3001)]);
  let calls = 0;
  globalThis.fetch = async (_url, init) => {
    calls++; const input = JSON.parse(JSON.parse(String(init?.body)).messages[1].content);
    assert.equal(input.evidence.length, 1); assert.equal(input.evidence[0].title, id); assert.equal(input.evidence[0].excerpt, "The saved note says blue.");
    return stream({ status: "answered", claims: [{ text: "The saved note says blue.", citations: ["E1"] }], gaps: [] });
  };
  const answer = await (await ask(request({ query: "Summarize the selected source.", selectedSourceIds: [id], semantic: false }))).json();
  assert.equal(calls, 1); assert.equal(answer.status, "partial"); assert.match(answer.gaps.join(" "), /selected saved passages were omitted/);
  assert.equal(answer.scope.sources[0].includedPassages, 1); assert.equal(answer.scope.sources[0].omittedPassages, 1);
  assert.ok(answer.citations.every((citation: AnswerCitation) => citation.itemId === id)); assert.equal(answer.verification, undefined);
});

test("a selected long document can answer from a late passage while retaining exact addresses and coverage", async () => {
  const id = "observatory-notes";
  await shelveForUser(owner, { id, title: id, contentType: "document" }, {
    id, title: id, contentType: "document",
    blocks: Array.from({ length: 90 }, (_, i) => ({
      id: "block-" + i, type: "p", page: i + 1,
      runs: [{ text: i === 86 ? "The spectrometer temperature was 19 degrees." : "Observation " + i + " recorded." }],
    })),
  });
  globalThis.fetch = async (_url, init) => {
    const input = JSON.parse(JSON.parse(String(init?.body)).messages[1].content);
    const hit = input.evidence.find((item: { excerpt: string }) => item.excerpt.includes("spectrometer"));
    if (!hit) return stream({ status: "insufficient", claims: [], gaps: ["Missing temperature."] });
    return stream({ status: "answered", claims: [{ text: "19 degrees.", citations: [hit.id] }], gaps: [] });
  };
  const answer = await (await ask(request({
    query: "What was the spectrometer temperature?", selectedSourceIds: [id], semantic: false,
  }))).json();
  assert.equal(answer.status, "partial");
  assert.equal(answer.citations[0].address.page, 87);
  assert.equal(answer.citations[0].address.blockId, "block-86");
  assert.equal(answer.matches.length, 64);
  assert.equal(answer.scope.sources[0].omittedPassages, 26);
});

test("an explicit page address outranks repeated wording on earlier pages of a selected document", async () => {
  const id = "field-atlas";
  await shelveForUser(owner, { id, title: id, contentType: "document" }, {
    id, title: id, contentType: "document",
    blocks: Array.from({ length: 80 }, (_, i) => ({
      id: "page-" + i, type: "p", page: i + 1,
      runs: [{ text: i === 74 ? "The label reads indigo." : "Atlas colour key." }],
    })),
  });
  globalThis.fetch = async (_url, init) => {
    const input = JSON.parse(JSON.parse(String(init?.body)).messages[1].content);
    const page = input.evidence.find((item: { address: { page: number } }) => item.address.page === 75);
    if (!page) return stream({ status: "insufficient", claims: [], gaps: ["Missing page."] });
    return stream({ status: "answered", claims: [{ text: "Indigo.", citations: [page.id] }], gaps: [] });
  };
  const answer = await (await ask(request({
    query: "What colour is on page 75?", selectedSourceIds: [id], semantic: false,
  }))).json();
  assert.equal(answer.status, "partial");
  assert.equal(answer.citations[0].address.page, 75);
  assert.equal(answer.scope.sources[0].omittedPassages, 16);
});

test("both verification stages keep complete sentences together in long saved excerpts without changing offsets", async () => {
  process.env.INVIEW_VERIFIED_LIBRARY_ANSWERS = "1";
  const id = "long-excerpt", query = "What was measured?";
  const first = "🔭".repeat(265) + " End of setup.";
  const second = " The observers measured the strength of the optical signal at each wavelength.";
  await save(id, first + second);
  let calls = 0;
  globalThis.fetch = async (_url, init) => {
    const passage = JSON.parse(JSON.parse(String(init?.body)).messages[1].content).evidence[0];
    calls++;
    assert.deepEqual(passage.spans.map((span: { text: string }) => span.text), [first, second]);
    const value = responseFor(query, "The observers measured optical signal strength.");
    value.claims[0].citations = [{ spanId: "P1S2" }];
    return stream(calls === 1 ? value : { ...value, checks: [{ claimId: "c1", supported: true, clearlyWorded: true, scope: "supported" }] });
  };
  const answer = await (await ask(request({ query, selectedSourceIds: [id], semantic: false }))).json();
  assert.equal(answer.status, "answered");
  assert.equal(calls, 2);
  const [span] = answer.verification.citationSpans;
  assert.equal(span.quote, second);
  assert.equal(span.startCodeUnit, first.length);
  assert.equal(span.endCodeUnit, first.length + second.length);
});

"use client";
import { accountEpoch, accountScope } from "./account-scope";
import { isContentType } from "./article";
import { EMBEDDING_CONTRACT } from "./retrieval-contract";
import type { Evidence, EvidenceSearch, SearchOptions } from "./retrieval";

function validOriginalUrl(url: unknown) {
  return url == null || (typeof url === "string" && /^https?:\/\//i.test(url) && URL.canParse(url));
}

function validPages(pages: unknown) {
  return pages === undefined || (Array.isArray(pages) && pages.every(Number.isInteger));
}

function validCoverage(coverage: Evidence["coverage"]) {
  return coverage === undefined || (
    typeof coverage?.status === "string" &&
    (coverage.reason === undefined || typeof coverage.reason === "string") &&
    (coverage.verification === undefined || coverage.verification === "agent_reported") &&
    (coverage.totalPages === undefined || Number.isInteger(coverage.totalPages)) &&
    validPages(coverage.parsedPages) && validPages(coverage.missingPages)
  );
}

export function isSavedPassage(value: unknown): value is Evidence {
  if (!value || typeof value !== "object") return false;
  const { itemId, sourceRevision, title, author, originalUrl, contentType, excerpt, address,
    readUrl, coverage, score, lexical, semantic } = value as Partial<Evidence>;
  return typeof itemId === "string" && Number.isInteger(sourceRevision) &&
    typeof title === "string" && (author === undefined || typeof author === "string") &&
    isContentType(contentType) && typeof excerpt === "string" &&
    typeof address?.blockId === "string" && Number.isInteger(address.start) && Number.isInteger(address.end) &&
    address.offsetUnit === "unicode-code-point" && (address.wholePost === undefined || address.wholePost === true) &&
    (address.page === undefined || Number.isInteger(address.page)) &&
    (address.postId === undefined || typeof address.postId === "string") &&
    Number.isFinite(score) && typeof lexical === "boolean" && typeof semantic === "boolean" &&
    validCoverage(coverage) &&
    typeof readUrl === "string" && readUrl.startsWith("/read/") &&
    validOriginalUrl(originalUrl);
}

export function isSearchMetadata(value: unknown): value is Omit<EvidenceSearch, "results"> {
  if (!value || typeof value !== "object") return false;
  const { mode, semanticStatus, semanticError, coverage, contract } = value as Partial<EvidenceSearch>;
  return contract?.model === EMBEDDING_CONTRACT.model && contract.dimensions === EMBEDDING_CONTRACT.dimensions &&
    contract.promptVersion === EMBEDDING_CONTRACT.promptVersion && contract.chunkVersion === EMBEDDING_CONTRACT.chunkVersion &&
    (mode === "hybrid" || mode === "lexical") &&
    (semanticStatus === "available" || semanticStatus === "pending" || semanticStatus === "paused" || semanticStatus === "disabled") &&
    (semanticError === undefined || typeof semanticError === "string") &&
    (coverage === undefined || (Number.isInteger(coverage?.sources) && Number.isInteger(coverage?.indexedSources)));
}

export async function requestLibraryEvidence(
  endpoint: "library-search" | "library-answer",
  options: SearchOptions,
  signal?: AbortSignal,
): Promise<unknown> {
  const epoch = accountEpoch(), owner = accountScope();
  const search = endpoint === "library-search";
  if (!owner) throw new Error(search ? "Sign in to search saved passages." : "Sign in to ask your saved library.");
  signal?.throwIfAborted();
  const response = await fetch("/api/" + endpoint, {
    method: "POST",
    headers: { "content-type": "application/json", "X-Sakamoto-Owner": owner },
    body: JSON.stringify(options),
    signal,
    cache: "no-store",
  });
  const value: unknown = await response.json();
  signal?.throwIfAborted();
  if (accountEpoch() !== epoch || accountScope() !== owner) throw new Error("Account changed.");
  if (!response.ok) {
    if (value && typeof value === "object" && "error" in value && typeof value.error === "string")
      throw new Error(value.error);
    throw new Error(search ? "Search is unavailable." : "Library answers are unavailable.");
  }
  return value;
}

export async function findSavedPassages(
  options: SearchOptions,
  signal?: AbortSignal,
): Promise<EvidenceSearch> {
  const data = await requestLibraryEvidence("library-search", options, signal);
  if (!isSearchMetadata(data) || !("results" in data) || !Array.isArray(data.results))
    throw new Error("Invalid search response.");
  // Some imported PDFs carry a bare host and path. Keep the saved passage and omit the unusable external link.
  const results = data.results.map((item: unknown) =>
    item && typeof item === "object" && "originalUrl" in item && !validOriginalUrl(item.originalUrl)
      ? { ...item, originalUrl: undefined } : item);
  if (!results.every(isSavedPassage)) throw new Error("Invalid search response.");
  return { ...data, results };
}

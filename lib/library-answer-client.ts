"use client";
import type { AnswerCitation, AnswerOptions, LibraryAnswer } from "./library-answer";
import { isSavedPassage, isSearchMetadata, requestLibraryEvidence } from "./retrieval-client";

const statuses = new Set<string>([
  "answered", "partial", "insufficient", "no_evidence", "paused", "failed", "stale",
] satisfies LibraryAnswer["status"][]);

function isCitation(value: unknown): value is AnswerCitation {
  return isSavedPassage(value) && "id" in value && typeof value.id === "string" && !!value.id;
}

function samePages(a?: number[], b?: number[]) {
  return a === b || (Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((page, i) => page === b[i]));
}

function samePassage(a: AnswerCitation, b: AnswerCitation) {
  return a.itemId === b.itemId && a.sourceRevision === b.sourceRevision &&
    a.readUrl === b.readUrl && a.originalUrl === b.originalUrl && a.excerpt === b.excerpt &&
    a.title === b.title && a.author === b.author && a.contentType === b.contentType &&
    a.address.blockId === b.address.blockId && a.address.start === b.address.start &&
    a.address.end === b.address.end && a.address.page === b.address.page &&
    a.address.postId === b.address.postId && a.address.wholePost === b.address.wholePost &&
    a.coverage?.status === b.coverage?.status && a.coverage?.reason === b.coverage?.reason &&
    a.coverage?.verification === b.coverage?.verification && a.coverage?.totalPages === b.coverage?.totalPages &&
    samePages(a.coverage?.parsedPages, b.coverage?.parsedPages) && samePages(a.coverage?.missingPages, b.coverage?.missingPages);
}

function validResponse(value: unknown): value is LibraryAnswer {
  if (!value || typeof value !== "object") return false;
  const { status, claims, citations, matches, gaps, notice, retrieval } = value as Partial<LibraryAnswer>;
  if (
    !status || !statuses.has(status) || typeof notice !== "string" ||
    !isSearchMetadata(retrieval) || !Array.isArray(claims) ||
    !Array.isArray(gaps) || !gaps.every(gap => typeof gap === "string") ||
    !Array.isArray(citations) || !citations.every(isCitation) ||
    (matches !== undefined && (!Array.isArray(matches) || !matches.every(isCitation)))
  ) return false;

  // The source list and each inline reference must identify the same saved passage.
  const passages = matches ?? citations;
  const sources = new Map(passages.map(item => [item.id, item]));
  const cited = new Set(citations.map(item => item.id));
  if (sources.size !== passages.length || cited.size !== citations.length) return false;
  for (const citation of citations) {
    const source = sources.get(citation.id);
    if (!source || !samePassage(source, citation)) return false;
  }
  if (status !== "answered" && status !== "partial") return !claims.length && !citations.length;
  const referenced = new Set<string>();
  for (const claim of claims) {
    if (typeof claim?.text !== "string" || !claim.text.trim() ||
        !Array.isArray(claim.citationIds) || !claim.citationIds.length ||
        new Set(claim.citationIds).size !== claim.citationIds.length) return false;
    for (const id of claim.citationIds) {
      if (!cited.has(id)) return false;
      referenced.add(id);
    }
  }
  return claims.length > 0 && referenced.size === cited.size;
}

export async function askSavedLibrary(
  options: AnswerOptions,
  signal?: AbortSignal,
): Promise<LibraryAnswer> {
  const value = await requestLibraryEvidence("library-answer", options, signal);
  if (!validResponse(value))
    throw new Error("Invalid library answer response.");
  return value;
}

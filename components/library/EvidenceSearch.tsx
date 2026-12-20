"use client";
import Link from "next/link";
import { useLibraryRequest } from "./useLibraryRequest";
import { findSavedPassages } from "@/lib/retrieval-client";
import type { SearchOptions } from "@/lib/retrieval";
/** Rendering and event wiring; transport and account validation live in the client adapter. */
export function EvidenceSearch({
  owner,
  options,
}: {
  owner: string;
  options: SearchOptions;
}) {
  const { busy, result, error, run } = useLibraryRequest(
    owner, options, findSavedPassages, "Search failed.",
  );
  return (
    <section
      className="lib-evidence"
      aria-label="Saved passage search"
    >
      <button
        type="button"
        className="lib-evidence-go"
        disabled={busy || !options.query.trim()}
        onClick={() => void run()}
      >
        {busy
          ? "Searching saved passages…"
          : "Search saved passages by meaning or wording"}
      </button>
      {error && (
        <p role="alert" className="mt-3">
          {error}
        </p>
      )}
      {result && (
        <>
          <p role="status" className="mt-3 text-sm text-ink-3">
            {result.results.length} saved passages.{" "}
            {result.mode === "hybrid"
              ? "Searched by meaning and wording."
              : result.semanticStatus === "paused"
                ? `${result.semanticError ?? "Meaning search is paused."} Showing matches by wording.`
                : "Showing matches by wording."}
          </p>
          {result.coverage && result.coverage.indexedSources < result.coverage.sources && (
            <p className="mt-1 text-sm text-ink-3">Meaning search covers {result.coverage.indexedSources} of {result.coverage.sources} eligible saved sources. Other sources can still match by wording.</p>
          )}
          <ol className="mt-4">
            {result.results.map((r) => (
              <li
                className="lib-evidence-hit"
                key={`${r.itemId}:${r.sourceRevision}:${r.address.blockId}:${r.address.start}`}
              >
                <Link prefetch={false} className="lib-evidence-title" href={r.readUrl}>
                  {r.title}
                </Link>
                <p className="lib-evidence-excerpt whitespace-pre-wrap">{r.excerpt}</p>
                <p className="mt-1 text-xs text-ink-3">
                  {r.contentType} · revision {r.sourceRevision}
                  {r.address.page ? ` · page ${r.address.page}` : ""}
                  {r.address.postId ? ` · post ${r.address.postId}` : ""} ·
                  block {r.address.blockId}
                </p>
                {r.originalUrl && (
                  <a
                    className="text-sm underline"
                    href={r.originalUrl}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Original source
                  </a>
                )}
              </li>
            ))}
          </ol>
        </>
      )}
    </section>
  );
}

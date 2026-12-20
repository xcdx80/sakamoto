import { db } from "./db";
import { ELIGIBLE_SAVED_PASSAGES_SQL, evidenceFilterParameters } from "./evidence-store";
import { EMBEDDING_CONTRACT, INDEX_CONTRACT, literalTermsSql, type Evidence, type EvidenceSearch, type SearchOptions } from "./retrieval";

export type AnswerScope = {
  coverageBasis: "current_saved_passages_only";
  unavailableSourceIds: string[];
  completeSavedTextSourceIds: string[];
  sources: { itemId: string; sourceRevision: number; title: string; availablePassages: number | null; includedPassages: number;
    omittedPassages: number | null; semanticIndexReady: boolean | null; completeSavedPassages: boolean }[];
} & ({ kind: "library" } | { kind: "selected"; selectedSourceIds: string[] });
export type AnswerEvidence = EvidenceSearch & (
  | { scope?: never; selectionStatus?: never }
  | { scope: Extract<AnswerScope, { kind: "selected" }>; selectionStatus: "ready" | "unavailable" | "stale" }
);
async function selectionStats(owner: string, selectedSourceIds: readonly string[], options: SearchOptions) {
  return db().query(`with eligible as (${ELIGIBLE_SAVED_PASSAGES_SQL})
    select p.source_id,p.source_revision,count(*)::int as passages,left(min(p.data->>'title'),500) as title,
      exists(select 1 from passage_indexes i where i.user_id=$1 and i.source_id=p.source_id and i.source_revision=p.source_revision and i.contract=$6) as indexed
    from eligible p where p.source_id=any($5::text[]) group by p.source_id,p.source_revision`, [...evidenceFilterParameters(owner, options), selectedSourceIds, INDEX_CONTRACT]);
}

/** Selected sources that contributed no retained passage still belong to the answer's current scope. */
export async function selectedAnswerScopeIsCurrent(owner: string, scope: AnswerScope, options: SearchOptions) {
  if (scope.kind !== "selected") return true;
  const rows = await selectionStats(owner, scope.selectedSourceIds, options);
  return rows.length === scope.sources.length && rows.length === scope.selectedSourceIds.length && scope.sources.every(source => rows.some(row =>
    row.source_id === source.itemId && row.source_revision === source.sourceRevision && Number(row.passages) === source.availablePassages));
}

export function libraryAnswerScope(found: EvidenceSearch): AnswerScope {
  return { kind: "library", coverageBasis: "current_saved_passages_only", unavailableSourceIds: [], completeSavedTextSourceIds: [],
    sources: [...new Set(found.results.map(item => item.itemId))].map(itemId => {
      const passages = found.results.filter(item => item.itemId === itemId), first = passages[0];
      return { itemId, sourceRevision: first.sourceRevision, title: first.title, availablePassages: null, includedPassages: passages.length,
        omittedPassages: null, semanticIndexReady: passages.some(item => item.semantic) ? true : null, completeSavedPassages: false };
    }) };
}

export function answerScopeNotice(scope: AnswerScope) {
  const included = scope.sources.reduce((sum, source) => sum + source.includedPassages, 0);
  if (scope.kind === "library") return `Read ${included} saved passages from ${scope.sources.length} matched sources.`;
  const available = scope.sources.reduce((sum, source) => sum + (source.availablePassages ?? 0), 0);
  const unindexed = scope.sources.filter(source => source.semanticIndexReady === false).length;
  return `Read ${included} of ${available} eligible saved passages from ${scope.sources.length} selected sources.` +
    (unindexed ? ` Source processing is incomplete for ${unindexed} selected sources; full saved-text coverage is not confirmed.` : "") +
    (included < available ? ` ${available - included} saved passages were omitted from this bounded context.` : "");
}

/** Selected reading does not require question wording to occur in a source. It never searches outside the owned eligible selection. */
export async function selectedAnswerEvidence(owner: string, selectedSourceIds: readonly string[], options: SearchOptions, signal: AbortSignal): Promise<AnswerEvidence> {
  signal.throwIfAborted();
  const parameters = [...evidenceFilterParameters(owner, options), selectedSourceIds];
  const stats = await selectionStats(owner, selectedSourceIds, options);
  signal.throwIfAborted();
  const pages = Array.from(options.query.matchAll(/\b(?:page|p\.)\s*([1-9]\d*)\b/gi), match => match[1]);
  // Rank before limiting, then read the retained passages in source order. Round-robin
  // selection ensures that a long document cannot displace a second selected source.
  const rows = await db().query(`with eligible as not materialized (${ELIGIBLE_SAVED_PASSAGES_SQL}),
    question as (select websearch_to_tsquery('simple',$6) as exact_query,
      array(${literalTermsSql("$6")}) as terms),
    ranked as (
      select p.source_id,p.source_revision,p.ordinal,
        row_number() over(partition by p.source_id order by
          coalesce(p.address->>'page'=any($7::text[]),false) desc,
          p.lexical @@ q.exact_query desc,
          (select count(*) from unnest(q.terms) term where p.lexical @@ plainto_tsquery('simple',term)) desc,
          p.ordinal) as relevance
      from eligible p cross join question q
      where p.source_id=any($5::text[]) and length(p.text)<=3000 and p.text ~ '[^[:space:]]'
    ), selected as materialized (
      select * from ranked order by relevance,array_position($5::text[],source_id) limit 64
    )
    select p.source_id,p.source_revision,p.ordinal,left(p.data->>'title',500) as title,left(p.data->>'author',200) as author,
      p.post_coverage,p.pdf_coverage,p.original_url,p.content_type,p.address,p.text
    from selected s join eligible p using(source_id,source_revision,ordinal)
    order by row_number() over(partition by p.source_id order by p.ordinal),array_position($5::text[],p.source_id)`,
    [...parameters, options.query, pages]);
  signal.throwIfAborted();
  const results: Evidence[] = []; let bytes = 0;
  for (const row of rows) {
    if (results.length >= 64 || typeof row.text !== "string" || !row.text.trim() || row.text.length > 3000) continue;
    const size = Buffer.byteLength(row.text, "utf8"); if (bytes + size > 192_000) continue;
    bytes += size;
    results.push({ itemId: row.source_id, sourceRevision: row.source_revision, title: row.title || "Untitled",
      ...(typeof row.author === "string" ? { author: row.author } : {}),
      ...((row.post_coverage ?? row.pdf_coverage) ? { coverage: row.post_coverage ?? row.pdf_coverage } : {}),
      originalUrl: row.original_url ?? undefined, contentType: row.content_type, excerpt: row.text, address: row.address,
      score: 0, lexical: false, semantic: false,
      readUrl: `/read/${encodeURIComponent(row.source_id)}?passage=${encodeURIComponent(row.address.blockId)}&revision=${row.source_revision}` });
  }
  const unavailableSourceIds = selectedSourceIds.filter(id => !stats.some(row => row.source_id === id));
  const stale = rows.some(row => !stats.some(source => source.source_id === row.source_id && source.source_revision === row.source_revision));
  const sources: AnswerScope["sources"] = selectedSourceIds.flatMap(itemId => {
    const source = stats.find(row => row.source_id === itemId); if (!source) return [];
    const included = results.filter(item => item.itemId === itemId && item.sourceRevision === source.source_revision).length;
    return [{ itemId, sourceRevision: source.source_revision, title: source.title || "Untitled", availablePassages: Number(source.passages),
      includedPassages: included, omittedPassages: Number(source.passages) - included, semanticIndexReady: source.indexed === true,
      completeSavedPassages: source.indexed === true && included === Number(source.passages) && included > 0 && !stale }];
  });
  const complete = !unavailableSourceIds.length && sources.length === selectedSourceIds.length && sources.every(source => source.completeSavedPassages);
  const scope: AnswerScope = { kind: "selected", coverageBasis: "current_saved_passages_only", selectedSourceIds: [...selectedSourceIds], unavailableSourceIds,
    sources, completeSavedTextSourceIds: complete ? sources.map(source => source.itemId) : [] };
  return { results: unavailableSourceIds.length || stale ? [] : results, scope, selectionStatus: stale ? "stale" : unavailableSourceIds.length ? "unavailable" : "ready",
    mode: "lexical", semanticStatus: "disabled", contract: EMBEDDING_CONTRACT,
    coverage: { sources: stats.length, indexedSources: stats.filter(source => source.indexed === true).length } };
}

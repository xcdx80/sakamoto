import { PaidWorkError } from "./paid-work";
import { db } from "./db";
import {
  ELIGIBLE_SAVED_PASSAGES_SQL,
  evidenceFilterParameters,
} from "./evidence-store";
import { isContentType, type ContentType } from "./article";
import { isTopic } from "./library";
import { EMBEDDING_CONTRACT, INDEX_CONTRACT } from "./retrieval-contract";
import { embedText } from "./google-embeddings";
export { EMBEDDING_CONTRACT, INDEX_CONTRACT } from "./retrieval-contract";
export type PassageAddress = {
  blockId: string;
  wholePost?: true;
  page?: number;
  postId?: string;
  start: number;
  end: number;
  offsetUnit: "unicode-code-point";
};
export type Evidence = {
  itemId: string;
  sourceRevision: number;
  title: string;
  author?: string;
  coverage?: {
    status: string;
    reason?: string;
    verification?: "agent_reported";
    totalPages?: number;
    parsedPages?: number[];
    missingPages?: number[];
  };
  originalUrl?: string | null;
  contentType: ContentType;
  excerpt: string;
  address: PassageAddress;
  score: number;
  lexical: boolean;
  semantic: boolean;
  readUrl: string;
};
export type SearchOptions = {
  query: string;
  contentType?: ContentType;
  topic?: string;
  tags?: string[];
  limit?: number;
  semantic?: boolean;
};
export type EvidenceSearch = {
  results: Evidence[];
  mode: "hybrid" | "lexical";
  semanticStatus: "disabled" | "pending" | "available" | "paused";
  semanticError?: string;
  coverage?: { sources: number; indexedSources: number };
  contract: typeof EMBEDDING_CONTRACT;
};
export function searchOptions(raw: Record<string, unknown>): SearchOptions {
  if (
    typeof raw.query !== "string" ||
    !raw.query.trim() ||
    Buffer.byteLength(raw.query) > 1000
  )
    throw new Error("Enter a search query of at most 1000 UTF8 bytes.");
  if (raw.contentType !== undefined && !isContentType(raw.contentType))
    throw new Error("Invalid content type.");
  if (raw.topic !== undefined && !isTopic(raw.topic))
    throw new Error("Invalid topic.");
  if (
    raw.tags !== undefined &&
    (!Array.isArray(raw.tags) ||
      raw.tags.length > 20 ||
      raw.tags.some((t) => typeof t !== "string" || t.length > 100))
  )
    throw new Error("Invalid tags.");
  if (
    raw.limit !== undefined &&
    (!Number.isInteger(raw.limit) ||
      Number(raw.limit) < 1 ||
      Number(raw.limit) > 50)
  )
    throw new Error("Limit must be 1–50.");
  if (raw.semantic !== undefined && typeof raw.semantic !== "boolean")
    throw new Error("Invalid semantic preference.");
  return raw as SearchOptions;
}

type SemanticSearch =
  | { mode: "lexical"; semanticStatus: "disabled" | "pending" }
  | { mode: "lexical"; semanticStatus: "paused"; semanticError: string }
  | { mode: "hybrid"; semanticStatus: "available"; vector: number[] };

async function prepareSemanticSearch(
  owner: string,
  options: SearchOptions,
  indexedSources: number,
  signal?: AbortSignal,
): Promise<SemanticSearch> {
  if (options.semantic === false) return { mode: "lexical", semanticStatus: "disabled" };
  if (!indexedSources) return { mode: "lexical", semanticStatus: "pending" };
  try {
    const vector = await embedText(
      owner,
      "task: search result | query: " + options.query,
      "search:" + crypto.randomUUID(),
      signal,
    );
    return { mode: "hybrid", semanticStatus: "available", vector };
  } catch (error) {
    signal?.throwIfAborted();
    return {
      mode: "lexical",
      semanticStatus: "paused",
      semanticError: error instanceof PaidWorkError
        ? error.message
        : "Semantic search is temporarily unavailable.",
    };
  }
}

const RELATED_SOURCES_SQL = `
 seeds as (
   select source_id,source_revision,max(rank) as rank from ranked
   group by source_id,source_revision order by max(rank) desc,source_id limit 20
 ), related as (
   select l.article_id as source_id,max(s.rank)*0.5 as rank from seeds s join linked_sources l
   on l.user_id=$1 and l.source_id=s.source_id and l.source_revision=s.source_revision
   group by l.article_id
 ), expanded as (
   select e.*,greatest(coalesce(d.rank,0),coalesce(r.rank,0)) as rank
   from eligible e left join ranked d using(source_id,ordinal) left join related r using(source_id)
   where d.rank is not null or r.rank is not null
 ),`;

type SearchPurpose = "passage" | "discovery" | "answer";

function lexicalQuery(purpose: SearchPurpose, query: string) {
  const explicit = /"|\bOR\b|(?:^|\s)-\S/.test(query);
  if (explicit || purpose !== "answer") return { purpose, explicit, text: query, authors: [] };
  // A leading comparison instruction describes the task, not a topic in either source.
  const text = query.replace(/^\s*(?:compare|contrast)\s+(?=\S+\s+\S)/i, "");
  const authors = Array.from(text.matchAll(/([\p{L}\p{N}_]{2,})['’]s\b/giu), match => match[1].toLowerCase());
  return { purpose, explicit, text, authors };
}

/** Extract distinct literal terms, ignoring English stop words without stemming the result. */
export function literalTermsSql(parameter: "$5" | "$6") {
  return `select term from unnest(tsvector_to_array(to_tsvector('simple',${parameter}))) term
    where cardinality(ts_lexize('english_stem',term))>0`;
}

// Discovery expands prefixes, metadata and linked sources. A named author
// can help rank an answer only if the passage also matches a subject term.
function rankingSql({ purpose, explicit, authors }: ReturnType<typeof lexicalQuery>) {
  const named = authors.length > 0;
  const discovery = purpose === "discovery";
  const expand = discovery && !explicit;
  const searchVector = !discovery ? "p.lexical" : explicit
    ? "p.lexical || to_tsvector('simple',concat_ws(' ',p.data->>'title',p.data->>'author',p.data->>'dek',p.data->'tags'))"
    : `setweight(to_tsvector('english',concat_ws(' ',p.data->>'title',p.data->>'author',p.data->'tags')),'A')
       || setweight(to_tsvector('english',coalesce(p.data->>'dek','')),'B') || to_tsvector('english',p.text)`;
  // Use an indexed, literal anchor before stemming candidate passages. This
  // preserves exact phrases and avoids stemming every passage in the library.
  const terms = expand
    ? "select (quote_literal(term)||':*')::tsquery from unnest(tsvector_to_array(to_tsvector('english',$5))) term"
    : "select quote_literal(term)::tsquery from unnest(tsvector_to_array(to_tsvector('english',$5))) term";
  // The answer reader can combine partial contributions from multiple sources.
  // Ordinary passage searches also require a majority on longer queries.
  const minimum = expand ? "1" : purpose === "answer"
    ? "greatest(1,least(3,cardinality(terms)))"
    : "greatest(least(3,cardinality(terms)),cardinality(terms)/2+1)";
  const candidates = expand ? "true" : explicit ? `(${searchVector}) @@ q.exact_query`
    : "$8::public.vector is not null or p.lexical @@ q.exact_query or p.lexical @@ q.anchor_query";
  const authorMatch = named
    ? `tsvector_to_array(to_tsvector('simple',coalesce(p.data->>'author',''))) && $9::text[]
       and p.lexical @@ q.subject_query`
    : "false";

  // Apply the indexed lexical filter before materializing candidates. Only
  // fetch coverage, source metadata and original text for the selected addresses.
  return `with current_sources as not materialized (${ELIGIBLE_SAVED_PASSAGES_SQL}),
 literal_terms as (${literalTermsSql("$5")}),
 query_terms as (
   select websearch_to_tsquery('simple',$5) as exact_query, array(${terms}) as terms,
     string_agg(quote_literal(term),' | ')::tsquery as anchor_query
     ${named ? `, (string_agg(quote_literal(term),' | ') filter (where term<>all($9::text[])))::tsquery as subject_query` : ""}
   from literal_terms
 ), queries as materialized (
   select *,array_to_string(terms,' | ')::tsquery as broad_query,${minimum} as minimum_matches from query_terms
 ), searchable as materialized (
   select distinct on (p.source_id,p.content_fingerprint)
     p.user_id,p.source_id,p.source_revision,p.ordinal,p.content_fingerprint,
     ${authorMatch} as author_match,
     ${expand ? "null::tsvector" : searchVector} as exact_vector,
     ${discovery || explicit ? searchVector : `case when p.lexical @@ q.anchor_query and not p.lexical @@ q.exact_query
       then to_tsvector('english',p.text) end`} as search_vector
   from current_sources p cross join queries q
   where ${candidates}
   order by p.source_id,p.content_fingerprint,p.ordinal
 ), scored as materialized (
   select p.source_id,p.source_revision,p.ordinal,q.minimum_matches,
     case
       when p.exact_vector @@ q.exact_query
         then cardinality(q.terms)+1+ts_rank_cd(p.exact_vector,q.exact_query,32)
       when p.search_vector @@ q.broad_query
         then (case when p.author_match then q.minimum_matches else 0 end)
           + (select count(*) from unnest(q.terms) term where p.search_vector @@ term)
           + ts_rank_cd(p.search_vector,q.broad_query,32)
       else 0
     end as lexical_score,
     e.embedding <=> $8::public.vector as distance
   from searchable p cross join queries q
   left join passage_indexes i on $8::public.vector is not null and i.user_id=p.user_id
     and i.source_id=p.source_id and i.source_revision=p.source_revision and i.contract=$7
   left join passage_embeddings e on e.user_id=p.user_id and e.contract=i.contract and e.content_fingerprint=p.content_fingerprint
 ), eligible as (
   select *,lexical_score>=minimum_matches as matched from scored
 ), lexical as (
   select source_id,ordinal,row_number() over(order by lexical_score desc,source_id,ordinal) as r from eligible where matched
 ), semantic as (
   select source_id,ordinal,row_number() over(order by distance,source_id,ordinal) as r from eligible where distance is not null
 ), ranked as (
   select e.*,coalesce(1.0/l.r,0)+coalesce(1.0/s.r,0) as rank from eligible e
   left join lexical l using(source_id,ordinal) left join semantic s using(source_id,ordinal)
   where l.r is not null or s.r is not null
 ),${expand ? RELATED_SOURCES_SQL : ""}
 diverse as (
   select *,row_number() over(partition by source_id order by rank desc,lexical_score desc,ordinal) as source_rank
   from ${expand ? "expanded" : "ranked"}
 ), selected as materialized (
   select * from diverse where source_rank<=2 order by rank desc,matched desc,source_id,ordinal limit $6
 )
 select d.source_id,d.source_revision,d.rank,d.matched,d.distance,
   p.data->'title' as title,p.data->'author' as author,p.post_coverage,p.pdf_coverage,p.original_url,p.content_type,p.text,p.address
 from selected d join current_sources p using(source_id,source_revision,ordinal)
 order by d.rank desc,d.matched desc,d.source_id,d.ordinal`;
}

export async function searchEvidence(
  owner: string,
  raw: SearchOptions,
  signal?: AbortSignal,
  matching: SearchPurpose = "passage",
): Promise<EvidenceSearch> {
  signal?.throwIfAborted();
  const opts = searchOptions(raw);
  const filters = evidenceFilterParameters(owner, opts);
  const [counts] = await db().query(
    `with eligible as (${ELIGIBLE_SAVED_PASSAGES_SQL}), sources as (
       select distinct user_id,source_id,source_revision from eligible
     )
     select count(*)::int as sources,count(i.source_id)::int as indexed_sources from sources p
     left join passage_indexes i on i.user_id=p.user_id and i.source_id=p.source_id
       and i.source_revision=p.source_revision and i.contract=$5`,
    [...filters, INDEX_CONTRACT],
  );
  const coverage = { sources: Number(counts.sources), indexedSources: Number(counts.indexed_sources) };
  const semantic = await prepareSemanticSearch(owner, opts, coverage.indexedSources, signal);
  signal?.throwIfAborted();
  const query = lexicalQuery(matching, opts.query);
  const rows = await db().query(
    rankingSql(query),
    [
      ...filters,
      query.text,
      opts.limit ?? 20,
      INDEX_CONTRACT,
      semantic.mode === "hybrid" ? JSON.stringify(semantic.vector) : null,
      ...(query.authors.length ? [query.authors] : []),
    ],
  );
  signal?.throwIfAborted();
  return {
    mode: semantic.mode,
    semanticStatus: semantic.semanticStatus,
    coverage,
    ...(semantic.semanticStatus === "paused" ? { semanticError: semantic.semanticError } : {}),
    contract: EMBEDDING_CONTRACT,
    results: rows.map((r) => ({
      itemId: r.source_id,
      sourceRevision: r.source_revision,
      title: r.title ?? "Untitled",
      ...(typeof r.author === "string" ? { author: r.author } : {}),
      ...((r.post_coverage ?? r.pdf_coverage)
        ? { coverage: r.post_coverage ?? r.pdf_coverage }
        : {}),
      originalUrl: r.original_url,
      contentType: r.content_type,
      excerpt: r.text,
      address: r.address,
      score: Number(r.rank),
      lexical: r.matched,
      semantic: r.distance !== null,
      readUrl: `/read/${encodeURIComponent(r.source_id)}?passage=${encodeURIComponent(r.address.blockId)}&revision=${r.source_revision}`,
    })),
  };
}

/** Bounded resumable rebuild scheduling. A changed contract gets new durable jobs and cannot mix old vectors. */
export async function scheduleSearchRebuild(
  owner: string,
  args: { after?: string; limit?: number } = {},
) {
  const limit = Math.max(1, Math.min(25, Number(args.limit) || 25));
  const sources = await db().query(
    `select id from articles where user_id=$1 and id>$2 and not deleted and doc is not null order by id limit $3`,
    [owner, args.after ?? "", limit + 1],
  );
  const rows = await db().query(
    `insert into processing_jobs(user_id,source_id,source_revision,kind,target)
 select user_id,id,source_revision,'indexing',$3 from articles where user_id=$1 and id=any($2::text[]) and not deleted and doc is not null
 on conflict(user_id,source_id,source_revision,kind,target) do update set
 state=case when processing_jobs.state in ('terminal','retryable','blocked') and processing_jobs.attempts<8 then 'pending' else processing_jobs.state end,
 max_attempts=case when processing_jobs.state in ('terminal','retryable','blocked') and processing_jobs.attempts<8 then least(8,processing_jobs.attempts+4) else processing_jobs.max_attempts end,
 next_attempt_at=case when processing_jobs.state in ('terminal','retryable','blocked') and processing_jobs.attempts<8 then clock_timestamp() else processing_jobs.next_attempt_at end,
 checkpoint=case when processing_jobs.state in ('terminal','retryable','blocked') and processing_jobs.attempts<8 then processing_jobs.checkpoint-'processingBlock' else processing_jobs.checkpoint end,
 error=case when processing_jobs.state in ('terminal','retryable','blocked') and processing_jobs.attempts<8 then null else processing_jobs.error end
 returning source_id,state`,
    [owner, sources.slice(0, limit).map((r) => r.id), INDEX_CONTRACT],
  );
  return {
    contract: EMBEDDING_CONTRACT,
    scheduled: rows
      .sort((a, b) => a.source_id.localeCompare(b.source_id))
      .map((r) => ({ itemId: r.source_id, state: r.state })),
    next: sources.length > limit ? sources[limit - 1].id : null,
  };
}

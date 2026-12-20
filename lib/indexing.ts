import { db } from "./db";
import { embedText } from "./google-embeddings";
import { EMBEDDING_CONTRACT, INDEX_CONTRACT } from "./retrieval-contract";
import { PaidWorkError, isProcessingBlock } from "./paid-work";
import type { ProcessingContext, ProcessingOutcome } from "./processing";

function interruptedIndexing(
  { job, signal, deadline }: ProcessingContext,
  completed: number,
  cause: unknown,
): ProcessingOutcome {
  const failure = cause instanceof PaidWorkError ? cause : undefined;
  const error = failure?.message ?? "Embedding interrupted; potentially billed work remains reserved.";
  // A provider timeout is a failed attempt even when it coincides with the job deadline.
  const plannedAbort = signal.aborted && cause === signal.reason && Date.now() >= deadline;
  const deferred = failure?.code === "dispatch_deferred";
  if ((plannedAbort || deferred) && completed > Number(job.checkpoint.completed ?? 0))
    return { state: "continue", error, checkpoint: { completed } };
  if (failure && (deferred || isProcessingBlock(cause)))
    return {
      state: "blocked",
      error,
      checkpoint: { completed, processingBlock: { code: failure.code, operationId: failure.operationId } },
    };
  return {
    state: failure?.code === "provider_rejected" ? "terminal" : "retryable",
    error,
    checkpoint: { completed },
  };
}

/** Reuses paid vectors across retries/revisions. Only the engine's fenced publication makes them eligible. */
export async function indexSavedSource(
  context: ProcessingContext,
): Promise<ProcessingOutcome> {
  const { owner, job, signal, deadline, checkpoint } = context;
  if (job.target !== INDEX_CONTRACT)
    return {
      state: "terminal",
      error:
        "This embedding contract is obsolete. Request a rebuild with the current contract.",
    };
  const [source] = await db().query(
    "select md5(doc::text) as fingerprint from articles where user_id=$1 and id=$2 and source_revision=$3 and not deleted and doc is not null",
    [owner, job.sourceId, job.sourceRevision],
  );
  if (!source)
    return { state: "terminal", error: "Source is no longer eligible." };
  const passages = await db().query(
    `select p.content_fingerprint,count(*)::int as copies,
      min(p.input) filter (where e.content_fingerprint is null) as input
     from saved_passages p
     left join passage_embeddings e on e.user_id=p.user_id and e.contract=$4
       and e.content_fingerprint=p.content_fingerprint
     where p.user_id=$1 and p.source_id=$2 and p.source_revision=$3
     group by p.content_fingerprint order by min(p.ordinal)`,
    [owner, job.sourceId, job.sourceRevision, INDEX_CONTRACT],
  );
  // One paid input can complete multiple identical passages. Cached groups
  // contribute to the checkpoint without transferring their text again.
  let completed = passages.reduce((sum, row) => row.input === null ? sum + row.copies : sum, 0);
  for (const passage of passages) {
    if (passage.input === null) continue;
    if (signal.aborted || Date.now() + 10_500 >= deadline)
      return interruptedIndexing(context, completed, new PaidWorkError(
        "dispatch_deferred",
        "Indexing checkpoint saved; resume processing to continue.",
      ));
    if (!(await checkpoint({ completed })))
      return {
        state: "terminal",
        error: "Indexing lease or source revision is no longer current.",
      };
    try {
      const vector = await embedText(
        owner,
        passage.input,
        `index:${job.sourceId.slice(0, 80)}:${passage.content_fingerprint}`,
        signal,
        deadline,
      );
      await db().query(
        `insert into passage_embeddings(user_id,contract,content_fingerprint,model,dimensions,prompt_version,chunk_version,embedding) values($1,$2,$3,$4,$5,$6,$7,$8::public.vector) on conflict do nothing`,
        [
          owner,
          INDEX_CONTRACT,
          passage.content_fingerprint,
          EMBEDDING_CONTRACT.model,
          EMBEDDING_CONTRACT.dimensions,
          EMBEDDING_CONTRACT.promptVersion,
          EMBEDDING_CONTRACT.chunkVersion,
          JSON.stringify(vector),
        ],
      );
    } catch (error) {
      return interruptedIndexing(context, completed, error);
    }
    completed += passage.copies;
  }
  return {
    state: "complete",
    checkpoint: { completed },
    publication: {
      contract: INDEX_CONTRACT,
      contentFingerprint: source.fingerprint,
    },
  };
}

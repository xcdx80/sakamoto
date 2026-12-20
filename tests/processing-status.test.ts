import {before,after,test} from 'node:test';
import assert from 'node:assert/strict';
import {pool,setupPostgres} from './postgres';
import {createToken,shelveForUser} from '../lib/db';
import {makeToken} from '../lib/agent';
import {GET,POST} from '../app/api/processing/route';
import {enqueueProcessing, processLibrary, processingStatus, registerProcessingHandler} from '../lib/processing';

before(setupPostgres);after(()=>pool.end());

test('queue status exposes failed classification outcomes, isolates owners and reports the shared budget pause',async()=>{
 const owner='status-reader',token=makeToken();await createToken(owner,token.id,token.hash,'Status fixture');
 const headers={authorization:'Bearer '+token.token};
 for(const [id,classification] of [['failed','failed'],['paused','paused'],['complete','complete']]){
  await shelveForUser(owner,{id,title:id},{id,title:id,blocks:[{id:'b1',type:'p',runs:[{text:'Saved status fixture.'}]}]});
  await pool.query("update processing_jobs set state='complete' where user_id=$1 and source_id=$2",[owner,id]);
  await pool.query("update articles set data=jsonb_set(data,'{processing}',jsonb_build_object('classification',$3::text)) where user_id=$1 and id=$2",[owner,id,classification]);
 }
 // Another owner's terminal jobs must not enter this account's summary.
 await shelveForUser('other-reader',{id:'private',title:'Private'},{id:'private',title:'Private',blocks:[]});
 await pool.query("update processing_jobs set state='terminal' where user_id='other-reader'");
 const read=async()=>{
  const response=await GET(new Request('http://localhost/api/processing',{headers}));assert.equal(response.status,200);
  assert.equal(response.headers.get('cache-control'),'no-store');return response.json();
 };
 const first=await read();assert.equal(first.summary.attention,2);assert.equal(first.summary.pending,0);assert.equal(first.summary.budget_paused,false);
 await shelveForUser(owner,{id:'unconfigured',title:'Unconfigured'},{id:'unconfigured',title:'Unconfigured',blocks:[]});
 assert.equal((await read()).summary.unavailable,2);
 process.env.SAKAMOTO_BUDGET_USD='0.0001';
 await pool.query('update paid_budget set cap_micros=100,settled_micros=25,reserved_micros=75,halted=false');
 assert.equal((await read()).summary.budget_paused,true);
 await pool.query('update paid_budget set reserved_micros=0,halted=true');
 assert.equal((await read()).summary.budget_paused,true);
 await pool.query('update paid_budget set halted=false,cap_micros=10000000');
 assert.equal((await read()).summary.budget_paused,false);
});

test('processing reports completed queue departures separately from retryable attempts',async()=>{
 const owner='retry-status-reader',token=makeToken();await createToken(owner,token.id,token.hash,'Retry status fixture');
 await shelveForUser(owner,{id:'retry',title:'Retry'},{id:'retry',title:'Retry',blocks:[{id:'b1',type:'p',runs:[{text:'Index this saved source.'}]}]});
 process.env.GOOGLE_API_KEY='fixture-google';const original=globalThis.fetch;
 try{
  globalThis.fetch=async()=>new Response(null,{status:429});
  const request=()=>new Request('http://localhost/api/processing',{method:'POST',headers:{authorization:'Bearer '+token.token,'Content-Type':'application/json'},body:JSON.stringify({limit:1})});
  const retry=await(await POST(request())).json();assert.equal(retry.processed,1);assert.equal(retry.finished,0);assert.equal(retry.jobs.find((job:any)=>job.kind==='indexing').state,'retryable');
  await pool.query("update processing_jobs set next_attempt_at=now() where user_id=$1 and kind='indexing'",[owner]);
  await pool.query("update paid_attempts set status='released',actual_micros=0 where owner_id=$1 and status='uncertain'",[owner]);
  await pool.query("update paid_budget set reserved_micros=0");
  globalThis.fetch=async()=>Response.json({embedding:{values:[1,...Array(767).fill(0)]},usageMetadata:{promptTokenCount:10}});
  const completed=await(await POST(request())).json();assert.equal(completed.processed,1);assert.equal(completed.finished,1);
 }finally{globalThis.fetch=original;delete process.env.GOOGLE_API_KEY;}
});

test('the worker can wait for a deferred retry without waiting for manual configuration changes', async () => {
  const owner = 'retry-schedule-reader';
  await shelveForUser(owner, {id: 'source', title: 'Source'}, {id: 'source', blocks: []});
  registerProcessingHandler('scheduled-fixture', async ({job}) => ({
    state: 'blocked',
    checkpoint: {processingBlock: {code: job.target}},
  }));

  await enqueueProcessing(owner, 'source', 1, 'scheduled-fixture', 'configuration');
  const manual = await processLibrary(owner, {limit: 1});
  assert.equal(manual.summary.next_ready_at, null);

  await enqueueProcessing(owner, 'source', 1, 'scheduled-fixture', 'dispatch_deferred');
  const deferred = await processLibrary(owner, {limit: 1});
  const scheduled = deferred.jobs.find(job => job.target === 'dispatch_deferred')!;
  assert.equal(scheduled.state, 'blocked');
  assert.equal(deferred.summary.ready, 0);
  assert.equal(new Date(deferred.summary.next_ready_at).toISOString(), scheduled.nextAttemptAt);
});

test('an expired link lease remains eligible for free work during a paid pause', async () => {
  const owner = 'expired-link-reader';
  await shelveForUser(owner, {id: 'source', title: 'Source'}, {id: 'source', blocks: []});
  const id = await enqueueProcessing(owner, 'source', 1, 'link', 'https://example.org/post');
  await pool.query(`update processing_jobs set state='running', lease_token='expired',
    lease_expires_at=now()-interval '1 second' where user_id=$1 and id=$2`, [owner, id]);
  await pool.query("insert into paid_budget(id,cap_micros,halted) values(true,0,true) on conflict(id) do update set halted=true");
  try {
    const {summary} = await processingStatus(owner);
    assert.equal(summary.budget_paused, true);
    assert.equal(summary.running, 0);
    assert.equal(summary.ready, 1);
    assert.equal(summary.free_ready, 1);
  } finally {
    await pool.query("update paid_budget set halted=false");
  }
});

test('a worker failure preserves the checkpoint the handler already saved', async () => {
  const owner = 'durable-checkpoint-reader';
  await shelveForUser(owner, {id: 'source', title: 'Source'}, {id: 'source', blocks: []});
  registerProcessingHandler('interrupted-fixture', async ({checkpoint}) => {
    await checkpoint({completed: 7});
    throw new Error('Fixture worker interrupted');
  });
  const id = await enqueueProcessing(owner, 'source', 1, 'interrupted-fixture');
  const result = await processLibrary(owner, {limit: 1});
  const job = result.jobs.find(job => job.id === id)!;
  assert.equal(job.state, 'retryable');
  assert.deepEqual(job.checkpoint, {completed: 7});
});

test('repeating a partial checkpoint cannot claim another free continuation', async () => {
  const owner = 'stalled-checkpoint-reader';
  await shelveForUser(owner, {id: 'source', title: 'Source'}, {id: 'source', blocks: []});
  registerProcessingHandler('stalled-fixture', async ({job}) => ({
    state: 'continue',
    checkpoint: job.checkpoint.completed ? {completed: 7} : {completed: 7, page: 3},
  }));
  const id = await enqueueProcessing(owner, 'source', 1, 'stalled-fixture');
  const first = await processLibrary(owner, {limit: 1});
  assert.equal(first.jobs.find(job => job.id === id)?.state, 'pending');
  const result = await processLibrary(owner, {limit: 1});
  const job = result.jobs.find(job => job.id === id)!;
  assert.equal(job.state, 'retryable');
  assert.equal(job.attempts, 1);
  assert.deepEqual(job.checkpoint, {completed: 7, page: 3});
});

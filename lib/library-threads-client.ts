'use client';
import {useEffect,useMemo,useState} from 'react';
import {accountEpoch} from './account-scope';
import {useStore} from './store';
import type {LibraryThreadIndex} from './library-threads';
import {readLibraryCache,saveLibraryCache,threadCacheKey} from './library-cache';
/** Account-bound graph and debounced full-post search. Late responses never cross accounts. */
export function useLibraryThreads(query:string){
 const owner=useStore(s=>s.scope??null),library=useStore(s=>s.library),syncReady=useStore(s=>s.syncReady);
 const libraryKey=useMemo(()=>library.map(item=>item.id).sort().join('\n'),[library]);
 const [attempt,setAttempt]=useState(0);
 const [state,setState]=useState<{owner:string|null;index?:LibraryThreadIndex;libraryKey?:string;error:string}>({owner:null,error:''});
 const text=query.trim();
 // The same query can run against a new revision, or run again after a retry.
 const request = useMemo(() => owner && text && syncReady ? { owner, text } : null, [owner, text, library, syncReady, attempt]);
 const [search, setSearch] = useState<{
   request: NonNullable<typeof request>;
 } & ({ status: 'matched'; ids: Set<string> } | { status: 'failed'; error: string })>();
 useEffect(()=>{
  if(!owner||!syncReady)return;
  const controller=new AbortController(),epoch=accountEpoch();
  void fetch('/api/library-threads',{headers:{'X-Sakamoto-Owner':owner},cache:'no-store',signal:controller.signal}).then(async response=>{
   if(!response.ok)throw Error('Saved threads could not be loaded.');const index=await response.json() as LibraryThreadIndex;
   if(!controller.signal.aborted&&epoch===accountEpoch()&&useStore.getState().scope===owner){setState({owner,index,libraryKey,error:''});void saveLibraryCache([{key:threadCacheKey(owner),value:{libraryKey,index}}]);}
  }).catch(e=>{if(!controller.signal.aborted&&epoch===accountEpoch())setState(previous=>previous.owner===owner?{...previous,error:e.message}:{owner,libraryKey,error:e.message});});
  return()=>controller.abort();
 },[owner,library,libraryKey,syncReady,attempt]);
 useEffect(() => {
   if (!request) return;
   const { owner, text } = request;
   const controller = new AbortController(), epoch = accountEpoch();
   const isCurrent = () => !controller.signal.aborted && epoch === accountEpoch() && useStore.getState().scope === owner;
   let timer: ReturnType<typeof setTimeout>;
   const run = async () => {
     try {
       const response = await fetch('/api/library-threads', {
         method: 'POST',
         headers: { 'content-type': 'application/json', 'X-Sakamoto-Owner': owner },
         body: JSON.stringify({ query: text }),
         cache: 'no-store',
         signal: controller.signal,
       });
       if (!isCurrent()) return;
       if (response.status === 429) {
         const seconds = Math.max(1, Math.min(60, Number(response.headers.get('Retry-After')) || 1));
         timer = setTimeout(run, seconds * 1000);
         return;
       }
       if (!response.ok) throw Error('Full post search is unavailable.');
       const result = await response.json();
       if (!Array.isArray(result?.matchedItemIds) || result.matchedItemIds.some((id: unknown) => typeof id !== 'string'))
         throw Error('Invalid post search response.');
       if (isCurrent()) setSearch({ request, status: 'matched', ids: new Set(result.matchedItemIds) });
     } catch (error) {
       if (isCurrent()) setSearch({ request, status: 'failed', error: error instanceof Error ? error.message : 'Full post search is unavailable.' });
     }
   };
   timer = setTimeout(run, 250);
   return () => { clearTimeout(timer); controller.abort() };
 }, [request]);
 const current = search?.request === request ? search : undefined;
 const cached=owner?readLibraryCache<{libraryKey:string;index:LibraryThreadIndex}>(threadCacheKey(owner)):undefined;
 const index=owner&&state.owner===owner&&state.libraryKey===libraryKey?state.index:cached?.libraryKey===libraryKey?cached.index:undefined;
 return {
   index, loading: Boolean(owner && !index),
   error: owner && state.owner === owner ? state.error : '',
   matchedItemIds: current?.status === 'matched' ? current.ids : undefined,
   searching: Boolean(owner && text && !current),
   searchError: current?.status === 'failed' ? current.error : '',
   refresh: () => setAttempt(n => n + 1),
 };
}

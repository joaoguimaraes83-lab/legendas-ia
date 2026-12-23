// Legendas Português por IA v0.7.0 - Stremio/Nuvio addon (no dependencies, Node 18+)
// v0.7.0: IA entry only - served IA SRT starts with an aqua-green
// "Legendas feitas por Inteligência Artificial by JG" credit cue (0.5-4s, shortened
// to end just before the first dialogue cue when that leaves >=1s on
// screen; otherwise it overlaps and players stack it). Added at
// serve time in buildSrt, NOT stored in the disk cache, so already-
// cached translations gain it with zero re-translation/Gemini quota.
// Direct PT and proxied SubDL/Gestdown entries are untouched.
// v0.6.8 audit fixes (64 fresh titles +1, 267 non-IA entries opened):
// completeness had NO upper bound, so double-episode files validated
// as good and poisoned relative completeness (live Office S1E1 only
// entry ended 37.6min, Avatar gd1 43.6min for a 23min episode);
// empty-cue-heavy direct PT files (Spirited Away pt1: 246/1331 empty
// cues) and ad/HI-heavy files could still rank as good; SubDL sd
// survived 0/65: API ok (count=2 usable=2) but parallel sd1+sd2
// validation downloads hit download 429, then a fixed 5min global
// backoff + 10min negative cache suppressed every following title.
// Now SubDL is queried PT-first (BR only if needed), downloads are
// serialised, validation is sequential with backfill candidates and
// stops after 1 surviving sd (2 gd), a 429 stops further sd tries
// and backoff/negative-cache follow Retry-After; diag records sd
// outcomes/survivors only (Gestdown drops polluted it).
// v0.6.7 audit fixes (50 fresh titles, 195 non-IA entries opened, all
// 200, no halves): short films (<45min) no longer fail absolute
// plausibility thresholds and put IA first over complete PT; raw
// mojibake / ad-heavy / HI-heavy direct PT files are penalised in
// validation (direct URLs cannot be cleaned, and decodeSrt repair was
// masking player-visible mojibake); series completeness floor now
// uses 0.8x series runtime (Cinemeta episodes carry no runtime, so
// the floor never applied to series); failed extra downloads are
// negative-cached 10min with SubDL download backoff + drop-reason
// diag (sd survived validation in 0/50 titles and every list retry
// re-downloaded); IA pick with no EN source is 404, not 500.
// v0.6.6 audit fixes: validated PT picks are no longer backfilled with
// unvalidated halves/absurd dumps; Gestdown/SubDL extras are content-
// validated (broken/empty/half/duplicate dropped, Gestdown proxied for
// UTF-8+ad cleaning); total entries capped at 8 including IA.
// v0.6.5 SECURITY: SubDL download URLs carry api_key upstream, so they
// are NEVER handed to players. Entries point at /srt/subdl/<signed
// token>.srt; the key is stripped before signing and re-added only
// server-side on the proxied download (host allowlist, size cap, cache).
// v0.6.1 code-review hardening: server-side subtitle downloads now use
// the same host allowlist as direct URLs (no SSRF via a poisoned list
// payload or redirect), malformed request targets no longer crash the
// process, upstream bodies are size-capped, OpenSubtitles/translation
// concurrency queues are bounded and race-free, validation is deduped
// in flight and degraded picks are cached briefly instead of
// re-downloading on every list request, disk cache is pruned, and
// cand/id/extra inputs are length- and shape-validated.
// v0.5.7 REDESIGN - direct PT URLs, no proxy bottleneck. Live failure of
// v0.5.6: manifest/list OK but every /srt PT pick timed out >60s. Cause:
// validation downloads from the single Render IP got it rate-limited by
// OpenSubtitles (subs5.strem.io), and the pick path then retried downloads
// across up to 8 candidates with backoff, hanging for minutes. Fix: PT
// entries in the list now point DIRECTLY at the OpenSubtitles download
// URL (https://subs5.strem.io/.../file/<id>) - exactly what the official
// OpenSubtitles addon hands players. The player downloads from
// Cloudflare, Render downloads nothing for PT, so Render's IP limit can
// no longer break PT subtitles. Ranking by sync score (hash, filename,
// fps, rating, split/forced penalties) is kept; content validation is
// dropped for PT (trade-off: a disguised half/forced file can rank in
// the top 4, but 4 switchable entries beat a subtitle that never loads).
// Legacy /srt PT picks (URLs cached by the player) 302-redirect to the
// direct URL instead of proxy-downloading. Only the IA entry still goes
// through Render (EN download + Gemini translation), with hard bounds:
// max 3 EN candidates, 1 retry each, so it fails in seconds, not minutes.
// List cache: 6h fresh, stale served up to 24h if OpenSubtitles fails.
// Env: GEMINI_API_KEY (host panel only). Optional SUBTITLE_SOURCE_URL,
// OPENSUBTITLES_ADDON, GEMINI_BASE_URL (tests), TRANSLATE_CONCURRENCY.
const http=require('http'),fs=require('fs'),path=require('path'),crypto=require('crypto'),zlib=require('zlib');
const PORT=process.env.PORT||7000, CACHE=path.join(__dirname,'cache');
const CONCURRENCY=Math.max(1,Math.min(4,+process.env.TRANSLATE_CONCURRENCY||2));
const CHUNK=100;
fs.mkdirSync(CACHE,{recursive:true});
const manifest={id:'org.legendas.ia',version:'0.7.0',name:'Legendas Português por IA',
  description:'Legenda portuguesa existente ou tradução IA do inglês para português europeu',
  resources:[{name:'subtitles',types:['movie','series'],idPrefixes:['tt']}],
  types:['movie','series'],idPrefixes:['tt'],catalogs:[],behaviorHints:{configurable:false}};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const UA='Mozilla/5.0 (compatible; LegendasPortuguesIA/0.7.0)';
// Bounded semaphore with slot transfer: the woken waiter inherits the
// slot (inFlight is not decremented first), so a new arrival can never
// sneak in between wake and resume and exceed the cap. Queue length
// and wait time are capped - an unbounded queue under a burst of
// distinct ids/extras would otherwise hang requests and grow memory.
function queueFullError(){const e=new Error('fila cheia');e.code='QUEUE_FULL';return e}
function makeSemaphore(max,queueCap,waitMs){
  let inFlight=0;const queue=[];
  return async function(fn){
    if(inFlight>=max){
      if(queue.length>=queueCap)throw queueFullError();
      await new Promise((resolve,reject)=>{
        const w={resolve,reject,timer:setTimeout(()=>{
          const i=queue.indexOf(w);if(i>=0)queue.splice(i,1);
          reject(queueFullError());
        },waitMs)};
        if(w.timer.unref)w.timer.unref();
        queue.push(w);
      });
      // Slot transferred from the finisher: inFlight already counts us.
    }else inFlight++;
    try{return await fn()}finally{
      const n=queue.shift();
      if(n){clearTimeout(n.timer);n.resolve()}else inFlight--;
    }
  };
}
// Read a response body with a hard size cap (upstream JSON/text was
// previously read unbounded: a huge or endless body = memory DoS).
async function readCapped(r,limit){
  if(!r.body)return Buffer.alloc(0);
  const chunks=[];let total=0;
  for await(const chunk of r.body){
    total+=chunk.length;
    if(total>limit){try{await r.body.cancel()}catch(e){}return null}
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}
async function jsonCapped(r,limit){
  const buf=await readCapped(r,limit);
  if(!buf)throw new Error('resposta demasiado grande');
  return JSON.parse(buf.toString('utf8'));
}
function cacheSet(map,k,v,cap){
  map.delete(k);map.set(k,v);
  while(map.size>cap)map.delete(map.keys().next().value);
}
async function fetchT(url,opts={},ms=12000){
  const c=new AbortController(),t=setTimeout(()=>c.abort(),ms);
  if(t.unref)t.unref(); // deadline covers body too, not just headers
  const ext=opts.signal;
  if(ext){if(ext.aborted)c.abort();
    else{const onAbort=()=>c.abort();
      ext.addEventListener('abort',onAbort,{once:true});
      c.signal.addEventListener('abort',()=>ext.removeEventListener('abort',onAbort),{once:true})}}
  return fetch(url,{...opts,signal:c.signal,
    headers:{'User-Agent':UA,...(opts.headers||{})}})
}
async function gemini(prompt){
  if(!process.env.GEMINI_API_KEY)throw new Error('Gemini não configurado');
  const base=process.env.GEMINI_BASE_URL||'https://generativelanguage.googleapis.com';
  const models=['gemini-flash-lite-latest','gemini-flash-latest'];
  let lastErr;
  for(const model of models){
    let delay=2500;
    for(let attempt=0;attempt<3;attempt++){
      let r;
      try{
        r=await fetchT(base+'/v1beta/models/'+model+':generateContent',{
          method:'POST',headers:{'Content-Type':'application/json','x-goog-api-key':process.env.GEMINI_API_KEY||''},
          body:JSON.stringify({contents:[{parts:[{text:prompt}]}],
            generationConfig:{temperature:0.2,maxOutputTokens:8192}})},60000);
      }catch(e){lastErr=e;if(attempt<2)await sleep(delay);delay*=2;continue}
      if(r.ok){
        const d=await jsonCapped(r,2*1024*1024).catch(()=>null);
        const text=d&&d.candidates&&d.candidates[0]&&d.candidates[0].content
          &&d.candidates[0].content.parts&&d.candidates[0].content.parts.map(p=>p.text||'').join('');
        const fin=d&&d.candidates&&d.candidates[0]&&d.candidates[0].finishReason;
        if(text&&fin!=='MAX_TOKENS')return text;
        if(text&&fin==='MAX_TOKENS'){lastErr=new Error('Gemini truncado');break}
        lastErr=new Error('Gemini resposta vazia');break;
      }
      const bodyBuf=await readCapped(r,64*1024).catch(()=>null);
      const body=bodyBuf?bodyBuf.toString('utf8'):'';
      console.log('Gemini',model,r.status,body.slice(0,200).replace(/\s+/g,' '));
      lastErr=new Error('Gemini '+r.status);
      if(r.status!==429&&r.status<500)break; // try next model on 4xx (e.g. model gone)
      if(attempt>=2)break; // no pointless sleep after the last attempt
      let wait=delay;const ra=r.headers.get('retry-after');
      if(ra){const raMs=isNaN(+ra)?Date.parse(ra)-Date.now():+ra*1000;
        if(isFinite(raMs)&&raMs>0)wait=Math.max(wait,raMs)}
      const m=body.match(/retryDelay"?\s*:\s*"([\d.]+)s"/);
      if(m)wait=Math.max(wait,Math.ceil(+m[1]*1000)+1000);
      if(wait>30000)break; // quota exhausted: fail fast, don't hang the player
      console.log('Gemini',model,r.status,'retry in',wait,'ms');
      await sleep(wait);delay=Math.min(delay*2,30000);
    }
  }
  throw lastErr||new Error('Gemini indisponível');
}
function cleanText(s){
  return s.replace(/\uFFFD/g,'').replace(/<[^>]+>/g,'').replace(/&nbsp;/gi,' ').replace(/&amp;/gi,'&')
    .replace(/&quot;/gi,'"').replace(/&#39;|&apos;/gi,"'").replace(/&#x([0-9a-f]+);/gi,(_,n)=>{try{return String.fromCodePoint(parseInt(n,16))}catch(e){return ''}}).replace(/&#(\d+);/g,(_,n)=>{try{return String.fromCodePoint(+n)}catch(e){return ''}}).replace(/\s+/g,' ').trim();
}
const TIMING_RE=/^(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})\s*-->\s*(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})/;
function normTiming(line){
  const m=String(line).trim().match(TIMING_RE);if(!m)return String(line).trim();
  const f=(h,mi,se,ms)=>String(+h).padStart(2,'0')+':'+mi+':'+se+','+ms.padEnd(3,'0');
  return f(m[1],m[2],m[3],m[4])+' --> '+f(m[5],m[6],m[7],m[8]);
}
// Some sources use WebVTT-style dot timings (00:00:01.000); strict SRT
// players reject those, so normalize timing lines in every served file.
function normalizeSrt(t){
  return String(t).replace(/^\uFEFF/,'').split('\n')
    .map(l=>TIMING_RE.test(l.trim())?normTiming(l):l).join('\n');
}
function timingSecs(line){
  const m=String(line).match(TIMING_RE);if(!m)return null;
  const v=[+m[1],+m[2],+m[3],+m[5],+m[6],+m[7]];
  if(v[1]>59||v[2]>59||v[4]>59||v[5]>59)return null;
  const a=v[0]*3600+v[1]*60+v[2]+ +m[4].padEnd(3,'0')/1000;
  const b=v[3]*3600+v[4]*60+v[5]+ +m[8].padEnd(3,'0')/1000;
  return [a,b];
}
function parse(srt){
  return String(srt).replace(/^\uFEFF/,'').replace(/\r/g,'').trim().split(/\n\s*\n/).map(b=>{
    const l=b.trim().split('\n');
    const ti=l.findIndex(x=>x.includes('-->'));
    if(ti<0||ti>=l.length-1||!timingSecs(l[ti]))return null;
    const text=cleanText(l.slice(ti+1).join(' '));
    return text?[normTiming(l[ti]),text]:null;
  }).filter(Boolean);
}
function validSrt(t){return typeof t==='string'&&parse(t).length>=5}
const AD_RE=/(opensubtitles|addic7ed|allsubs|gestdown|subvault|piratatuga|baixar.*legenda|legenda.*baixad|anuncie o seu produto|www\.\S+|https?:\/\/|\b[a-z0-9-]+\.(tv|net|com|org|pt|info|biz)\b)/i;
// Rebuild every served PT file: renumber, sort, strip HTML/entities and
// known ad/credit blocks, repair end<=start, drop exact duplicates.
// Players are strict; source files often are not.
function cleanSrt(t){
  const seen=new Set(),out=[];
  for(let [timing,text] of parse(t)){
    if(AD_RE.test(text)&&text.length<140)continue;
    if(AD_RE.test(text))text=text.replace(/\S*(www\.|https?:\/\/)\S*/gi,'').replace(/\s+/g,' ').trim();
    if(!text)continue;
    const secs=timingSecs(timing);if(!secs)continue;
    let [a,b]=secs;if(b<=a)b=a+2;
    const key=a.toFixed(3)+'|'+text.toLowerCase();
    if(seen.has(key))continue;seen.add(key);
    const fmt=x=>{x=Math.round(x*1000)/1000;const h=Math.floor(x/3600),mi=Math.floor(x%3600/60),se=Math.floor(x%60),ms=Math.round((x-Math.floor(x))*1000)%1000;
      return String(h).padStart(2,'0')+':'+String(mi).padStart(2,'0')+':'+String(se).padStart(2,'0')+','+String(ms).padStart(3,'0')};
    out.push([a,fmt(a)+' --> '+fmt(b),wrapLine(text)]);
  }
  out.sort((x,y)=>x[0]-y[0]);
  return out.map((b,i)=>(i+1)+'\n'+b[1]+'\n'+b[2]).join('\n\n')+'\n';
}
async function translateLines(texts){
  const numbered=texts.map((t,j)=>`${j+1}. ${String(t).slice(0,1000)}`).join('\n');
  const reply=await gemini('Translate each numbered subtitle line to European Portuguese (PT-PT), natural spoken style. Reply with the same numbering, one line each, nothing else:\n'+numbered);
  const got={};for(const line of reply.split('\n')){
    const m=line.trim().replace(/^\*\*/,'').match(/^(\d+)\s*[.)\-:]+\s*(.*)/);
    if(m&&m[2]&&+m[1]>=1&&+m[1]<=texts.length&&!got[+m[1]])
      // Strip any HTML the model adds: served SRT text must stay inert.
      got[+m[1]]=cleanText(m[2].replace(/\*\*$/,'')).slice(0,1000)}
  return texts.map((_,j)=>got[j+1]||null);
}
async function translateChunk(chunk,depth=0){
  let lines=await translateLines(chunk.map(b=>b[1]));
  const missing=lines.map((x,j)=>x?null:j).filter(x=>x!==null);
  if(missing.length&&missing.length<=chunk.length*0.5){
    // Retry only the missing lines once, instead of recursively
    // re-translating halves (which burned dozens of Gemini calls).
    const retry=await translateLines(missing.map(j=>chunk[j][1])).catch(()=>[]);
    missing.forEach((j,k)=>{if(retry[k])lines[j]=retry[k]});
  }
  const still=lines.filter(x=>!x).length;
  if(still>chunk.length*0.2&&chunk.length>10&&depth<1){
    const half=Math.ceil(chunk.length/2);
    const a=await translateChunk(chunk.slice(0,half),depth+1);
    const b=await translateChunk(chunk.slice(half),depth+1);
    return a.concat(b);
  }
  return lines.map((x,j)=>x||chunk[j][1]);
}
function wrapLine(t){
  if(t.length<=46)return t;
  const lines=[];let cur='';
  for(const w of t.split(' ')){
    if(cur&&(cur+' '+w).length>44){lines.push(cur);cur=w}else cur=cur?cur+' '+w:w;
  }
  if(cur)lines.push(cur);
  return lines.join('\n');
}
async function translateSrt(srt,key){
  const blocks=parse(srt).filter(b=>!(AD_RE.test(b[1])&&b[1].length<140)),out=new Array(blocks.length);
  const srcHash=crypto.createHash('sha1').update(srt).digest('hex').slice(0,10);
  const progressFile=path.join(CACHE,key+'-'+srcHash+'.progress.json');
  let done={};
  try{
    if(fs.statSync(progressFile).size<=2*1024*1024){
      const parsed=JSON.parse(fs.readFileSync(progressFile,'utf8'));
      if(parsed&&typeof parsed==='object'&&!Array.isArray(parsed))done=parsed;
    }
  }catch(e){}
  let writeChain=Promise.resolve();
  const saveProgress=()=>{
    const snapshot=JSON.stringify(done);
    writeChain=writeChain.then(async()=>{
      const tmp=progressFile+'.'+process.pid+'.'+crypto.randomBytes(4).toString('hex')+'.tmp';
      await fs.promises.writeFile(tmp,snapshot);
      await fs.promises.rename(tmp,progressFile);
    }).catch(()=>{});
    return writeChain;
  };
  const jobs=[];let start=0,chars=0;
  for(let i=0;i<blocks.length;i++){
    chars+=blocks[i][1].length;
    if(i-start+1>=CHUNK||chars>6000){jobs.push([start,i+1]);start=i+1;chars=0}
  }
  if(start<blocks.length)jobs.push([start,blocks.length]);
  let next=0,finished=0,firstErr=null;
  // Overall deadline: progress is saved per chunk, so failing here is
  // resumable on the next pick instead of hanging the player for hours
  // across dozens of chunks x Gemini retries.
  const deadline=Date.now()+10*60*1000;
  async function worker(){
    // Stop taking new jobs on the first error and let in-flight jobs
    // settle: Promise.all alone rejects early while sibling workers
    // keep burning Gemini quota detached, and a retry request would
    // then run a second translation over the same progress file.
    while(!firstErr&&next<jobs.length){
      const [i,end]=jobs[next++],chunk=blocks.slice(i,end);
      try{
        if(Date.now()>deadline)throw new Error('tradução excedeu o prazo');
        const cachedLines=done[i];
        let lines=(Array.isArray(cachedLines)&&cachedLines.length===chunk.length
          &&cachedLines.every(x=>typeof x==='string'))?cachedLines:await translateChunk(chunk);
        done[i]=lines;saveProgress();
        chunk.forEach((b,j)=>out[i+j]=[String(i+j+1),b[0],wrapLine(String(lines[j]).slice(0,1000))]);
        finished+=chunk.length;
        console.log('translated',finished,'/',blocks.length);
      }catch(e){if(!firstErr)firstErr=e}
    }
  }
  await Promise.all(Array.from({length:Math.min(CONCURRENCY,jobs.length)},worker));
  await writeChain;
  if(firstErr)throw firstErr;
  try{fs.unlinkSync(progressFile)}catch(e){}
  return out.map(b=>b.join('\n')).join('\n\n')+'\n';
}
// Global cap on OpenSubtitles traffic: parallel list requests (player +
// prefetch) otherwise burst past the rate limit and every download
// fails at once, which used to surface as an empty/degraded list.
// Kept at 2 in flight: the count of requests matters, and so does burst.
const osSlot=makeSemaphore(2,60,25000);
async function openSubtitlesList(type,id,extra){
  const base=(process.env.OPENSUBTITLES_ADDON||'https://opensubtitles-v3.strem.io').replace(/\/$/,'');
  const encExtra=extra.split('&').filter(Boolean).map(p=>{const i=p.indexOf('=');
    const k=i<0?p:p.slice(0,i),v=i<0?'':p.slice(i+1);
    let dv=v;try{dv=decodeURIComponent(v)}catch(e){}
    return encodeURIComponent(k)+'='+encodeURIComponent(dv)}).join('&');
  const url=`${base}/subtitles/${type}/${encodeURIComponent(id)}${extra?'/'+encExtra:''}.json`;
  let lastErr;
  for(let attempt=0;attempt<3;attempt++){
    let wait=800*(attempt+1)*(attempt+1);
    try{
      const r=await osSlot(()=>fetchT(url,{headers:{Accept:'application/json'}},15000));
      if(r.ok){
        const d=await jsonCapped(r,2*1024*1024);
        // Validate shape and keep only fields we use: a malformed or
        // hostile payload must not crash ranking or bloat the cache.
        const keep=['id','url','lang','m','movieReleaseName','subtitleFileName',
          'releaseGroup','fpsMilli','g','season','episode'];
        return (Array.isArray(d&&d.subtitles)?d.subtitles:[])
          .filter(c=>c&&typeof c==='object'
            &&(typeof c.id==='string'||typeof c.id==='number')
            &&typeof c.url==='string'&&c.url.length<=2048)
          .slice(0,500)
          .map(c=>{const o={};for(const k of keep)if(c[k]!==undefined)o[k]=c[k];return o});
      }
      if(r.body)r.body.cancel().catch(()=>{});
      lastErr=new Error('OpenSubtitles '+r.status);
      if(r.status!==403&&r.status!==429&&r.status<500)break;
      const ra=r.headers.get('retry-after');
      if(ra){const raMs=isNaN(+ra)?Date.parse(ra)-Date.now():+ra*1000;
        if(isFinite(raMs)&&raMs>0)wait=Math.max(wait,raMs)}
      // A long Retry-After means the IP is throttled: retrying inside
      // this request only deepens the limit. Fail now; the empty result
      // is never cached, so the player's next request tries again.
      if(wait>8000)break;
    }catch(e){lastErr=e;if(e.code==='QUEUE_FULL')break}
    if(attempt<2)await sleep(wait);
  }
  throw lastErr;
}

// --- Sync scoring -------------------------------------------------------
// OpenSubtitles returns every candidate with release metadata (fpsMilli,
// movieReleaseName, releaseGroup, g=rating votes, m=match type). Picking
// the first PT entry blindly was the sync bug: e.g. Shawshank's first PT
// is a generic 25fps file (g=1) while streams are 23.976fps, so it drifts
// minutes by the end. Score candidates instead, and offer the best few
// as separate subtitle entries so the user can switch like in
// OpenSubtitles when the top pick is still off for their release.
function extraParams(extra){
  const o={};
  for(const pair of String(extra||'').split('&')){
    const i=pair.indexOf('=');if(i>0){try{o[pair.slice(0,i)]=decodeURIComponent(pair.slice(i+1))}catch(e){o[pair.slice(0,i)]=pair.slice(i+1)}}
  }
  return o;
}
// Only the standard Stremio subtitle extras may reach OpenSubtitles or
// the cache key. Arbitrary attacker-supplied params would otherwise be
// forwarded upstream and fragment every cache with junk keys.
function sanitizeExtra(extra){
  const allowed={
    videoHash:v=>/^[A-Za-z0-9_-]{8,64}$/.test(v)?v:null,
    videoSize:v=>/^\d{1,15}$/.test(v)?v:null,
    filename:v=>v.replace(/[\x00-\x1f\x7f]/g,'').slice(0,256)||null};
  const seen=new Set(),out=[];
  for(const pair of String(extra||'').slice(0,4096).split('&')){
    const i=pair.indexOf('=');if(i<=0)continue;
    let k,v;
    try{k=decodeURIComponent(pair.slice(0,i));v=decodeURIComponent(pair.slice(i+1))}
    catch(e){continue}
    if(!allowed[k]||seen.has(k))continue;
    const clean=allowed[k](v);if(clean===null)continue;
    seen.add(k);out.push(k+'='+encodeURIComponent(clean));
  }
  return out.join('&');
}
const normName=s=>String(s||'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();
function scoreCandidate(c,extra,type,id){
  let score=0;const why=[];
  // m: 'i' = imdb match; anything else (hash match) is exact-release.
  if(c.m&&c.m!=='i'){score+=1000;why.push('hash')}
  const name=normName((c.movieReleaseName||'')+' '+(c.subtitleFileName||''));
  const file=normName(extra.filename||'');
  if(file){
    if(c.releaseGroup&&normName(c.releaseGroup).length>=3&&(' '+file+' ').includes(' '+normName(c.releaseGroup)+' ')){score+=300;why.push('group')}
    for(const tok of ['web dl','webrip','bluray','blu ray','bdrip','brrip','hdtv','dvdrip','2160p','1080p','720p','480p','remux','proper','repack','x264','x265','hevc','h264','h265','amzn','nf','dsnp','atvp'])
      if((' '+file+' ').includes(' '+tok+' ')&&(' '+name+' ').includes(' '+tok+' ')){score+=tok.length>4?45:25;why.push(tok)}
    // shared distinctive tokens between stream filename and release name
    const generic=new Set(['the','and','with','from','1080p','720p','2160p','bluray','webrip','x264','x265','hevc','srt','multi','dual','eng','por','pob']);
    const ft=new Set(file.split(' ').filter(w=>w.length>3&&!generic.has(w)));
    let shared=0;for(const w of new Set(name.split(' ')))if(ft.has(w))shared++;
    score+=Math.min(shared,8)*5;
  }
  // fps: most streams are 23.976/24; 25fps subs drift ~4.3% against them.
  const fps=+c.fpsMilli||0;
  if(fps===23976||fps===23980){score+=120;why.push('fps23.976')}
  else if(fps===24000){score+=110;why.push('fps24')}
  else if(fps===25000){score-=120;why.push('fps25')}
  else if(fps)score-=40;else score-=20;
  // g: community rating votes, log scale
  const g=parseInt(c.g,10)||0;score+=Math.min(60,Math.log10(g+1)*30);
  // modern source formats sync with modern streams; old rips often don't
  if(/web|bluray|blu ray/i.test(name))score+=30;
  if(/dvdrip|divx|xvid|hdtv/i.test(name))score-=25;
  if(/\b(cd ?[1-9]|disc ?[1-9]|part ?[1-9]|parte ?[1-9]|[12] ?of ?[234]|[12] ?de ?[234]|sample)\b/i.test(name))score-=600; // split files
  if(/\b(sdh|hi|forced|forcada|cc)\b/i.test(name))score-=250;
  if(/\b(cam|ts|telesync|hdcam|hardcoded|hc)\b/i.test(name))score-=200;
  if(/\b(dual|multi|dublado)\b/i.test(name))score-=40;
  if(/trailer|preview/i.test(name))score-=600;
  if(/25 ?fps/.test(name))score-=150; // name says 25fps even if fpsMilli lies
  if(/23 ?976|23 ?98/.test(name))score+=30;
  // series: exact season/episode metadata wins, mismatch loses hard
  if(type==='series'){
    const parts=String(id).split(':');const se=+parts[1],ep=+parts[2];
    if(c.season&&c.episode){
      if(+c.season===se&&+c.episode===ep)score+=150;
      else score-=400;
    }
  }
  return {score,why};
}
function rankedCandidates(subs,langs,extra,type,id){
  const ex=extraParams(extra);
  const out=[];
  langs.forEach((lang,li)=>{
    subs.filter(c=>{
      const l=String(c.lang||'').toLowerCase();
      return lang==='en'?(l==='en'||l==='eng'):l===lang;
    }).forEach(c=>{
      const {score,why}=scoreCandidate(c,ex,type,id);
      out.push({c,lang,score:score-li*200,why}); // por strictly before pob, even against a hash-matched pob
    });
  });
  // dedupe same release+fps (same file uploaded twice)
  const seen=new Set(),dedup=[];
  for(const r of out.sort((a,b)=>b.score-a.score)){
    const k=normName(r.c.subtitleFileName||r.c.movieReleaseName)||('id:'+r.c.id);
    if(seen.has(k))continue;seen.add(k);dedup.push(r);
  }
  return dedup;
}
// SRT sanity: enough blocks and a plausible last timestamp, so a
// forced/partial/trailer file never wins over a full subtitle.
function srtStatsFromBlocks(blocks){
  if(blocks.length<5)return null;
  let first=Infinity,last=0;
  for(const b of blocks){const sec=timingSecs(b[0]);if(sec){first=Math.min(first,sec[0]);last=Math.max(last,sec[1])}}
  return {blocks:blocks.length,first,last,perMin:last>0?blocks.length/(last/60):0};
}
function srtStats(t){return srtStatsFromBlocks(parse(t))}
function plausibleStats(st,type,runtimeMin){
  if(!st)return false;
  // Short films: absolute thresholds (150 blocks / 40min span) reject
  // every complete subtitle of a <45min film, which put IA first over
  // good PT (live La Jetee 28min, Un chien andalou 17min silent).
  // Judge against the known runtime instead; density floor is low
  // because silent/near-silent shorts legitimately have ~1 block/min.
  if(type!=='series'&&runtimeMin>0&&runtimeMin<45)
    return st.blocks>=10&&st.last>=runtimeMin*60*0.7&&st.last<=runtimeMin*60*1.5&&st.perMin>=0.5&&st.perMin<=30;
  // Upper bound: a double-episode/double-feature file is not a good
  // subtitle for this id, however complete it looks from below.
  // Generous factors: series runtimeMin is already 0.8x series
  // runtime (live Breaking Bad pilot comp 1.47, Crown 1.29) and
  // Cinemeta movie runtimes can be short (Nausicaa comp 1.23).
  if(runtimeMin>0&&st.last>runtimeMin*60*(type==='series'?1.65:1.4))return false;
  // Forced/partial files span the whole film with very few blocks;
  // density separates them from real dialogue subtitles.
  // Absurd density = signs/karaoke ASS dump (live Your Name: 17026 blocks,
  // ~168/min), not dialogue. Normal dialogue stays well under 30/min.
  if(st.perMin>30)return false;
  if(type==='series')return st.blocks>=60&&st.last>=600&&st.perMin>=3;
  return st.blocks>=150&&st.last>=2400&&st.perMin>=3;
}
function plausibleSrt(t,type,runtimeMin){return plausibleStats(srtStats(t),type,runtimeMin)}
// Actual-content adjustment: a high-metadata-score forced file must not
// beat a dense full subtitle.
function contentScoreStats(st,type,runtimeMin){
  if(!st)return -1000;
  let v=0;
  const shortFilm=type!=='series'&&runtimeMin>0&&runtimeMin<45;
  if(!shortFilm){if(st.perMin<2)v-=400;else if(st.perMin<3.5)v-=150;else if(st.perMin>=5)v+=40}
  if(type!=='series'&&!shortFilm&&st.blocks<150)v-=200;
  if(type==='series'&&st.blocks<60)v-=200;
  if(st.first>900)v-=100; // starts very late: partial/wrong episode
  return v;
}
function contentScore(t,type){return contentScoreStats(srtStats(t),type)}
// Absurd EN source (karaoke/signs dump): translating it would burn
// dozens of Gemini calls for garbage. Normal films stay far below.
function enUsable(t){
  const blocks=parse(t);
  if(blocks.length>6000)return false;
  let chars=0;for(const b of blocks){chars+=b[1].length;if(chars>500000)return false}
  return true;
}
// Download scored candidates in batches; highest score that is a
// plausible COMPLETE subtitle wins. Completeness is relative: a file
// ending at half the candidates' max last-timestamp is a CD1/half file
// even when its name hides it (live bug: Shawshank pt1 ended at 71min
// of a 142min film; Dark Knight pt2-pt4 were halves). Exact-content
// duplicates are dropped. Batches continue until enough good entries.
async function mapPool(items,n,fn){
  const out=new Array(items.length);let next=0;
  await Promise.all(Array.from({length:Math.min(n,items.length)},async()=>{
    while(next<items.length){const i=next++;out[i]=await fn(items[i])}
  }));
  return out;
}
async function validatedCandidates(subs,langs,baseUrl,extra,type,id,limit=4,runtimeMin=0){
  const ranked=rankedCandidates(subs,langs,extra,type,id);
  const empty=[];empty.degraded=false;empty.hasGood=false;
  empty.rankedCount=ranked.length;empty.rankedCandidates=ranked;
  empty.downloadedIds=new Set();empty.okCount=0;empty.failures=0;empty.scanned=0;
  if(!ranked.length)return empty;
  // v0.5.6 traffic discipline. The old scan downloaded 16 PT + 8 EN in
  // parallel with up to 2 retry rounds per failure: dozens of requests
  // per list, which tripped OpenSubtitles' rate limit by itself, and
  // then every validation failed and the list came back empty even
  // though PT candidates existed. Now: tiny batches (4 PT / 2 EN),
  // concurrency 2, NO retries, stop the moment enough distinct good
  // entries exist, and stop at the first sign of throttling. Typical
  // cost is 4 downloads for a PT list (was 16 PT + 8 EN before retries).
  const batchSize=2, maxScan=limit>1?10:6;
  const pool=[];let idx=0,failures=0,scanned=0;
  while(idx<ranked.length&&idx<maxScan){
    const batch=ranked.slice(idx,idx+batchSize);idx+=batch.length;scanned+=batch.length;
    const results=await mapPool(batch,2,r=>fetchSrtDetailed(r.c,baseUrl));
    let batchFailures=0,throttled=false;
    batch.forEach((r,i)=>{
      const {text,status,mojibake}=results[i];
      if(text){
        empty.downloadedIds.add(String(r.c.id));
        // Parse once and drop the full text: retaining up to 10 files
        // of 5MB per concurrent list request was pure memory pressure;
        // only hash/stats/score are needed from here on.
        const blocks=parse(text),stats=srtStatsFromBlocks(blocks);
        // Direct PT URLs cannot be cleaned server-side, so content
        // defects the player WILL see must cost ranking here: raw
        // mojibake (decodeSrt repairs it for validation, masking it),
        // ad/credit blocks, and HI bracket-heavy files whose release
        // name hid the HI flag (live Frieren pt2 mojibake x334,
        // Bear pt3/pt4 9 ad blocks, Squid Game pt3 36% HI blocks).
        const adCount=blocks.filter(b=>/(www\.|https?:\/\/|\S+@\S+\.(com|net|org|pt)|opensubtitles|allsubs|addic7ed)/i.test(b[1])).length;
        const hiRatio=blocks.length?blocks.filter(b=>/^\[.*\]$|^\(.*\)$|♪/.test(b[1].trim())).length/blocks.length:0;
        const moji=mojibake||0;
        // Empty cues: parse() silently drops timing blocks with no
        // text, so stats looked fine while the direct file the
        // player receives is full of empty cues (live Spirited
        // Away pt1: 246/1331). Count them in the raw text.
        const rawParts=text.replace(/^\uFEFF/,'').replace(/\r/g,'').trim().split(/\n\s*\n/);
        let emptyCues=0;const seenBlk=new Set();let dupBlocks=0;
        for(const part of rawParts){
          const lines=part.trim().split('\n');const ti=lines.findIndex(x=>x.includes('-->'));
          if(ti<0)continue;
          if(!cleanText(lines.slice(ti+1).join(' ').replace(/\{[^}]+\}/g,'')))emptyCues++;
        }
        for(const b of blocks){const k=b[0]+'|'+b[1].toLowerCase();
          if(seenBlk.has(k))dupBlocks++;seenBlk.add(k)}
        const emptyRatio=rawParts.length?emptyCues/rawParts.length:0;
        const defect=(moji>=10?600:0)+(adCount>=3?300:adCount*60)+(hiRatio>0.25?300:0)
          +(emptyRatio>0.05?600:emptyRatio>0.01?150:0)+(dupBlocks>=5?150:0);
        pool.push({cand:r,
          hash:crypto.createHash('sha1').update(blocks.map(b=>b.join('|')).join('\n')).digest('hex'),
          total:r.score+contentScoreStats(stats,type,runtimeMin)-defect,
          plausible:plausibleStats(stats,type,runtimeMin)&&moji<10&&emptyRatio<=0.1,stats,defect});
      }else{
        failures++;batchFailures++;
        if(status===403||status===429)throttled=true;
      }
    });
    // Enough distinct complete entries: stop, do not download more.
    // Completeness/density are judged within what was scanned; the
    // sync score already pushes split/forced files far down the
    // ranking, so a top batch of only half-files is not a realistic
    // failure mode worth 12 extra downloads on every request.
    const goodHashes=new Set(completeOnly(pool,runtimeMin).map(x=>x.hash));
    if(goodHashes.size>=limit)break;
    // Throttled, or a whole batch failed server-side/network-side:
    // asking for more candidates only deepens the limit. The caller
    // falls back to offering the best-ranked entries unvalidated.
    if(throttled)break;
    if(batchFailures===batch.length&&results.some(r=>!r.text&&(r.status===0||r.status>=500)))break;
    // Dead links / invalid content only: try the next small batch.
  }
  const good=completeOnly(pool,runtimeMin);
  const seen=new Set(),out=[];
  for(const x of (good.length?good:pool).sort((a,b)=>b.total-a.total)){
    if(seen.has(x.hash))continue;seen.add(x.hash);out.push(x);
    if(out.length>=limit)break;
  }
  out.hasGood=good.length>0;
  out.degraded=failures>0&&out.length<Math.min(limit,ranked.length);
  out.okCount=pool.length;out.failures=failures;out.scanned=scanned;
  out.rankedCount=ranked.length;
  out.rankedCandidates=ranked;
  out.downloadedIds=empty.downloadedIds;
  console.log('validação',langs.join('/'),id,'candidatos',ranked.length,
    'downloads',scanned,'ok',pool.length,'falhas',failures,'boas',out.length,
    out.degraded?'(degradado)':'');
  return out;
}
function completeOnly(pool,runtimeMin){
  const plaus=pool.filter(x=>x.plausible&&x.stats);
  if(!plaus.length)return [];
  const lasts=plaus.map(x=>x.stats.last).sort((a,b)=>a-b);
  const median=lasts[Math.floor(lasts.length/2)]||0;
  // One double-length outlier must not define completeness and
  // exclude every normal file as a relative half (live Office).
  const maxLast=(median>0&&lasts[lasts.length-1]>median*1.6&&lasts.length>=3)
    ?median:lasts[lasts.length-1];
  // Absolute completeness vs known runtime: relative-only passed when
  // EVERY candidate was a half (live Two Towers: 4 entries ending
  // ~60min of a 179min film). 75% allows credits/dialogue ending early;
  // no upper bound (extended editions legitimately exceed runtime).
  const floor=runtimeMin?runtimeMin*60*0.75:0;
  const complete=plaus.filter(x=>x.stats.last>=Math.max(maxLast*0.8,floor)&&x.stats.last<=maxLast*1.6&&x.stats.first<=maxLast*0.15);
  // A file spanning the whole episode at half the dialogue density of
  // the others is forced/sparse (live: Grey's S10E1 pt4, 734 blocks vs
  // 1485 over the same 85min) - drop it when denser alternatives exist.
  const maxPerMin=Math.max(...complete.map(x=>x.stats.perMin),0);
  const dense=complete.filter(x=>x.stats.perMin>=maxPerMin*0.5);
  const base=dense.length?dense:complete;
  // Ad/HI/empty-cue-heavy files are not "good" when a cleaner
  // complete alternative was scanned (live GOT pt4 5 ad blocks,
  // Prestige pt4 3, Rick and Morty pt1-4 3 each - the latter stay
  // only because every scanned candidate was ad-heavy).
  const clean=base.filter(x=>(x.defect||0)<300);
  return clean.length?clean:base;
}
async function bestCandidate(subs,langs,baseUrl,extra,type,id){
  const v=await validatedCandidates(subs,langs,baseUrl,extra,type,id,1);
  if(v.length)console.log('candidato',langs.join('/'),v[0].cand.c.id,'score',Math.round(v[0].total),
    v[0].cand.why.join(','),String(v[0].cand.c.movieReleaseName||'').replace(/\s+/g,' ').slice(0,120));
  return v[0]||null;
}
// Cache the OpenSubtitles list for 6h (subtitle catalogues barely
// change; every avoided list fetch is traffic Render's IP does not
// spend). Stale entries are kept up to 24h and served if a refresh
// fails, so a throttled list endpoint degrades to yesterday's list
// instead of an empty one. Concurrent identical requests share one fetch.
const runtimeCache=new Map(),runtimeInflight=new Map();
async function runtimeMinutes(type,id){
  const k=type+'|'+id,hit=runtimeCache.get(k);
  if(hit&&Date.now()-hit.at<hit.ttl){
    runtimeCache.delete(k);runtimeCache.set(k,hit); // LRU touch
    return hit;
  }
  if(!runtimeInflight.has(k))
    runtimeInflight.set(k,runtimeMinutesInner(type,id,k)
      .finally(()=>runtimeInflight.delete(k)));
  return runtimeInflight.get(k);
}
async function runtimeMinutesInner(type,id,k){
  const imdb=id.split(':')[0];
  const base=(process.env.CINEMETA_BASE_URL||'https://v3-cinemeta.strem.io').replace(/\/$/,'');
  let min=0,ok=false,tvdb=0,name='';
  try{
    const r=await fetchT(`${base}/meta/${type}/${imdb}.json`,{},4000);
    if(r.ok){const meta=(await jsonCapped(r,5*1024*1024)).meta||{};ok=true;tvdb=parseInt(meta.tvdb_id,10)||0;name=String(meta.name||'').slice(0,200);
      if(type==='series'&&Array.isArray(meta.videos)){
        const [,se,ep]=id.split(':');
        const v=meta.videos.find(v=>v&&+v.season===+se&&+v.episode===+ep);
        min=parseInt(v&&v.runtime,10)||0;
      }
      // Series meta.runtime is a series-level figure (live Stranger Things
      // 65min vs 47min episode) and Cinemeta episode entries carry no
      // runtime at all, so min was always 0 for series and the
      // completeness floor never applied (all-half PT would validate).
      // 0.8x series runtime keeps that episode complete (floor 39min
      // vs last ~46min) while still rejecting half-episodes.
      if(!min)min=Math.round((parseInt(meta.runtime,10)||0)*(type==='series'?0.8:1));
    }else if(r.body)r.body.cancel().catch(()=>{});
  }catch(e){}
  // A transient failure must not disable the completeness floor for
  // 24h: cache failures for 10 minutes only.
  const out={min,tvdb,name};cacheSet(runtimeCache,k,{at:Date.now(),...out,ttl:ok?24*3600*1000:10*60*1000},100);
  return out;
}
const LIST_TTL=6*3600*1000,LIST_STALE=24*3600*1000;
const listCache=new Map(),listInflight=new Map(),validCache=new Map(),validInflight=new Map();
async function osList(type,id,extra){
  const k=type+'|'+id+'|'+extra,hit=listCache.get(k);
  if(hit&&Date.now()-hit.at<LIST_TTL){
    listCache.delete(k);listCache.set(k,hit); // LRU touch
    return hit.subs;
  }
  if(!listInflight.has(k))
    listInflight.set(k,osListInner(type,id,extra,k,hit).finally(()=>listInflight.delete(k)));
  return listInflight.get(k);
}
async function osListInner(type,id,extra,k,stale){
  // With a videoHash, OpenSubtitles returns a short hash-filtered list;
  // merge it with the plain list so scoring still sees every candidate,
  // while hash matches (m!=='i') win through their score bonus.
  let subs=[];
  if(extra){
    const [a,b]=await Promise.all([
      openSubtitlesList(type,id,extra).catch(e=>{console.log('lista falhou',e.message);return[]}),
      openSubtitlesList(type,id,'').catch(()=>[])]);
    const seen=new Set();
    for(const c of [...a,...b]){const k=c.id||c.url;if(seen.has(k))continue;seen.add(k);subs.push(c)}
  }else{
    try{subs=await openSubtitlesList(type,id,'')}catch(e){console.log('lista falhou',e.message)}
  }
  if(subs.length){
    cacheSet(listCache,k,{at:Date.now(),subs},50);
    return subs;
  }
  // Refresh failed/empty: serve stale (up to 24h) rather than nothing,
  // and back the timestamp off so the next retry is in ~10min, not on
  // every player request against a throttled endpoint.
  if(stale&&Date.now()-stale.at<LIST_STALE){
    stale.at=Date.now()-LIST_TTL+10*60*1000;
    console.log('lista stale servida',id);
    return stale.subs;
  }
  return subs; // genuinely empty: never cached, next request retries
}
function decodeSrt(buf,entry){
  // OpenSubtitles declares the original encoding (often CP1252) but the
  // download is already converted to UTF-8; trusting the declaration
  // double-encodes accents (discussão -> discussÃ£o). UTF-8 first,
  // windows-1252 only when the bytes are not valid UTF-8.
  let text;
  try{text=new TextDecoder('utf-8',{fatal:true}).decode(buf)}
  catch(e){try{return new TextDecoder('windows-1252').decode(buf)}catch(_){return buf.toString('utf8')}}
  // Repair already double-encoded text (Ã£, Ã©, ...) when it round-trips.
  if((text.match(/Ã[\u0080-\u00BF]/g)||[]).length>=3){
    try{
      const fixed=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.from(text,'latin1'));
      if((fixed.match(/Ã[\u0080-\u00BF]/g)||[]).length<(text.match(/Ã[\u0080-\u00BF]/g)||[]).length)
        return fixed;
    }catch(e){}
  }
  return text;
}
// Detailed variant reports the HTTP status so validation can tell a
// rate limit (403/429/5xx/network: stop asking) from a dead link
// (404/invalid content: the next candidate may still work).
async function fetchSrtDetailed(entry,baseUrl,signal){
  try{return await osSlot(()=>fetchSrtInner(entry,baseUrl,signal))}
  catch(e){return {text:null,status:e.code==='QUEUE_FULL'?429:0}}
}
async function fetchSrt(entry,baseUrl,signal){return (await fetchSrtDetailed(entry,baseUrl,signal)).text}
async function fetchSrtInner(entry,baseUrl,signal){
  try{
    // SSRF guard: candidate URLs come from the upstream list payload.
    // Server-side downloads must obey the same host allowlist as the
    // direct URLs handed to players, and redirects are followed
    // manually so a 302 to an internal address is never fetched.
    let resolved;
    try{resolved=new URL(entry.url,baseUrl).toString()}
    catch(e){return {text:null,status:404}} // dead candidate, try the next
    let url=directSubUrl({url:resolved});
    // Blocked by the allowlist = dead candidate (404 semantics), NOT a
    // network/throttle failure: validation must move on to the next
    // batch instead of aborting the whole scan.
    if(!url)return {text:null,status:404};
    let s=null;
    for(let hop=0;hop<=3;hop++){
      s=await fetchT(url,{...(signal?{signal}:{}),redirect:'manual'},6000);
      if(![301,302,303,307,308].includes(s.status))break;
      const loc=s.headers.get('location');
      if(s.body)s.body.cancel().catch(()=>{});
      if(!loc||hop===3)return {text:null,status:s.status};
      try{url=directSubUrl({url:new URL(loc,url).toString()})}
      catch(e){return {text:null,status:404}}
      if(!url)return {text:null,status:404};
    }
    if(!s.ok||!s.body)return {text:null,status:s.status};
    const buf0=await readCapped(s,5*1024*1024);
    if(!buf0)return {text:null,status:s.status};
    let buf=buf0;
    if(buf.length>2&&buf[0]===0x1f&&buf[1]===0x8b)buf=zlib.gunzipSync(buf,{maxOutputLength:5*1024*1024});
    if(buf.length>2&&buf[0]===0x50&&buf[1]===0x4b)return {text:null,status:s.status}; // zip, not srt
    const t=decodeSrt(buf,entry);
    // Count double-encoding in the RAW bytes: decodeSrt repairs it
    // for server-side use, but a direct-URL player receives the raw
    // mojibake, so validation must see the unrepaired count.
    let mojibake=0;
    try{mojibake=(new TextDecoder('utf-8',{fatal:true}).decode(buf).match(/Ã[\u0080-\u00BF]/g)||[]).length}catch(e){}
    return {text:validSrt(t)?t:null,status:s.status,mojibake};
  }catch(e){return {text:null,status:e.code==='QUEUE_FULL'?429:0}}
}

// EN download for the IA entry: ONE retry on throttling, hard bound.
// v0.5.6 retried 4x per candidate across 8 candidates with growing
// backoff - that is what hung /srt past 60s. Failing in seconds with a
// clear error beats hanging the player; PT entries no longer come
// through here at all (direct URLs).
async function fetchSrtRetry(entry,baseUrl){
  for(let attempt=0;attempt<2;attempt++){
    const {text,status}=await fetchSrtDetailed(entry,baseUrl);
    if(text)return text;
    if(!(status===403||status===429||status>=500||status===0))return null;
    if(attempt<1){console.log('download legenda',entry.id,'status',status,'retry em 1500 ms');await sleep(1500)}
  }
  return null;
}
// Fallback across ranked candidates: memory/disk first (zero traffic),
// then sequential downloads with retry. A plausible complete file wins
// immediately; a merely valid one is kept as backup while a few more
// are tried. Never returns null while any candidate downloads.
async function fallbackRanked(subs,langs,base,extra,type,id,excludeId){
  const ranked=rankedCandidates(subs,langs,extra,type,id);
  let backup=null,tried=0;
  for(const r of ranked){
    if(tried>=3)break; // hard bound: IA EN fetch must fail fast, not hang
    const cid=String(r.c.id);
    if(excludeId&&cid===String(excludeId))continue;
    let text=null;
    if(!text){
      // Disk cache written during list validation for offered entries.
      const f=path.join(CACHE,cacheKey(type,id,extra,cid)+'.pt.srt');
      if(!langs.includes('en')){
        const c=readCachedSrt(f);if(c)return {text:c,cand:r,fromDisk:true};
      }
      tried++;
      text=await fetchSrtRetry(r.c,base);
    }
    if(!text)continue;
    if(langs.includes('en')&&!enUsable(text))continue; // absurd source: never translate
    if(plausibleSrt(text,type))return {text,cand:r};
    if(!backup)backup={text,cand:r};
    if(tried>=2&&backup)break;
  }
  return backup;
}
function writeCache(file,text){
  const tmp=file+'.'+process.pid+'.'+crypto.randomBytes(4).toString('hex')+'.tmp';
  fs.writeFileSync(tmp,text);fs.renameSync(tmp,file);
}
// Race- and size-safe disk-cache read (existsSync+statSync could throw
// if the pruner removed the file in between; a corrupt huge file must
// not be loaded whole into memory).
function readCachedSrt(file,maxAgeMs=30*24*3600*1000){
  try{
    const st=fs.statSync(file);
    if(Date.now()-st.mtimeMs>=maxAgeMs||st.size>5*1024*1024)return null;
    const text=fs.readFileSync(file,'utf8');
    return validSrt(text)?text:null;
  }catch(e){return null}
}
// Disk cache housekeeping: expired SRTs, orphaned progress files from
// crashed/failed translations and stale tmp files would otherwise grow
// without bound. Also cap the number of cached SRTs (oldest first).
async function pruneCache(){
  try{
    const now=Date.now(),srts=[];
    for(const name of await fs.promises.readdir(CACHE)){
      const file=path.join(CACHE,name);
      let st;try{st=await fs.promises.stat(file)}catch(e){continue}
      if(!st.isFile())continue;
      const age=now-st.mtimeMs;
      const expired=(name.endsWith('.pt.srt')&&age>30*24*3600*1000)
        ||(name.endsWith('.progress.json')&&age>24*3600*1000)
        ||(name.endsWith('.tmp')&&age>3600*1000);
      if(expired){await fs.promises.unlink(file).catch(()=>{});continue}
      if(name.endsWith('.pt.srt'))srts.push({file,mtime:st.mtimeMs});
    }
    srts.sort((a,b)=>a.mtime-b.mtime);
    for(const x of srts.slice(0,Math.max(0,srts.length-500)))
      await fs.promises.unlink(x.file).catch(()=>{});
  }catch(e){}
}
// Global cap on concurrent IA builds: distinct ids/cands are not
// deduped by the inflight map, so without this an unauthenticated
// burst could run unbounded parallel Gemini translations (quota and
// memory). Cache hits bypass the queue.
const translateSlot=makeSemaphore(2,6,5*60*1000);
// Aqua-green credit cue prepended to the IA SRT at serve time only
// (never written to the disk cache, so cached translations gain it
// without re-translating). No existing cue is shifted or altered -
// blocks are renumbered and otherwise preserved verbatim. Overlap:
// if the first dialogue cue starts late enough, the credit ends
// just before it (still >=1s on screen); if dialogue starts almost
// immediately, the credit keeps 0.5-4s and overlaps - SRT players
// stack simultaneous cues instead of dropping either.
const IA_CREDIT_TEXT='Legendas feitas por Inteligência Artificial by JG';
const IA_CREDIT_COLOR='#7FFFD4';
function withIaCredit(srt){
  if(typeof srt!=='string'||!srt.trim())return srt;
  if(srt.includes(IA_CREDIT_TEXT))return srt; // idempotent
  // Upgrade the v0.6.9 yellow/short credit if an old served copy is re-fed.
  srt=srt.replace('<font color="#FFFF00">Legendas feitas por IA by JG</font>',
    '<font color="'+IA_CREDIT_COLOR+'">'+IA_CREDIT_TEXT+'</font>');
  if(srt.includes(IA_CREDIT_TEXT))return srt;
  const blocks=[];
  let firstStart=Infinity;
  for(const raw of srt.replace(/^\uFEFF/,'').replace(/\r/g,'').trim().split(/\n\s*\n/)){
    const lines=raw.trim().split('\n');
    const ti=lines.findIndex(x=>x.includes('-->'));
    if(ti<0||ti>=lines.length-1)continue;
    const secs=timingSecs(lines[ti]);if(!secs)continue;
    firstStart=Math.min(firstStart,secs[0]);
    blocks.push([normTiming(lines[ti]),lines.slice(ti+1).join('\n')]);
  }
  if(!blocks.length)return srt;
  let end=4;
  if(firstStart>0.5&&firstStart<4&&firstStart-0.05-0.5>=1)end=firstStart-0.05;
  const fmt=x=>{const ms=Math.round(x*1000);const p=(n,l)=>String(n).padStart(l,'0');
    return p(Math.floor(ms/3600000),2)+':'+p(Math.floor(ms/60000)%60,2)+':'+
      p(Math.floor(ms/1000)%60,2)+','+p(ms%1000,3)};
  const credit=[fmt(0.5)+' --> '+fmt(end),
    '<font color="'+IA_CREDIT_COLOR+'">'+IA_CREDIT_TEXT+'</font>'];
  return [credit,...blocks].map((b,i)=>(i+1)+'\n'+b[0]+'\n'+b[1]).join('\n\n')+'\n';
}
// IA entry only: PT entries are direct OpenSubtitles URLs and never
// reach this code. Downloads the best EN candidate (bounded: chosen
// candidate, then up to 3 ranked fallbacks, 1 retry each) and
// translates with Gemini. Result cached on disk 30 days (without the
// credit cue; withIaCredit adds it on every serve).
async function buildSrt(type,id,extra,key,onSource,candId){
  const file=path.join(CACHE,key+'.pt.srt');
  const cached=readCachedSrt(file);
  if(cached)return withIaCredit(cached);
  return withIaCredit(await translateSlot(()=>buildSrtInner(type,id,extra,key,onSource,candId,file)));
}
async function buildSrtInner(type,id,extra,key,onSource,candId,file){
  const cached=readCachedSrt(file); // another build may have finished queued
  if(cached)return cached;
  const t0=Date.now();
  const base=(process.env.OPENSUBTITLES_ADDON||'https://opensubtitles-v3.strem.io').replace(/\/$/,'');
  const subs=await osList(type,id,extra);
  let en=null;
  if(candId&&String(candId).startsWith('ia:')){
    const enId=String(candId).slice(3);
    const entry=subs.find(c=>String(c.id)===enId&&['en','eng'].includes(String(c.lang||'').toLowerCase()));
    if(entry)en=await fetchSrtRetry(entry,base);
    if(en&&!enUsable(en)){console.log('candidato IA absurdo, a tentar outros EN',candId,id);en=null}
    if(!en)console.log('candidato IA falhou, a tentar outros EN',candId,id);
  }
  if(!en&&process.env.SUBTITLE_SOURCE_URL){
    const [imdb,season,episode]=id.split(':');
    const url=process.env.SUBTITLE_SOURCE_URL.replace('{imdb}',imdb)
      .replace('{season}',season||'').replace('{episode}',episode||'');
    try{const r=await fetchT(url);if(r.ok){
      const buf=await readCapped(r,5*1024*1024);
      if(buf){const t=decodeSrt(buf,null);
        if(validSrt(t)&&enUsable(t))en=t;}}
      else if(r.body)r.body.cancel().catch(()=>{})}catch(e){}
  }
  if(!en){
    const chosen=candId&&String(candId).startsWith('ia:')?String(candId).slice(3):null;
    const hit=await fallbackRanked(subs,['en'],base,extra,type,id,chosen);
    if(hit)en=hit.text;
  }
  if(!en){if(onSource)onSource(false);throw new Error('sem legenda inglesa para traduzir')}
  if(onSource)onSource(true);
  console.log('inglesa obtida',id,Date.now()-t0,'ms, a traduzir');
  const translated=await translateSrt(en,key);
  if(!validSrt(translated))throw new Error('tradução inválida');
  // A full/read-only disk must not fail a translation that succeeded.
  try{writeCache(file,translated)}catch(e){console.log('cache escrita falhou',e.message)}
  console.log('pronta',id,Date.now()-t0,'ms');
  return translated;
}
function cacheKey(type,id,extra,candId){
  const suffix=extra?'-'+crypto.createHash('sha1').update(extra).digest('hex').slice(0,10):'';
  return (type+'-'+id).replace(/[^a-zA-Z0-9-]/g,'_')+suffix+(candId?'-c'+String(candId).replace(/[^a-zA-Z0-9]/g,'').slice(0,64):'')+'-v7';
}
// In-flight dedupe for IA translations (concurrent picks share one).
const inflight=new Map();
function getSrt(type,id,extra,candId){
  const key=cacheKey(type,id,extra,candId);
  if(!inflight.has(key)){
    let resolveSource;const source=new Promise(r=>resolveSource=r);
    const p=buildSrt(type,id,extra,key,resolveSource,candId).finally(()=>inflight.delete(key));
    p.catch(()=>{resolveSource(false)}); // prefetch errors surface on the real request
    p.source=source;
    inflight.set(key,p);
  }
  return inflight.get(key);
}
// Only hand out direct URLs on known OpenSubtitles/Stremio hosts
// (https). Anything else in the list payload is ignored, never proxied.
function directSubUrl(c){
  try{
    const u=new URL(c.url);
    // Test mocks point OPENSUBTITLES_ADDON at a local origin; accept
    // candidate URLs on that same origin (never set in production).
    if(process.env.OPENSUBTITLES_ADDON){
      try{if(u.origin===new URL(process.env.OPENSUBTITLES_ADDON).origin)return u.toString()}catch(e){}
    }
    if(u.protocol!=='https:')return null;
    if(u.port&&u.port!=='443')return null;
    if(!/(^|\.)strem\.io$/i.test(u.hostname)&&!/(^|\.)opensubtitles\.org$/i.test(u.hostname))return null;
    u.username='';u.password=''; // never propagate embedded credentials
    for(const k of [...u.searchParams.keys()])if(/api_?key/i.test(k))u.searchParams.delete(k);
    return u.toString();
  }catch(e){return null}
}
// --- Extra sources (never block the main list) -------------------------
// Gestdown/Subvault: public, no key, series only (Addic7ed mirror).
// SubDL: only when SUBDL_API_KEY is set in the host panel; without it
// the source is completely inactive. Both are raced against a short
// deadline, cached 6h (negative 1h), and back off globally on
// 429/5xx. Gestdown entries are direct provider URLs; SubDL entries
// are signed proxy paths (their URLs embed the api_key). Main PT
// ranking unchanged.
const extraCache=new Map(),extraInflight=new Map();
let gestdownBackoffUntil=0,subdlBackoffUntil=0;
const subdlDiag={lastAt:null,lastStatus:'never',lastError:null,lastCount:0,lastUsable:0,lastZipOnly:0,lastDropAt:null,lastDropReason:null,lastDownloadStatus:null,lastSurvived:null,lastOutcomes:[]};
function extraRace(p,ms=6000){
  return Promise.race([p.catch(()=>[]),sleep(ms).then(()=>[])]);
}
async function extraJson(url,headers){
  const r=await fetchT(url,{headers:{Accept:'application/json',...headers}},8000);
  if(!r.ok){if(r.body)r.body.cancel().catch(()=>{});
    const e=new Error('extra '+r.status);e.status=r.status;
    const ra=r.headers.get('retry-after');
    if(ra)e.retryMs=isNaN(+ra)?Math.max(0,Date.parse(ra)-Date.now()):+ra*1000;
    throw e}
  return jsonCapped(r,2*1024*1024);
}
function versionScore(version,extra){
  const name=normName(version),file=normName(extraParams(extra).filename||'');
  let score=0;
  if(/web|bluray|blu ray/.test(name))score+=30;
  if(/dvdrip|hdtv|xvid/.test(name))score-=20;
  if(file)for(const tok of ['web dl','webrip','bluray','1080p','720p','2160p','x264','x265','hevc','amzn','nf'])
    if((' '+file+' ').includes(' '+tok+' ')&&(' '+name+' ').includes(' '+tok+' '))score+=40;
  return score;
}
async function gestdownInner(type,id,extra){
  if(type!=='series'||Date.now()<gestdownBackoffUntil)return [];
  const [,se,ep]=id.split(':');
  const meta=await runtimeMinutes(type,id);
  const bases=process.env.GESTDOWN_BASE_URL?[process.env.GESTDOWN_BASE_URL.replace(/\/$/,'')]
    :['https://api.gestdown.info','https://api.subvault.tv'];
  for(const base of bases){
    try{
      let show=null;
      if(meta.tvdb){
        const d=await extraJson(`${base}/shows/external/tvdb/${meta.tvdb}`);
        show=(d.shows||[])[0]||null;
      }
      if(!show&&meta.name){
        const d=await extraJson(`${base}/shows/search/${encodeURIComponent(meta.name)}`);
        const shows=d.shows||[];
        show=shows.find(x=>normName(x.name)===normName(meta.name))||null;
      }
      if(!show||!/^[A-Za-z0-9_-]{1,64}$/.test(String(show.id)))continue;
      const out=[];
      for(const [lang,penalty] of [['Portuguese',0],['Portuguese (Brazilian)',-200]]){
        const d=await extraJson(`${base}/subtitles/get/${show.id}/${+se}/${+ep}/${encodeURIComponent(lang)}`);
        const subs=(d.matchingSubtitles||d.subtitles||[])
          .filter(x=>x&&x.completed!==false&&(x.downloadUri||x.download))
          .map(x=>({x,score:penalty+(x.hearingImpaired?-250:0)+versionScore(x.version,extra)}))
          .sort((a,b)=>b.score-a.score);
        for(const {x} of subs){
          let u;try{u=new URL(x.downloadUri||x.download,base)}catch(e){continue}
          if(u.origin!==new URL(base).origin)continue;
          if(!/^\/subtitles\/download\/[A-Za-z0-9_-]+$/.test(u.pathname))continue;
          out.push({id:'legendas-ia-gd'+(out.length+1),url:'/srt/gestdown/'+u.hostname+u.pathname+'.srt',lang:'por'});
          if(out.length>=4)return out;
        }
      }
      return out;
    }catch(e){
      if(e.status===429||e.status>=500)
        gestdownBackoffUntil=Date.now()+Math.min(3600000,Math.max(60000,e.retryMs||300000));
      // try mirror base next
    }
  }
  return [];
}

// --- SubDL signed proxy (key never leaves the server) -----------------
// Upstream SubDL file URLs embed ?api_key=...; handing them to the
// player exposed the key to anyone who opened the subtitle list.
// Entries now carry an HMAC-signed, expiring token over the key-free
// URL. The proxy re-adds the key server-side, validates the host on
// every redirect hop, caps the body, and caches the cleaned SRT.
const subdlProxyCache=new Map(),subdlProxyInflight=new Map();
const subdlSlot=makeSemaphore(1,20,15000); // serial: parallel sd downloads hit 429 live
function subdlRedact(v){
  let t=String(v==null?'':v);
  const k=process.env.SUBDL_API_KEY;
  if(k)t=t.split(k).join('[redacted]');
  return t.replace(/api_key=[^&\s"']+/gi,'api_key=[redacted]');
}
function subdlAllowedUrl(u){
  try{
    if(!(u instanceof URL))u=new URL(String(u));
    const base=process.env.SUBDL_BASE_URL;
    const testOrigin=base&&u.origin===new URL(base).origin;
    if(!testOrigin){
      if(u.protocol!=='https:')return null;
      if(u.port&&u.port!=='443')return null;
      if(!/(^|\.)subdl\.com$/i.test(u.hostname))return null;
    }
    if(/\.(zip|rar|7z)$/i.test(u.pathname))return null;
    const out=new URL(u.toString());
    out.username='';out.password='';
    // Strip the key (and any param whose value IS the key) before the
    // URL is signed: the token payload is only base64, not encrypted.
    const key=process.env.SUBDL_API_KEY;
    for(const [k,v] of [...out.searchParams.entries()])
      if(/api_?key/i.test(k)||(key&&v===key))out.searchParams.delete(k);
    return out;
  }catch(e){return null}
}
function subdlSecret(){
  const key=process.env.SUBDL_API_KEY;
  if(!key)return null;
  return crypto.createHash('sha256').update('legendas-subdl-proxy-v1:'+key).digest();
}
function subdlProxyPath(rawUrl){
  const secret=subdlSecret();if(!secret)return null;
  const u=subdlAllowedUrl(rawUrl);if(!u)return null;
  const payload=Buffer.from(JSON.stringify({u:u.toString(),
    exp:Date.now()+7*24*3600*1000})).toString('base64url');
  const sig=crypto.createHmac('sha256',secret).update(payload).digest('base64url');
  return '/srt/subdl/'+payload+'.'+sig+'.srt';
}
function subdlVerifyToken(token){
  const secret=subdlSecret();if(!secret)return null;
  const m=/^([A-Za-z0-9_-]{10,4096})\.([A-Za-z0-9_-]{20,128})$/.exec(String(token||''));
  if(!m)return null;
  const expect=crypto.createHmac('sha256',secret).update(m[1]).digest();
  let got;try{got=Buffer.from(m[2],'base64url')}catch(e){return null}
  if(got.length!==expect.length||!crypto.timingSafeEqual(got,expect))return null;
  let d;try{d=JSON.parse(Buffer.from(m[1],'base64url').toString('utf8'))}catch(e){return null}
  if(!d||typeof d.u!=='string'||!(d.exp>Date.now())||d.exp>Date.now()+8*24*3600*1000)return null;
  return subdlAllowedUrl(d.u);
}
async function fetchSubdlSrt(token){
  const target=subdlVerifyToken(token);
  if(!target)return null;
  const cacheId=crypto.createHash('sha256').update(target.toString()).digest('hex');
  const hit=subdlProxyCache.get(cacheId);
  if(hit&&Date.now()-hit.at<6*3600*1000)return hit.text;
  const file=path.join(CACHE,'subdl-'+cacheId.slice(0,32)+'.pt.srt');
  const disk=readCachedSrt(file,7*24*3600*1000);
  if(disk){cacheSet(subdlProxyCache,cacheId,{at:Date.now(),text:disk},50);return disk}
  if(!subdlProxyInflight.has(cacheId)){
    subdlProxyInflight.set(cacheId,subdlSlot(async()=>{
      let url=new URL(target.toString());
      url.searchParams.set('api_key',process.env.SUBDL_API_KEY);
      let r=null;
      for(let hop=0;hop<=3;hop++){
        r=await fetchT(url.toString(),{redirect:'manual',
          headers:{Accept:'application/x-subrip,text/vtt,text/plain,*/*'}},15000);
        if(![301,302,303,307,308].includes(r.status))break;
        const loc=r.headers.get('location');
        if(r.body)r.body.cancel().catch(()=>{});
        if(!loc||hop===3)throw new Error('subdl redirect');
        const next=subdlAllowedUrl(new URL(loc,url));
        if(!next)throw new Error('subdl redirect host blocked');
        url=next;url.searchParams.set('api_key',process.env.SUBDL_API_KEY);
      }
      if(!r.ok||!r.body){const ra=r.headers.get('retry-after');
        if(r.body)r.body.cancel().catch(()=>{});
        const e=new Error('subdl download '+r.status);e.status=r.status;
        if(ra)e.retryMs=isNaN(+ra)?Math.max(0,Date.parse(ra)-Date.now()):+ra*1000;
        throw e}
      const buf0=await readCapped(r,5*1024*1024);
      if(!buf0)throw new Error('subdl demasiado grande');
      let buf=buf0;
      if(buf.length>2&&buf[0]===0x1f&&buf[1]===0x8b)
        buf=zlib.gunzipSync(buf,{maxOutputLength:5*1024*1024});
      if(buf.length>2&&buf[0]===0x50&&buf[1]===0x4b)throw new Error('subdl zip');
      const text=decodeSrt(buf,null);
      if(!validSrt(text))throw new Error('subdl srt inválido');
      const cleaned=cleanSrt(text);
      const out=validSrt(cleaned)?cleaned:normalizeSrt(text);
      cacheSet(subdlProxyCache,cacheId,{at:Date.now(),text:out},50);
      try{writeCache(file,out)}catch(e){}
      return out;
    }).finally(()=>subdlProxyInflight.delete(cacheId)));
  }
  return subdlProxyInflight.get(cacheId);
}

function subdlLang(v,fallback){
  const x=String(v||'').trim().toUpperCase().replace(/[\s-]+/g,'_');
  if(x==='PT'||x==='POR'||x==='PORTUGUESE'||x==='PORTUGUES'||x==='PT_PT')return 'PT';
  if(x==='BR_PT'||x==='PT_BR'||x==='POB'||x.includes('BRAZIL')||x.includes('BRASIL'))return 'BR_PT';
  return fallback||null;
}
async function subdlInner(type,id,extra){
  const key=process.env.SUBDL_API_KEY;
  const done=(list,status,error,count,zipOnly)=>{
    subdlDiag.lastAt=new Date().toISOString();subdlDiag.lastStatus=status;
    subdlDiag.lastError=error?subdlRedact(error).slice(0,160):null;
    subdlDiag.lastCount=count||0;subdlDiag.lastUsable=list.length;subdlDiag.lastZipOnly=zipOnly||0;
    list.ok=status==='ok';return list;
  };
  if(!key)return done([],'no-key');
  if(Date.now()<subdlBackoffUntil)return done([],'backoff','backoff until '+new Date(subdlBackoffUntil).toISOString());
  const [imdb,se,ep]=id.split(':');
  const base=(process.env.SUBDL_BASE_URL||'https://api.subdl.com').replace(/\/$/,'');
  const rows=[];let total=0,zipOnly=0,lastErr=null,anyOk=false;
  // Query PT and BR_PT separately: top-level rows carry no language
  // field (docs example), and unpack_files only exists for packs, so
  // a combined query left lang unknown and every row was dropped.
  for(const qlang of ['PT','BR_PT']){ if(rows.length>=2)break;
    const q=new URLSearchParams({api_key:key,imdb_id:imdb,languages:qlang,
      subs_per_page:'30',unpack:'1',releases:'1',client:'stremio',type:type==='series'?'tv':'movie'});
    if(type==='series'){q.set('season_number',String(+se));q.set('episode_number',String(+ep))}
    let d;
    try{d=await extraJson(`${base}/api/v1/subtitles?${q}`)}
    catch(e){
      lastErr='http '+(e.status||e.message||'erro');
      if(e.status===429||e.status>=500||e.status===401||e.status===403)
        subdlBackoffUntil=Date.now()+(e.retryMs?Math.min(3600000,Math.max(5000,e.retryMs)):300000);
      if(e.status===429||e.status===401||e.status===403)break; // don't burn a second query
      continue;
    }
    if(!d||d.status===false){lastErr=String((d&&d.error)||'status false');continue}
    anyOk=true;
    for(const s of (Array.isArray(d.subtitles)?d.subtitles:[]).slice(0,60)){
      if(!s)continue;total++;
      if(type==='series'&&s.season!=null&&+s.season!==+se)continue;
      if(type==='series'&&s.episode!=null&&+s.episode!==+ep&&!s.full_season)continue;
      const files=(Array.isArray(s.unpack_files)?s.unpack_files:[])
        .filter(f=>f&&(f.url||f.download_url)
          &&subdlLang(f.language,qlang)===qlang
          &&(type!=='series'||f.episode==null||+f.episode===+ep)
          &&!/^(zip|rar|7z)$/i.test(String(f.format||'')));
      const epRe=new RegExp('s0?'+(+se)+'e0?'+(+ep)+'\\b','i');
      const file=files.find(f=>epRe.test(String(f.name||f.file_name||'')))
        ||files.find(f=>/\.(srt|vtt)$/i.test(String(f.name||f.file_name||''))||/^(srt|vtt)$/i.test(String(f.format||'')))
        ||files[0];
      const lang=subdlLang(s.lang||s.language||(file&&file.language),qlang);
      if(lang!==qlang)continue;
      let raw=file&&(file.url||file.download_url);
      if(!raw&&s.url&&!/\.(zip|rar|7z)($|\?)/i.test(s.url))raw=s.url;
      if(!raw){zipOnly++;continue}
      let u;
      try{u=new URL(String(raw).startsWith('http')?raw:'https://dl.subdl.com'+(String(raw).startsWith('/')?raw:'/'+raw))}
      catch(e){continue}
      const proxyPath=subdlProxyPath(u.toString());
      if(!proxyPath)continue;
      let score=(lang==='PT'?0:-200)+((s.hi||(file&&file.hi))?-250:0)+versionScore(s.release_name||(file&&file.release_name),extra);
      const fps=parseFloat(s.fps)||0;
      if(Math.abs(fps-23.976)<0.01)score+=80;else if(fps===25)score-=80;
      rows.push({url:proxyPath,dedupe:subdlAllowedUrl(u.toString()).toString(),score,lang});
    }
  }
  rows.sort((a,b)=>b.score-a.score);
  const seen=new Set(),out=[];
  for(const r of rows){
    if(seen.has(r.dedupe||r.url))continue;seen.add(r.dedupe||r.url);
    out.push({id:'legendas-ia-sd'+(out.length+1),url:r.url,lang:'por'});
    if(out.length>=4)break; // backfill candidates; validation caps survivors
  }
  if(!anyOk)return done(out,'error',lastErr||'sem resposta',total,zipOnly);
  return done(out,out.length?'ok':(zipOnly?'zip-only':'empty'),lastErr,total,zipOnly);
}
function extraEntries(type,id,extra){
  // Cache key carries the build version: a deploy invalidates every
  // cached extra list, so a negative result from an older build (or
  // from before the SubDL key existed) can never persist.
  const k=manifest.version+'|'+type+'|'+id+'|'+extra+'|'+(process.env.SUBDL_API_KEY?'sd':'nosd');
  const hit=extraCache.get(k);
  if(hit&&Date.now()-hit.at<hit.ttl)return Promise.resolve(hit.list);
  if(!extraInflight.has(k)){
    extraInflight.set(k,(async()=>{
      const [gd,sd]=await Promise.all([
        gestdownInner(type,id,extra).catch(()=>[]),
        subdlInner(type,id,extra).catch(()=>[])]);
      const list=[...gd,...sd];
      // Long cache only when SubDL actually answered ok (or is not
      // configured). A SubDL error/empty masked by Gestdown entries
      // used to be cached 6h; now it retries in 10 minutes.
      const sdOk=!process.env.SUBDL_API_KEY||sd.ok;
      cacheSet(extraCache,k,{at:Date.now(),list,ttl:(list.length&&sdOk)?LIST_TTL:600000},50);
      if(list.length)console.log('fontes extra',id,list.map(x=>x.id).join(','));
      return list;
    })().finally(()=>extraInflight.delete(k)));
  }
  return extraRace(extraInflight.get(k));
}

// --- Gestdown proxy + extra-source content validation (v0.6.6) -------
// Audit 23 Dec: gd direct files were non-UTF8 in 7/18 and one was an
// empty 200; sd/gd offered halves and 23% of sd entries 502'd on open.
// Extras are now downloaded once at list time (cached), checked for
// plausibility/completeness/duplicates, and broken ones are dropped
// instead of offered. Gestdown is served through this proxy cleaned
// to UTF-8 like SubDL.
const gestdownCache=new Map(),gestdownInflight=new Map();
const GESTDOWN_HOSTS=new Set(['api.gestdown.info','api.subvault.tv']);
async function fetchGestdownSrt(host,dlId){
  if(!GESTDOWN_HOSTS.has(host)||!/^[A-Za-z0-9_-]{1,128}$/.test(dlId))return null;
  const cacheId=host+'/'+dlId;
  const hit=gestdownCache.get(cacheId);
  if(hit&&Date.now()-hit.at<6*3600*1000)return hit.text;
  const file=path.join(CACHE,'gestdown-'+crypto.createHash('sha256').update(cacheId).digest('hex').slice(0,32)+'.pt.srt');
  const disk=readCachedSrt(file,7*24*3600*1000);
  if(disk){cacheSet(gestdownCache,cacheId,{at:Date.now(),text:disk},50);return disk}
  if(!gestdownInflight.has(cacheId)){
    gestdownInflight.set(cacheId,(async()=>{
      const r=await fetchT('https://'+host+'/subtitles/download/'+dlId,
        {headers:{Accept:'application/x-subrip,text/plain,*/*'}},10000);
      if(!r.ok||!r.body){if(r.body)r.body.cancel().catch(()=>{});
        const e=new Error('gestdown download '+r.status);e.status=r.status;throw e}
      const buf0=await readCapped(r,5*1024*1024);
      if(!buf0)throw new Error('gestdown demasiado grande');
      let buf=buf0;
      if(buf.length>2&&buf[0]===0x1f&&buf[1]===0x8b)buf=zlib.gunzipSync(buf,{maxOutputLength:5*1024*1024});
      if(buf.length>2&&buf[0]===0x50&&buf[1]===0x4b)throw new Error('gestdown zip');
      const text=decodeSrt(buf,null);
      if(!validSrt(text))throw new Error('gestdown srt inválido/vazio');
      const cleaned=cleanSrt(text);
      const out=validSrt(cleaned)?cleaned:normalizeSrt(text);
      cacheSet(gestdownCache,cacheId,{at:Date.now(),text:out},50);
      try{writeCache(file,out)}catch(e){}
      return out;
    })().finally(()=>gestdownInflight.delete(cacheId)));
  }
  return gestdownInflight.get(cacheId);
}
async function extraEntryText(e){
  const sd=e.url.match(/^\/srt\/subdl\/([^/]+)\.srt$/);
  if(sd)return fetchSubdlSrt(sd[1]);
  const gd=e.url.match(/^\/srt\/gestdown\/([^/]+)\/subtitles\/download\/([A-Za-z0-9_-]+)\.srt$/);
  if(gd)return fetchGestdownSrt(gd[1],gd[2]);
  return null;
}
// strict=true when a validated complete PT exists: extras must then
// also reach 75% of runtime and not start late. Otherwise (PT missing/
// incomplete, or runtime unreliable e.g. recut episodes) only broken,
// empty, implausible, duplicate and relatively-half extras are dropped.
const extraFailCache=new Map(); // url -> retry-after ts (negative cache)
// Diag is SubDL-only: Gestdown drops used to overwrite lastDropReason,
// and a single last-reason hid what happened to sd1 when sd2 failed.
function noteExtraDrop(e,reason){
  if(!e.id.includes('-sd'))return;
  subdlDiag.lastDropAt=new Date().toISOString();
  subdlDiag.lastDropReason=String(reason).slice(0,120);
  subdlDiag.lastOutcomes=[...subdlDiag.lastOutcomes.slice(-3),String(reason).slice(0,80)];
}
async function validateExtras(list,type,runtimeMin,strict,ptHashes){
  if(!list.length)return list;
  // Sequential, with backfill candidates (up to 4/source from the
  // list builders) and survivor caps: 2 Gestdown, 1 SubDL. Live
  // v0.6.7 downloaded sd1+sd2 in parallel on every list; the second
  // (or both) hit SubDL download 429, a fixed 5min global backoff
  // plus 10min negative cache then suppressed sd on every following
  // title (0/65 survived, API itself ok). One surviving sd extra
  // alongside PT+gd+IA is enough; do not spend a second download.
  const caps={gd:2,sd:1},survived={gd:0,sd:0},ok=[];
  const seen=new Set(ptHashes||[]);
  let sdStopped=false;
  for(const e of list){
    const src=e.id.includes('-sd')?'sd':'gd';
    if(survived[src]>=caps[src])continue;
    if(src==='sd'&&sdStopped)continue;
    if((extraFailCache.get(e.url)||0)>Date.now()){noteExtraDrop(e,'negative-cache '+e.id);continue}
    let x=null;
    try{
      const text=await extraEntryText(e);
      if(!text||!validSrt(text)){
        if(extraFailCache.size>200)extraFailCache.clear();
        extraFailCache.set(e.url,Date.now()+600000);
        noteExtraDrop(e,'invalid '+e.id);continue;
      }
      const blocks=parse(text),stats=srtStatsFromBlocks(blocks);
      if(!plausibleStats(stats,type,runtimeMin)){
        noteExtraDrop(e,'implausible '+e.id+' blocks='+(stats?stats.blocks:0)
          +' last='+(stats?Math.round(stats.last/60):0)+'min runtime='+runtimeMin);
        continue;
      }
      const hash=crypto.createHash('sha1').update(blocks.map(b=>b.join('|')).join('\n')).digest('hex');
      x={e,stats,hash,src};
    }catch(err){
      let negMs=600000;
      if(src==='sd'){
        subdlDiag.lastDownloadStatus=err.status||0;
        if(err.status===429||err.status===403||err.status>=500){
          const backMs=err.retryMs?Math.min(3600000,Math.max(5000,err.retryMs)):300000;
          subdlBackoffUntil=Date.now()+backMs;
          negMs=backMs; // retry when the backoff ends, not a fixed 10min
          sdStopped=true; // a second sd download now only deepens the limit
        }
      }
      if(extraFailCache.size>200)extraFailCache.clear();
      extraFailCache.set(e.url,Date.now()+negMs);
      noteExtraDrop(e,'download '+e.id+' status='+(err.status||err.message||'erro'));
      continue;
    }
    if(seen.has(x.hash)){noteExtraDrop(e,'duplicate '+e.id);continue}
    if(strict&&runtimeMin>0&&(x.stats.last<runtimeMin*60*0.75
        ||x.stats.last>runtimeMin*60*(type==='series'?1.65:1.4)
        ||x.stats.first>runtimeMin*60*0.15)){
      noteExtraDrop(e,'strict-range '+e.id+' last='+Math.round(x.stats.last/60)+'min runtime='+runtimeMin);
      continue;
    }
    // Relative-half vs already-surviving extras (sequential form of
    // the old maxLast check, without downloading every candidate).
    const refLast=Math.max(...ok.map(y=>y.stats.last),0);
    if(!strict&&refLast>0&&x.stats.last<refLast*0.8){
      noteExtraDrop(e,'relative-half '+e.id);continue;
    }
    seen.add(x.hash);ok.push(x);survived[src]++;
    if(src==='sd'){
      subdlDiag.lastDownloadStatus=200;
      subdlDiag.lastOutcomes=[...subdlDiag.lastOutcomes.slice(-3),'survived '+e.id];
    }
  }
  if(list.some(e=>e.id.includes('-sd')))subdlDiag.lastSurvived=survived.sd;
  const out=ok.map(x=>x.e);
  if(out.length<list.length)console.log('extras validados',out.length,'de',list.length);
  return out;
}
const ID_RE=/^tt\d{1,12}(?::\d{1,4}:\d{1,4})?$/;
const server=http.createServer(async(req,res)=>{
  const cors={'Access-Control-Allow-Origin':'*',
    'Access-Control-Allow-Methods':'GET,HEAD,OPTIONS',
    'Access-Control-Allow-Headers':'*'};
  const send=(code,type,body,cache)=>{
    res.writeHead(code,{'Content-Type':type,...cors,
      'X-Content-Type-Options':'nosniff',
      'Cache-Control':cache||'no-store'});
    res.end(req.method==='HEAD'?undefined:body);
  };
  // A malformed request target (e.g. OPTIONS *) used to throw here,
  // outside any try/catch, and crash the whole process.
  let url;
  try{url=new URL(req.url,'http://x')}
  catch(e){return send(400,'text/plain','bad request')}
  try{
    if(req.method==='OPTIONS'){res.writeHead(204,cors);return res.end()}
    if(req.method!=='GET'&&req.method!=='HEAD')return send(405,'text/plain','method not allowed');
    if(url.pathname==='/'||url.pathname==='/health')
      return send(200,'application/json',JSON.stringify({ok:true,service:'Legendas Português por IA',
        version:manifest.version,geminiConfigured:Boolean(process.env.GEMINI_API_KEY),subdlConfigured:Boolean(process.env.SUBDL_API_KEY),
        subdl:{...subdlDiag,backoffUntil:subdlBackoffUntil>Date.now()?new Date(subdlBackoffUntil).toISOString():null}}));
    if(url.pathname==='/manifest.json')
      return send(200,'application/json',JSON.stringify(manifest),'public, max-age=300');
    // Stremio shape: /subtitles/{type}/{id}[/{extra}].json
    // extra carries videoHash/videoSize and must reach OpenSubtitles for
    // exact-release matching, but must not pollute the id or the SRT URL.
    let m=url.pathname.match(/^\/subtitles\/(movie|series)\/([^/]+)(?:\/(.+))?\.json$/);
    if(m){
      let type=m[1],id;
      try{id=decodeURIComponent(m[2])}
      catch(e){return send(200,'application/json',JSON.stringify({subtitles:[]}))}
      let extra=sanitizeExtra(m[3]||'');
      if(id.includes(':'))type='series';else if(type==='series')type='movie';
      if(!ID_RE.test(id))return send(200,'application/json',JSON.stringify({subtitles:[]}));
      const host=/^[a-z0-9.-]+(?::\d+)?$/i.test(req.headers.host||'')?req.headers.host:'localhost';
      const proto=req.headers['x-forwarded-proto']==='https'?'https':'http';
      const q=extra?'&x='+encodeURIComponent(extra):'';
      const iaEntry=(candId)=>({id:'legendas-ia-ia',
        url:`${proto}://${host}/srt/${type}/${encodeURIComponent(id)}.srt?cand=${encodeURIComponent(candId)}${q}`,
        lang:'por'});
      // Rank PT candidates by sync score (hash/filename/fps/rating,
      // split/forced penalties) and offer the best 4 as DIRECT
      // OpenSubtitles URLs. The player downloads from subs5.strem.io
      // (Cloudflare, CORS *, UTF-8 SRT) - the same URLs the official
      // OpenSubtitles addon returns. Render downloads nothing here:
      // no validation traffic, so its IP rate limit cannot break PT.
      const extraP=extraEntries(type,id,extra);const [subs,metaInfo]=await Promise.all([osList(type,id,extra),runtimeMinutes(type,id)]);const runtimeMin=metaInfo.min;
      const ptRanked=rankedCandidates(subs,['por','pob'],extra,type,id);
      // v0.6.0: metadata-only ranking offered half-files first (live
      // 23 Dec: Shawshank pt1 ended 71min, Return of the King all 4
      // ended <=106min). Validate sequentially (max 10, concurrency 1,
      // stop on throttle), cache the validated pick 6h, still serve
      // DIRECT URLs, and fall back to metadata ranking if validation
      // downloads fail - never an empty list while PT exists.
      const vk=type+'|'+id+'|'+extra;
      let picked=validCache.get(vk);
      if(picked&&Date.now()-picked.at<(picked.ttl||LIST_TTL)){
        validCache.delete(vk);validCache.set(vk,picked); // LRU touch
      }else{
        // Dedupe concurrent validation of the same list: without this,
        // N parallel player/prefetch requests each downloaded up to
        // 10 candidates, bursting straight into the rate limit.
        if(!validInflight.has(vk)){
          const stale=picked;
          validInflight.set(vk,(async()=>{
            const base=(process.env.OPENSUBTITLES_ADDON||'https://opensubtitles-v3.strem.io').replace(/\/$/,'');
            const v=await validatedCandidates(subs,['por','pob'],base,extra,type,id,4,runtimeMin).catch(()=>null);
            const good=v&&v.hasGood?v.map(x=>x.cand):[];
            let p;
            if(good.length){
              p={at:Date.now(),list:good,validated:true,incomplete:false,ttl:LIST_TTL,hashes:v.map(x=>x.hash)};
            }else if(stale&&stale.validated){
              // Refresh throttled/failed: keep serving the previously
              // validated pick, retry validation in 10 minutes.
              p={...stale,at:Date.now(),ttl:10*60*1000};
            }else{
              const incomplete=ptRanked.length>0&&runtimeMin>0;
              // "Incomplete" is only confirmed (6h cache) when downloads
              // actually succeeded and none was complete. A throttled
              // validation proves nothing: cache the metadata fallback
              // for 10 minutes so repeat list requests stop hammering
              // OpenSubtitles, then re-validate.
              const confirmed=incomplete&&v&&v.failures===0&&v.okCount>0;
              p={at:Date.now(),list:ptRanked.slice(0,4),validated:false,
                incomplete,ttl:confirmed?LIST_TTL:10*60*1000};
              if(incomplete)console.log('PT incompleto vs runtime',id,runtimeMin,'min - IA primeiro');
            }
            cacheSet(validCache,vk,p,50);
            return p;
          })().finally(()=>validInflight.delete(vk)));
        }
        picked=await validInflight.get(vk);
      }
      const entries=[],seenEntry=new Set();
      // Backfill from the full ranking if a picked candidate's direct
      // URL is not on an allowed host, instead of offering fewer PT.
      // v0.6.6: backfilling a validated pick from the unvalidated
      // ranking reintroduced halves/absurd dumps in pt2-pt4 (audit:
      // Interstellar pt3 ended 4.2min, Your Name pt4 17026 blocks).
      // Validated picks stand alone; extras+IA provide alternatives.
      for(const r of (picked.validated?picked.list:[...picked.list,...ptRanked])){
        if(entries.length>=4)break;
        const cid=String(r.c.id);
        if(seenEntry.has(cid))continue;
        const direct=directSubUrl(r.c);
        if(!direct)continue;
        seenEntry.add(cid);
        entries.push({id:'legendas-ia-pt'+(entries.length+1),url:direct,lang:'por'});
      }
      // IA entry from the best-ranked EN candidate (ranking only, zero
      // EN traffic now). Translation starts only if the user picks it.
      let iaCandId=null;
      if(process.env.GEMINI_API_KEY){
        const enRanked=rankedCandidates(subs,['en'],extra,type,id)
          .filter(r=>/^[A-Za-z0-9_-]{1,64}$/.test(String(r.c.id)));
        if(enRanked.length)iaCandId='ia:'+enRanked[0].c.id;
      }
      const extras=await Promise.race([
        validateExtras(await extraP,type,runtimeMin,!!picked.validated,picked.hashes).catch(()=>[]),
        sleep(4000).then(()=>[])]);
      for(const e of extras){
        const abs=e.url.startsWith('/')?`${proto}://${host}${e.url}`:e.url;
        if(entries.length<8-(iaCandId?1:0)&&!entries.some(x=>x.url===abs))entries.push({...e,url:abs});
      }
      if(iaCandId){if(picked.incomplete)entries.unshift(iaEntry(iaCandId));else entries.push(iaEntry(iaCandId))}
      console.log('lista',id,'entradas',entries.length,'pt-diretas',
        entries.length-(iaCandId?1:0),'ia',iaCandId?'sim':'não');
      return send(200,'application/json',JSON.stringify({subtitles:entries}));
    }
    m=url.pathname.match(/^\/srt\/gestdown\/([^/]+)\/subtitles\/download\/([A-Za-z0-9_-]+)\.srt$/);
    if(m){
      const srtHeaders={'Content-Type':'application/x-subrip; charset=utf-8',...cors,
        'X-Content-Type-Options':'nosniff','Cache-Control':'public, max-age=86400',
        'Content-Disposition':'inline; filename="legendas-pt.srt"'};
      if(req.method==='HEAD'){res.writeHead(200,srtHeaders);return res.end()}
      try{
        const srt=await fetchGestdownSrt(m[1],m[2]);
        if(!srt)return send(404,'text/plain','not found');
        res.writeHead(200,srtHeaders);return res.end(srt);
      }catch(e){console.log('gestdown proxy falhou',String(e.message||e).slice(0,120));
        return send(502,'text/plain','legenda indisponível')}
    }
    m=url.pathname.match(/^\/srt\/subdl\/([^/]+)\.srt$/);
    if(m){
      let token;try{token=decodeURIComponent(m[1])}catch(e){return send(404,'text/plain','not found')}
      const srtHeaders={'Content-Type':'application/x-subrip; charset=utf-8',...cors,
        'X-Content-Type-Options':'nosniff',
        'Cache-Control':'public, max-age=86400',
        'Content-Disposition':'inline; filename="legendas-pt.srt"'};
      if(!subdlVerifyToken(token))return send(404,'text/plain','not found');
      if(req.method==='HEAD'){res.writeHead(200,srtHeaders);return res.end()}
      try{
        const srt=await fetchSubdlSrt(token);
        if(!srt)return send(404,'text/plain','not found');
        res.writeHead(200,srtHeaders);return res.end(srt);
      }catch(e){
        if(e.code==='QUEUE_FULL')return send(503,'text/plain','serviço ocupado, tenta outra vez');
        console.log('subdl proxy falhou',subdlRedact(e.message||e).slice(0,160));
        return send(502,'text/plain','legenda indisponível');
      }
    }
    m=url.pathname.match(/^\/srt\/(movie|series)\/([^/]+)\.srt$/);
    if(m){
      let type=m[1],id;
      try{id=decodeURIComponent(m[2])}
      catch(e){return send(404,'text/plain','not found')}
      let extra=sanitizeExtra(url.searchParams.get('x')||'');
      let cand=url.searchParams.get('cand')||'';
      // Unbounded cand flowed into cache filenames (ENAMETOOLONG 500s)
      // and inflight keys; only the shapes we issue are accepted.
      if(cand&&!/^(ia:)?[A-Za-z0-9_-]{1,64}$/.test(cand))cand='';
      if(id.includes(':'))type='series';else if(type==='series')type='movie';
      if(!ID_RE.test(id))return send(404,'text/plain','not found');
      const srtHeaders={'Content-Type':'application/x-subrip; charset=utf-8',...cors,
        'X-Content-Type-Options':'nosniff',
        'Cache-Control':'public, max-age=86400',
        'Content-Disposition':'inline; filename="legendas-pt.srt"'};
      if(cand.startsWith('ia:')){
        if(req.method==='HEAD'){
          // A HEAD probe must not start a paid translation.
          res.writeHead(200,srtHeaders);
          return res.end();
        }
        let srt;
        try{srt=await getSrt(type,id,extra,cand)}
        catch(e){
          if(/sem legenda inglesa/.test(e.message||''))
            return send(404,'text/plain','sem legenda inglesa para traduzir');
          throw e;
        }
        res.writeHead(200,srtHeaders);
        return res.end(srt);
      }
      // Legacy PT pick (player cached a v<=0.5.6 proxy URL) or no cand:
      // serve a cleaned disk-cached file if one exists, otherwise
      // 302-redirect to the direct OpenSubtitles URL. NEVER proxy-
      // download PT here - that retry loop is what timed out live.
      const file=path.join(CACHE,cacheKey(type,id,extra,cand||undefined)+'.pt.srt');
      if(cand){
        const cached=readCachedSrt(file);
        if(cached){
          res.writeHead(200,srtHeaders);
          return res.end(req.method==='HEAD'?undefined:cached);
        }
      }
      const subs=await osList(type,id,extra);
      let target=cand?subs.find(c=>String(c.id)===cand&&['por','pob'].includes(String(c.lang||'').toLowerCase())):null;
      let direct=target&&directSubUrl(target);
      if(!direct){ // expired/unknown/blocked cand: best-ranked PT with a
        // usable direct URL, never a ghost error
        const ranked=rankedCandidates(subs,['por','pob'],extra,type,id);
        for(const r of ranked){direct=directSubUrl(r.c);if(direct){target=r.c;break}}
      }
      if(!direct)return send(404,'text/plain','sem legenda portuguesa');
      console.log('srt PT redirect direto',id,'cand',cand||'(melhor)');
      res.writeHead(302,{Location:direct,...cors,'Cache-Control':'public, max-age=3600'});
      return res.end();
    }
    send(404,'text/plain','not found');
  }catch(e){
    console.log('erro',subdlRedact(String(req.url).replace(/\s+/g,' ').slice(0,200)),subdlRedact(e.message||e).slice(0,200));
    // Never leak internal error text (paths, upstream details) to clients.
    if(e.code==='QUEUE_FULL')return send(503,'text/plain','serviço ocupado, tenta outra vez');
    if(!res.headersSent)send(500,'text/plain','erro interno');
    else res.end();
  }
});
// Slow-loris / socket bounds; requestTimeout must still allow a full
// IA translation (deadline 10min) to finish on its GET.
server.headersTimeout=60000;
server.requestTimeout=15*60*1000;
server.keepAliveTimeout=30000; // 5s caused client socket-reuse resets on HEAD probes (9/63 live)
server.maxConnections=256;
server.on('error',e=>console.log('server erro',e.message));
if(require.main===module){
  pruneCache();
  const pruneTimer=setInterval(pruneCache,3600*1000);
  if(pruneTimer.unref)pruneTimer.unref();
  server.listen(PORT,()=>console.log('Legendas Português por IA v'+manifest.version,'on',PORT));
}
module.exports={extraEntries,validateExtras,fetchGestdownSrt,gestdownInner,subdlInner,subdlDiag,subdlProxyPath,subdlVerifyToken,fetchSubdlSrt,scoreCandidate,rankedCandidates,plausibleSrt,srtStats,contentScore,cleanSrt,parse,validSrt,extraParams,manifest,validatedCandidates,completeOnly,withIaCredit};

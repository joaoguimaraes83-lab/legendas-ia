// Legendas Português por IA v0.6.0 - Stremio/Nuvio addon (no dependencies, Node 18+)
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
const manifest={id:'org.legendas.ia',version:'0.6.0',name:'Legendas Português por IA',
  description:'Legenda portuguesa existente ou tradução IA do inglês para português europeu',
  resources:[{name:'subtitles',types:['movie','series'],idPrefixes:['tt']}],
  types:['movie','series'],idPrefixes:['tt'],catalogs:[],behaviorHints:{configurable:false}};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const UA='Mozilla/5.0 (compatible; LegendasPortuguesIA/0.5.8)';
async function fetchT(url,opts={},ms=12000){
  const c=new AbortController(),t=setTimeout(()=>c.abort(),ms);
  if(t.unref)t.unref(); // deadline covers body too, not just headers
  const ext=opts.signal;
  if(ext){if(ext.aborted)c.abort();else ext.addEventListener('abort',()=>c.abort(),{once:true})}
  return fetch(url,{...opts,signal:c.signal,
    headers:{'User-Agent':UA,...(opts.headers||{})}})
}
async function gemini(prompt){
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
      }catch(e){lastErr=e;await sleep(delay);delay*=2;continue}
      if(r.ok){
        const d=await r.json().catch(()=>null);
        const text=d&&d.candidates&&d.candidates[0]&&d.candidates[0].content
          &&d.candidates[0].content.parts&&d.candidates[0].content.parts.map(p=>p.text||'').join('');
        const fin=d&&d.candidates&&d.candidates[0]&&d.candidates[0].finishReason;
        if(text&&fin!=='MAX_TOKENS')return text;
        if(text&&fin==='MAX_TOKENS'){lastErr=new Error('Gemini truncado');break}
        lastErr=new Error('Gemini resposta vazia');break;
      }
      const body=await r.text().catch(()=>'');
      console.log('Gemini',model,r.status,body.slice(0,200));
      lastErr=new Error('Gemini '+r.status);
      if(r.status!==429&&r.status<500)break; // try next model on 4xx (e.g. model gone)
      let wait=delay;const ra=r.headers.get('retry-after');
      if(ra&&!isNaN(+ra))wait=Math.max(wait,+ra*1000);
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
  return s.replace(/<[^>]+>/g,'').replace(/&nbsp;/gi,' ').replace(/&amp;/gi,'&')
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
const AD_RE=/(opensubtitles|piratatuga|baixar.*legenda|legenda.*baixad|anuncie o seu produto|www\.\S+|https?:\/\/|\b[a-z0-9-]+\.(tv|net|com|org|pt|info|biz)\b)/i;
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
  const numbered=texts.map((t,j)=>`${j+1}. ${t}`).join('\n');
  const reply=await gemini('Translate each numbered subtitle line to European Portuguese (PT-PT), natural spoken style. Reply with the same numbering, one line each, nothing else:\n'+numbered);
  const got={};for(const line of reply.split('\n')){
    const m=line.trim().replace(/^\*\*/,'').match(/^(\d+)\s*[.)\-:]+\s*(.*)/);
    if(m&&m[2]&&+m[1]>=1&&+m[1]<=texts.length&&!got[+m[1]])
      got[+m[1]]=m[2].replace(/\*\*$/,'').trim()}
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
  let done={};try{done=JSON.parse(fs.readFileSync(progressFile,'utf8'))}catch(e){}
  let writeChain=Promise.resolve();
  const saveProgress=()=>{
    const snapshot=JSON.stringify(done);
    writeChain=writeChain.then(async()=>{
      const tmp=progressFile+'.'+process.pid+'.tmp';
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
  let next=0,finished=0;
  async function worker(){
    while(next<jobs.length){
      const [i,end]=jobs[next++],chunk=blocks.slice(i,end);
      let lines=(done[i]&&done[i].length===chunk.length)?done[i]:await translateChunk(chunk);
      done[i]=lines;saveProgress();
      chunk.forEach((b,j)=>out[i+j]=[String(i+j+1),b[0],wrapLine(lines[j])]);
      finished+=chunk.length;
      console.log('translated',finished,'/',blocks.length);
    }
  }
  await Promise.all(Array.from({length:Math.min(CONCURRENCY,jobs.length)},worker));
  await writeChain;
  try{fs.unlinkSync(progressFile)}catch(e){}
  return out.map(b=>b.join('\n')).join('\n\n')+'\n';
}
// Global cap on OpenSubtitles traffic: parallel list requests (player +
// prefetch) otherwise burst past the rate limit and every download
// fails at once, which used to surface as an empty/degraded list.
// Kept at 2 in flight: the count of requests matters, and so does burst.
let osInFlight=0;const osQueue=[];
async function osSlot(fn){
  if(osInFlight>=2)await new Promise(r=>osQueue.push(r));
  osInFlight++;
  try{return await fn()}finally{osInFlight--;const n=osQueue.shift();if(n)n()}
}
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
      if(r.ok)return (await r.json()).subtitles||[];
      lastErr=new Error('OpenSubtitles '+r.status);
      if(r.status!==403&&r.status!==429&&r.status<500)break;
      const ra=r.headers.get('retry-after');
      if(ra&&!isNaN(+ra))wait=Math.max(wait,+ra*1000);
      // A long Retry-After means the IP is throttled: retrying inside
      // this request only deepens the limit. Fail now; the empty result
      // is never cached, so the player's next request tries again.
      if(wait>8000)break;
    }catch(e){lastErr=e}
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
function srtStats(t){
  const blocks=parse(t);if(blocks.length<5)return null;
  let first=Infinity,last=0;
  for(const b of blocks){const sec=timingSecs(b[0]);if(sec){first=Math.min(first,sec[0]);last=Math.max(last,sec[1])}}
  return {blocks:blocks.length,first,last,perMin:last>0?blocks.length/(last/60):0};
}
function plausibleSrt(t,type){
  const st=srtStats(t);if(!st)return false;
  // Forced/partial files span the whole film with very few blocks;
  // density separates them from real dialogue subtitles.
  // Absurd density = signs/karaoke ASS dump (live Your Name: 17026 blocks,
  // ~168/min), not dialogue. Normal dialogue stays well under 30/min.
  if(st.perMin>30)return false;
  if(type==='series')return st.blocks>=60&&st.last>=600&&st.perMin>=3;
  return st.blocks>=150&&st.last>=2400&&st.perMin>=3;
}
// Actual-content adjustment: a high-metadata-score forced file must not
// beat a dense full subtitle.
function contentScore(t,type){
  const st=srtStats(t);if(!st)return -1000;
  let v=0;
  if(st.perMin<2)v-=400;else if(st.perMin<3.5)v-=150;else if(st.perMin>=5)v+=40;
  if(type!=='series'&&st.blocks<150)v-=200;
  if(type==='series'&&st.blocks<60)v-=200;
  if(st.first>900)v-=100; // starts very late: partial/wrong episode
  return v;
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
  empty.downloadedIds=new Set();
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
  const hashOf=t=>crypto.createHash('sha1').update(parse(t).map(b=>b.join('|')).join('\n')).digest('hex');
  while(idx<ranked.length&&idx<maxScan){
    const batch=ranked.slice(idx,idx+batchSize);idx+=batch.length;scanned+=batch.length;
    const results=await mapPool(batch,2,r=>fetchSrtDetailed(r.c,baseUrl));
    let batchFailures=0,throttled=false;
    batch.forEach((r,i)=>{
      const {text,status}=results[i];
      if(text){
        empty.downloadedIds.add(String(r.c.id));
        pool.push({text,cand:r,hash:hashOf(text),
          total:r.score+contentScore(text,type),plausible:plausibleSrt(text,type),
          stats:srtStats(text)});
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
  const maxLast=Math.max(...plaus.map(x=>x.stats.last));
  // Absolute completeness vs known runtime: relative-only passed when
  // EVERY candidate was a half (live Two Towers: 4 entries ending
  // ~60min of a 179min film). 75% allows credits/dialogue ending early;
  // no upper bound (extended editions legitimately exceed runtime).
  const floor=runtimeMin?runtimeMin*60*0.75:0;
  const complete=plaus.filter(x=>x.stats.last>=Math.max(maxLast*0.8,floor)&&x.stats.first<=maxLast*0.15);
  // A file spanning the whole episode at half the dialogue density of
  // the others is forced/sparse (live: Grey's S10E1 pt4, 734 blocks vs
  // 1485 over the same 85min) - drop it when denser alternatives exist.
  const maxPerMin=Math.max(...complete.map(x=>x.stats.perMin),0);
  const dense=complete.filter(x=>x.stats.perMin>=maxPerMin*0.5);
  return dense.length?dense:complete;
}
async function bestCandidate(subs,langs,baseUrl,extra,type,id){
  const v=await validatedCandidates(subs,langs,baseUrl,extra,type,id,1);
  if(v.length)console.log('candidato',langs.join('/'),v[0].cand.c.id,'score',Math.round(v[0].total),
    v[0].cand.why.join(','),v[0].cand.c.movieReleaseName||'');
  return v[0]||null;
}
// Cache the OpenSubtitles list for 6h (subtitle catalogues barely
// change; every avoided list fetch is traffic Render's IP does not
// spend). Stale entries are kept up to 24h and served if a refresh
// fails, so a throttled list endpoint degrades to yesterday's list
// instead of an empty one. Concurrent identical requests share one fetch.
const runtimeCache=new Map();
async function runtimeMinutes(type,id){
  const imdb=id.split(':')[0],k=type+'|'+id,hit=runtimeCache.get(k);
  if(hit&&Date.now()-hit.at<24*3600*1000)return hit.min;
  let min=0;
  try{
    const r=await fetchT(`https://v3-cinemeta.strem.io/meta/${type}/${imdb}.json`,{},4000);
    if(r.ok){const meta=(await r.json()).meta||{};
      if(type==='series'&&Array.isArray(meta.videos)){
        const [,se,ep]=id.split(':');
        const v=meta.videos.find(v=>+v.season===+se&&+v.episode===+ep);
        min=parseInt(v&&v.runtime,10)||0;
      }
      // Series meta.runtime is a series-level figure (live Stranger Things
      // 65min vs 47min episode) - using it as episode floor wrongly put
      // IA first over complete PT. Only episode runtime counts for series.
      if(!min&&type!=='series')min=parseInt(meta.runtime,10)||0;
    }
  }catch(e){}
  runtimeCache.set(k,{at:Date.now(),min});
  if(runtimeCache.size>100)runtimeCache.delete(runtimeCache.keys().next().value);
  return min;
}
const LIST_TTL=6*3600*1000,LIST_STALE=24*3600*1000;
const listCache=new Map(),listInflight=new Map(),validCache=new Map();
async function osList(type,id,extra){
  const k=type+'|'+id+'|'+extra,hit=listCache.get(k);
  if(hit&&Date.now()-hit.at<LIST_TTL)return hit.subs;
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
    listCache.set(k,{at:Date.now(),subs});
    if(listCache.size>50)listCache.delete(listCache.keys().next().value);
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
async function fetchSrtDetailed(entry,baseUrl,signal){return osSlot(()=>fetchSrtInner(entry,baseUrl,signal))}
async function fetchSrt(entry,baseUrl,signal){return (await fetchSrtDetailed(entry,baseUrl,signal)).text}
async function fetchSrtInner(entry,baseUrl,signal){
  try{
    const url=new URL(entry.url,baseUrl).toString();
    const s=await fetchT(url,signal?{signal}:{},6000);
    if(!s.ok||!s.body)return {text:null,status:s.status};
    const chunks=[];let total=0;
    for await(const chunk of s.body){
      total+=chunk.length;if(total>5*1024*1024)return {text:null,status:s.status};
      chunks.push(Buffer.from(chunk));
    }
    let buf=Buffer.concat(chunks);
    if(buf.length>2&&buf[0]===0x1f&&buf[1]===0x8b)buf=zlib.gunzipSync(buf,{maxOutputLength:5*1024*1024});
    if(buf.length>2&&buf[0]===0x50&&buf[1]===0x4b)return {text:null,status:s.status}; // zip, not srt
    const t=decodeSrt(buf,entry);
    return {text:validSrt(t)?t:null,status:s.status};
  }catch(e){return {text:null,status:0}}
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
      if(!langs.includes('en')&&fs.existsSync(f)){
        const c=fs.readFileSync(f,'utf8');if(validSrt(c))return {text:c,cand:r,fromDisk:true};
      }
      tried++;
      text=await fetchSrtRetry(r.c,base);
    }
    if(!text)continue;
    if(plausibleSrt(text,type))return {text,cand:r};
    if(!backup)backup={text,cand:r};
    if(tried>=2&&backup)break;
  }
  return backup;
}
function writeCache(file,text){
  const tmp=file+'.'+process.pid+'.tmp';
  fs.writeFileSync(tmp,text);fs.renameSync(tmp,file);
}
// IA entry only: PT entries are direct OpenSubtitles URLs and never
// reach this code. Downloads the best EN candidate (bounded: chosen
// candidate, then up to 3 ranked fallbacks, 1 retry each) and
// translates with Gemini. Result cached on disk 30 days.
async function buildSrt(type,id,extra,key,onSource,candId){
  const file=path.join(CACHE,key+'.pt.srt');
  if(fs.existsSync(file)&&Date.now()-fs.statSync(file).mtimeMs<30*24*3600*1000){
    const cached=fs.readFileSync(file,'utf8');
    if(validSrt(cached))return cached;
    try{fs.unlinkSync(file)}catch(e){}
  }
  const t0=Date.now();
  const base=(process.env.OPENSUBTITLES_ADDON||'https://opensubtitles-v3.strem.io').replace(/\/$/,'');
  const subs=await osList(type,id,extra);
  let en=null;
  if(candId&&String(candId).startsWith('ia:')){
    const enId=String(candId).slice(3);
    const entry=subs.find(c=>String(c.id)===enId&&['en','eng'].includes(String(c.lang||'').toLowerCase()));
    if(entry)en=await fetchSrtRetry(entry,base);
    if(!en)console.log('candidato IA falhou, a tentar outros EN',candId,id);
  }
  if(!en&&process.env.SUBTITLE_SOURCE_URL){
    const [imdb,season,episode]=id.split(':');
    const url=process.env.SUBTITLE_SOURCE_URL.replace('{imdb}',imdb)
      .replace('{season}',season||'').replace('{episode}',episode||'');
    try{const r=await fetchT(url);if(r.ok){
      const t=decodeSrt(Buffer.from(await r.arrayBuffer()),null);
      if(validSrt(t))en=t;}}catch(e){}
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
  writeCache(file,translated);
  console.log('pronta',id,Date.now()-t0,'ms');
  return translated;
}
function cacheKey(type,id,extra,candId){
  const suffix=extra?'-'+crypto.createHash('sha1').update(extra).digest('hex').slice(0,10):'';
  return (type+'-'+id).replace(/[^a-zA-Z0-9-]/g,'_')+suffix+(candId?'-c'+String(candId).replace(/[^a-zA-Z0-9]/g,''):'')+'-v7';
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
    if(!/(^|\.)strem\.io$/i.test(u.hostname)&&!/(^|\.)opensubtitles\.org$/i.test(u.hostname))return null;
    return u.toString();
  }catch(e){return null}
}
const ID_RE=/^tt\d+(?::\d+:\d+)?$/;
const server=http.createServer(async(req,res)=>{
  const url=new URL(req.url,'http://x');
  const cors={'Access-Control-Allow-Origin':'*',
    'Access-Control-Allow-Methods':'GET,HEAD,OPTIONS',
    'Access-Control-Allow-Headers':'*'};
  const send=(code,type,body,cache)=>{
    res.writeHead(code,{'Content-Type':type,...cors,
      'Cache-Control':cache||'no-store'});
    res.end(req.method==='HEAD'?undefined:body);
  };
  try{
    if(req.method==='OPTIONS'){res.writeHead(204,cors);return res.end()}
    if(req.method!=='GET'&&req.method!=='HEAD')return send(405,'text/plain','method not allowed');
    if(url.pathname==='/'||url.pathname==='/health')
      return send(200,'application/json',JSON.stringify({ok:true,service:'Legendas Português por IA',
        version:manifest.version,geminiConfigured:Boolean(process.env.GEMINI_API_KEY)}));
    if(url.pathname==='/manifest.json')
      return send(200,'application/json',JSON.stringify(manifest),'public, max-age=300');
    // Stremio shape: /subtitles/{type}/{id}[/{extra}].json
    // extra carries videoHash/videoSize and must reach OpenSubtitles for
    // exact-release matching, but must not pollute the id or the SRT URL.
    let m=url.pathname.match(/^\/subtitles\/(movie|series)\/([^/]+)(?:\/(.+))?\.json$/);
    if(m){
      let type=m[1];const id=decodeURIComponent(m[2]);let extra=m[3]||''; // raw extra: values decoded per-component
      if(extra.length>512)extra='';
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
      const [subs,runtimeMin]=await Promise.all([osList(type,id,extra),runtimeMinutes(type,id)]);
      const ptRanked=rankedCandidates(subs,['por','pob'],extra,type,id);
      // v0.6.0: metadata-only ranking offered half-files first (live
      // 23 Dec: Shawshank pt1 ended 71min, Return of the King all 4
      // ended <=106min). Validate sequentially (max 10, concurrency 1,
      // stop on throttle), cache the validated pick 6h, still serve
      // DIRECT URLs, and fall back to metadata ranking if validation
      // downloads fail - never an empty list while PT exists.
      const vk=type+'|'+id+'|'+extra;
      let picked=validCache.get(vk);
      if(!picked||Date.now()-picked.at>(picked.validated?LIST_TTL:3600*1000)){
        const base=(process.env.OPENSUBTITLES_ADDON||'https://opensubtitles-v3.strem.io').replace(/\/$/,'');
        const v=await validatedCandidates(subs,['por','pob'],base,extra,type,id,4,runtimeMin).catch(()=>null);
        const good=v&&v.hasGood?v.map(x=>x.cand):[];
        picked={at:Date.now(),list:good.length?good:ptRanked.slice(0,4),validated:good.length>0,incomplete:!good.length&&ptRanked.length>0&&runtimeMin>0};
        if(picked.incomplete)console.log('PT incompleto vs runtime',id,runtimeMin,'min - IA primeiro');
        if(picked.validated||picked.incomplete){validCache.set(vk,picked);if(validCache.size>50)validCache.delete(validCache.keys().next().value)}
      }
      const entries=[];
      for(const r of picked.list){
        if(entries.length>=4)break;
        const direct=directSubUrl(r.c);
        if(!direct)continue;
        entries.push({id:'legendas-ia-pt'+(entries.length+1),url:direct,lang:'por'});
      }
      // IA entry from the best-ranked EN candidate (ranking only, zero
      // EN traffic now). Translation starts only if the user picks it.
      let iaCandId=null;
      if(process.env.GEMINI_API_KEY){
        const enRanked=rankedCandidates(subs,['en'],extra,type,id);
        if(enRanked.length)iaCandId='ia:'+enRanked[0].c.id;
      }
      if(iaCandId){if(picked.incomplete)entries.unshift(iaEntry(iaCandId));else entries.push(iaEntry(iaCandId))}
      console.log('lista',id,'entradas',entries.length,'pt-diretas',
        entries.length-(iaCandId?1:0),'ia',iaCandId?'sim':'não');
      return send(200,'application/json',JSON.stringify({subtitles:entries}));
    }
    m=url.pathname.match(/^\/srt\/(movie|series)\/([^/]+)\.srt$/);
    if(m){
      let type=m[1];const id=decodeURIComponent(m[2]);let extra=url.searchParams.get('x')||'';const cand=url.searchParams.get('cand')||'';
      if(extra.length>512)extra='';
      if(id.includes(':'))type='series';else if(type==='series')type='movie';
      if(!ID_RE.test(id))return send(404,'text/plain','not found');
      if(cand.startsWith('ia:')){
        const srt=await getSrt(type,id,extra,cand);
        res.writeHead(200,{'Content-Type':'application/x-subrip; charset=utf-8',...cors,
          'Cache-Control':'public, max-age=86400',
          'Content-Disposition':'inline; filename="legendas-pt.srt"'});
        return res.end(req.method==='HEAD'?undefined:srt);
      }
      // Legacy PT pick (player cached a v<=0.5.6 proxy URL) or no cand:
      // serve a cleaned disk-cached file if one exists, otherwise
      // 302-redirect to the direct OpenSubtitles URL. NEVER proxy-
      // download PT here - that retry loop is what timed out live.
      const file=path.join(CACHE,cacheKey(type,id,extra,cand||undefined)+'.pt.srt');
      if(cand&&fs.existsSync(file)&&Date.now()-fs.statSync(file).mtimeMs<30*24*3600*1000){
        const cached=fs.readFileSync(file,'utf8');
        if(validSrt(cached)){
          res.writeHead(200,{'Content-Type':'application/x-subrip; charset=utf-8',...cors,
            'Cache-Control':'public, max-age=86400',
            'Content-Disposition':'inline; filename="legendas-pt.srt"'});
          return res.end(req.method==='HEAD'?undefined:cached);
        }
      }
      const subs=await osList(type,id,extra);
      let target=cand?subs.find(c=>String(c.id)===cand&&['por','pob'].includes(String(c.lang||'').toLowerCase())):null;
      if(!target){ // expired/unknown cand: best-ranked PT, never a ghost error
        const ranked=rankedCandidates(subs,['por','pob'],extra,type,id);
        target=ranked.length?ranked[0].c:null;
      }
      const direct=target&&directSubUrl(target);
      if(!direct)return send(404,'text/plain','sem legenda portuguesa');
      console.log('srt PT redirect direto',id,'cand',cand||'(melhor)');
      res.writeHead(302,{Location:direct,...cors,'Cache-Control':'public, max-age=3600'});
      return res.end();
    }
    send(404,'text/plain','not found');
  }catch(e){
    console.log('erro',req.url,e.message||e);
    send(500,'text/plain',String(e.message||e));
  }
});
if(require.main===module)server.listen(PORT,()=>console.log('Legendas Português por IA v'+manifest.version,'on',PORT));
module.exports={scoreCandidate,rankedCandidates,plausibleSrt,srtStats,contentScore,cleanSrt,parse,validSrt,extraParams,manifest,validatedCandidates,completeOnly};

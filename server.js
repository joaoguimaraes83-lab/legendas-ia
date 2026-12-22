// Legendas Português por IA v0.5.6 - Stremio/Nuvio addon (no dependencies, Node 18+)
// v0.5.6: validation traffic cut drastically (small batches, stop as soon
// as enough good entries, no mass retries; EN is only downloaded/validated
// when there is no usable PT, but with usable PT the IA entry is still
// offered from the best-ranked EN candidate, unvalidated, so the user can
// fall back to a translation if every PT is out of sync for their release)
// and a never-empty fallback: if OpenSubtitles listed PT candidates but
// validation downloads fail (rate limit), the best-ranked PT entries are
// still offered and /srt retries the download when the user picks one.
// Existing PT subtitle first; otherwise translate English with Gemini.
// Env: GEMINI_API_KEY (host panel only). Optional SUBTITLE_SOURCE_URL,
// OPENSUBTITLES_ADDON, GEMINI_BASE_URL (tests), TRANSLATE_CONCURRENCY.
const http=require('http'),fs=require('fs'),path=require('path'),crypto=require('crypto'),zlib=require('zlib');
const PORT=process.env.PORT||7000, CACHE=path.join(__dirname,'cache');
const CONCURRENCY=Math.max(1,Math.min(4,+process.env.TRANSLATE_CONCURRENCY||2));
const CHUNK=100;
fs.mkdirSync(CACHE,{recursive:true});
const manifest={id:'org.legendas.ia',version:'0.5.6',name:'Legendas Português por IA',
  description:'Legenda portuguesa existente ou tradução IA do inglês para português europeu',
  resources:[{name:'subtitles',types:['movie','series'],idPrefixes:['tt']}],
  types:['movie','series'],idPrefixes:['tt'],catalogs:[],behaviorHints:{configurable:false}};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const UA='Mozilla/5.0 (compatible; LegendasPortuguesIA/0.5.6)';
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
  if(/trailer/i.test(name))score-=300;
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
      out.push({c,lang,score:score-li*1200,why}); // por strictly before pob, even against a hash-matched pob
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
async function validatedCandidates(subs,langs,baseUrl,extra,type,id,limit=4){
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
  const batchSize=limit>1?4:2, maxScan=limit>1?12:6;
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
    const goodHashes=new Set(completeOnly(pool).map(x=>x.hash));
    if(goodHashes.size>=limit)break;
    // Throttled, or a whole batch failed server-side/network-side:
    // asking for more candidates only deepens the limit. The caller
    // falls back to offering the best-ranked entries unvalidated.
    if(throttled)break;
    if(batchFailures===batch.length&&results.some(r=>!r.text&&(r.status===0||r.status>=500)))break;
    // Dead links / invalid content only: try the next small batch.
  }
  const good=completeOnly(pool);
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
function completeOnly(pool){
  const plaus=pool.filter(x=>x.plausible&&x.stats);
  if(!plaus.length)return [];
  const maxLast=Math.max(...plaus.map(x=>x.stats.last));
  const complete=plaus.filter(x=>x.stats.last>=maxLast*0.8&&x.stats.first<=maxLast*0.15);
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
// Cache the OpenSubtitles list briefly: list endpoint and /srt share it.
// Concurrent identical requests (player + prefetch) share one fetch.
const listCache=new Map(),listInflight=new Map();
async function osList(type,id,extra){
  const k=type+'|'+id+'|'+extra,hit=listCache.get(k);
  if(hit&&Date.now()-hit.at<10*60*1000)return hit.subs;
  if(!listInflight.has(k))
    listInflight.set(k,osListInner(type,id,extra,k).finally(()=>listInflight.delete(k)));
  return listInflight.get(k);
}
async function osListInner(type,id,extra,k){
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
  if(subs.length)listCache.set(k,{at:Date.now(),subs}); // never cache a transient empty failure
  if(listCache.size>30)listCache.delete(listCache.keys().next().value);
  return subs;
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
    const s=await fetchT(url,signal?{signal}:{},8000);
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

// Pick-path download with retry/backoff on throttling (403/429/5xx/
// network). Validation deliberately does not retry (traffic), but when
// the user actually picks an entry, giving up on the first 403 was the
// live bug: offered pt1-pt3 all returned 500 "sem legenda".
async function fetchSrtRetry(entry,baseUrl){
  let wait=1200;
  for(let attempt=0;attempt<4;attempt++){
    const {text,status}=await fetchSrtDetailed(entry,baseUrl);
    if(text)return text;
    if(!(status===403||status===429||status>=500||status===0))return null;
    if(attempt<3){console.log('download legenda',entry.id,'status',status,'retry em',wait,'ms');await sleep(wait);wait*=2}
  }
  return null;
}
function textFromMemory(candId){
  const mem=validatedText.get(String(candId));
  if(mem&&Date.now()-mem.at<30*60*1000)return mem;
  for(const v of validatedListCache.values()){
    for(const list of [v.validated,v.enValidated])
      for(const x of list||[])if(String(x.cand.c.id)===String(candId))
        return {at:v.at,text:x.text,lang:x.cand.lang};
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
    if(tried>=8)break;
    const cid=String(r.c.id);
    if(excludeId&&cid===String(excludeId))continue;
    const mem=textFromMemory(cid);
    let text=(mem&&((langs.includes('en')&&mem.lang==='en')||(!langs.includes('en')&&mem.lang!=='en')))?mem.text:null;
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
    if(tried>=4&&backup)break;
  }
  return backup;
}
function writeCache(file,text){
  const tmp=file+'.'+process.pid+'.tmp';
  fs.writeFileSync(tmp,text);fs.renameSync(tmp,file);
}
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
  // Specific candidate chosen by the user from the offered entries.
  if(candId&&!String(candId).startsWith('ia')){
    const entry=subs.find(c=>String(c.id)===String(candId)&&['por','pob'].includes(String(c.lang||'').toLowerCase()));
    const mem=textFromMemory(candId);
    const t=(mem&&mem.lang!=='en')?mem.text:(entry?await fetchSrtRetry(entry,base):null);
    if(t){
      const pt=cleanSrt(t);writeCache(file,pt);
      console.log('candidato escolhido',candId,id,Date.now()-t0,'ms');
      return pt;
    }
    console.log('candidato caducou, a usar melhor PT',candId,id); // fall through, never ghost-error
  }
  let enFromCand=null;
  if(candId&&String(candId).startsWith('ia:')){
    const enId=String(candId).slice(3);
    const entry=subs.find(c=>String(c.id)===enId&&['en','eng'].includes(String(c.lang||'').toLowerCase()));
    const mem=textFromMemory(enId);
    enFromCand=(mem&&mem.lang==='en')?mem.text:(entry?await fetchSrtRetry(entry,base):null);
    if(!enFromCand)console.log('candidato IA caducou, a tentar portuguesa',candId,id);
  }
  if(!enFromCand){
    const hit=await fallbackRanked(subs,['por','pob'],base,extra,type,id,candId&&!String(candId).startsWith('ia')?candId:null);
    if(hit){
      if(onSource)onSource(true);
      const pt=cleanSrt(hit.text);writeCache(file,pt);
      console.log('portuguesa existente',id,Date.now()-t0,'ms');return pt;
    }
  }
  let en=null;
  if(process.env.SUBTITLE_SOURCE_URL){
    const [imdb,season,episode]=id.split(':');
    const url=process.env.SUBTITLE_SOURCE_URL.replace('{imdb}',imdb)
      .replace('{season}',season||'').replace('{episode}',episode||'');
    try{const r=await fetchT(url);if(r.ok){
      const t=decodeSrt(Buffer.from(await r.arrayBuffer()),null);
      if(validSrt(t))en=t;}}catch(e){}
  }
  if(!en)en=enFromCand;
  if(!en){
    const hit=await fallbackRanked(subs,['en'],base,extra,type,id,null);
    if(hit)en=hit.text;
  }
  if(!en){if(onSource)onSource(false);throw new Error('sem legenda inglesa nem portuguesa')}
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
const validatedText=new Map();const validatedListCache=new Map(); // candId -> {at,text}, from list validation
const validatedInflight=new Map(); // concurrent identical list requests share one validation
function rememberValidated(v,type,id,extra){
  validatedText.set(String(v.cand.c.id),{at:Date.now(),text:v.text,lang:v.cand.lang});
  if(validatedText.size>100)validatedText.delete(validatedText.keys().next().value);
  // Persist every validated PT entry to disk at list time, so picking
  // pt2/pt3 later never depends on a fresh (rate-limited) download or
  // on the in-memory map surviving eviction/restart. Live bug v0.5.5:
  // only pt1 was prefetched; pt1-pt3 picks re-downloaded, hit the
  // limit, and returned 500.
  if(type&&v.cand.lang!=='en'){
    try{writeCache(path.join(CACHE,cacheKey(type,id,extra,String(v.cand.c.id))+'.pt.srt'),cleanSrt(v.text))}catch(e){}
  }
}
// In-flight dedupe + prefetch: work starts when the player asks for the
// subtitle list, not when the user picks the subtitle.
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
      const entry=(candId,label)=>({id:'legendas-ia-'+label,
        url:`${proto}://${host}/srt/${type}/${encodeURIComponent(id)}.srt?cand=${encodeURIComponent(candId)}${q}`,
        lang:'por'});
      // Rank PT candidates by sync score and offer the best few, like
      // OpenSubtitles: if the top pick is off for this release, the user
      // switches entry instead of being stuck with one wrong subtitle.
      const subs=await osList(type,id,extra);
      const base=(process.env.OPENSUBTITLES_ADDON||'https://opensubtitles-v3.strem.io').replace(/\/$/,'');
      // Validate a few downloads before offering entries (no ghost/
      // forced/dead subtitles when validation can run), but keep the
      // traffic tiny and sequential: PT first, and English is only
      // downloaded/validated when there is no usable PT at all.
      // Validating EN in parallel on every request was half the
      // rate-limit problem. With usable PT the IA entry is still
      // offered (the PT files may all be out of sync for this release),
      // but from ranking alone: zero EN traffic in this request, no
      // prefetch, and /srt downloads/validates the EN file only if
      // the user actually picks the IA entry.
      const vKey=type+'|'+id+'|'+extra;
      let cachedV=validatedListCache.get(vKey);
      if(cachedV&&Date.now()-cachedV.at>10*60*1000){validatedListCache.delete(vKey);cachedV=null}
      const validateList=async()=>{
        const validated=await validatedCandidates(subs,['por','pob'],base,extra,type,id,4);
        // Usable PT = a validated good entry, or PT candidates exist
        // but every validation download failed (throttled): those are
        // offered by ranking below, so EN traffic would be wasted.
        const usablePt=validated.hasGood||(validated.rankedCount>0&&validated.length===0);
        const enValidated=usablePt?null
          :await validatedCandidates(subs,['en'],base,extra,type,id,1);
        // Ranking only (pure metadata scoring, no network): the best EN
        // candidate backs the IA entry offered alongside usable PT.
        const enRanked=usablePt?rankedCandidates(subs,['en'],extra,type,id):[];
        return {validated,enValidated,enRanked};
      };
      let result=cachedV;
      if(!result){
        if(!validatedInflight.has(vKey))
          validatedInflight.set(vKey,validateList().finally(()=>validatedInflight.delete(vKey)));
        result=await validatedInflight.get(vKey);
        const {validated,enValidated,enRanked}=result;
        if(validated.length||(enValidated&&enValidated.length)){
          // Never cache a degraded list (downloads failed under rate
          // limiting): it would serve a fallback/IA-only list for 10
          // minutes even though PT exists. Next request retries.
          if(!validated.degraded&&!(enValidated&&enValidated.degraded)){
            validatedListCache.set(vKey,{at:Date.now(),validated,enValidated,enRanked});
            if(validatedListCache.size>10)validatedListCache.delete(validatedListCache.keys().next().value);
          }

        }
      }
      const {validated,enValidated,enRanked}=result;
      validated.forEach(v=>rememberValidated(v,type,id,extra));
      if(enValidated)enValidated.forEach(v=>rememberValidated(v,type,id,extra));
      const entries=[],offered=new Set();
      for(const v of validated){
        entries.push(entry(v.cand.c.id,'pt'+(entries.length+1)));
        offered.add(String(v.cand.c.id));
      }
      // Never-empty fallback: PT candidates exist but validation could
      // not prove them (downloads failed). Offer the best-ranked ones
      // anyway, skipping any already downloaded and rejected as
      // forced/incomplete; /srt retries the download on pick and
      // falls through to the next candidate if it still fails. Only a
      // title with no PT and no EN candidates returns an empty list.
      let fallbackCount=0;
      if(validated.degraded){
        for(const r of validated.rankedCandidates||[]){
          if(entries.length>=4)break;
          const cid=String(r.c.id);
          if(offered.has(cid)||validated.downloadedIds.has(cid))continue;
          entries.push(entry(r.c.id,'pt'+(entries.length+1)));
          offered.add(cid);fallbackCount++;
        }
      }
      let iaCandId=null,iaFallback=false;
      if(process.env.GEMINI_API_KEY){
        if(enValidated){
          if(enValidated.length)iaCandId='ia:'+enValidated[0].cand.c.id;
          else if(enValidated.rankedCount>0&&enValidated.rankedCandidates.length){
            iaCandId='ia:'+enValidated.rankedCandidates[0].c.id;iaFallback=true;
          }
        }else if(enRanked&&enRanked.length){
          // Usable PT exists: IA from the best-ranked EN candidate,
          // NOT downloaded/validated in this request. iaFallback=true
          // also blocks prefetch below; translation starts only when
          // the user picks this entry and /srt fetches the EN file.
          iaCandId='ia:'+enRanked[0].c.id;iaFallback=true;
        }
      }
      if(iaCandId)entries.push(entry(iaCandId,'ia'));
      console.log('lista',id,'entradas',entries.length,'pt-validadas',validated.length,
        'pt-fallback',fallbackCount,'ia',iaCandId?(iaFallback?'ranking/fallback':'sim'):'não');
      if(!entries.length)
        return send(200,'application/json',JSON.stringify({subtitles:[]}));
      // Prefetch only when the top file is already in memory from
      // validation (zero extra OpenSubtitles traffic), or the IA
      // translation whose English source was validated. A fallback or
      // ranking-only IA entry is never prefetched: that would hammer
      // a throttled source, or download/translate English, before the
      // user even picks a subtitle.
      if(validated.length)getSrt(type,id,extra,String(validated[0].cand.c.id));
      else if(iaCandId&&!iaFallback)getSrt(type,id,extra,iaCandId);
      return send(200,'application/json',JSON.stringify({subtitles:entries}));
    }
    m=url.pathname.match(/^\/srt\/(movie|series)\/([^/]+)\.srt$/);
    if(m){
      let type=m[1];const id=decodeURIComponent(m[2]);let extra=url.searchParams.get('x')||'';const cand=url.searchParams.get('cand')||'';
      if(extra.length>512)extra='';
      if(id.includes(':'))type='series';else if(type==='series')type='movie';
      if(!ID_RE.test(id))return send(404,'text/plain','not found');
      const srt=await getSrt(type,id,extra,cand||undefined);
      res.writeHead(200,{'Content-Type':'application/x-subrip; charset=utf-8',...cors,
        'Cache-Control':'public, max-age=86400',
        'Content-Disposition':'inline; filename="legendas-pt.srt"'});
      return res.end(req.method==='HEAD'?undefined:srt);
    }
    send(404,'text/plain','not found');
  }catch(e){
    console.log('erro',req.url,e.message||e);
    send(500,'text/plain',String(e.message||e));
  }
});
if(require.main===module)server.listen(PORT,()=>console.log('Legendas Português por IA v'+manifest.version,'on',PORT));
module.exports={scoreCandidate,rankedCandidates,plausibleSrt,srtStats,contentScore,cleanSrt,parse,validSrt,extraParams,manifest,validatedCandidates,completeOnly};

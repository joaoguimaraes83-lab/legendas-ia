// Legendas Português por IA v0.5.0 - Stremio/Nuvio addon (no dependencies, Node 18+)
// Existing PT subtitle first; otherwise translate English with Gemini.
// Env: GEMINI_API_KEY (host panel only). Optional SUBTITLE_SOURCE_URL,
// OPENSUBTITLES_ADDON, GEMINI_BASE_URL (tests), TRANSLATE_CONCURRENCY.
const http=require('http'),fs=require('fs'),path=require('path'),crypto=require('crypto');
const PORT=process.env.PORT||7000, CACHE=path.join(__dirname,'cache');
const CONCURRENCY=Math.max(1,Math.min(4,+process.env.TRANSLATE_CONCURRENCY||2));
const CHUNK=100;
fs.mkdirSync(CACHE,{recursive:true});
const manifest={id:'org.legendas.ia',version:'0.5.0',name:'Legendas Português por IA',
  description:'Legenda portuguesa existente ou tradução IA do inglês para português europeu',
  resources:[{name:'subtitles',types:['movie','series'],idPrefixes:['tt']}],
  types:['movie','series'],idPrefixes:['tt'],catalogs:[],behaviorHints:{configurable:false}};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const UA='Mozilla/5.0 (compatible; LegendasPortuguesIA/0.5.0)';
async function fetchT(url,opts={},ms=12000){
  const c=new AbortController(),t=setTimeout(()=>c.abort(),ms);
  const ext=opts.signal;
  if(ext){if(ext.aborted)c.abort();else ext.addEventListener('abort',()=>c.abort(),{once:true})}
  try{return await fetch(url,{...opts,signal:c.signal,
    headers:{'User-Agent':UA,...(opts.headers||{})}})}finally{clearTimeout(t)}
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
        if(text)return text;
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
    .replace(/&quot;/gi,'"').replace(/&#39;|&apos;/gi,"'").replace(/&#(\d+);/g,(_,n)=>String.fromCodePoint(+n)).replace(/\s+/g,' ').trim();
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
function parse(srt){
  return String(srt).replace(/^\uFEFF/,'').replace(/\r/g,'').trim().split(/\n\s*\n/).map(b=>{
    const l=b.trim().split('\n');
    const ti=l.findIndex(x=>x.includes('-->'));
    if(ti<0||ti>=l.length-1)return null;
    const text=cleanText(l.slice(ti+1).join(' '));
    return text?[normTiming(l[ti]),text]:null;
  }).filter(Boolean);
}
function validSrt(t){return typeof t==='string'&&parse(t).filter(b=>TIMING_RE.test(b[0])).length>=5}
async function translateLines(texts){
  const numbered=texts.map((t,j)=>`${j+1}. ${t}`).join('\n');
  const reply=await gemini('Translate each numbered subtitle line to European Portuguese (PT-PT), natural spoken style. Reply with the same numbering, one line each, nothing else:\n'+numbered);
  const got={};for(const line of reply.split('\n')){
    const m=line.trim().match(/^(\d+)[.)]\s*(.*)/);if(m&&m[2])got[+m[1]]=m[2].trim()}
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
  const words=t.split(' ');let a='',b='';
  for(const w of words){if((a+' '+w).trim().length<=44&&!b)a=(a+' '+w).trim();else b=(b+' '+w).trim()}
  return b?a+'\n'+b:a;
}
async function translateSrt(srt,key){
  const blocks=parse(srt),out=new Array(blocks.length);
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
  const jobs=[];for(let i=0;i<blocks.length;i+=CHUNK)jobs.push(i);
  let next=0,finished=0;
  async function worker(){
    while(next<jobs.length){
      const i=jobs[next++],chunk=blocks.slice(i,i+CHUNK);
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
async function openSubtitlesList(type,id,extra){
  const base=(process.env.OPENSUBTITLES_ADDON||'https://opensubtitles-v3.strem.io').replace(/\/$/,'');
  const encExtra=extra.split('&').map(p=>p.split('=').map(encodeURIComponent).join('=')).join('&');
  const url=`${base}/subtitles/${type}/${encodeURIComponent(id)}${extra?'/'+encExtra:''}.json`;
  const r=await fetchT(url,{headers:{Accept:'application/json'}},15000);
  if(!r.ok)throw new Error('OpenSubtitles '+r.status);
  return (await r.json()).subtitles||[];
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
    const i=pair.indexOf('=');if(i>0)o[pair.slice(0,i)]=pair.slice(i+1);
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
    if(c.releaseGroup&&file.includes(normName(c.releaseGroup))){score+=300;why.push('group')}
    for(const tok of ['web dl','webrip','bluray','blu ray','hdtv','dvdrip','2160p','1080p','720p','remux','proper','repack'])
      if(file.includes(tok)&&name.includes(tok)){score+=40;why.push(tok)}
    // shared distinctive tokens between stream filename and release name
    const ft=new Set(file.split(' ').filter(w=>w.length>3));
    let shared=0;for(const w of new Set(name.split(' ')))if(ft.has(w))shared++;
    score+=Math.min(shared,8)*5;
  }
  // fps: most streams are 23.976/24; 25fps subs drift ~4.3% against them.
  const fps=+c.fpsMilli||0;
  if(fps===23976||fps===23980){score+=120;why.push('fps23.976')}
  else if(fps===24000){score+=110;why.push('fps24')}
  else if(fps===25000){score-=120;why.push('fps25')}
  else if(fps)score-=40;
  // g: community rating votes, log scale
  const g=parseInt(c.g,10)||0;score+=Math.min(60,Math.log10(g+1)*30);
  // modern source formats sync with modern streams; old rips often don't
  if(/web|bluray|blu ray/i.test(name))score+=30;
  if(/dvdrip|divx|xvid|hdtv/i.test(name))score-=25;
  if(/\b(cd1|cd2|part ?[12])\b/i.test(name))score-=200; // split files
  if(/\b(sdh|hi|forced|cc)\b/i.test(name))score-=60;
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
      out.push({c,lang,score:score-li*500,why}); // por strictly before pob
    });
  });
  // dedupe same release+fps (same file uploaded twice)
  const seen=new Set(),dedup=[];
  for(const r of out.sort((a,b)=>b.score-a.score)){
    const k=normName(r.c.movieReleaseName||r.c.subtitleFileName)+'|'+(r.c.fpsMilli||'');
    if(seen.has(k))continue;seen.add(k);dedup.push(r);
  }
  return dedup;
}
// SRT sanity: enough blocks and a plausible last timestamp, so a
// forced/partial/trailer file never wins over a full subtitle.
function srtStats(t){
  const blocks=parse(t);if(blocks.length<5)return null;
  const toSec=ts=>{const m=ts.match(/(\d+):(\d+):(\d+),(\d+)/);return m?+m[1]*3600+ +m[2]*60+ +m[3]:0};
  return {blocks:blocks.length,last:toSec(blocks[blocks.length-1][0].split('-->')[1]||'')};
}
function plausibleSrt(t,type){
  const st=srtStats(t);if(!st)return false;
  return st.blocks>=30&&st.last>=(type==='series'?600:1800);
}
// Download the top scored candidates in parallel; highest score that is
// a plausible full subtitle wins (not merely the fastest download).
async function bestCandidate(subs,langs,baseUrl,extra,type,id){
  const ranked=rankedCandidates(subs,langs,extra,type,id).slice(0,4);
  if(!ranked.length)return null;
  const texts=await Promise.all(ranked.map(r=>fetchSrt(r.c,baseUrl)));
  for(let i=0;i<ranked.length;i++){
    if(texts[i]&&plausibleSrt(texts[i],type)){
      console.log('candidato',langs.join('/'),ranked[i].c.id,'score',Math.round(ranked[i].score),
        ranked[i].why.join(','),ranked[i].c.movieReleaseName||'');
      return {text:texts[i],cand:ranked[i]};
    }
  }
  // fall back to any valid one, best score first
  for(let i=0;i<ranked.length;i++)if(texts[i])return {text:texts[i],cand:ranked[i]};
  return null;
}
// Cache the OpenSubtitles list briefly: list endpoint and /srt share it.
const listCache=new Map();
async function osList(type,id,extra){
  const k=type+'|'+id+'|'+extra,hit=listCache.get(k);
  if(hit&&Date.now()-hit.at<10*60*1000)return hit.subs;
  // With a videoHash, OpenSubtitles returns a short hash-filtered list;
  // merge it with the plain list so scoring still sees every candidate,
  // while hash matches (m!=='i') win through their score bonus.
  let subs=[];
  if(extra){
    const [a,b]=await Promise.all([
      openSubtitlesList(type,id,extra).catch(e=>{console.log('lista falhou',e.message);return[]}),
      openSubtitlesList(type,id,'').catch(()=>[])]);
    const seen=new Set();
    for(const c of [...a,...b]){if(seen.has(c.id))continue;seen.add(c.id);subs.push(c)}
  }else{
    try{subs=await openSubtitlesList(type,id,'')}catch(e){console.log('lista falhou',e.message)}
  }
  listCache.set(k,{at:Date.now(),subs});
  if(listCache.size>50)listCache.delete(listCache.keys().next().value);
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
async function fetchSrt(entry,baseUrl,signal){
  try{
    const url=new URL(entry.url,baseUrl).toString();
    const s=await fetchT(url,signal?{signal}:{},8000);
    if(!s.ok)return null;
    const buf=Buffer.from(await s.arrayBuffer());
    if(buf.length>5*1024*1024)return null;
    const t=decodeSrt(buf,entry);
    return validSrt(t)?t:null;
  }catch(e){return null}
}
// Candidates are ranked (hash/exact-release matches first). A lower
// candidate finishing first may be the wrong release (out of sync), so
// give the top candidate a grace window before accepting a faster one.
async function raceLang(subs,langs,baseUrl){
  for(const lang of langs){
    const cands=subs.filter(s=>{
      const l=String(s.lang||'').toLowerCase();
      return lang==='en'?(l==='en'||l==='eng'):l===lang;
    }).slice(0,5);
    if(!cands.length)continue;
    const controllers=cands.map(()=>new AbortController());
    const promises=cands.map((c,i)=>fetchSrt(c,baseUrl,controllers[i].signal));
    const first=await Promise.race([promises[0],sleep(2000).then(()=>undefined)]);
    if(first){controllers.forEach((x,j)=>{if(j!==0)x.abort()});return first}
    const hit=await new Promise(resolve=>{
      let pending=promises.length;
      promises.forEach((pr,i)=>pr.then(t=>{
        if(t){controllers.forEach((x,j)=>{if(j!==i)x.abort()});resolve(t)}
        else if(--pending===0)resolve(null);
      }));
    });
    if(hit)return hit;
  }
  return null;
}
async function buildSrt(type,id,extra,key,onSource,candId){
  const file=path.join(CACHE,key+'.pt.srt');
  if(fs.existsSync(file)){
    const cached=fs.readFileSync(file,'utf8');
    if(validSrt(cached))return cached;
    try{fs.unlinkSync(file)}catch(e){}
  }
  const t0=Date.now();
  const base=(process.env.OPENSUBTITLES_ADDON||'https://opensubtitles-v3.strem.io').replace(/\/$/,'');
  const subs=await osList(type,id,extra);
  // Specific candidate chosen by the user from the offered entries.
  if(candId&&candId!=='ia'){
    const entry=subs.find(c=>String(c.id)===String(candId));
    const t=entry?await fetchSrt(entry,base):null;
    if(!t)throw new Error('candidato indisponível');
    const pt=normalizeSrt(t);fs.writeFileSync(file,pt);
    console.log('candidato escolhido',candId,id,Date.now()-t0,'ms');
    return pt;
  }
  if(candId!=='ia'){
    const hit=await bestCandidate(subs,['por','pob'],base,extra,type,id);
    if(hit){
      if(onSource)onSource(true);
      const pt=normalizeSrt(hit.text);fs.writeFileSync(file,pt);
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
  if(!en){
    const hit=await bestCandidate(subs,['en'],base,extra,type,id);
    if(hit)en=hit.text;
  }
  if(!en){if(onSource)onSource(false);throw new Error('sem legenda inglesa nem portuguesa')}
  if(onSource)onSource(true);
  console.log('inglesa obtida',id,Date.now()-t0,'ms, a traduzir');
  const translated=await translateSrt(en,key);
  if(!validSrt(translated))throw new Error('tradução inválida');
  fs.writeFileSync(file,translated);
  console.log('pronta',id,Date.now()-t0,'ms');
  return translated;
}
function cacheKey(type,id,extra,candId){
  const suffix=extra?'-'+crypto.createHash('sha1').update(extra).digest('hex').slice(0,10):'';
  return (type+'-'+id).replace(/[^a-zA-Z0-9-]/g,'_')+suffix+(candId?'-c'+String(candId).replace(/[^a-zA-Z0-9]/g,''):'')+'-v4';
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
      const type=m[1],id=decodeURIComponent(m[2]),extra=m[3]?decodeURIComponent(m[3]):'';
      if(!ID_RE.test(id))return send(200,'application/json',JSON.stringify({subtitles:[]}));
      const host=req.headers.host,proto=req.headers['x-forwarded-proto']||'http';
      const q=extra?'&x='+encodeURIComponent(extra):'';
      const entry=(candId,label)=>({id:'legendas-ia-'+label,
        url:`${proto}://${host}/srt/${type}/${encodeURIComponent(id)}.srt?cand=${encodeURIComponent(candId)}${q}`,
        lang:'por'});
      // Rank PT candidates by sync score and offer the best few, like
      // OpenSubtitles: if the top pick is off for this release, the user
      // switches entry instead of being stuck with one wrong subtitle.
      const subs=await osList(type,id,extra);
      const ranked=rankedCandidates(subs,['por','pob'],extra,type,id).slice(0,4);
      const hasEn=rankedCandidates(subs,['en'],extra,type,id).length>0;
      if(!ranked.length&&!hasEn)
        return send(200,'application/json',JSON.stringify({subtitles:[]}));
      const entries=ranked.map((r,i)=>entry(r.c.id,'pt'+(i+1)));
      if(hasEn)entries.push(entry('ia','ia'));
      // Prefetch only the top entry (best PT, else the IA translation).
      if(entries.length)getSrt(type,id,extra,ranked.length?String(ranked[0].c.id):'ia');
      return send(200,'application/json',JSON.stringify({subtitles:entries}));
    }
    m=url.pathname.match(/^\/srt\/(movie|series)\/([^/]+)\.srt$/);
    if(m){
      const type=m[1],id=decodeURIComponent(m[2]),extra=url.searchParams.get('x')||'',cand=url.searchParams.get('cand')||'';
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
module.exports={scoreCandidate,rankedCandidates,plausibleSrt,srtStats,extraParams,manifest};

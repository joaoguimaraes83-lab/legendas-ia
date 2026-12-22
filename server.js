// Legendas Português por IA v0.4.3 - Stremio/Nuvio addon (no dependencies, Node 18+)
// Existing PT subtitle first; otherwise translate English with Gemini.
// Env: GEMINI_API_KEY (host panel only). Optional SUBTITLE_SOURCE_URL,
// OPENSUBTITLES_ADDON, GEMINI_BASE_URL (tests), TRANSLATE_CONCURRENCY.
const http=require('http'),fs=require('fs'),path=require('path'),crypto=require('crypto');
const PORT=process.env.PORT||7000, CACHE=path.join(__dirname,'cache');
const CONCURRENCY=Math.max(1,Math.min(4,+process.env.TRANSLATE_CONCURRENCY||2));
const CHUNK=100;
fs.mkdirSync(CACHE,{recursive:true});
const manifest={id:'org.legendas.ia',version:'0.4.3',name:'Legendas Português por IA',
  description:'Legenda portuguesa existente ou tradução IA do inglês para português europeu',
  resources:[{name:'subtitles',types:['movie','series'],idPrefixes:['tt']}],
  types:['movie','series'],idPrefixes:['tt'],catalogs:[],behaviorHints:{configurable:false}};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const UA='Mozilla/5.0 (compatible; LegendasPortuguesIA/0.4.3)';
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
async function buildSrt(type,id,extra,key,onSource){
  const file=path.join(CACHE,key+'.pt.srt');
  if(fs.existsSync(file)){
    const cached=fs.readFileSync(file,'utf8');
    if(validSrt(cached))return cached;
    try{fs.unlinkSync(file)}catch(e){}
  }
  const t0=Date.now();
  const base=(process.env.OPENSUBTITLES_ADDON||'https://opensubtitles-v3.strem.io').replace(/\/$/,'');
  let subs=[];
  try{subs=await openSubtitlesList(type,id,extra)}
  catch(e){console.log('lista falhou',e.message)}
  // An extra (videoHash) list can come back empty while the plain list
  // has subtitles; fall back instead of failing outright.
  if(!subs.length&&extra){try{subs=await openSubtitlesList(type,id,'')}catch(_){}}
  let pt=await raceLang(subs,['por','pob'],base);
  if(pt&&onSource)onSource(true);
  if(pt){pt=normalizeSrt(pt);fs.writeFileSync(file,pt);
    console.log('portuguesa existente',id,Date.now()-t0,'ms');return pt;}
  let en=null;
  if(process.env.SUBTITLE_SOURCE_URL){
    const [imdb,season,episode]=id.split(':');
    const url=process.env.SUBTITLE_SOURCE_URL.replace('{imdb}',imdb)
      .replace('{season}',season||'').replace('{episode}',episode||'');
    try{const r=await fetchT(url);if(r.ok){
      const t=decodeSrt(Buffer.from(await r.arrayBuffer()),null);
      if(validSrt(t))en=t;}}catch(e){}
  }
  if(!en)en=await raceLang(subs,['en'],base);
  if(!en){if(onSource)onSource(false);throw new Error('sem legenda inglesa nem portuguesa')}
  if(onSource)onSource(true);
  console.log('inglesa obtida',id,Date.now()-t0,'ms, a traduzir');
  const translated=await translateSrt(en,key);
  if(!validSrt(translated))throw new Error('tradução inválida');
  fs.writeFileSync(file,translated);
  console.log('pronta',id,Date.now()-t0,'ms');
  return translated;
}
function cacheKey(type,id,extra){
  const suffix=extra?'-'+crypto.createHash('sha1').update(extra).digest('hex').slice(0,10):'';
  return (type+'-'+id).replace(/[^a-zA-Z0-9-]/g,'_')+suffix+'-v3';
}
// In-flight dedupe + prefetch: work starts when the player asks for the
// subtitle list, not when the user picks the subtitle.
const inflight=new Map();
function getSrt(type,id,extra){
  const key=cacheKey(type,id,extra);
  if(!inflight.has(key)){
    let resolveSource;const source=new Promise(r=>resolveSource=r);
    const p=buildSrt(type,id,extra,key,resolveSource).finally(()=>inflight.delete(key));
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
      const job=getSrt(type,id,extra); // prefetch in background
      // If it fails fast (no subtitle at all), don't offer a phantom entry.
      // Wait until we know a source exists (or translation started);
      // only a slow unknown still gets offered after the cap.
      const settled=await Promise.race([
        job.source,
        job.then(()=>true,()=>false),
        sleep(8000).then(()=>null)]);
      if(settled===false)
        return send(200,'application/json',JSON.stringify({subtitles:[]}));
      const host=req.headers.host,proto=req.headers['x-forwarded-proto']||'http';
      const q=extra?'?x='+encodeURIComponent(extra):'';
      return send(200,'application/json',JSON.stringify({subtitles:[
        {id:'legendas-ia-pt',url:`${proto}://${host}/srt/${type}/${encodeURIComponent(id)}.srt${q}`,lang:'por'}]}));
    }
    m=url.pathname.match(/^\/srt\/(movie|series)\/([^/]+)\.srt$/);
    if(m){
      const type=m[1],id=decodeURIComponent(m[2]),extra=url.searchParams.get('x')||'';
      if(!ID_RE.test(id))return send(404,'text/plain','not found');
      const srt=await getSrt(type,id,extra);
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
server.listen(PORT,()=>console.log('Legendas Português por IA v'+manifest.version,'on',PORT));

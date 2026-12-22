// Legendas Português por IA v0.4.0 - Stremio/Nuvio addon (no dependencies, Node 18+)
// Speed: prefetch on subtitle-list request, one OpenSubtitles call,
// parallel candidate races, parallel translation chunks, in-flight dedupe.
// Env: GEMINI_API_KEY (host panel only). Optional SUBTITLE_SOURCE_URL,
// OPENSUBTITLES_ADDON, GEMINI_BASE_URL (tests), TRANSLATE_CONCURRENCY.
const http=require('http'),fs=require('fs'),path=require('path');
const PORT=process.env.PORT||7000, CACHE=path.join(__dirname,'cache');
const CONCURRENCY=Math.max(1,Math.min(6,+process.env.TRANSLATE_CONCURRENCY||3));
const CHUNK=150;
fs.mkdirSync(CACHE,{recursive:true});
const manifest={id:'org.legendas.ia',version:'0.4.1',name:'Legendas Português por IA',description:'Legenda portuguesa existente ou traducao IA do ingles, rapido',resources:['subtitles'],types:['movie','series'],idPrefixes:['tt'],catalogs:[],behaviorHints:{configurable:false}};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function fetchT(url,opts={},ms=15000){
  const c=new AbortController(),t=setTimeout(()=>c.abort(),ms);
  try{return await fetch(url,{...opts,signal:c.signal})}finally{clearTimeout(t)}
}
async function gemini(prompt){
  let delay=3000;
  for(let attempt=0;attempt<6;attempt++){
    const base=process.env.GEMINI_BASE_URL||'https://generativelanguage.googleapis.com';
    const r=await fetchT(base+'/v1beta/models/gemini-flash-lite-latest:generateContent',{
      method:'POST',headers:{'Content-Type':'application/json','x-goog-api-key':process.env.GEMINI_API_KEY||''},
      body:JSON.stringify({contents:[{parts:[{text:prompt}]}],generationConfig:{temperature:0.2}})},60000);
    if(r.ok){const d=await r.json();return d.candidates[0].content.parts[0].text;}
    const body=await r.text().catch(()=>'');
    if(r.status!==429&&r.status<500)throw new Error('Gemini '+r.status+' '+body.slice(0,200));
    let wait=delay;const ra=r.headers.get('retry-after');
    if(ra&&!isNaN(+ra))wait=Math.max(wait,+ra*1000);
    const m=body.match(/retryDelay"?\s*:\s*"([\d.]+)s"/);
    if(m)wait=Math.max(wait,Math.ceil(+m[1]*1000)+1000);
    console.log('Gemini',r.status,'retry in',wait,'ms');
    await sleep(wait);delay=Math.min(delay*2,120000);
  }
  throw new Error('Gemini 429 limite atingido, tente mais tarde');
}
function parse(srt){return srt.replace(/\r/g,'').trim().split(/\n\s*\n/).map(b=>{
  const l=b.trim().split('\n');
  return l.length>=3&&l[1].includes('-->')?[l[0],l[1],l.slice(2).join(' ')]:null}).filter(Boolean)}
async function translateChunk(chunk){
  const numbered=chunk.map((b,j)=>`${j+1}. ${b[2]}`).join('\n');
  const reply=await gemini('Translate each numbered subtitle line to European Portuguese (PT-PT), natural spoken style. Reply with the same numbering, one line each, nothing else:\n'+numbered);
  const got={};for(const line of reply.split('\n')){
    const m=line.trim().match(/^(\d+)[.)]\s*(.*)/);if(m)got[+m[1]]=m[2]}
  return chunk.map((b,j)=>got[j+1]||b[2]);
}
async function translateSrt(srt,key){
  const blocks=parse(srt),out=new Array(blocks.length);
  const progressFile=path.join(CACHE,key+'.progress.json');
  let done={};try{done=JSON.parse(fs.readFileSync(progressFile,'utf8'))}catch(e){}
  const jobs=[];
  for(let i=0;i<blocks.length;i+=CHUNK)jobs.push(i);
  let next=0,finished=0;
  async function worker(){
    while(next<jobs.length){
      const i=jobs[next++],chunk=blocks.slice(i,i+CHUNK);
      let lines=(done[i]&&done[i].length===chunk.length)?done[i]:await translateChunk(chunk);
      done[i]=lines;
      try{fs.writeFileSync(progressFile,JSON.stringify(done))}catch(e){}
      chunk.forEach((b,j)=>out[i+j]=[b[0],b[1],lines[j]]);
      finished+=chunk.length;
      console.log('translated',finished,'/',blocks.length);
    }
  }
  await Promise.all(Array.from({length:Math.min(CONCURRENCY,jobs.length)},worker));
  try{fs.unlinkSync(progressFile)}catch(e){}
  return out.map(b=>b.join('\n')).join('\n\n')+'\n';
}
async function openSubtitlesList(type,id){
  const base=process.env.OPENSUBTITLES_ADDON||'https://opensubtitles-v3.strem.io';
  const r=await fetchT(`${base}/subtitles/${type}/${id}.json`);
  if(!r.ok)throw new Error('OpenSubtitles '+r.status);
  return (await r.json()).subtitles||[];
}
async function fetchSrt(entry){
  try{const s=await fetchT(entry.url);if(!s.ok)return null;
    const t=await s.text();return t.includes('-->')?t:null}catch(e){return null}
}
// Race up to 3 candidates of a language, first valid SRT wins.
async function raceLang(subs,langs){
  for(const lang of langs){
    const cands=subs.filter(s=>s.lang===lang||(lang==='en'&&(s.lang||'').startsWith('en'))).slice(0,3);
    if(!cands.length)continue;
    const results=await Promise.all(cands.map(fetchSrt));
    const hit=results.find(Boolean);
    if(hit)return hit;
  }
  return null;
}
async function buildSrt(type,id,key){
  const file=path.join(CACHE,key+'.pt.srt');
  if(fs.existsSync(file))return fs.readFileSync(file,'utf8');
  const t0=Date.now();
  // 1) One list call; Portuguese existing (instant) raced in parallel.
  let subs=[];
  try{subs=await openSubtitlesList(type,id)}catch(e){console.log('lista falhou',e.message)}
  const pt=await raceLang(subs,['por','pob']);
  if(pt){fs.writeFileSync(file,pt);
    console.log('portuguesa existente',id,Date.now()-t0,'ms');return pt;}
  // 2) English from same list (or configured source), translate in parallel.
  let en=null;
  if(process.env.SUBTITLE_SOURCE_URL){
    const [imdb,season,episode]=id.split(':');
    const url=process.env.SUBTITLE_SOURCE_URL.replace('{imdb}',imdb)
      .replace('{season}',season||'').replace('{episode}',episode||'');
    try{const r=await fetchT(url);if(r.ok){const t=await r.text();
      if(t.includes('-->'))en=t;}}catch(e){}
  }
  if(!en)en=await raceLang(subs,['en']);
  if(!en)throw new Error('sem legenda inglesa nem portuguesa');
  console.log('inglesa obtida',id,Date.now()-t0,'ms, a traduzir');
  const translated=await translateSrt(en,key);
  fs.writeFileSync(file,translated);
  console.log('pronta',id,Date.now()-t0,'ms');
  return translated;
}
// In-flight dedupe + prefetch: work starts when the player asks for the
// subtitle list, not when the user picks the subtitle.
const inflight=new Map();
function getSrt(type,id){
  const key=id.replace(/[^a-zA-Z0-9:]/g,'_');
  if(!inflight.has(key)){
    const p=buildSrt(type,id,key).finally(()=>inflight.delete(key));
    p.catch(()=>{}); // prefetch errors surface on the real request
    inflight.set(key,p);
  }
  return inflight.get(key);
}
const server=http.createServer(async(req,res)=>{
  const url=new URL(req.url,'http://x');
  const send=(code,type,body)=>{res.writeHead(code,{'Content-Type':type,
    'Access-Control-Allow-Origin':'*','Cache-Control':'public, max-age=86400'});res.end(body)};
  try{
    if(url.pathname==='/'||url.pathname==='/health')
      return send(200,'application/json',JSON.stringify({ok:true,service:'Legendas Português por IA',
        version:manifest.version,geminiConfigured:Boolean(process.env.GEMINI_API_KEY)}));
    if(url.pathname==='/manifest.json')return send(200,'application/json',JSON.stringify(manifest));
    let m=url.pathname.match(/^\/subtitles\/(movie|series)\/(.+)\.json$/);
    if(m){getSrt(m[1],m[2]); // prefetch in background
      const host=req.headers.host,proto=req.headers['x-forwarded-proto']||'http';
      return send(200,'application/json',JSON.stringify({subtitles:[
        {id:'legendas-ia-pt',url:`${proto}://${host}/srt/${m[1]}/${m[2]}.srt`,lang:'por'}]}));}
    m=url.pathname.match(/^\/srt\/(movie|series)\/(.+)\.srt$/);
    if(m)return send(200,'text/plain; charset=utf-8',await getSrt(m[1],m[2]));
    send(404,'text/plain','not found');
  }catch(e){send(500,'text/plain',String(e.message||e))}
});
server.listen(PORT,()=>console.log('Legendas Português por IA v'+manifest.version,'on',PORT));

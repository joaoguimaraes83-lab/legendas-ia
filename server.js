// Legendas IA - Stremio/Nuvio addon prototype (no dependencies, Node 18+)
// Env on host: GEMINI_API_KEY (set in host panel, never in files)
// Optional: SUBTITLE_SOURCE_URL template with {imdb} {season} {episode} returning English SRT
// Optional: OPENSUBTITLES_ADDON base URL of OpenSubtitles v3 addon to borrow its English SRT links
const http=require('http'),fs=require('fs'),path=require('path');
const PORT=process.env.PORT||7000, CACHE=path.join(__dirname,'cache');
fs.mkdirSync(CACHE,{recursive:true});
const manifest={id:'org.legendas.ia',version:'0.3.0',name:'Legendas IA PT',description:'Traduz legendas inglesas para portugues europeu com IA',resources:['subtitles'],types:['movie','series'],idPrefixes:['tt'],catalogs:[],behaviorHints:{configurable:false}};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function gemini(prompt){
  let delay=5000;
  for(let attempt=0;attempt<6;attempt++){
    const r=await fetch('https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-lite-latest:generateContent',{
      method:'POST',headers:{'Content-Type':'application/json','x-goog-api-key':process.env.GEMINI_API_KEY||''},
      body:JSON.stringify({contents:[{parts:[{text:prompt}]}],generationConfig:{temperature:0.2}})});
    if(r.ok){const d=await r.json(); return d.candidates[0].content.parts[0].text;}
    const body=await r.text().catch(()=>'');
    if(r.status!==429&&r.status<500) throw new Error('Gemini '+r.status+' '+body.slice(0,200));
    let wait=delay;
    const ra=r.headers.get('retry-after'); if(ra&&!isNaN(+ra)) wait=Math.max(wait,+ra*1000);
    const m=body.match(/retryDelay"?\s*:\s*"([\d.]+)s"/); if(m) wait=Math.max(wait,Math.ceil(+m[1]*1000)+1000);
    console.log('Gemini',r.status,'retry in',wait,'ms attempt',attempt+1);
    await sleep(wait); delay=Math.min(delay*2,120000);
  }
  throw new Error('Gemini 429 limite atingido, tente mais tarde');
}
function parse(srt){return srt.trim().split(/\n\s*\n/).map(b=>{const l=b.trim().split('\n');return l.length>=3&&l[1].includes('-->')?[l[0],l[1],l.slice(2).join(' ')]:null}).filter(Boolean)}
async function translateSrt(srt,key){
  const blocks=parse(srt),out=new Array(blocks.length);
  const progressFile=path.join(CACHE,key+'.progress.json');
  let done={}; try{done=JSON.parse(fs.readFileSync(progressFile,'utf8'))}catch(e){}
  for(let i=0;i<blocks.length;i+=100){
    const chunk=blocks.slice(i,i+100);
    if(done[i]&&done[i].length===chunk.length){chunk.forEach((b,j)=>out[i+j]=[b[0],b[1],done[i][j]]);continue;}
    const numbered=chunk.map((b,j)=>`${j+1}. ${b[2]}`).join('\n');
    const reply=await gemini('Translate each numbered subtitle line to European Portuguese (PT-PT), natural spoken style. Reply with the same numbering, one line each, nothing else:\n'+numbered);
    const got={}; for(const line of reply.split('\n')){const m=line.trim().match(/^(\d+)[.)]\s*(.*)/); if(m)got[+m[1]]=m[2]}
    const lines=chunk.map((b,j)=>got[j+1]||b[2]);
    done[i]=lines; fs.writeFileSync(progressFile,JSON.stringify(done));
    chunk.forEach((b,j)=>out[i+j]=[b[0],b[1],lines[j]]);
    console.log('translated',Math.min(i+100,blocks.length),'/',blocks.length);
    if(i+100<blocks.length) await sleep(4500);
  }
  try{fs.unlinkSync(progressFile)}catch(e){}
  return out.map(b=>b.join('\n')).join('\n\n')+'\n';
}
async function openSubtitlesList(type,id){
  const base=process.env.OPENSUBTITLES_ADDON||'https://opensubtitles-v3.strem.io';
  const r=await fetch(`${base}/subtitles/${type}/${id}.json`);
  if(!r.ok) throw new Error('OpenSubtitles '+r.status);
  const d=await r.json(); return d.subtitles||[];
}
async function fetchSrt(entry){
  if(!entry) return null;
  try{const s=await fetch(entry.url); if(!s.ok) return null; const t=await s.text();
    return t.includes('-->')?t:null;}catch(e){return null}
}
// Instant path: existing Portuguese subtitle (PT first, then BR), no AI needed
async function portugueseSrt(type,id){
  try{
    const subs=await openSubtitlesList(type,id);
    for(const lang of ['por','pob']){
      const t=await fetchSrt(subs.find(s=>s.lang===lang));
      if(t){console.log('legenda portuguesa existente',lang,id); return t;}
    }
  }catch(e){console.log('sem legenda portuguesa',e.message)}
  return null;
}
async function englishSrt(type,id){
  const [imdb,season,episode]=id.split(':');
  if(process.env.SUBTITLE_SOURCE_URL){
    const url=process.env.SUBTITLE_SOURCE_URL.replace('{imdb}',imdb).replace('{season}',season||'').replace('{episode}',episode||'');
    const r=await fetch(url); if(r.ok) return await r.text();
  }
  const subs=await openSubtitlesList(type,id);
  const en=subs.find(s=>(s.lang||'').startsWith('en'));
  if(!en) throw new Error('sem legenda inglesa');
  const t=await fetchSrt(en); if(!t) throw new Error('legenda inglesa invalida');
  return t;
}
const server=http.createServer(async(req,res)=>{
  const url=new URL(req.url,'http://x'), send=(code,type,body)=>{res.writeHead(code,{'Content-Type':type,'Access-Control-Allow-Origin':'*'});res.end(body)};
  try{
    if(url.pathname==='/'||url.pathname==='/health') return send(200,'application/json',JSON.stringify({ok:true,service:'Legendas IA PT',geminiConfigured:Boolean(process.env.GEMINI_API_KEY)}));
    if(url.pathname==='/manifest.json') return send(200,'application/json',JSON.stringify(manifest));
    let m=url.pathname.match(/^\/subtitles\/(movie|series)\/(.+)\.json$/);
    if(m){const host=req.headers.host,proto=req.headers['x-forwarded-proto']||'http';
      return send(200,'application/json',JSON.stringify({subtitles:[{id:'legendas-ia-pt',url:`${proto}://${host}/srt/${m[1]}/${m[2]}.srt`,lang:'por'}]}));}
    m=url.pathname.match(/^\/srt\/(movie|series)\/(.+)\.srt$/);
    if(m){const key=m[2].replace(/[^a-zA-Z0-9:]/g,'_'),file=path.join(CACHE,key+'.pt.srt');
      if(fs.existsSync(file)) return send(200,'text/plain; charset=utf-8',fs.readFileSync(file));
      const existing=await portugueseSrt(m[1],m[2]);
      if(existing){fs.writeFileSync(file,existing); return send(200,'text/plain; charset=utf-8',existing);}
      const pt=await translateSrt(await englishSrt(m[1],m[2]),key);
      fs.writeFileSync(file,pt); return send(200,'text/plain; charset=utf-8',pt);}
    send(404,'text/plain','not found');
  }catch(e){send(500,'text/plain',String(e.message||e))}
});
server.listen(PORT,()=>console.log('Legendas IA on',PORT));

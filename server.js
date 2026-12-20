// Legendas IA - Stremio/Nuvio addon prototype (no dependencies, Node 18+)
// Env on host: GEMINI_API_KEY (set in host panel, never in files)
// Optional: SUBTITLE_SOURCE_URL template with {imdb} {season} {episode} returning English SRT
// Optional: OPENSUBTITLES_ADDON base URL of OpenSubtitles v3 addon to borrow its English SRT links
const http=require('http'),fs=require('fs'),path=require('path');
const PORT=process.env.PORT||7000, CACHE=path.join(__dirname,'cache');
fs.mkdirSync(CACHE,{recursive:true});
const manifest={id:'org.legendas.ia',version:'0.1.0',name:'Legendas IA PT',description:'Traduz legendas inglesas para portugues europeu com IA',resources:['subtitles'],types:['movie','series'],idPrefixes:['tt'],catalogs:[],behaviorHints:{configurable:false}};
async function gemini(prompt){
  const r=await fetch('https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-lite-latest:generateContent',{
    method:'POST',headers:{'Content-Type':'application/json','x-goog-api-key':process.env.GEMINI_API_KEY||''},
    body:JSON.stringify({contents:[{parts:[{text:prompt}]}],generationConfig:{temperature:0.2}})});
  if(!r.ok) throw new Error('Gemini '+r.status);
  const d=await r.json(); return d.candidates[0].content.parts[0].text;
}
function parse(srt){return srt.trim().split(/\n\s*\n/).map(b=>{const l=b.trim().split('\n');return l.length>=3&&l[1].includes('-->')?[l[0],l[1],l.slice(2).join(' ')]:null}).filter(Boolean)}
async function translateSrt(srt){
  const blocks=parse(srt),out=[];
  for(let i=0;i<blocks.length;i+=40){
    const chunk=blocks.slice(i,i+40);
    const numbered=chunk.map((b,j)=>`${j+1}. ${b[2]}`).join('\n');
    const reply=await gemini('Translate each numbered subtitle line to European Portuguese (PT-PT), natural spoken style. Reply with the same numbering, one line each, nothing else:\n'+numbered);
    const got={}; for(const line of reply.split('\n')){const m=line.trim().match(/^(\d+)[.)]\s*(.*)/); if(m)got[+m[1]]=m[2]}
    chunk.forEach((b,j)=>out.push([b[0],b[1],got[j+1]||b[2]]));
  }
  return out.map(b=>b.join('\n')).join('\n\n')+'\n';
}
async function englishSrt(type,id){
  const [imdb,season,episode]=id.split(':');
  if(process.env.SUBTITLE_SOURCE_URL){
    const url=process.env.SUBTITLE_SOURCE_URL.replace('{imdb}',imdb).replace('{season}',season||'').replace('{episode}',episode||'');
    const r=await fetch(url); if(r.ok) return await r.text();
  }
  const base=process.env.OPENSUBTITLES_ADDON||'https://opensubtitles-v3.strem.io';
  const r=await fetch(`${base}/subtitles/${type}/${id}.json`);
  if(!r.ok) throw new Error('OpenSubtitles '+r.status);
  const d=await r.json();
  const en=(d.subtitles||[]).find(s=>(s.lang||'').startsWith('en'));
  if(!en) throw new Error('sem legenda inglesa');
  const s=await fetch(en.url); return await s.text();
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
      const pt=await translateSrt(await englishSrt(m[1],m[2]));
      fs.writeFileSync(file,pt); return send(200,'text/plain; charset=utf-8',pt);}
    send(404,'text/plain','not found');
  }catch(e){send(500,'text/plain',String(e.message||e))}
});
server.listen(PORT,()=>console.log('Legendas IA on',PORT));

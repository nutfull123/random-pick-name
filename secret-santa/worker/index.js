const SITE_ORIGIN = 'https://secret-santa-nut.ochreigloo16.chatgpt.site';
const GITHUB_ORIGIN = 'https://nutfull123.github.io';
const token = () => Array.from(crypto.getRandomValues(new Uint8Array(24)), b=>b.toString(16).padStart(2,'0')).join('');
const hash = async s => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(s))),b=>b.toString(16).padStart(2,'0')).join('');
const validToken = s => typeof s === 'string' && /^[a-f0-9]{48}$/.test(s);
const encode = a => btoa(String.fromCharCode(...new Uint8Array(a)));
const clean = s => typeof s === 'string' ? s.normalize('NFC').trim() : '';
function rand(n) {
  const a=new Uint32Array(1), limit=2**32-(2**32%n);
  do crypto.getRandomValues(a); while(a[0]>=limit);
  return a[0]%n;
}
export function draw(n) {
  if (!Number.isInteger(n)||n<2) throw Error('invalid number');
  let a;
  do {
    a=Array.from({length:n},(_,i)=>i);
    for(let i=n-1;i>0;i--){const j=rand(i+1);[a[i],a[j]]=[a[j],a[i]]}
  } while(a.some((v,i)=>v===i));
  return a;
}
function summary(r) {
  return {id:r.id,title:r.title,budget:r.budget,date:r.date,created:r.created,immediate:true,ready:!!r.results&&r.results.every(Boolean),people:r.people.map(p=>({name:p.name,joined:!!p.auth}))};
}
const bytes = new TextEncoder();
const decode = s => Uint8Array.from(atob(s), c=>c.charCodeAt(0));
async function serverKey(env) {
  if(typeof env.DRAW_KEY_V2!=='string'||! /^[a-f0-9]{64}$/.test(env.DRAW_KEY_V2))throw error('ระบบจับฉลากยังไม่พร้อม',503);
  return crypto.subtle.importKey('raw',Uint8Array.from(env.DRAW_KEY_V2.match(/../g),x=>parseInt(x,16)),{name:'AES-GCM'},false,['encrypt','decrypt']);
}
const aad=(id,i)=>bytes.encode(id+':'+i);
async function seal(key,id,i,value) {
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const data=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:aad(id,i)},key,bytes.encode(String(value)));
  return {iv:encode(iv),data:encode(data)};
}
async function open(key,id,i,box) {
  return new TextDecoder().decode(await crypto.subtle.decrypt({name:'AES-GCM',iv:decode(box.iv),additionalData:aad(id,i)},key,decode(box.data)));
}
async function encryptFor(p,value) {
  const key=await crypto.subtle.importKey('jwk',p.publicKey,{name:'RSA-OAEP',hash:'SHA-256'},false,['encrypt']);
  return encode(await crypto.subtle.encrypt({name:'RSA-OAEP'},key,bytes.encode(String(value))));
}
// Fix the entire permutation once. Undrawn entries are encrypted under the
// server-only key; claimed entries use the participant's own public key.
async function initialize(r,env) {
  if(r.results)return false; // keep old completed rooms and all new draws intact
  const a=draw(r.people.length),key=await serverKey(env);
  r.results=Array(r.people.length).fill(null);
  r.pending=Array(r.people.length).fill(null);
  for(let offset=0;offset<a.length;offset+=64) {
    await Promise.all(a.slice(offset,offset+64).map(async(value,j)=>{
      const i=offset+j,p=r.people[i];
      if(p.auth)r.results[i]=await encryptFor(p,value);
      else r.pending[i]=await seal(key,r.id,i,value);
    }));
  }
  return true;
}
function error(message,status=400){return {message,status}}
const keyFor=id=>'rooms/'+id+'.json';
async function getRoom(env,id){
  if(!validToken(id)) throw error('ลิงก์ห้องไม่ถูกต้อง',404);
  const obj=await env.BUCKET.get(keyFor(id));
  if(!obj)throw error('ไม่พบห้องนี้',404);
  return {room:await obj.json(),etag:obj.etag};
}
async function change(env,id,fn){
  for(let i=0;i<12;i++){
    const {room,etag}=await getRoom(env,id);
    const out=await fn(room);
    if(out.noWrite)return out.data;
    if(await env.BUCKET.put(keyFor(id),JSON.stringify(room),{onlyIf:{etagMatches:etag},httpMetadata:{contentType:'application/json'}}))return out.data;
    await new Promise(r=>setTimeout(r,25+rand(100)));
  }
  throw error('มีผู้ใช้งานพร้อมกันจำนวนมาก กรุณากดใหม่',409);
}
async function api(req,env,u){
  if(req.method!=='POST')throw error('Method not allowed',405);
  if(!env.BUCKET)throw error('ระบบจัดเก็บข้อมูลยังไม่พร้อม',503);
  const raw=await req.text();
  if(raw.length>500000)throw error('ข้อมูลมีขนาดใหญ่เกินไป',413);
  let b;try{b=JSON.parse(raw)}catch{throw error('ข้อมูลไม่ถูกต้อง')}
  if(!b||Array.isArray(b)||typeof b!=='object')throw error('ข้อมูลไม่ถูกต้อง');
  if(u.pathname==='/api/create'){
    const title=clean(b.title), budget=clean(b.budget),date=clean(b.date);
    const names=Array.isArray(b.names)?b.names.map(clean):[];
    if(!title||title.length>100||budget.length>100||date.length>32||names.length<2||names.some(x=>!x||x.length>100)||new Set(names.map(x=>x.toLocaleLowerCase())).size!==names.length)throw error('กรุณากรอกชื่อห้องและรายชื่ออย่างน้อย 2 คน โดยชื่อไม่ซ้ำกัน');
    const room={id:token(),title,budget,date,created:new Date().toISOString(),people:names.map(name=>({name})),results:null};
    await initialize(room,env);
    await env.BUCKET.put(keyFor(room.id),JSON.stringify(room),{onlyIf:{etagDoesNotMatch:'*'},httpMetadata:{contentType:'application/json'}});
    return summary(room);
  }
  if(u.pathname==='/api/status'){
    const {room}=await getRoom(env,b.id);
    if(room.results)return summary(room);
    return change(env,b.id,async r=>({noWrite:!await initialize(r,env),data:summary(r)}));
  }
  if(!Number.isInteger(b.member)||!validToken(b.secret))throw error('ข้อมูลสมาชิกไม่ถูกต้อง');
  const auth=await hash(b.secret);
  if(u.pathname==='/api/join'){
    const jwk=b.publicKey;
    if(!jwk||jwk.kty!=='RSA'||typeof jwk.n!=='string'||jwk.n.length!==342||jwk.e!=='AQAB'||jwk.d!==undefined)throw error('กุญแจไม่ถูกต้อง');
    try{await crypto.subtle.importKey('jwk',jwk,{name:'RSA-OAEP',hash:'SHA-256'},false,['encrypt'])}catch{throw error('กุญแจไม่ถูกต้อง')}
    return change(env,b.id,async r=>{
      const p=r.people[b.member];
      if(!p)throw error('ไม่พบสมาชิก');
      if(p.auth===auth){const changed=await initialize(r,env);return {noWrite:!changed,data:summary(r)};}
      if(p.auth)throw error('ชื่อนี้จับของขวัญแล้ว',409);
      if(r.people.some(x=>x.auth===auth))throw error('รหัสนี้ถูกใช้แล้ว',409);
      await initialize(r,env);
      const pending=r.pending?.[b.member];
      if(!pending)throw error('ไม่พบผลจับฉลากที่รออยู่',409);
      const value=await open(await serverKey(env),r.id,b.member,pending);
      Object.assign(p,{auth,publicKey:{kty:'RSA',n:jwk.n,e:jwk.e,alg:'RSA-OAEP-256',ext:true}});
      r.results[b.member]=await encryptFor(p,value);
      r.pending[b.member]=null;
      return {data:summary(r)};
    });
  }
  if(u.pathname==='/api/result'){
    const {room:r}=await getRoom(env,b.id);
    if(!r.people[b.member]||r.people[b.member].auth!==auth)throw error('รหัสส่วนตัวไม่ถูกต้อง',403);
    if(!r.results){
      return change(env,b.id,async current=>{
        const changed=await initialize(current,env);
        return {noWrite:!changed,data:{cipher:current.results[b.member]}};
      });
    }
    if(!r.results[b.member])throw error('กรุณาจับของขวัญก่อน',409);
    return {cipher:r.results[b.member]};
  }
  throw error('ไม่พบ API',404);
}
export default {async fetch(req,env){
  const u=new URL(req.url),origin=req.headers.get('Origin');
  const cors=origin===GITHUB_ORIGIN||origin===SITE_ORIGIN?{'Access-Control-Allow-Origin':origin,'Access-Control-Allow-Methods':'POST,OPTIONS','Access-Control-Allow-Headers':'Content-Type','Vary':'Origin'}:{};
  const headers={'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer',...cors};
  if(req.method==='OPTIONS')return new Response(null,{status:204,headers});
  if(u.pathname.startsWith('/api/')){
    try{return Response.json(await api(req,env,u),{headers})}
    catch(e){return Response.json({error:e.status?e.message:'ระบบขัดข้อง กรุณาลองใหม่'},{status:e.status||500,headers})}
  }
  if(u.pathname==='/')return new Response(page,{headers:{...headers,'Content-Type':'text/html; charset=utf-8','Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self' "+SITE_ORIGIN+"; base-uri 'none'; frame-ancestors 'none'"}});
  return new Response('Not found',{status:404,headers});
}};

const page = "<!doctype html>\n<html lang=\"th\"><head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\n<meta name=\"referrer\" content=\"no-referrer\">\n<title>จับของขวัญ อิอิ</title>\n<style>\n*{box-sizing:border-box}\n:root{font:16px/1.6 system-ui,\"Noto Sans Thai\",sans-serif;color:#182e28;background:#fbfaf6;--pine:#104c3b;--quiet:#536961;--rule:#dadfd6;--red:#b43829}\nbody,h1,h2,p,ul{margin:0}\n[hidden]{display:none!important}\nmain,header{max-width:760px;margin:auto;padding-inline:clamp(18px,5vw,40px)}\nheader{display:flex;align-items:center;gap:12px;padding-block:26px;color:var(--pine);font-size:1.25rem;font-weight:760}\nheader:after{content:\"\";height:1px;flex:1;background:var(--rule);margin-left:6px}\n.mark{width:31px;height:24px;background:linear-gradient(90deg,transparent 40%,#ffc493 40% 60%,transparent 60%),linear-gradient(var(--red) 28%,#fbfaf6 28% 35%,var(--red) 35%);position:relative;border-radius:2px;margin-top:7px;transform:rotate(-7deg)}\n.mark:before,.mark:after{content:\"\";position:absolute;bottom:100%;width:11px;height:6px;border:2px solid var(--red);border-radius:12px 12px 0 12px;left:1px;transform:skewY(16deg)}\n.mark:after{left:15px;transform:scaleX(-1) skewY(16deg)}\nmain{padding-bottom:60px}\nh1{font-size:clamp(1.85rem,5vw,2.4rem);line-height:1.35;letter-spacing:-.025em;overflow-wrap:anywhere}\nh2{font-size:1.15rem}\nform,#room-view{display:grid;gap:21px}\nlabel{display:block;font-weight:650;margin-bottom:6px}\ninput,textarea,select,button{font:inherit;color:inherit;border-radius:10px;min-height:49px;max-width:100%}\ninput,textarea,select{appearance:none;display:block;width:100%;min-width:0;background:white;border:1px solid #b8c5bf;padding:11px 13px}\ninput[type=date]{appearance:auto}\ntextarea{resize:vertical;min-height:156px}\n::placeholder{color:#76827c}\nbutton,summary{cursor:pointer;touch-action:manipulation}\nbutton{font-weight:680;border:0;background:var(--pine);color:white;padding:11px 18px;width:100%}\nbutton:hover{filter:brightness(1.12)}\nbutton:disabled{opacity:.48;cursor:default}\n:focus-visible{outline:3px solid #b95f37;outline-offset:3px}\n.row,.split{display:flex;gap:12px;align-items:center;justify-content:space-between}\n.split{display:grid;grid-template-columns:repeat(2,minmax(0,1fr))}\nsmall,.hint,summary,.tag,#room-meta,#name-count{font-size:.91rem;font-weight:400;color:var(--quiet)}\n#room-meta:not(:empty){margin-top:6px;font-size:1rem}\n#name-count{margin-left:auto}\n.hint{margin-top:6px}\ndetails{border-top:1px solid var(--rule);padding-top:14px}\nsummary{padding:6px 0;font-weight:600}\ndetails p{margin-block:8px}\n#room-view{gap:24px}\n#share,#backup,#hide-result{background:#e4eee7;color:var(--pine)}\n#share{margin-top:16px}\n#member-name{font-size:1.1rem;font-weight:600}\n#join,#reveal,#backup,#hide-result{margin-top:12px}\n#person{padding-right:40px}\n.select{position:relative}\n.select:after{content:\"\";width:8px;height:8px;border:solid var(--pine);border-width:0 2px 2px 0;position:absolute;right:18px;top:18px;transform:rotate(45deg);pointer-events:none}\n#result{background:#fff1dd;border-left:4px solid var(--red);padding:18px;margin-top:12px}\n#recipient{display:block;overflow-wrap:anywhere;font-size:1.8rem;color:var(--red)}\n#result:not([hidden])~#reveal{display:none}\n#refresh,#new-room{width:auto;color:var(--pine);background:none;padding:8px 0;font-size:.94rem;font-weight:600}\n#new-room{display:inline-block}\n.bar{height:6px;border-radius:5px;background:#dfe6df;overflow:hidden}\n.bar i{display:block;height:100%;background:var(--pine)}\nul{padding:0;list-style:none}\nli{padding:12px 0;display:flex;justify-content:space-between;gap:14px;border-bottom:1px solid var(--rule);overflow-wrap:anywhere}\n.tag{flex:none}\n.done .tag{color:var(--pine);font-weight:650}\n#error{color:#a32d20;overflow-wrap:anywhere}\n#error:not(:empty){padding:12px 0}\n@media(max-width:480px){header{padding-block:20px}.split{grid-template-columns:1fr;gap:16px}form,#room-view{gap:17px}}\n</style></head>\n<body>\n<header><i class=\"mark\" aria-hidden=\"true\"></i>จับของขวัญ อิอิ</header>\n<main>\n<p id=\"error\" role=\"alert\"></p>\n<p id=\"loading\" role=\"status\" hidden>กำลังเปิดห้อง…</p>\n<div id=\"create\">\n<form id=\"create-form\">\n<h1>สร้างห้องแลกของขวัญ</h1>\n<div><label for=\"title\">ชื่อกิจกรรม</label><input id=\"title\" required maxlength=\"100\" placeholder=\"เช่น ปีใหม่กับเพื่อน\"></div>\n<div><div class=\"row\"><label for=\"names\">รายชื่อผู้เข้าร่วม</label><span id=\"name-count\">0 คน</span></div>\n<textarea id=\"names\" required rows=\"5\" placeholder=\"ใส่ชื่อคนละบรรทัด&#10;ฟ้า&#10;นัท&#10;บีม\" aria-describedby=\"names-help\"></textarea>\n<p class=\"hint\" id=\"names-help\">อย่างน้อย 2 คน ชื่อต้องไม่ซ้ำกัน ถ้าร่วมเล่นด้วยให้ใส่ชื่อคุณด้วย</p></div>\n<div class=\"split\">\n<div><label for=\"budget\">งบของขวัญ <small>(ถ้ามี)</small></label><input id=\"budget\" maxlength=\"100\" placeholder=\"เช่น 100–150 บาท\"></div>\n<div><label for=\"date\">วันแลกของขวัญ <small>(ถ้ามี)</small></label><input id=\"date\" type=\"date\"></div>\n</div>\n<button id=\"create-btn\">สร้างห้องและรับลิงก์</button>\n<details><summary>วิธีเล่นและความเป็นส่วนตัว</summary><p>ส่งลิงก์ให้เฉพาะคนในกลุ่ม แต่ละคนเลือกชื่อของตัวเองแล้วจับได้ครั้งเดียว ระบบล็อกคู่ไว้ตั้งแต่สร้างห้อง ผู้จัดดูผลรวมไม่ได้</p><p>ทุกคนที่มีลิงก์เห็นรายชื่อและเลือกชื่อที่ยังว่างได้ ระบบไม่ได้ตรวจสอบตัวตน</p></details>\n</form></div>\n<div id=\"room-view\" hidden>\n<section><h1 id=\"room-title\"></h1><p id=\"room-meta\"></p><button id=\"share\">คัดลอกลิงก์ห้อง</button></section>\n<section id=\"join-box\" hidden>\n<label for=\"person\">คุณคือใคร</label><div class=\"select\"><select id=\"person\"></select></div>\n<p class=\"hint\">ตรวจชื่อให้ดีก่อนกด จับได้ครั้งเดียว</p>\n<button id=\"join\" disabled>จับของขวัญ</button></section>\n<section id=\"member-box\" hidden>\n<p id=\"member-name\"></p>\n<div id=\"result\" hidden><span>คุณต้องซื้อของขวัญให้</span><strong id=\"recipient\"></strong><button id=\"hide-result\">ซ่อนผล</button></div>\n<button id=\"reveal\" disabled>เปิดผลของฉัน</button></section>\n<section><div class=\"row\"><h2 id=\"progress-label\"></h2><button id=\"refresh\">รีเฟรช</button></div>\n<div class=\"bar\"><i id=\"progress-bar\"></i></div>\n<ul id=\"roster\" aria-label=\"ผู้เข้าร่วม\"></ul></section>\n<details><summary>สำรองหรือกู้คืนสิทธิ์ดูผล</summary>\n<p class=\"hint\">เปิดผลซ้ำได้ในเบราว์เซอร์เดิม ถ้าจะเปลี่ยนเครื่องให้เก็บไฟล์กุญแจไว้ ห้ามส่งไฟล์นี้ให้คนอื่น</p>\n<button id=\"backup\" hidden>บันทึกไฟล์กุญแจ</button>\n<label for=\"restore\">กู้คืนจากไฟล์กุญแจ</label><input type=\"file\" id=\"restore\" accept=\".json,application/json\"></details>\n<a href=\"?\" id=\"new-room\">สร้างห้องใหม่</a></div>\n</main>\n<script>\nconst API='https://secret-santa-nut.ochreigloo16.chatgpt.site';const $=id=>document.getElementById(id);const id=new URL(location.href).searchParams.get('room');let room=null,credential=null,busy=false;\nconst call=async(action,data)=>{const res=await fetch(API+'/api/'+action,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});const j=await res.json();if(!res.ok)throw Error(j.error||'ติดต่อระบบไม่สำเร็จ');return j};\nconst fail=e=>{$('loading').hidden=true;$('error').textContent=e.message||String(e)};const clear=()=>$('error').textContent='';\ndocument.addEventListener('visibilitychange',()=>{if(document.hidden)$('hide-result').click()});\nconst names=()=>$('names').value.split(/\\r?\\n/).map(s=>s.normalize('NFC').trim()).filter(Boolean);\n$('names').oninput=()=>$('name-count').textContent=names().length+' คน';\nconst storageKey=()=> 'secret-santa-v1:'+id;\nconst persist=c=>{localStorage.setItem(storageKey(),JSON.stringify(c));credential=c};\nconst toLink=roomId=>{const u=new URL(location.href);u.search='';u.hash='';u.searchParams.set('room',roomId);return u.href};\n$('create-form').onsubmit=async e=>{e.preventDefault();clear();$('create-btn').disabled=true;try{const r=await call('create',{title:$('title').value,budget:$('budget').value,date:$('date').value,names:names()});location.href=toLink(r.id)}catch(e){fail(e)}finally{$('create-btn').disabled=false}};\nfunction render(){\n const joined=room.people.filter(p=>p.joined).length; $('room-title').textContent=room.title;$('room-meta').textContent=[room.budget?'งบ '+room.budget:'',/^\\d{4}-\\d{2}-\\d{2}$/.test(room.date)?new Date(room.date+'T00:00:00').toLocaleDateString('th-TH',{day:'numeric',month:'short',year:'numeric'}):room.date].filter(Boolean).join(' • ');\n $('progress-label').textContent='จับแล้ว '+joined+' / '+room.people.length+' คน';$('progress-bar').style.width=100*joined/room.people.length+'%';\n $('loading').hidden=true;$('room-view').hidden=false;\n const mine=credential&&room.people[credential.member]?.joined&&credential.confirmed;\n $('join-box').hidden=!!mine||room.ready;$('member-box').hidden=!mine;$('reveal').disabled=!mine||(!room.immediate&&!room.ready);\n $('backup').hidden=!mine; if(mine)$('member-name').textContent='คุณคือ '+room.people[credential.member].name;\n const list=$('person'),old=list.value;\n const state=room.people.map(p=>Number(p.joined)).join('');\n if(list.dataset.state===state)return;\n list.dataset.state=state;\n list.replaceChildren(new Option('เลือกชื่อของคุณ',''));\n room.people.forEach((p,i)=>{if(!p.joined)list.add(new Option(p.name,i))});\n list.value=old;\n if(list.selectedIndex<0)list.selectedIndex=0;\n list.onchange=()=>{$('join').disabled=busy||!list.value};\n list.onchange();\n $('roster').replaceChildren();room.people.forEach(p=>{const li=document.createElement('li'),name=document.createElement('span'),tag=document.createElement('span');name.textContent=p.name;tag.className='tag';tag.textContent=p.joined?'✓ จับแล้ว':'ยังไม่ได้จับ';if(p.joined)li.className='done';li.append(name,tag);$('roster').append(li)});\n}\nasync function refresh(){if(!id)return;room=await call('status',{id});render()}\n$('refresh').onclick=()=>{clear();refresh().catch(fail)};\n$('share').onclick=async()=>{try{await navigator.clipboard.writeText(toLink(id));$('share').textContent='คัดลอกแล้ว';setTimeout(()=>$('share').textContent='คัดลอกลิงก์ห้อง',2200)}catch{prompt('คัดลอกลิงก์นี้',toLink(id))}};\n$('join').onclick=async()=>{if(busy||!$('person').value)return;busy=true;clear();$('join').disabled=true;try{const member=Number($('person').value);if(!credential||credential.member!==member){const keys=await crypto.subtle.generateKey({name:'RSA-OAEP',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},true,['encrypt','decrypt']);const secret=Array.from(crypto.getRandomValues(new Uint8Array(24)),b=>b.toString(16).padStart(2,'0')).join('');persist({id,member,secret,publicKey:await crypto.subtle.exportKey('jwk',keys.publicKey),privateKey:await crypto.subtle.exportKey('jwk',keys.privateKey),confirmed:false})}\nroom=await call('join',{id,member,secret:credential.secret,publicKey:credential.publicKey});persist({...credential,confirmed:true});render();await revealResult()}catch(e){fail(e)}finally{busy=false;$('join').disabled=!$('person').value}};\nasync function revealResult(){clear();$('reveal').disabled=true;try{const result=await call('result',{id,member:credential.member,secret:credential.secret});const key=await crypto.subtle.importKey('jwk',credential.privateKey,{name:'RSA-OAEP',hash:'SHA-256'},false,['decrypt']);const idx=Number(new TextDecoder().decode(await crypto.subtle.decrypt({name:'RSA-OAEP'},key,Uint8Array.from(atob(result.cipher),c=>c.charCodeAt(0)))));if(!Number.isInteger(idx)||!room.people[idx]||idx===credential.member)throw Error('ผลไม่ถูกต้อง');$('recipient').textContent=room.people[idx].name;$('result').hidden=false}catch(e){fail(e)}finally{$('reveal').disabled=false}}\n$('reveal').onclick=revealResult;\n$('hide-result').onclick=()=>{$('result').hidden=true;$('recipient').textContent=''};\n$('backup').onclick=()=>{const a=document.createElement('a'),url=URL.createObjectURL(new Blob([JSON.stringify(credential)],{type:'application/json'}));a.href=url;a.download='secret-santa-key.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000)};\n$('restore').onchange=async()=>{clear();try{const c=JSON.parse(await $('restore').files[0].text());if(c.id!==id||!Number.isInteger(c.member)||!room.people[c.member]?.joined||!/^[a-f0-9]{48}$/.test(c.secret)||!c.privateKey?.d)throw Error('ไฟล์ไม่ตรงกับห้อง');await crypto.subtle.importKey('jwk',c.privateKey,{name:'RSA-OAEP',hash:'SHA-256'},false,['decrypt']);await call('result',{id,member:c.member,secret:c.secret});$('hide-result').click();persist({...c,confirmed:true});render()}catch(e){fail(e)}};\nif(id){$('create').hidden=true;$('loading').hidden=false;try{credential=JSON.parse(localStorage.getItem(storageKey())||'null')}catch{}refresh().then(async()=>{if(credential&&!credential.confirmed){try{room=await call('join',{id,member:credential.member,secret:credential.secret,publicKey:credential.publicKey});persist({...credential,confirmed:true});render()}catch(e){fail(e)}}}).catch(fail);setInterval(()=>{if(!busy&&!room?.ready&&!document.hidden)refresh().catch(fail)},3500)}\n</script></body></html>\n";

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

const page = "<!doctype html>\n<html lang=\"th\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><meta name=\"referrer\" content=\"no-referrer\"><title>จับของขวัญ อิอิ</title>\n<style>\n:root{font-family:system-ui,-apple-system,sans-serif;color:#172f28;background:#f9f5ed;line-height:1.6;--green:#164f3c;--red:#ad3b38;--line:#e5dfd4}*{box-sizing:border-box}body{margin:0}button,input,select,textarea{font:inherit}header{max-width:1024px;margin:auto;display:flex;align-items:center;justify-content:space-between;padding:22px 24px}header b{font-size:20px;letter-spacing:-.5px}a{color:var(--green);text-decoration:none}main{max-width:1024px;margin:auto;padding:0 24px 44px}.hero{position:relative;overflow:hidden;background:var(--green);color:#fff;border-radius:24px;padding:36px;display:grid;grid-template-columns:1fr auto;align-items:center;gap:20px}.hero h1{font-size:clamp(30px,5vw,56px);line-height:1.15;margin:10px 0 14px;letter-spacing:-1.8px}.hero p{color:#e3e9d9;max-width:480px;margin:0}.gift{font-size:110px;filter:drop-shadow(0 9px 10px #08291e90);transform:rotate(-10deg)}.eyebrow{font-size:13px;letter-spacing:2px;text-transform:uppercase;color:#e8c89d;font-weight:700}.layout{display:grid;grid-template-columns:1.5fr 1fr;gap:18px;margin-top:20px}.panel{border:1px solid var(--line);background:#fff;border-radius:20px;padding:24px;min-width:0}.panel h2{font-size:23px;margin:0 0 6px}.panel p{margin:0 0 16px;color:#65746a}.muted{color:#65746a;font-size:14px}label{display:block;font-weight:650;margin:16px 0 6px}input,textarea,select{width:100%;border:1px solid #c9d1c9;border-radius:10px;padding:12px;background:#fff;color:#172f28;min-height:48px}textarea{resize:vertical;min-height:180px}button{border:0;background:var(--green);color:white;border-radius:12px;min-height:48px;padding:12px 18px;font-weight:700;cursor:pointer}button.secondary{background:#eef2eb;color:var(--green)}button:disabled{opacity:.5;cursor:not-allowed}button:focus-visible,input:focus-visible,textarea:focus-visible,select:focus-visible{outline:3px solid #ce9160;outline-offset:2px}.full{width:100%;margin-top:17px}.row{display:flex;gap:10px;flex-wrap:wrap;align-items:center}.row>*{flex:1}.twocol{display:grid;grid-template-columns:1fr 1fr;gap:14px}.steps{list-style:none;padding:0;margin:18px 0}.steps li{padding:14px 0;border-top:1px solid var(--line);display:flex;gap:12px;align-items:flex-start}.num{width:32px;height:32px;display:grid;place-items:center;border-radius:50%;background:#e9efe5;flex:none;font-weight:800;color:var(--green)}.steps strong{display:block}.notice{padding:13px;border-radius:10px;background:#fff3d8;font-size:14px;color:#73582d;margin-top:16px}.error{color:#a52626!important;font-weight:650;white-space:pre-wrap;margin-top:12px!important}.roster{list-style:none;padding:0;margin:0;max-height:300px;overflow:auto}.roster li{display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid var(--line);padding:10px 2px;gap:12px;overflow-wrap:anywhere}.tag{color:#5f7567;font-size:13px;flex-shrink:0}.bar{height:9px;border-radius:10px;background:#e6ebe4;overflow:hidden;margin:12px 0}.bar i{display:block;height:100%;background:var(--green)}.result{text-align:center;padding:25px;background:#f3f8ef;border:2px dashed #aac29f;border-radius:18px;margin-top:18px;overflow-wrap:anywhere}.result strong{display:block;margin:8px 0;font-size:30px;color:var(--green)}[hidden]{display:none!important}footer{text-align:center;color:#778379;font-size:13px;margin-top:24px}#room-title{overflow-wrap:anywhere}@media(max-width:680px){header{padding:16px}main{padding:0 14px 28px}.layout{grid-template-columns:1fr}.hero{padding:24px;gap:8px}.gift{font-size:62px}.panel{padding:18px}.twocol{grid-template-columns:1fr}}\n</style></head><body><header><b>🎁 จับของขวัญ อิอิ</b><a href=\"https://nutfull123.github.io/random-pick-name/\">สุ่มชื่อทั่วไป</a></header><main>\n<section class=\"hero\"><div><h1>จับของขวัญ อิอิ</h1><p>จับเวลาไหนก็ได้ ไม่ต้องรอเพื่อน แต่ละคนรู้เฉพาะชื่อคนที่ตัวเองต้องซื้อของให้</p></div><div class=\"gift\" aria-hidden=\"true\">🎁</div></section>\n<div class=\"layout\" id=\"create\"><section class=\"panel\"><h2>สร้างห้องจับฉลาก</h2><p>ใส่รายชื่อแล้วแชร์ลิงก์ เพื่อนแต่ละคนจับได้ตามสะดวก</p><form id=\"create-form\"><label for=\"title\">ชื่อกิจกรรม</label><input id=\"title\" required maxlength=\"100\" placeholder=\"เช่น แลกของขวัญปีใหม่\"><div class=\"twocol\"><div><label for=\"budget\">งบของขวัญ (ไม่บังคับ)</label><input id=\"budget\" maxlength=\"100\" placeholder=\"เช่น 300 บาท\"></div><div><label for=\"date\">วันแลกของขวัญ</label><input id=\"date\" type=\"date\"></div></div><label for=\"names\">รายชื่อผู้เข้าร่วม <span class=\"muted\" id=\"name-count\">0 คน</span></label><textarea id=\"names\" required placeholder=\"พิมพ์ชื่อคนละบรรทัด&#10;ฟ้า&#10;นัท&#10;บีม\"></textarea><span class=\"muted\">อย่างน้อย 2 คน • ชื่อซ้ำให้เพิ่มคำแยกชื่อ • ใส่ชื่อคุณเองด้วยหากร่วมเล่น</span><button class=\"full\" id=\"create-btn\">สร้างห้องและรับลิงก์</button></form></section>\n<aside class=\"panel\"><h2>วิธีเล่น</h2><ul class=\"steps\"><li><span class=\"num\">1</span><div><strong>สร้างห้อง</strong><span class=\"muted\">พิมพ์รายชื่อทุกคนและแชร์ลิงก์เดียวกัน</span></div></li><li><span class=\"num\">2</span><div><strong>เลือกชื่อตัวเอง</strong><span class=\"muted\">เลือกชื่อของตัวเองแล้วกดจับได้ทันที</span></div></li><li><span class=\"num\">3</span><div><strong>เปิดของขวัญลับ</strong><span class=\"muted\">ไม่ต้องรอเพื่อน ผลไม่ซ้ำและไม่มีคนจับได้ตัวเอง</span></div></li></ul><div class=\"notice\">ผลจับฉลากถูกเข้ารหัส ผู้จัดไม่มีหน้าดูผลรวม แต่ทุกคนต้องเลือกชื่อของตนเองอย่างซื่อสัตย์</div></aside></div>\n<div id=\"room-view\" class=\"layout\" hidden><section class=\"panel\"><h2 id=\"room-title\"></h2><p id=\"room-meta\"></p><div class=\"row\"><button class=\"secondary\" id=\"share\">คัดลอกลิงก์ห้อง</button><button class=\"secondary\" id=\"refresh\">อัปเดตสถานะ</button></div><label id=\"progress-label\">ผู้เข้าร่วม</label><div class=\"bar\"><i id=\"progress-bar\"></i></div><p id=\"room-status\" role=\"status\"></p><div id=\"join-box\"><label for=\"person\">เลือกชื่อของคุณ</label><select id=\"person\"></select><button id=\"join\" class=\"full\">จับของขวัญของฉัน</button><div class=\"notice\">จับได้ครั้งเดียว ใช้เครื่องและลิงก์เดิมเพื่อดูผล หรือเก็บไฟล์กุญแจสำรอง</div></div><div id=\"member-box\" hidden><p id=\"member-name\"></p><button id=\"reveal\" class=\"full\" disabled>เปิดผลจับฉลากของฉัน</button><div class=\"result\" id=\"result\" hidden><span>คุณต้องซื้อของขวัญให้</span><strong id=\"recipient\"></strong><span class=\"muted\">เก็บชื่อนี้เป็นความลับนะ!</span><button class=\"secondary full\" id=\"hide-result\">ซ่อนผล</button></div><button id=\"backup\" class=\"secondary full\">บันทึกกุญแจส่วนตัวสำรอง</button></div><details><summary class=\"muted\">กู้คืนสิทธิ์จากไฟล์สำรอง</summary><input type=\"file\" id=\"restore\" accept=\".json,application/json\"></details></section><aside class=\"panel\"><h2>รายชื่อผู้เข้าร่วม</h2><p>แสดงเฉพาะสถานะ ไม่แสดงผลจับคู่</p><ul class=\"roster\" id=\"roster\"></ul><a href=\"?\" id=\"new-room\">สร้างห้องใหม่</a></aside></div><p id=\"error\" class=\"error\" role=\"alert\"></p><footer>จับของขวัญ อิอิ · จับฉลากอย่างเป็นส่วนตัว</footer></main>\n<script>\nconst API='https://secret-santa-nut.ochreigloo16.chatgpt.site';const $=id=>document.getElementById(id);const id=new URL(location.href).searchParams.get('room');let room=null,credential=null,busy=false;\nconst call=async(action,data)=>{const res=await fetch(API+'/api/'+action,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});const j=await res.json();if(!res.ok)throw Error(j.error||'ติดต่อระบบไม่สำเร็จ');return j};\nconst fail=e=>{$('error').textContent=e.message||String(e)};const clear=()=>$('error').textContent='';\nconst names=()=>$('names').value.split(/\\r?\\n/).map(s=>s.normalize('NFC').trim()).filter(Boolean);\n$('names').oninput=()=>$('name-count').textContent=names().length+' คน';\nconst storageKey=()=> 'secret-santa-v1:'+id;\nconst persist=c=>{localStorage.setItem(storageKey(),JSON.stringify(c));credential=c};\nconst toLink=roomId=>{const u=new URL(location.href);u.search='';u.hash='';u.searchParams.set('room',roomId);return u.href};\n$('create-form').onsubmit=async e=>{e.preventDefault();clear();$('create-btn').disabled=true;try{const r=await call('create',{title:$('title').value,budget:$('budget').value,date:$('date').value,names:names()});location.href=toLink(r.id)}catch(e){fail(e)}finally{$('create-btn').disabled=false}};\nfunction render(){\n const joined=room.people.filter(p=>p.joined).length; $('room-title').textContent=room.title;$('room-meta').textContent=[room.budget?'งบ '+room.budget:'',room.date?'วัน '+room.date:''].filter(Boolean).join(' • ');\n $('progress-label').textContent='จับแล้ว '+joined+' / '+room.people.length+' คน';$('progress-bar').style.width=100*joined/room.people.length+'%';\n $('room-status').textContent=room.ready?'ทุกคนจับของขวัญแล้ว':'จับได้เลย ไม่ต้องรอเพื่อน';\n const mine=credential&&room.people[credential.member]?.joined&&credential.confirmed;\n $('join-box').hidden=!!mine||room.ready;$('member-box').hidden=!mine;$('reveal').disabled=!mine||(!room.immediate&&!room.ready);\n if(mine)$('member-name').textContent='คุณคือ '+room.people[credential.member].name;\n const old=$('person').value;$('person').replaceChildren();room.people.forEach((p,i)=>{if(!p.joined||credential&&credential.member===i&&!credential.confirmed){const opt=new Option(p.name,i);$('person').add(opt)}});if([...$('person').options].some(o=>o.value===old))$('person').value=old;$('join').disabled=!$('person').options.length;\n $('roster').replaceChildren();room.people.forEach(p=>{const li=document.createElement('li'),name=document.createElement('span'),tag=document.createElement('span');name.textContent=p.name;tag.className='tag';tag.textContent=p.joined?'✓ จับแล้ว':'ยังไม่ได้จับ';li.append(name,tag);$('roster').append(li)});\n}\nasync function refresh(){if(!id)return;room=await call('status',{id});render()}\n$('refresh').onclick=()=>{clear();refresh().catch(fail)};\n$('share').onclick=async()=>{try{await navigator.clipboard.writeText(toLink(id));$('share').textContent='คัดลอกแล้ว';setTimeout(()=>$('share').textContent='คัดลอกลิงก์ห้อง',2200)}catch{prompt('คัดลอกลิงก์นี้',toLink(id))}};\n$('join').onclick=async()=>{if(busy||!$('person').options.length)return;busy=true;clear();$('join').disabled=true;try{const member=Number($('person').value);if(!credential||credential.member!==member){const keys=await crypto.subtle.generateKey({name:'RSA-OAEP',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},true,['encrypt','decrypt']);const secret=Array.from(crypto.getRandomValues(new Uint8Array(24)),b=>b.toString(16).padStart(2,'0')).join('');persist({id,member,secret,publicKey:await crypto.subtle.exportKey('jwk',keys.publicKey),privateKey:await crypto.subtle.exportKey('jwk',keys.privateKey),confirmed:false})}\nroom=await call('join',{id,member,secret:credential.secret,publicKey:credential.publicKey});persist({...credential,confirmed:true});render();await revealResult()}catch(e){fail(e)}finally{busy=false;$('join').disabled=false}};\nasync function revealResult(){clear();$('reveal').disabled=true;try{const result=await call('result',{id,member:credential.member,secret:credential.secret});const key=await crypto.subtle.importKey('jwk',credential.privateKey,{name:'RSA-OAEP',hash:'SHA-256'},false,['decrypt']);const idx=Number(new TextDecoder().decode(await crypto.subtle.decrypt({name:'RSA-OAEP'},key,Uint8Array.from(atob(result.cipher),c=>c.charCodeAt(0)))));if(!Number.isInteger(idx)||!room.people[idx]||idx===credential.member)throw Error('ผลไม่ถูกต้อง');$('recipient').textContent=room.people[idx].name;$('result').hidden=false}catch(e){fail(e)}finally{$('reveal').disabled=false}}\n$('reveal').onclick=revealResult;\n$('hide-result').onclick=()=>{$('result').hidden=true;$('recipient').textContent=''};\n$('backup').onclick=()=>{const a=document.createElement('a'),url=URL.createObjectURL(new Blob([JSON.stringify(credential)],{type:'application/json'}));a.href=url;a.download='secret-santa-key.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000)};\n$('restore').onchange=async()=>{clear();try{const c=JSON.parse(await $('restore').files[0].text());if(c.id!==id||!Number.isInteger(c.member)||!room.people[c.member]?.joined||!/^[a-f0-9]{48}$/.test(c.secret)||!c.privateKey?.d)throw Error('ไฟล์ไม่ตรงกับห้อง');await crypto.subtle.importKey('jwk',c.privateKey,{name:'RSA-OAEP',hash:'SHA-256'},false,['decrypt']);persist({...c,confirmed:true});render()}catch(e){fail(e)}};\nif(id){$('create').hidden=true;$('room-view').hidden=false;try{credential=JSON.parse(localStorage.getItem(storageKey())||'null')}catch{}refresh().then(async()=>{if(credential&&!credential.confirmed){try{room=await call('join',{id,member:credential.member,secret:credential.secret,publicKey:credential.publicKey});persist({...credential,confirmed:true});render()}catch(e){fail(e)}}}).catch(fail);setInterval(()=>{if(!busy&&!document.hidden)refresh().catch(fail)},3500)}\n</script></body></html>\n";

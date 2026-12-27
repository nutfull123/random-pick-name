import assert from 'node:assert/strict';
import app,{draw} from './worker/index.js';
for(const n of [2,3,5,20,300])for(let i=0;i<100;i++){const a=draw(n);assert.equal(new Set(a).size,n);assert(a.every((v,i)=>v!==i))}
class Bucket{m=new Map();v=0;async get(k){let x=this.m.get(k);return x&&{etag:x.etag,json:async()=>JSON.parse(x.data)}}async put(k,data,o){const old=this.m.get(k);if(o.onlyIf.etagMatches&&old?.etag!==o.onlyIf.etagMatches)return null;if(o.onlyIf.etagDoesNotMatch==='*'&&old)return null;const etag=String(++this.v);this.m.set(k,{etag,data});return{etag}}}
const env={BUCKET:new Bucket(),DRAW_KEY_V2:"a".repeat(64)};
const call=async (op,b)=>{const r=await app.fetch(new Request('https://test/api/'+op,{method:'POST',body:JSON.stringify(b)}),env);return [r.status,await r.json()]};
let [status,room]=await call('create',{title:'Test',names:['A','B','C','D','E']});assert.equal(status,200);const id=room.id;
assert.equal((await call('create',{title:'Test',names:['A','a']}))[0],400);
const users=await Promise.all(room.people.map(async(_,member)=>{const k=await crypto.subtle.generateKey({name:'RSA-OAEP',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},true,['encrypt','decrypt']);return {id,member,secret:crypto.randomUUID().replaceAll('-','')+'abcdef0123456789',publicKey:await crypto.subtle.exportKey('jwk',k.publicKey),privateKey:k.privateKey}}));
const first=await call('join',users[0]);assert.equal(first[0],200);assert(first[1].immediate);assert.equal(first[1].ready,false);
const [earlyStatus,early]=await call('result',users[0]);assert.equal(earlyStatus,200);
const earlyValue=Number(new TextDecoder().decode(await crypto.subtle.decrypt({name:'RSA-OAEP'},users[0].privateKey,Uint8Array.from(atob(early.cipher),c=>c.charCodeAt(0)))));assert(earlyValue!==0);
assert.equal((await call('result',{...users[0],member:1}))[0],403);
const join=await Promise.all(users.slice(1).map(({privateKey,...u})=>call('join',u)));assert(join.every(x=>x[0]===200),JSON.stringify(join));
const [,s]=await call('status',{id});assert(s.ready);assert(!JSON.stringify(s).includes('cipher'));assert(!JSON.stringify(s).includes('publicKey'));assert.equal((await call('result',{...users[0],member:1}))[0],403);
const outcomes=await Promise.all(users.map(async u=>{const [status,res]=await call('result',u);assert.equal(status,200);return Number(new TextDecoder().decode(await crypto.subtle.decrypt({name:'RSA-OAEP'},u.privateKey,Uint8Array.from(atob(res.cipher),c=>c.charCodeAt(0)))))}));assert.equal(outcomes[0],earlyValue);assert.equal(new Set(outcomes).size,users.length);assert(outcomes.every((v,i)=>v!==i));
assert.equal((await call('join',{...users[0],secret:'a'.repeat(48)}))[0],409);assert.equal((await call('result',users[0]))[1].cipher,early.cipher);
// Upgrade a room from the previous version that had one registered user.
const legacyId='b'.repeat(48),auth=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(users[0].secret))),b=>b.toString(16).padStart(2,'0')).join('');
await env.BUCKET.put('rooms/'+legacyId+'.json',JSON.stringify({id:legacyId,title:'Legacy',people:[{name:'A',auth,publicKey:users[0].publicKey},{name:'B'}],results:null}),{onlyIf:{etagDoesNotMatch:'*'}});
const [legacyStatus,legacy]=await call('status',{id:legacyId});assert.equal(legacyStatus,200);assert.equal(legacy.ready,false);
assert.equal((await call('result',{...users[0],id:legacyId}))[0],200);
assert.equal((await call('join',{...users[1],id:legacyId}))[0],200);
assert.equal((await call('result',{...users[1],id:legacyId}))[0],200);
console.log('PASS: 500 randomized draws, immediate result, later joins, fixed results, privacy, unauthorized result, duplicate claim, legacy upgrade');

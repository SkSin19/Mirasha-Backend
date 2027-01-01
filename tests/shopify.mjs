import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { buildSchema, parse, validate, Kind } from "graphql";
import { getVariableValues } from "graphql/execution/values.js";
const schema = existsSync("schema.graphql") ? buildSchema(readFileSync("schema.graphql","utf8"),{assumeValid:true}) : null;
console.log("schema validation:", schema ? "real Shopify 2026-10 schema" : "UNAVAILABLE");
const sfSchema=buildSchema(readFileSync("storefront.graphql","utf8"),{assumeValid:true}); const seen = new Set(), bad = []; const defs=new Map(), cols=new Map(); let lag=false; let n = 100, down = false, tokens = 0; const log = [];
const store = new Map(); let scopes=["write_products","write_inventory","read_locations","write_publications"], tokenScopes=scopes; const discounts=new Map(); let lastCart=null;
const D=(d)=>d&&({id:d.id,codeDiscount:d.kind?{__typename:d.kind,codes:{nodes:[{code:d.code}]}}:{__typename:"DiscountCodeBasic",status:d.status,appliesOncePerCustomer:d.once,codes:{nodes:[{code:d.code}]},customerGets:{value:d.amount!=null?{__typename:"DiscountAmount",amount:{amount:d.amount}}:{__typename:"DiscountPercentage",percentage:d.pct}},minimumRequirement:d.sub?{__typename:"DiscountMinimumSubtotal",greaterThanOrEqualToSubtotal:{amount:d.sub}}:d.qty?{__typename:"DiscountMinimumQuantity",greaterThanOrEqualToQuantity:d.qty}:null}});
const apply=(d,i)=>{ if(i.code)d.code=i.code; d.once=i.appliesOncePerCustomer; const v=i.customerGets.value; d.amount=v.discountAmount?.amount; d.pct=v.percentage; const m=i.minimumRequirement; if(m){d.sub=m.subtotal?.greaterThanOrEqualToSubtotal;d.qty=m.quantity?.greaterThanOrEqualToQuantity;} return d; };
const byCode=(c)=>[...discounts.values()].find(d=>d.code.toUpperCase()===c.toUpperCase());
const mk = (o) => { const id=`gid://shopify/Product/${++n}`; const p={id,status:"ACTIVE",tags:[],options:[{name:"Size"}],variants:[],published:true,...o}; p.variants=p.variants.map(v=>({id:`gid://shopify/ProductVariant/${++n}`,item:`gid://shopify/InventoryItem/${++n}`,tracked:true,...v})); store.set(id,p); return p; };
const stamp=(p)=>createHash("md5").update(JSON.stringify(p)).digest("hex"); const media=(p)=>(p.media??(p.files??[]).map((f,i)=>({id:`M-${p.id}-${f.originalSource}`,url:"https://cdn.shopify.com/"+i+".jpg"}))).map(m=>({id:m.id,mediaContentType:"IMAGE",image:m.url?{url:m.url}:null}));
const hooks=[]; const pings=[];
const V = (v,p)=>({id:v.id,sku:v.sku,title:v.title,price:v.price,compareAtPrice:v.cap??null,inventoryQuantity:v.qty,selectedOptions:[],inventoryItem:{id:v.item,tracked:v.tracked,inventoryLevels:{nodes:v.nolevel?[]:[{location:{id:"gid://shopify/Location/1"},quantities:[{quantity:v.qty}]}]}},product:p&&{id:p.id,handle:p.handle,title:p.title,status:p.status,updatedAt:stamp(p)}});
const MF=(p)=>({nodes:Object.entries(p.mf??{}).map(([key,value])=>({key,value}))});
const P = (p)=>p&&({id:p.id,handle:p.handle,title:p.title,status:p.status,tags:p.tags,updatedAt:stamp(p),descriptionHtml:p.desc??"",metafields:MF(p),vendor:p.vendor??"Client",productType:p.type??"",media:{nodes:media(p)},options:p.options.map(o=>({name:o.name,optionValues:p.variants.map(v=>({name:v.title}))})),variants:{nodes:p.variants.map(v=>V(v))}});
const byHandle=(h)=>[...store.values()].find(p=>p.handle===h);
function exec(q,vars,isAdmin){
  const doc=parse(q); const op=doc.definitions.find(d=>d.kind===Kind.OPERATION_DEFINITION); const name=op.name?.value; log.push({name,vars});
  if(schema&&isAdmin){ const e=validate(schema,doc); const c=getVariableValues(schema,op.variableDefinitions??[],vars); for(const x of [...e,...(c.errors??[])]) bad.push(`${name}: ${x.message}`); seen.add(name); }
  if(!isAdmin){ const e=validate(sfSchema,doc); const c=getVariableValues(sfSchema,op.variableDefinitions??[],vars); for(const x of [...e,...(c.errors??[])]) bad.push(`storefront ${name}: ${x.message}`); }
  switch(name){
    case "policies": return {shop:{privacy:{title:"Privacy policy",body:"<h2>Hi</h2><p>From Shopify</p>"},refund:null,shipping:null,terms:null}};
    case "syncDetails": return {products:{pageInfo:{hasNextPage:false,endCursor:null},nodes:[...store.values()].map(p=>({id:p.id,vendor:p.vendor??"Client",productType:p.type??"",tags:p.tags,metafields:MF(p)}))}};
    case "syncDefinitions": return {metafieldDefinitions:{nodes:[...defs.keys()].map(key=>({key}))}};
    case "syncDefinition": { const d=vars.definition; if(d.pin&&defs.size>=16) return {metafieldDefinitionCreate:{userErrors:[{code:"PINNED_LIMIT_REACHED",message:"limit"}]}}; defs.set(d.key,d); return {metafieldDefinitionCreate:{userErrors:[]}}; }
    case "syncFields": for(const m of vars.metafields){ const p=store.get(m.ownerId); if(!m.value||(m.type==="single_line_text_field"&&/\n/.test(m.value))) return {metafieldsSet:{userErrors:[{field:[],message:"bad value "+m.key}]}}; (p.mf??={})[m.key]=m.value; } return {metafieldsSet:{userErrors:[]}};
    case "syncFieldsClear": for(const m of vars.metafields) delete (store.get(m.ownerId).mf??={})[m.key]; return {metafieldsDelete:{userErrors:[]}};
    case "syncCollections": return {collections:{pageInfo:{hasNextPage:false,endCursor:null},nodes:[...cols.values()].map(({id,handle,title,description})=>({id,handle,title,description}))}};
    case "syncCollectionNew": { const c=vars.collection; const x={id:`gid://shopify/Collection/${++n}`,handle:c.handle,title:c.title,description:(c.descriptionHtml??"").replace(/<[^>]+>/g,"").replace(/&amp;/g,"&"),ids:c.sources[0].source.inclusion.selections.map(s=>s.productId)}; cols.set(x.id,x); return {collectionCreate:{collection:{id:x.id},userErrors:[]}}; }
    case "syncMembers": if(!cols.get(vars.id)) return {collection:null}; return {collection:{products:{pageInfo:{hasNextPage:false,endCursor:null},nodes:(lag?cols.get(vars.id).old:cols.get(vars.id).ids).filter(i=>store.has(i)).map(id=>({id}))}}};
    case "syncMembership": { const i=vars.product; for(const c of i.collectionsToJoin??[]){const x=cols.get(c);x.old=[...x.ids];x.ids.push(i.id);} for(const c of i.collectionsToLeave??[]){const x=cols.get(c);x.old=[...x.ids];x.ids=x.ids.filter(y=>y!==i.id);} return {productUpdate:{userErrors:[]}}; }
    case "syncCollectionText": { const x=cols.get(vars.collection.id); if(vars.collection.title)x.title=vars.collection.title; if(vars.collection.descriptionHtml!==undefined)x.description=vars.collection.descriptionHtml.replace(/<[^>]+>/g,""); return {collectionUpdate:{userErrors:[]}}; }
    case "orderIdFormat": return {shop:{orderNumberFormatPrefix:globalThis.pfx??"#",orderNumberFormatSuffix:""}};
    case "syncScopes": return {currentAppInstallation:{accessScopes:tokenScopes.map(handle=>({handle}))}};
    case "syncVariants": { const all=[...store.values()].flatMap(p=>p.variants.map(v=>V(v,p))); const s=Number(vars.after??0); return {productVariants:{pageInfo:{hasNextPage:s+7<all.length,endCursor:String(s+7)},nodes:all.slice(s,s+7)}}; }
    case "syncHooks": return {webhookSubscriptions:{nodes:hooks}};
    case "syncHook": if(globalThis.noOrders&&/^(ORDERS|FULFILL)/.test(vars.topic)) return {webhookSubscriptionCreate:{userErrors:[{field:null,message:"This app is not approved to subscribe to webhook topics containing protected customer data."}]}}; hooks.push({topic:vars.topic,uri:vars.sub.uri}); return {webhookSubscriptionCreate:{userErrors:[]}};
    case "couponById": return {codeDiscountNode:D(discounts.get(vars.id))??null};
    case "couponByCode": return {codeDiscountNodeByCode:D(byCode(vars.code))??null};
    case "couponList": return {codeDiscountNodes:{pageInfo:{hasNextPage:false,endCursor:null},nodes:[...discounts.values()].map(D)}};
    case "couponCreate": { const d=apply({id:`gid://shopify/DiscountCodeNode/${++n}`,status:"ACTIVE"},vars.input); discounts.set(d.id,d); return {discountCodeBasicCreate:{codeDiscountNode:D(d),userErrors:[]}}; }
    case "couponUpdate": return {discountCodeBasicUpdate:{codeDiscountNode:D(apply(discounts.get(vars.id),vars.input)),userErrors:[]}};
    case "couponOff": discounts.get(vars.id).status="EXPIRED"; return {discountCodeDeactivate:{userErrors:[]}};
    case "couponOn": discounts.get(vars.id).status="ACTIVE"; return {discountCodeActivate:{userErrors:[]}};
    case "cartCreate": lastCart=vars.input; return {cartCreate:{cart:{id:"c",checkoutUrl:"https://pay.test/x",discountCodes:[],cost:{}},userErrors:[]}};
    case "syncProduct": return {product:P(store.get(vars.id))??null};
    case "syncByHandle": return {productByIdentifier:P(byHandle(vars.handle))??null};
    case "syncLocations": return {locations:{nodes:[{id:"gid://shopify/Location/1",name:"Shop",isActive:true,fulfillsOnlineOrders:true}]}};
    case "syncPublications": return {publications:{nodes:[{id:"gid://shopify/Publication/1"},{id:"gid://shopify/Publication/2"}]}};
    case "syncPublish": store.get(vars.id).published=true; return {publishablePublish:{userErrors:[]}};
    case "syncActivate": { const v=[...store.values()].flatMap(p=>p.variants).find(v=>v.item===vars.item); v.qty=vars.available; v.nolevel=false; } return {inventoryActivate:{userErrors:[]}};
    case "syncStock": { const x=vars.input.quantities[0]; const v=[...store.values()].flatMap(p=>p.variants).find(v=>v.item===x.inventoryItemId); if(v.qty!==x.changeFromQuantity) return {inventorySetQuantities:{userErrors:[{field:[],message:"stale"}]}}; v.qty=x.quantity; return {inventorySetQuantities:{userErrors:[]}}; }
    case "syncSet": { const i=vars.input; let p=vars.identifier?store.get(vars.identifier.id):mk({published:false,variants:[]});
      for(const [a,b] of [["title","title"],["handle","handle"],["status","status"],["tags","tags"],["descriptionHtml","desc"],["files","files"],["vendor","vendor"],["productType","type"]]) if(i[a]!==undefined) {p[b]=i[a]; if(a==="files")delete p.media;}
      if(i.variants){ p.options=i.productOptions; p.variants=i.variants.map(v=>{ const o=v.id?p.variants.find(x=>x.id===v.id):{id:`gid://shopify/ProductVariant/${++n}`,item:`gid://shopify/InventoryItem/${++n}`,tracked:false,qty:v.inventoryQuantities?.[0].quantity??0}; return {...o,sku:v.sku,title:v.optionValues[0].name,price:v.price,cap:v.compareAtPrice,tracked:v.inventoryItem?.tracked??o.tracked}; }); }
      return {productSet:{product:P(p),userErrors:[]}}; }
  }
  // storefront product lookups
  const data={}; for(const s of op.selectionSet.selections){ const h=s.arguments[0].value.value; const p=byHandle(h); data[s.alias.value]=p?.published&&p.status==="ACTIVE"?{id:p.id,variants:{nodes:p.variants.map(v=>({...v,availableForSale:true}))}}:null; } return data;
}
createServer((req,res)=>{ let b=""; req.on("data",d=>b+=d).on("end",()=>{ res.setHeader("Content-Type","application/json");
  if(req.url.startsWith("/test/price")){const u=new URL(req.url,"http://x"); byHandle(u.searchParams.get("h")).variants[0].price=u.searchParams.get("p"); return res.end("{}");}
  if(down){res.statusCode=503;return res.end("{}");}
  if(req.url==="/admin/oauth/access_token"){tokens++; tokenScopes=[...scopes]; const f=new URLSearchParams(b); const ok=f.get("client_id")==="cid"&&f.get("client_secret")==="sec"&&f.get("grant_type")==="client_credentials"; res.statusCode=ok?200:400; return res.end(JSON.stringify(ok?{access_token:"T",scope:"",expires_in:86399}:{error:"bad"}));}
  if(req.url.startsWith("/admin")&&req.headers["x-shopify-access-token"]!=="T"){res.statusCode=401;return res.end("{}");}
  const {query,variables}=JSON.parse(b); try{res.end(JSON.stringify({data:exec(query,variables??{},req.url.startsWith("/admin"))}));}catch(e){bad.push("mock: "+e.stack);res.end(JSON.stringify({errors:[{message:e.message}]}));} });}).listen(4199);

let whitePhoto=""; createServer((req,res)=>{ if(req.method==="HEAD"){ if(whitePhoto&&req.url===whitePhoto)res.setHeader("content-type","image/jpeg"); return res.end(); } const at=req.headers["x-mirasha-time"]; pings.push(req.url==="/revalidate"&&req.headers["x-mirasha-signature"]===createHmac("sha256","test-panel").update("revalidate:"+at).digest("hex")); res.end("{}"); }).listen(4197);
rmSync("../api/.data",{recursive:true,force:true});
const api=spawn(process.execPath,["src/server.js"],{cwd:"../api",env:{...process.env,PORT:process.env.KEEP||"4198",MONGODB_URI:"",JWT_SECRET:"test-secret-test-secret-test-secret",ADMIN_ACCOUNTS:"a@test.test:Testpass123",ADMIN_EMAILS:"",SHOPIFY_STORE_DOMAIN:"http://localhost:4199",SHOPIFY_STOREFRONT_TOKEN:"x",SHOPIFY_CLIENT_ID:"cid",SHOPIFY_CLIENT_SECRET:"sec",SHOPIFY_WEBHOOK_SECRET:"wh",SHOPIFY_PULL_DELAY_MS:"100",WHITE_PHOTOS_CHECK_MS:"400",ADMIN_PATH:"test-panel",OTP_TEST:"true",PUBLIC_API_URL:"https://api.test",PUBLIC_SITE_URL:process.env.KEEP?"http://localhost:3100":"http://localhost:4197"}});
let out="",failed=0; api.stdout.on("data",d=>(process.env.KEEP&&appendFileSync("api.log",String(d)),out+=d)); api.stderr.on("data",d=>(process.env.KEEP&&appendFileSync("api.log",String(d)),out+=d));
const finish=(c)=>{api.kill();process.exit(c)}; if(!process.env.KEEP)setTimeout(()=>{console.log("TIMEOUT",out.slice(-1500));finish(1)},110000);
const wait=(ms)=>new Promise(r=>setTimeout(r,ms));
for(let i=0;i<160&&!out.includes("listening");i++) await wait(250);
let cookie=""; const call=async(m,p,b)=>{const r=await fetch(`http://localhost:${process.env.KEEP||4198}/api`+p,{method:m,headers:{"Content-Type":"application/json",cookie},body:b&&JSON.stringify(b)}); const c=r.headers.get("set-cookie"); if(c)cookie=c.split(";")[0]; return {s:r.status,b:await r.json().catch(()=>null)};};
const ok=(t,c,x="")=>{console.log(c?"PASS":"FAIL",t,c?"":JSON.stringify(x));if(!c)failed++;};
const items=async()=>(await call("GET","/admin/products")).b.items; const prod=async(s)=>(await items()).find(p=>p.slug===s);
ok("compare hidden from the public",(await call("GET","/admin/shopify/compare")).s===404);
const lg=await call("POST","/auth/login",{email:"a@test.test",password:"Testpass123"}); ok("admin login",lg.s===200,lg);
const all=await items();
for(const p of all.slice(1)) mk({handle:p.slug,title:p.name,tags:["client-tag",...p.tags],variants:p.variants.map(v=>({sku:v.sku,title:v.label,price:String(v.price)+".00",cap:v.mrp>v.price?String(v.mrp):null,qty:v.stock}))});
const [A,B,C]=[all[1],all[2],all[3]]; const sa=byHandle(A.slug), sb=byHandle(B.slug);
sb.variants[0].price="1.00";
let c=(await call("GET","/admin/shopify/compare")).b;
ok("compare finds exactly the missing and mispriced products",c.rows?.filter(r=>!r.inShopify||r.differences.length).length===2,c.rows?.filter(r=>!r.inShopify||r.differences.length)??c);
await call("PUT",`/admin/products/${A._id}`,{name:"Off edit"}); ok("nothing is sent while the sync is off",!log.some(l=>l.name==="syncSet")); await call("PUT",`/admin/products/${A._id}`,{name:A.name});
const push=await call("POST",`/admin/shopify/products/${all[0]._id}/push`); const s0=byHandle(all[0].slug);
ok("missing product created with price, stock, photo, published",push.s===200&&s0?.published&&s0.variants[0].qty===all[0].variants[0].stock&&Number(s0.variants[0].price)===all[0].variants[0].price&&s0.files[0].originalSource.includes("/products/"),{push,s0});
await call("POST",`/admin/shopify/products/${B._id}/pull`); ok("'use Shopify' copies its price",(await prod(B.slug)).variants[0].price===1);
c=(await call("GET","/admin/shopify/compare")).b; ok("then everything matches",c.rows.every(r=>r.inShopify&&!r.differences.length),c.rows.filter(r=>r.differences.length));
mk({handle:"was-there",title:"Was there",variants:[{sku:"WT",title:"1",price:"5.00",qty:1}]}); sa.variants[0].qty=33; await call("PUT","/admin/shopify/sync",{enabled:true}); await wait(700);
ok("turning on copies Shopify stock",(await prod(A.slug)).variants[0].stock===33);
// stale editor
const old=(await prod(A.slug)); const base=Object.fromEntries(old.variants.map(v=>[v.sku,v.stock]));
sa.variants[0].qty=30; const body='{"id":1}'; const hook=(sig)=>fetch(`http://localhost:${process.env.KEEP||4198}/api/shopify/webhooks`,{method:"POST",headers:{"X-Shopify-Topic":"inventory_levels/update","X-Shopify-Hmac-Sha256":sig},body});
ok("forged webhook refused",(await hook("AAAA")).status===401);
await hook(createHmac("sha256","wh").update(body).digest("base64")); await wait(700);
ok("sale in Shopify lowers website stock",(await prod(A.slug)).variants[0].stock===30);
let r=await call("PUT",`/admin/products/${A._id}`,{variants:old.variants.map(v=>({...v,price:777})),baseStock:base});
ok("price edit reaches Shopify; old stock in the editor ignored",r.b.shopify?.ok&&Number(sa.variants[0].price)===777&&sa.variants[0].qty===30&&(await prod(A.slug)).variants[0].stock===30,{r:r.b.shopify,v:sa.variants[0]});
ok("untouched fields not sent",!("descriptionHtml" in log.findLast(l=>l.name==="syncSet").vars.input)&&!("files" in log.findLast(l=>l.name==="syncSet").vars.input));
let cur=await prod(A.slug); r=await call("PUT",`/admin/products/${A._id}`,{variants:cur.variants.map((v,i)=>i?v:{...v,stock:90}),baseStock:Object.fromEntries(cur.variants.map(v=>[v.sku,v.stock]))});
ok("stock edit reaches Shopify",sa.variants[0].qty===90,r.b.shopify);
await call("PUT",`/admin/products/${A._id}`,{tags:["fresh"]}); ok("client's own Shopify tags kept",sa.tags.includes("client-tag")&&sa.tags.includes("fresh")&&!sa.tags.includes(A.tags[0]),sa.tags);
await call("PUT",`/admin/products/${A._id}`,{slug:"renamed-x"}); ok("renamed link, same product",sa.handle==="renamed-x"&&store.size===all.length+1);
sa.variants[0].nolevel=true; cur=await prod("renamed-x"); await call("PUT",`/admin/products/${A._id}`,{variants:cur.variants.map((v,i)=>i?v:{...v,stock:91})}); ok("stock set where the location had none",sa.variants[0].qty===91&&seen.has("syncActivate")); await call("PUT",`/admin/products/${A._id}`,{variants:cur.variants});
// sizes
cur=await prod("renamed-x"); await call("PUT",`/admin/products/${A._id}`,{variants:[...cur.variants,{sku:"NEW-1",label:"New size",price:10,mrp:10,stock:5}]}); ok("new size added, old one keeps its id",sa.variants.length===cur.variants.length+1&&sa.variants.at(-1).qty===5&&sa.variants[0].qty===90,sa.variants);
await call("PUT",`/admin/products/${A._id}`,{variants:cur.variants}); ok("size removed on the website is removed in Shopify",sa.variants.length===cur.variants.length);
sb.variants.push({...sb.variants[0],id:"gid://shopify/ProductVariant/9",item:"gid://shopify/InventoryItem/9",sku:"CLIENT",title:"Client size"}); cur=await prod(B.slug);
r=await call("PUT",`/admin/products/${B._id}`,{variants:cur.variants.map(v=>({...v,price:5}))}); ok("size just added in Shopify survives our own size edit and joins the website",r.b.shopify?.ok&&sb.variants.length===cur.variants.length+1&&Number(sb.variants[0].price)===5&&(await prod(B.slug)).variants.some(v=>v.label==="Client size"),r.b);
// outage
down=true; const pc=await prod(C.slug); r=await call("PUT",`/admin/products/${C._id}`,{variants:pc.variants.map((v,i)=>i?v:{...v,stock:11})}); ok("Shopify down: website still saves, warns",r.s===200&&r.b.shopify?.ok===false&&r.b.item.variants[0].stock===11,r);
down=false; const sc=byHandle(C.slug); await call("POST","/admin/shopify/pull"); ok("waiting stock edit isn't overwritten by a pull",(await prod(C.slug)).variants[0].stock===11);
await wait(0); r=await call("PUT",`/admin/products/${C._id}`,{name:C.name+"!"}); ok("the missed edit goes along with the next one",sc.variants[0].qty===11&&sc.title===C.name+"!",sc);
await call("DELETE",`/admin/products/${C._id}`); ok("deleted on website = archived in Shopify",sc.status==="ARCHIVED");
r=await call("POST","/admin/products",{slug:"brand-new",name:"Brand New",category:"x",variants:[{sku:"BN",label:"1 pc",price:50,mrp:60,stock:7}],images:["/api/uploads/abc.jpg"]}); const bn=byHandle("brand-new"); ok("new product created and published",r.b.shopify?.ok&&bn?.published&&bn.variants[0].qty===7&&bn.variants[0].cap==="60.00",r.b.shopify);
r=await call("POST","/admin/products/sync",{}); await wait(1500); ok("(the re-import is what restores a deleted default product)",Boolean(await prod(C.slug))); ok("re-import works and keeps real stock",r.s===200&&(await prod(all[0].slug)).variants[0].stock===byHandle(all[0].slug).variants[0].qty,r);
// ---- coupons
const cps=async()=>(await call("GET","/admin/coupons")).b.items; const cp=async(c)=>(await cps()).find(x=>x.code===c);
let w=await cp("WELCOME10"); r=await call("PUT",`/admin/coupons/${w._id}`,{...w,value:12});
ok("without the permission: coupon saves, admin is told",r.s===200&&/write_discounts/.test(r.b.shopify?.error)&&discounts.size===0,r.b);
c=(await call("GET","/admin/shopify/compare")).b; ok("page asks for the permission, products unaffected",c.coupons.allowed===false&&c.rows.length>0);
await call("PUT",`/admin/coupons/${w._id}`,{...w,value:10}); scopes=[...scopes,"write_discounts"]; const t0=tokens;
discounts.set("X1",{id:"X1",status:"ACTIVE",code:"TRIO15",pct:0.5,once:false,qty:3}); discounts.set("X2",{id:"X2",status:"ACTIVE",code:"CLIENTCODE",pct:0.1,once:false}); discounts.set("X3",{id:"X3",status:"ACTIVE",code:"SHIPFREE",kind:"DiscountCodeFreeShipping"});
c=(await call("GET","/admin/shopify/compare")).b.coupons;
ok("permission noticed without a restart",c.allowed&&tokens===t0+1,{c,tokens});
ok("compare: two missing, one with the wrong percentage, client codes listed",c.rows.filter(x=>!x.inShopify).length>=1&&c.rows.find(x=>x.name==="TRIO15").differences[0]?.shopify==="50% off"&&c.onlyInShopify.join()==="CLIENTCODE,SHIPFREE",c);
for(const x of await cps()) await call("POST",`/admin/shopify/coupons/${x._id}/push`);
c=(await call("GET","/admin/shopify/compare")).b.coupons; ok("after sending, all coupons match",c.rows.every(x=>x.inShopify&&!x.differences.length&&!x.error),c.rows);
ok("rules arrive correctly",byCode("WELCOME10").pct===0.1&&byCode("WELCOME10").once&&byCode("TRIO15").pct===0.15&&byCode("TRIO15").qty==="3"&&byCode("FLAT200").amount==="200.00"&&byCode("FLAT200").sub==="1999.00",[...discounts.values()]);
let f=await cp("FLAT200"); r=await call("PUT",`/admin/coupons/${f._id}`,{...f,minOrder:0,minItems:2}); ok("minimum order swapped for minimum items",r.b.shopify?.ok&&!byCode("FLAT200").sub&&byCode("FLAT200").qty==="2",r.b.shopify);
r=await call("PUT",`/admin/coupons/${f._id}`,{...f,minOrder:500,minItems:2}); ok("both minimums refused with a clear message",/not both/.test(r.b.shopify?.error)&&!byCode("FLAT200").sub);
r=await call("PUT",`/admin/coupons/${f._id}`,{...f,code:"flat250",value:250}); ok("rename keeps the same Shopify discount",r.b.shopify?.ok&&!byCode("FLAT200")&&byCode("FLAT250").amount==="250.00"&&discounts.size===5,r.b);
f=await cp("FLAT250"); const sent=()=>log.filter(l=>/^coupon(Create|Update|On|Off)$/.test(l.name)).length, calls=sent(); r=await call("PUT",`/admin/coupons/${f._id}`,{...f,description:"new words"}); ok("text-only edit isn't sent",!r.b.shopify&&sent()===calls);
await call("PUT",`/admin/coupons/${f._id}`,{...f,active:false}); ok("switched off",byCode("FLAT250").status==="EXPIRED"); await call("PUT",`/admin/coupons/${f._id}`,{...f,active:true}); ok("switched on again",byCode("FLAT250").status==="ACTIVE");
r=await call("POST","/admin/coupons",{code:"SHIPFREE",type:"flat",value:50,active:true}); ok("client's other kind of discount isn't replaced",/another kind/.test(r.b.shopify?.error)&&byCode("SHIPFREE").kind); await call("DELETE",`/admin/coupons/${r.b.item._id}`); ok("and deleting ours leaves it active",byCode("SHIPFREE").status==="ACTIVE");
r=await call("POST","/admin/coupons",{code:"NEW5",type:"percent",value:5,active:true}); ok("new coupon created",r.b.shopify?.ok&&byCode("NEW5")?.pct===0.05,r.b); await call("DELETE",`/admin/coupons/${r.b.item._id}`); ok("deleted coupon stops working in Shopify",byCode("NEW5").status==="EXPIRED");
const it=await prod(all[0].slug), buy=(code)=>call("POST","/checkout/shopify",{items:[{slug:it.slug,sku:it.variants[0].sku,quantity:1}],couponCode:code});
r=await buy("welcome10"); ok("checkout passes the code to Shopify",r.s===200&&lastCart.discountCodes[0]==="WELCOME10",r);
r=await buy("TRIO15"); ok("unmet rule explained before checkout",r.s===400&&/3 items/.test(r.b.error),r); r=await buy("CLIENTCODE"); ok("codes made only in Shopify still work",r.s===200&&lastCart.discountCodes[0]==="CLIENTCODE",r);
const od={id:77,name:"#77",email:"a@test.test",line_items:[],total_price:"1",financial_status:"paid"}, ob=JSON.stringify(od); await fetch(`http://localhost:${process.env.KEEP||4198}/api/shopify/webhooks`,{method:"POST",headers:{"X-Shopify-Topic":"orders/create","X-Shopify-Hmac-Sha256":createHmac("sha256","wh").update(ob).digest("base64")},body:ob});
r=await buy("WELCOME10"); ok("first-order code refused on a second order",r.s===400&&/first order/.test(r.b.error),r);
if(process.env.KEEP){byCode("TRIO15").pct=0.2;}
// ---- Shopify -> website
const notify=async(topic,secret="sec")=>{ const b='{"id":2}'; const x=await fetch(`http://localhost:${process.env.KEEP||4198}/api/shopify/webhooks`,{method:"POST",headers:{"X-Shopify-Topic":topic,"X-Shopify-Hmac-Sha256":createHmac("sha256",secret).update(b).digest("base64")},body:b}); await wait(800); return x.status; };
ok("asked Shopify for notifications, once each, coupons included",hooks.length===10&&new Set(hooks.map(h=>h.topic)).size===10&&hooks[0].uri==="https://api.test/api/shopify/webhooks",hooks);
ok("notification with a wrong signature refused",(await notify("products/update","nope"))===401);
const G=all[4], sg=byHandle(G.slug); let g=await prod(G.slug); await notify("products/update"); 
sg.title="Client title"; sg.variants[0].price="432.00"; sg.variants[0].cap="999.00"; sg.desc="<p>New &amp; better.</p><p>Second.</p><ul><li>One</li><li>Two</li></ul><p><strong>How to use:</strong> Daily.</p>"; pings.length=0;
ok("app-signed notification accepted",(await notify("products/update"))===200); let g2=await prod(G.slug);
ok("name, price, MRP, description, benefits, use arrive",g2.name==="Client title"&&g2.variants[0].price===432&&g2.variants[0].mrp===999&&g2.description==="New & better.\n\nSecond."&&g2.benefits.join()==="One,Two"&&g2.howToUse==="Daily.",g2);
ok("untouched things stay",JSON.stringify(g2.images)===JSON.stringify(g.images)&&g2.category===g.category&&JSON.stringify(g2.tags)===JSON.stringify(g.tags));
ok("website told to refresh, correctly signed",process.env.KEEP||(pings.length===1&&pings[0]),pings);
const sets=log.filter(l=>l.name==="syncSet").length; pings.length=0; await notify("products/update"); ok("no echo: nothing sent back, no needless refresh",log.filter(l=>l.name==="syncSet").length===sets&&!pings.length);
sg.media=[{id:"n1",url:null}]; await notify("products/update"); ok("photo still processing: old photos stay",(await prod(G.slug)).images[0]===g.images[0]); sg.media[0].url="https://cdn.shopify.com/new.jpg"; await notify("products/update"); ok("then the new photo arrives",(await prod(G.slug)).images.join()==="https://cdn.shopify.com/new.jpg");
// both sides edited
sg.variants[0].price="500.00"; sg.title="Shopify name"; r=await call("PUT",`/admin/products/${G._id}`,{howToUse:"Website words"}); g2=await prod(G.slug);
ok("both sides edited at once: both edits kept",g2.variants[0].price===500&&g2.name==="Shopify name"&&g2.howToUse==="Website words"&&/Website words/.test(sg.desc)&&sg.title==="Shopify name",{g2,sg});
const opened=await prod(G.slug); sg.variants.push({id:"gid://shopify/ProductVariant/77",item:"gid://shopify/InventoryItem/77",tracked:true,sku:"",title:"Big jar",price:"900.00",cap:null,qty:4}); await notify("products/update"); g2=await prod(G.slug); const big=g2.variants.find(v=>v.label==="Big jar");
ok("new size arrives with price and stock",big?.price===900&&big.stock===4,g2.variants);
await call("PUT",`/admin/products/${G._id}`,{variants:opened.variants.map(v=>({...v,price:v.price+1})),baseVariants:Object.fromEntries(opened.variants.map(({sku,price,mrp,stock})=>[sku,{price,mrp,stock}]))}); ok("an editor opened earlier doesn't delete that size",sg.variants.some(v=>v.title==="Big jar")&&Number(sg.variants[0].price)===501&&(await prod(G.slug)).variants.some(v=>v.label==="Big jar"),sg.variants);
sg.variants=sg.variants.filter(v=>v.title!=="Big jar"); await notify("products/update"); ok("size removed in Shopify disappears",!(await prod(G.slug)).variants.some(v=>v.label==="Big jar"));
sg.status="DRAFT"; await notify("products/update"); ok("hidden in Shopify = hidden here",(await prod(G.slug)).isActive===false); sg.status="ACTIVE"; await notify("products/update"); ok("shown again",(await prod(G.slug)).isActive!==false);
await call("PUT",`/admin/products/${G._id}`,{images:["/products/a.jpg"]}); await notify("products/update"); await notify("products/update"); ok("photos we send don't come back as copies",(await prod(G.slug)).images.join()==="/products/a.jpg",(await prod(G.slug)).images);
// new + deleted products
const np=mk({handle:"client-new",title:"Client new",desc:"<p>Hi</p>",media:[{id:"z",url:"https://cdn.shopify.com/z.jpg"}],variants:[{sku:"",title:"Default Title",price:"250.00",cap:null,qty:6}]}); await notify("products/create"); let q=await prod("client-new");
ok("product created in Shopify with photo and price is live straight away",q&&q.isActive===true&&(await call("GET","/products/client-new")).s===200&&q.variants[0].price===250&&q.variants[0].stock===6&&q.images[0].endsWith("z.jpg"),q); await notify("products/update"); ok("only once",(await items()).filter(p=>p.name==="Client new").length===1);
ok("old Shopify-only products aren't pulled in",!(await prod("was-there")));
r=await call("PUT",`/admin/products/${q._id}`,{category:"immunity",tagline:"x"}); await wait(400); ok("then edited on the website",r.b.shopify?.ok&&np.status==="ACTIVE"&&(await call("GET","/products/client-new")).s===200,r.b);
store.delete(np.id); await notify("products/delete"); ok("deleted in Shopify = hidden, not deleted",(await prod("client-new"))?.isActive===false);
// coupons
const tr=byCode("TRIO15"); tr.pct=0.2; tr.qty="4"; await notify("discounts/update"); let t2=await cp("TRIO15"); ok("coupon change arrives, wording follows",t2.value===20&&t2.minItems===4&&/20% off when you buy 4/.test(t2.description),t2);
tr.status="EXPIRED"; await notify("discounts/update"); ok("coupon switched off in Shopify",(await cp("TRIO15")).active===false); tr.status="ACTIVE"; await notify("discounts/update"); ok("and on again",(await cp("TRIO15")).active===true);
const wl=byCode("WELCOME10"); discounts.delete(wl.id); await notify("discounts/delete"); ok("coupon deleted in Shopify is switched off",(await cp("WELCOME10")).active===false);
// ==== NEW: every field, combos, collections
const mf=(p)=>p.mf??{}; await wait(1500);
const H=all.find(p=>p.keyIngredients?.length&&p.variants[0].stock>20&&!p.isCombo&&p.slug!==G.slug&&p.slug!==C.slug&&p.slug!==A.slug&&p.slug!==B.slug), sh=byHandle(H.slug), CO=all.find(p=>p.isCombo&&p.slug!==G.slug&&![A,B,C].some(x=>x.slug===p.slug)), sco=byHandle(CO.slug);
ok("boxes created in Shopify with names",defs.size===19&&defs.get("combo_items").type==="list.variant_reference",[...defs.keys()]);
ok("website details filled in once",mf(sh).tagline===H.tagline&&mf(sh).key_ingredients.includes(H.keyIngredients[0].name)&&mf(sh).licence===H.ayushLicense,mf(sh));
ok("combo contents point at the real Shopify sizes",JSON.parse(mf(sco).combo_items??"[]").length===CO.components.length&&JSON.parse(mf(sco).combo_items).every(id=>[...store.values()].some(p=>p.variants.some(v=>v.id===id))),mf(sco));
const fieldsCalls=()=>log.filter(l=>/^syncFields/.test(l.name)).length; let fc=fieldsCalls(); await notify("products/update"); ok("details aren't sent again and again",fieldsCalls()===fc);
const b4=await prod(H.slug);
Object.assign(sh.mf,{tagline:"From Shopify",key_ingredients:"Ashwagandha | Withania somnifera | 300 mg | Calm\nTulsi",precautions:'["One", "Two"]',faq:"Q: Is it safe?\nA: Yes.\nTruly.\n\nQ: When?\nA: Morning",doshas:'["pitta"]',bestseller:"true",storage:"Dry\nplace"}); delete sh.mf.shelf_life; sh.type="Capsules"; sh.vendor="Mirasha X"; sh.tags=[...sh.tags,"shop-tag"];
await notify("products/update"); let h=await prod(H.slug);
ok("every kind of box arrives on the website",h.tagline==="From Shopify"&&h.keyIngredients.length===2&&h.keyIngredients[0].amount==="300 mg"&&h.precautions.join()==="One,Two"&&h.faq.length===2&&h.faq[0].a==="Yes.\nTruly."&&h.doshas.join()==="Pitta"&&h.isBestseller&&h.storage==="Dry\nplace"&&h.shelfLife===""&&h.form==="Capsules"&&h.brand==="Mirasha X"&&h.tags.includes("shop-tag"),h);
ok("other details untouched",h.dosage===b4.dosage&&h.manufacturer===b4.manufacturer&&JSON.stringify(h.certifications)===JSON.stringify(b4.certifications));
sh.mf.dosage="Shopify dose"; r=await call("PUT",`/admin/products/${H._id}`,{tagline:"From website"}); h=await prod(H.slug);
ok("both sides edited different boxes: both kept",r.b.shopify?.ok&&sh.mf.tagline==="From website"&&h.dosage==="Shopify dose"&&h.tagline==="From website"&&sh.mf.dosage==="Shopify dose",{h,mf:sh.mf,r:r.b.shopify});
r=await call("PUT",`/admin/products/${H._id}`,{shelfLife:"24 months",precautions:[],form:"Powder"}); ok("website fills one, empties another, changes type",sh.mf.shelf_life==="24 months"&&!sh.mf.precautions&&sh.type==="Powder"&&(await prod(H.slug)).precautions.length===0,sh.mf);
const pick2=byHandle(all[5].slug)??sh; sco.mf.combo_items=JSON.stringify([pick2.variants[0].id,sh.variants[0].id]); sco.mf.combo_quantities="[2, 1]"; await notify("products/update"); let co=await prod(CO.slug);
ok("combo contents changed in Shopify",co.components.length===2&&co.components[0].quantity===2&&co.components[1].slug===H.slug&&co.isCombo,co.components);
delete sco.mf.combo_items; delete sco.mf.combo_quantities; await notify("products/update"); ok("emptied combo is a normal product",(await prod(CO.slug)).isCombo===false);
ok("every combo on the website has its contents in Shopify",all.filter(p=>p.components?.length&&byHandle(p.slug)&&p.slug!==CO.slug&&![A,B,C,G].some(x=>x.slug===p.slug)).every(p=>JSON.parse(mf(byHandle(p.slug)).combo_items??"[]").length===p.components.length));
// collections
const colOf=(x)=>[...cols.values()].find(c=>c.handle===x); const pubs=async(q)=>(await call("GET","/products?"+q)).b.products.map(p=>p.slug);
ok("a collection per category, plus combos and home screen",colOf("combos")&&colOf("home-screen")&&cols.size===8&&colOf("home-screen").ids.length>0,[...cols.values()].map(c=>c.handle));
ok("combos collection holds the combos",colOf("combos").ids.length>=5);
const hs=colOf("home-screen"); hs.ids=[sh.id,...hs.ids.filter(i=>i!==sh.id).reverse()]; await notify("collections/update"); let hm=await pubs("home=true");
ok("home screen follows the collection and its order",hm[0]===H.slug&&hm.length===hs.ids.filter(i=>store.get(i)?.status==="ACTIVE").length,{hm});
hs.ids=hs.ids.filter(i=>i!==sh.id); await notify("collections/update"); ok("removed from the home screen",!(await pubs("home=true")).includes(H.slug)); hm=await prod(H.slug);
const from=colOf(hm.category), to=colOf(hm.category==="immunity"?"skin-hair":"immunity"); r=await call("PUT",`/admin/products/${H._id}`,{category:to.handle}); lag=false; await wait(500);
ok("category changed on the website moves it in Shopify",to.ids.includes(sh.id)&&!from.ids.includes(sh.id),{to,from}); to.old=to.ids.filter(i=>i!==sh.id); const keep=to.ids; to.ids=to.old; await notify("collections/update"); ok("Shopify lagging behind doesn't undo it",(await prod(H.slug)).category===to.handle); to.ids=keep; await notify("collections/update");
to.title="Defence"; to.description="Stay well"; await notify("collections/update"); let cat=(await call("GET","/categories")).b.categories; ok("collection name and text become the category's",cat.find(x=>x.slug===to.handle)?.name==="Defence"&&cat.find(x=>x.slug===to.handle).description==="Stay well",cat);
await call("PUT","/admin/page-content",{changes:{[`category.${to.handle}.name`]:"Typed on page"}}); await wait(600); ok("a name typed on the page reaches Shopify",to.title==="Typed on page",to);
cols.set("gid://shopify/Collection/NEWC",{id:"gid://shopify/Collection/NEWC",handle:"winter",title:"Winter",description:"",ids:[sh.id]}); await notify("collections/create"); ok("new collection = new category, product stays in its own too",(await pubs("category=winter")).join()===H.slug&&(await prod(H.slug)).category===to.handle);
cols.delete("gid://shopify/Collection/NEWC"); await notify("collections/delete"); ok("deleted collection disappears",!(await call("GET","/categories")).b.categories.some(x=>x.slug==="winter"));
const joins=log.filter(l=>l.name==="syncMembership").length; await notify("collections/update"); await notify("collections/update"); ok("collections settle, no ping-pong",log.filter(l=>l.name==="syncMembership").length===joins&&cols.size===8);
mk({handle:"bare",title:"Bare",vendor:"V",mf:{tagline:"Tag",combo_items:JSON.stringify([sh.variants[0].id])},variants:[{sku:"BR",title:"Default Title",price:"99.00",qty:3}]}); await notify("products/create"); ok("new product without a photo waits, details already in",(await prod("bare"))?.isActive===false&&(await prod("bare")).tagline==="Tag"&&(await prod("bare")).isCombo); byHandle("bare").media=[{id:"b1",url:"https://cdn.shopify.com/b.jpg"}]; await notify("products/update"); ok("and goes live by itself when the photo arrives",(await call("GET","/products/bare")).s===200);
byHandle("bare"); mk({handle:"zz-combo",title:"ZZ Combo",vendor:"V",mf:{combo_items:JSON.stringify([`gid://shopify/ProductVariant/${n+90}`])},media:[{id:"z1",url:"https://cdn.shopify.com/z.jpg"}],variants:[{sku:"ZZ",title:"Default Title",price:"99.00",qty:3}]}); await notify("products/create"); mk({handle:"zz-part",title:"ZZ Part",vendor:"V",media:[{id:"z2",url:"https://cdn.shopify.com/z2.jpg"}],variants:[{sku:"ZP",title:"Default Title",price:"9.00",qty:3}]}); byHandle("zz-combo").mf.combo_items=JSON.stringify([byHandle("zz-part").variants[0].id]); await notify("products/create"); ok("combo made in Shopify together with its product finds it",(await prod("zz-combo")).components?.[0]?.slug==="zz-part",(await prod("zz-combo")).components);
// ==== orders
const hookOrder=async(topic,o)=>{const b=JSON.stringify(o); return (await fetch(`http://localhost:${process.env.KEEP||4198}/api/shopify/webhooks`,{method:"POST",headers:{"X-Shopify-Topic":topic,"X-Shopify-Hmac-Sha256":createHmac("sha256","sec").update(b).digest("base64")},body:b})).status;};
const adminCookie=cookie, line={title:H.name,sku:H.variants[0].sku,price:"300",quantity:2,variant_title:"x"}; const order=(x={})=>({id:900,name:"#1007",order_number:1007,email:"other@x.test",phone:"+919811122233",line_items:[line],total_price:"600",subtotal_price:"600",financial_status:"paid",updated_at:"2026-12-01T10:00:00Z",created_at:"2026-12-01T09:00:00Z",customer:{first_name:"Asha",last_name:"Rao"},shipping_address:{address1:"1 Road",city:"Delhi",province:"Delhi",zip:"110001",phone:"+919811122233"},...x});
await Promise.all([hookOrder("orders/create",order()),hookOrder("orders/paid",order()),hookOrder("orders/updated",order())]);
const os=async()=>(await call("GET","/admin/orders")).b.orders; let o1=(await os()).filter(o=>o.shopifyOrderId==="900"); ok("three messages at once: one order, numbered #MW001007",o1.length===1&&o1[0].orderNumber==="#MW001007"&&o1[0].shopifyNumber==="#1007",o1);
await hookOrder("orders/fulfilled",order({fulfillment_status:"fulfilled",updated_at:"2026-12-02T10:00:00Z",fulfillments:[{id:5,status:"success",tracking_company:"Delhivery",tracking_number:"DL1",tracking_url:"javascript:alert(1)",shipment_status:null}]}));
await hookOrder("orders/updated",order()); o1=(await os()).find(o=>o.shopifyOrderId==="900"); ok("shipped, tracking stored, unsafe link dropped, late old message ignored",o1.status==="shipped"&&o1.shipments[0].number==="DL1"&&o1.shipments[0].url===null,o1);
r=(await call("GET","/admin/shopify/compare")).b.orderIds; ok("told which prefix to set",r&&!r.ok&&r.prefix==="#MW00"&&r.next==="#MW001008",r); globalThis.pfx="#MW00"; r=(await call("GET","/admin/shopify/compare")).b.orderIds; ok("and that it is right",r?.ok===true,r);
await hookOrder("orders/create",order({id:901,name:"#MW001008",order_number:1008,email:"zz@x.test",phone:null,shipping_address:null,customer:null})); r=(await os()).find(o=>o.shopifyOrderId==="901"); ok("ID taken over exactly from Shopify",r?.orderNumber==="#MW001008"&&r.shopifyNumber==="#MW001008"&&r._id==="shopify-901",r);
await hookOrder("orders/delete",{id:901}); await hookOrder("orders/updated",order({id:901,name:"#MW001008",order_number:1008})); ok("order deleted in Shopify goes here too, and a late message doesn't bring it back",!(await os()).some(o=>o.shopifyOrderId==="901")&&(await os()).some(o=>o.shopifyOrderId==="900"));
{hooks.splice(0); for(const x of ["read_orders","read_fulfillments"]) if(!tokenScopes.includes(x)) tokenScopes.push(x); globalThis.noOrders=true; await call("GET","/admin/shopify/compare"); await call("PUT","/admin/shopify/sync",{enabled:true}); await wait(700); let c=(await call("GET","/admin/shopify/compare")).b; ok("order messages refused: everything else still instant",c.instant&&!c.instantError&&c.ordersRefused&&c.ordersAutomatic===false&&hooks.length>5&&hooks.length<19,[c.instant,c.instantError,c.ordersRefused,hooks.length]);
globalThis.noOrders=false; c=(await call("GET","/admin/shopify/compare")).b; ok("once approved, orders connect by themselves",c.ordersAutomatic&&!c.ordersRefused&&hooks.length===19,[c.ordersAutomatic,hooks.length]);}
// ==== mobile codes
let last=()=>out.match(/TEST code for \d+: (\d{6})/g)?.at(-1)?.slice(-6); cookie="";
ok("sign-in options",(await call("GET","/auth/config")).b.otp===true); ok("bad number refused",(await call("POST","/auth/otp/send",{phone:"12345",purpose:"register"})).s===400);
ok("unknown number can't sign in",(await call("POST","/auth/otp/send",{phone:"9811122233",purpose:"login"})).b.code==="no_account");
r=await call("POST","/auth/otp/send",{phone:"+91 98111 22233",purpose:"register"}); await wait(50); const code1=last(); ok("code sent, not revealed in the answer",r.s===200&&code1&&!JSON.stringify(r.b).includes(code1),r); ok("asking again at once refused",(await call("POST","/auth/otp/send",{phone:"9811122233",purpose:"register"})).s===429);
ok("wrong code refused",(await call("POST","/auth/otp/verify",{phone:"9811122233",purpose:"register",code:code1==="111111"?"222222":"111111"})).s===400);
ok("a code only works for what it was asked for",(await call("POST","/auth/otp/verify",{phone:"9811122233",purpose:"login",code:code1})).s===400);
r=await call("POST","/auth/otp/verify",{phone:"9811122233",purpose:"register",code:code1}); const tk=r.b.ticket; ok("right code: details from an earlier order are filled in",r.s===200&&r.b.details?.name==="Asha Rao"&&r.b.details.address.pincode==="110001",r);
ok("code can't be used twice",(await call("POST","/auth/otp/verify",{phone:"9811122233",purpose:"register",code:code1})).s===400);
ok("registering without a confirmed number refused",(await call("POST","/auth/register",{name:"Asha",email:"asha@x.test",password:"Monsoon-77x",phone:"9811122233"})).s===400);
r=await call("POST","/auth/register",{name:"Asha Rao",email:"asha@x.test",password:"Monsoon-77x",ticket:tk}); ok("registered: verified number and address saved",r.s===201&&r.b.user.phoneVerified&&r.b.user.addresses[0].isDefault&&!r.b.user.passwordHash,r);
let mine=(await call("GET","/account/orders")).b.orders; ok("earlier order is now in the account, nothing internal in it",mine.length===1&&mine[0].orderNumber==="#MW001007"&&!/adminUrl|adminNote|shopifyOrderId|userId/i.test(JSON.stringify(mine)),mine);
const custCookie=cookie; r=await call("POST","/account/orders/"+mine[0]._id+"/requests",{type:"cancel"}); ok("an order can't be cancelled by the customer",r.s===409&&/can't be cancelled/.test(r.b.error)); ok("and isn't offered to be",!("cancel" in (await call("GET","/account/orders")).b.orders[0].can)); r=await call("POST","/account/orders/"+mine[0]._id+"/requests",{type:"return",reason:"Damaged"}); ok("damaged item reported",r.s===201&&r.b.order.requests[0].status==="open"); ok("not twice",(await call("POST","/account/orders/"+mine[0]._id+"/requests",{type:"return"})).s===409); ok("odd request type refused",(await call("POST","/account/orders/"+mine[0]._id+"/requests",{type:"constructor"})).s===400);
cookie=adminCookie; r=await call("PATCH","/admin/orders/"+mine[0]._id,{request:{id:(await os()).find(o=>o._id===mine[0]._id).requests[0].id,status:"accepted",reply:"Send it back"}}); cookie=custCookie; ok("admin's answer shown to the customer",(await call("GET","/account/orders")).b.orders[0].requests[0].reply==="Send it back");
await hookOrder("fulfillments/update",{id:5,order_id:900,status:"success",tracking_company:"Delhivery",tracking_number:"DL1",tracking_url:"https://t.test/1",shipment_status:"delivered"}); ok("courier says delivered",(await call("GET","/account/orders")).b.orders[0].status==="delivered"); await hookOrder("orders/updated",order({fulfillment_status:"fulfilled",updated_at:"2026-12-03T10:00:00Z",fulfillments:[{id:5,status:"success",tracking_number:"DL1",shipment_status:null}]})); ok("and stays delivered",(await call("GET","/account/orders")).b.orders[0].status==="delivered");
r=await call("POST","/account/reviews",{slug:H.slug,rating:4,text:"Very good"}); ok("buyer can review",r.s===201,r); ok("someone who didn't buy it can't",(await call("POST","/account/reviews",{slug:CO.slug,rating:5,text:"Great one"})).s===403); ok("shown and counted at once",(await call("GET",`/products/${H.slug}/reviews`)).b.reviews.length===1&&(await call("GET","/products/"+H.slug)).b.product.rating===4);
cookie=adminCookie; const rv=(await call("GET","/admin/reviews")).b.items[0]; await wait(300); let pn=pings.length; await call("PATCH","/admin/reviews/"+rv._id,{status:"hidden"}); await wait(300); ok("hiding a review refreshes the website",pings.length>pn&&pings.at(-1)===true,pings.length-pn); pn=pings.length; await call("PUT","/admin/settings",{}); await wait(300); ok("saving settings refreshes the website",pings.length>pn); pn=pings.length; ok("hidden: gone and not counted",(await call("GET",`/products/${H.slug}/reviews`)).b.reviews.length===0&&(await prod(H.slug)).reviewCount===0); await call("PATCH","/admin/reviews/"+rv._id,{status:"approved"}); ok("shown again and counted",(await call("GET",`/products/${H.slug}/reviews`)).b.reviews.length===1&&(await prod(H.slug)).rating===4&&(await prod(H.slug)).reviewCount===1); cookie=custCookie;
r=await call("PUT","/auth/me",{phone:"9000000001"}); ok("number can't be changed without a code",r.s===400); r=await call("PUT","/auth/me",{addresses:[{line1:"A",city:"Pune",state:"Maharashtra",pincode:"411001"},{line1:"B",city:"Delhi",state:"Delhi",pincode:"110001",isDefault:true}]}); ok("several addresses, one default",r.b.user.addresses.length===2&&r.b.user.addresses.filter(a=>a.isDefault).length===1&&r.b.user.addresses[1].isDefault,r); ok("incomplete address refused",(await call("PUT","/auth/me",{addresses:[{line1:"A",city:"Pune",state:"Maharashtra",pincode:"4"}]})).s===400);
const hv=(await prod(H.slug).catch(()=>null))??(await call("GET","/products/"+H.slug)).b.product; const cart1=[{slug:H.slug,sku:hv.variants[0].sku,quantity:1}];
r=await call("POST","/checkout/shopify",{items:cart1,addressId:r.b.user.addresses[0].id}); const da=lastCart.delivery?.addresses[0].address.deliveryAddress; ok("saved address and mobile go to the payment page",r.s===200&&da?.city==="Pune"&&da.provinceCode==="MH"&&da.phone==="+919811122233"&&lastCart.buyerIdentity.phone==="+919811122233",{r,lastCart});
for(const b of [undefined,[],{items:[null]},{items:"x"},{items:[{slug:{},sku:{},quantity:"x"}]},{items:[{...cart1[0],quantity:-1}]},{items:[{...cart1[0],quantity:9e9}]},{items:cart1,couponCode:{$ne:1},addressId:{$ne:1}},{items:cart1,couponCode:"NOPE99"}]){const x=await call("POST","/checkout/shopify",b); ok("odd checkout "+(JSON.stringify(b)??"none").slice(0,60)+" -> "+x.s,x.s<500,x);}
r=await call("POST","/cart/coupons",{items:cart1}); ok("coupon list: savings, best first, reasons for the rest",r.b.coupons.length>0&&r.b.coupons.every(c=>c.applicable?c.saves>0:c.reason&&c.saves===0),r.b);
// ==== addresses
{ const addr={name:"Asha Rao",phone:"9811122233",line1:"7 Lake View",city:"Jaipur",state:"Rajasthan",pincode:"302001"}, list=async()=>(await call("GET","/auth/me")).b.user.addresses;
r=await call("POST","/auth/addresses",{address:addr}); const aid=r.b.addressId; ok("address added to the account",r.s===201&&(await list()).length===3&&(await list()).some(a=>a.id===aid),r);
await Promise.all([1,2,3].map(()=>call("POST","/auth/addresses",{address:{...addr,line1:"7, lake view "}}))); ok("same address again isn't saved twice",(await list()).length===3);
r=await call("POST","/auth/addresses",{address:{...addr,isDefault:true}}); ok("can become the default, only one",(await list()).filter(a=>a.isDefault).map(a=>a.id).join()===aid); r=await call("POST","/auth/addresses",{address:{...addr,pincode:"12"}}); ok("incomplete one refused",r.s===400);
const me=(await call("GET","/auth/me")).b.user._id, ship={name:"Asha Rao",address1:"9 Hill Road",city:"Shimla",province:"Himachal Pradesh",zip:"171001",phone:"+919811122233"}, o2=(id,x={})=>order({id,name:"#"+id,order_number:id,note_attributes:[{name:"mirasha_user_id",value:me}],shipping_address:ship,...x});
await hookOrder("orders/create",o2(1901)); ok("address typed on the payment page is kept",(await list()).some(a=>a.line1==="9 Hill Road"&&a.phone==="9811122233"),await list());
await call("PUT","/auth/me",{addresses:(await list()).filter(a=>a.line1!=="9 Hill Road")}); await hookOrder("orders/updated",o2(1901,{updated_at:"2026-12-05T10:00:00Z"})); ok("a removed address stays removed",!(await list()).some(a=>a.line1==="9 Hill Road"));
await hookOrder("orders/create",o2(1902,{note_attributes:[],email:"asha@x.test"})); ok("an order that only shares the email adds nothing",!(await list()).some(a=>a.line1==="9 Hill Road"));
for(let i=0;i<8;i++) r=await call("POST","/auth/addresses",{address:{...addr,line1:"Flat "+i}}); ok("full at ten: says so, loses nothing",r.s===409&&(await list()).length===10,r); const cc=cookie; cookie=""; ok("signed out: refused",(await call("POST","/auth/addresses",{address:addr})).s===401); cookie=cc; }
await call("POST","/auth/logout",{}); cookie=""; 
r=await call("POST","/auth/login",{email:"98111 22233",password:"Monsoon-77x"}); ok("sign in with mobile number and password",r.s===200,r); const oldSession=cookie; cookie="";
r=await call("POST","/auth/otp/send",{phone:"9811122233",purpose:"reset"}); if(r.s===429){ await wait(1); } ok("reset code (after the wait)",[200,429].includes(r.s),r);
if(r.s===429){ await wait(Math.max(0,1000*Number(/(\d+) seconds/.exec(r.b.error)?.[1]??46)+500)); r=await call("POST","/auth/otp/send",{phone:"9811122233",purpose:"reset"}); } await wait(50);
r=await call("POST","/auth/otp/verify",{phone:"9811122233",purpose:"reset",code:last()}); const rt=r.b.ticket; r=await call("POST","/auth/reset",{ticket:rt,password:"Newpass99"}); ok("password reset signs in",r.s===200&&r.b.user.email==="asha@x.test",r); ok("reset link works once",(await call("POST","/auth/reset",{ticket:rt,password:"Another99"})).s===400);
cookie=oldSession; ok("other devices are signed out",(await call("GET","/auth/me")).b.user===null); cookie=rt?`mirasha_session=${rt}`:""; ok("a phone ticket isn't a session",(await call("GET","/auth/me")).b.user===null); cookie="";
ok("new password works",(await call("POST","/auth/login",{email:"asha@x.test",password:"Newpass99"})).s===200); cookie=adminCookie;
r=(await call("GET","/settings")).b.settings; ok("popup hidden while its coupon is off",r.popup===null&&!("shopifyUrl" in r),r); const wc=await cp("WELCOME10"); r=await call("PUT",`/admin/coupons/${wc._id}`,{active:true}); ok("popup shown again with the coupon",(await call("GET","/settings")).b.settings.popup?.code==="WELCOME10",{r,wc});
ok("policies come from Shopify",(await call("GET","/policies")).b.policies.privacy.title==="Privacy policy");
scopes=[...scopes,"read_orders","read_fulfillments"]; await call("GET","/admin/shopify/compare"); ok("order notifications register themselves once allowed",hooks.some(h=>h.topic==="ORDERS_CREATE")&&hooks.some(h=>h.topic==="FULFILLMENTS_UPDATE")&&new Set(hooks.map(h=>h.topic)).size===hooks.length,hooks.length);
// outage + off/on
// photos on a white background: only once the website has them, and then in Shopify too
{ const w=(await items()).find(p=>p._id!==G._id&&p.isActive!==false&&/^\/products\/[a-z0-9-]+\.jpg$/.test(p.images?.[0]??"")&&byHandle(p.slug)); const old=w.images[0], path=old.replace("/products/","/products/white/"), others=async()=>(await items()).filter(p=>p._id!==w._id&&![old,path].includes(p.images?.[0])).map(p=>`${p.slug} ${p.images?.join()}`).sort().join("|"), rest=await others(); const pinged=pings.length;
ok("white photo not online yet: the old one stays",(await prod(w.slug)).images.join()===old);
whitePhoto=path; for(let i=0;i<30&&(await prod(w.slug)).images[0]!==path;i++) await wait(300); await wait(900);
ok("white photo online: the product moves to it",(await prod(w.slug)).images.join()===path,(await prod(w.slug)).images);
ok("Shopify gets the white photo from the website",byHandle(w.slug).files?.map(f=>f.originalSource).join()===`http://localhost:4197${path}`,byHandle(w.slug).files);
await notify("products/update"); ok("and doesn't send it back as a copy",(await prod(w.slug)).images.join()===path);
ok("products with another photo keep it",(await others())===rest,{rest,now:await others()});
ok("website told to refresh after the photos",pings.length>pinged&&pings.at(-1)); }
down=true; await notify("products/update"); down=false; const cnt=(await items()).length; ok("Shopify outage hides nothing",(await items()).filter(p=>p.isActive===false).length===1&&cnt>10);
await call("PUT","/admin/shopify/sync",{enabled:false}); sg.title="While off"; await notify("products/update"); ok("sync off: nothing changes",(await prod(G.slug)).name==="Shopify name"); await call("PUT","/admin/shopify/sync",{enabled:true}); await wait(500); ok("back on: shown as a difference, not applied",(await prod(G.slug)).name==="Shopify name"&&(await call("GET","/admin/shopify/compare")).b.rows.find(x=>x.id===G._id).differences.some(d=>d.what==="Name")&&hooks.length===19,{h:hooks.length});

ok(`all requests valid against Shopify's schema (${[...seen].length} kinds)`,schema&&!bad.length,[...new Set(bad)]);
console.log(failed?`${failed} FAILED`:"ALL PASSED"); if(process.env.KEEP)await new Promise(()=>{}); if(failed)console.log(out.split("\n").filter(l=>/sync\]|Error/.test(l)).slice(-12).join("\n")); finish(failed?1:0);

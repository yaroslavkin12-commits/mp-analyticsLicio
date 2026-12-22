const assert=require('node:assert/strict')
const {diagnose,ozonStockPermission}=require('./check')
async function test(){
 const paths=[]
 const token=s=>'x.'+Buffer.from(JSON.stringify({s})).toString('base64url')+'.x'
 const req=async(host,path,headers,body,method)=>{
  paths.push(path);assert.notEqual(method,'PUT')
  if(path==='/api/v3/warehouses')return [{id:1}]
  if(path.includes('/content/'))return {cards:[{sizes:[{chrtID:5}]}]}
  if(path.includes('/stocks/'))return {stocks:[{amount:2}]}
  if(path.includes('/api/v3/orders?'))return {orders:[]}
  if(path.includes('order-feed'))throw Error('HTTP 429')
  if(path==='/v1/roles')return {roles:[{name:'Stocks',methods:['/v2/products/stocks']}] }
  if(path==='/v2/warehouse/list')return {warehouses:[{warehouse_id:1}]}
  if(path==='/v3/product/list')return {result:{items:[{offer_id:'a'}]}}
  if(path==='/v3/product/info/list')return {items:[{}]}
  if(path==='/v2/product/info/stocks-by-warehouse/fbs')return {products:[]}
  if(path==='/v4/posting/fbs/list')return {postings:[],has_next:false}
  if(path==='/v3/posting/fbo/list')return {result:{postings:[],has_next:false}}
  throw Error('unexpected')
 }
 const a=await diagnose('WB',{read:token(1),write:token(1<<30)},req)
 assert.equal(a.checks.find(x=>x.key==='write').status,'error')
 assert(a.checks.some(x=>x.detail.includes('HTTP 429')))
 assert(a.checks.some(x=>x.label==='Чтение остатков FBS'&&x.status==='ok'))
 const b=await diagnose('Ozon',{clientId:'1',read:'r',write:'w'},req)
 assert(b.checks.every(x=>x.status==='ok'))
 assert(b.checks.find(x=>x.key==='write').detail.includes('Разрешён метод /v2/products/stocks'))
 for(const roles of [[{name:'Product read-only',methods:['/v2/product/info/stocks-by-warehouse/fbs']}],[]]){const x=await ozonStockPermission({clientId:'1',write:'w'},async()=>({roles}));assert.equal(x.status,'error');assert(x.detail.includes('Stocks'))}
 const expired=await ozonStockPermission({clientId:'1',write:'w'},async()=>({expires_at:'2000-01-01',roles:[{methods:['/v2/products/stocks']}]}));assert.equal(expired.status,'error')
 const unknown=await ozonStockPermission({clientId:'1',write:'w'},async()=>({roles:[{name:'Product'}]}));assert.equal(unknown.status,'error')
 assert(!paths.includes('/v2/products/stocks'))
 const c=await diagnose('Ozon',{clientId:'1',read:'r'},async()=>{throw Error('HTTP 401')})
 assert(c.checks.some(x=>x.detail.includes('401')))
 assert(c.checks.some(x=>x.status==='missing'))
 assert(!JSON.stringify(a).includes(token(1<<30)))
 console.log('API check tests passed')
}
test().catch(e=>{console.error(e);process.exit(1)})

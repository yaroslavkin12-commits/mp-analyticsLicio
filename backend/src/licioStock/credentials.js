'use strict'
const crypto=require('node:crypto')
const {query}=require('../db')
const names={Ozon:['clientId','read','write'],WB:['read','write']}
const available=()=>!process.env.RENDER&&/^[a-f\d]{64}$/i.test(process.env.USER_PASSWORD_VAULT_KEY||'')
function master(){
 if(!available())throw Error('Шифрование на сервере недоступно')
 return Buffer.from(crypto.hkdfSync('sha256',Buffer.from(process.env.USER_PASSWORD_VAULT_KEY,'hex'),Buffer.alloc(0),'licio-stock-api-v1',32))
}
function seal(m,data){
 const iv=crypto.randomBytes(12),c=crypto.createCipheriv('aes-256-gcm',master(),iv)
 c.setAAD(Buffer.from(m))
 const encrypted=Buffer.concat([c.update(JSON.stringify(data)),c.final()]);return [iv.toString('hex'),encrypted.toString('base64'),c.getAuthTag().toString('hex')].join(':')
}
function open(m,raw){
 const [iv,value,tag]=raw.split(':'),c=crypto.createDecipheriv('aes-256-gcm',master(),Buffer.from(iv,'hex'))
 c.setAAD(Buffer.from(m));c.setAuthTag(Buffer.from(tag,'hex'))
 return JSON.parse(Buffer.concat([c.update(Buffer.from(value,'base64')),c.final()]).toString())
}
async function ensure(){await query("CREATE TABLE IF NOT EXISTS licio_stock_credentials(platform text PRIMARY KEY, encrypted text NOT NULL)")}
const env=m=>m==='Ozon'?{clientId:process.env.LICIO_STOCK_CLIENT_ID,read:process.env.LICIO_STOCK_OZON_READ,write:process.env.LICIO_STOCK_OZON_WRITE}:{read:process.env.LICIO_STOCK_WB_READ,write:process.env.LICIO_STOCK_WB_WRITE}
async function get(m){
 if(!available())return env(m)
 await ensure()
 const [row]=await query("SELECT encrypted FROM licio_stock_credentials WHERE platform=$1",[m])
 return row?open(m,row.encrypted):env(m)
}
async function put(m,a){
 if(!available()||!Object.hasOwn(names,m))throw Error('Хранилище недоступно')
 const existing=await get(m),data={}
 for(const k of names[m]){
  const v=typeof a[k]==='string'?a[k].trim():''
  if(v.length>4000)throw Error('Неверный формат ключа')
  data[k]=v||existing[k]||''
 }
 if(m==='Ozon'&&!/^\d{1,20}$/.test(data.clientId||''))throw Error('Введите Client ID')
 if(!data.read)throw Error('Введите ключ чтения')
 return {data,save:async()=>query("INSERT INTO licio_stock_credentials(platform,encrypted) VALUES($1,$2) ON CONFLICT(platform) DO UPDATE SET encrypted=EXCLUDED.encrypted",[m,seal(m,data)])}
}
const fingerprint=(m,data)=>crypto.createHmac('sha256',master()).update(JSON.stringify([m,...names[m].map(k=>data[k]||'')])).digest('hex')
module.exports={get,put,available,fingerprint}

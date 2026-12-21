'use strict'
const HEAD=['Снимок','ID строки','Площадка','Склад','Артикул','Артикул WB','Штрихкод','Название','Доступно (МП)','Резерв (МП)','Всего (если известен резерв)','Новый доступный остаток']
const grid=(id,rows)=>[HEAD,...rows.map(r=>[id,r.key,r.m,r.warehouse,r.sku,r.vendor||'',r.bar||'',r.name||'',r.available??'',r.reserved??'',r.reserved==null||r.available==null?'':r.available+r.reserved,r.target??''])]
const xml=s=>String(s??'').replace(/[<>&"']/g,x=>({'<':'&lt;','>':'&gt;','&':'&amp;','"':'&quot;',"'":'&apos;'}[x]))
const unxml=s=>String(s).replace(/&#x([0-9a-f]+);|&#(\d+);|&(amp|lt|gt|quot|apos);/gi,(m,h,d,n)=>h?String.fromCodePoint(parseInt(h,16)):d?String.fromCodePoint(Number(d)):({amp:'&',lt:'<',gt:'>',quot:'"',apos:"'"}[n]||m))
const sheet=values=>'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>'+[36,12,16,30,22,22,20,45,19,19,26,25].map((w,i)=>'<col min="'+(i+1)+'" max="'+(i+1)+'" width="'+w+'" customWidth="1"/>').join('')+'</cols><sheetData>'+values.map((row,i)=>'<row r="'+(i+1)+'">'+row.map((v,j)=>{const a=String.fromCharCode(65+j)+(i+1);return typeof v==='number'?'<c r="'+a+'"><v>'+v+'</v></c>':'<c r="'+a+'" t="inlineStr"><is><t xml:space="preserve">'+xml(v)+'</t></is></c>'}).join('')+'</row>').join('')+'</sheetData><autoFilter ref="A1:L'+values.length+'"/></worksheet>'
function xlsx(id,rows){
 const Zip=require('adm-zip'),z=new Zip(),add=(p,v)=>z.addFile(p,Buffer.from(v))
 add('[Content_Types].xml','<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>')
 add('_rels/.rels','<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>')
 add('xl/workbook.xml','<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Остатки" sheetId="1" r:id="rId1"/></sheets></workbook>')
 add('xl/_rels/workbook.xml.rels','<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>')
 add('xl/worksheets/sheet1.xml',sheet(grid(id,rows)))
 return z.toBuffer()
}
function sheetRows(s,shared=[]){
 if(s.length>20*1024*1024||/<!DOCTYPE|<!ENTITY/i.test(s))throw Error('Файл слишком большой или некорректный')
 const result=[]
 for(const row of s.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)){
  const a=[]
  for(const c of row[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)){
   const col=/\br="([A-Z]+)\d+"/.exec(c[1])?.[1];if(!col||col.length!==1||col>'L')continue
   const i=col.charCodeAt(0)-65,t=/\bt="([^"]+)"/.exec(c[1])?.[1],v=c[2]||''
   if(/<f(?:\s|>)/.test(v)&&[0,1,11].includes(i))throw Error('В колонках ID и количества формулы не поддерживаются')
   const raw=/<v>([\s\S]*?)<\/v>/.exec(v)?.[1]||''
   a[i]=t==='s'?shared[Number(raw)]??'':t==='inlineStr'?[...v.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map(x=>unxml(x[1])).join(''):unxml(raw)
  }
  if(a.some(v=>v!==''&&v!=null))result.push(a)
 }
 return result
}
function parseXlsx(buf){
 const Zip=require('adm-zip');if(buf.length>5*1024*1024)throw Error('Файл больше 5 МБ')
 const z=new Zip(buf)
 if(z.getEntries().length>100||z.getEntries().reduce((s,e)=>s+e.header.size,0)>40*1024*1024)throw Error('Слишком большой файл')
 const read=p=>{const e=z.getEntry(p);return e?e.getData().toString('utf8'):''}
 const ss=read('xl/sharedStrings.xml'),shared=[...ss.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)].map(x=>[...x[1].matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map(y=>unxml(y[1])).join(''))
 const s=read('xl/worksheets/sheet1.xml');if(!s)throw Error('Нет первого листа шаблона')
 return sheetRows(s,shared)
}
function changesFromGrid(values,id,rows){
 if(!values.length||values[0][0]!==HEAD[0]||values[0][1]!==HEAD[1]||values[0][11]!==HEAD[11])throw Error('Используйте скачанный шаблон; не меняйте названия колонок')
 const map=new Map(rows.map(r=>[r.key,r])),seen=new Set(),changes=[]
 for(const r of values.slice(1)){
  if(r[0]!==id||!map.has(String(r[1]))||seen.has(String(r[1])))throw Error('Файл относится к другому снимку или содержит повторные строки')
  const k=String(r[1]),old=map.get(k);seen.add(k)
  if(String(r[11]??'').trim()==='')continue
  if(!/^\d+$/.test(String(r[11]).trim()))throw Error('Неверное количество для '+old.sku)
  const target=Number(r[11]);if(target!==old.available)changes.push({key:k,target})
 }
 return changes
}
module.exports={xlsx,parseXlsx,changesFromGrid,sheetRows,sheet,grid}

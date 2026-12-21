const assert=require('node:assert/strict')
const {inventory,inspect,edited,send}=require('./marketEditor')
const {grid,sheet,sheetRows,changesFromGrid}=require('./editorFile')
const D={A:[{id:'1',name:'Новосибирск'},{id:'3',name:'Видное'}],B:[{id:'2',name:'Новосибирск'}],W:[],P:[{sku:'ZIPHood-M',ch:'42'}]}
const oz=[{sku:'ZIPHood-M',name:'Толстовка & M',bars:['000123']},{sku:'ZIPHood-L',name:'Толстовка',bars:['01']}]
const wb=[{wb:'ZIPHood',ch:'42',name:'Толстовка',bars:['000123']},{wb:'Другой',ch:'43',name:'Другой',bars:[]}]
const token='x.'+Buffer.from(JSON.stringify({s:1})).toString('base64url')+'.x'
async function test(){
 const rows=inventory(D,oz,wb,[{m:'Ozon',wh:'1'},{m:'WB',wh:'2'},{m:'Ozon',wh:'3'}],{Ozon:{write:'w'},WB:{write:token}})
 assert.equal(rows.length,6);assert(rows.filter(r=>r.wh==='3').every(r=>r.blocked));assert.equal(rows.find(r=>r.id==='43').sku,'Другой')
 let calls=0
 const actual=new Map([['ZIPHood-M',{free:5,reserved:2}],['ZIPHood-L',{free:0,reserved:0}],['42',{free:4,reserved:null}]])
 const t={readDetailed:async batch=>new Map(batch.filter(r=>actual.has(r.id)).map(r=>[r.id,actual.get(r.id)])),write:async batch=>{calls++;for(const r of batch)actual.set(r.id,{...actual.get(r.id),free:r.target});return new Set()}}
 await inspect(rows,t);assert.equal(calls,0);assert.equal(rows[0].reserved,2);assert.equal(rows[3].available,null)
 const v=grid('snap',rows),round=sheetRows(sheet(v));assert.equal(round[1][6],'000123');assert.equal(round[1][7],'Толстовка & M');assert.equal(round[1][10],'7')
 round[1][11]='0';assert.deepEqual(changesFromGrid(round,'snap',rows),[{key:'0',target:0}])
 assert.throws(()=>changesFromGrid(round,'different',rows))
 assert.throws(()=>edited(rows,[{key:'3',target:1}]))
 assert.throws(()=>edited(rows,[{key:'4',target:0}]))
 edited(rows,[{key:'0',target:3}]);await send(rows,t,async()=>{},async()=>{});assert.equal(calls,1);assert.equal(rows[0].actual,3);assert.equal(rows[0].status,'Подтверждено')
 edited(rows,[{key:'0',target:2}]);await send(rows,t,async()=>{},async()=>{});assert.equal(calls,1);assert(rows[0].status.includes('Изменилось'))
 console.log('Market editor: stock/reserve distinctions, unknown/blocked rows, file round-trip, selected write, stale protection passed')
}
test().catch(e=>{console.error(e);process.exit(1)})

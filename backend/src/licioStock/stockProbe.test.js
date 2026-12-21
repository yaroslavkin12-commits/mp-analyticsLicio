const assert=require('node:assert/strict')
const {selectRows,inspect,proposed}=require('./stockProbe')
async function test(){
 const D={P:[{sku:'ZIPHood-M',ch:'42',bar:'01'},{sku:'ZIPHood-L',ch:'43',bar:'02'},{sku:'Other',ch:'44',bar:'03'}],A:[{id:'1',name:'Новосибирск'}],B:[{id:'2',name:'Новосибирск'}]}
 const rows=selectRows(D,'ziphood',[{m:'Ozon',wh:'1'},{m:'WB',wh:'2'}])
 assert.equal(rows.length,4)
 assert.throws(()=>selectRows(D,'ZIPHood',[{m:'WB',wh:'999'}]))
 let writes=0
 await inspect(rows,{read:async batch=>new Map(batch.map(r=>[String(r.id),r.sku.endsWith('-M')?5:1])),write:async()=>writes++},{Ozon:{write:'a'},WB:{write:'x.'+Buffer.from(JSON.stringify({s:1<<30})).toString('base64url')+'.x'}})
 assert.equal(writes,0)
 assert.equal(rows[2].permission,'Только чтение')
 assert.deepEqual(proposed(rows[0],'reduce'),{expected:5,target:4})
 assert.throws(()=>proposed(rows[1],'reduce'))
 assert.throws(()=>proposed(rows[0],'restore'))
 rows[0].status='Тест подтверждён';rows[0].actual=4
 assert.deepEqual(proposed(rows[0],'restore'),{expected:4,target:5})
 console.log('Stock probe tests passed')
}
test().catch(e=>{console.error(e);process.exit(1)})

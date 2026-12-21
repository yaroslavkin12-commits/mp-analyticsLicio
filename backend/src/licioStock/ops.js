function apply(D,a,stamp,uid){
const check=(x,m)=>{if(!x)throw Error(m)},valid=x=>typeof x==='string'&&x.trim()&&x.length<=180
if(a.type==='exchange'){
 check(['WB','Ozon'].includes(a.m)&&typeof a.on==='boolean','Проверьте параметры обмена')
 D.exchange ||= {platforms:{},warehouses:{}}
 if(a.w){
  check(D.W.some(x=>x.id===a.w),'Неизвестный склад')
  D.exchange.warehouses[a.w] ||= {}
  D.exchange.warehouses[a.w][a.m]=a.on
 }else D.exchange.platforms[a.m]=a.on
}else if(a.type==='pair'){
check(valid(a.name)&&D.A.some(x=>x.id===a.o)&&D.B.some(x=>x.id===a.b),'Выберите оба склада и введите название')
let prev=D.W.find(x=>x.id===a.id)
check(!D.W.some(x=>x!==prev&&(x.o===a.o||x.b===a.b||x.name.toLowerCase()===a.name.toLowerCase())),'Склад уже привязан')
check(!prev||!D.E.some(e=>e.w===prev.id)||(prev.o===a.o&&prev.b===a.b),'У склада есть движения. Изменять привязку без сверки нельзя')
let w={id:prev?.id||uid,name:a.name,o:a.o,b:a.b};if(prev)Object.assign(prev,w);else D.W.push(w)
}else if(a.type==='rule'){
check(D.P.some(p=>p.sku===a.sku)&&Number.isInteger(a.limit)&&a.limit>0&&a.limit<=999&&['WB','Ozon'].includes(a.priority),'Проверьте порог и артикул')
Object.defineProperty(D.rules,a.sku,{value:{priority:a.priority,limit:a.limit},enumerable:true,configurable:true})
}else if(a.type==='move'){
 const {w,sku,id,unit,m,action}=a
 check(valid(id)&&valid(unit)&&['Ozon','WB'].includes(m),'Укажите заказ, площадку и код вещи')
 const events=D.E.filter(e=>e.unit===unit)
 const last=events.at(-1)
 check(last&&last.w===w&&last.sku===sku,'Единица не принята на этот склад или отличается размер')
 const free=['Поступление','Отмена','Возврат'].includes(last.why)
 const reserved=last.why==='Резерв'
 const linked=last.id===id&&last.m===m
 const delta=action==='Резерв'&&free?[0,1]:action==='Отмена'&&reserved&&linked?[0,-1]:action==='Отгрузка'&&reserved&&linked?[-1,-1]:action==='Возврат'&&last.why==='Отгрузка'&&linked?[1,0]:null
 check(delta,'Проверьте последовательность операций, площадку и номер заказа')
 const stock=D.E.filter(e=>e.sku===sku&&e.w===w).reduce((n,e)=>n+e.n-e.r,0)
 check(action!=='Резерв'||stock>0,'Нет доступного остатка')
 D.E.push({w,sku,id,unit,m,at:stamp,n:delta[0],r:delta[1],why:action})
}else{
check(a.type==='in'&&D.W.some(x=>x.id===a.w)&&valid(a.id)&&Array.isArray(a.items)&&a.items.length&&a.items.length<=10000,'Нужны склад, номер накладной и позиции')
check(!D.E.some(e=>e.w===a.w&&e.id===a.id),'Накладная уже проведена')
let seen=new Set(),units=new Set(D.E.map(e=>e.unit))
let batch=a.items.map(({sku,bar,n,unit})=>{
check(valid(bar)&&D.P.filter(p=>p.bar===bar).length===1&&D.P.some(p=>p.sku===sku&&p.bar===bar)&&Number.isSafeInteger(n)&&n>0&&n<=100000,'Проверьте артикул, штрихкод и количество')
check(!unit||valid(unit)&&!units.has(unit)&&n===1,'Повтор кода или количество не равно 1')
check(unit||!seen.has(sku),'Повтор артикула без кода единицы')
units.add(unit);seen.add(sku)
return {w:a.w,at:stamp,id:a.id,sku,n,r:0,unit:unit||'',why:'Поступление'}})
D.E.push(...batch)
}}
module.exports=apply

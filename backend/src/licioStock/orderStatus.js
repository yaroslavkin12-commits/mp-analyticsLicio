'use strict'
const common={created:'Оформлен',buyout:'Доставлен',cancel:'Отменён',return:'Возврат',returnDefective:'Брак',cancelled:'Отменён',awaiting_packaging:'Ожидает сборки',awaiting_registration:'Ожидает сборки',awaiting_deliver:'Ожидает отгрузки',acceptance_in_progress:'Ожидает отгрузки',delivering:'Доставляется',driver_pickup:'Доставляется',delivered:'Доставлен',awaiting_pickup:'Ожидает в ПВЗ','Отмена':'Отменён','Выкуплен':'Доставлен'}
const orderStatus=raw=>raw?(Object.hasOwn(common,raw)?common[raw]:['Оформлен','Ожидает сборки','Ожидает отгрузки','Доставляется','Ожидает в ПВЗ','Доставлен','Отменён','Возврат','Брак'].includes(raw)?raw:'Другой статус'):'Неизвестен'
function wbStatus(supplier,wb){
 if(['canceled','canceled_by_client','declined_by_client','canceled_by_carrier','canceled_by_seller'].includes(wb)||['cancel','cancel_carrier'].includes(supplier))return 'Отменён'
 if(wb==='sold')return 'Доставлен'
 if(['sorted','ready_for_pickup','delivering','sent_to_carrier','delivering_by_carrier'].includes(wb)||supplier==='complete')return wb==='ready_for_pickup'?'Ожидает в ПВЗ':'Доставляется'
 if(supplier==='confirm')return 'Ожидает сборки'
 if(supplier==='new')return 'Ожидает сборки'
 return 'Неизвестен'
}
module.exports={orderStatus,wbStatus}

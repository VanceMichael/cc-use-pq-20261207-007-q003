import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AddressInfo } from 'node:net';
import { Accounts } from '../src/http/accounts.js';
import { server as serverHttp } from '../src/http/server.js';
import { chief,other,returns,setup,vendor,wash } from './setup.js';
import { transferDetail,transferList } from '../src/market/queries.js';
import { closingDesk } from '../src/market/handover.js';
import { cupTimeline } from '../src/market/audit-item.js';
import { reconcile } from '../src/finance/reconcile.js';
import { stationInventory } from '../src/market/queries.js';

// 车带多箱杯：先在洗消站卸一箱（含一只破损），再把余箱送退杯站（一只没核到）。
function load(h: ReturnType<typeof setup>) {
  h.send('register-cups',{stationId:'vendor-a',kind:'mug',cupIds:['cup-x','cup-y']},5);
  h.send('start-transfer',{transferId:'trip',source:'vendor-a',target:'wash-a',
    cupIds:['cup-a','cup-b','cup-c','cup-x','cup-y']},10,vendor);
}

test('到站分段确认：签收归接收站，拒收与破损各有记录，未核到件仍由发出站保管',t=>{
  const h=setup();
  t.after(()=>h.store.close());
  load(h);
  // 只有接收站经办人能认领自己看到的杯号
  assert.throws(()=>h.send('receive-transfer',{transferId:'trip',revision:1,
    accepted:['cup-a']},11,vendor),{code:'forbidden'});
  assert.throws(()=>h.send('receive-transfer',{transferId:'trip',revision:1,
    accepted:['cup-z']},11,wash),{code:'transfer_mismatch'});
  // 第一批：a 合格签收，b 运输破损，c 拒收（少一只、先不认）
  h.send('receive-transfer',{transferId:'trip',revision:1,
    accepted:['cup-a'],
    damaged:[{cupId:'cup-b',reason:'运输途中破裂'}],
    rejected:[{cupId:'cup-c',reason:'到站未核到该杯'}]},12,wash);
  let state=h.store.snapshot();
  const trip=state.transfers.trip;
  assert.equal(trip.status,'pending');
  assert.equal(trip.revision,2);
  assert.equal(state.cups['cup-a'].stationId,'wash-a');
  assert.equal(state.cups['cup-a'].transferId,undefined);
  assert.equal(state.cups['cup-b'].status,'quarantine');
  assert.equal(state.cups['cup-b'].stationId,'wash-a');
  assert.ok(Object.values(state.incidents).some(x=>x.cupId==='cup-b'&&x.reason==='运输途中破裂'));
  // 拒收杯回到发出站保管且脱离本单；未核到的 x、y 仍在车（发出站）保管，未被错误归站
  assert.equal(state.cups['cup-c'].stationId,'vendor-a');
  assert.equal(state.cups['cup-c'].transferId,undefined);
  for(const id of ['cup-x','cup-y']) {
    assert.equal(state.cups[id].stationId,'vendor-a');
    assert.equal(state.cups[id].transferId,'trip');
  }
  // 已交接的杯不能再改
  assert.throws(()=>h.send('receive-transfer',{transferId:'trip',revision:2,
    accepted:['cup-a']},13,wash),{code:'item_decided'});
  // 已有分段确认后禁止整单撤销，避免把已签收杯退回原站
  assert.throws(()=>h.send('cancel-transfer',{transferId:'trip',revision:2,
    reason:'整车退回'},14,vendor),{code:'transfer_partial'});
  // 滞后版本被拒
  assert.throws(()=>h.send('receive-transfer',{transferId:'trip',revision:1,
    accepted:['cup-x']},14,wash),{code:'stale_revision'});
  // 洗消站把余箱（仍在车上的未交接杯）继续转送到退杯站
  h.send('forward-transfer',{transferId:'trip',revision:2,nextTransferId:'trip-2',
    target:'return-a',cupIds:['cup-x','cup-y']},15,vendor);
  state=h.store.snapshot();
  // 原单每件都有结论后结案，在途责任由后继调拨承接
  assert.equal(state.transfers.trip.revision,3);
  assert.equal(state.transfers.trip.status,'received');
  assert.deepEqual(state.transfers['trip-2'].items,['cup-x','cup-y']);
  assert.equal(state.transfers['trip-2'].originTransferId,'trip');
  assert.equal(state.cups['cup-x'].transferId,'trip-2');
  // 只能转送未交接的杯
  assert.throws(()=>h.send('forward-transfer',{transferId:'trip',revision:3,
    nextTransferId:'trip-bad',target:'return-a',cupIds:['cup-a']},16,vendor),
    {code:'transfer_completed'});
  // 退杯站签收两件，原调拨随之全部结案
  h.send('receive-transfer',{transferId:'trip-2',revision:1,
    accepted:['cup-x','cup-y']},17,returns);
  state=h.store.snapshot();
  assert.equal(state.transfers['trip-2'].status,'received');
  assert.equal(state.transfers.trip.status,'received');
  assert.equal(state.cups['cup-x'].stationId,'return-a');
  // 重新收完的合格杯进入对应列表：干净杯可用，破损杯在隔离
  assert.equal(stationInventory(state,wash,'wash-a').totals.quarantine,1);
  assert.equal(stationInventory(state,returns,'return-a').totals.clean,2);
  assert.equal(reconcile(state,chief,'market').consistent,true);
  // 主管沿原调拨查到每件的收、拒、破损、转送
  const detail=transferDetail(state,chief,'trip');
  const byCup=Object.fromEntries(detail.entries.map(x=>[x.cupId,x.status]));
  assert.deepEqual(byCup,{
    'cup-a':'accepted','cup-b':'damaged','cup-c':'rejected',
    'cup-x':'forwarded','cup-y':'forwarded'
  });
  assert.deepEqual(detail.onward.map(x=>x.transferId),['trip-2']);
});

test('经站点确认遗失可关闭在途责任；后来找回按实际保管处理且不倒写不重复入库',t=>{
  const h=setup();
  t.after(()=>h.store.close());
  load(h);
  h.send('receive-transfer',{transferId:'trip',revision:1,
    accepted:['cup-a','cup-b']},11,wash);
  // 空确认不允许（三类清单都没给有效杯号）
  assert.throws(()=>h.send('receive-transfer',{transferId:'trip',revision:2,
    accepted:[],rejected:[],damaged:[]},12,wash),{code:'invalid_list'});
  // 洗消站确认 cup-c 运输遗失（它能看到箱内少件）
  h.send('report-transfer-loss',{transferId:'trip',revision:2,stationId:'wash-a',
    cupIds:['cup-c'],reason:'开箱少一件，运输责任待结'},12,wash);
  let state=h.store.snapshot();
  assert.equal(state.cups['cup-c'].status,'lost');
  assert.equal(state.cups['cup-c'].transferId,undefined);
  assert.equal(state.cups['cup-c'].stationId,'vendor-a');
  const lossEntry=state.transfers.trip.entries.find((x:{cupId:string})=>x.cupId==='cup-c')!;
  assert.equal(lossEntry.status,'lost');
  assert.equal(lossEntry.custodian,'vendor-a');
  // 无关站点不能确认遗失
  assert.throws(()=>h.send('report-transfer-loss',{transferId:'trip',revision:3,
    stationId:'vendor-b',cupIds:['cup-x'],reason:'无依据'},13,other),{code:'forbidden'});
  // 收尾工作台必须看得到仍未定位的杯
  const desk=closingDesk(state,chief,'market');
  assert.ok(desk.physical.unlocated.some(x=>x.cupId==='cup-c'&&x.state==='lost'));
  // 后来在同车后箱找到：主管按实物在洗消站核为脏杯，不重复入库、不倒写原签收
  const before=JSON.stringify(state.transfers.trip.entries);
  const rev=state.cups['cup-c'].revision;
  h.send('relocate-inventory',{cupId:'cup-c',stationId:'wash-a',revision:rev,
    reason:'同车后箱找回，按实际脏杯处理',verifiedCycles:0,condition:'dirty'},30,chief);
  state=h.store.snapshot();
  assert.equal(state.cups['cup-c'].status,'dirty');
  assert.equal(state.cups['cup-c'].stationId,'wash-a');
  assert.equal(state.cups['cup-c'].revision,rev+1);
  assert.equal(state.cups['cup-c'].recoveries?.length,1);
  // 原调拨台账保持遗失结案，没有被倒写
  assert.equal(JSON.stringify(state.transfers.trip.entries),before);
  // 找回后未定位清单不再含该杯
  assert.ok(!closingDesk(state,chief,'market').physical.unlocated.some(x=>x.cupId==='cup-c'));
  // 时间线保留遗失与找回两件事
  const kinds=cupTimeline(state,chief,'cup-c',0,100).entries.map(x=>x.kind);
  assert.deepEqual(kinds,['dispatch','loss','recover']);
  assert.equal(reconcile(state,chief,'market').consistent,true);
});

test('重复上报原签收只取得原回执',t=>{
  const h=setup();
  t.after(()=>h.store.close());
  load(h);
  const payload={transferId:'trip',revision:1,accepted:['cup-a'],
    rejected:[{cupId:'cup-c',reason:'少件'}],
    damaged:[{cupId:'cup-b',reason:'破裂'}]};
  const first=h.send('receive-transfer',payload,12,wash,'once');
  const again=h.send('receive-transfer',payload,12,wash,'once');
  assert.deepEqual(again,first);
  // 同单号不同内容被拒绝
  assert.throws(()=>h.send('receive-transfer',
    {...payload,accepted:['cup-a','cup-x']},12,wash,'once'),{code:'command_reused'});
  const state=h.store.snapshot();
  const accepted=state.transfers.trip.entries.filter((x:{status:string})=>x.status==='accepted');
  assert.equal(accepted.length,1);
});

test('主管调拨明细与站点列表反映逐杯状态，待核实件始终可见',t=>{
  const h=setup();
  t.after(()=>h.store.close());
  load(h);
  h.send('receive-transfer',{transferId:'trip',revision:1,accepted:['cup-a'],
    damaged:[{cupId:'cup-b',reason:'裂'}]},12,wash);
  const state=h.store.snapshot();
  const list=transferList(state,wash,'wash-a',true)[0];
  assert.equal(list.pendingCount,3);
  assert.deepEqual(list.accepted,['cup-a']);
  assert.deepEqual(list.damaged,['cup-b']);
  const detail=transferDetail(state,chief,'trip');
  const pendingX=detail.entries.find(x=>x.cupId==='cup-x')!;
  assert.equal(pendingX.status,'pending');
  assert.equal(pendingX.custodian,'vendor-a');
  // 待核实（未交接）杯出现在收尾清单
  const unlocated=closingDesk(state,chief,'market').physical.unlocated.map(x=>x.cupId);
  assert.deepEqual(unlocated.sort(),['cup-c','cup-x','cup-y']);
});

test('主管调拨明细走 HTTP 鉴权，站点经办人只能看本站列表',async t=>{
  const h=setup();
  const admin='a'.repeat(33);
  const washer='w'.repeat(33);
  const app=serverHttp({service:h.service,clock:()=>20,onError:()=>{},
    accounts:new Accounts([{key:admin,actor:chief},{key:washer,actor:wash}])});
  const port=await new Promise<number>((resolve,reject)=>{
    app.once('error',reject);
    app.listen(0,'127.0.0.1',()=>resolve((app.address() as AddressInfo).port));
  });
  t.after(async()=>{
    await new Promise<void>((resolve,reject)=>app.close(error=>error?reject(error):resolve()));
    h.store.close();
  });
  const url='http://127.0.0.1:'+port;
  const head=(key:string)=>({Authorization:'Bearer '+key,'Content-Type':'application/json'});
  const post=(key:string,body:unknown)=>
    fetch(url+'/v1/commands',{method:'POST',headers:head(key),body:JSON.stringify(body)});
  await post(admin,{id:'http-t1',action:'start-transfer',
    data:{transferId:'trip',source:'vendor-a',target:'wash-a',cupIds:['cup-a','cup-b']}});
  await post(washer,{id:'http-t2',action:'receive-transfer',
    data:{transferId:'trip',revision:1,accepted:['cup-a'],
      damaged:[{cupId:'cup-b',reason:'运输破裂'}]}});
  const forbidden=await fetch(url+'/v1/transfers/trip/detail',{headers:head(washer)});
  assert.equal(forbidden.status,403);
  const detail=await (await fetch(url+'/v1/transfers/trip/detail',{headers:head(admin)})).json();
  assert.deepEqual(detail.entries.map((x:{cupId:string})=>x.cupId).sort(),['cup-a','cup-b']);
  assert.equal(detail.entries.find((x:{cupId:string})=>x.cupId==='cup-b').status,'damaged');
  assert.ok(detail.entries.find((x:{cupId:string})=>x.cupId==='cup-b').incidentId);
});

import { result } from '../core/model.js';
import type { Command, Cup, State, Transfer, TransferEntry } from '../core/model.js';
import { manager, station } from '../core/access.js';
import { check, found, id, ids, number, object, only, string, unused, version, choice } from '../core/validate.js';
import { planFor } from './catalogue.js';
import { reportIncident } from '../fulfillment/washing.js';

export function registerCups(state: State, cmd: Command) {
  manager(cmd.actor);
  const data=cmd.data;
  only(data,['stationId','kind','cupIds']);
  const at=station(state,cmd.actor,id(data.stationId,'站点'));
  const market=found(state.markets,at.marketId,'市集');
  check(market.status!=='closed','market_closed','市集已关闭');
  const kind=id(data.kind,'杯型');
  planFor(state,at.marketId,kind);
  const cupIds=ids(data.cupIds,'杯具编号');
  for (const cupId of cupIds) {
    unused(state.cups,cupId,'杯具');
    state.cups[cupId]={
      id:cupId,marketId:at.marketId,kind,status:'clean',stationId:at.id,revision:1,cycles:0
    };
  }
  return result(at.id,{registered:cupIds});
}

export function availableCup(state: State, cupId: string, stationId: string) {
  const cup=found(state.cups,cupId,'杯具');
  check(cup.stationId===stationId && !cup.transferId && cup.status==='clean',
    'cup_unavailable','发放需要在本站、干净且未调拨的杯具');
  return cup;
}

export function advance(cup: Cup, status: Cup['status']): void {
  cup.status=status;
  cup.revision+=1;
}

/** 兼容旧快照：没有逐杯台账时按发出清单补建，未交接杯默认由发出站保管。 */
export function entriesOf(transfer: Transfer): TransferEntry[] {
  if(transfer.entries) return transfer.entries;
  const legacyStatus: TransferEntry['status']=
    transfer.status==='pending'?'pending':transfer.status==='cancelled'?'cancelled':'accepted';
  transfer.entries=transfer.items.map(cupId=>({
    cupId,
    status:legacyStatus,
    custodian:legacyStatus==='accepted'?transfer.target:transfer.source
  }));
  return transfer.entries;
}

/** 加载旧状态时一次性补齐所有调拨台账，避免惰性补建与"已结案"混淆。 */
export function migrateTransfers(state: State): void {
  for(const transfer of Object.values(state.transfers)) {
    entriesOf(transfer);
  }
}

export function pendingEntry(transfer: Transfer, cupId: string): TransferEntry {
  const entry=entriesOf(transfer).find(x=>x.cupId===cupId);
  check(entry,'transfer_mismatch','杯具不在本调拨清单',404);
  check(entry.status==='pending','item_decided','该杯具已完成交接，不能再改');
  return entry;
}

function completeIfSettled(transfer: Transfer, at: number): void {
  const entries=entriesOf(transfer);
  if(entries.every(x=>x.status!=='pending')) {
    transfer.status='received';
    transfer.completedAt=at;
  }
  transfer.revision+=1;
}

/** 转送后：本单每件都已有结论（含转送）即结案，在途责任由后继调拨承接。 */
function settleAfterForward(transfer: Transfer, at: number): void {
  const entries=entriesOf(transfer);
  if(!entries.some(x=>x.status==='pending')) {
    transfer.status='received';
    transfer.completedAt=at;
  }
  transfer.revision+=1;
}

function dispatchable(cup: Cup, transferId: string): void {
  check(!cup.transferId && (cup.status==='clean' || cup.status==='dirty'),
    'transfer_unavailable','杯具不能参与调拨');
  cup.transferId=transferId;
  cup.revision+=1;
}

export function startTransfer(state: State, cmd: Command) {
  const data=cmd.data;
  only(data,['transferId','source','target','cupIds']);
  const source=station(state,cmd.actor,id(data.source,'出站'));
  const target=found(state.stations,id(data.target,'入站'),'入站');
  check(target.active && source.marketId===target.marketId && source.id!==target.id,
    'invalid_destination','入站须为同市集另一有效站点');
  check(found(state.markets,source.marketId,'市集').status!=='closed','market_closed','市集已关闭');
  const transferId=id(data.transferId,'调拨');
  unused(state.transfers,transferId,'调拨');
  const cupIds=ids(data.cupIds,'调拨杯具');
  for (const cupId of cupIds) {
    const cup=found(state.cups,cupId,'杯具');
    check(cup.stationId===source.id,'transfer_unavailable','杯具不能参与调拨');
    check(cup.status!=='dirty' || target.kind==='wash' || target.kind==='return',
      'dirty_for_vendor','脏杯不可送到经营柜台');
    dispatchable(cup,transferId);
  }
  const value: Transfer={
    id:transferId,marketId:source.marketId,source:source.id,target:target.id,
    items:cupIds,entries:cupIds.map(cupId=>({cupId,status:'pending' as const,custodian:source.id})),
    status:'pending' as const,createdAt:cmd.at,revision:1
  };
  state.transfers[transferId]=value;
  return result(transferId,value);
}

function openTransfer(state: State, cmd: Command) {
  const transfer=found(state.transfers,id(cmd.data.transferId,'调拨'),'调拨');
  version(cmd.data.revision,transfer.revision);
  check(transfer.status==='pending','transfer_completed','调拨已经结束');
  return transfer;
}

function legacyReceive(transfer: Transfer, cmd: Command) {
  const received=ids(cmd.data.cupIds,'实收编号');
  check(received.length===transfer.items.length &&
    received.every(x=>transfer.items.includes(x)),'transfer_mismatch','实收清单与发出清单不同');
  return received;
}

export function receiveTransfer(state: State, cmd: Command) {
  only(cmd.data,['transferId','revision','cupIds','accepted','rejected','damaged']);
  const transfer=openTransfer(state,cmd);
  station(state,cmd.actor,transfer.target);

  // 兼容旧的整单签收参数：cupIds 且与发出清单完全吻合时按全部签收处理。
  if(cmd.data.accepted===undefined && cmd.data.rejected===undefined && cmd.data.damaged===undefined) {
    for(const cupId of legacyReceive(transfer,cmd)) {
      const entry=pendingEntry(transfer,cupId);
      settleAccepted(state,transfer,entry,cmd.at);
    }
    completeIfSettled(transfer,cmd.at);
    return result(transfer.id,transfer);
  }

  const accepted=cmd.data.accepted===undefined?[]:ids(cmd.data.accepted,'签收编号');
  const rejected=parseNotes(cmd.data.rejected,'拒收');
  const damaged=parseNotes(cmd.data.damaged,'破损');
  const touched=[...accepted,...rejected.map(x=>x.cupId),...damaged.map(x=>x.cupId)];
  check(touched.length>0,'invalid_list','本次没有可确认的杯具',400);
  check(new Set(touched).size===touched.length,'duplicate_item','同一杯具在本次确认中重复出现');
  check(touched.every(cupId=>transfer.items.includes(cupId)),'transfer_mismatch','杯具不在本调拨清单');

  for(const cupId of accepted) {
    settleAccepted(state,transfer,pendingEntry(transfer,cupId),cmd.at);
  }
  for(const row of rejected) {
    const entry=pendingEntry(transfer,row.cupId);
    const cup=found(state.cups,row.cupId,'杯具');
    check(cup.transferId===transfer.id && cup.stationId===transfer.source,
      'stock_mismatch','杯具与当前调拨不一致',500);
    entry.status='rejected';
    entry.custodian=transfer.source;
    entry.at=cmd.at;
    entry.reason=row.reason;
    delete cup.transferId;
    cup.revision+=1;
  }
  for(const row of damaged) {
    const entry=pendingEntry(transfer,row.cupId);
    const cup=found(state.cups,row.cupId,'杯具');
    check(cup.transferId===transfer.id && cup.stationId===transfer.source,
      'stock_mismatch','杯具与当前调拨不一致',500);
    const incidentId=cmd.id+'-'+row.cupId;
    // 破损件随实物到站，先完成交接再进入隔离。
    cup.stationId=transfer.target;
    delete cup.transferId;
    cup.revision+=1;
    reportIncident(state,cup.id,transfer.target,incidentId,row.reason,cmd.at);
    entry.status='damaged';
    entry.custodian=transfer.target;
    entry.at=cmd.at;
    entry.reason=row.reason;
    entry.incidentId=incidentId;
  }
  completeIfSettled(transfer,cmd.at);
  return result(transfer.id,transfer);
}

function settleAccepted(state: State, transfer: Transfer, entry: TransferEntry, at: number): void {
  const cup=found(state.cups,entry.cupId,'杯具');
  check(cup.transferId===transfer.id && cup.stationId===transfer.source,
    'stock_mismatch','杯具与当前调拨不一致',500);
  cup.stationId=transfer.target;
  delete cup.transferId;
  cup.revision+=1;
  entry.status='accepted';
  entry.custodian=transfer.target;
  entry.at=at;
}

function parseNotes(value: unknown, label: string): Array<{cupId:string;reason:string}> {
  if(value===undefined) return [];
  check(Array.isArray(value),'invalid_list',label+'清单无效',400);
  if(value.length===0) return [];
  const rows=value.map((raw)=>{
    const row=object(raw);
    only(row,['cupId','reason']);
    return {cupId:id(row.cupId,'杯具'),reason:string(row.reason,label+'原因')};
  });
  check(new Set(rows.map(x=>x.cupId)).size===rows.length,'duplicate_item',label+'含重复杯具');
  return rows;
}

export function cancelTransfer(state: State, cmd: Command) {
  only(cmd.data,['transferId','revision','reason']);
  const transfer=openTransfer(state,cmd);
  station(state,cmd.actor,transfer.source);
  const reason=string(cmd.data.reason,'撤销理由');
  const entries=entriesOf(transfer);
  // 已经分段确认过的调拨不能整单回退，逐杯处理，避免把已交接杯归错地方。
  check(entries.every(x=>x.status==='pending'),'transfer_partial','调拨已有分段确认，不能整单撤销');
  for (const entry of entries) {
    const cup=found(state.cups,entry.cupId,'杯具');
    check(cup.transferId===transfer.id,'stock_mismatch','杯具调拨关联失效',500);
    entry.status='cancelled';
    entry.custodian=transfer.source;
    entry.at=cmd.at;
    entry.reason=reason;
    delete cup.transferId;
    cup.revision+=1;
  }
  transfer.status='cancelled';
  transfer.completedAt=cmd.at;
  transfer.revision+=1;
  return result(transfer.id,{transfer,reason});
}

/** 实际保管方把仍未交接的杯继续转送给另一个站，仅可处理 pending 的杯。 */
export function forwardTransfer(state: State, cmd: Command) {
  const data=cmd.data;
  only(data,['transferId','revision','nextTransferId','target','cupIds']);
  const transfer=openTransfer(state,cmd);
  const source=station(state,cmd.actor,transfer.source);
  const target=found(state.stations,id(data.target,'转送站'),'转送站');
  check(target.active && target.marketId===transfer.marketId &&
    target.id!==transfer.source && target.id!==transfer.target,
    'invalid_destination','转送站须为同市集另一有效站点');
  check(found(state.markets,transfer.marketId,'市集').status!=='closed','market_closed','市集已关闭');
  const nextTransferId=id(data.nextTransferId,'继续调拨');
  unused(state.transfers,nextTransferId,'调拨');
  const cupIds=ids(data.cupIds,'转送杯具');
  const nextEntries: TransferEntry[]=[];
  for(const cupId of cupIds) {
    const entry=pendingEntry(transfer,cupId);
    const cup=found(state.cups,cupId,'杯具');
    check(cup.transferId===transfer.id && cup.stationId===transfer.source,
      'stock_mismatch','杯具与当前调拨不一致',500);
    check(cup.status!=='dirty' || target.kind==='wash' || target.kind==='return',
      'dirty_for_vendor','脏杯不可送到经营柜台');
    entry.status='forwarded';
    entry.custodian=transfer.source;
    entry.at=cmd.at;
    entry.nextTransferId=nextTransferId;
    cup.transferId=nextTransferId;
    cup.revision+=1;
    nextEntries.push({cupId,status:'pending',custodian:transfer.source});
  }
  state.transfers[nextTransferId]={
    id:nextTransferId,marketId:transfer.marketId,source:source.id,target:target.id,
    items:cupIds,entries:nextEntries,status:'pending',createdAt:cmd.at,revision:1,
    originTransferId:transfer.id
  };
  settleAfterForward(transfer,cmd.at);
  return result(nextTransferId,state.transfers[nextTransferId]);
}

/** 经站点确认在途杯具遗失：关闭对应在途责任，杯具转为待核实之外的遗失结案状态。 */
export function reportTransferLoss(state: State, cmd: Command) {
  const data=cmd.data;
  only(data,['transferId','revision','cupIds','stationId','reason']);
  const transfer=openTransfer(state,cmd);
  const at=station(state,cmd.actor,id(data.stationId,'确认站'));
  check(at.marketId===transfer.marketId &&
    (at.id===transfer.source || at.id===transfer.target),
    'forbidden','只有本调拨的发出站或接收站可确认遗失',403);
  const reason=string(data.reason,'遗失依据');
  const cupIds=ids(data.cupIds,'遗失杯具');
  for(const cupId of cupIds) {
    const entry=pendingEntry(transfer,cupId);
    const cup=found(state.cups,cupId,'杯具');
    check(cup.transferId===transfer.id,'stock_mismatch','杯具与当前调拨不一致',500);
    entry.status='lost';
    entry.custodian=transfer.source;
    entry.at=cmd.at;
    entry.reason=reason;
    delete cup.transferId;
    cup.status='lost';
    cup.revision+=1;
  }
  completeIfSettled(transfer,cmd.at);
  return result(transfer.id,transfer);
}

export function relocateInventory(state: State, cmd: Command) {
  manager(cmd.actor);
  const data=cmd.data;
  only(data,['cupId','stationId','revision','reason','verifiedCycles','condition']);
  const cup=found(state.cups,id(data.cupId,'杯具'),'杯具');
  const at=station(state,cmd.actor,id(data.stationId,'实物所在地'));
  version(data.revision,cup.revision);
  const verified=number(data.verifiedCycles,'核实循环数');
  check(verified===cup.cycles,'cycle_mismatch','循环数与已有洗涤记录不同');
  const reason=string(data.reason,'更正原因');
  const from=cup.stationId;

  if(cup.status==='lost') {
    // 后来在同车后箱找到的失杯：按当时实物状态恢复，不倒写任何已签收清单，也不重复入库。
    check(at.marketId===cup.marketId && !cup.transferId,
      'correction_unavailable','失杯恢复的位置无效');
    const condition=choice(data.condition??'clean','实物状态',['clean','dirty']);
    check(at.kind!=='vendor' || condition==='clean','dirty_for_vendor','脏杯不得核入经营柜台');
    cup.stationId=at.id;
    cup.status=condition;
    cup.revision+=1;
    (cup.recoveries??=[]).push({stationId:at.id,at:cmd.at,reason});
    return result(cup.id,{cup,from,reason,recovered:true});
  }

  check(at.marketId===cup.marketId && !cup.transferId &&
    (cup.status==='clean' || cup.status==='dirty'),
    'correction_unavailable','只允许更正在库且无调拨的杯具位置');
  check(at.kind!=='vendor' || cup.status==='clean','dirty_for_vendor','脏杯不得核入经营柜台');
  cup.stationId=at.id;
  cup.revision+=1;
  return result(cup.id,{cup,from,reason});
}

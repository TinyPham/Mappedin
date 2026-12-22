import { GROUND_FLOOR_ID } from '../config/selectableFloors.js';
import {findTerminalDoor} from './terminalAccessDoors.js';
import arrivalBuses from '../config/arrivalBusGates.json' with {type:'json'};
import {flightGateTargetIds} from './groundFloorGateRoles.js';

// These are procedural *descriptions*, not routes through protected checkpoints.
// Passenger topology/one-way controls must be verified before routing between them.
function step(key, label, {floorCode=null, mappedinId=null, control=false, isDepartureMappedObject=false}={}) {
  return Object.freeze({key,label,floorCode,mappedinId,control,isDepartureMappedObject,
    routingAllowed:false});
}

function doorStep(key, door) {
  return step(key, `Cửa ${door.code}`, {floorCode:door.floorCode,mappedinId:door.mappedinId});
}

function requireDoor(code, kind, errorCode) {
  const door = findTerminalDoor(code);
  if (!door || door.kind !== kind) throw new Error(errorCode);
  return door;
}

const displayFloor = id => ({
  [GROUND_FLOOR_ID]:'GF', m_41a38d6d0411d397:'1F',
  m_1523f7dcde647c40:'3F',m_d4b5674c0b15e099:'2F',
})[id] || null;

function gateStep(flight, config, arrival) {
  const gateNo = Number(arrival ? (flight.AGATE ?? flight.Gate) : (flight.DGATE ?? flight.Gate));
  const gate = config?.gates?.find(item=>item.gateNo===gateNo);
  if(arrival&&displayFloor(gate?.floorId)==='GF'){
    const ids=flightGateTargetIds({flight,gates:config.gates,busAreas:arrivalBuses.areas});
    const area=arrivalBuses.areas.find(a=>a.spaceIds.includes(ids[0]));
    return step('arrival-gate',area?.translations?.vn?.name||'Gate đến chưa xác định',{
      floorCode:'GF',mappedinId:ids[0]||null
    });
  }
  // The live flight mapping points to the departure gate object, even for arrivals.
  const actualMappedId = flight.Gate_MappedinID && gate?.mappedinId === flight.Gate_MappedinID
    ? flight.Gate_MappedinID : null;
  return step(arrival?'arrival-gate':'gate', `${arrival?'Gate đến':'Gate đi'} ${Number.isInteger(gateNo)&&gateNo>0?gateNo:'chưa phân'}`, {
    // Arrival passengers access the terminal through the arrivals corridor.
    // The observed map object represents the departure gate, whose floor is
    // not evidence of the aircraft-to-terminal arrival access floor.
    floorCode: arrival ? null : displayFloor(gate?.floorId), mappedinId:actualMappedId,
    isDepartureMappedObject:arrival && !!actualMappedId,
  });
}

/**
 * Build a read-only T1 journey preview from simulated flight and observed map IDs.
 * @param {{
 *   flight?: (import('./groundFloorGateRoles.js').GateFlight & {
 *     Gate?: number|null, DGATE?: number|null, AGATE?: number|null, Belt?: number|null,
 *     CheckInIsland?: string|null, CheckInCounterSpec?: string|null,
 *     PrimaryCheckIn_MappedinID?: string|null, Belt_MappedinID?: string|null
 *   })|null,
 *   entranceCode?: string, exitCode?: string, groundAccessCode?: string|null,
 *   arrivalAccessMode?: string,
 *   config?: {gates?: readonly import('./groundFloorGateRoles.js').NumberedGate[]}
 * }} [options]
 */
export function buildFlightPassengerItinerary({flight, entranceCode='D1', exitCode='EXIT A', groundAccessCode=null,
  arrivalAccessMode='unspecified', config={}}={}) {
  if (!flight || !['D','A'].includes(flight.ArrDep)) throw new Error('UNKNOWN_DIRECTION');
  if(flight.ArrDep==='A'&&arrivalAccessMode==='airbridge'){
    const gate=config.gates?.find(g=>g.mappedinId===flight.Gate_MappedinID);
    if(displayFloor(gate?.floorId)==='GF')throw new Error('ARRIVAL_GROUND_GATE_REQUIRES_BUS');
  }
  if (!['domestic','international'].includes(flight.TrafficClass)) throw new Error('UNKNOWN_TRAFFIC');
  if (flight.ArrDep==='A' ? !['unspecified','airbridge','remote-bus'].includes(arrivalAccessMode)
    : arrivalAccessMode!=='unspecified') throw new Error('UNKNOWN_ARRIVAL_ACCESS');
  const international=flight.TrafficClass==='international';
  let steps;
  const advisories=[];
  if (flight.ArrDep==='D') {
    const entrance=requireDoor(entranceCode,'terminal-access','INVALID_ENTRANCE');
    const counterLabel=flight.CheckInIsland && flight.CheckInCounterSpec
      ? `Check-in đảo ${flight.CheckInIsland}, quầy ${flight.CheckInCounterSpec}`:'Quầy check-in chưa phân';
    steps=[doorStep('entrance',entrance)];
    if(entrance.floorCode!=='3F') steps.push(step('reach-checkin-floor','Lên tầng 3F bằng thang máy / thang cuốn / thang bộ',{floorCode:'3F'}));
    steps.push(step('checkin',counterLabel,{floorCode:'3F',mappedinId:flight.PrimaryCheckIn_MappedinID||null}),
      step('boarding-validation','Kiểm tra thẻ lên tàu bay (ABAAG / kiểm tra thủ công)',{floorCode:'3F',control:true}));
    if(international) steps.push(step('emigration','Xuất cảnh',{floorCode:'3F',control:true}));
    steps.push(step(international?'international-security-customs':'domestic-security',
      international?'Soi chiếu ANHK / Hải quan':'Soi chiếu an ninh hàng không',{floorCode:'3F',control:true}),
      step('departure-lounge',international?'Phòng chờ quốc tế':'Phòng chờ nội địa',{floorCode:'2F'}));
    const gate=gateStep(flight,config,false);
    if (gate.floorCode && gate.floorCode!=='2F') {
      steps.push(step('reach-gate-floor',gate.floorCode==='GF'
        ? 'Từ phòng chờ tầng 2F xuống tầng trệt (GF) tới cửa khởi hành xe bus'
        : `Từ phòng chờ tầng 2F di chuyển đến tầng ${gate.floorCode} để ra gate`,{floorCode:gate.floorCode}));
    }
    steps.push(gate);
    advisories.push('Khi hành lý ký gửi bị yêu cầu kiểm tra lại tại quầy/đảo check-in, nhân viên hướng dẫn tới phòng kiểm tra lại phía sau đảo ở tầng 3F rồi quay lại điểm kiểm tra thẻ lên tàu bay.');
    advisories.push(`Nếu hành lý ký gửi bị yêu cầu kiểm tra lại trong phòng chờ, thực hiện tại phòng đối chiếu hành lý tầng 2F với nhân viên hướng dẫn rồi quay lại phòng chờ.`);
    advisories.push('Trường hợp soi chiếu ANHK / Hải quan yêu cầu kiểm tra trực quan, tuân thủ hướng dẫn của nhân viên và quay lại điểm kiểm soát tương ứng.');
  } else {
    const exit=requireDoor(exitCode,'arrival-public-exit','INVALID_EXIT');
    const ground=groundAccessCode==null?null:findTerminalDoor(groundAccessCode);
    if(groundAccessCode!=null && (!ground || !['terminal-access','parking-connection'].includes(ground.kind))) throw new Error('INVALID_GROUND_ACCESS');
    steps=[gateStep(flight,config,true)];
    if (arrivalAccessMode==='airbridge') steps.push(step('arrival-access',
      'Qua cầu ống lồng vào nhà ga tại tầng 1F',{floorCode:'1F'}));
    else if (arrivalAccessMode==='remote-bus') steps.push(
      step('arrival-access','Xe bus từ vị trí đỗ xa đưa đến cửa đến tầng trệt (GF)',{floorCode:'GF'}),
      step('reach-arrival-floor','Từ tầng trệt (GF) lên tầng 1F qua thang máy / thang cuốn / thang bộ',{floorCode:'1F'}));
    else advisories.push('Chưa xác định tàu bay cập cầu ống lồng (vào tầng 1F) hay đỗ xa (xe bus vào tầng trệt GF); cần chọn phương thức mô phỏng phù hợp.');
    steps.push(step('arrival-corridor',
      international?'Hành lang đến quốc tế (xe bus tại GF nếu đỗ xa)':'Hành lang đến nội địa (xe bus tại GF nếu đỗ xa)',{floorCode:'1F'}));
    if(international) steps.push(step('health','Kiểm dịch y tế',{floorCode:'1F',control:true}),
      step('immigration','Nhập cảnh',{floorCode:'1F',control:true}));
    steps.push(step('baggage',`Nhận hành lý tại băng chuyền ${flight.Belt||'chưa phân'}`,{
      floorCode:'1F',mappedinId:flight.Belt_MappedinID||null}));
    if(international) steps.push(step('arrival-customs','Kiểm tra Hải quan',{floorCode:'1F',control:true}));
    steps.push(doorStep('exit',exit));
    if(ground){
      if(ground.floorCode==='GF') steps.push(step('reach-pickup-floor','Xuống tầng trệt qua thang máy / thang cuốn / thang bộ',{floorCode:'GF'}));
      steps.push(doorStep('ground-access',ground));
    }
    advisories.push('Nếu hành lý bất thường, liên hệ quầy Lost & Found trong khu nhận hành lý tầng 1F.');
    advisories.push('Vị trí gate đến trên bản đồ hiện tham chiếu đối tượng gate đi; chưa xác minh cửa đến, hướng đi và lối qua các khu vực kiểm soát.');
  }
  return Object.freeze({status:'preview',verifiedRealRoute:false,trafficClass:flight.TrafficClass,
    journeyKind:flight.ArrDep==='D'?'departure':'arrival',
    disclaimer:'Mô phỏng trình tự nghiệp vụ theo dự thảo T1; chưa xác minh checkpoint, hướng di chuyển và tuyến Mappedin.',
    steps:Object.freeze(steps),advisories:Object.freeze(advisories)});
}


import {applyBookingOutcome, BookingError, expireBookingIntent, type BookingIntent} from './booking';
import {id, object, invalid} from './model';

export type FixtureOutcome = {eventId:string;scenario:'timeout'|'confirmed'|'failed'|'cancelled';observedAt:number};

export function parseFixtureOutcome(raw:unknown):FixtureOutcome {
    const body=object(raw,['eventId','scenario','observedAt']);
    if(!['timeout','confirmed','failed','cancelled'].includes(body.scenario)) invalid('Kết quả mô phỏng không hợp lệ.');
    if(!Number.isSafeInteger(body.observedAt)||body.observedAt<0||body.observedAt>8640000000000000) invalid('Thời điểm quan sát không hợp lệ.');
    return {eventId:id(body.eventId),scenario:body.scenario,observedAt:body.observedAt};
}

export function applyFixtureOutcome(intent:BookingIntent,event:FixtureOutcome,now:number):BookingIntent {
    if(!intent.fixture) throw new BookingError('BOOKING_FIXTURE_REQUIRED','Chỉ mô phỏng yêu cầu tạo từ liên kết thử nghiệm .test.');
    if(event.observedAt>now) throw new BookingError('INVALID_BOOKING','Thời điểm quan sát không được ở tương lai.');
    if(event.scenario==='timeout') return expireBookingIntent(intent,now);
    const reference=`fixture-${intent.id}`;
    return applyBookingOutcome(intent,intent.scope,{intentId:intent.id,eventId:event.eventId,status:event.scenario,
        observedAt:event.observedAt,...(event.scenario!=='failed'&&{reference})},now);
}

export function bookingPublicView(intent:BookingIntent) {
    return {id:intent.id,serviceId:intent.serviceId,actionKey:intent.actionKey,status:intent.status,
        expiresAt:new Date(intent.expiresAt).toISOString(),handoffAt:intent.handoffAt===undefined?null:new Date(intent.handoffAt).toISOString()};
}

export function bookingAdminView(intent:BookingIntent) {
    return {...bookingPublicView(intent),channel:intent.scope.channel,fixture:intent.fixture===true,
        createdAt:new Date(intent.createdAt).toISOString(),updatedAt:new Date(intent.updatedAt).toISOString()};
}

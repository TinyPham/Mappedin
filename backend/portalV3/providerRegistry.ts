import {invalid,object,text,conflict,id,integer,snapshotDigest,type Revision} from './model';
import {validateAvailabilityEvent,type AvailabilityEvent} from './availability';
import type {Service} from './services';

export type ProviderProfile={key:string;name:string;transport:'fixture'|'rest'|'webhook'|'rabbitmq';secretRef:string|null;active:boolean};

export function validateProviderProfile(raw:unknown):ProviderProfile {
    const input=object(raw,['key','name','transport','secretRef','active']);
    const key=text(input.key,160),name=text(input.name,160);
    if(!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(key)) invalid('Mã nguồn kết nối không hợp lệ.');
    const transport=input.transport;
    if(transport!=='fixture'&&transport!=='rest'&&transport!=='webhook'&&transport!=='rabbitmq') invalid('Giao thức không được hỗ trợ.');
    if(typeof input.active!=='boolean') invalid('Trạng thái nguồn không hợp lệ.');
    let secretRef:string|null=null;
    if(transport==='fixture') {
        if(input.secretRef!==null) invalid('Nguồn giả lập không cần tham chiếu bí mật.');
    } else {
        secretRef=text(input.secretRef,200);
        if(!/^[a-zA-Z0-9][a-zA-Z0-9_./-]*$/.test(secretRef)||secretRef.includes('..')) invalid('Tham chiếu bí mật không hợp lệ.');
    }
    return {key,name,transport,secretRef,active:input.active};
}
export type ProviderService = Revision<Service>;
export type ProviderObservation = {kind:AvailabilityEvent['kind'];observedAt:string};

export function providerCapabilities(profile:ProviderProfile) {
    return {fixtureIngest:profile.active&&profile.transport==='fixture',configuredTransport:profile.transport,
        liveConnected:false,availabilityKinds:['parking','hotel'] as const};
}

export function resolveProviderMapping(drafts:ProviderService[],providerKey:string,kind:string,externalCode:string) {
    const matches=drafts.filter(row=>row.value.active&&row.value.kind===kind).flatMap(service=>
        service.value.resources.filter(resource=>resource.externalRef?.providerKey===providerKey&&
            resource.externalRef.code===externalCode).map(resource=>({serviceId:service.id,resourceKey:resource.key,
                mappingHash:snapshotDigest(resource.externalRef)})));
    if(matches.length!==1) conflict(matches.length?'AMBIGUOUS_MAPPING':'AVAILABILITY_MAPPING_REQUIRED',
        matches.length?'Mã nguồn trùng nhiều tài nguyên.':'Chưa gán mã nguồn cho tài nguyên.');
    return matches[0];
}

export function normalizeFixture(profile:ProviderProfile,raw:unknown,drafts:ProviderService[],clock:Date):AvailabilityEvent {
    if(!providerCapabilities(profile).fixtureIngest) conflict('FIXTURE_PROVIDER_REQUIRED','Cần nguồn giả lập đang hoạt động.');
    const body=object(raw,['schemaVersion','eventId','resourceId','sequence','observedAt','kind','data']);
    integer(body.schemaVersion,1,1);
    if(body.kind!=='parking'&&body.kind!=='hotel') invalid('Loại dữ liệu không hỗ trợ.');
    const mapping=resolveProviderMapping(drafts,profile.key,body.kind,text(body.resourceId,160));
    const event=validateAvailabilityEvent({providerId:profile.key,eventId:body.eventId,serviceId:id(mapping.serviceId),
        resourceKey:mapping.resourceKey,sequence:body.sequence,observedAt:body.observedAt,kind:body.kind,data:body.data});
    if(Date.parse(event.observedAt)>clock.getTime()+30000) invalid('Thời điểm quan sát đi trước đồng hồ quá 30 giây.');
    return event;
}

export function fixtureHealth(profile:ProviderProfile,observations:ProviderObservation[],now:number) {
    if(!profile.active) return 'disabled';
    if(profile.transport!=='fixture') return 'unconnected';
    if(!observations.length) return 'unknown';
    const ages=observations.map(event=>now-Date.parse(event.observedAt));
    if(ages.some(age=>!Number.isFinite(age)||age<0)) return 'unknown';
    return observations.some((event,index)=>ages[index]>(event.kind==='parking'?120000:900000))?'stale':'fresh';
}

export function snapshotCoverage(drafts:ProviderService[],providerKey:string,observed:(AvailabilityEvent&{externalCode:string})[]) {
    return drafts.filter(row=>row.value.active&&['parking','hotel'].includes(row.value.kind)).flatMap(service=>
        service.value.resources.filter(resource=>resource.externalRef?.providerKey===providerKey&&
            !observed.some(event=>event.providerId===providerKey&&event.serviceId===service.id&&event.resourceKey===resource.key&&
                event.kind===service.value.kind&&event.externalCode===resource.externalRef.code))
            .map(resource=>({serviceId:service.id,resourceKey:resource.key,externalCode:resource.externalRef!.code})));
}


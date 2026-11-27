import {createHash,randomBytes} from 'node:crypto';
import {type PartnerPrincipal,type PartnerScope,type Proposal,type ProposalChange} from './governance';
import {conflict,id,invalid,localized,snapshotDigest,type Localized,type Profile} from './model';
import {validateGallery} from './gallery';
import {validateOpeningSchedule} from './openingHours';
import {validateCampaign} from './commerce';
export type PartnerPayload =
    {kind:'description';value:ReturnType<typeof localized>} |
    {kind:'opening-hours';value:ReturnType<typeof validateOpeningSchedule>} |
    {kind:'gallery';value:ReturnType<typeof validateGallery>} |
    {kind:'campaign';value:ReturnType<typeof validateCampaign>};
export function normalizePartnerPayload(kind:unknown,value:unknown,placeId:string):PartnerPayload {
    try {
        switch(kind) {
            case 'description': return {kind,value:localized(value,20000)};
            case 'opening-hours': return {kind,value:validateOpeningSchedule(value)};
            case 'gallery': return {kind,value:validateGallery(value)};
            case 'campaign': {
                const campaign=validateCampaign(value);
                if(campaign.placeIds.length!==1||id(campaign.placeIds[0])!==placeId) invalid('Ưu đãi phải thuộc địa điểm được chọn.');
                return {kind,value:campaign};
            }
            default: return invalid('Loại đề xuất không hợp lệ.');
        }
    } catch(error) {return invalid((error as Error).message);}
}
export function partnerChange(payload:PartnerPayload):ProposalChange {
    // Governance currently has three discriminants. The immutable payload hash binds the actual kind.
    return {kind:payload.kind==='description'?'gallery':payload.kind,contentHash:snapshotDigest(payload),
        assetIds:payload.kind==='gallery'?[...new Set(payload.value.map(item=>item.assetId))]:
            payload.kind==='campaign'&&payload.value.asset?[payload.value.asset.assetId]:[]};
}
export function scopedPartner(principalId:string,status:PartnerPrincipal['status'],scope:PartnerScope,
    grantedPlaces:string[],ownedPlaces:string[],assetIds:string[]):PartnerPrincipal {
    return {id:principalId,role:'partner-editor',status,grants:[{siteId:scope.siteId,partnerId:scope.partnerId,
        placeIds:grantedPlaces.filter(place=>ownedPlaces.includes(place)),assetIds}]};
}
/** A replacement gallery must never remove existing entries outside the editor's grant. */
export function canReplaceGallery(gallery:unknown,assetIds:readonly string[]):boolean {
    return gallery===undefined||gallery===null||validateGallery(gallery).every(item=>assetIds.includes(item.assetId));
}
export function assertGalleryScope(payload:PartnerPayload,gallery:unknown,assetIds:readonly string[]) {
    if(payload.kind==='gallery'&&!canReplaceGallery(gallery,assetIds))
        conflict('GALLERY_SCOPE_CHANGED','Bộ ảnh hiện tại có tài nguyên ngoài phạm vi cấp quyền. Liên hệ quản trị viên.');
}
type PartnerBase={revision:number;sourceHash:string};
export function partnerBaseVersion({revision,sourceHash}:PartnerBase):string {
    return snapshotDigest({revision,sourceHash});
}
export function assertPartnerBase(current:PartnerBase,expectedRevision:number,expectedVersion:string) {
    if(current.revision!==expectedRevision) conflict('BASE_CHANGED','Bản nháp đã đổi. Hãy tải lại và đối chiếu.');
    if(partnerBaseVersion(current)!==expectedVersion) conflict('SOURCE_CHANGED','Dữ liệu nền đã đổi. Hãy tải lại và đối chiếu.');
}
export function partnerRevisionMode(proposal:Pick<Proposal,'state'|'baseRevision'>,current:PartnerBase) {
    if(!['submitted','changes-requested','approved'].includes(proposal.state)) return null;
    if(current.revision>proposal.baseRevision) return 'rebase';
    if(current.revision===proposal.baseRevision&&proposal.state==='changes-requested') return 'edit';
    return null;
}
export function partnerBaseValue(payload:PartnerPayload,current:{profile:Profile;descriptions:Localized;legacyHours:string|null}) {
    switch(payload.kind) {
        case 'description': return Object.fromEntries(Object.keys(payload.value).map(locale=>[locale,current.descriptions[locale]??null]));
        case 'opening-hours': return {schedule:current.profile.schedule??null,legacyHours:current.legacyHours};
        case 'gallery': return current.profile.gallery??[];
        case 'campaign': return null;
    }
}
export const createTrialToken=()=>randomBytes(32).toString('base64url');
export function tokenDigest(token:unknown):string {
    if(typeof token!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(token)) invalid('Mã truy cập thử nghiệm không hợp lệ.');
    return createHash('sha256').update(token).digest('hex');
}


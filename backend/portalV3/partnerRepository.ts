import {randomUUID} from 'node:crypto';
import type sql from 'mssql';
import {decodeRelease,stagingTransaction} from '../releases/manifestRepository';
import {canAccessPartnerResource,createProposal,transitionProposal,GovernanceError,type PartnerPrincipal,type Proposal,type ProposalCommand} from './governance';
import {conflict,missing,invalid,snapshotDigest,type Profile} from './model';
import {validatePartner} from './commerce';
import {assertGalleryScope,canReplaceGallery,createTrialToken,tokenDigest,scopedPartner,normalizePartnerPayload,partnerChange,
    assertPartnerBase,partnerBaseVersion,partnerBaseValue,partnerRevisionMode,type PartnerPayload} from './partnerPolicy';
import {validateGallery} from './gallery';

type AccessRow={PrincipalId:string;PartnerId:string;Status:'active'|'revoked';ExpiresAt:Date;Revision:number;PlacesJson:string;
    AssetsJson:string;IssuedByStaffId:number|null};
type DraftRow={Revision:number;ValueJson:string};
type ProposalRow={ProposalId:string;PrincipalId:string;PartnerId:string;PlaceId:string;SourceHash:string;Revision:number;StateJson:string;
    PayloadJson:string;BaseJson:string|null;ReviewNote:string|null};
type Staff={id:number;username:string};
const deny=()=>{throw new GovernanceError('FORBIDDEN','Tài khoản không có quyền trong phạm vi này.');};
const lower=(value:string)=>value.toLowerCase();
const accessView=(row:AccessRow)=>({id:lower(row.PrincipalId),partnerId:lower(row.PartnerId),status:row.Status,
    expiresAt:row.ExpiresAt.toISOString(),revision:row.Revision,placeIds:JSON.parse(row.PlacesJson) as string[],assetIds:JSON.parse(row.AssetsJson) as string[]});
const accessColumns='PrincipalId,PartnerId,Status,ExpiresAt,Revision,PlacesJson,AssetsJson,IssuedByStaffId';
const unavailable=(error:unknown)=>['NOT_FOUND','PLACE_INACTIVE'].includes((error as {code?:string}).code);
export function createPartnerRepository({pool,sql:types,site,enabled}:{pool:sql.ConnectionPool;sql:typeof import('mssql');site:string;enabled:()=>boolean}) {
    const tx=<T>(work:(t:sql.Transaction)=>Promise<T>,write=false)=>stagingTransaction(pool,types,enabled(),work,write);
    const scoped=(t:sql.Transaction)=>t.request().input('site',types.NVarChar(50),site);
    const key=(t:sql.Transaction,value:string)=>scoped(t).input('id',types.UniqueIdentifier,value);
    async function draft(t:sql.Transaction,kind:string,value:string) {
        return (await key(t,value).input('kind',types.VarChar(12),kind).query<DraftRow>(
            'SELECT Revision,ValueJson FROM dbo.PortalV3Drafts WHERE SiteId=@site AND Kind=@kind AND EntityId=@id')).recordset[0];
    }
    async function partner(t:sql.Transaction,partnerId:string) {
        const row=await draft(t,'partner',partnerId);
        return row?validatePartner(JSON.parse(row.ValueJson)):null;
    }
    async function principal(t:sql.Transaction,row:AccessRow,now:Date) {
        const owner=await partner(t,row.PartnerId);
        const view=accessView(row);
        return scopedPartner(view.id,row.Status==='active'&&row.ExpiresAt>now&&owner?.active?'active':'revoked',
            {siteId:site,partnerId:view.partnerId},view.placeIds,owner?.placeIds??[],view.assetIds);
    }
    async function authenticate(t:sql.Transaction,token:string,now:Date) {
        const [row]=(await scoped(t).input('hash',types.Char(64),tokenDigest(token)).query<AccessRow>(
            `SELECT ${accessColumns} FROM dbo.PortalV3PartnerAccess WHERE SiteId=@site AND TokenHash=@hash`)).recordset;
        if(!row) return deny();
        const actor=await principal(t,row,now);
        if(actor.status!=='active') return deny();
        return actor;
    }
    async function staffActive(t:sql.Transaction,staffId:number) {
        const [row]=(await t.request().input('staff',types.Int,staffId).query('SELECT Id FROM dbo.AdminUsers WHERE Id=@staff AND Role=N\'admin\' AND IsActive=1 AND MustChangePassword=0')).recordset;
        if(!row) deny();
    }
    async function accessForProposal(t:sql.Transaction,proposal:Proposal) {
        const [row]=(await key(t,proposal.authorId).input('partner',types.UniqueIdentifier,proposal.target.partnerId).query<AccessRow>(
            `SELECT ${accessColumns} FROM dbo.PortalV3PartnerAccess WHERE SiteId=@site AND PrincipalId=@id AND PartnerId=@partner`)).recordset;
        return row;
    }
    async function audit(t:sql.Transaction,kind:string,entity:string,action:string,actor:string,revision:number,before:unknown,after:unknown) {
        await key(t,entity).input('kind',types.VarChar(16),kind).input('action',types.VarChar(20),action).input('actor',types.NVarChar(200),actor)
            .input('revision',types.Int,revision).input('before',types.NVarChar(types.MAX),before===null?null:JSON.stringify(before))
            .input('after',types.NVarChar(types.MAX),JSON.stringify(after)).query(
                'INSERT dbo.PortalV3Audit(SiteId,Kind,EntityId,Action,Actor,Revision,BeforeJson,AfterJson) VALUES(@site,@kind,@id,@action,@actor,@revision,@before,@after)');
    }
    async function legacySnapshot(t:sql.Transaction) {
        const [head]=(await t.request().query(`SELECT r.* FROM dbo.PortalReleaseAssignments a JOIN dbo.PortalReleases r ON r.ReleaseId=a.ActiveReleaseId
            WHERE a.SiteId=N'default' AND a.ChannelId=N'staging'`)).recordset;
        return head?decodeRelease(head).snapshot:null;
    }
    async function placeState(t:sql.Transaction,placeId:string,loadLegacy=()=>legacySnapshot(t)) {
        const current=await draft(t,'place',placeId);
        const source=(await key(t,placeId).query(`SELECT p.PlaceId,p.Lifecycle,a.AreaListID,a.Name,a.VN,a.EN,a.ZH,a.JA,a.KO,i.InformationVI,i.InformationEN,
            i.InformationZH,i.InformationJA,i.InformationKO,i.InformationID,i.OpeningHours,gate.GateNo
            FROM dbo.PortalPlaceRegistry p JOIN dbo.AreaList a ON a.AreaListID=p.LegacyAreaListID
            OUTER APPLY (SELECT TOP(1) g.SourceMappedinID FROM dbo.PortalGeometryBindingVersions g
                JOIN dbo.PortalSourceArtifacts s ON s.SourceArtifactId=g.SourceArtifactId
                WHERE g.PlaceId=p.PlaceId AND g.IsCurrent=1 AND g.ReleaseState=N'published' AND s.IsPublished=1
                  AND s.SourceKey=N'legacy-import:v1' ORDER BY g.VersionNo DESC) g
            OUTER APPLY (SELECT TOP(1) f.GateNo FROM dbo.FlightGateNavigationMap f
                WHERE f.MappedinID=g.SourceMappedinID ORDER BY f.GateNo) gate
            LEFT JOIN dbo.AreaInformation i ON i.AreaListID=a.AreaListID
            WHERE p.PlaceId=@id ORDER BY i.InformationID`)).recordset;
        if(!current&&!source.some(row=>row.Lifecycle==='published')) return missing('Không tìm thấy địa điểm.');
        const published=source.filter(row=>row.Lifecycle==='published');
        const profile:Profile=current?JSON.parse(current.ValueJson):{};
        if(profile.active===false) conflict('PLACE_INACTIVE','Địa điểm đã ngừng hiển thị.');
        const release=published.length?await loadLegacy():null,areaId=published[0]?.AreaListID;
        const approvedName=release?.places.find(row=>String(row.PlaceId).toLowerCase()===placeId&&row.LegacyAreaListID===areaId);
        const approvedInfo=release?.information.filter(row=>row.AreaListID===areaId)??[];
        const content=approvedInfo.length===1?approvedInfo[0]:published.length===1?published[0]:null;
        const descriptions=content?{vi:content.InformationVI,en:content.InformationEN,zh:content.InformationZH,ja:content.InformationJA,ko:content.InformationKO}:{};
        return {revision:current?.Revision??0,profile,sourceHash:snapshotDigest(JSON.parse(JSON.stringify({source,approvedName:approvedName??null,approvedInfo}))),
            name:profile.names?.vi??approvedName?.VN??approvedName?.Name??published[0]?.VN??published[0]?.Name??placeId,
            legacyHours:content?.OpeningHours??null,
            operational:Boolean(published[0]?.GateNo!=null||profile.operational||profile.type==='gate'),
            descriptions:{...descriptions,...profile.descriptions}};
    }
    async function verifyPayload(t:sql.Transaction,payload:PartnerPayload,current:Awaited<ReturnType<typeof placeState>>,assetIds:readonly string[]) {
        assertGalleryScope(payload,current.profile.gallery,assetIds);
        if(payload.kind==='campaign'&&current.operational)
            conflict('INVALID_CAMPAIGN_PLACE','Địa điểm điều hướng khai thác không nhận đề xuất ưu đãi.');
        await verifyAssets(t,payload);
    }
    async function verifyAssets(t:sql.Transaction,payload:PartnerPayload) {
        const refs=payload.kind==='gallery'?payload.value:payload.kind==='campaign'&&payload.value.asset?[payload.value.asset]:[];
        for(const ref of refs) {
            const [row]=(await t.request().input('asset',types.UniqueIdentifier,ref.assetId).input('revision',types.Int,ref.revision)
                .query("SELECT Decision FROM dbo.PortalAssetLibraryReviews WHERE AssetId=@asset AND Revision=@revision")).recordset;
            if(row?.Decision!=='approve') conflict('ASSET_NOT_APPROVED','Cần duyệt từng phiên bản ảnh được sử dụng.');
        }
    }
    function decode(row:ProposalRow) {
        const proposal=JSON.parse(row.StateJson) as Proposal;
        const raw=JSON.parse(row.PayloadJson),payload=normalizePartnerPayload(raw.kind,raw.value,lower(row.PlaceId));
        if(proposal.id!==lower(row.ProposalId)||proposal.authorId!==lower(row.PrincipalId)||proposal.target.kind!=='place'||proposal.target.siteId!==site||
            proposal.target.partnerId!==lower(row.PartnerId)||proposal.target.placeId!==lower(row.PlaceId)||proposal.revision!==row.Revision||
            snapshotDigest(proposal.change)!==snapshotDigest(partnerChange(payload))) conflict('PROPOSAL_INTEGRITY','Nội dung đề xuất không khớp.');
        return {proposal,payload,reviewNote:row.ReviewNote};
    }
    async function exact(t:sql.Transaction,proposalId:string,principalId:string|null=null) {
        const [row]=(await key(t,proposalId).input('principal',types.UniqueIdentifier,principalId).query<ProposalRow>(
            'SELECT * FROM dbo.PortalV3PartnerProposals WHERE SiteId=@site AND ProposalId=@id AND (@principal IS NULL OR PrincipalId=@principal)')).recordset;
        return row??missing('Không tìm thấy đề xuất.');
    }
    async function save(t:sql.Transaction,proposal:Proposal,payload:PartnerPayload,
        {sourceHash,baseJson,reviewNote=null}:{sourceHash:string;baseJson:string|null;reviewNote?:string|null},previous?:ProposalRow) {
        const request=key(t,proposal.id).input('principal',types.UniqueIdentifier,proposal.authorId).input('partner',types.UniqueIdentifier,proposal.target.partnerId)
            .input('place',types.UniqueIdentifier,proposal.target.placeId).input('hash',types.Char(64),sourceHash)
            .input('revision',types.Int,proposal.revision).input('state',types.NVarChar(types.MAX),JSON.stringify(proposal))
            .input('payload',types.NVarChar(types.MAX),JSON.stringify(payload)).input('base',types.NVarChar(types.MAX),baseJson)
            .input('note',types.NVarChar(500),reviewNote);
        if(!previous) await request.query(`INSERT dbo.PortalV3PartnerProposals
            (SiteId,ProposalId,PrincipalId,PartnerId,PlaceId,SourceHash,Revision,StateJson,PayloadJson,BaseJson,ReviewNote)
            VALUES(@site,@id,@principal,@partner,@place,@hash,@revision,@state,@payload,@base,@note)`);
        else {
            const result=await request.input('expected',types.Int,previous.Revision).query(`UPDATE dbo.PortalV3PartnerProposals SET SourceHash=@hash,Revision=@revision,StateJson=@state,
                PayloadJson=@payload,BaseJson=@base,ReviewNote=@note,UpdatedAt=SYSUTCDATETIME()
                WHERE SiteId=@site AND ProposalId=@id AND PrincipalId=@principal AND PartnerId=@partner AND PlaceId=@place AND Revision=@expected`);
            if(result.rowsAffected[0]!==1) conflict('REVISION_CONFLICT','Đề xuất đã thay đổi.');
        }
        return {proposal,payload,reviewNote};
    }
    async function apply(t:sql.Transaction,proposal:Proposal,payload:PartnerPayload,current:Awaited<ReturnType<typeof placeState>>,staff:Staff) {
        const kind=payload.kind==='campaign'?'campaign':'place',entity=kind==='campaign'?proposal.id:proposal.target.placeId;
        const before=kind==='campaign'?null:current.profile;
        const value=payload.kind==='campaign'?payload.value:payload.kind==='description'?{...current.profile,descriptions:{...current.profile.descriptions,...payload.value}}:
            payload.kind==='gallery'?{...current.profile,gallery:payload.value}:{...current.profile,schedule:payload.value};
        const expected=kind==='campaign'?0:current.revision;
        const request=key(t,entity).input('kind',types.VarChar(12),kind).input('expected',types.Int,expected)
            .input('next',types.Int,expected+1).input('json',types.NVarChar(types.MAX),JSON.stringify(value)).input('actor',types.NVarChar(200),staff.username);
        if(expected===0) await request.query('INSERT dbo.PortalV3Drafts(SiteId,Kind,EntityId,Revision,ValueJson,UpdatedBy) VALUES(@site,@kind,@id,@next,@json,@actor)');
        else {
            const result=await request.query('UPDATE dbo.PortalV3Drafts SET Revision=@next,ValueJson=@json,UpdatedBy=@actor,UpdatedAt=SYSUTCDATETIME() WHERE SiteId=@site AND Kind=@kind AND EntityId=@id AND Revision=@expected');
            if(result.rowsAffected[0]!==1) conflict('BASE_CHANGED','Nội dung gốc đã thay đổi.');
        }
        await audit(t,kind,entity,'save',staff.username,expected+1,before,value);
    }
    return {
        listAccess:(staff:Staff)=>tx(async t=>{
            await staffActive(t,staff.id);
            return (await scoped(t).query<AccessRow>(`SELECT ${accessColumns} FROM dbo.PortalV3PartnerAccess WHERE SiteId=@site ORDER BY UpdatedAt DESC`)).recordset.map(accessView);
        }),
        issueAccess:(staff:Staff,partnerId:string,placeIds:string[],assetIds:string[],now:Date)=>tx(async t=>{
            await staffActive(t,staff.id);
            const owner=await partner(t,partnerId);
            if(!owner?.active||!placeIds.length||placeIds.some(place=>!owner.placeIds.includes(place))) deny();
            let legacy:ReturnType<typeof legacySnapshot>|undefined;
            for(const place of placeIds) await placeState(t,place,()=>legacy??=legacySnapshot(t));
            for(const asset of assetIds) {
                const [row]=(await t.request().input('asset',types.UniqueIdentifier,asset).query('SELECT TOP(1) AssetId FROM dbo.PortalAssetLibraryReviews WHERE AssetId=@asset AND Decision=\'approve\'')).recordset;
                if(!row) invalid('Tài nguyên cấp quyền phải có phiên bản đã duyệt.');
            }
            const principalId=randomUUID(),token=createTrialToken(),expiresAt=new Date(now.getTime()+7*86400000);
            await key(t,principalId).input('partner',types.UniqueIdentifier,partnerId).input('hash',types.Char(64),tokenDigest(token))
                .input('expiry',types.DateTime2,expiresAt).input('places',types.NVarChar(types.MAX),JSON.stringify(placeIds))
                .input('assets',types.NVarChar(types.MAX),JSON.stringify(assetIds)).input('actor',types.NVarChar(200),staff.username).input('issuer',types.Int,staff.id)
                .query(`INSERT dbo.PortalV3PartnerAccess
                    (SiteId,PrincipalId,PartnerId,TokenHash,Status,ExpiresAt,Revision,PlacesJson,AssetsJson,UpdatedBy,IssuedByStaffId)
                    VALUES(@site,@id,@partner,@hash,'active',@expiry,1,@places,@assets,@actor,@issuer)`);
            const grant={id:principalId,partnerId,placeIds,assetIds,expiresAt:expiresAt.toISOString(),revision:1,status:'active'};
            await audit(t,'partner-access',principalId,'issue',staff.username,1,null,{...grant,issuedByStaffId:staff.id});
            return {...grant,token};
        },true),
        revokeAccess:(staff:Staff,principalId:string,expected:number)=>tx(async t=>{
            await staffActive(t,staff.id);
            const [row]=(await key(t,principalId).query<AccessRow>(`SELECT ${accessColumns} FROM dbo.PortalV3PartnerAccess WHERE SiteId=@site AND PrincipalId=@id`)).recordset;
            if(!row) return missing();
            if(row.Revision!==expected||row.Status!=='active') conflict('REVISION_CONFLICT','Quyền truy cập đã thay đổi.');
            const result=await key(t,principalId).input('actor',types.NVarChar(200),staff.username).input('expected',types.Int,expected)
                .query(`UPDATE dbo.PortalV3PartnerAccess SET Status='revoked',Revision=Revision+1,UpdatedBy=@actor,UpdatedAt=SYSUTCDATETIME()
                    WHERE SiteId=@site AND PrincipalId=@id AND Revision=@expected AND Status='active'`);
            if(result.rowsAffected[0]!==1) conflict('REVISION_CONFLICT','Quyền truy cập đã thay đổi.');
            await audit(t,'partner-access',principalId,'revoke',staff.username,expected+1,accessView(row),{status:'revoked'});
            return {id:principalId,status:'revoked',revision:expected+1};
        },true),
        overview:(token:string,now:Date)=>tx(async t=>{
            const actor=await authenticate(t,token,now),grant=actor.grants[0];
            const places=new Map<string,{current:Awaited<ReturnType<typeof placeState>>;galleryEditable:boolean}>();
            let legacy:ReturnType<typeof legacySnapshot>|undefined;
            for(const placeId of grant.placeIds) {
                try {
                    const current=await placeState(t,placeId,()=>legacy??=legacySnapshot(t));
                    places.set(placeId,{current,galleryEditable:canReplaceGallery(current.profile.gallery,grant.assetIds)});
                } catch(error) {if(!unavailable(error)) throw error;}
            }
            const rows=(await key(t,actor.id).input('partner',types.UniqueIdentifier,grant.partnerId).query<ProposalRow>(`SELECT TOP(100) *
                FROM dbo.PortalV3PartnerProposals WHERE SiteId=@site AND PrincipalId=@id AND PartnerId=@partner ORDER BY UpdatedAt DESC,ProposalId`)).recordset;
            const items=rows.flatMap(row=>{
                const place=places.get(lower(row.PlaceId));
                if(!place) return [];
                const item=decode(row),{proposal,payload}=item;
                if(proposal.change.assetIds.some(assetId=>!grant.assetIds.includes(assetId))) return [];
                const {current,galleryEditable}=place;
                const eligible=!(payload.kind==='gallery'&&!galleryEditable||payload.kind==='campaign'&&current.operational);
                const pending=['submitted','changes-requested','approved','scheduled'].includes(proposal.state);
                return [{...item,baseChanged:pending&&(row.SourceHash!==current.sourceHash||proposal.baseRevision!==current.revision),
                    canResubmit:eligible&&Boolean(partnerRevisionMode(proposal,current))}];
            });
            return {partnerId:grant.partnerId,assetIds:grant.assetIds,items,places:[...places].map(([id,{current,galleryEditable}])=>({
                id,name:current.name,revision:current.revision,baseVersion:partnerBaseVersion(current),descriptions:current.descriptions,
                schedule:current.profile.schedule??null,legacyHours:current.legacyHours,galleryEditable,operational:current.operational,
                gallery:galleryEditable?validateGallery(current.profile.gallery??[]):[]}))};
        }),
        submit:(token:string,placeId:string,kind:unknown,value:unknown,expectedBase:number,baseVersion:string,now:Date)=>tx(async t=>{
            const actor=await authenticate(t,token,now),target={kind:'place' as const,siteId:site,partnerId:actor.grants[0].partnerId,placeId};
            if(!canAccessPartnerResource(actor,target)) deny();
            const current=await placeState(t,placeId);
            assertPartnerBase(current,expectedBase,baseVersion);
            const payload=normalizePartnerPayload(kind,value,placeId),tick=now.getTime();
            const draft=createProposal(actor,{id:randomUUID(),target,baseRevision:current.revision,change:partnerChange(payload)},tick);
            await verifyPayload(t,payload,current,actor.grants[0].assetIds);
            const proposal=transitionProposal(draft,actor,{type:'submit',expectedRevision:draft.revision},{now:tick,currentBaseRevision:current.revision});
            const base=partnerBaseValue(payload,current);
            const result=await save(t,proposal,payload,{sourceHash:current.sourceHash,baseJson:JSON.stringify({value:base})});
            await audit(t,'partner-proposal',proposal.id,'submit',actor.id,proposal.revision,null,{...result,base});
            return result;
        },true),
        revise:(token:string,proposalId:string,expected:number,value:unknown,expectedBase:number,baseVersion:string,now:Date)=>tx(async t=>{
            const actor=await authenticate(t,token,now),row=await exact(t,proposalId,actor.id),prior=decode(row);
            const {proposal:previous,payload:old}=prior;
            if(actor.id!==previous.authorId||!canAccessPartnerResource(actor,previous.target)) deny();
            const current=await placeState(t,previous.target.placeId);
            assertPartnerBase(current,expectedBase,baseVersion);
            const payload=normalizePartnerPayload(old.kind,value,previous.target.placeId),change=partnerChange(payload);
            const mode=partnerRevisionMode(previous,current);
            if(!mode&&row.SourceHash!==current.sourceHash) conflict('SOURCE_CHANGED','Dữ liệu nền đã đổi. Yêu cầu người duyệt trả lại hoặc tạo đề xuất mới sau khi đối chiếu.');
            const command:ProposalCommand=mode==='rebase'?{type:'rebase',expectedRevision:expected,expectedBaseRevision:expectedBase,change}:
                {type:'edit',expectedRevision:expected,change};
            const context={now:now.getTime(),currentBaseRevision:current.revision};
            const edited=transitionProposal(previous,actor,command,context);
            await verifyPayload(t,payload,current,actor.grants[0].assetIds);
            const proposal=transitionProposal(edited,actor,{type:'submit',expectedRevision:edited.revision},context);
            const base=partnerBaseValue(payload,current);
            const result=await save(t,proposal,payload,{sourceHash:current.sourceHash,baseJson:JSON.stringify({value:base})},row);
            await audit(t,'partner-proposal',proposal.id,'resubmit',actor.id,proposal.revision,prior,{...result,base});
            return result;
        },true),
        listReview:(staff:Staff)=>tx(async t=>{
            await staffActive(t,staff.id);
            return (await scoped(t).query<ProposalRow>('SELECT TOP(200) * FROM dbo.PortalV3PartnerProposals WHERE SiteId=@site ORDER BY UpdatedAt DESC,ProposalId')).recordset.map(decode);
        }),
        reviewDetail:(staff:Staff,proposalId:string,now:Date)=>tx(async t=>{
            await staffActive(t,staff.id);
            const row=await exact(t,proposalId),item=decode(row),{proposal,payload}=item;
            const authorRow=await accessForProposal(t,proposal);
            const author=authorRow?await principal(t,authorRow,now):null;
            const authorInScope=canAccessPartnerResource(author,proposal.target)&&proposal.change.assetIds.every(assetId=>
                canAccessPartnerResource(author,{...proposal.target,kind:'asset',assetId}));
            let current:Awaited<ReturnType<typeof placeState>>|null=null;
            try {current=await placeState(t,proposal.target.placeId);} catch(error) {if(!unavailable(error)) throw error;}
            const base=row.BaseJson===null?null:JSON.parse(row.BaseJson) as {value:unknown};
            const pending=['submitted','changes-requested','approved','scheduled'].includes(proposal.state);
            const baseConflict=!pending?null:!current?'PLACE_UNAVAILABLE':row.SourceHash!==current.sourceHash?'SOURCE_CHANGED':
                proposal.baseRevision!==current.revision?'BASE_CHANGED':null;
            return {...item,comparison:{base,current:current?{value:partnerBaseValue(payload,current),revision:current.revision}:null,
                baseConflict},authorInScope,independentReviewer:authorRow?.IssuedByStaffId!=null&&authorRow.IssuedByStaffId!==staff.id};
        }),
        review:(staff:Staff,proposalId:string,action:'approve'|'reject'|'request-changes'|'schedule'|'apply',expected:number,now:Date,note:string|null=null,publishAt?:number)=>tx(async t=>{
            await staffActive(t,staff.id);
            const row=await exact(t,proposalId),prior=decode(row),{proposal:previous,payload}=prior;
            if(previous.revision!==expected) conflict('REVISION_CONFLICT','Đề xuất đã thay đổi. Hãy tải lại.');
            const advancesDraft=action==='approve'||action==='schedule'||action==='apply';
            const authorRow=advancesDraft?await accessForProposal(t,previous):null;
            const author=authorRow?await principal(t,authorRow,now):null;
            if(action==='approve'&&(authorRow?.IssuedByStaffId==null||authorRow.IssuedByStaffId===staff.id))
                throw new GovernanceError('FORBIDDEN','Cần người duyệt khác người cấp mã thử nghiệm và mã phải có người cấp được ghi nhận.');
            const current=advancesDraft?await placeState(t,previous.target.placeId):null;
            if(current&&row.SourceHash!==current.sourceHash) conflict('SOURCE_CHANGED','Dữ liệu nền đã đổi. Hãy đối chiếu lại đề xuất.');
            const actor={id:'staff-'+staff.id,role:action==='apply'||action==='schedule'?'publisher' as const:'reviewer' as const,status:'active' as const,siteIds:[site]};
            const command:ProposalCommand=action==='schedule'?{type:action,expectedRevision:expected,publishAt:publishAt??NaN}:{type:action,expectedRevision:expected};
            const proposal=transitionProposal(previous,actor,command,{now:now.getTime(),currentBaseRevision:current?.revision??previous.baseRevision,author});
            if(current) await verifyPayload(t,payload,current,author?.grants[0].assetIds??[]);
            if(action==='apply'||action==='schedule') {
                const reviewer=/^staff-(\d+)$/.exec(previous.reviewedBy??'');
                if(!reviewer||authorRow?.IssuedByStaffId==null||Number(reviewer[1])===authorRow.IssuedByStaffId)
                    conflict('APPROVAL_REVOKED','Phê duyệt chưa có người duyệt độc lập.');
                await staffActive(t,Number(reviewer![1]));
                if(action==='apply') await apply(t,proposal,payload,current!,staff);
            }
            const result=await save(t,proposal,payload,{sourceHash:row.SourceHash,baseJson:row.BaseJson,reviewNote:note},row);
            await audit(t,'partner-proposal',proposal.id,action,staff.username,proposal.revision,prior,result);
            return result;
        },true)
    };
}


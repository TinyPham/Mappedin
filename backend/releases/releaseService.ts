import {randomUUID} from 'node:crypto';
import type sql from 'mssql';
import {ReleaseError,MODE,CAPABILITY,PROFILE_CAPABILITY,buildRelease,hashJson,sourceAuthority,text,uuid,exactKeys,
    validateScope,validateActivation,type Release} from './manifest';
import {stagingTransaction,captureSnapshot,captureReleaseSnapshot,insertRelease,loadRelease,assignment,runReleaseRequest} from './manifestRepository';

export function createReleaseService(pool:sql.ConnectionPool,types:typeof import('mssql'),options:{enabled:boolean;
    beforeCommit?:(tx:sql.Transaction)=>Promise<void>}) {
    const transaction=<T>(work:(tx:sql.Transaction)=>Promise<T>,write=false)=>stagingTransaction(pool,types,options.enabled,work,write);
    const idempotent=<T>(tx:sql.Transaction,key:string,request:unknown,work:()=>Promise<T>)=>
        runReleaseRequest(tx,types,key,request,work,options.beforeCommit);
    const summary=(row:Release)=>({releaseId:row.releaseId,label:row.label,createdAt:row.createdAt,
        manifestSha256:row.manifestSha256,restoredFromReleaseId:row.restoredFromReleaseId,counts:row.counts});
    function validateReader(query:any,channelScoped=false) {
        exactKeys(query,channelScoped?['siteId','channelId','schemaVersion','capability']:
            ['siteId','schemaVersion','capability']);
        if(query.siteId!=='default') throw new ReleaseError(400,'STAGING_SCOPE_REQUIRED','Explicit siteId=default is required.');
        if(!((query.schemaVersion==='1'&&query.capability===CAPABILITY)
            ||(query.schemaVersion==='2'&&query.capability===PROFILE_CAPABILITY)))
            throw new ReleaseError(409,'UNSUPPORTED_CLIENT','Unsupported staging reader schema/capability pair.');
    }
    function validateReleaseReader(row:Release,query:any) {
        if(row.manifest.manifestSchemaVersion>Number(query.schemaVersion))
            throw new ReleaseError(409,'UNSUPPORTED_CLIENT','This release needs the profile-capable staging reader.');
        return row;
    }
    async function pinnedContext(tx:sql.Transaction,row:Release,strict=false) {
        if(strict&&row.manifest.wp08Candidate)
            throw new ReleaseError(409,'WP08_REVIEW_CANDIDATE_ONLY','WP08 content candidates are for review only.');
        const live=await captureSnapshot(tx);
        const authority=sourceAuthority(live),compatible=authority===row.manifest.sourceAuthorityEpoch;
        if(strict&&!compatible)
            throw new ReleaseError(409,'AUTHORITY_CHANGED',
                'The active release is no longer compatible with current source, identities, taxonomy or floors.');
        return {...row,leaseExpiresAt:new Date(Date.now()+60000).toISOString(),
            liveContext:{sourceAuthorityEpoch:authority,safetyEpoch:hashJson(live.operations),
                physicalRestrictions:live.operations,providerGenerationReferences:live.providerGenerations,
                compatible,usable:compatible&&!row.manifest.wp08Candidate,readMode:'release-pinned-with-current-safety-overlay',
                restrictionPolicy:'current-overrides-historical',publicRuntime:false}};
    }
    return {
        async list(query:any) {
            exactKeys(query,['siteId','channelId']);const scope=validateScope(query);
            return transaction(async tx=>{
                const head=await assignment(tx,types,scope.channelId);
                // List all retained versions; snapshots are read only on explicit detail requests.
                const rows=(await tx.request().query(`SELECT ReleaseId,Label,CreatedAt,RestoredFromReleaseId,ManifestSha256,
                    JSON_VALUE(ManifestJson,'$.contentVersion') AS ContentVersion,
                    (SELECT COUNT(*) FROM OPENJSON(SnapshotJson,'$.places')) AS PlaceCount,
                    (SELECT COUNT(*) FROM OPENJSON(SnapshotJson,'$.floors.registry')) AS FloorCount,
                    (SELECT COUNT(*) FROM OPENJSON(SnapshotJson,'$.taxonomy.categories')) AS CategoryCount
                    FROM dbo.PortalReleases WHERE SiteId=N'default' ORDER BY CreatedAt DESC,ReleaseId`)).recordset;
                return {...scope,mode:MODE,assignment:head,releases:rows.map(row=>({releaseId:row.ReleaseId.toLowerCase(),
                    label:row.Label,createdAt:row.CreatedAt.toISOString(),restoredFromReleaseId:row.RestoredFromReleaseId?.toLowerCase()??null,
                    manifestSha256:row.ManifestSha256,counts:{places:row.PlaceCount,floors:row.FloorCount,categories:row.CategoryCount}}))};
            });
        },
        async createCandidate(body:any,actor:string) {
            exactKeys(body,['siteId','label','idempotencyKey']);
            if(body.siteId!=='default') throw new ReleaseError(400,'STAGING_SCOPE_REQUIRED','Explicit siteId=default is required.');
            const label=text(body.label,200,'label'),key=uuid(body.idempotencyKey),createdBy=text(actor,200,'actor');
            return transaction(tx=>idempotent(tx,key,{operation:'create',siteId:'default',label,createdBy},async()=>{
                const row=buildRelease({releaseId:randomUUID(),siteId:'default',label,createdAt:new Date().toISOString(),
                    createdBy,restoredFromReleaseId:null,snapshot:await captureReleaseSnapshot(tx,types)});
                await insertRelease(tx,types,row);
                return summary(row);
            }),true);
        },
        async read(id:unknown,query:any) {
            const releaseId=uuid(id);
            validateReader(query);
            return transaction(async tx=>{
                return pinnedContext(tx,validateReleaseReader(await loadRelease(tx,types,releaseId),query));
            });
        },
        async readActive(query:any) {
            validateReader(query,true);
            const scope=validateScope(query);
            return transaction(async tx=>{
                // Read assignment, release and current safety/authority under ONE staging
                // transaction/lock. Clients must never compose these from separate reads.
                const head=await assignment(tx,types,scope.channelId);
                if(!head.activeReleaseId)
                    throw new ReleaseError(409,'NO_ACTIVE_RELEASE','This staging channel has no assigned release.');
                const row=validateReleaseReader(await loadRelease(tx,types,head.activeReleaseId),query);
                return {...await pinnedContext(tx,row,true),channelId:scope.channelId,assignment:head};
            });
        },
        async activate(id:unknown,body:any,actor:string,kind:'publish'|'rollback') {
            const targetId=uuid(id),input=validateActivation(body),createdBy=text(actor,200,'actor');
            if(!['publish','rollback'].includes(kind)) throw new ReleaseError(400,'INVALID_OPERATION','Unsupported operation.');
            return transaction(tx=>idempotent(tx,input.idempotencyKey,{operation:kind,targetId,...input,createdBy},async()=>{
                const target=await loadRelease(tx,types,targetId);
                if(target.manifest.wp08Candidate)
                    throw new ReleaseError(409,'WP08_REVIEW_CANDIDATE_ONLY','Review a WP08 candidate without changing channel assignments.');
                const head=await assignment(tx,types,input.channelId);
                if(head.revision!==input.expectedRevision||head.activeReleaseId!==input.expectedActiveReleaseId)
                    throw new ReleaseError(409,'RELEASE_CONFLICT','Active release changed. Reload and review before publishing.');
                const current=await captureSnapshot(tx);
                if(sourceAuthority(current)!==target.manifest.sourceAuthorityEpoch)
                    throw new ReleaseError(409,'AUTHORITY_CHANGED','Current source, identities, taxonomy or floors differ. Capture and review a new release.');
                let row=target;
                if(kind==='rollback') {
                    row=buildRelease({releaseId:randomUUID(),siteId:'default',label:`Rollback: ${target.label}`.slice(0,200),
                        createdAt:new Date().toISOString(),createdBy,restoredFromReleaseId:targetId,snapshot:target.snapshot});
                    await insertRelease(tx,types,row);
                }
                const revision=head.revision+1,eventId=randomUUID();
                const result=await tx.request().input('channel',types.NVarChar(50),input.channelId)
                    .input('id',types.UniqueIdentifier,row.releaseId).input('expected',types.Int,input.expectedRevision)
                    .input('previous',types.UniqueIdentifier,input.expectedActiveReleaseId).query(head.revision===0?
                        `INSERT dbo.PortalReleaseAssignments(SiteId,ChannelId,ActiveReleaseId,Revision)
                            SELECT N'default',@channel,@id,1 WHERE NOT EXISTS(
                                SELECT 1 FROM dbo.PortalReleaseAssignments WITH(UPDLOCK,HOLDLOCK) WHERE SiteId=N'default' AND ChannelId=@channel)`:
                        `UPDATE dbo.PortalReleaseAssignments SET ActiveReleaseId=@id,Revision=Revision+1,UpdatedAt=SYSUTCDATETIME()
                            WHERE SiteId=N'default' AND ChannelId=@channel AND Revision=@expected AND ActiveReleaseId=@previous`);
                if(result.rowsAffected[0]!==1) throw new ReleaseError(409,'RELEASE_CONFLICT','Concurrent assignment change.');
                const payload={eventId,siteId:'default',channelId:input.channelId,releaseId:row.releaseId,
                    previousReleaseId:head.activeReleaseId,revision,operation:kind,reason:input.reason,actor:createdBy,
                    manifestSha256:row.manifestSha256,sourceAuthorityEpoch:row.manifest.sourceAuthorityEpoch,safetyEpoch:hashJson(current.operations)};
                await tx.request().input('eventId',types.UniqueIdentifier,eventId).input('channel',types.NVarChar(50),input.channelId)
                    .input('revision',types.Int,revision).input('releaseId',types.UniqueIdentifier,row.releaseId)
                    .input('payload',types.NVarChar(types.MAX),JSON.stringify(payload)).query(`
                        INSERT dbo.PortalReleaseOutbox(EventId,SiteId,ChannelId,Revision,ReleaseId,PayloadJson)
                        VALUES(@eventId,N'default',@channel,@revision,@releaseId,@payload)`);
                return {releaseId:row.releaseId,eventId,assignment:{activeReleaseId:row.releaseId,revision}};
            }),true);
        }
    };
}

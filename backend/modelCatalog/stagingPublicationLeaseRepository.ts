import {randomUUID} from 'node:crypto';
import type sql from 'mssql';
import {exactKeys,hashJson,ReleaseError,uuid} from '../releases/manifest';
import {readStagingPublicationVersion} from './stagingPublicationRepository';

type Types=typeof import('mssql');
type Binding={publicationRevision:number;manifestSha256:string};
type LeaseCommand=Binding&{ttlSeconds:number;idempotencyKey:string};
type RenewCommand=LeaseCommand&{expectedLeaseRevision:number};
type LeaseTarget={leaseId:string;expectedLeaseRevision:number};
type LeaseReference=Binding&{leaseId:string;leaseRevision:number;expiresAtUtc:Date};
type LeaseRow=LeaseReference&{ownerAdminId:number};
type Receipt={leaseId:string;requestSha256:string;appliedLeaseRevision:number};

const maxLeaseRevision=2147483647;
const maxActiveLeases=5000;
const validDigest=(value:unknown):value is string=>typeof value==='string'&&/^[0-9a-f]{64}$/.test(value);
const validInt=(value:unknown,max:number):value is number=>typeof value==='number'&&
    Number.isSafeInteger(value)&&value>=1&&value<=max;
const validDate=(value:unknown):value is Date=>value instanceof Date&&Number.isFinite(value.getTime());
const conflict=(code:string,message:string):never=>{throw new ReleaseError(409,code,message);};
const integrity=():never=>conflict('PUBLICATION_LEASE_INTEGRITY','Stored staging lease could not be verified.');
const leaseFields=`LeaseId AS leaseId,PublicationRevision AS publicationRevision,
    ManifestSha256 AS manifestSha256,LeaseRevision AS leaseRevision,ExpiresAtUtc AS expiresAtUtc`;
const outputFields=`INSERTED.LeaseId AS leaseId,INSERTED.PublicationRevision AS publicationRevision,
    INSERTED.ManifestSha256 AS manifestSha256,INSERTED.LeaseRevision AS leaseRevision,
    INSERTED.ExpiresAtUtc AS expiresAtUtc,INSERTED.OwnerAdminId AS ownerAdminId`;

export function validateStagingPublicationLeaseCommand(value:any):LeaseCommand {
    exactKeys(value,['publicationRevision','manifestSha256','ttlSeconds','idempotencyKey']);
    const {publicationRevision,manifestSha256,ttlSeconds,idempotencyKey}=value;
    if(!validInt(publicationRevision,1000000)||!validDigest(manifestSha256)||
        !validInt(ttlSeconds,900)||ttlSeconds<30)
        throw new ReleaseError(400,'PUBLICATION_LEASE_INVALID',
            'A saved publication revision, lowercase manifest SHA-256, and TTL of 30–900 seconds are required.');
    return {publicationRevision,manifestSha256,ttlSeconds,idempotencyKey:uuid(idempotencyKey)};
}

export function validateStagingPublicationLeaseRenewal(value:any):RenewCommand {
    exactKeys(value,['publicationRevision','manifestSha256','ttlSeconds','idempotencyKey','expectedLeaseRevision']);
    const {expectedLeaseRevision,...command}=value;
    if(!validInt(expectedLeaseRevision,maxLeaseRevision))
        throw new ReleaseError(400,'PUBLICATION_LEASE_INVALID','A positive expected lease revision is required.');
    return {...validateStagingPublicationLeaseCommand(command),expectedLeaseRevision};
}

export async function assertStagingPublicationLeaseSchema(tx:sql.Transaction) {
    const [schema]=(await tx.request().query<{leases:number|null;requests:number|null}>(`
        SELECT OBJECT_ID(N'dbo.PortalStagingPublicationLeases',N'U') AS leases,
            OBJECT_ID(N'dbo.PortalStagingPublicationLeaseRequests',N'U') AS requests;`)).recordset;
    if(!schema?.leases||!schema.requests)
        throw new ReleaseError(503,'PUBLICATION_LEASE_SCHEMA_REQUIRED','Apply the WP11 staging publication lease migration.');
}

async function readSqlUtc(tx:sql.Transaction) {
    const [row]=(await tx.request().query<{asOf:Date}>(`
        SELECT CAST(SYSUTCDATETIME() AS datetime2(3)) AS asOf;`)).recordset;
    if(!validDate(row?.asOf))
        throw new ReleaseError(503,'PUBLICATION_LEASE_CLOCK_UNAVAILABLE','Staging SQL UTC is unavailable.');
    return row.asOf;
}

function verifiedReference(row:LeaseReference):LeaseReference {
    let leaseId:string;
    try {leaseId=uuid(row.leaseId);} catch {return integrity();}
    const {publicationRevision,manifestSha256,leaseRevision,expiresAtUtc}=row;
    if(!validInt(publicationRevision,1000000)||!validDigest(manifestSha256)||
        !validInt(leaseRevision,maxLeaseRevision)||!validDate(expiresAtUtc))
        return integrity();
    return {leaseId,publicationRevision,manifestSha256,leaseRevision,expiresAtUtc};
}

function response(row:LeaseReference,asOf:Date) {
    const {leaseId,publicationRevision,manifestSha256,leaseRevision,expiresAtUtc}=verifiedReference(row);
    return {mode:'staging-publication-retention-lease',publicRuntimeAllowed:false,
        leaseId,publicationRevision,manifestSha256,leaseRevision,asOfUtc:asOf.toISOString(),
        expiresAtUtc:expiresAtUtc.toISOString(),status:expiresAtUtc>asOf?'active':'expired'} as const;
}

function matchesBinding(left:Binding,right:Binding) {
    return left.publicationRevision===right.publicationRevision&&left.manifestSha256===right.manifestSha256;
}

async function verifyPublication(tx:sql.Transaction,types:Types,binding:Binding,stored=false) {
    const [head]=(await tx.request().query<{currentRevision:number}>(`
        SELECT Revision AS currentRevision FROM dbo.PortalStagingPublicationHead WHERE SiteId=N'default';`)).recordset;
    if(!head||(head.currentRevision!==0&&!validInt(head.currentRevision,1000000)))
        return integrity();
    if(binding.publicationRevision>head.currentRevision) {
        if(stored) return integrity();
        throw new ReleaseError(404,'PUBLICATION_NOT_FOUND','Publication revision was not found.');
    }
    const publication=await readStagingPublicationVersion(tx,types,binding.publicationRevision);
    if(publication.manifestSha256!==binding.manifestSha256) {
        if(stored) return integrity();
        return conflict('PUBLICATION_LEASE_BINDING_CONFLICT','The manifest SHA-256 differs from the saved publication.');
    }
}

async function readOwnedLease(tx:sql.Transaction,types:Types,leaseId:string,ownerAdminId:number) {
    const [row]=(await tx.request().input('leaseId',types.UniqueIdentifier,leaseId)
        .input('ownerAdminId',types.Int,ownerAdminId)
        .query<LeaseRow>(`SELECT ${leaseFields},OwnerAdminId AS ownerAdminId
            FROM dbo.PortalStagingPublicationLeases
            WHERE SiteId=N'default' AND LeaseId=@leaseId AND OwnerAdminId=@ownerAdminId;`)).recordset;
    if(!row||row.ownerAdminId!==ownerAdminId)
        throw new ReleaseError(404,'PUBLICATION_LEASE_NOT_FOUND','Staging publication lease was not found.');
    const lease=verifiedReference(row);
    if(lease.leaseId!==leaseId) return integrity();
    return lease;
}

export async function readStagingPublicationLease(tx:sql.Transaction,types:Types,leaseId:string,ownerAdminId:number) {
    const asOf=await readSqlUtc(tx);
    const lease=await readOwnedLease(tx,types,leaseId,ownerAdminId);
    await verifyPublication(tx,types,lease,true);
    return response(lease,asOf);
}

async function saveStagingPublicationLease(tx:sql.Transaction,types:Types,command:LeaseCommand,ownerAdminId:number,
    target?:LeaseTarget) {
    const requestSha256=hashJson({command,ownerAdminId,target:target??null});
    const asOf=await readSqlUtc(tx);
    const [receipt]=(await tx.request().input('requestId',types.UniqueIdentifier,command.idempotencyKey)
        .query<Receipt>(`SELECT LeaseId AS leaseId,RequestSha256 AS requestSha256,AppliedLeaseRevision AS appliedLeaseRevision
            FROM dbo.PortalStagingPublicationLeaseRequests WHERE RequestId=@requestId;`)).recordset;
    if(receipt) {
        if(receipt.requestSha256!==requestSha256)
            return conflict('PUBLICATION_LEASE_REQUEST_CONFLICT','Request ID belongs to a different lease command.');
        let receiptLeaseId:string;
        try {receiptLeaseId=uuid(receipt.leaseId);} catch {return integrity();}
        const lease=await readOwnedLease(tx,types,receiptLeaseId,ownerAdminId);
        if(!matchesBinding(lease,command)||!validInt(receipt.appliedLeaseRevision,lease.leaseRevision)||
            receipt.appliedLeaseRevision!==(target?target.expectedLeaseRevision+1:1)||
            (target&&lease.leaseId!==target.leaseId))
            return integrity();
        await verifyPublication(tx,types,lease,true);
        return {...response(lease,asOf),appliedLeaseRevision:receipt.appliedLeaseRevision,replayed:true};
    }

    const leaseId=target?.leaseId??randomUUID();
    if(target) {
        const lease=await readOwnedLease(tx,types,leaseId,ownerAdminId);
        if(!matchesBinding(lease,command))
            return conflict('PUBLICATION_LEASE_BINDING_CONFLICT','A renewal must preserve the exact publication binding.');
        await verifyPublication(tx,types,lease,true);
        if(lease.expiresAtUtc<=asOf)
            return conflict('PUBLICATION_LEASE_EXPIRED','The staging publication lease expired. Acquire a new lease.');
        if(lease.leaseRevision!==target.expectedLeaseRevision||lease.leaseRevision===maxLeaseRevision)
            return conflict('PUBLICATION_LEASE_REVISION_CONFLICT','The staging publication lease revision changed.');
    } else {
        await verifyPublication(tx,types,command);
    }

    const write=tx.request().input('leaseId',types.UniqueIdentifier,leaseId)
        .input('ownerAdminId',types.Int,ownerAdminId)
        .input('publicationRevision',types.Int,command.publicationRevision)
        .input('manifestSha256',types.Char(64),command.manifestSha256)
        .input('asOf',types.DateTime2(3),asOf)
        .input('ttlSeconds',types.Int,command.ttlSeconds);
    const result=target
        ? await write.input('expectedLeaseRevision',types.Int,target.expectedLeaseRevision).query<LeaseRow>(`
            UPDATE dbo.PortalStagingPublicationLeases
            SET LeaseRevision=LeaseRevision+1,UpdatedAtUtc=@asOf,
                ExpiresAtUtc=CASE WHEN ExpiresAtUtc>DATEADD(SECOND,@ttlSeconds,@asOf) THEN ExpiresAtUtc
                    ELSE DATEADD(SECOND,@ttlSeconds,@asOf) END
            OUTPUT ${outputFields}
            WHERE SiteId=N'default' AND LeaseId=@leaseId AND OwnerAdminId=@ownerAdminId
                AND PublicationRevision=@publicationRevision AND ManifestSha256=@manifestSha256
                AND LeaseRevision=@expectedLeaseRevision AND ExpiresAtUtc>@asOf;`)
        : await write.query<LeaseRow>(`
            INSERT dbo.PortalStagingPublicationLeases (SiteId,LeaseId,OwnerAdminId,PublicationRevision,
                ManifestSha256,LeaseRevision,CreatedAtUtc,UpdatedAtUtc,ExpiresAtUtc)
            OUTPUT ${outputFields}
            VALUES (N'default',@leaseId,@ownerAdminId,@publicationRevision,@manifestSha256,1,
                @asOf,@asOf,DATEADD(SECOND,@ttlSeconds,@asOf));`);
    const [lease]=result.recordset;
    if(!lease)
        return conflict('PUBLICATION_LEASE_REVISION_CONFLICT','The staging publication lease changed. Reload and retry.');
    const snapshot=response(lease,asOf);
    if(snapshot.leaseId!==leaseId||lease.ownerAdminId!==ownerAdminId||!matchesBinding(snapshot,command)||
        snapshot.status!=='active'||snapshot.leaseRevision!==(target?target.expectedLeaseRevision+1:1))
        return integrity();
    const recorded=await tx.request().input('requestId',types.UniqueIdentifier,command.idempotencyKey)
        .input('requestSha256',types.Char(64),requestSha256)
        .input('leaseId',types.UniqueIdentifier,leaseId)
        .input('leaseRevision',types.Int,lease.leaseRevision).query(`
        INSERT dbo.PortalStagingPublicationLeaseRequests (RequestId,RequestSha256,LeaseId,AppliedLeaseRevision)
        VALUES (@requestId,@requestSha256,@leaseId,@leaseRevision);`);
    if(recorded.rowsAffected[0]!==1) return integrity();
    return {...snapshot,appliedLeaseRevision:lease.leaseRevision,replayed:false};
}

// Mutation callers hold the isolated staging site's exclusive transaction app lock.
export function acquireStagingPublicationLease(tx:sql.Transaction,types:Types,command:LeaseCommand,ownerAdminId:number) {
    return saveStagingPublicationLease(tx,types,command,ownerAdminId);
}

export function renewStagingPublicationLease(tx:sql.Transaction,types:Types,leaseId:string,command:RenewCommand,
    ownerAdminId:number) {
    const {expectedLeaseRevision,...body}=command;
    return saveStagingPublicationLease(tx,types,body,ownerAdminId,{leaseId,expectedLeaseRevision});
}

export async function readActiveStagingPublicationLeases(tx:sql.Transaction,types:Types) {
    await assertStagingPublicationLeaseSchema(tx);
    const asOf=await readSqlUtc(tx);
    const {recordset}=await tx.request().input('asOf',types.DateTime2(3),asOf).query<LeaseReference>(`
        SELECT TOP (${maxActiveLeases+1}) ${leaseFields}
        FROM dbo.PortalStagingPublicationLeases
        WHERE SiteId=N'default' AND ExpiresAtUtc>@asOf
        ORDER BY ExpiresAtUtc,LeaseId;`);
    if(recordset.length>maxActiveLeases)
        return conflict('PUBLICATION_RETENTION_LIMIT','Active staging publication leases exceed the safe preview limit.');
    const leases=recordset.map(verifiedReference);
    if(leases.some(lease=>lease.expiresAtUtc<=asOf)) return integrity();
    return {asOf,leases};
}

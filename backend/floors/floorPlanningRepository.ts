import type sql from 'mssql';
import {PlaceReadError} from '../places/placeRepository';
import {exactKeys,hashJson,uuid} from '../releases/manifest';
import {projectFloorPlanningChange,validateFloorPlanningChange,validateFloorPlanningDocument,type FloorPlanningDocument} from './floorPlanningModel';
import {readCuratedFloorEvidence} from './floorPlanningEvidence';

const SOURCE_KEY='legacy-import:v1';
const MAX_REVISION=2147483647;
const safety={geometryAllowed:false,navigationAllowed:false,publicRuntimeAllowed:false} as const;
type State={revision:number;document:FloorPlanningDocument};

export function validateFloorPlanPreview(body:unknown) {
    exactKeys(body,['expectedRevision','change']);
    const {expectedRevision,change}=body as {expectedRevision:unknown;change:unknown};
    if (typeof expectedRevision!=='number'||!Number.isInteger(expectedRevision)||expectedRevision<0||expectedRevision>=MAX_REVISION) {
        throw new PlaceReadError(400,'INVALID_FLOOR_PLAN_REVISION','A valid expected floor planning revision is required.');
    }
    return {expectedRevision,change:validateFloorPlanningChange(change)};
}

export function validateFloorPlanApply(body:unknown) {
    exactKeys(body,['expectedRevision','change','previewSha256','idempotencyKey']);
    const {previewSha256,idempotencyKey,...preview}=body as Record<string,unknown>;
    if (typeof previewSha256!=='string'||!/^[a-f0-9]{64}$/i.test(previewSha256)) {
        throw new PlaceReadError(400,'INVALID_FLOOR_PLAN_PREVIEW_HASH','Review a floor planning preview first.');
    }
    return {...validateFloorPlanPreview(preview),previewSha256:previewSha256.toLowerCase(),idempotencyKey:uuid(idempotencyKey)};
}

async function assertSchema(tx:sql.Transaction) {
    const [row]=(await tx.request().query(`SELECT
        OBJECT_ID(N'dbo.PortalFloorPlanningHead',N'U') AS head,
        OBJECT_ID(N'dbo.PortalFloorPlanningAudit',N'U') AS audit;`)).recordset;
    if (!row?.head||!row?.audit) {
        throw new PlaceReadError(503,'WP09_SCHEMA_REQUIRED','Apply the floor planning migration to staging first.');
    }
}

function decode(row:{Revision:number;DocumentJson:string;DocumentSha256:string}):State {
    try {
        const saved=JSON.parse(row.DocumentJson);
        if (!Number.isInteger(row.Revision)||row.Revision<1||hashJson(saved)!==row.DocumentSha256)
            throw new Error('Bad revision or digest');
        return {revision:row.Revision,document:validateFloorPlanningDocument(saved)};
    } catch {
        throw new PlaceReadError(409,'FLOOR_PLAN_INTEGRITY','Stored floor planning document failed integrity checks.');
    }
}

async function readHead(tx:sql.Transaction):Promise<State> {
    await assertSchema(tx);
    const [row]=(await tx.request().query(`
        SELECT Revision,DocumentJson,DocumentSha256 FROM dbo.PortalFloorPlanningHead WHERE SiteId=N'default';`)).recordset;
    return row?decode(row):{revision:0,document:{buildings:[],floors:[]}};
}

async function view(tx:sql.Transaction,types:typeof import('mssql'),state:State) {
    const legacyFloors=await readCuratedFloorEvidence(tx,types);
    return {mode:'staging-floor-planning',sourceKey:SOURCE_KEY,revision:state.revision,...state.document,legacyFloors,...safety};
}

export async function readFloorPlan(tx:sql.Transaction,types:typeof import('mssql')) {
    return view(tx,types,await readHead(tx));
}

function project(state:State,input:ReturnType<typeof validateFloorPlanPreview>) {
    if (state.revision!==input.expectedRevision) {
        throw new PlaceReadError(409,'FLOOR_PLAN_CONFLICT','Floor planning data changed. Reload it and review your proposal.');
    }
    const {document,before,after}=projectFloorPlanningChange(state.document,input.change);
    const documentSha256=hashJson(document);
    if (documentSha256===hashJson(state.document)) {
        throw new PlaceReadError(409,'FLOOR_PLAN_NO_CHANGES','The proposal does not change the floor planning document.');
    }
    const payload={mode:'staging-floor-planning-preview',revision:state.revision,change:input.change,before,after,...safety};
    return {document,documentSha256,result:{...payload,previewSha256:hashJson({payload,documentSha256})}};
}

async function assertNewIdentity(tx:sql.Transaction,types:typeof import('mssql'),change:ReturnType<typeof validateFloorPlanningChange>) {
    if (change.kind!=='create-floor'&&change.kind!=='create-building') return;
    const result=await tx.request().input('id',types.UniqueIdentifier,change.id).query(`
        SELECT FloorId FROM dbo.PortalFloorRegistry WHERE FloorId=@id;`);
    if (result.recordset.length) {
        throw new PlaceReadError(409,'CURATED_FLOOR_ID_RESERVED','A curated floor already owns this identity.');
    }
}

export async function previewFloorPlan(tx:sql.Transaction,types:typeof import('mssql'),input:ReturnType<typeof validateFloorPlanPreview>) {
    const pending=project(await readHead(tx),input);
    await assertNewIdentity(tx,types,input.change);
    return pending.result;
}

// Caller holds the exclusive staging site lock. The head and audit share this transaction.
export async function applyFloorPlan(tx:sql.Transaction,types:typeof import('mssql'),
    input:ReturnType<typeof validateFloorPlanApply>,actor:string) {
    const head=await readHead(tx);
    const requestSha256=hashJson({input,actor});
    const [replay]=(await tx.request().input('request',types.UniqueIdentifier,input.idempotencyKey).query(`
        SELECT Revision,DocumentJson,DocumentSha256,RequestSha256 FROM dbo.PortalFloorPlanningAudit
        WHERE SiteId=N'default' AND RequestId=@request;`)).recordset;
    if (replay) {
        if (replay.RequestSha256!==requestSha256||replay.Revision>head.revision) {
            throw new PlaceReadError(409,'FLOOR_PLAN_REQUEST_CONFLICT','This request key belongs to another floor planning change.');
        }
        return view(tx,types,decode(replay));
    }
    const {document,documentSha256,result}=project(head,input);
    if (result.previewSha256!==input.previewSha256) {
        throw new PlaceReadError(409,'FLOOR_PLAN_PREVIEW_REQUIRED','Preview this exact floor planning change before saving.');
    }
    await assertNewIdentity(tx,types,input.change);
    const revision=head.revision+1;
    const documentJson=JSON.stringify(document);
    const request=()=>tx.request().input('revision',types.Int,revision)
        .input('document',types.NVarChar(types.MAX),documentJson).input('hash',types.Char(64),documentSha256);
    const headWrite=head.revision===0 ? await request().query(`
        INSERT dbo.PortalFloorPlanningHead (SiteId,Revision,DocumentJson,DocumentSha256)
        VALUES (N'default',@revision,@document,@hash);`) : await request().input('previous',types.Int,head.revision).query(`
        UPDATE dbo.PortalFloorPlanningHead SET Revision=@revision,DocumentJson=@document,DocumentSha256=@hash
        WHERE SiteId=N'default' AND Revision=@previous;`);
    if (headWrite.rowsAffected[0]!==1) {
        throw new PlaceReadError(409,'FLOOR_PLAN_CONFLICT','Floor planning data changed. Reload it and review your proposal.');
    }
    await request().input('request',types.UniqueIdentifier,input.idempotencyKey).input('requestHash',types.Char(64),requestSha256)
        .input('delta',types.NVarChar(types.MAX),JSON.stringify({change:result.change,before:result.before,after:result.after}))
        .input('actor',types.NVarChar(200),actor).query(`
        INSERT dbo.PortalFloorPlanningAudit (SiteId,Revision,RequestId,RequestSha256,DocumentJson,DocumentSha256,DeltaJson,Actor)
        VALUES (N'default',@revision,@request,@requestHash,@document,@hash,@delta,@actor);`);
    return view(tx,types,{revision,document});
}

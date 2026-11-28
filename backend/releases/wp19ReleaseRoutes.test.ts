import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import test from 'node:test';
import express from 'express';
import {buildRelease, hashJson, sourceAuthority, type Snapshot} from './manifest';
import {registerWp19ReleaseRoutes} from './wp19ReleaseRoutes';

const candidateId = '715a93f3-813e-455c-8dfb-dc6039c70386';
const baseId = '715a93f3-813e-455c-8dfb-dc6039c70387';
const eventId = '715a93f3-813e-455c-8dfb-dc6039c70388';
const approvalId = '715a93f3-813e-455c-8dfb-dc6039c70389';
const scope = {siteId:'default', channelId:'staging'};
const auditPath = '/api/admin/releases/audit-export';
const previewPath = `/api/admin/releases/${candidateId}/approval-preview`;
const approvalPath = `/api/admin/releases/${candidateId}/approval`;
const workflowPath = `/api/admin/releases/approvals/${approvalId}`;
const privateText = 'fixture-password-secret';
const snapshot: Snapshot = {
    source:[{SourceArtifactId:'source-fixture', SourceKey:'legacy-import:v1', IsPublished:true}],
    places:[], information:[], taxonomy:{categories:[], subcategories:[], assignments:[]},
    floors:{registry:[], translations:[]}, bindings:{geometry:[], floors:[], occupancy:[]},
    aliases:[], operations:[], providerGenerations:[]
};
const candidate = buildRelease({releaseId:candidateId, siteId:'default', label:privateText,
    createdAt:'2026-11-24T00:00:00.000Z', createdBy:privateText, restoredFromReleaseId:null, snapshot});
const previewQuery = {...scope, operation:'rollback', candidateManifestSha256:candidate.manifestSha256,
    expectedRevision:'7', expectedActiveReleaseId:baseId};

function fixture(options: {enabled?:boolean; sourceDb?:boolean; live?:Snapshot; head?:string|null;
    stored?:typeof candidate; auditRows?:Record<string, unknown>[]; executionEnabled?:boolean} = {}) {
    let state = {head:options.head === undefined ? baseId : options.head, revision:options.head === null ? 0 : 7,
        approvals:new Map<string, any>(), outbox:[] as any[], releases:new Map<string, any>()};
    let tail = Promise.resolve();
    const statements: {sql:string; params:Record<string, unknown>}[] = [];
    const controls = {now:new Date('2026-11-24T02:00:00Z'), failOutbox:false, loseClaim:false, loseAssignment:false,
        loseCommitResponse:false};
    let connections = 0;
    let commits = 0;
    let rollbacks = 0;
    const app = express();
    registerWp19ReleaseRoutes(app, {
        requireAdmin(req, res, next) {
            if (req.get('x-fixture-admin') !== 'yes') return void res.sendStatus(401);
            const identity = req.get('x-fixture-identity');
            const username = req.get('x-fixture-actor') ?? 'fixture-admin';
            Object.assign(req, {admin:{sub:username, role:'admin'},
                adminAuthMode:identity === 'legacy' ? 'legacy' : 'database',
                adminAccount:identity === 'legacy' ? null : {id:1, username, role:identity === 'non-admin' ? 'viewer' : 'admin',
                    isActive:identity !== 'inactive', mustChangePassword:identity === 'must-change'}});
            next();
        },
        enabled:() => options.enabled ?? true,
        ...(options.executionEnabled === undefined ? {} : {wp19ExecutionEnabled:() => options.executionEnabled}),
        sql:{ISOLATION_LEVEL:{SERIALIZABLE:4}, UniqueIdentifier:{}, Int:{}, MAX:-1,
            DateTime2:{}, Char:() => ({}), NVarChar:() => ({})} as any,
        getDbConnection:async () => {
            connections++;
            return {transaction:() => {
                let section = 0;
                let staged:typeof state;
                let unlock:() => void;
                return {begin:async (isolation:number) => assert.equal(isolation, 4),
                    commit:async () => {
                        if (unlock) {state = staged; unlock();}
                        commits++;
                        if (controls.loseCommitResponse) throw new Error(privateText);
                    },
                    rollback:async () => {unlock?.(); rollbacks++;}, request:() => {
                        const params:Record<string, any> = {};
                        return {input(name:string, _type:unknown, value:unknown) {params[name] = value; return this;},
                            async query(sql:string) {
                                statements.push({sql, params});
                                if (sql.startsWith('SELECT DB_NAME()')) return {recordset:[options.sourceDb
                                    ? {db:'MappedIn3DModels', id:5, sourceId:5} : {db:'MappedIn3DModels_STG', id:6, sourceId:5}]};
                                if (sql.includes('sp_getapplock')) {
                                    if (sql.includes("@LockMode=N'Exclusive'")) {
                                        const previous = tail;
                                        tail = new Promise(resolve => {unlock = resolve;});
                                        await previous;
                                    }
                                    staged = structuredClone(state);
                                    return {recordset:[{lockStatus:0}]};
                                }
                                if (sql.includes('FROM dbo.MapReleaseApprovals')) {
                                    const row = staged.approvals.get(params.approvalId);
                                    return {recordset:row ? [row] : []};
                                }
                                if (sql.includes('INSERT dbo.MapReleaseApprovals')) {
                                    assert.match([...statements].reverse().find(entry => entry.sql.includes('sp_getapplock')).sql,
                                        /@LockMode=N'Exclusive'/);
                                    assert.equal(staged.approvals.has(params.approvalId), false);
                                    staged.approvals.set(params.approvalId, {ApprovalId:params.approvalId, ChannelId:params.channel,
                                        CandidateReleaseId:params.candidate, ApprovalJson:params.approval, RequestSha256:params.requestHash,
                                        ApprovedBy:params.actor, Reason:params.reason, Status:'approved', RunAt:null, ScheduledBy:null});
                                    return {rowsAffected:[1]};
                                }
                                if (sql.includes('UPDATE dbo.MapReleaseApprovals')) {
                                    const row = staged.approvals.get(params.approvalId);
                                    if (!row || row.ChannelId !== params.channel) return {rowsAffected:[0]};
                                    if (sql.includes("SET Status=N'scheduled'")) {
                                        assert.match(sql, /AND Status=N'approved'/);
                                        if (row.Status !== 'approved') return {rowsAffected:[0]};
                                        Object.assign(row, {Status:'scheduled', RunAt:params.runAt, ScheduledBy:params.actor});
                                    } else if (sql.includes("SET Status=N'running'")) {
                                        assert.match(sql, /AND Status=N'scheduled' AND RunAt<=SYSUTCDATETIME\(\)/);
                                        if (row.Status !== 'scheduled' || row.RunAt > controls.now) return {rowsAffected:[0]};
                                        Object.assign(row, {Status:'running', ClaimToken:params.token});
                                    } else {
                                        assert.match(sql, /AND Status=N'running' AND ClaimToken=@token/);
                                        if (controls.loseClaim || row.Status !== 'running' || row.ClaimToken !== params.token) return {rowsAffected:[0]};
                                        Object.assign(row, {Status:params.status, ClaimToken:null, AppliedReleaseId:params.appliedRelease,
                                            AppliedEventId:params.event, RejectedCode:params.rejectedCode});
                                    }
                                    return {rowsAffected:[1]};
                                }
                                if (sql.includes('INSERT dbo.MapReleaseChannels') || sql.includes('UPDATE dbo.MapReleaseChannels')) {
                                    assert.equal(params.expected, staged.revision);
                                    assert.equal(params.previous, staged.head);
                                    if (staged.head === null) assert.match(sql, /WITH\s*\(UPDLOCK,\s*HOLDLOCK\)/i);
                                    else assert.match(sql, /AND Revision=@expected AND ActiveReleaseId=@previous/);
                                    if (controls.loseAssignment) return {rowsAffected:[0]};
                                    staged.head = params.id;
                                    staged.revision++;
                                    return {rowsAffected:[1]};
                                }
                                if (sql.includes('FROM dbo.MapReleaseChannels')) return {recordset:staged.head === null
                                    ? [] : [{ActiveReleaseId:staged.head.toUpperCase(), Revision:staged.revision}]};
                                if (sql.includes('FROM dbo.MapReleases WHERE ReleaseId')) {
                                    const stored = options.stored ?? candidate;
                                    return {recordset:[{
                                    ReleaseId:stored.releaseId, SiteId:stored.siteId, Label:stored.label,
                                    CreatedBy:stored.createdBy, RestoredFromReleaseId:stored.restoredFromReleaseId,
                                    ManifestJson:JSON.stringify(stored.manifest), ManifestSha256:stored.manifestSha256,
                                    SnapshotJson:JSON.stringify(stored.snapshot)}]};
                                }
                                if (sql.includes('INSERT dbo.MapReleases')) {
                                    staged.releases.set(params.id, {...params, snapshot:JSON.parse(params.snapshot)});
                                    return {rowsAffected:[1]};
                                }
                                if (sql.includes('INSERT dbo.MapReleaseEvents')) {
                                    if (controls.failOutbox) throw new Error(privateText);
                                    staged.outbox.push(JSON.parse(params.payload));
                                    return {rowsAffected:[1]};
                                }
                                if (sql.includes('FROM dbo.MapReleaseEvents')) return {recordset:options.auditRows ?? []};
                                const live = options.live ?? snapshot;
                                const sections = [live.source, live.places, live.information, live.taxonomy.categories, live.taxonomy.subcategories,
                                    live.taxonomy.assignments, live.floors.registry, live.floors.translations, live.bindings.geometry,
                                    live.bindings.floors, live.bindings.occupancy, live.operations];
                                if (sql.includes('FOR JSON PATH')) return {recordset:[{rowsJson:JSON.stringify(sections[section++])}]};
                                if (sql.startsWith('SELECT COUNT(*) AS total FROM dbo.AreaList')) return {recordset:[{total:live.places.length}]};
                                throw new Error(privateText);
                            }};
                    }};
            }} as any;
        }
    });
    return {app, statements, controls, state:() => state, connections:() => connections, commits:() => commits, rollbacks:() => rollbacks};
}

function dispatch(app:ReturnType<typeof express>, method:string, path:string, input:object,
    requestHeaders:Record<string, string> = {}) {
    return new Promise<Response>((resolve, reject) => {
        // Dispatch the installed Express route and middleware without opening a socket.
        const layer = app._router.stack.find(layer => layer.route?.methods[method.toLowerCase()] && layer.match(path));
        const headers = new Headers();
        const reqHeaders = {host:'staging.invalid', origin:'http://staging.invalid', 'x-fixture-admin':'yes', ...requestHeaders};
        const req = {method, protocol:'http', params:layer?.params, query:method === 'GET' ? input : {},
            body:method === 'POST' ? input : undefined, get:(name:string) => reqHeaders[name]};
        const res = {statusCode:200, status(code:number) {this.statusCode = code; return this;},
            attachment(filename:string) {headers.set('content-disposition', `attachment; filename="${filename}"`);},
            setHeader(name:string, value:string) {headers.set(name, value);},
            sendStatus(code:number) {resolve(new Response(null, {status:code, headers}));},
            json(data:unknown) {resolve(new Response(JSON.stringify(data), {status:this.statusCode, headers}));}};
        if (!layer) return res.sendStatus(404);
        layer.handle_request(req, res, (error:Error) => error ? reject(error) : res.sendStatus(404));
    });
}

async function serve(app:ReturnType<typeof express>, work:(get:(path:string, query:Record<string, string>,
    authenticated?:boolean) => Promise<Response>) => Promise<void>) {
    await work((path, query, authenticated = true) => dispatch(app, 'GET', path, query,
        authenticated ? {} : {'x-fixture-admin':'no'}));
}

async function approvalBody(app:ReturnType<typeof express>, operation:'rollback'|'publish' = 'rollback', empty = false) {
    const expectedRevision = empty ? 0 : 7;
    const expectedActiveReleaseId = empty ? null : baseId;
    const preview = await dispatch(app, 'GET', previewPath, {...previewQuery, operation, expectedRevision:String(expectedRevision),
        expectedActiveReleaseId:String(expectedActiveReleaseId)});
    assert.equal(preview.status, 200);
    const {approvalPreviewSha256} = await preview.json();
    return {...scope, operation, candidateManifestSha256:candidate.manifestSha256, expectedRevision,
        expectedActiveReleaseId, approvalPreviewSha256, idempotencyKey:approvalId, reason:privateText};
}

const auditRow = (revision:number) => ({
    EventId:eventId.toUpperCase(), ReleaseId:candidateId.toUpperCase(), PreviousReleaseId:baseId.toUpperCase(),
    Revision:revision, CreatedAt:new Date('2026-11-24T02:00:00Z'), Operation:'rollback',
    ManifestSha256:candidate.manifestSha256, SourceAuthorityEpoch:sourceAuthority(snapshot), SafetyEpoch:hashJson([]),
    Actor:privateText, Reason:privateText, PayloadJson:JSON.stringify({credential:privateText}), ClaimToken:privateText
});

test('audit exports an allowlisted revision page from committed outbox history', async () => {
    const db = fixture({auditRows:[auditRow(8), auditRow(9)]});
    await serve(db.app, async get => {
        const response = await get(auditPath, {...scope, afterRevision:'7', limit:'1'});
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('cache-control'), 'no-store');
        assert.equal(response.headers.get('content-disposition'), 'attachment; filename="wp19-release-audit.json"');
        const body = await response.json();
        assert.deepEqual(body, {...scope, formatVersion:1, afterRevision:7, nextAfterRevision:8, events:[{
            eventId, releaseId:candidateId, previousReleaseId:baseId, revision:8, operation:'rollback',
            createdAt:'2026-11-24T02:00:00.000Z', manifestSha256:candidate.manifestSha256,
            sourceAuthorityEpoch:sourceAuthority(snapshot), safetyEpoch:hashJson([])
        }]});
        assert.doesNotMatch(JSON.stringify(body), new RegExp(privateText));
    });
    assert.equal(db.commits(), 1);
    const [select] = db.statements.filter(entry => entry.sql.includes('FROM dbo.MapReleaseEvents'));
    assert.deepEqual(select.params, {channel:'staging', afterRevision:7, pageSize:2});
    assert.match(select.sql, /TOP\s*\(@pageSize\)/i);
    assert.match(select.sql, /SiteId\s*=\s*N'default'.*ChannelId\s*=\s*@channel.*Revision\s*>\s*@afterRevision/s);
    assert.match(select.sql, /ORDER BY Revision/i);
    assert.doesNotMatch(select.sql, /SELECT\s+\*|\$\.(actor|reason)|DeliveredAt|ClaimToken/i);
});

test('audit returns an empty terminal page using bounded defaults', async () => {
    const db = fixture();
    await serve(db.app, async get => {
        const response = await get(auditPath, {...scope, channelId:'internal-test'});
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), {...scope, channelId:'internal-test', formatVersion:1,
            afterRevision:0, nextAfterRevision:null, events:[]});
    });
    assert.deepEqual(db.statements.at(-1)?.params, {channel:'internal-test', afterRevision:0, pageSize:51});
});

test('audit fails closed when a stored field does not match its allowed format', async () => {
    const db = fixture({auditRows:[{...auditRow(8), Operation:privateText}]});
    await serve(db.app, async get => {
        const response = await get(auditPath, scope);
        assert.equal(response.status, 409);
        assert.equal(response.headers.get('content-disposition'), null);
        const body = await response.text();
        assert.match(body, /AUDIT_INTEGRITY/);
        assert.doesNotMatch(body, new RegExp(privateText));
    });
    assert.equal(db.rollbacks(), 1);
});

test('approval preview binds the verified candidate, base and live safety under one shared staging lock', async () => {
    const live = {...snapshot, operations:[{Reason:privateText, IsActive:true}]};
    const db = fixture({live});
    await serve(db.app, async get => {
        const response = await get(previewPath, previewQuery);
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('cache-control'), 'no-store');
        const binding = {formatVersion:1, ...scope, operation:'rollback', candidateReleaseId:candidateId,
            candidateManifestSha256:candidate.manifestSha256, baseReleaseId:baseId, baseRevision:7,
            sourceAuthorityEpoch:sourceAuthority(live), safetyEpoch:hashJson(live.operations)};
        const body = await response.json();
        assert.deepEqual(body, {...binding, approvalPreviewSha256:hashJson(binding), safetyChangedSinceCandidate:true,
            approvalPersisted:false, publicRuntime:false});
        assert.doesNotMatch(JSON.stringify(body), new RegExp(privateText));
        const again = await get(previewPath, previewQuery);
        assert.deepEqual(await again.json(), body);
    });
    assert.equal(db.commits(), 2);
    assert.ok(db.statements.findIndex(entry => entry.sql.includes('sp_getapplock')) <
        db.statements.findIndex(entry => entry.sql.includes('FROM dbo.MapReleaseChannels')));
    assert.doesNotMatch(db.statements.map(entry => entry.sql).join('\n'), /\b(?:INSERT|UPDATE|DELETE|MERGE)\b/i);
});

test('approval preview changes its digest when live safety changes', async () => {
    const current = fixture();
    const changed = fixture({live:{...snapshot, operations:[{RestrictionId:'r-1'}]}});
    const read = async (db:ReturnType<typeof fixture>) => {
        let result:Record<string, unknown>;
        await serve(db.app, async get => {
            const response = await get(previewPath, previewQuery);
            assert.equal(response.status, 200);
            result = await response.json();
        });
        return result;
    };
    const before = await read(current);
    const after = await read(changed);
    assert.match(String(before.approvalPreviewSha256), /^[a-f0-9]{64}$/);
    assert.notEqual(before.approvalPreviewSha256, after.approvalPreviewSha256);
    assert.equal(before.safetyChangedSinceCandidate, false);
    assert.equal(after.safetyChangedSinceCandidate, true);
});

test('approval preview accepts a first publish with an empty base', async () => {
    const db = fixture({head:null});
    await serve(db.app, async get => {
        const response = await get(previewPath, {...previewQuery, operation:'publish', expectedRevision:'0', expectedActiveReleaseId:'null'});
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.equal(body.baseRevision, 0);
        assert.equal(body.baseReleaseId, null);
        assert.equal(body.operation, 'publish');
    });
});

test('approval preview rejects changed candidate, changed head, invalid manifest, review-only candidate and source drift', async () => {
    const reviewOnly = buildRelease({...candidate, wp08Candidate:{operation:'apply', baseReleaseId:baseId,
        baseManifestSha256:candidate.manifestSha256, historyRevision:1}});
    const cases:[ReturnType<typeof fixture>, Record<string, string>, string][] = [
        [fixture(), {...previewQuery, candidateManifestSha256:'f'.repeat(64)}, 'CANDIDATE_HASH_MISMATCH'],
        [fixture(), {...previewQuery, expectedRevision:'6'}, 'RELEASE_CONFLICT'],
        [fixture(), {...previewQuery, expectedActiveReleaseId:candidateId}, 'RELEASE_CONFLICT'],
        [fixture({stored:{...candidate, manifestSha256:'f'.repeat(64)}}), previewQuery, 'RELEASE_INTEGRITY'],
        [fixture({stored:reviewOnly}), {...previewQuery, candidateManifestSha256:reviewOnly.manifestSha256}, 'WP08_REVIEW_CANDIDATE_ONLY'],
        [fixture({live:{...snapshot, source:[{...snapshot.source[0], SourceArtifactId:'changed'}]}}), previewQuery, 'AUTHORITY_CHANGED']
    ];
    for (const [db, query, code] of cases) {
        await serve(db.app, async get => {
            const response = await get(previewPath, query);
            assert.equal(response.status, 409, code);
            assert.equal((await response.json()).code, code);
        });
        assert.equal(db.rollbacks(), 1);
        if (code !== 'AUTHORITY_CHANGED') assert.ok(!db.statements.some(entry => entry.sql.includes('FOR JSON PATH')));
    }
});

test('both routes gate auth, feature and physical database before reading release data', async () => {
    const disabled = fixture({enabled:false});
    await serve(disabled.app, async get => {
        for (const [path, query] of [[auditPath, scope], [previewPath, previewQuery]] as const) {
            assert.equal((await get(path, query, false)).status, 401);
            const response = await get(path, query);
            assert.equal(response.status, 503);
            assert.equal((await response.json()).code, 'WP05_DISABLED');
        }
    });
    assert.equal(disabled.connections(), 0);
    const source = fixture({sourceDb:true});
    await serve(source.app, async get => {
        for (const [path, query] of [[auditPath, scope], [previewPath, previewQuery]] as const) {
            const response = await get(path, query);
            assert.equal(response.status, 503);
            assert.equal((await response.json()).code, 'STAGING_ONLY');
        }
    });
    assert.equal(source.statements.length, 2);
    assert.ok(source.statements.every(entry => entry.sql.startsWith('SELECT DB_NAME()')));
});

test('both routes reject malformed or out-of-scope parameters before connecting', async () => {
    const db = fixture();
    await serve(db.app, async get => {
        for (const query of [{...scope, channelId:'public'}, {...scope, limit:'101'}, {...scope, limit:'0'},
            {...scope, afterRevision:'2147483648'}, {...scope, afterRevision:'0 OR 1=1'}, {...scope, raw:'true'}]) {
            assert.equal((await get(auditPath, query)).status, 400);
        }
        for (const query of [{...previewQuery, operation:'schedule'}, {...previewQuery, channelId:'public'},
            {...previewQuery, candidateManifestSha256:'F'.repeat(64)}, {...previewQuery, expectedRevision:'7.0'},
            {...previewQuery, expectedActiveReleaseId:''}, {...previewQuery, expectedActiveReleaseId:'null'},
            {...previewQuery, reason:privateText}]) {
            assert.equal((await get(previewPath, query)).status, 400);
        }
        assert.equal((await get(previewPath.replace(candidateId, 'invalid'), previewQuery)).status, 400);
    });
    assert.equal(db.connections(), 0);
});

test('approval persists the exact reviewed binding once and replays after later safety changes', async () => {
    const options = {executionEnabled:true, live:snapshot};
    const db = fixture(options);
    const body = await approvalBody(db.app);
    const first = await dispatch(db.app, 'POST', approvalPath, body);
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('cache-control'), 'no-store');
    const approval = await first.json();
    assert.deepEqual(approval, {formatVersion:1, ...scope, candidateReleaseId:candidateId, operation:'rollback',
        candidateManifestSha256:candidate.manifestSha256, baseReleaseId:baseId, baseRevision:7,
        sourceAuthorityEpoch:sourceAuthority(snapshot), safetyEpoch:hashJson([]),
        approvalPreviewSha256:body.approvalPreviewSha256, approvalId, approvalPersisted:true, publicRuntime:false});
    assert.doesNotMatch(JSON.stringify(approval), new RegExp(privateText));
    assert.equal(db.state().approvals.get(approvalId).ApprovedBy, 'fixture-admin');
    assert.equal(db.state().approvals.get(approvalId).Reason, privateText);
    options.live = {...snapshot, operations:[{RestrictionId:'new-restriction'}]};
    assert.deepEqual(await (await dispatch(db.app, 'POST', approvalPath, body)).json(), approval);
    assert.equal((await (await dispatch(db.app, 'POST', approvalPath, {...body, reason:'different'})).json()).code,
        'IDEMPOTENCY_CONFLICT');
    assert.equal((await (await dispatch(db.app, 'POST', approvalPath, body, {'x-fixture-actor':'different'})).json()).code,
        'IDEMPOTENCY_CONFLICT');
    assert.equal(db.state().approvals.size, 1);
    assert.equal(db.state().head, baseId);
});

test('approval revalidates the preview safety and rolls back a stale acknowledgment', async () => {
    const options = {executionEnabled:true, live:snapshot};
    const db = fixture(options);
    const body = await approvalBody(db.app);
    options.live = {...snapshot, operations:[{RestrictionId:'new-restriction'}]};
    const stale = await dispatch(db.app, 'POST', approvalPath, body);
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).code, 'APPROVAL_PREVIEW_CHANGED');
    assert.equal(db.state().approvals.size, 0);
    assert.equal(db.rollbacks(), 1);
    const refreshed = await approvalBody(db.app);
    assert.equal((await dispatch(db.app, 'POST', approvalPath, refreshed)).status, 200);
    assert.equal(db.state().approvals.size, 1);
});

test('WP19 mutations require independent opt-in, admin, same origin and physical staging', async () => {
    const db = fixture();
    const body = await approvalBody(db.app);
    for (const path of [approvalPath, `${workflowPath}/schedule`, `${workflowPath}/run`]) {
        assert.equal((await dispatch(db.app, 'POST', path, body, {'x-fixture-admin':'no'})).status, 401);
        const disabled = await dispatch(db.app, 'POST', path, body);
        assert.equal(disabled.status, 503);
        assert.equal((await disabled.json()).code, 'WP19_EXECUTION_DISABLED');
    }
    assert.equal(db.connections(), 1);
    const authorized = fixture({executionEnabled:true});
    for (const headers of [{origin:'https://other.invalid'}, {origin:'null'}, {'sec-fetch-site':'cross-site'}]) {
        const denied = await dispatch(authorized.app, 'POST', approvalPath, body, headers);
        assert.equal(denied.status, 403);
        assert.equal((await denied.json()).code, 'SAME_ORIGIN_REQUIRED');
    }
    assert.equal((await dispatch(authorized.app, 'POST', approvalPath, {...body, expectedRevision:'7'})).status, 400);
    assert.equal(authorized.connections(), 0);
    const source = fixture({executionEnabled:true, sourceDb:true});
    const denied = await dispatch(source.app, 'POST', approvalPath, body);
    assert.equal(denied.status, 503);
    assert.equal((await denied.json()).code, 'STAGING_ONLY');
    assert.equal(source.statements.length, 1);
});

const schedulePath = `${workflowPath}/schedule`;
const runPath = `${workflowPath}/run`;
const schedule = {...scope, runAt:'2026-11-24T02:01:00.000Z'};

test('all WP19 POSTs require a same-origin Origin and an active database admin with a current password', async () => {
    const db = fixture({executionEnabled:true});
    const body = await approvalBody(db.app);
    for (const [path, input] of [[approvalPath, body], [schedulePath, schedule], [runPath, scope]] as const) {
        for (const origin of [undefined, 'null', 'https://staging.invalid', 'http://other.invalid']) {
            const response = await dispatch(db.app, 'POST', path, input, {origin});
            assert.equal(response.status, 403);
            assert.equal((await response.json()).code, 'SAME_ORIGIN_REQUIRED');
        }
        for (const identity of ['legacy', 'inactive', 'non-admin', 'must-change']) {
            const response = await dispatch(db.app, 'POST', path, input, {'x-fixture-identity':identity});
            assert.equal(response.status, 403);
            assert.equal((await response.json()).code, identity === 'must-change' ? 'PASSWORD_CHANGE_REQUIRED' : 'WP19_DATABASE_ADMIN_REQUIRED');
        }
    }
    assert.equal(db.connections(), 1, 'only the approval preview can obtain a database connection');
    assert.equal(db.state().approvals.size, 0);
});

async function approve(db:ReturnType<typeof fixture>, operation?:'publish'|'rollback', empty = false) {
    const body = await approvalBody(db.app, operation, empty);
    const response = await dispatch(db.app, 'POST', approvalPath, body);
    assert.equal(response.status, 200);
    return body;
}

async function scheduleApproval(db:ReturnType<typeof fixture>) {
    const response = await dispatch(db.app, 'POST', schedulePath, schedule);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {approvalId, ...schedule, status:'scheduled'});
}

test('schedule verifies the stored binding and permits only an exact replay', async () => {
    const options = {executionEnabled:true, live:snapshot};
    const db = fixture(options);
    const absent = await dispatch(db.app, 'POST', schedulePath, schedule);
    assert.equal(absent.status, 404);
    await approve(db);
    const invalid = await dispatch(db.app, 'POST', schedulePath, {...schedule, runAt:'2026-02-29T02:01:00Z'});
    assert.equal(invalid.status, 400);
    assert.equal((await (await dispatch(db.app, 'POST', schedulePath, {...schedule, channelId:'internal-test'})).json()).code,
        'APPROVAL_NOT_FOUND');
    options.live = {...snapshot, operations:[{RestrictionId:'changed'}]};
    const stale = await dispatch(db.app, 'POST', schedulePath, schedule);
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).code, 'APPROVAL_PREVIEW_CHANGED');
    assert.equal(db.state().approvals.get(approvalId).Status, 'approved');
    options.live = snapshot;
    await scheduleApproval(db);
    options.live = {...snapshot, operations:[{RestrictionId:'later'}]};
    await scheduleApproval(db);
    const conflict = await dispatch(db.app, 'POST', schedulePath, {...schedule, runAt:'2026-11-25T02:01:00.000Z'});
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).code, 'SCHEDULE_CONFLICT');
    assert.equal(db.state().head, baseId);
});

test('worker claims only when due and concurrent executions replay one atomic rollback and outbox event', async () => {
    const db = fixture({executionEnabled:true});
    const body = await approve(db);
    const unscheduled = await dispatch(db.app, 'POST', runPath, scope);
    assert.equal(unscheduled.status, 409);
    assert.equal((await unscheduled.json()).code, 'APPROVAL_NOT_SCHEDULED');
    await scheduleApproval(db);
    const before = await dispatch(db.app, 'POST', runPath, scope);
    assert.equal(before.status, 409);
    assert.equal((await before.json()).code, 'APPROVAL_NOT_DUE');
    assert.equal(db.state().approvals.get(approvalId).Status, 'scheduled');
    db.controls.now = new Date(schedule.runAt);
    const responses = await Promise.all([dispatch(db.app, 'POST', runPath, scope), dispatch(db.app, 'POST', runPath, scope)]);
    for (const response of responses) assert.equal(response.status, 200);
    const [first, replay] = await Promise.all(responses.map(response => response.json()));
    assert.deepEqual(first, replay);
    assert.deepEqual(first, {approvalId, status:'applied', releaseId:first.releaseId, eventId:first.eventId,
        assignment:{activeReleaseId:first.releaseId, revision:8}});
    assert.notEqual(first.releaseId, candidateId);
    assert.equal(db.state().head, first.releaseId);
    assert.equal(db.state().releases.size, 1);
    assert.equal(db.state().releases.get(first.releaseId).restored, candidateId);
    assert.deepEqual(db.state().releases.get(first.releaseId).snapshot, candidate.snapshot);
    assert.equal(db.state().outbox.length, 1);
    assert.deepEqual(db.state().outbox[0], {
        ...scope, eventId:first.eventId, releaseId:first.releaseId, previousReleaseId:baseId, revision:8, operation:'rollback',
        reason:privateText, actor:'fixture-admin', manifestSha256:db.state().releases.get(first.releaseId).hash,
        sourceAuthorityEpoch:sourceAuthority(snapshot), safetyEpoch:hashJson([]), approvalId,
        approvedCandidateReleaseId:candidateId, approvedCandidateManifestSha256:candidate.manifestSha256,
        approvalPreviewSha256:body.approvalPreviewSha256
    });
    await scheduleApproval(db);
});

test('worker can publish the exact candidate against an empty staging channel', async () => {
    const db = fixture({executionEnabled:true, head:null});
    await approve(db, 'publish', true);
    await scheduleApproval(db);
    db.controls.now = new Date(schedule.runAt);
    const response = await dispatch(db.app, 'POST', runPath, scope);
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).assignment, {activeReleaseId:candidateId, revision:1});
    assert.equal(db.state().releases.size, 0);
    assert.equal(db.state().outbox[0].manifestSha256, candidate.manifestSha256);
});

test('worker records a terminal rejection before touching release state when authority, safety or base drifts', async () => {
    const cases = [
        {live:{...snapshot, operations:[{RestrictionId:'new-closure'}]}, code:'APPROVAL_PREVIEW_CHANGED'},
        {live:{...snapshot, taxonomy:{...snapshot.taxonomy, categories:[{CategoryID:1}]}}, code:'AUTHORITY_CHANGED'},
        {live:{...snapshot, floors:{...snapshot.floors, translations:[{FloorId:'new-floor'}]}}, code:'AUTHORITY_CHANGED'},
        {live:{...snapshot, source:[{...snapshot.source[0], SourceArtifactId:'other-source'}]}, code:'AUTHORITY_CHANGED'},
        {advanceBase:true, code:'RELEASE_CONFLICT'}
    ];
    for (const {live, advanceBase, code} of cases) {
        const options = {executionEnabled:true, live:snapshot};
        const db = fixture(options);
        await approve(db);
        await scheduleApproval(db);
        db.controls.now = new Date(schedule.runAt);
        if (live) options.live = live;
        if (advanceBase) db.state().revision++;
        const expected = {approvalId, status:'rejected', code};
        const response = await dispatch(db.app, 'POST', runPath, scope);
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), expected);
        options.live = snapshot;
        assert.deepEqual(await (await dispatch(db.app, 'POST', runPath, scope)).json(), expected);
        assert.equal(db.state().head, baseId);
        assert.equal(db.state().outbox.length, 0);
        assert.equal(db.state().releases.size, 0);
    }
});

test('worker rolls back the claim, clone, assignment and outbox on an outbox failure or lost CAS', async () => {
    const db = fixture({executionEnabled:true});
    await approve(db);
    await scheduleApproval(db);
    db.controls.now = new Date(schedule.runAt);
    for (const [failure, status, code] of [
        ['failOutbox', 500, 'WP19_OPERATION_FAILED'], ['loseAssignment', 409, 'RELEASE_CONFLICT'], ['loseClaim', 409, 'APPROVAL_CLAIM_LOST']
    ] as const) {
        db.controls[failure] = true;
        const response = await dispatch(db.app, 'POST', runPath, scope);
        assert.equal(response.status, status);
        const body = await response.json();
        assert.equal(body.code, code);
        assert.doesNotMatch(JSON.stringify(body), new RegExp(privateText));
        assert.equal(db.state().approvals.get(approvalId).Status, 'scheduled');
        assert.equal(db.state().head, baseId);
        assert.equal(db.state().revision, 7);
        assert.equal(db.state().outbox.length, 0);
        assert.equal(db.state().releases.size, 0);
        db.controls[failure] = false;
    }
    assert.equal(db.rollbacks(), 3);
    assert.equal((await dispatch(db.app, 'POST', runPath, scope)).status, 200);
    assert.equal(db.state().outbox.length, 1);
});

test('worker retries an uncertain commit by replaying the stored outcome', async () => {
    const db = fixture({executionEnabled:true});
    await approve(db);
    await scheduleApproval(db);
    db.controls.now = new Date(schedule.runAt);
    db.controls.loseCommitResponse = true;
    const uncertain = await dispatch(db.app, 'POST', runPath, scope);
    assert.equal(uncertain.status, 500);
    db.controls.loseCommitResponse = false;
    const replay = await dispatch(db.app, 'POST', runPath, scope);
    assert.equal(replay.status, 200);
    assert.equal((await replay.json()).eventId, db.state().outbox[0].eventId);
    assert.equal(db.state().outbox.length, 1);
    assert.equal(db.state().revision, 8);
});

test('migration expands only physical staging with constrained approval, claim and replay state', () => {
    const patch = 'database/patches/20261124_wp19_release_approvals.sql';
    const sourcePath = resolve(__dirname, '../..', patch);
    const migration = readFileSync(existsSync(sourcePath) ? sourcePath : resolve(__dirname, '../../..', patch), 'utf8');
    assert.match(migration, /IF DB_NAME\(\).*MappedIn3DModels_STG\s*'\s+OR DB_ID\(\).*DB_ID\(N'MappedIn3DModels'\)/i);
    assert.ok(migration.indexOf('THROW') < migration.indexOf('BEGIN TRANSACTION'));
    assert.match(migration, /sp_getapplock @Resource=N'WP05:site:default',\s*@LockMode=N'Exclusive'/);
    assert.match(migration, /IF OBJECT_ID\(N'dbo.PortalWp19ReleaseApprovals',N'U'\) IS NULL\s+CREATE TABLE/i);
    assert.match(migration, /ApprovalId uniqueidentifier NOT NULL.*PRIMARY KEY/);
    assert.match(migration, /CHECK \(ISJSON\(ApprovalJson\)=1\)/);
    assert.match(migration, /Status=N'running' AND ClaimToken IS NOT NULL/);
    assert.match(migration, /Status=N'applied' AND AppliedReleaseId IS NOT NULL AND AppliedEventId IS NOT NULL/);
    assert.match(migration, /Status=N'rejected' AND AppliedReleaseId IS NULL AND AppliedEventId IS NULL AND RejectedCode IS NOT NULL/);
    assert.match(migration, /BEGIN CATCH\s+IF XACT_STATE\(\)<>0 ROLLBACK;/);
    assert.doesNotMatch(migration, /\b(?:INSERT|UPDATE|DELETE|MERGE|ALTER|DROP)\b/i);
});

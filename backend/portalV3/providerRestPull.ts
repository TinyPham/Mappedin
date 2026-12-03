import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import http from 'node:http';
import type {AddressInfo} from 'node:net';
import {PortalError,id,integer,invalid,object,snapshotDigest} from './model';
import {fixtureMaxBytes,parseFixtureJob,type FixtureSubmission} from './providerFixtureJobs';
import type {ProviderService} from './providerRegistry';

export type RestPullScenario='snapshot'|'timeout'|'malformed';
export type RestPullCommand={runId:string;expectedRevision:number;scenario:RestPullScenario};
export type RestPullPayload={type:'rest-pull-v1';scenario:RestPullScenario;expectedRevision:number;mappingDigest:string;events:unknown[]};

export function parseRestPullCommand(raw:unknown):RestPullCommand {
    const {runId,expectedRevision,scenario}=object(raw,['runId','expectedRevision','scenario']);
    if(scenario!=='snapshot'&&scenario!=='timeout'&&scenario!=='malformed') invalid('Chọn kịch bản REST giả lập.');
    return {runId:id(runId),expectedRevision:integer(expectedRevision,1,2147483647),scenario};
}

export function restPullTargets(services:ProviderService[],providerKey:string) {
    return services.flatMap(({id:serviceId,value})=>{
        const {kind,active,resources}=value;
        if(!active||(kind!=='parking'&&kind!=='hotel')) return [];
        return resources.flatMap(({key:resourceKey,externalRef})=>externalRef?.providerKey===providerKey?
            [{serviceId,kind,resourceKey,externalCode:externalRef.code,mappingHash:snapshotDigest(externalRef)}]:[]);
    });
}

export function restPullMappingDigest(targets:ReturnType<typeof restPullTargets>) {
    return snapshotDigest(targets.map(target=>snapshotDigest(target)).sort());
}

const loopback='127.0.0.1',path='/wp31/snapshot',pullTimeoutMs=1000,maxConcurrentPulls=4;
let activePulls=0;
const invalidResponse=()=>new PortalError(502,'REST_PULL_INVALID_RESPONSE','Phản hồi REST giả lập không hợp lệ.');
const unavailable=()=>new PortalError(503,'REST_PULL_UNAVAILABLE','REST giả lập tạm thời không khả dụng.');

export function restSnapshotBytes(events:unknown[]) {
    return Buffer.from(JSON.stringify({mode:'snapshot',events}));
}

async function readSnapshot(port:number,token:string,signal:AbortSignal):Promise<FixtureSubmission> {
    const response=await new Promise<http.IncomingMessage>((resolve,reject)=>{
        // A dedicated direct connection avoids global agents, environment proxies and automatic redirects.
        const request=http.get({hostname:loopback,port,path,agent:false,signal,maxHeaderSize:8192,
            headers:{Accept:'application/json','X-WP31-Fixture-Key':token}},resolve);
        request.once('error',reject);
    });
    if(response.statusCode===408||response.statusCode===429||response.statusCode>=500) {
        response.destroy();
        throw unavailable();
    }
    if(response.statusCode!==200||response.headers['content-type']!=='application/json'||response.headers['content-encoding']||
        Number(response.headers['content-length'])>fixtureMaxBytes) {
        response.destroy();
        throw invalidResponse();
    }
    const chunks:Buffer[]=[];
    let bytes=0;
    for await(const chunk of response) {
        bytes+=chunk.length;
        if(bytes>fixtureMaxBytes) throw invalidResponse();
        chunks.push(chunk);
    }
    try {
        const body=object(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks))),['mode','events']);
        if(body.mode!=='snapshot') throw invalidResponse();
        return parseFixtureJob(body).submission;
    } catch {
        throw invalidResponse();
    }
}

export async function pullRestFixture(scenario:RestPullScenario,events:unknown[],attempt:number) {
    if(activePulls>=maxConcurrentPulls) throw unavailable();
    const token=randomUUID();
    const body=scenario==='malformed'?Buffer.from('{"mode":"snapshot","events":{}}'):restSnapshotBytes(events);
    if(body.length>fixtureMaxBytes) throw invalidResponse();
    const server=http.createServer({maxHeaderSize:8192},(req,res)=>{
        if(req.method!=='GET'||req.url!==path||req.headers['x-wp31-fixture-key']!==token) {
            res.writeHead(404,{Connection:'close'}).end();
            return;
        }
        if(scenario==='timeout'&&attempt===1) return;
        res.writeHead(200,{'Content-Type':'application/json','Content-Length':body.length,Connection:'close'}).end(body);
    });
    server.maxConnections=maxConcurrentPulls;
    const signal=AbortSignal.timeout(pullTimeoutMs);
    activePulls++;
    try {
        const listening=once(server,'listening',{signal});
        server.listen({host:loopback,port:0,backlog:1,exclusive:true,signal});
        await listening;
        return await readSnapshot((server.address() as AddressInfo).port,token,signal);
    } catch(error) {
        if(signal.aborted) throw new PortalError(504,'REST_PULL_TIMEOUT','REST giả lập quá thời gian chờ.');
        if(error instanceof PortalError) throw error;
        throw unavailable();
    } finally {
        await new Promise<void>(resolve=>{
            server.close(()=>resolve());
            server.closeAllConnections();
        });
        activePulls--;
    }
}

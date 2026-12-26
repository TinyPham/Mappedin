import type { Express, Request, Response, RequestHandler } from 'express';
import {getDbConnection, sql} from '../db';
import {getCategoryTree} from '../categoryTreeRepository';
import {listKioskDevices} from './kioskRepository';
import {normalizeKioskId, KioskValidationError} from './kioskValidation';
import {portalWriteAuthorizer, PortalWritePermissionError} from '../auth/portalPermissions';

type Item = {key:string; enabled:boolean};
type Group = {name:string; kiosks:string[]; items:Item[]};
type Config = {revision:number; items:Item[]; groups:Group[]};
const initial:Config = {
  revision:0, groups:[],
  items:['sub:101','cat:8','sub:164','sub:60'].map(key=>({key,enabled:true}))
};

export function resolveShortcuts(config:Config, kioskId?:string) {
  const group = kioskId && config.groups.find(g=>g.kiosks.includes(normalizeKioskId(kioskId)));
  return (group ? group.items : config.items).filter(item=>item.enabled).map(item=>item.key);
}

export function parseShortcuts(body:any, tree:any[], devices:{kioskId:string}[]):Config {
  const invalid = (msg:string):never=>{throw new KioskValidationError(msg)};
  const allowed = new Set(tree.flatMap(c=>['cat:'+c.id,...c.subcategories.map(s=>'sub:'+s.id)]));
  const known = new Set(devices.map(d=>normalizeKioskId(d.kioskId)));
  const assigned = new Set<string>(), names = new Set<string>();
  function items(list:any):Item[] {
    if (!Array.isArray(list)||list.length>4) invalid('Tối đa 4 lối tắt cho mỗi cấu hình.');
    const seen = new Set<string>();
    return list.map(item=>{
      if (!allowed.has(item?.key)||typeof item.enabled!=='boolean') invalid('Danh mục không hợp lệ. Vui lòng chọn lại.');
      if (seen.has(item.key)) invalid('Không được trùng lối tắt.');
      seen.add(item.key);
      return {key:item.key,enabled:item.enabled};
    });
  }
  if (!Number.isSafeInteger(body?.revision)||body.revision<0||body.revision>=2147483647||
      !Array.isArray(body.groups)||body.groups.length>100) invalid('Cấu hình không hợp lệ.');
  const groups = body.groups.map(g=>{
    const name = typeof g?.name==='string'?g.name.trim():'';
    const key = name.toLocaleLowerCase('vi');
    if (!name||name.length>80||names.has(key)) invalid('Tên nhóm phải riêng biệt, dài từ 1 đến 80 ký tự.');
    names.add(key);
    if (!Array.isArray(g.kiosks)) invalid('Thiếu danh sách kiosk.');
    const kiosks = g.kiosks.map(value=>{
      const id = normalizeKioskId(value);
      if (!known.has(id)||assigned.has(id)) invalid('Kiosk không tồn tại hoặc được chọn nhiều lần.');
      assigned.add(id);
      return id;
    });
    return {name,kiosks,items:items(g.items)};
  });
  return {revision:body.revision,items:items(body.items),groups};
}

// An installation without a saved configuration can serve defaults without writing to SQL.
export async function readShortcuts(db:any):Promise<Config> {
  const result = await db.request().query(`
    IF OBJECT_ID(N'dbo.MapShortcutConfig',N'U') IS NOT NULL
      SELECT Revision, Payload FROM dbo.MapShortcutConfig WHERE Id=1`);
  const row = result.recordset?.[0];
  return row ? {...JSON.parse(row.Payload),revision:row.Revision} : initial;
}

export async function saveShortcuts(db:any, config:Config, actor:string) {
  const result = await db.request().input('revision',sql.Int,config.revision)
    .input('payload',sql.NVarChar(sql.MAX),JSON.stringify({items:config.items,groups:config.groups}))
    .input('actor',sql.NVarChar(200),actor).query(`
    SET XACT_ABORT ON;
    BEGIN TRANSACTION;
    DECLARE @lock int;
    EXEC @lock=sys.sp_getapplock @Resource='MapShortcutConfig',@LockMode='Exclusive',@LockOwner='Transaction',@LockTimeout=5000;
    IF @lock<0 THROW 51010,'Shortcut lock failed',1;
    IF OBJECT_ID(N'dbo.MapShortcutConfig',N'U') IS NULL
      CREATE TABLE dbo.MapShortcutConfig (
        Id tinyint PRIMARY KEY CHECK(Id=1), Revision int NOT NULL, Payload nvarchar(max) NOT NULL,
        UpdatedBy nvarchar(200) NOT NULL, UpdatedAt datetime2 NOT NULL);
    IF @revision=0 AND NOT EXISTS(SELECT 1 FROM dbo.MapShortcutConfig WHERE Id=1)
      INSERT dbo.MapShortcutConfig(Id,Revision,Payload,UpdatedBy,UpdatedAt) VALUES(1,1,@payload,@actor,SYSUTCDATETIME());
    ELSE
      UPDATE dbo.MapShortcutConfig SET Revision=Revision+1,Payload=@payload,UpdatedBy=@actor,UpdatedAt=SYSUTCDATETIME()
        WHERE Id=1 AND Revision=@revision;
    DECLARE @saved int=@@ROWCOUNT;
    COMMIT TRANSACTION;
    SELECT @saved AS saved;`);
  return result.recordset[0].saved===1;
}

export function registerShortcutRoutes(app:Express, requireAdmin:RequestHandler, adminOnly=false, writable=true) {
  const handler = (run:(req:Request & {admin?:{sub:string}},res:Response,db:import('mssql').ConnectionPool)=>Promise<unknown>):RequestHandler=>async(req,res)=>{
    res.set('Cache-Control','no-store');
    try {
      const db=await getDbConnection();
      if(!db) return void res.status(503).json({error:'Chưa kết nối cơ sở dữ liệu.'});
      await run(req,res,db);
    } catch(e) {
      if(e instanceof PortalWritePermissionError) return void res.status(e.status).json({error:e.message});
      if(e instanceof KioskValidationError) return void res.status(400).json({error:e.message});
      console.error('[Shortcuts]',e);
      res.status(500).json({error:'Không thể đọc hoặc lưu lối tắt bản đồ.'});
    }
  };
  if(!adminOnly) app.get('/api/map-shortcuts',handler(async(req,res,db)=>{
    const id=req.query.kioskId===undefined?undefined:normalizeKioskId(req.query.kioskId);
    res.json({keys:resolveShortcuts(await readShortcuts(db),id)});
  }));
  app.get('/api/admin/map-shortcuts',requireAdmin,handler(async(_req,res,db)=>{
    res.json({config:await readShortcuts(db),tree:await getCategoryTree(db),writable});
  }));
  if(writable) app.put('/api/admin/map-shortcuts',requireAdmin,handler(async(req,res,db)=>{
    portalWriteAuthorizer(req,'kiosks')?.('edit');
    const config=parseShortcuts(req.body,await getCategoryTree(db),await listKioskDevices());
    if(!await saveShortcuts(db,config,String(req.admin.sub)))
      return res.status(409).json({error:'Cấu hình đã thay đổi. Hãy tải lại trước khi lưu.'});
    res.json({...config,revision:config.revision+1});
  }));
}

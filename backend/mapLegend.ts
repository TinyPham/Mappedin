import type {Express, RequestHandler, Request, Response} from 'express';
import type {ConnectionPool} from 'mssql';
import {getDbConnection,sql} from './db';
import {fetchAreaColorMap} from './areaColorRepository';
import {portalWriteAuthorizer,PortalWritePermissionError} from './auth/portalPermissions';
import labels from './mapLegendLabels.json';

type Legend = {revision:number;hidden:string[]};
export function validLegend(value:any):value is Legend {
  return Number.isInteger(value?.revision) && value.revision>=0 && value.revision<2147483647 &&
    Array.isArray(value.hidden) && value.hidden.length<=Object.keys(labels).length &&
    new Set(value.hidden).size===value.hidden.length &&
    value.hidden.every((id:unknown)=>typeof id==='string' && Object.prototype.hasOwnProperty.call(labels,id));
}

export async function readLegend(db:ConnectionPool):Promise<Legend> {
  const result=await db.request().query(`
    IF OBJECT_ID(N'dbo.MapLegendVisibility',N'U') IS NOT NULL
      SELECT Revision,HiddenGroups FROM dbo.MapLegendVisibility WHERE Id=1;`);
  const row=result.recordset?.[0];
  return row ? {revision:row.Revision,hidden:JSON.parse(row.HiddenGroups)} : {revision:0,hidden:[]};
}

// Only visibility is stored here. Colour changes continue to use AreaColorOverrides.
export async function writeLegend(db:ConnectionPool,config:Legend,actor:string) {
  const result=await db.request().input('revision',sql.Int,config.revision)
    .input('hidden',sql.NVarChar(2000),JSON.stringify(config.hidden))
    .input('actor',sql.NVarChar(200),actor).query(`
      SET XACT_ABORT ON;
      BEGIN TRANSACTION;
      DECLARE @lock int;
      EXEC @lock=sys.sp_getapplock @Resource='MapLegendVisibility',@LockMode='Exclusive',@LockOwner='Transaction',@LockTimeout=5000;
      IF @lock<0 THROW 51010,'Legend lock failed',1;
      IF OBJECT_ID(N'dbo.MapLegendVisibility',N'U') IS NULL
        CREATE TABLE dbo.MapLegendVisibility (
          Id tinyint PRIMARY KEY CHECK(Id=1),Revision int NOT NULL,HiddenGroups nvarchar(2000) NOT NULL,
          UpdatedBy nvarchar(200) NOT NULL,UpdatedAt datetime2 NOT NULL);
      IF @revision=0 AND NOT EXISTS(SELECT 1 FROM dbo.MapLegendVisibility WHERE Id=1)
        INSERT dbo.MapLegendVisibility(Id,Revision,HiddenGroups,UpdatedBy,UpdatedAt)
        VALUES(1,1,@hidden,@actor,SYSUTCDATETIME());
      ELSE
        UPDATE dbo.MapLegendVisibility SET Revision=Revision+1,HiddenGroups=@hidden,UpdatedBy=@actor,UpdatedAt=SYSUTCDATETIME()
        WHERE Id=1 AND Revision=@revision;
      DECLARE @saved int=@@ROWCOUNT;
      COMMIT TRANSACTION;
      SELECT @saved AS saved;`);
  return result.recordset[0].saved===1;
}

export function registerLegendRoutes(app:Express,requireAdmin:RequestHandler,adminOnly=false,writable=true) {
  const route=(fn:(db:ConnectionPool,req:Request,res:Response)=>Promise<unknown>):RequestHandler=>async(req,res)=>{
    res.set('Cache-Control','no-store');
    try {
      const db=await getDbConnection();
      if(!db) return void res.status(503).json({error:'Không có kết nối cơ sở dữ liệu.'});
      await fn(db,req,res);
    }catch(error){
      if(error instanceof PortalWritePermissionError)return void res.status(error.status).json({error:error.message});
      console.error('[Map legend]',error);
      res.status(500).json({error:'Không thể cập nhật chú thích bản đồ.'});
    }
  };
  if(!adminOnly)app.get('/api/map-legend',route(async(db,_req,res)=>{
    const [config,areaColors]=await Promise.all([readLegend(db),fetchAreaColorMap(db)]);
    res.json({...config,areaColors});
  }));
  app.get('/api/admin/map-legend',requireAdmin,route(async(db,_req,res)=>{
    res.json({...await readLegend(db),writable});
  }));
  if(writable)app.put('/api/admin/map-legend',requireAdmin,route(async(db,req,res)=>{
    portalWriteAuthorizer(req,'floors')?.('edit');
    if(!validLegend(req.body))return res.status(400).json({error:'Cấu hình chú thích không hợp lệ.'});
    if(!await writeLegend(db,req.body,String((req as any).admin.sub)))
      return res.status(409).json({error:'Chú thích đã thay đổi. Vui lòng tải lại trước khi lưu.'});
    res.json({revision:req.body.revision+1,hidden:req.body.hidden});
  }));
}

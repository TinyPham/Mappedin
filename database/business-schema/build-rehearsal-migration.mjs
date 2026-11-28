import {readFileSync} from 'node:fs';
const mapping = JSON.parse(readFileSync(new URL('./table-map.json', import.meta.url), 'utf8'));
const entries = Object.entries(mapping);
const [flag, identity, ...extra] = process.argv.slice(2);
const targets = {
  '--production': {database:'MappedIn3DModels', environment:'production'},
  '--production-rehearsal': {database:'MappedIn3DModels_PORTAL_PRODUCTION_REHEARSAL', environment:'production'},
};
const target = flag === undefined ? {database:'MappedIn3DModels_PORTAL_SCHEMA_REHEARSAL',environment:'rehearsal'} : targets[flag];
if (!target || extra.length || (flag && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(identity ?? ''))) {
  throw Error('Usage: node build-rehearsal-migration.mjs [--production|--production-rehearsal <deployment UUID>]');
}
const sourceGuard = flag === '--production' ? "OR DB_ID()<>ISNULL(DB_ID(N'MappedIn3DModels'),-1)" : "OR DB_ID()=ISNULL(DB_ID(N'MappedIn3DModels'),-1)";
const markerFilter = identity ? " AND DeploymentId=CONVERT(uniqueidentifier,'"+identity+"')" : '';

const values = entries.map(([oldName,newName]) => "(N'"+oldName+"',N'"+newName+"')").join(',\n');
const columns = [
  ['ContentDrafts','Kind','EntityType'],
  ['ContentDrafts','ValueJson','ContentJson'],
  ['AuditLogs','Kind','EntityType'],
  ['UsageMetrics','Kind','EventType'],
  ['Providers','ValueJson','ProfileJson'],
  ['BookingRequests','ValueJson','BookingJson'],
  ['ServiceTemplates','ValueJson','TemplateJson'],
  ['EngagementTestSubjects','ValueJson','SubjectJson'],
];
const colValues = columns.map(([table,oldName,newName]) =>
  "(N'"+table+"',N'"+oldName+"',N'"+newName+"')").join(',\n');
process.stdout.write(`SET NOCOUNT ON;
SET XACT_ABORT ON;
IF DB_NAME() COLLATE Latin1_General_100_BIN2 <> N'${target.database}'
 ${sourceGuard}
 OR DB_ID()=ISNULL(DB_ID(N'MappedIn3DModels_STG'),-1)
 OR DB_ID()=ISNULL(DB_ID(N'MappedIn3DModels_PORTAL_REHEARSAL'),-1)
 THROW 51950,'Exact reviewed database required',1;
BEGIN TRY
 BEGIN TRANSACTION;
 DECLARE @lock int;
 EXEC @lock=sys.sp_getapplock @Resource=N'WP05:site:default',@LockMode=N'Exclusive',@LockOwner=N'Transaction',@LockTimeout=15000;
 IF @lock<0 THROW 51951,'Could not obtain schema migration lock',1;
 DECLARE @map table (OldName sysname PRIMARY KEY, NewName sysname UNIQUE);
 INSERT @map VALUES
${values};
 IF OBJECT_ID(N'dbo.DeploymentIdentity',N'U') IS NOT NULL
 BEGIN
   IF NOT EXISTS (SELECT 1 FROM dbo.DeploymentIdentity WHERE SingletonId=1 AND Environment=N'${target.environment}'${markerFilter})
       THROW 51952,'Deployment marker mismatch',1;
   IF EXISTS(SELECT 1 FROM @map WHERE OBJECT_ID(N'dbo.'+NewName,N'U') IS NULL OR OBJECT_ID(N'dbo.'+OldName,N'U') IS NOT NULL)
       OR OBJECT_ID(N'dbo.PlanningDocuments',N'U') IS NULL OR OBJECT_ID(N'dbo.PlanningRevisions',N'U') IS NULL
       OR OBJECT_ID(N'dbo.PortalFloorPlanningHead',N'U') IS NOT NULL OR OBJECT_ID(N'dbo.PortalFloorPlanningAudit',N'U') IS NOT NULL
       OR OBJECT_ID(N'dbo.PortalCategoryPlanningHead',N'U') IS NOT NULL OR OBJECT_ID(N'dbo.PortalCategoryPlanningAudit',N'U') IS NOT NULL
       THROW 51953,'Incomplete business schema',1;
   DECLARE @expectedColumns table(TableName sysname,OldName sysname,NewName sysname);
   INSERT @expectedColumns VALUES
${colValues};
   IF EXISTS(SELECT 1 FROM @expectedColumns WHERE COL_LENGTH(N'dbo.'+TableName,NewName) IS NULL OR COL_LENGTH(N'dbo.'+TableName,OldName) IS NOT NULL)
       OR (SELECT COUNT(*) FROM sys.tables WHERE NOT (schema_id=SCHEMA_ID(N'dbo') AND name IN (N'AdminUserPermissionAudit',N'StoreGroups',N'StoreGroupMembers',N'StoreAccessPlaceGrants',N'StoreAccessGroupGrants',N'StoreAccessAudit',N'ScopedCampaigns')))<>82
       THROW 51953,'Incomplete business schema columns or table count',1;
   COMMIT TRANSACTION;
   RETURN;
 END;
 IF OBJECT_ID(N'dbo.PortalRuntimeIdentity',N'U') IS NULL THROW 51954,'Original deployment marker missing',1;
 IF NOT EXISTS(SELECT 1 FROM dbo.PortalRuntimeIdentity WHERE SingletonId=1 AND Environment=N'${target.environment}'${markerFilter})
     THROW 51955,'Wrong deployment environment',1;
 IF EXISTS(SELECT 1 FROM @map WHERE OBJECT_ID(N'dbo.'+OldName,N'U') IS NULL OR OBJECT_ID(N'dbo.'+NewName) IS NOT NULL)
     THROW 51956,'Expected original table names and unused destination names',1;
 IF (SELECT COUNT(*) FROM sys.tables)<>84 THROW 51956,'Expected 84 original tables',1;
 IF OBJECT_ID(N'dbo.PlanningDocuments') IS NOT NULL OR OBJECT_ID(N'dbo.PlanningRevisions') IS NOT NULL
     THROW 51957,'Planning target already exists',1;
 DECLARE @triggers table (OriginalName sysname PRIMARY KEY, NewName sysname, Definition nvarchar(max), Disabled bit);
 INSERT @triggers
 SELECT tr.name,tr.name,sm.definition,tr.is_disabled
 FROM sys.triggers tr JOIN sys.sql_modules sm ON sm.object_id=tr.object_id
 JOIN @map m ON OBJECT_ID(N'dbo.'+m.OldName,N'U')=tr.parent_id;
 IF (SELECT COUNT(*) FROM @triggers)<>7 OR EXISTS(SELECT 1 FROM @triggers WHERE Definition IS NULL)
     THROW 51958,'Unexpected trigger inventory',1;
 IF EXISTS (SELECT 1 FROM sys.sql_modules sm JOIN sys.objects o ON o.object_id=sm.object_id
    WHERE EXISTS(SELECT 1 FROM @map m WHERE CHARINDEX(N'dbo.'+m.OldName,sm.definition)>0)
    AND NOT EXISTS(SELECT 1 FROM @triggers tr WHERE tr.OriginalName=o.name))
     THROW 51959,'Unreviewed dependent SQL module',1;
 DECLARE @old sysname,@new sysname,@qualified nvarchar(776),@name sysname,@definition nvarchar(max),@disabled bit;
 DECLARE table_names CURSOR LOCAL FAST_FORWARD FOR SELECT OldName,NewName FROM @map ORDER BY LEN(OldName) DESC,OldName;
 OPEN table_names;
 FETCH NEXT FROM table_names INTO @old,@new;
 WHILE @@FETCH_STATUS=0
 BEGIN
   UPDATE @triggers SET NewName=REPLACE(NewName,@old,@new),Definition=REPLACE(Definition,@old,@new);
   SET @qualified=N'dbo.'+QUOTENAME(@old);
   EXEC sys.sp_rename @qualified,@new,N'OBJECT';
   FETCH NEXT FROM table_names INTO @old,@new;
 END;
 CLOSE table_names;
 DEALLOCATE table_names;
 DECLARE trigger_names CURSOR LOCAL FAST_FORWARD FOR SELECT OriginalName,NewName,Definition,Disabled FROM @triggers;
 OPEN trigger_names;
 FETCH NEXT FROM trigger_names INTO @old,@new,@definition,@disabled;
 WHILE @@FETCH_STATUS=0
 BEGIN
   SET @qualified=N'DROP TRIGGER dbo.'+QUOTENAME(@old);
   EXEC sys.sp_executesql @qualified;
   EXEC sys.sp_executesql @definition;
   IF @disabled=1 BEGIN
     SET @qualified=N'DISABLE TRIGGER dbo.'+QUOTENAME(@new)+N' ON '+QUOTENAME(OBJECT_SCHEMA_NAME((SELECT parent_id FROM sys.triggers WHERE name=@new)))+N'.'+QUOTENAME(OBJECT_NAME((SELECT parent_id FROM sys.triggers WHERE name=@new)));
     EXEC sys.sp_executesql @qualified;
   END;
   FETCH NEXT FROM trigger_names INTO @old,@new,@definition,@disabled;
 END;
 CLOSE trigger_names;
 DEALLOCATE trigger_names;
 -- Rename explicit constraints/indexes whose names refer to old table names.
 DECLARE @objects table (ObjectId int PRIMARY KEY, OldName sysname, NewName sysname);
 INSERT @objects SELECT o.object_id,o.name,o.name FROM sys.objects o
 JOIN @map m ON OBJECT_ID(N'dbo.'+m.NewName,N'U')=o.parent_object_id
 WHERE o.type IN ('PK','UQ','F','C','D') AND o.is_ms_shipped=0;
 DECLARE object_map CURSOR LOCAL FAST_FORWARD FOR SELECT OldName,NewName FROM @map ORDER BY LEN(OldName) DESC,OldName;
 OPEN object_map;
 FETCH NEXT FROM object_map INTO @old,@new;
 WHILE @@FETCH_STATUS=0
 BEGIN
   UPDATE @objects SET NewName=REPLACE(NewName,@old,@new) WHERE CHARINDEX(@old,NewName)>0;
   FETCH NEXT FROM object_map INTO @old,@new;
 END;
 CLOSE object_map;
 DEALLOCATE object_map;
 DECLARE object_names CURSOR LOCAL FAST_FORWARD FOR SELECT OldName,NewName FROM @objects WHERE OldName<>NewName;
 OPEN object_names;
 FETCH NEXT FROM object_names INTO @old,@new;
 WHILE @@FETCH_STATUS=0
 BEGIN
   SET @qualified=N'dbo.'+QUOTENAME(@old);
   EXEC sys.sp_rename @qualified,@new,N'OBJECT';
   FETCH NEXT FROM object_names INTO @old,@new;
 END;
 CLOSE object_names;
 DEALLOCATE object_names;
 DECLARE @indexes table (TableName sysname,IndexId int,OldName sysname,NewName sysname,PRIMARY KEY(TableName,IndexId));
 INSERT @indexes SELECT t.name,i.index_id,i.name,i.name FROM sys.indexes i JOIN sys.tables t ON i.object_id=t.object_id
 JOIN @map m ON m.NewName=t.name WHERE i.name IS NOT NULL AND i.is_primary_key=0 AND i.is_unique_constraint=0;
 DECLARE index_map CURSOR LOCAL FAST_FORWARD FOR SELECT OldName,NewName FROM @map ORDER BY LEN(OldName) DESC,OldName;
 OPEN index_map;
 FETCH NEXT FROM index_map INTO @old,@new;
 WHILE @@FETCH_STATUS=0
 BEGIN
   UPDATE @indexes SET NewName=REPLACE(NewName,@old,@new) WHERE CHARINDEX(@old,NewName)>0;
   FETCH NEXT FROM index_map INTO @old,@new;
 END;
 CLOSE index_map;
 DEALLOCATE index_map;
 DECLARE index_names CURSOR LOCAL FAST_FORWARD FOR SELECT TableName,OldName,NewName FROM @indexes WHERE OldName<>NewName;
 OPEN index_names;
 FETCH NEXT FROM index_names INTO @name,@old,@new;
 WHILE @@FETCH_STATUS=0
 BEGIN
   SET @qualified=N'dbo.'+QUOTENAME(@name)+N'.'+QUOTENAME(@old);
   EXEC sys.sp_rename @qualified,@new,N'INDEX';
   FETCH NEXT FROM index_names INTO @name,@old,@new;
 END;
 CLOSE index_names;
 DEALLOCATE index_names;
 -- Consolidate floor/category planning, preserving independent revision and request keys.
 CREATE TABLE dbo.PlanningDocuments(
   SiteId nvarchar(50) NOT NULL CHECK(SiteId=N'default'),
   PlanType varchar(12) NOT NULL CHECK(PlanType IN ('floor','category')),
   Revision int NOT NULL CHECK(Revision>=1),
   PlanJson nvarchar(max) NOT NULL CHECK(ISJSON(PlanJson)=1),
   PlanHash char(64) NOT NULL,
   CONSTRAINT PK_PlanningDocuments PRIMARY KEY(SiteId,PlanType)
 );
 CREATE TABLE dbo.PlanningRevisions(
   SiteId nvarchar(50) NOT NULL,
   PlanType varchar(12) NOT NULL,
   Revision int NOT NULL CHECK(Revision>=1),
   RequestId uniqueidentifier NOT NULL,
   RequestHash char(64) NOT NULL,
   PlanJson nvarchar(max) NOT NULL CHECK(ISJSON(PlanJson)=1),
   PlanHash char(64) NOT NULL,
   ChangeJson nvarchar(max) NOT NULL CHECK(ISJSON(ChangeJson)=1),
   Actor nvarchar(200) NOT NULL,
   CreatedAt datetime2(3) NOT NULL DEFAULT SYSUTCDATETIME(),
   CONSTRAINT PK_PlanningRevisions PRIMARY KEY(SiteId,PlanType,Revision),
   CONSTRAINT UQ_PlanningRevisions_Request UNIQUE(SiteId,PlanType,RequestId),
   CONSTRAINT FK_PlanningRevisions_Document FOREIGN KEY(SiteId,PlanType) REFERENCES dbo.PlanningDocuments(SiteId,PlanType)
 );
 INSERT dbo.PlanningDocuments(SiteId,PlanType,Revision,PlanJson,PlanHash)
 SELECT SiteId,'floor',Revision,DocumentJson,DocumentSha256 FROM dbo.PortalFloorPlanningHead
 UNION ALL SELECT SiteId,'category',Revision,DocumentJson,DocumentSha256 FROM dbo.PortalCategoryPlanningHead;
 INSERT dbo.PlanningRevisions(SiteId,PlanType,Revision,RequestId,RequestHash,PlanJson,PlanHash,ChangeJson,Actor,CreatedAt)
 SELECT SiteId,'floor',Revision,RequestId,RequestSha256,DocumentJson,DocumentSha256,DeltaJson,Actor,CreatedAt FROM dbo.PortalFloorPlanningAudit
 UNION ALL SELECT SiteId,'category',Revision,RequestId,RequestSha256,DocumentJson,DocumentSha256,DeltaJson,Actor,CreatedAt FROM dbo.PortalCategoryPlanningAudit;
 IF (SELECT COUNT_BIG(*) FROM dbo.PlanningDocuments)<>(SELECT COUNT_BIG(*) FROM dbo.PortalFloorPlanningHead)+(SELECT COUNT_BIG(*) FROM dbo.PortalCategoryPlanningHead)
 OR (SELECT COUNT_BIG(*) FROM dbo.PlanningRevisions)<>(SELECT COUNT_BIG(*) FROM dbo.PortalFloorPlanningAudit)+(SELECT COUNT_BIG(*) FROM dbo.PortalCategoryPlanningAudit)
     THROW 51960,'Planning row count mismatch',1;
 DROP TABLE dbo.PortalFloorPlanningAudit,dbo.PortalCategoryPlanningAudit;
 DROP TABLE dbo.PortalFloorPlanningHead,dbo.PortalCategoryPlanningHead;
 DECLARE @columns table(TableName sysname,OldName sysname,NewName sysname,PRIMARY KEY(TableName,OldName));
 INSERT @columns VALUES
${colValues};
 -- SQL Server blocks renames of columns referenced in CHECK expressions.
 -- Preserve the checks and their validated/enabled status in this transaction.
 DECLARE @checks table(TableName sysname,CheckName sysname,Definition nvarchar(max),Disabled bit,Untrusted bit,NotForReplication bit,PRIMARY KEY(TableName,CheckName));
 INSERT @checks SELECT DISTINCT t.name,c.name,c.definition,c.is_disabled,c.is_not_trusted,c.is_not_for_replication
 FROM sys.check_constraints c JOIN sys.tables t ON t.object_id=c.parent_object_id
 JOIN @columns m ON m.TableName=t.name AND CHARINDEX(QUOTENAME(m.OldName),c.definition)>0;
 DECLARE column_checks CURSOR LOCAL FAST_FORWARD FOR SELECT TableName,CheckName FROM @checks;
 OPEN column_checks; FETCH NEXT FROM column_checks INTO @name,@old;
 WHILE @@FETCH_STATUS=0 BEGIN
   SET @qualified=N'ALTER TABLE dbo.'+QUOTENAME(@name)+N' DROP CONSTRAINT '+QUOTENAME(@old);
   EXEC sys.sp_executesql @qualified;
   FETCH NEXT FROM column_checks INTO @name,@old;
 END;
 CLOSE column_checks; DEALLOCATE column_checks;
 DECLARE column_names CURSOR LOCAL FAST_FORWARD FOR SELECT TableName,OldName,NewName FROM @columns;
 OPEN column_names; FETCH NEXT FROM column_names INTO @name,@old,@new;
 WHILE @@FETCH_STATUS=0 BEGIN
   UPDATE @checks SET Definition=REPLACE(Definition,QUOTENAME(@old),QUOTENAME(@new)) WHERE TableName=@name;
   SET @qualified=N'dbo.'+QUOTENAME(@name)+N'.'+QUOTENAME(@old);
   EXEC sys.sp_rename @qualified,@new,N'COLUMN';
   FETCH NEXT FROM column_names INTO @name,@old,@new;
 END;
 CLOSE column_names; DEALLOCATE column_names;
 DECLARE @untrusted bit,@replication bit,@command nvarchar(max);
 DECLARE recreate_checks CURSOR LOCAL FAST_FORWARD FOR SELECT TableName,CheckName,Definition,Disabled,Untrusted,NotForReplication FROM @checks;
 OPEN recreate_checks; FETCH NEXT FROM recreate_checks INTO @name,@old,@definition,@disabled,@untrusted,@replication;
 WHILE @@FETCH_STATUS=0 BEGIN
   SET @command=N'ALTER TABLE dbo.'+QUOTENAME(@name)+CASE WHEN @untrusted=1 THEN N' WITH NOCHECK' ELSE N' WITH CHECK' END
     +N' ADD CONSTRAINT '+QUOTENAME(@old)+N' CHECK '+CASE WHEN @replication=1 THEN N'NOT FOR REPLICATION ' ELSE N'' END+@definition;
   EXEC sys.sp_executesql @command;
   IF @disabled=1 BEGIN
     SET @command=N'ALTER TABLE dbo.'+QUOTENAME(@name)+N' NOCHECK CONSTRAINT '+QUOTENAME(@old);
     EXEC sys.sp_executesql @command;
   END;
   FETCH NEXT FROM recreate_checks INTO @name,@old,@definition,@disabled,@untrusted,@replication;
 END;
 CLOSE recreate_checks; DEALLOCATE recreate_checks;
 IF (SELECT COUNT(*) FROM sys.tables)<>82 THROW 51961,'Unexpected resulting table count',1;
 COMMIT TRANSACTION;
END TRY
BEGIN CATCH
 IF @@TRANCOUNT>0 ROLLBACK TRANSACTION;
 THROW;
END CATCH;
`);

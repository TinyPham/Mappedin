SET XACT_ABORT ON;
IF DB_NAME()<>N'MappedIn3DModels_STG' OR DB_ID()=DB_ID(N'MappedIn3DModels')
    THROW 52300,'Engagement fixtures require the independent staging database.',1;
BEGIN TRY
    BEGIN TRANSACTION;
    DECLARE @lock int;
    EXEC @lock=sys.sp_getapplock @Resource=N'WP05:site:default', @LockMode=N'Exclusive',
        @LockOwner=N'Transaction', @LockTimeout=15000;
    IF @lock<0 THROW 52301,'Could not acquire the staging migration lock.',1;
    IF OBJECT_ID(N'dbo.PortalV3Drafts',N'U') IS NULL THROW 52302,'Apply Portal V3 migrations first.',1;
    IF OBJECT_ID(N'dbo.AdminUsers',N'U') IS NULL THROW 52304,'Apply the staging database admin account migration first.',1;

    IF OBJECT_ID(N'dbo.PortalV3EngagementFixtures',N'U') IS NULL
        CREATE TABLE dbo.PortalV3EngagementFixtures (
            SiteId nvarchar(50) COLLATE Latin1_General_100_BIN2 NOT NULL,
            PartnerId varchar(48) COLLATE Latin1_General_100_BIN2 NOT NULL,
            ProgramId varchar(48) COLLATE Latin1_General_100_BIN2 NOT NULL,
            SubjectId uniqueidentifier NOT NULL,
            ValueJson nvarchar(max) NOT NULL CONSTRAINT CK_PortalV3EngagementFixtures_Json CHECK (ISJSON(ValueJson)=1),
            CreatedAt datetime2(3) NOT NULL DEFAULT SYSUTCDATETIME(),
            CONSTRAINT PK_PortalV3EngagementFixtures PRIMARY KEY (SiteId, PartnerId, ProgramId, SubjectId)
        );
    DECLARE @tableId int=OBJECT_ID(N'dbo.PortalV3EngagementFixtures',N'U');
    IF (SELECT COUNT(*) FROM sys.columns WHERE object_id=@tableId)<>6
        OR (SELECT COUNT(*) FROM sys.columns WHERE object_id=@tableId AND is_nullable=0 AND is_computed=0 AND (
            (name=N'SiteId' AND system_type_id=TYPE_ID(N'nvarchar') AND max_length=100 AND collation_name=N'Latin1_General_100_BIN2')
            OR (name IN (N'PartnerId',N'ProgramId') AND system_type_id=TYPE_ID(N'varchar') AND max_length=48 AND collation_name=N'Latin1_General_100_BIN2')
            OR (name=N'SubjectId' AND system_type_id=TYPE_ID(N'uniqueidentifier'))
            OR (name=N'ValueJson' AND system_type_id=TYPE_ID(N'nvarchar') AND max_length=-1)
            OR (name=N'CreatedAt' AND system_type_id=TYPE_ID(N'datetime2') AND scale=3 AND default_object_id<>0)))<>6
        OR NOT EXISTS (SELECT 1 FROM sys.indexes i
            JOIN sys.index_columns ic ON i.object_id=ic.object_id AND i.index_id=ic.index_id
            JOIN sys.columns c ON c.object_id=ic.object_id AND c.column_id=ic.column_id
            WHERE i.object_id=@tableId AND i.is_primary_key=1 AND i.is_disabled=0 AND ic.key_ordinal>0
            GROUP BY i.index_id HAVING COUNT(*)=4
                AND SUM(CASE WHEN c.name=CHOOSE(ic.key_ordinal,N'SiteId',N'PartnerId',N'ProgramId',N'SubjectId') THEN 1 ELSE 0 END)=4)
        OR NOT EXISTS (SELECT 1 FROM sys.check_constraints WHERE parent_object_id=@tableId
            AND name=N'CK_PortalV3EngagementFixtures_Json' AND is_disabled=0 AND is_not_trusted=0
            AND LOWER(definition) LIKE N'%isjson%valuejson%')
        THROW 52303,'Existing engagement fixture schema is incompatible.',1;

    COMMIT TRANSACTION;
END TRY
BEGIN CATCH
    IF XACT_STATE()<>0 ROLLBACK TRANSACTION;
    THROW;
END CATCH;

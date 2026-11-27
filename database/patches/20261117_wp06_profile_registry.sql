-- Additive dynamic profile data. Only WP06-owned staging tables are changed.
SET NOCOUNT ON;
SET XACT_ABORT ON;
SET QUOTED_IDENTIFIER ON;
SET ANSI_NULLS ON;
BEGIN TRY
    BEGIN TRANSACTION;
    IF DB_NAME()<>N'MappedIn3DModels_STG' OR DB_ID()=DB_ID(N'MappedIn3DModels')
        THROW 51210, 'WP06 profile migration requires independent staging', 1;
    DECLARE @lock int;
    EXEC @lock=sys.sp_getapplock @Resource=N'WP05:site:default',@LockMode=N'Exclusive',
        @LockOwner=N'Transaction',@LockTimeout=30000;
    IF @lock<0 THROW 51211, 'Unable to acquire WP06 profile migration lock', 1;
    IF OBJECT_ID(N'dbo.PortalPlaceContentOverrides',N'U') IS NULL OR OBJECT_ID(N'dbo.PortalPlaceContentAudit',N'U') IS NULL
        THROW 51212, 'Existing WP06 content store must be migrated first; no bootstrap performed', 1;
    IF COL_LENGTH(N'dbo.PortalPlaceContentOverrides',N'ExtendedJson') IS NULL
        ALTER TABLE dbo.PortalPlaceContentOverrides ADD ExtendedJson nvarchar(max) NOT NULL
            CONSTRAINT DF_PortalPlaceContentOverrides_Extended DEFAULT N'{}' WITH VALUES;
    IF NOT EXISTS(SELECT 1 FROM sys.check_constraints WHERE name=N'CK_PortalPlaceContentOverrides_Extended')
        EXEC(N'ALTER TABLE dbo.PortalPlaceContentOverrides ADD CONSTRAINT CK_PortalPlaceContentOverrides_Extended CHECK(ISJSON(ExtendedJson)=1)');
    IF COL_LENGTH(N'dbo.PortalPlaceContentAudit',N'BeforeExtendedJson') IS NULL
        ALTER TABLE dbo.PortalPlaceContentAudit ADD BeforeExtendedJson nvarchar(max) NOT NULL
            CONSTRAINT DF_PortalPlaceContentAudit_BeforeExtended DEFAULT N'{}' WITH VALUES;
    IF COL_LENGTH(N'dbo.PortalPlaceContentAudit',N'AfterExtendedJson') IS NULL
        ALTER TABLE dbo.PortalPlaceContentAudit ADD AfterExtendedJson nvarchar(max) NOT NULL
            CONSTRAINT DF_PortalPlaceContentAudit_AfterExtended DEFAULT N'{}' WITH VALUES;
    IF COL_LENGTH(N'dbo.PortalPlaceContentAudit',N'RegistryRevision') IS NULL
        ALTER TABLE dbo.PortalPlaceContentAudit ADD RegistryRevision int NULL;
    IF COL_LENGTH(N'dbo.PortalPlaceContentAudit',N'PreviousBaseContentHash') IS NULL
        ALTER TABLE dbo.PortalPlaceContentAudit ADD PreviousBaseContentHash char(64) NULL;
    IF NOT EXISTS(SELECT 1 FROM sys.check_constraints WHERE name=N'CK_PortalPlaceContentAudit_Extended')
        EXEC(N'ALTER TABLE dbo.PortalPlaceContentAudit ADD CONSTRAINT CK_PortalPlaceContentAudit_Extended
            CHECK(ISJSON(BeforeExtendedJson)=1 AND ISJSON(AfterExtendedJson)=1 AND (RegistryRevision IS NULL OR RegistryRevision>=1))');
    IF OBJECT_ID(N'dbo.PortalPlaceProfileRegistry',N'U') IS NULL
        CREATE TABLE dbo.PortalPlaceProfileRegistry (
            RegistryKey nvarchar(50) NOT NULL PRIMARY KEY CHECK(RegistryKey=N'place-profile'),
            Revision int NOT NULL CHECK(Revision>=1),
            RegistryJson nvarchar(max) NOT NULL CHECK(ISJSON(RegistryJson)=1),
            UpdatedBy nvarchar(200) NOT NULL CHECK(LEN(UpdatedBy)>0),
            UpdatedAt datetime2 NOT NULL DEFAULT SYSUTCDATETIME()
        );
    IF OBJECT_ID(N'dbo.PortalPlaceProfileRegistryAudit',N'U') IS NULL
        CREATE TABLE dbo.PortalPlaceProfileRegistryAudit (
            Revision int NOT NULL PRIMARY KEY CHECK(Revision>=1),
            BeforeRegistryJson nvarchar(max) NULL CHECK(BeforeRegistryJson IS NULL OR ISJSON(BeforeRegistryJson)=1),
            AfterRegistryJson nvarchar(max) NOT NULL CHECK(ISJSON(AfterRegistryJson)=1),
            Actor nvarchar(200) NOT NULL CHECK(LEN(Actor)>0),
            CreatedAt datetime2 NOT NULL DEFAULT SYSUTCDATETIME()
        );
    IF NOT EXISTS(SELECT 1 FROM dbo.PortalPlaceProfileRegistry WHERE RegistryKey=N'place-profile')
    BEGIN
        DECLARE @registry nvarchar(max)=N'{"schemaVersion":1,"defaultLocale":"vi","locales":[{"code":"vi","label":"Tiếng Việt","aliases":["vn"],"fallback":"en","font":"system","direction":"ltr","sdkLocale":null},{"code":"en","label":"English","aliases":[],"fallback":null,"font":"system","direction":"ltr","sdkLocale":null},{"code":"zh","label":"中文","aliases":[],"fallback":"en","font":"system","direction":"ltr","sdkLocale":null},{"code":"ja","label":"日本語","aliases":[],"fallback":"en","font":"system","direction":"ltr","sdkLocale":null},{"code":"ko","label":"한국어","aliases":[],"fallback":"en","font":"system","direction":"ltr","sdkLocale":null}],"fields":[]}';
        INSERT dbo.PortalPlaceProfileRegistry(RegistryKey,Revision,RegistryJson,UpdatedBy)
            VALUES(N'place-profile',1,@registry,N'wp06-profile-migration');
        INSERT dbo.PortalPlaceProfileRegistryAudit(Revision,BeforeRegistryJson,AfterRegistryJson,Actor)
            VALUES(1,NULL,@registry,N'wp06-profile-migration');
    END;
    IF OBJECT_ID(N'dbo.trg_PortalPlaceProfileRegistryAudit_Immutable',N'TR') IS NULL
        EXEC(N'CREATE TRIGGER dbo.trg_PortalPlaceProfileRegistryAudit_Immutable ON dbo.PortalPlaceProfileRegistryAudit
            INSTEAD OF UPDATE, DELETE AS BEGIN THROW 51213, ''Profile registry audit is append-only'', 1; END');
    COMMIT;
END TRY
BEGIN CATCH
    IF XACT_STATE()<>0 ROLLBACK;
    THROW;
END CATCH;

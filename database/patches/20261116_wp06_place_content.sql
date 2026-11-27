-- Additive WP06 draft text store. No legacy/WP03/release writes or seed jobs.
-- Execute only against the independent MappedIn3DModels_STG database.
SET NOCOUNT ON;
SET XACT_ABORT ON;
SET QUOTED_IDENTIFIER ON;
SET ANSI_NULLS ON;
BEGIN TRY
    BEGIN TRANSACTION;
    -- Guard is deliberately inside the same transaction as every schema write.
    IF DB_NAME()<>N'MappedIn3DModels_STG' OR DB_ID()=DB_ID(N'MappedIn3DModels')
        THROW 51200, 'WP06 requires the independent staging database', 1;
    DECLARE @lock int;
    EXEC @lock=sys.sp_getapplock @Resource=N'WP05:site:default',@LockMode=N'Exclusive',
        @LockOwner=N'Transaction',@LockTimeout=30000;
    IF @lock<0 THROW 51201, 'Unable to acquire WP06 staging migration lock', 1;
    IF OBJECT_ID(N'dbo.PortalPlaceRegistry',N'U') IS NULL OR OBJECT_ID(N'dbo.PortalSourceArtifacts',N'U') IS NULL
        THROW 51202, 'WP03 stable identity registry must already exist; no bootstrap performed', 1;
    IF OBJECT_ID(N'dbo.PortalPlaceContentOverrides',N'U') IS NULL
        CREATE TABLE dbo.PortalPlaceContentOverrides (
            SourceArtifactId uniqueidentifier NOT NULL REFERENCES dbo.PortalSourceArtifacts(SourceArtifactId),
            PlaceId uniqueidentifier NOT NULL REFERENCES dbo.PortalPlaceRegistry(PlaceId),
            Revision int NOT NULL CHECK(Revision>=1),
            BaseContentHash char(64) NOT NULL CHECK(LEN(BaseContentHash)=64 AND BaseContentHash COLLATE Latin1_General_100_BIN2 NOT LIKE '%[^a-f0-9]%'),
            OverridesJson nvarchar(max) NOT NULL CHECK(ISJSON(OverridesJson)=1),
            UpdatedBy nvarchar(200) NOT NULL CHECK(LEN(UpdatedBy)>0),
            UpdatedAt datetime2 NOT NULL DEFAULT SYSUTCDATETIME(),
            CONSTRAINT PK_PortalPlaceContentOverrides PRIMARY KEY(SourceArtifactId,PlaceId)
        );
    IF OBJECT_ID(N'dbo.PortalPlaceContentAudit',N'U') IS NULL
        CREATE TABLE dbo.PortalPlaceContentAudit (
            AuditId uniqueidentifier NOT NULL PRIMARY KEY DEFAULT NEWID(),
            SourceArtifactId uniqueidentifier NOT NULL REFERENCES dbo.PortalSourceArtifacts(SourceArtifactId),
            PlaceId uniqueidentifier NOT NULL REFERENCES dbo.PortalPlaceRegistry(PlaceId),
            Revision int NOT NULL CHECK(Revision>=1),
            BaseContentHash char(64) NOT NULL CHECK(LEN(BaseContentHash)=64 AND BaseContentHash COLLATE Latin1_General_100_BIN2 NOT LIKE '%[^a-f0-9]%'),
            ChangesJson nvarchar(max) NOT NULL CHECK(ISJSON(ChangesJson)=1),
            BeforeOverridesJson nvarchar(max) NOT NULL CHECK(ISJSON(BeforeOverridesJson)=1),
            AfterOverridesJson nvarchar(max) NOT NULL CHECK(ISJSON(AfterOverridesJson)=1),
            Actor nvarchar(200) NOT NULL CHECK(LEN(Actor)>0),
            CreatedAt datetime2 NOT NULL DEFAULT SYSUTCDATETIME(),
            CONSTRAINT UQ_PortalPlaceContentAudit_Revision UNIQUE(SourceArtifactId,PlaceId,Revision)
        );
    IF OBJECT_ID(N'dbo.trg_PortalPlaceContentAudit_Immutable',N'TR') IS NULL
        EXEC(N'CREATE TRIGGER dbo.trg_PortalPlaceContentAudit_Immutable ON dbo.PortalPlaceContentAudit
            INSTEAD OF UPDATE, DELETE AS BEGIN
            THROW 51203, ''WP06 content audit is append-only'', 1; END');
    COMMIT;
END TRY
BEGIN CATCH
    IF XACT_STATE()<>0 ROLLBACK;
    THROW;
END CATCH;

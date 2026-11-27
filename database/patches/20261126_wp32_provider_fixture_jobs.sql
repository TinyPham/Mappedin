SET XACT_ABORT ON;
IF DB_NAME()<>N'MappedIn3DModels_STG' OR DB_ID()=DB_ID(N'MappedIn3DModels')
    THROW 52312,'Provider fixture jobs require the independent staging database.',1;

BEGIN TRY
    BEGIN TRANSACTION;
    DECLARE @lock int;
    EXEC @lock=sys.sp_getapplock @Resource=N'WP05:site:default',@LockMode=N'Exclusive',@LockOwner=N'Transaction',@LockTimeout=15000;
    IF @lock<0 THROW 52313,'Could not acquire the staging migration lock.',1;
    IF OBJECT_ID(N'dbo.PortalV3ProviderRuns',N'U') IS NULL OR OBJECT_ID(N'dbo.PortalV3ProviderReceipts',N'U') IS NULL
       OR OBJECT_ID(N'dbo.PortalV3AvailabilityInbox',N'U') IS NULL OR OBJECT_ID(N'dbo.PortalV3AvailabilityState',N'U') IS NULL
        THROW 52314,'Apply the provider registry and availability migrations first.',1;

    IF OBJECT_ID(N'dbo.PortalV3ProviderFixtureJobs',N'U') IS NULL
        CREATE TABLE dbo.PortalV3ProviderFixtureJobs (
            SiteId nvarchar(50) NOT NULL,
            ProviderKey nvarchar(160) NOT NULL,
            RunId uniqueidentifier NOT NULL,
            Mode varchar(12) NOT NULL CHECK(Mode IN ('events','snapshot')),
            Actor nvarchar(200) NOT NULL,
            LastActor nvarchar(200) NOT NULL,
            Status varchar(16) NOT NULL CHECK(Status IN ('queued','processing','retry','completed','dead-letter')),
            AttemptCount int NOT NULL CHECK(AttemptCount BETWEEN 0 AND 4),
            AvailableAt datetime2(3) NULL,
            PayloadHash char(64) NOT NULL,
            EventsJson nvarchar(max) NULL CHECK(EventsJson IS NULL OR ISJSON(EventsJson)=1),
            ErrorCode varchar(64) NULL,
            CreatedAt datetime2(3) NOT NULL DEFAULT SYSUTCDATETIME(),
            UpdatedAt datetime2(3) NOT NULL DEFAULT SYSUTCDATETIME(),
            PRIMARY KEY(SiteId,RunId)
        );

    IF NOT EXISTS(SELECT 1 FROM sys.indexes WHERE object_id=OBJECT_ID(N'dbo.PortalV3ProviderFixtureJobs') AND name=N'IX_ProviderFixtureJobs_Recent')
        CREATE INDEX IX_ProviderFixtureJobs_Recent ON dbo.PortalV3ProviderFixtureJobs(SiteId,UpdatedAt DESC,RunId);
    COMMIT TRANSACTION;
END TRY
BEGIN CATCH
    IF XACT_STATE()<>0 ROLLBACK TRANSACTION;
    THROW;
END CATCH;

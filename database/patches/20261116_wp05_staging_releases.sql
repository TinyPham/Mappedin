-- Expand-only control plane; no legacy table writes, no startup migration.
SET NOCOUNT ON;
SET XACT_ABORT ON;
IF DB_NAME() <> N'MappedIn3DModels_STG' OR DB_ID()=DB_ID(N'MappedIn3DModels')
    THROW 51100, 'WP05 is authorized only on independent MappedIn3DModels_STG', 1;
BEGIN TRY
    BEGIN TRANSACTION;
    DECLARE @lock int;
    EXEC @lock=sys.sp_getapplock @Resource=N'WP05:migration:v1',@LockMode=N'Exclusive',@LockOwner=N'Transaction',@LockTimeout=30000;
    IF @lock<0 THROW 51101, 'Unable to lock WP05 migration', 1;
    IF OBJECT_ID(N'dbo.PortalReleases',N'U') IS NULL
        CREATE TABLE dbo.PortalReleases (
            ReleaseId uniqueidentifier NOT NULL PRIMARY KEY,
            SiteId nvarchar(50) NOT NULL CHECK(SiteId=N'default'),
            Label nvarchar(200) NOT NULL,
            CreatedAt datetime2 NOT NULL,
            CreatedBy nvarchar(200) NOT NULL,
            RestoredFromReleaseId uniqueidentifier NULL REFERENCES dbo.PortalReleases(ReleaseId),
            ManifestJson nvarchar(max) NOT NULL CHECK(ISJSON(ManifestJson)=1),
            ManifestSha256 char(64) NOT NULL,
            SnapshotJson nvarchar(max) NOT NULL CHECK(ISJSON(SnapshotJson)=1)
        );
    IF OBJECT_ID(N'dbo.PortalReleaseAssignments',N'U') IS NULL
        CREATE TABLE dbo.PortalReleaseAssignments (
            SiteId nvarchar(50) NOT NULL CHECK(SiteId=N'default'),
            ChannelId nvarchar(50) NOT NULL CHECK(ChannelId IN(N'staging',N'internal-test')),
            ActiveReleaseId uniqueidentifier NOT NULL REFERENCES dbo.PortalReleases(ReleaseId),
            Revision int NOT NULL CHECK(Revision>0),
            UpdatedAt datetime2 NOT NULL DEFAULT SYSUTCDATETIME(),
            PRIMARY KEY(SiteId,ChannelId)
        );
    IF OBJECT_ID(N'dbo.PortalReleaseRequests',N'U') IS NULL
        CREATE TABLE dbo.PortalReleaseRequests (
            SiteId nvarchar(50) NOT NULL CHECK(SiteId=N'default'),
            IdempotencyKey uniqueidentifier NOT NULL,
            RequestSha256 char(64) NOT NULL,
            ResponseJson nvarchar(max) NOT NULL CHECK(ISJSON(ResponseJson)=1),
            CreatedAt datetime2 NOT NULL DEFAULT SYSUTCDATETIME(),
            PRIMARY KEY(SiteId,IdempotencyKey)
        );
    IF OBJECT_ID(N'dbo.PortalReleaseOutbox',N'U') IS NULL
        CREATE TABLE dbo.PortalReleaseOutbox (
            EventId uniqueidentifier NOT NULL PRIMARY KEY,
            SiteId nvarchar(50) NOT NULL CHECK(SiteId=N'default'),
            ChannelId nvarchar(50) NOT NULL CHECK(ChannelId IN(N'staging',N'internal-test')),
            Revision int NOT NULL,
            ReleaseId uniqueidentifier NOT NULL REFERENCES dbo.PortalReleases(ReleaseId),
            PayloadJson nvarchar(max) NOT NULL CHECK(ISJSON(PayloadJson)=1),
            CreatedAt datetime2 NOT NULL DEFAULT SYSUTCDATETIME(),
            AvailableAt datetime2 NOT NULL DEFAULT SYSUTCDATETIME(),
            Attempts int NOT NULL DEFAULT 0,
            ClaimToken uniqueidentifier NULL,
            ClaimedUntil datetime2 NULL,
            DeliveredAt datetime2 NULL,
            LastError nvarchar(200) NULL,
            UNIQUE(SiteId,ChannelId,Revision)
        );
    IF OBJECT_ID(N'dbo.PortalReleaseEventReceipts',N'U') IS NULL
        CREATE TABLE dbo.PortalReleaseEventReceipts (
            EventId uniqueidentifier NOT NULL REFERENCES dbo.PortalReleaseOutbox(EventId),
            ConsumerId nvarchar(100) NOT NULL,
            ReceivedAt datetime2 NOT NULL DEFAULT SYSUTCDATETIME(),
            PRIMARY KEY(EventId,ConsumerId)
        );
    IF OBJECT_ID(N'dbo.PortalReleaseReaderHeads',N'U') IS NULL
        CREATE TABLE dbo.PortalReleaseReaderHeads (
            SiteId nvarchar(50) NOT NULL CHECK(SiteId=N'default'),
            ChannelId nvarchar(50) NOT NULL CHECK(ChannelId IN(N'staging',N'internal-test')),
            Revision int NOT NULL,
            ReleaseId uniqueidentifier NOT NULL REFERENCES dbo.PortalReleases(ReleaseId),
            PRIMARY KEY(SiteId,ChannelId)
        );
    IF OBJECT_ID(N'dbo.trg_PortalReleases_Immutable',N'TR') IS NULL
        EXEC(N'CREATE TRIGGER dbo.trg_PortalReleases_Immutable ON dbo.PortalReleases INSTEAD OF UPDATE, DELETE AS
            BEGIN THROW 51102, ''Release snapshots and manifests are immutable'', 1; END');
    COMMIT;
END TRY
BEGIN CATCH
    IF XACT_STATE()<>0 ROLLBACK;
    THROW;
END CATCH;

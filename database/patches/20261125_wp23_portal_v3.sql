SET XACT_ABORT ON;
IF DB_NAME() <> N'MappedIn3DModels_STG' OR DB_ID() = DB_ID(N'MappedIn3DModels')
    THROW 52300, 'Portal V3 requires the independent staging database.', 1;
BEGIN TRY
    BEGIN TRANSACTION;
    DECLARE @lock int;
    EXEC @lock = sys.sp_getapplock @Resource=N'WP05:site:default', @LockMode=N'Exclusive',
        @LockOwner=N'Transaction', @LockTimeout=15000;
    IF @lock < 0 THROW 52301, 'Could not acquire the staging migration lock.', 1;
    IF OBJECT_ID(N'dbo.PortalV3Drafts',N'U') IS NULL
        CREATE TABLE dbo.PortalV3Drafts (
            SiteId nvarchar(50) NOT NULL,
            Kind varchar(12) NOT NULL CHECK (Kind IN ('place','partner','campaign','settings')),
            EntityId uniqueidentifier NOT NULL,
            Revision int NOT NULL CHECK (Revision>0),
            ValueJson nvarchar(max) NOT NULL CHECK (ISJSON(ValueJson)=1),
            UpdatedBy nvarchar(200) NOT NULL,
            UpdatedAt datetime2(3) NOT NULL DEFAULT SYSUTCDATETIME(),
            PRIMARY KEY (SiteId,Kind,EntityId)
        );
    IF OBJECT_ID(N'dbo.PortalV3Releases',N'U') IS NULL
        CREATE TABLE dbo.PortalV3Releases (
            SiteId nvarchar(50) NOT NULL,
            ReleaseId uniqueidentifier NOT NULL,
            ChannelId varchar(12) NOT NULL CHECK (ChannelId IN ('web','kiosk','mobile')),
            ExpectedHead int NOT NULL CHECK (ExpectedHead>=0),
            Label nvarchar(200) NOT NULL,
            State varchar(12) NOT NULL CHECK (State IN ('candidate','approved','scheduled','published','superseded')),
            ContentHash char(64) NOT NULL,
            SnapshotJson nvarchar(max) NOT NULL CHECK (ISJSON(SnapshotJson)=1),
            CreatedBy nvarchar(200) NOT NULL,
            ReviewedBy nvarchar(200) NULL,
            CreatedAt datetime2(3) NOT NULL DEFAULT SYSUTCDATETIME(),
            RunAt datetime2(3) NULL,
            RestoredFrom uniqueidentifier NULL,
            PRIMARY KEY (SiteId,ReleaseId),
            FOREIGN KEY (SiteId,RestoredFrom) REFERENCES dbo.PortalV3Releases(SiteId,ReleaseId)
        );
    IF OBJECT_ID(N'dbo.PortalV3Heads',N'U') IS NULL
        CREATE TABLE dbo.PortalV3Heads (
            SiteId nvarchar(50) NOT NULL,
            ChannelId varchar(12) NOT NULL CHECK (ChannelId IN ('web','kiosk','mobile')),
            Revision int NOT NULL CHECK (Revision>0),
            ReleaseId uniqueidentifier NOT NULL,
            PRIMARY KEY (SiteId,ChannelId),
            FOREIGN KEY (SiteId,ReleaseId) REFERENCES dbo.PortalV3Releases(SiteId,ReleaseId)
        );
    IF OBJECT_ID(N'dbo.PortalV3Audit',N'U') IS NULL
        CREATE TABLE dbo.PortalV3Audit (
            EventId bigint IDENTITY(1,1) NOT NULL PRIMARY KEY,
            SiteId nvarchar(50) NOT NULL,
            EntityId uniqueidentifier NOT NULL,
            Kind varchar(16) NOT NULL,
            Action varchar(20) NOT NULL,
            Revision int NULL,
            Actor nvarchar(200) NOT NULL,
            OccurredAt datetime2(3) NOT NULL DEFAULT SYSUTCDATETIME(),
            BeforeJson nvarchar(max) NULL CHECK (ISJSON(BeforeJson)=1),
            AfterJson nvarchar(max) NULL CHECK (ISJSON(AfterJson)=1)
        );
    IF NOT EXISTS(SELECT 1 FROM sys.indexes WHERE object_id=OBJECT_ID(N'dbo.PortalV3Audit') AND name=N'IX_PortalV3Audit_Entity')
        CREATE INDEX IX_PortalV3Audit_Entity ON dbo.PortalV3Audit(SiteId,Kind,EntityId,EventId DESC);
    IF NOT EXISTS(SELECT 1 FROM sys.indexes WHERE object_id=OBJECT_ID(N'dbo.PortalV3Releases') AND name=N'IX_PortalV3Releases_Schedule')
        CREATE INDEX IX_PortalV3Releases_Schedule ON dbo.PortalV3Releases(SiteId,State,RunAt,CreatedAt);
    IF OBJECT_ID(N'dbo.PortalV3Suppressions',N'U') IS NULL
        CREATE TABLE dbo.PortalV3Suppressions (
            SiteId nvarchar(50) NOT NULL,
            CampaignId uniqueidentifier NOT NULL,
            PRIMARY KEY (SiteId,CampaignId)
        );
    IF OBJECT_ID(N'dbo.PortalV3ReleaseAssets',N'U') IS NULL
        CREATE TABLE dbo.PortalV3ReleaseAssets (
            SiteId nvarchar(50) NOT NULL,
            ReleaseId uniqueidentifier NOT NULL,
            AssetId uniqueidentifier NOT NULL,
            AssetRevision int NOT NULL,
            PRIMARY KEY (SiteId,ReleaseId,AssetId,AssetRevision),
            FOREIGN KEY (SiteId,ReleaseId) REFERENCES dbo.PortalV3Releases(SiteId,ReleaseId),
            FOREIGN KEY (AssetId,AssetRevision) REFERENCES dbo.PortalAssetLibraryRevisions(AssetId,Revision)
        );
    COMMIT TRANSACTION;
END TRY
BEGIN CATCH
    IF XACT_STATE() <> 0 ROLLBACK TRANSACTION;
    THROW;
END CATCH;

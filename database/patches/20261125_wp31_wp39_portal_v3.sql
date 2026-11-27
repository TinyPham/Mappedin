SET XACT_ABORT ON;
IF DB_NAME()<>N'MappedIn3DModels_STG' OR DB_ID()=DB_ID(N'MappedIn3DModels')
    THROW 52300,'Portal V3 extensions require the independent staging database.',1;
BEGIN TRY
    BEGIN TRANSACTION;
    DECLARE @lock int;
    EXEC @lock=sys.sp_getapplock @Resource=N'WP05:site:default',@LockMode=N'Exclusive',@LockOwner=N'Transaction',@LockTimeout=15000;
    IF @lock<0 THROW 52301,'Could not acquire the staging migration lock.',1;
    IF OBJECT_ID(N'dbo.PortalV3Heads',N'U') IS NULL THROW 52302,'Apply Portal V3 migrations first.',1;
    IF OBJECT_ID(N'dbo.PortalV3Metrics',N'U') IS NULL
        CREATE TABLE dbo.PortalV3Metrics (
            SiteId nvarchar(50) NOT NULL,
            EventId uniqueidentifier NOT NULL,
            BucketDate date NOT NULL,
            ChannelId varchar(12) NOT NULL CHECK (ChannelId IN ('web','kiosk','mobile')),
            Kind varchar(20) NOT NULL CHECK (Kind IN ('search','place-open','campaign-open','route-request','booking-referral')),
            PRIMARY KEY(SiteId,EventId)
        );
    IF NOT EXISTS(SELECT 1 FROM sys.indexes WHERE object_id=OBJECT_ID(N'dbo.PortalV3Metrics') AND name=N'IX_PortalV3Metrics_Bucket')
        CREATE INDEX IX_PortalV3Metrics_Bucket ON dbo.PortalV3Metrics(SiteId,BucketDate,ChannelId,Kind);
    IF OBJECT_ID(N'dbo.PortalV3AvailabilityInbox',N'U') IS NULL
        CREATE TABLE dbo.PortalV3AvailabilityInbox (
            SiteId nvarchar(50) NOT NULL,
            ProviderId nvarchar(160) NOT NULL,
            EventId nvarchar(160) NOT NULL,
            ContentHash char(64) NOT NULL,
            ReceivedAt datetime2(3) NOT NULL DEFAULT SYSUTCDATETIME(),
            PRIMARY KEY(SiteId,ProviderId,EventId)
        );
    IF OBJECT_ID(N'dbo.PortalV3AvailabilityState',N'U') IS NULL
        CREATE TABLE dbo.PortalV3AvailabilityState (
            SiteId nvarchar(50) NOT NULL,
            ServiceId uniqueidentifier NOT NULL,
            ResourceKey nvarchar(160) NOT NULL,
            MappingHash char(64) NOT NULL,
            PeriodKey varchar(21) NOT NULL,
            EventJson nvarchar(max) NOT NULL CHECK(ISJSON(EventJson)=1),
            PRIMARY KEY(SiteId,ServiceId,ResourceKey,MappingHash,PeriodKey)
        );
    IF OBJECT_ID(N'dbo.PortalV3Proposals',N'U') IS NULL
        CREATE TABLE dbo.PortalV3Proposals (
            SiteId nvarchar(50) NOT NULL,
            ProposalId uniqueidentifier NOT NULL,
            PlaceId uniqueidentifier NOT NULL,
            PartnerId uniqueidentifier NOT NULL,
            SourceHash char(64) NOT NULL,
            Author nvarchar(200) NOT NULL,
            Revision int NOT NULL CHECK(Revision>0),
            StateJson nvarchar(max) NOT NULL CHECK(ISJSON(StateJson)=1),
            PayloadJson nvarchar(max) NOT NULL CHECK(ISJSON(PayloadJson)=1),
            UpdatedAt datetime2(3) NOT NULL DEFAULT SYSUTCDATETIME(),
            PRIMARY KEY(SiteId,ProposalId)
        );
    IF NOT EXISTS(SELECT 1 FROM sys.indexes WHERE object_id=OBJECT_ID(N'dbo.PortalV3Proposals') AND name=N'IX_PortalV3Proposals_Partner')
        CREATE INDEX IX_PortalV3Proposals_Partner ON dbo.PortalV3Proposals(SiteId,PartnerId,UpdatedAt DESC);
    COMMIT TRANSACTION;
END TRY
BEGIN CATCH
    IF XACT_STATE()<>0 ROLLBACK TRANSACTION;
    THROW;
END CATCH;

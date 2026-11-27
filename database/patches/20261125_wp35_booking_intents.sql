SET XACT_ABORT ON;
IF DB_NAME()<>N'MappedIn3DModels_STG' OR DB_ID()=DB_ID(N'MappedIn3DModels')
    THROW 52311,'Booking intents require the independent staging database.',1;

BEGIN TRY
    BEGIN TRANSACTION;
    DECLARE @lock int;
    EXEC @lock=sys.sp_getapplock @Resource=N'WP05:site:default',@LockMode=N'Exclusive',@LockOwner=N'Transaction',@LockTimeout=15000;
    IF @lock<0 THROW 52312,'Could not acquire the staging migration lock.',1;
    IF OBJECT_ID(N'dbo.PortalV3BookingIntents',N'U') IS NULL
        CREATE TABLE dbo.PortalV3BookingIntents (
            SiteId nvarchar(50) NOT NULL,
            ChannelId varchar(12) NOT NULL,
            SubjectHash char(64) NOT NULL,
            IdempotencyKey uniqueidentifier NOT NULL,
            IntentId uniqueidentifier NOT NULL,
            ValueJson nvarchar(max) NOT NULL CHECK(ISJSON(ValueJson)=1),
            ExpiresAt datetime2(3) NOT NULL,
            PRIMARY KEY(SiteId,ChannelId,SubjectHash,IdempotencyKey),
            UNIQUE(SiteId,ChannelId,IntentId)
        );
    IF OBJECT_ID(N'dbo.PortalV3BookingEvents',N'U') IS NULL
        CREATE TABLE dbo.PortalV3BookingEvents (
            SiteId nvarchar(50) NOT NULL,
            ChannelId varchar(12) NOT NULL,
            IntentId uniqueidentifier NOT NULL,
            EventId uniqueidentifier NOT NULL,
            Scenario varchar(12) NOT NULL CHECK(Scenario IN ('timeout','confirmed','failed','cancelled')),
            ObservedAt datetime2(3) NOT NULL,
            ReceivedAt datetime2(3) NOT NULL,
            Actor nvarchar(200) NOT NULL,
            BeforeStatus varchar(12) NOT NULL,
            AfterStatus varchar(12) NOT NULL,
            PRIMARY KEY(SiteId,ChannelId,IntentId,EventId),
            FOREIGN KEY(SiteId,ChannelId,IntentId) REFERENCES dbo.PortalV3BookingIntents(SiteId,ChannelId,IntentId) ON DELETE CASCADE
        );
    COMMIT TRANSACTION;
END TRY
BEGIN CATCH
    IF XACT_STATE()<>0 ROLLBACK TRANSACTION;
    THROW;
END CATCH;

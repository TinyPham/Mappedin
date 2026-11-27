SET XACT_ABORT ON;
IF DB_NAME()<>N'MappedIn3DModels_STG' OR DB_ID()=DB_ID(N'MappedIn3DModels')
    THROW 52310,'Provider registry requires the independent staging database.',1;
BEGIN TRY
    BEGIN TRANSACTION;
    DECLARE @lock int;
    EXEC @lock=sys.sp_getapplock @Resource=N'WP05:site:default',@LockMode=N'Exclusive',@LockOwner=N'Transaction',@LockTimeout=15000;
    IF @lock<0 THROW 52311,'Could not acquire the staging migration lock.',1;
    IF OBJECT_ID(N'dbo.PortalV3Providers',N'U') IS NULL
        CREATE TABLE dbo.PortalV3Providers (
            SiteId nvarchar(50) NOT NULL,
            ProviderKey nvarchar(160) NOT NULL,
            Revision int NOT NULL CHECK(Revision>0),
            ValueJson nvarchar(max) NOT NULL CHECK(ISJSON(ValueJson)=1),
            UpdatedBy nvarchar(200) NOT NULL,
            UpdatedAt datetime2(3) NOT NULL DEFAULT SYSUTCDATETIME(),
            PRIMARY KEY(SiteId,ProviderKey)
        );
    IF OBJECT_ID(N'dbo.PortalV3ProviderReceipts',N'U') IS NULL
        CREATE TABLE dbo.PortalV3ProviderReceipts (
            ReceiptId bigint IDENTITY(1,1) PRIMARY KEY,
            SiteId nvarchar(50) NOT NULL,
            ProviderKey nvarchar(160) NOT NULL,
            RunId uniqueidentifier NOT NULL,
            RowNumber int NOT NULL CHECK(RowNumber>0),
            EventId nvarchar(160) NULL,
            SchemaVersion int NULL,
            Mode varchar(12) NOT NULL CHECK(Mode IN ('events','snapshot')),
            Decision varchar(24) NOT NULL,
            Reason varchar(64) NULL,
            MissingSequences bigint NULL,
            ObservedAt datetime2(3) NULL,
            ReceivedAt datetime2(3) NOT NULL DEFAULT SYSUTCDATETIME(),
            Actor nvarchar(200) NOT NULL,
            UNIQUE(SiteId,RunId,RowNumber)
        );
    IF NOT EXISTS(SELECT 1 FROM sys.indexes WHERE object_id=OBJECT_ID(N'dbo.PortalV3ProviderReceipts') AND name=N'IX_ProviderReceipts_Site')
        CREATE INDEX IX_ProviderReceipts_Site ON dbo.PortalV3ProviderReceipts(SiteId,ProviderKey,ReceiptId DESC);
    IF OBJECT_ID(N'dbo.PortalV3ProviderRuns',N'U') IS NULL
        CREATE TABLE dbo.PortalV3ProviderRuns (
            SiteId nvarchar(50) NOT NULL,
            ProviderKey nvarchar(160) NOT NULL,
            RunId uniqueidentifier NOT NULL,
            Mode varchar(12) NOT NULL CHECK(Mode IN ('events','snapshot')),
            Actor nvarchar(200) NOT NULL,
            ResultJson nvarchar(max) NOT NULL CHECK(ISJSON(ResultJson)=1),
            CompletedAt datetime2(3) NOT NULL DEFAULT SYSUTCDATETIME(),
            PRIMARY KEY(SiteId,RunId)
        );
    COMMIT TRANSACTION;
END TRY
BEGIN CATCH
    IF XACT_STATE()<>0 ROLLBACK TRANSACTION;
    THROW;
END CATCH;


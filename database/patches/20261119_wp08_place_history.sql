SET XACT_ABORT ON;
IF DB_NAME() <> N'MappedIn3DModels_STG'
   OR DB_ID() = ISNULL(DB_ID(N'MappedIn3DModels'), -1)
    THROW 51080, 'WP08 requires the independent staging database', 1;

BEGIN TRANSACTION;
DECLARE @lock int;
EXEC @lock=sys.sp_getapplock @Resource=N'WP05:site:default',@LockMode=N'Exclusive',
    @LockOwner=N'Transaction',@LockTimeout=15000;
IF @lock < 0 THROW 51081, 'WP08 migration could not acquire the site lock', 1;
IF OBJECT_ID(N'dbo.PortalReleases', N'U') IS NULL
    THROW 51082, 'Install the staging release schema first', 1;
IF OBJECT_ID(N'dbo.PortalPlaceReviewHistory', N'U') IS NULL
    CREATE TABLE dbo.PortalPlaceReviewHistory (
        ReleaseId uniqueidentifier NOT NULL REFERENCES dbo.PortalReleases(ReleaseId),
        Revision int NOT NULL CHECK (Revision BETWEEN 1 AND 100),
        ManifestSha256 char(64) NOT NULL,
        RequestId uniqueidentifier NOT NULL,
        RequestSha256 char(64) NOT NULL,
        EntrySha256 char(64) NOT NULL,
        EntryJson nvarchar(max) NOT NULL CHECK (ISJSON(EntryJson)=1),
        CreatedAt datetime2(3) NOT NULL DEFAULT SYSUTCDATETIME(),
        Actor nvarchar(200) NOT NULL,
        CONSTRAINT PK_PortalPlaceReviewHistory PRIMARY KEY (ReleaseId, Revision),
        CONSTRAINT UQ_PortalPlaceReviewHistory_Request UNIQUE (ReleaseId, RequestId)
    );
COMMIT TRANSACTION;

SET XACT_ABORT ON;
IF DB_NAME() <> N'MappedIn3DModels_STG'
   OR DB_ID() = ISNULL(DB_ID(N'MappedIn3DModels'), -1)
    THROW 51300, 'WP13 requires the independent staging database', 1;

BEGIN TRANSACTION;
DECLARE @lock int;
EXEC @lock=sys.sp_getapplock @Resource=N'WP13:site:default', @LockMode=N'Exclusive',
    @LockOwner=N'Transaction', @LockTimeout=15000;
IF @lock < 0 THROW 51301, 'WP13 migration could not acquire the draft lock', 1;

IF OBJECT_ID(N'dbo.PortalRuntimeConfigDraftHead',N'U') IS NULL
    CREATE TABLE dbo.PortalRuntimeConfigDraftHead (
        SiteId nvarchar(50) NOT NULL PRIMARY KEY CHECK (SiteId=N'default'),
        Revision int NOT NULL CHECK (Revision>=0)
    );

IF OBJECT_ID(N'dbo.PortalRuntimeConfigDraftHistory',N'U') IS NULL
    CREATE TABLE dbo.PortalRuntimeConfigDraftHistory (
        SiteId nvarchar(50) NOT NULL REFERENCES dbo.PortalRuntimeConfigDraftHead(SiteId),
        Revision int NOT NULL CHECK (Revision>=1),
        ExpectedRevision int NOT NULL,
        RestoreRevision int NULL,
        Digest char(64) NOT NULL,
        IdempotencyKey uniqueidentifier NOT NULL,
        RequestSha256 char(64) NOT NULL,
        DataSha256 char(64) NOT NULL,
        DataJson nvarchar(max) NOT NULL CHECK (ISJSON(DataJson)=1),
        Actor nvarchar(200) NOT NULL,
        CreatedAt datetime2(3) NOT NULL DEFAULT SYSUTCDATETIME(),
        CONSTRAINT CK_PortalRuntimeConfigDraftHistory_ExpectedRevision CHECK (ExpectedRevision=Revision-1),
        CONSTRAINT CK_PortalRuntimeConfigDraftHistory_RestoreRevision CHECK (RestoreRevision IS NULL OR (RestoreRevision>=0 AND RestoreRevision<ExpectedRevision)),
        CONSTRAINT PK_PortalRuntimeConfigDraftHistory PRIMARY KEY (SiteId, Revision),
        CONSTRAINT UQ_PortalRuntimeConfigDraftHistory_Request UNIQUE (SiteId, IdempotencyKey)
    );

-- Revision zero represents the empty override document and has no audit entry.
IF NOT EXISTS (SELECT 1 FROM dbo.PortalRuntimeConfigDraftHead WHERE SiteId=N'default')
    INSERT dbo.PortalRuntimeConfigDraftHead (SiteId, Revision) VALUES (N'default', 0);
COMMIT TRANSACTION;

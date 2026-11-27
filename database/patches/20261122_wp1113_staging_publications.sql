SET XACT_ABORT ON;
IF DB_NAME() <> N'MappedIn3DModels_STG'
   OR DB_ID() = ISNULL(DB_ID(N'MappedIn3DModels'), -1)
    THROW 51320, 'WP11-13 publication migration requires isolated staging', 1;

BEGIN TRANSACTION;
DECLARE @lock int;
EXEC @lock=sys.sp_getapplock @Resource=N'WP05:site:default', @LockMode=N'Exclusive',
    @LockOwner=N'Transaction', @LockTimeout=15000;
IF @lock < 0 THROW 51321, 'WP11-13 publication migration lock unavailable', 1;

IF OBJECT_ID(N'dbo.PortalStagingPublicationHead',N'U') IS NULL
    CREATE TABLE dbo.PortalStagingPublicationHead (
        SiteId nvarchar(50) NOT NULL PRIMARY KEY,
        Revision int NOT NULL CHECK (Revision BETWEEN 0 AND 1000000)
    );

IF OBJECT_ID(N'dbo.PortalStagingPublicationVersions',N'U') IS NULL
    CREATE TABLE dbo.PortalStagingPublicationVersions (
        SiteId nvarchar(50) NOT NULL REFERENCES dbo.PortalStagingPublicationHead(SiteId),
        Revision int NOT NULL CHECK (Revision BETWEEN 1 AND 1000000),
        ExpectedRevision int NOT NULL CHECK (ExpectedRevision >= 0),
        RestoreRevision int NULL CHECK (RestoreRevision >= 1),
        ManifestJson nvarchar(max) NOT NULL CHECK (ISJSON(ManifestJson)=1),
        ManifestSha256 char(64) NOT NULL,
        RequestId uniqueidentifier NOT NULL UNIQUE,
        RequestSha256 char(64) NOT NULL,
        Actor nvarchar(200) NOT NULL,
        CreatedAt datetime2(3) NOT NULL DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_PortalStagingPublicationVersions PRIMARY KEY (SiteId,Revision),
        CONSTRAINT CK_PortalStagingPublicationSequence CHECK (Revision=ExpectedRevision+1 AND
            (RestoreRevision IS NULL OR RestoreRevision<=ExpectedRevision))
    );

IF NOT EXISTS (SELECT 1 FROM dbo.PortalStagingPublicationHead WHERE SiteId=N'default')
    INSERT dbo.PortalStagingPublicationHead(SiteId,Revision) VALUES (N'default',0);
COMMIT TRANSACTION;

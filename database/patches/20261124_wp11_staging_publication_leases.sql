SET XACT_ABORT ON;
IF DB_NAME() COLLATE Latin1_General_100_BIN2 <> N'MappedIn3DModels_STG'
   OR DB_ID() = ISNULL(DB_ID(N'MappedIn3DModels'), -1)
    THROW 51330, 'WP11 publication lease migration requires isolated staging', 1;

BEGIN TRANSACTION;
DECLARE @lock int;
EXEC @lock=sys.sp_getapplock @Resource=N'WP05:site:default', @LockMode=N'Exclusive',
    @LockOwner=N'Transaction', @LockTimeout=15000;
IF @lock < 0 THROW 51331, 'WP11 publication lease migration lock unavailable', 1;

IF OBJECT_ID(N'dbo.PortalStagingPublicationVersions',N'U') IS NULL
    THROW 51332, 'Install the staging publication schema before WP11 publication leases', 1;

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id=OBJECT_ID(N'dbo.PortalStagingPublicationVersions')
               AND name=N'UX_PortalStagingPublicationVersions_Binding')
    CREATE UNIQUE INDEX UX_PortalStagingPublicationVersions_Binding
        ON dbo.PortalStagingPublicationVersions(SiteId,Revision,ManifestSha256);

IF OBJECT_ID(N'dbo.PortalStagingPublicationLeases',N'U') IS NULL
    CREATE TABLE dbo.PortalStagingPublicationLeases (
        LeaseId uniqueidentifier NOT NULL CONSTRAINT PK_PortalStagingPublicationLeases PRIMARY KEY,
        SiteId nvarchar(50) NOT NULL CONSTRAINT CK_PortalStagingPublicationLeases_Site CHECK (SiteId=N'default'),
        OwnerAdminId int NOT NULL CONSTRAINT CK_PortalStagingPublicationLeases_Owner CHECK (OwnerAdminId>0),
        PublicationRevision int NOT NULL,
        ManifestSha256 char(64) NOT NULL,
        LeaseRevision int NOT NULL CONSTRAINT CK_PortalStagingPublicationLeases_Revision CHECK (LeaseRevision>0),
        CreatedAtUtc datetime2(3) NOT NULL,
        UpdatedAtUtc datetime2(3) NOT NULL,
        ExpiresAtUtc datetime2(3) NOT NULL,
        CONSTRAINT FK_PortalStagingPublicationLeases_Binding FOREIGN KEY (SiteId,PublicationRevision,ManifestSha256)
            REFERENCES dbo.PortalStagingPublicationVersions(SiteId,Revision,ManifestSha256),
        CONSTRAINT CK_PortalStagingPublicationLeases_Digest CHECK (LEN(ManifestSha256)=64 AND
            ManifestSha256 COLLATE Latin1_General_100_BIN2 NOT LIKE '%[^0-9a-f]%'),
        CONSTRAINT CK_PortalStagingPublicationLeases_Utc CHECK (CreatedAtUtc<=UpdatedAtUtc AND
            DATEDIFF_BIG(millisecond,UpdatedAtUtc,ExpiresAtUtc) BETWEEN 30000 AND 900000)
    );

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id=OBJECT_ID(N'dbo.PortalStagingPublicationLeases')
               AND name=N'IX_PortalStagingPublicationLeases_Active')
    CREATE INDEX IX_PortalStagingPublicationLeases_Active
        ON dbo.PortalStagingPublicationLeases(SiteId,ExpiresAtUtc,LeaseId)
        INCLUDE (PublicationRevision,ManifestSha256,LeaseRevision);

IF OBJECT_ID(N'dbo.PortalStagingPublicationLeaseRequests',N'U') IS NULL
    CREATE TABLE dbo.PortalStagingPublicationLeaseRequests (
        RequestId uniqueidentifier NOT NULL CONSTRAINT PK_PortalStagingPublicationLeaseRequests PRIMARY KEY,
        RequestSha256 char(64) NOT NULL,
        LeaseId uniqueidentifier NOT NULL
            REFERENCES dbo.PortalStagingPublicationLeases(LeaseId),
        AppliedLeaseRevision int NOT NULL
            CONSTRAINT CK_PortalStagingPublicationLeaseRequests_Revision CHECK (AppliedLeaseRevision>0),
        CONSTRAINT UQ_PortalStagingPublicationLeaseRequests_LeaseRevision UNIQUE (LeaseId,AppliedLeaseRevision)
    );
COMMIT TRANSACTION;

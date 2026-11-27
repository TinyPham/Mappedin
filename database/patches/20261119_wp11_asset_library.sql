SET XACT_ABORT ON;
IF DB_NAME() <> N'MappedIn3DModels_STG'
   OR DB_ID() = ISNULL(DB_ID(N'MappedIn3DModels'), -1)
    THROW 51110, 'WP11 requires the independent staging database', 1;

BEGIN TRANSACTION;
DECLARE @lock int;
EXEC @lock=sys.sp_getapplock @Resource=N'WP05:site:default', @LockMode=N'Exclusive',
    @LockOwner=N'Transaction', @LockTimeout=15000;
IF @lock < 0 THROW 51111, 'WP11 migration could not acquire the site lock', 1;

IF OBJECT_ID(N'dbo.PortalAssetLibraryHeads',N'U') IS NULL
    CREATE TABLE dbo.PortalAssetLibraryHeads (
        AssetId uniqueidentifier NOT NULL PRIMARY KEY,
        Kind varchar(16) NOT NULL CHECK (Kind IN ('photo','icon','thumbnail')),
        LatestRevision int NOT NULL CHECK (LatestRevision BETWEEN 1 AND 100)
    );

-- Immutable raster revisions. Only the server-side re-encoded raster is stored.
IF OBJECT_ID(N'dbo.PortalAssetLibraryRevisions',N'U') IS NULL
    CREATE TABLE dbo.PortalAssetLibraryRevisions (
        AssetId uniqueidentifier NOT NULL REFERENCES dbo.PortalAssetLibraryHeads(AssetId),
        Revision int NOT NULL CHECK (Revision BETWEEN 1 AND 100),
        Label nvarchar(160) NOT NULL,
        OriginalFilename nvarchar(200) NOT NULL,
        LicenseNote nvarchar(500) NOT NULL,
        AltText nvarchar(200) NOT NULL,
        SourceSha256 char(64) NOT NULL,
        Sha256 char(64) NOT NULL,
        MimeType varchar(20) NOT NULL CHECK (MimeType IN ('image/png','image/jpeg','image/webp')),
        SizeBytes int NOT NULL CHECK (SizeBytes BETWEEN 1 AND 5242880),
        Width int NOT NULL CHECK (Width BETWEEN 1 AND 4096),
        Height int NOT NULL CHECK (Height BETWEEN 1 AND 4096),
        Bytes varbinary(max) NOT NULL,
        UploadRequestId uniqueidentifier NOT NULL UNIQUE,
        UploadRequestSha256 char(64) NOT NULL,
        UploadedBy nvarchar(200) NOT NULL,
        CreatedAt datetime2(3) NOT NULL DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_PortalAssetLibraryRevisions PRIMARY KEY (AssetId,Revision),
        CONSTRAINT CK_PortalAssetLibraryRevisions_Size CHECK (DATALENGTH(Bytes)=SizeBytes)
    );

-- A revision has at most one review. Approving a replacement does not
-- mutate, delete or re-point earlier versions.
IF OBJECT_ID(N'dbo.PortalAssetLibraryReviews',N'U') IS NULL
    CREATE TABLE dbo.PortalAssetLibraryReviews (
        AssetId uniqueidentifier NOT NULL,
        Revision int NOT NULL,
        Decision varchar(8) NOT NULL CHECK (Decision IN ('approve','reject')),
        Note nvarchar(500) NOT NULL,
        Actor nvarchar(200) NOT NULL,
        RequestId uniqueidentifier NOT NULL UNIQUE,
        RequestSha256 char(64) NOT NULL,
        ReviewedAt datetime2(3) NOT NULL DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_PortalAssetLibraryReviews PRIMARY KEY (AssetId,Revision),
        CONSTRAINT FK_PortalAssetLibraryReviews_Revision FOREIGN KEY (AssetId,Revision)
            REFERENCES dbo.PortalAssetLibraryRevisions(AssetId,Revision)
    );
COMMIT TRANSACTION;

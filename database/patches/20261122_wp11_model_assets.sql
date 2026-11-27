SET XACT_ABORT ON;
IF DB_NAME() <> N'MappedIn3DModels_STG'
   OR DB_ID() = ISNULL(DB_ID(N'MappedIn3DModels'), -1)
    THROW 51300, 'Model asset migration requires isolated staging', 1;

BEGIN TRANSACTION;
DECLARE @lock int;
EXEC @lock=sys.sp_getapplock @Resource=N'WP05:site:default', @LockMode=N'Exclusive',
    @LockOwner=N'Transaction', @LockTimeout=15000;
IF @lock < 0 THROW 51301, 'Model asset migration lock unavailable', 1;

IF OBJECT_ID(N'dbo.PortalModelAssetHeads',N'U') IS NULL
    CREATE TABLE dbo.PortalModelAssetHeads (
        AssetId uniqueidentifier NOT NULL PRIMARY KEY,
        LatestRevision int NOT NULL CHECK (LatestRevision BETWEEN 1 AND 100)
    );

IF OBJECT_ID(N'dbo.PortalModelAssetRevisions',N'U') IS NULL
    CREATE TABLE dbo.PortalModelAssetRevisions (
        AssetId uniqueidentifier NOT NULL REFERENCES dbo.PortalModelAssetHeads(AssetId),
        Revision int NOT NULL CHECK (Revision BETWEEN 1 AND 100),
        Label nvarchar(160) NOT NULL,
        OriginalFilename nvarchar(200) NOT NULL,
        LicenseNote nvarchar(500) NOT NULL,
        Sha256 char(64) NOT NULL,
        Format varchar(4) NOT NULL CHECK (Format IN ('glb','gltf')),
        SizeBytes int NOT NULL CHECK (SizeBytes BETWEEN 1 AND 8388608),
        ReportJson nvarchar(max) NOT NULL CHECK (ISJSON(ReportJson)=1),
        Bytes varbinary(max) NOT NULL,
        UploadRequestId uniqueidentifier NOT NULL UNIQUE,
        UploadRequestSha256 char(64) NOT NULL,
        UploadedBy nvarchar(200) NOT NULL,
        CreatedAt datetime2(3) NOT NULL DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_PortalModelAssetRevisions PRIMARY KEY (AssetId,Revision),
        CONSTRAINT CK_PortalModelAssetRevisions_Length CHECK (DATALENGTH(Bytes)=SizeBytes)
    );

IF OBJECT_ID(N'dbo.PortalModelAssetReviews',N'U') IS NULL
    CREATE TABLE dbo.PortalModelAssetReviews (
        AssetId uniqueidentifier NOT NULL,
        Revision int NOT NULL,
        Decision varchar(8) NOT NULL CHECK (Decision IN ('approve','reject')),
        Note nvarchar(500) NOT NULL,
        Actor nvarchar(200) NOT NULL,
        RequestId uniqueidentifier NOT NULL UNIQUE,
        RequestSha256 char(64) NOT NULL,
        ReviewedAt datetime2(3) NOT NULL DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_PortalModelAssetReviews PRIMARY KEY (AssetId,Revision),
        CONSTRAINT FK_PortalModelAssetReviews_Revision FOREIGN KEY (AssetId,Revision)
            REFERENCES dbo.PortalModelAssetRevisions(AssetId,Revision)
    );
COMMIT TRANSACTION;

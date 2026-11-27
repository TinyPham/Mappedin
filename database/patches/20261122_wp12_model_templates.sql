SET XACT_ABORT ON;
IF DB_NAME() <> N'MappedIn3DModels_STG'
   OR DB_ID() = ISNULL(DB_ID(N'MappedIn3DModels'), -1)
    THROW 51200, 'WP12 requires the independent staging database', 1;

BEGIN TRANSACTION;
DECLARE @lock int;
EXEC @lock = sys.sp_getapplock @Resource=N'WP05:site:default', @LockMode=N'Exclusive',
    @LockOwner=N'Transaction', @LockTimeout=15000;
IF @lock < 0 THROW 51201, 'WP12 migration could not acquire the staging lock', 1;

IF OBJECT_ID(N'dbo.PortalAssetLibraryRevisions', N'U') IS NULL
    THROW 51202, 'Apply the WP11 asset library migration to staging first', 1;

IF OBJECT_ID(N'dbo.PortalModelTemplateVersions', N'U') IS NULL
    CREATE TABLE dbo.PortalModelTemplateVersions (
        TemplateId uniqueidentifier NOT NULL,
        Version int NOT NULL CHECK (Version BETWEEN 1 AND 2147483647),
        DocumentJson nvarchar(max) NOT NULL CHECK (ISJSON(DocumentJson)=1),
        ThumbnailAssetId uniqueidentifier NULL,
        ThumbnailRevision int NULL,
        ThumbnailSha256 char(64) NULL,
        Note nvarchar(500) NOT NULL,
        RestoredFromVersion int NULL,
        CreatedBy nvarchar(200) NOT NULL,
        CreatedAt datetime2(3) NOT NULL DEFAULT SYSUTCDATETIME(),
        PreviewSha256 char(64) NOT NULL,
        VersionSha256 char(64) NOT NULL,
        RequestId uniqueidentifier NOT NULL,
        RequestSha256 char(64) NOT NULL,
        CONSTRAINT PK_PortalModelTemplateVersions PRIMARY KEY (TemplateId, Version),
        CONSTRAINT UQ_PortalModelTemplateVersions_Request UNIQUE (RequestId),
        CONSTRAINT FK_PortalModelTemplateVersions_Thumbnail FOREIGN KEY (ThumbnailAssetId, ThumbnailRevision)
            REFERENCES dbo.PortalAssetLibraryRevisions (AssetId, Revision),
        CONSTRAINT CK_PortalModelTemplateVersions_Thumbnail CHECK (
            (ThumbnailAssetId IS NULL AND ThumbnailRevision IS NULL AND ThumbnailSha256 IS NULL)
            OR (ThumbnailAssetId IS NOT NULL AND ThumbnailRevision IS NOT NULL AND ThumbnailSha256 IS NOT NULL)),
        CONSTRAINT CK_PortalModelTemplateVersions_Restore CHECK (
            RestoredFromVersion IS NULL OR (RestoredFromVersion > 0 AND RestoredFromVersion < Version))
    );

IF OBJECT_ID(N'dbo.PortalModelTemplateSubCategories', N'U') IS NULL
    CREATE TABLE dbo.PortalModelTemplateSubCategories (
        TemplateId uniqueidentifier NOT NULL,
        Version int NOT NULL,
        SubCategoryID int NOT NULL,
        CONSTRAINT PK_PortalModelTemplateSubCategories PRIMARY KEY (TemplateId, Version, SubCategoryID),
        CONSTRAINT FK_PortalModelTemplateSubCategories_Version FOREIGN KEY (TemplateId, Version)
            REFERENCES dbo.PortalModelTemplateVersions (TemplateId, Version),
        CONSTRAINT FK_PortalModelTemplateSubCategories_Category FOREIGN KEY (SubCategoryID)
            REFERENCES dbo.SubCategories (SubCategoryID)
    );
COMMIT TRANSACTION;

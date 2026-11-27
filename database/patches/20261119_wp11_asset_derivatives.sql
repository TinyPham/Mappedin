SET XACT_ABORT ON;
IF DB_NAME() <> N'MappedIn3DModels_STG'
   OR DB_ID() = ISNULL(DB_ID(N'MappedIn3DModels'), -1)
    THROW 51112, 'WP11 asset derivatives require the independent staging database', 1;

BEGIN TRANSACTION;
DECLARE @lock int;
EXEC @lock=sys.sp_getapplock @Resource=N'WP05:site:default', @LockMode=N'Exclusive',
    @LockOwner=N'Transaction', @LockTimeout=15000;
IF @lock < 0 THROW 51113, 'WP11 derivatives migration could not acquire the site lock', 1;

IF OBJECT_ID(N'dbo.PortalAssetLibraryRevisions',N'U') IS NULL
    THROW 51114, 'Apply the WP11 asset library migration before asset derivatives', 1;

IF OBJECT_ID(N'dbo.PortalAssetLibraryDerivatives',N'U') IS NULL
BEGIN
    ALTER TABLE dbo.PortalAssetLibraryRevisions
        ADD CONSTRAINT UQ_PortalAssetLibraryRevisions_IdentityHash UNIQUE (AssetId,Revision,Sha256);

    CREATE TABLE dbo.PortalAssetLibraryDerivatives (
        AssetId uniqueidentifier NOT NULL,
        Revision int NOT NULL CHECK (Revision=1),
        ParentAssetId uniqueidentifier NOT NULL,
        ParentRevision int NOT NULL,
        ParentSha256 char(64) NOT NULL,
        MaxWidth int NOT NULL CHECK (MaxWidth BETWEEN 1 AND 1024),
        MaxHeight int NOT NULL CHECK (MaxHeight BETWEEN 1 AND 1024),
        CropLeft int NULL,
        CropTop int NULL,
        CropWidth int NULL,
        CropHeight int NULL,
        CONSTRAINT PK_PortalAssetLibraryDerivatives PRIMARY KEY (AssetId,Revision),
        CONSTRAINT FK_PortalAssetLibraryDerivatives_Revision FOREIGN KEY (AssetId,Revision)
            REFERENCES dbo.PortalAssetLibraryRevisions(AssetId,Revision),
        CONSTRAINT FK_PortalAssetLibraryDerivatives_Parent FOREIGN KEY (ParentAssetId,ParentRevision,ParentSha256)
            REFERENCES dbo.PortalAssetLibraryRevisions(AssetId,Revision,Sha256),
        CONSTRAINT CK_PortalAssetLibraryDerivatives_SeparateAsset CHECK (AssetId<>ParentAssetId),
        CONSTRAINT CK_PortalAssetLibraryDerivatives_Crop CHECK (
            (CropLeft IS NULL AND CropTop IS NULL AND CropWidth IS NULL AND CropHeight IS NULL)
            OR (CropLeft IS NOT NULL AND CropTop IS NOT NULL AND CropWidth IS NOT NULL AND CropHeight IS NOT NULL
                AND CropLeft BETWEEN 0 AND 4095 AND CropTop BETWEEN 0 AND 4095
                AND CropWidth BETWEEN 1 AND 4096 AND CropHeight BETWEEN 1 AND 4096)
        )
    );
END;
COMMIT TRANSACTION;

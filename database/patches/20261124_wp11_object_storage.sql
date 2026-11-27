SET XACT_ABORT ON;
IF DB_NAME() <> N'MappedIn3DModels_STG'
   OR DB_ID() = ISNULL(DB_ID(N'MappedIn3DModels'), -1)
    THROW 51320, 'WP11 object storage requires the independent staging database', 1;

BEGIN TRY
    BEGIN TRANSACTION;
    DECLARE @lock int;
    EXEC @lock=sys.sp_getapplock @Resource=N'WP05:site:default', @LockMode=N'Exclusive',
        @LockOwner=N'Transaction', @LockTimeout=15000;
    IF @lock < 0 THROW 51321, 'WP11 object storage migration could not acquire the site lock', 1;
    IF OBJECT_ID(N'dbo.PortalAssetLibraryRevisions',N'U') IS NULL
       OR OBJECT_ID(N'dbo.PortalModelAssetRevisions',N'U') IS NULL
        THROW 51322, 'WP11 asset and model migrations are required', 1;

    -- A NULL Bytes cell is a content-addressed object reference by Sha256.
    -- Existing inline bytes retain their size constraint and are not migrated.
    IF COLUMNPROPERTY(OBJECT_ID(N'dbo.PortalAssetLibraryRevisions'),N'Bytes',N'AllowsNull')=0
    BEGIN
        ALTER TABLE dbo.PortalAssetLibraryRevisions DROP CONSTRAINT CK_PortalAssetLibraryRevisions_Size;
        ALTER TABLE dbo.PortalAssetLibraryRevisions ALTER COLUMN Bytes varbinary(max) NULL;
        ALTER TABLE dbo.PortalAssetLibraryRevisions WITH CHECK ADD CONSTRAINT CK_PortalAssetLibraryRevisions_Size
            CHECK (Bytes IS NULL OR DATALENGTH(Bytes)=SizeBytes);
    END;

    IF COLUMNPROPERTY(OBJECT_ID(N'dbo.PortalModelAssetRevisions'),N'Bytes',N'AllowsNull')=0
    BEGIN
        ALTER TABLE dbo.PortalModelAssetRevisions DROP CONSTRAINT CK_PortalModelAssetRevisions_Length;
        ALTER TABLE dbo.PortalModelAssetRevisions ALTER COLUMN Bytes varbinary(max) NULL;
        ALTER TABLE dbo.PortalModelAssetRevisions WITH CHECK ADD CONSTRAINT CK_PortalModelAssetRevisions_Length
            CHECK (Bytes IS NULL OR DATALENGTH(Bytes)=SizeBytes);
    END;
    COMMIT TRANSACTION;
END TRY
BEGIN CATCH
    IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;
    THROW;
END CATCH;

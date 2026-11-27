SET XACT_ABORT ON;
IF DB_NAME() <> N'MappedIn3DModels_STG' OR DB_ID() = DB_ID(N'MappedIn3DModels')
    THROW 52341, 'Service templates require the independent staging database.', 1;

BEGIN TRY
    BEGIN TRANSACTION;
    DECLARE @lock int;
    EXEC @lock = sys.sp_getapplock @Resource=N'WP05:site:default', @LockMode=N'Exclusive',
        @LockOwner=N'Transaction', @LockTimeout=15000;
    IF @lock < 0 THROW 52342, 'Could not acquire the staging migration lock.', 1;
    IF OBJECT_ID(N'dbo.PortalV3Audit',N'U') IS NULL
        THROW 52343, 'Apply the Portal V3 foundation migration first.', 1;

    IF OBJECT_ID(N'dbo.PortalV3ServiceTemplates',N'U') IS NULL
        CREATE TABLE dbo.PortalV3ServiceTemplates (
            SiteId nvarchar(50) NOT NULL,
            TemplateId uniqueidentifier NOT NULL,
            Revision int NOT NULL CHECK (Revision > 0),
            ValueJson nvarchar(max) NOT NULL CHECK (ISJSON(ValueJson) = 1),
            UpdatedBy nvarchar(200) NOT NULL,
            UpdatedAt datetime2(3) NOT NULL DEFAULT SYSUTCDATETIME(),
            ArchivedAt datetime2(3) NULL,
            PRIMARY KEY (SiteId,TemplateId)
        );

    IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id=OBJECT_ID(N'dbo.PortalV3ServiceTemplates')
                   AND name=N'IX_PortalV3ServiceTemplates_Active')
        CREATE INDEX IX_PortalV3ServiceTemplates_Active
            ON dbo.PortalV3ServiceTemplates(SiteId,ArchivedAt,UpdatedAt DESC,TemplateId);

    COMMIT TRANSACTION;
END TRY
BEGIN CATCH
    IF XACT_STATE() <> 0 ROLLBACK TRANSACTION;
    THROW;
END CATCH;

SET XACT_ABORT ON;
IF DB_NAME() <> N'MappedIn3DModels_STG' OR DB_ID() = DB_ID(N'MappedIn3DModels')
    THROW 52300, 'Portal service catalog requires the independent staging database.', 1;
BEGIN TRY
    BEGIN TRANSACTION;
    DECLARE @lock int;
    EXEC @lock = sys.sp_getapplock @Resource=N'WP05:site:default', @LockMode=N'Exclusive',
        @LockOwner=N'Transaction',@LockTimeout=15000;
    IF @lock < 0 THROW 52301, 'Could not acquire the staging migration lock.',1;
    IF OBJECT_ID(N'dbo.PortalV3Drafts',N'U') IS NULL
        THROW 52302, 'Apply the Portal V3 content migration before the service catalog.',1;
    IF OBJECT_ID(N'dbo.CK_PortalV3Drafts_KindWithService',N'C') IS NULL
    BEGIN
        DECLARE @prior sysname = (SELECT name FROM sys.check_constraints
            WHERE parent_object_id=OBJECT_ID(N'dbo.PortalV3Drafts') AND parent_column_id=COLUMNPROPERTY(parent_object_id,N'Kind',N'ColumnId'));
        IF @prior IS NULL THROW 52303, 'Expected PortalV3Drafts Kind constraint was not found.',1;
        DECLARE @statement nvarchar(400) = N'ALTER TABLE dbo.PortalV3Drafts DROP CONSTRAINT '+QUOTENAME(@prior)+N';';
        EXEC sys.sp_executesql @statement;
        ALTER TABLE dbo.PortalV3Drafts WITH CHECK ADD CONSTRAINT CK_PortalV3Drafts_KindWithService
            CHECK (Kind IN ('place','partner','campaign','settings','service'));
    END;
    COMMIT TRANSACTION;
END TRY
BEGIN CATCH
    IF XACT_STATE() <> 0 ROLLBACK TRANSACTION;
    THROW;
END CATCH;

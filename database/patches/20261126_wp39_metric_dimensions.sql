SET XACT_ABORT ON;
IF DB_NAME()<>N'MappedIn3DModels_STG' OR DB_ID()=DB_ID(N'MappedIn3DModels')
    THROW 52330,'Metric dimensions require the independent staging database.',1;

BEGIN TRY
    BEGIN TRANSACTION;
    DECLARE @lock int;
    EXEC @lock=sys.sp_getapplock @Resource=N'WP05:site:default',@LockMode=N'Exclusive',@LockOwner=N'Transaction',@LockTimeout=15000;
    IF @lock<0 THROW 52331,'Could not acquire the staging migration lock.',1;
    IF OBJECT_ID(N'dbo.PortalV3Metrics',N'U') IS NULL THROW 52332,'Apply the Portal V3 metrics migration first.',1;

    IF COL_LENGTH(N'dbo.PortalV3Metrics',N'ReleaseId') IS NULL
        ALTER TABLE dbo.PortalV3Metrics ADD ReleaseId uniqueidentifier NULL;
    IF COL_LENGTH(N'dbo.PortalV3Metrics',N'EntityId') IS NULL
        ALTER TABLE dbo.PortalV3Metrics ADD EntityId uniqueidentifier NULL;
    IF OBJECT_ID(N'dbo.CK_PortalV3Metrics_EventKind',N'C') IS NULL
    BEGIN
        DECLARE @previous sysname;
        SELECT @previous=name FROM sys.check_constraints
        WHERE parent_object_id=OBJECT_ID(N'dbo.PortalV3Metrics')
          AND parent_column_id=COLUMNPROPERTY(parent_object_id,'Kind','ColumnId')
          AND definition LIKE N'%booking-referral%' AND definition LIKE N'%campaign-open%';
        IF @previous IS NULL THROW 52333,'Portal V3 metrics kind constraint was not found.',1;
        DECLARE @statement nvarchar(300)=N'ALTER TABLE dbo.PortalV3Metrics DROP CONSTRAINT '+QUOTENAME(@previous);
        EXEC sys.sp_executesql @statement;
        ALTER TABLE dbo.PortalV3Metrics ADD CONSTRAINT CK_PortalV3Metrics_EventKind CHECK (
            Kind IN ('search','place-open','campaign-impression','campaign-open','route-request','booking-referral'));
    END;
    COMMIT TRANSACTION;
END TRY
BEGIN CATCH
    IF XACT_STATE()<>0 ROLLBACK TRANSACTION;
    THROW;
END CATCH;

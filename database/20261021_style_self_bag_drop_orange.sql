USE [MappedIn3DModels];
SET NOCOUNT ON;
SET XACT_ABORT ON;
BEGIN TRY
    BEGIN TRANSACTION;
    IF (SELECT COUNT(DISTINCT al.MappedinID) FROM dbo.AreaCategory ac
        JOIN dbo.AreaList al ON al.AreaListID=ac.AreaListID
        WHERE ac.SubCategoryID=7951) <> 64
        THROW 50023, 'Expected 64 Self Bag Drop areas before changing the orange background.', 1;
    MERGE dbo.AreaColorOverrides AS target
    USING (SELECT DISTINCT al.MappedinID FROM dbo.AreaList al
           JOIN dbo.AreaCategory ac ON ac.AreaListID=al.AreaListID
           WHERE ac.SubCategoryID=7951) AS source
    ON target.MappedinID=source.MappedinID
    WHEN MATCHED THEN UPDATE SET ColorHex=N'#F58220', UpdatedAt=SYSUTCDATETIME(),
        UpdatedBy=N'migration:20261021_self_bag_drop_orange'
    WHEN NOT MATCHED THEN INSERT (MappedinID,ColorHex,UpdatedAt,UpdatedBy)
        VALUES(source.MappedinID,N'#F58220',SYSUTCDATETIME(),N'migration:20261021_self_bag_drop_orange');
    COMMIT TRANSACTION;
END TRY
BEGIN CATCH
    IF XACT_STATE()<>0 ROLLBACK TRANSACTION;
    THROW;
END CATCH;

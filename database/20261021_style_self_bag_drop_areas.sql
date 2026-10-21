USE [MappedIn3DModels];
SET NOCOUNT ON;
SET XACT_ABORT ON;

BEGIN TRY
    BEGIN TRANSACTION;

    DECLARE @SelfBagDropSubCategoryID INT = 7951;
    DECLARE @SelfBagDropColor NVARCHAR(7) = N'#2AA7C9';

    IF OBJECT_ID(N'dbo.AreaColorOverrides', N'U') IS NULL
        THROW 50021, 'AreaColorOverrides table does not exist.', 1;

    IF (SELECT COUNT(*)
        FROM dbo.AreaCategory ac
        WHERE ac.SubCategoryID = @SelfBagDropSubCategoryID) <> 64
        THROW 50022, 'Expected exactly 64 Self Bag Drop assignments.', 1;

    MERGE dbo.AreaColorOverrides AS target
    USING (
        SELECT DISTINCT al.MappedinID
        FROM dbo.AreaList al
        JOIN dbo.AreaCategory ac ON ac.AreaListID = al.AreaListID
        WHERE ac.SubCategoryID = @SelfBagDropSubCategoryID
          AND al.MappedinID IS NOT NULL
    ) AS source
    ON target.MappedinID = source.MappedinID
    WHEN MATCHED THEN
        UPDATE SET
            ColorHex = @SelfBagDropColor,
            UpdatedAt = SYSUTCDATETIME(),
            UpdatedBy = N'migration:20261021_style_self_bag_drop_areas'
    WHEN NOT MATCHED THEN
        INSERT (MappedinID, ColorHex, UpdatedAt, UpdatedBy)
        VALUES (source.MappedinID, @SelfBagDropColor, SYSUTCDATETIME(), N'migration:20261021_style_self_bag_drop_areas');

    COMMIT TRANSACTION;
END TRY
BEGIN CATCH
    IF XACT_STATE() <> 0 ROLLBACK TRANSACTION;
    THROW;
END CATCH;

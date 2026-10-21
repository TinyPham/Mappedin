USE [MappedIn3DModels];
SET NOCOUNT ON;
SET XACT_ABORT ON;

BEGIN TRY
    BEGIN TRANSACTION;

    DECLARE @CheckinSubCategoryID INT = 88;
    DECLARE @DepartureCategoryID INT;
    DECLARE @SupSubCategoryID INT;
    DECLARE @SelfBagDropSubCategoryID INT;

    SELECT @DepartureCategoryID = CategoryID
    FROM dbo.SubCategories
    WHERE SubCategoryID = @CheckinSubCategoryID;

    IF @DepartureCategoryID IS NULL
        THROW 50011, 'Check-in subcategory 88 was not found.', 1;

    -- Keep SUP and Self Bag Drop beside the existing Check-in Area under
    -- the same parent category: "Thủ tục chuyến bay đi / Departure Procedures".
    SELECT @SupSubCategoryID = SubCategoryID
    FROM dbo.SubCategories
    WHERE CategoryID = @DepartureCategoryID
      AND (IconPath = N'DepartureFlightProcedures/SUP-desk.png' OR SubCategoryName = N'Quầy SUP');

    IF @SupSubCategoryID IS NULL
    BEGIN
        INSERT INTO dbo.SubCategories
            (CategoryID, IconPath, DisplayOrder, SubCategoryName, EN, ZH, JA, KO)
        VALUES
            (@DepartureCategoryID, N'DepartureFlightProcedures/SUP-desk.png', 2,
             N'Quầy SUP', N'SUP Desk', N'SUP柜台', N'SUPカウンター', N'SUP 카운터');
        SET @SupSubCategoryID = CONVERT(INT, SCOPE_IDENTITY());
    END
    ELSE
    BEGIN
        UPDATE dbo.SubCategories
        SET IconPath = N'DepartureFlightProcedures/SUP-desk.png',
            DisplayOrder = 2,
            SubCategoryName = N'Quầy SUP',
            EN = N'SUP Desk',
            ZH = N'SUP柜台',
            JA = N'SUPカウンター',
            KO = N'SUP 카운터'
        WHERE SubCategoryID = @SupSubCategoryID;
    END;

    SELECT @SelfBagDropSubCategoryID = SubCategoryID
    FROM dbo.SubCategories
    WHERE CategoryID = @DepartureCategoryID
      AND (IconPath = N'DepartureFlightProcedures/Self Bag Drop.png' OR SubCategoryName = N'Self Bag Drop');

    IF @SelfBagDropSubCategoryID IS NULL
    BEGIN
        INSERT INTO dbo.SubCategories
            (CategoryID, IconPath, DisplayOrder, SubCategoryName, EN, ZH, JA, KO)
        VALUES
            (@DepartureCategoryID, N'DepartureFlightProcedures/Self Bag Drop.png', 1,
             N'Self Bag Drop', N'Self Bag Drop', N'自助行李托运', N'セルフバッグドロップ', N'셀프 백드롭');
        SET @SelfBagDropSubCategoryID = CONVERT(INT, SCOPE_IDENTITY());
    END
    ELSE
    BEGIN
        UPDATE dbo.SubCategories
        SET IconPath = N'DepartureFlightProcedures/Self Bag Drop.png',
            DisplayOrder = 1,
            SubCategoryName = N'Self Bag Drop',
            EN = N'Self Bag Drop',
            ZH = N'自助行李托运',
            JA = N'セルフバッグドロップ',
            KO = N'셀프 백드롭'
        WHERE SubCategoryID = @SelfBagDropSubCategoryID;
    END;

    DECLARE @SupMappedinIDs TABLE (MappedinID NVARCHAR(100) PRIMARY KEY);
    INSERT INTO @SupMappedinIDs (MappedinID)
    VALUES
        (N's_e5b1b8b279f8041d'), (N's_d3aa18317cf4c958'), (N's_92d43ddf1e3a093e'),
        (N's_ee2750626f16e5b5'), (N's_a8809379f02087a0'), (N's_865422805d0884cb'),
        (N's_343cbc4d3840e0b4'), (N's_bf2d2d1a8396a426'), (N's_6812883ca3592058'),
        (N's_15aa51700e065178'), (N's_c7a43d46671a54de'), (N's_fa90b20ff5ba0213'),
        (N's_7c748b49b26e1b8d'), (N's_a9e577a4dd1ef84b'), (N's_2159222c1eb93739'),
        (N's_824470af28783353');

    IF (SELECT COUNT(*) FROM dbo.AreaList al JOIN @SupMappedinIDs s ON s.MappedinID = al.MappedinID) <> 16
        THROW 50012, 'One or more SUP desk areas are missing from AreaList.', 1;

    -- Move each SUP desk out of the generic check-in subcategory and into its
    -- own subcategory so it receives SUP-desk.png while staying in Category 19.
    UPDATE ac
    SET ac.SubCategoryID = @SupSubCategoryID
    FROM dbo.AreaCategory ac
    JOIN dbo.AreaList al ON al.AreaListID = ac.AreaListID
    JOIN @SupMappedinIDs s ON s.MappedinID = al.MappedinID
    WHERE ac.SubCategoryID = @CheckinSubCategoryID;

    INSERT INTO dbo.AreaCategory (AreaListID, SubCategoryID)
    SELECT al.AreaListID, @SupSubCategoryID
    FROM dbo.AreaList al
    JOIN @SupMappedinIDs s ON s.MappedinID = al.MappedinID
    WHERE NOT EXISTS (
        SELECT 1 FROM dbo.AreaCategory ac
        WHERE ac.AreaListID = al.AreaListID AND ac.SubCategoryID = @SupSubCategoryID
    );

    DECLARE @SelfBagDropCounters TABLE (CounterCode NVARCHAR(10) PRIMARY KEY);
    INSERT INTO @SelfBagDropCounters (CounterCode)
    VALUES
        (N'A1'),(N'A2'),(N'A3'),(N'A4'),
        (N'B1'),(N'B2'),(N'B3'),(N'B4'),(N'B15'),(N'B16'),(N'B17'),(N'B18'),
        (N'C1'),(N'C2'),(N'C3'),(N'C4'),(N'C15'),(N'C16'),(N'C17'),(N'C18'),
        (N'D1'),(N'D2'),(N'D3'),(N'D4'),(N'D15'),(N'D16'),(N'D17'),(N'D18'),
        (N'E1'),(N'E2'),(N'E3'),(N'E4'),
        (N'F1'),(N'F2'),(N'F3'),(N'F4'),
        (N'G1'),(N'G2'),(N'G3'),(N'G4'),(N'G15'),(N'G16'),(N'G17'),(N'G18'),
        (N'H1'),(N'H2'),(N'H3'),(N'H4'),(N'H15'),(N'H16'),(N'H17'),(N'H18'),
        (N'I1'),(N'I2'),(N'I3'),(N'I4'),(N'I15'),(N'I16'),(N'I17'),(N'I18'),
        (N'J1'),(N'J2'),(N'J3'),(N'J4');

    IF (SELECT COUNT(*) FROM dbo.AreaList al JOIN @SelfBagDropCounters c ON c.CounterCode = al.Name) <> 64
        THROW 50013, 'One or more requested Self Bag Drop counters are missing from AreaList.', 1;

    -- Only the explicitly requested 64 counters move to Self Bag Drop. Other
    -- check-in counters remain under subcategory 88 and keep checkin-area.png.
    UPDATE ac
    SET ac.SubCategoryID = @SelfBagDropSubCategoryID
    FROM dbo.AreaCategory ac
    JOIN dbo.AreaList al ON al.AreaListID = ac.AreaListID
    JOIN @SelfBagDropCounters c ON c.CounterCode = al.Name
    WHERE ac.SubCategoryID = @CheckinSubCategoryID;

    INSERT INTO dbo.AreaCategory (AreaListID, SubCategoryID)
    SELECT al.AreaListID, @SelfBagDropSubCategoryID
    FROM dbo.AreaList al
    JOIN @SelfBagDropCounters c ON c.CounterCode = al.Name
    WHERE NOT EXISTS (
        SELECT 1 FROM dbo.AreaCategory ac
        WHERE ac.AreaListID = al.AreaListID AND ac.SubCategoryID = @SelfBagDropSubCategoryID
    );

    COMMIT TRANSACTION;
END TRY
BEGIN CATCH
    IF XACT_STATE() <> 0 ROLLBACK TRANSACTION;
    THROW;
END CATCH;

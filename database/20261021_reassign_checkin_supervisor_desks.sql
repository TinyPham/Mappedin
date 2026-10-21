USE [MappedIn3DModels];
SET NOCOUNT ON;
SET XACT_ABORT ON;

BEGIN TRY
    BEGIN TRANSACTION;

    DECLARE @Map TABLE (
        CounterCode NVARCHAR(10) NOT NULL PRIMARY KEY,
        CheckInIsland CHAR(1) NOT NULL,
        CounterNo INT NOT NULL,
        OldMappedinID NVARCHAR(100) NOT NULL,
        NewMappedinID NVARCHAR(100) NOT NULL
    );

    INSERT INTO @Map (CounterCode, CheckInIsland, CounterNo, OldMappedinID, NewMappedinID)
    VALUES
        (N'A1',  'A',  1, N's_e5b1b8b279f8041d', N's_403ca4e87960533d'),
        (N'B1',  'B',  1, N's_d3aa18317cf4c958', N's_a934b580769e2171'),
        (N'B15', 'B', 15, N's_92d43ddf1e3a093e', N's_8da5f3c5835eeee3'),
        (N'C1',  'C',  1, N's_ee2750626f16e5b5', N's_2b5c16bc77792fce'),
        (N'C15', 'C', 15, N's_a8809379f02087a0', N's_4bc2cadf54543d16'),
        (N'D1',  'D',  1, N's_865422805d0884cb', N's_e425661497a19970'),
        (N'D15', 'D', 15, N's_343cbc4d3840e0b4', N's_3ab82278059f3062'),
        (N'E1',  'E',  1, N's_bf2d2d1a8396a426', N's_79d65d597082bb03'),
        (N'F1',  'F',  1, N's_6812883ca3592058', N's_8904da2dc84b32fd'),
        (N'G1',  'G',  1, N's_15aa51700e065178', N's_2307c8e284a28b73'),
        (N'G15', 'G', 15, N's_c7a43d46671a54de', N's_acf192926b5d6f2d'),
        (N'H1',  'H',  1, N's_fa90b20ff5ba0213', N's_ffe254a14d243f83'),
        (N'H15', 'H', 15, N's_7c748b49b26e1b8d', N's_eb5debb2aee74bfc'),
        (N'I1',  'I',  1, N's_a9e577a4dd1ef84b', N's_9b1101d553761c9c'),
        (N'I15', 'I', 15, N's_2159222c1eb93739', N's_f814691583089111'),
        (N'J1',  'J',  1, N's_824470af28783353', N's_8d1a9ae8f7272ba0');

    IF EXISTS (
        SELECT 1
        FROM @Map m
        LEFT JOIN dbo.AreaList oldArea ON oldArea.MappedinID = m.OldMappedinID
        WHERE oldArea.AreaListID IS NULL
    )
        THROW 50001, 'One or more original check-in areas are missing from AreaList.', 1;

    -- Register the newly drawn Mappedin spaces as the actual passenger check-in counters.
    INSERT INTO dbo.AreaList (MappedinID, Name, VN, EN, ZH, JA, KO, FloorID)
    SELECT
        m.NewMappedinID,
        m.CounterCode,
        m.CounterCode,
        m.CounterCode,
        m.CounterCode,
        m.CounterCode,
        m.CounterCode,
        oldArea.FloorID
    FROM @Map m
    JOIN dbo.AreaList oldArea ON oldArea.MappedinID = m.OldMappedinID
    WHERE NOT EXISTS (
        SELECT 1 FROM dbo.AreaList existingArea WHERE existingArea.MappedinID = m.NewMappedinID
    );

    -- Copy category/icon assignment from the original counter area.
    INSERT INTO dbo.AreaCategory (AreaListID, SubCategoryID)
    SELECT newArea.AreaListID, oldCategory.SubCategoryID
    FROM @Map m
    JOIN dbo.AreaList oldArea ON oldArea.MappedinID = m.OldMappedinID
    JOIN dbo.AreaList newArea ON newArea.MappedinID = m.NewMappedinID
    JOIN dbo.AreaCategory oldCategory ON oldCategory.AreaListID = oldArea.AreaListID
    WHERE NOT EXISTS (
        SELECT 1
        FROM dbo.AreaCategory existingCategory
        WHERE existingCategory.AreaListID = newArea.AreaListID
          AND existingCategory.SubCategoryID = oldCategory.SubCategoryID
    );

    -- Copy the counter imagery and ancillary information to the newly drawn area.
    INSERT INTO dbo.AreaInformation (
        AreaListID,
        InformationVI, InformationEN, InformationZH, InformationJA, InformationKO,
        UIImageUrl, MappedinImageUrl, RunUrl, Phone, OpeningHours,
        LocationDetail_VN, LocationDetail_EN, LocationDetail_ZH, LocationDetail_JA, LocationDetail_KO
    )
    SELECT
        newArea.AreaListID,
        CONCAT(
            N'Quầy thủ tục ', m.CheckInIsland, N'-',
            RIGHT(N'0' + CONVERT(NVARCHAR(2), m.CounterNo), 2),
            N' thuộc đảo làm thủ tục ', m.CheckInIsland,
            N', phục vụ hành khách làm thủ tục check-in, gửi hành lý và nhận thẻ lên tàu bay theo phân công của hãng hàng không.'
        ),
        oldInfo.InformationEN,
        oldInfo.InformationZH,
        oldInfo.InformationJA,
        oldInfo.InformationKO,
        oldInfo.UIImageUrl,
        oldInfo.MappedinImageUrl,
        oldInfo.RunUrl,
        oldInfo.Phone,
        oldInfo.OpeningHours,
        oldInfo.LocationDetail_VN,
        oldInfo.LocationDetail_EN,
        oldInfo.LocationDetail_ZH,
        oldInfo.LocationDetail_JA,
        oldInfo.LocationDetail_KO
    FROM @Map m
    JOIN dbo.AreaList oldArea ON oldArea.MappedinID = m.OldMappedinID
    JOIN dbo.AreaList newArea ON newArea.MappedinID = m.NewMappedinID
    LEFT JOIN dbo.AreaInformation oldInfo ON oldInfo.AreaListID = oldArea.AreaListID
    WHERE NOT EXISTS (
        SELECT 1 FROM dbo.AreaInformation existingInfo WHERE existingInfo.AreaListID = newArea.AreaListID
    );

    -- Preserve the existing check-in island colour on the new physical spaces.
    MERGE dbo.AreaColorOverrides AS target
    USING (
        SELECT m.NewMappedinID, oldColor.ColorHex, oldColor.UpdatedBy
        FROM @Map m
        JOIN dbo.AreaColorOverrides oldColor ON oldColor.MappedinID = m.OldMappedinID
    ) AS source
    ON target.MappedinID = source.NewMappedinID
    WHEN MATCHED THEN
        UPDATE SET
            target.ColorHex = source.ColorHex,
            target.UpdatedAt = SYSUTCDATETIME(),
            target.UpdatedBy = source.UpdatedBy
    WHEN NOT MATCHED THEN
        INSERT (MappedinID, ColorHex, UpdatedAt, UpdatedBy)
        VALUES (source.NewMappedinID, source.ColorHex, SYSUTCDATETIME(), source.UpdatedBy);

    -- Preserve any future visual override records as well.
    MERGE dbo.AreaVisualOverrides AS target
    USING (
        SELECT m.NewMappedinID, oldVisual.StyleJson
        FROM @Map m
        JOIN dbo.AreaVisualOverrides oldVisual ON oldVisual.MappedinID = m.OldMappedinID
    ) AS source
    ON target.MappedinID = source.NewMappedinID
    WHEN MATCHED THEN
        UPDATE SET
            target.StyleJson = source.StyleJson,
            target.UpdatedAt = SYSUTCDATETIME()
    WHEN NOT MATCHED THEN
        INSERT (MappedinID, StyleJson, UpdatedAt)
        VALUES (source.NewMappedinID, source.StyleJson, SYSUTCDATETIME());

    -- The original counter spaces become supervisor desks.
    UPDATE oldArea
    SET
        oldArea.Name = N'Quầy SUP',
        oldArea.VN = N'Quầy SUP',
        oldArea.EN = N'SUP Desk',
        oldArea.ZH = N'SUP柜台',
        oldArea.JA = N'SUPカウンター',
        oldArea.KO = N'SUP 카운터'
    FROM dbo.AreaList oldArea
    JOIN @Map m ON m.OldMappedinID = oldArea.MappedinID;

    UPDATE oldInfo
    SET
        oldInfo.InformationVI = CONCAT(
            N'Quầy giám sát viên tại Đảo ', m.CheckInIsland,
            N', hỗ trợ điều phối hoạt động làm thủ tục, xử lý các tình huống phát sinh và hướng dẫn hành khách khi cần.'
        ),
        oldInfo.InformationEN = CONCAT(
            N'Supervisor desk at Check-in Island ', m.CheckInIsland,
            N', supporting check-in coordination, handling operational issues, and assisting passengers when needed.'
        ),
        oldInfo.InformationZH = CONCAT(
            N'位于', m.CheckInIsland, N'值机岛的督导柜台，负责协助协调值机作业、处理现场异常情况，并在需要时为旅客提供指引。'
        ),
        oldInfo.InformationJA = CONCAT(
            N'チェックインアイランド', m.CheckInIsland,
            N'のスーパーバイザーカウンターです。チェックイン業務の調整、現場で発生する問題への対応、必要に応じた旅客案内を行います。'
        ),
        oldInfo.InformationKO = CONCAT(
            N'체크인 아일랜드 ', m.CheckInIsland,
            N'의 슈퍼바이저 카운터로, 체크인 운영 조정, 현장 문제 대응 및 필요 시 승객 안내를 지원합니다.'
        )
    FROM dbo.AreaInformation oldInfo
    JOIN dbo.AreaList oldArea ON oldArea.AreaListID = oldInfo.AreaListID
    JOIN @Map m ON m.OldMappedinID = oldArea.MappedinID;

    -- Flight navigation must now point to the newly drawn A1/J1 counter spaces.
    UPDATE nav
    SET
        nav.MappedinID = m.NewMappedinID,
        nav.AreaListID = newArea.AreaListID,
        nav.DisplayName = m.CounterCode,
        nav.IsActive = 1,
        nav.UpdatedAt = SYSDATETIME()
    FROM dbo.FlightCheckInCounterNavigationMap nav
    JOIN @Map m
      ON m.CheckInIsland = nav.CheckInIsland
     AND m.CounterNo = nav.CounterNo
    JOIN dbo.AreaList newArea ON newArea.MappedinID = m.NewMappedinID;

    COMMIT TRANSACTION;
END TRY
BEGIN CATCH
    IF XACT_STATE() <> 0 ROLLBACK TRANSACTION;
    THROW;
END CATCH;

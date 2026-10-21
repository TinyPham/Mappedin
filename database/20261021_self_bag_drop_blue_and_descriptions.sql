USE [MappedIn3DModels];
SET NOCOUNT ON;
SET XACT_ABORT ON;

BEGIN TRY
    BEGIN TRANSACTION;
    DECLARE @Areas TABLE (AreaListID INT PRIMARY KEY, MappedinID NVARCHAR(100), CounterName NVARCHAR(200));
    INSERT INTO @Areas (AreaListID, MappedinID, CounterName)
    SELECT DISTINCT al.AreaListID, al.MappedinID, al.Name
    FROM dbo.AreaList al
    JOIN dbo.AreaCategory ac ON ac.AreaListID=al.AreaListID
    WHERE ac.SubCategoryID=7951;
    IF (SELECT COUNT(*) FROM @Areas) <> 64
        THROW 50024, 'Expected exactly 64 Self Bag Drop counters.', 1;

    -- Match the map camera controls (#214ca6), persisting the color for every kiosk.
    MERGE dbo.AreaColorOverrides AS target
    USING @Areas AS source ON target.MappedinID=source.MappedinID
    WHEN MATCHED THEN UPDATE SET ColorHex=N'#214CA6',UpdatedAt=SYSUTCDATETIME(),
        UpdatedBy=N'migration:20261021_sbd_blue_descriptions'
    WHEN NOT MATCHED THEN INSERT (MappedinID,ColorHex,UpdatedAt,UpdatedBy)
        VALUES(source.MappedinID,N'#214CA6',SYSUTCDATETIME(),N'migration:20261021_sbd_blue_descriptions');

    -- Update descriptions only; preserve existing images, contact details and location names.
    MERGE dbo.AreaInformation AS target
    USING (
        SELECT AreaListID,
            CONCAT(N'Khu vực ký gửi hành lý tự động (Self Bag Drop) tại quầy ',CounterName,N', giúp hành khách tự thực hiện gửi hành lý theo hướng dẫn trên màn hình. Vui lòng chuẩn bị thẻ lên tàu bay và tuân thủ quy định về hành lý của hãng hàng không. Liên hệ nhân viên khi cần hỗ trợ.') AS VI,
            CONCAT(N'Automated Self Bag Drop area at counter ',CounterName,N', where passengers can check in their baggage by following the on-screen instructions. Please have your boarding pass ready and follow your airline''s baggage rules. Contact a staff member if you need assistance.') AS EN,
            CONCAT(N'位于 ',CounterName,N' 柜台的自助行李托运区（Self Bag Drop），旅客可按照屏幕提示自助办理行李托运。请提前准备好登机牌，并遵守所乘航空公司的行李规定。如需帮助，请联系工作人员。') AS ZH,
            CONCAT(N'カウンター ',CounterName,N' にある自動手荷物預け入れエリア（Self Bag Drop）です。画面の案内に従って、ご自身で手荷物を預けることができます。搭乗券をご用意のうえ、ご利用の航空会社の手荷物規定に従ってください。お困りの際は係員にお声がけください。') AS JA,
            CONCAT(N'카운터 ',CounterName,N'에 위치한 자동 수하물 위탁 구역(Self Bag Drop)입니다. 화면의 안내에 따라 직접 수하물을 위탁할 수 있습니다. 탑승권을 미리 준비하고 이용 항공사의 수하물 규정을 준수해 주세요. 도움이 필요하면 직원에게 문의해 주세요.') AS KO
        FROM @Areas
    ) AS source ON target.AreaListID=source.AreaListID
    WHEN MATCHED THEN UPDATE SET InformationVI=source.VI,InformationEN=source.EN,
        InformationZH=source.ZH,InformationJA=source.JA,InformationKO=source.KO
    WHEN NOT MATCHED THEN INSERT (AreaListID,InformationVI,InformationEN,InformationZH,InformationJA,InformationKO)
        VALUES (source.AreaListID,source.VI,source.EN,source.ZH,source.JA,source.KO);
    COMMIT TRANSACTION;
END TRY
BEGIN CATCH
    IF XACT_STATE()<>0 ROLLBACK TRANSACTION;
    THROW;
END CATCH;

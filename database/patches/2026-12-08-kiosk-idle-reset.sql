/*
    Run after 2026-07-07-kiosk-devices.sql, against the intended Portal database.
    Use sqlcmd -b -d <database> -i 2026-12-08-kiosk-idle-reset.sql to stop and roll back on errors.
    The migration uses the current connection's database and can be run again.
*/
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
SET XACT_ABORT ON;

IF OBJECT_ID(N'dbo.KioskDevices', N'U') IS NULL
   OR OBJECT_ID(N'dbo.SP_UpsertKioskDevice', N'P') IS NULL
    THROW 51000, 'The current database does not have the kiosk device schema.', 1;

BEGIN TRANSACTION;
GO

IF COL_LENGTH('dbo.KioskDevices', 'IdleResetSeconds') IS NULL
    ALTER TABLE dbo.KioskDevices ADD IdleResetSeconds INT NOT NULL
        CONSTRAINT DF_KioskDevices_IdleResetSeconds DEFAULT (120);
GO

IF OBJECT_ID(N'dbo.CK_KioskDevices_IdleResetSeconds', N'C') IS NULL
    ALTER TABLE dbo.KioskDevices WITH CHECK ADD CONSTRAINT CK_KioskDevices_IdleResetSeconds
        CHECK (IdleResetSeconds BETWEEN 1 AND 86400);
GO

CREATE OR ALTER PROCEDURE dbo.SP_GetKioskConfig
    @KioskId NVARCHAR(100)
AS
BEGIN
    SET NOCOUNT ON;

    DECLARE @NormalizedKioskId NVARCHAR(100) = UPPER(LTRIM(RTRIM(@KioskId)));

    SELECT
        KioskId,
        DisplayName,
        Description,
        OriginType,
        OriginMappedinID,
        FloorId,
        Latitude,
        Longitude,
        Heading,
        DefaultZoom,
        IdleResetSeconds,
        IsActive,
        CreatedAt,
        UpdatedAt,
        UpdatedBy
    FROM dbo.KioskDevices
    WHERE KioskId = @NormalizedKioskId
      AND IsActive = 1;
END;
GO

CREATE OR ALTER PROCEDURE dbo.SP_GetKioskDeviceById
    @KioskId NVARCHAR(100)
AS
BEGIN
    SET NOCOUNT ON;

    DECLARE @NormalizedKioskId NVARCHAR(100) = UPPER(LTRIM(RTRIM(@KioskId)));

    SELECT
        KioskId,
        DisplayName,
        Description,
        OriginType,
        OriginMappedinID,
        FloorId,
        Latitude,
        Longitude,
        Heading,
        DefaultZoom,
        IdleResetSeconds,
        IsActive,
        CreatedAt,
        UpdatedAt,
        UpdatedBy
    FROM dbo.KioskDevices
    WHERE KioskId = @NormalizedKioskId;
END;
GO

CREATE OR ALTER PROCEDURE dbo.SP_GetAllKioskDevices
AS
BEGIN
    SET NOCOUNT ON;

    SELECT
        KioskId,
        DisplayName,
        Description,
        OriginType,
        OriginMappedinID,
        FloorId,
        Latitude,
        Longitude,
        Heading,
        DefaultZoom,
        IdleResetSeconds,
        IsActive,
        CreatedAt,
        UpdatedAt,
        UpdatedBy
    FROM dbo.KioskDevices
    ORDER BY KioskId;
END;
GO

CREATE OR ALTER PROCEDURE dbo.SP_UpsertKioskDevice
    @KioskId NVARCHAR(100),
    @DisplayName NVARCHAR(200),
    @Description NVARCHAR(500) = NULL,
    @OriginType NVARCHAR(30),
    @OriginMappedinID NVARCHAR(100) = NULL,
    @FloorId NVARCHAR(100) = NULL,
    @Latitude DECIMAL(18, 10) = NULL,
    @Longitude DECIMAL(18, 10) = NULL,
    @Heading DECIMAL(10, 4) = NULL,
    @DefaultZoom DECIMAL(10, 4) = NULL,
    @IsActive BIT = 1,
    @UpdatedBy NVARCHAR(100) = NULL,
    @IdleResetSeconds INT = NULL
AS
BEGIN
    SET NOCOUNT ON;
    SET XACT_ABORT ON;

    DECLARE @NormalizedKioskId NVARCHAR(100) = UPPER(LTRIM(RTRIM(@KioskId)));
    DECLARE @NormalizedOriginType NVARCHAR(30) = LTRIM(RTRIM(@OriginType));
    DECLARE @CleanDisplayName NVARCHAR(200) = NULLIF(LTRIM(RTRIM(@DisplayName)), N'');
    DECLARE @CleanOriginMappedinID NVARCHAR(100) = NULLIF(LTRIM(RTRIM(@OriginMappedinID)), N'');
    DECLARE @CleanFloorId NVARCHAR(100) = NULLIF(LTRIM(RTRIM(@FloorId)), N'');

    IF @NormalizedKioskId IS NULL OR LEN(@NormalizedKioskId) = 0
        THROW 51001, 'KioskId is required.', 1;

    IF @NormalizedKioskId LIKE N'%[^A-Z0-9_-]%'
        THROW 51002, 'KioskId can only contain letters, numbers, underscore, and dash.', 1;

    IF @CleanDisplayName IS NULL
        THROW 51003, 'DisplayName is required.', 1;

    IF @NormalizedOriginType NOT IN (N'mappedinObject', N'coordinate')
        THROW 51004, 'OriginType must be mappedinObject or coordinate.', 1;

    IF @Latitude IS NOT NULL AND (@Latitude < -90 OR @Latitude > 90)
        THROW 51005, 'Latitude must be between -90 and 90.', 1;

    IF @Longitude IS NOT NULL AND (@Longitude < -180 OR @Longitude > 180)
        THROW 51006, 'Longitude must be between -180 and 180.', 1;

    IF @Heading IS NOT NULL AND (@Heading < 0 OR @Heading >= 360)
        THROW 51007, 'Heading must be greater than or equal to 0 and less than 360.', 1;

    IF @DefaultZoom IS NOT NULL AND (@DefaultZoom < 1 OR @DefaultZoom > 30)
        THROW 51008, 'DefaultZoom must be between 1 and 30.', 1;

    IF @IdleResetSeconds NOT BETWEEN 1 AND 86400
        THROW 51011, 'IdleResetSeconds must be between 1 and 86400.', 1;

    IF @NormalizedOriginType = N'mappedinObject' AND @CleanOriginMappedinID IS NULL
        THROW 51009, 'OriginMappedinID is required when OriginType is mappedinObject.', 1;

    IF @NormalizedOriginType = N'coordinate'
       AND (@CleanFloorId IS NULL OR @Latitude IS NULL OR @Longitude IS NULL)
        THROW 51010, 'FloorId, Latitude, and Longitude are required when OriginType is coordinate.', 1;

    MERGE dbo.KioskDevices AS target
    USING (
        SELECT
            @NormalizedKioskId AS KioskId,
            @CleanDisplayName AS DisplayName,
            @Description AS Description,
            @NormalizedOriginType AS OriginType,
            CASE WHEN @NormalizedOriginType = N'mappedinObject' THEN @CleanOriginMappedinID ELSE NULL END AS OriginMappedinID,
            CASE WHEN @NormalizedOriginType = N'coordinate' THEN @CleanFloorId ELSE NULL END AS FloorId,
            CASE WHEN @NormalizedOriginType = N'coordinate' THEN @Latitude ELSE NULL END AS Latitude,
            CASE WHEN @NormalizedOriginType = N'coordinate' THEN @Longitude ELSE NULL END AS Longitude,
            @Heading AS Heading,
            @DefaultZoom AS DefaultZoom,
            ISNULL(@IsActive, 1) AS IsActive,
            @UpdatedBy AS UpdatedBy
    ) AS source
    ON target.KioskId = source.KioskId
    WHEN MATCHED THEN
        UPDATE SET
            DisplayName = source.DisplayName,
            Description = source.Description,
            OriginType = source.OriginType,
            OriginMappedinID = source.OriginMappedinID,
            FloorId = source.FloorId,
            Latitude = source.Latitude,
            Longitude = source.Longitude,
            Heading = source.Heading,
            DefaultZoom = source.DefaultZoom,
            IdleResetSeconds = COALESCE(@IdleResetSeconds, target.IdleResetSeconds),
            IsActive = source.IsActive,
            UpdatedAt = SYSUTCDATETIME(),
            UpdatedBy = source.UpdatedBy
    WHEN NOT MATCHED THEN
        INSERT (
            KioskId,
            DisplayName,
            Description,
            OriginType,
            OriginMappedinID,
            FloorId,
            Latitude,
            Longitude,
            Heading,
            DefaultZoom,
            IdleResetSeconds,
            IsActive,
            UpdatedBy
        )
        VALUES (
            source.KioskId,
            source.DisplayName,
            source.Description,
            source.OriginType,
            source.OriginMappedinID,
            source.FloorId,
            source.Latitude,
            source.Longitude,
            source.Heading,
            source.DefaultZoom,
            COALESCE(@IdleResetSeconds, 120),
            source.IsActive,
            source.UpdatedBy
        );

    EXEC dbo.SP_GetKioskDeviceById @KioskId = @NormalizedKioskId;
END;
GO

COMMIT TRANSACTION;
GO

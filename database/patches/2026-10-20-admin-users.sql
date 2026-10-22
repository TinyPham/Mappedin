/*
    Database-backed administrator accounts for the Mappedin admin portal.
    Database: MappedIn3DModels

    Safe to run multiple times. The first account is intentionally NOT seeded
    here because password material must never be committed to source control.
    After this table exists, the backend copies the existing legacy admin hash
    from environment variables only when the table is empty.
*/

USE [MappedIn3DModels];
GO

IF OBJECT_ID(N'dbo.AdminUsers', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.AdminUsers (
        Id INT IDENTITY(1,1) NOT NULL,
        Username NVARCHAR(100) NOT NULL,
        PasswordHash NVARCHAR(500) NOT NULL,
        Role NVARCHAR(30) NOT NULL CONSTRAINT DF_AdminUsers_Role DEFAULT (N'admin'),
        IsActive BIT NOT NULL CONSTRAINT DF_AdminUsers_IsActive DEFAULT (1),
        TokenVersion INT NOT NULL CONSTRAINT DF_AdminUsers_TokenVersion DEFAULT (1),
        MustChangePassword BIT NOT NULL CONSTRAINT DF_AdminUsers_MustChangePassword DEFAULT (0),
        FailedLoginAttempts INT NOT NULL CONSTRAINT DF_AdminUsers_FailedLoginAttempts DEFAULT (0),
        LockoutEnd DATETIME2(7) NULL,
        LastLoginAt DATETIME2(7) NULL,
        PasswordChangedAt DATETIME2(7) NULL,
        CreatedAt DATETIME2(7) NOT NULL CONSTRAINT DF_AdminUsers_CreatedAt DEFAULT (SYSUTCDATETIME()),
        UpdatedAt DATETIME2(7) NOT NULL CONSTRAINT DF_AdminUsers_UpdatedAt DEFAULT (SYSUTCDATETIME()),
        CONSTRAINT PK_AdminUsers PRIMARY KEY CLUSTERED (Id),
        CONSTRAINT CK_AdminUsers_Username_NotBlank CHECK (LEN(LTRIM(RTRIM(Username))) > 0),
        CONSTRAINT CK_AdminUsers_TokenVersion CHECK (TokenVersion >= 1),
        CONSTRAINT CK_AdminUsers_FailedLoginAttempts CHECK (FailedLoginAttempts >= 0)
    );
END;
GO

IF NOT EXISTS (
    SELECT 1 FROM sys.indexes
    WHERE object_id = OBJECT_ID(N'dbo.AdminUsers') AND name = N'UX_AdminUsers_Username'
)
BEGIN
    CREATE UNIQUE INDEX UX_AdminUsers_Username ON dbo.AdminUsers(Username);
END;
GO

IF NOT EXISTS (
    SELECT 1 FROM sys.indexes
    WHERE object_id = OBJECT_ID(N'dbo.AdminUsers') AND name = N'IX_AdminUsers_IsActive'
)
BEGIN
    CREATE INDEX IX_AdminUsers_IsActive ON dbo.AdminUsers(IsActive);
END;
GO

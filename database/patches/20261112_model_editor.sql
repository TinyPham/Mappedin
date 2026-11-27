-- Additive model editor metadata only. Existing transforms/tombstones/procedures are unchanged.
-- Apply through backend/applyModelEditorMigration.ts (transactional, repeatable).
IF OBJECT_ID(N'dbo.Models3D', N'U') IS NULL
    THROW 51000, 'Models3D is missing; refusing model editor migration', 1;

IF COL_LENGTH(N'dbo.Models3D', N'Revision') IS NULL
    ALTER TABLE [dbo].[Models3D] ADD [Revision] int NOT NULL
        CONSTRAINT [DF_Models3D_Revision] DEFAULT (0) WITH VALUES;

IF OBJECT_ID(N'dbo.ModelEditorOperations', N'U') IS NULL
BEGIN
    CREATE TABLE [dbo].[ModelEditorOperations] (
        [OperationId] nvarchar(100) COLLATE Latin1_General_100_BIN2 NOT NULL
            CONSTRAINT [PK_ModelEditorOperations] PRIMARY KEY,
        [RequestHash] char(64) NOT NULL,
        [ResponseJSON] nvarchar(max) NOT NULL,
        [CommittedAt] datetime2(7) NOT NULL
            CONSTRAINT [DF_ModelEditorOperations_CommittedAt] DEFAULT SYSUTCDATETIME(),
        CONSTRAINT [CK_ModelEditorOperations_ResponseJSON] CHECK (ISJSON([ResponseJSON])=1)
    );
END;

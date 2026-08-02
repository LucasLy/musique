-- CreateTable
CREATE TABLE "AppSession" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "discordUserId" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "avatarUrl" TEXT,
    "tokenHash" TEXT NOT NULL,
    "refreshTokenHash" TEXT NOT NULL,
    "expiresAt" DATETIME NOT NULL,
    "refreshExpiresAt" DATETIME NOT NULL,
    "revokedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "GuildRoleCapability" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "guildId" TEXT NOT NULL,
    "roleId" TEXT NOT NULL,
    "capability" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateIndex
CREATE UNIQUE INDEX "AppSession_tokenHash_key" ON "AppSession"("tokenHash");

-- CreateIndex
CREATE UNIQUE INDEX "AppSession_refreshTokenHash_key" ON "AppSession"("refreshTokenHash");

-- CreateIndex
CREATE INDEX "AppSession_discordUserId_idx" ON "AppSession"("discordUserId");

-- CreateIndex
CREATE INDEX "AppSession_expiresAt_idx" ON "AppSession"("expiresAt");

-- CreateIndex
CREATE INDEX "AppSession_refreshExpiresAt_idx" ON "AppSession"("refreshExpiresAt");

-- CreateIndex
CREATE INDEX "GuildRoleCapability_guildId_idx" ON "GuildRoleCapability"("guildId");

-- CreateIndex
CREATE UNIQUE INDEX "GuildRoleCapability_guildId_roleId_capability_key" ON "GuildRoleCapability"("guildId", "roleId", "capability");

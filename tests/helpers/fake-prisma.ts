/**
 * An in-memory stand-in for the two Prisma models the app API touches.
 *
 * Only the query shapes the auth code actually issues are implemented, and anything
 * outside that surface throws rather than silently returning nothing — a fake that
 * quietly answers a query it does not understand turns a real bug into a green test.
 */

interface AppSessionRow {
  id: string;
  discordUserId: string;
  displayName: string;
  avatarUrl: string | null;
  tokenHash: string;
  refreshTokenHash: string;
  expiresAt: Date;
  refreshExpiresAt: Date;
  revokedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

interface CapabilityRow {
  id: number;
  guildId: string;
  roleId: string;
  capability: string;
  createdAt: Date;
}

const project = <T extends object>(row: T, select?: Record<string, boolean>): Partial<T> => {
  if (!select) {
    return {...row};
  }

  const out: Record<string, unknown> = {};

  for (const key of Object.keys(select)) {
    out[key] = (row as Record<string, unknown>)[key];
  }

  return out as Partial<T>;
};

export const makeFakePrisma = () => {
  const sessions = new Map<string, AppSessionRow>();
  const capabilities: CapabilityRow[] = [];
  let capabilityId = 0;

  const appSession = {
    async create({data}: {data: Omit<AppSessionRow, 'createdAt' | 'updatedAt' | 'revokedAt'> & {revokedAt?: Date | null}}) {
      const now = new Date();
      const row: AppSessionRow = {
        revokedAt: null,
        ...data,
        createdAt: now,
        updatedAt: now,
      };
      sessions.set(row.id, row);
      return {...row};
    },

    async findUnique({where, select}: {where: {id: string}; select?: Record<string, boolean>}) {
      const row = sessions.get(where.id);
      return row ? project(row, select) : null;
    },

    async update({where, data}: {where: {id: string}; data: Partial<AppSessionRow>}) {
      const row = sessions.get(where.id);

      if (!row) {
        throw new Error(`no session ${where.id}`);
      }

      Object.assign(row, data, {updatedAt: new Date()});
      return {...row};
    },

    async updateMany({where, data}: {
      where: {
        id?: string;
        discordUserId?: string;
        refreshTokenHash?: string;
        refreshExpiresAt?: {gt: Date};
        revokedAt?: null;
      };
      data: Partial<AppSessionRow>;
    }) {
      let count = 0;

      for (const row of sessions.values()) {
        if (where.id !== undefined && row.id !== where.id) {
          continue;
        }

        if (where.discordUserId !== undefined && row.discordUserId !== where.discordUserId) {
          continue;
        }

        if (where.refreshTokenHash !== undefined && row.refreshTokenHash !== where.refreshTokenHash) {
          continue;
        }

        if (where.refreshExpiresAt !== undefined && row.refreshExpiresAt <= where.refreshExpiresAt.gt) {
          continue;
        }

        if (where.revokedAt === null && row.revokedAt !== null) {
          continue;
        }

        Object.assign(row, data, {updatedAt: new Date()});
        count++;
      }

      return {count};
    },

    async deleteMany({where}: {where: {refreshExpiresAt: {lte: Date}}}) {
      let count = 0;

      for (const [id, row] of sessions) {
        if (row.refreshExpiresAt <= where.refreshExpiresAt.lte) {
          sessions.delete(id);
          count++;
        }
      }

      return {count};
    },
  };

  const guildRoleCapability = {
    async findMany({where, select}: {where: {guildId: string}; select?: Record<string, boolean>}) {
      return capabilities
        .filter(row => row.guildId === where.guildId)
        .map(row => project(row, select));
    },
  };

  return {
    prisma: {appSession, guildRoleCapability} as never,
    /** Grants a capability to a role, as a settings UI eventually would. */
    grant(guildId: string, roleId: string, capability: string) {
      capabilities.push({id: ++capabilityId, guildId, roleId, capability, createdAt: new Date()});
    },
    /** Direct access for assertions and for forcing expiry without waiting. */
    sessions,
    reset() {
      sessions.clear();
      capabilities.length = 0;
    },
  };
};

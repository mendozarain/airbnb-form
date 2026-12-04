import "dotenv/config";
import { PrismaPg } from "@prisma/adapter-pg";
import { Injectable, type OnModuleDestroy } from "@nestjs/common";
import type { PoolConfig } from "pg";
import { PrismaClient } from "../generated/prisma/client.js";

// Small, quickly-recycled connection pool lets AlloyDB Express scale to zero after idle periods.
export function databasePoolConfig(env: NodeJS.ProcessEnv = process.env): PoolConfig {
  const connectionString = env.DATABASE_URL?.trim();
  if (!connectionString) throw new Error("DATABASE_URL is required");
  return {
    connectionString,
    max: Number(env.DB_POOL_MAX ?? 3),
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 60_000
  };
}

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleDestroy {
  constructor() {
    const adapter = new PrismaPg(databasePoolConfig());
    super({ adapter });
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}

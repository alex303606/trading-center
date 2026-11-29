import { defineConfig, env } from "prisma/config";

try {
  process.loadEnvFile();
} catch {
  // .env is optional outside local dev
}

export default defineConfig({
  schema: "prisma/schema.prisma",
  datasource: {
    url: env("DATABASE_URL"),
  },
});

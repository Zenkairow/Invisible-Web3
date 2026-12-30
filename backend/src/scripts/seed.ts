import dotenv from "dotenv";
dotenv.config();
import { prisma } from "../db/prisma";
import { AuthService } from "../modules/auth/AuthService";
import { CIRCUIT_BREAKER_KEY, DEFAULT_BREAKERS } from "../modules/intents/IntentService";

async function main() {
  const email = (process.env.INITIAL_ADMIN_EMAIL || "ops@invisibleweb3.app").toLowerCase();
  const password = process.env.INITIAL_ADMIN_PASSWORD;

  await prisma.systemConfig.upsert({
    where: { key: CIRCUIT_BREAKER_KEY },
    create: { key: CIRCUIT_BREAKER_KEY, value: DEFAULT_BREAKERS as any },
    update: {},
  });

  if (!password) {
    console.log("INITIAL_ADMIN_PASSWORD not set — skipped OPS_ADMIN user creation (circuit breakers initialized).");
    return;
  }
  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) {
    console.log(`OPS_ADMIN ${email} already exists.`);
    return;
  }
  const admin = await AuthService.createUserWithSmartWallet({
    email,
    fullName: "Platform Operations",
    handle: "ops.iw3",
    password,
    role: "OPS_ADMIN",
    isEmailVerified: true,
  });
  console.log(`Created OPS_ADMIN ${admin.email} (smartWallet=${admin.smartWalletAddress})`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());

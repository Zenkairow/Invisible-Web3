import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";

/**
 * Generates fresh, non-Hardhat Ethereum keypairs for Sepolia deployment & roles.
 * Prints them ONCE to stdout for immediate transfer into your secret manager / .env.
 * Never writes private keys to tracked files.
 */
async function main() {
  const roles = [
    "VERIFYING_SIGNER",
    "SETTLEMENT_OPERATOR",
    "CREDENTIAL_ISSUER",
    "RELAYER",
    "PAUSER",
  ];
  console.log("=== Invisible Web3 v2 — Fresh Keypair Generator ===\n");
  for (const role of roles) {
    const w = ethers.Wallet.createRandom();
    console.log(`${role}_ADDRESS=${w.address}`);
    console.log(`${role}_PRIVATE_KEY=${w.privateKey}\n`);
  }
  console.log("IMPORTANT: Store these ONLY in Railway/Vercel/local .env (gitignored). Never commit.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

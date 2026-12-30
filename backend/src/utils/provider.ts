import { ethers } from "ethers";
import { getEnv, getRpcUrls } from "../config/env";

let cachedProvider: ethers.AbstractProvider | null = null;

/**
 * Multi-RPC static-network Sepolia provider (prevents ethers.js retry storms
 * when a single public testnet endpoint stalls or rate-limits).
 */
export function getSepoliaProvider(): ethers.AbstractProvider {
  if (cachedProvider) return cachedProvider;

  const env = getEnv();
  const network = ethers.Network.from(env.CHAIN_ID);
  const urls = getRpcUrls();

  if (urls.length === 1) {
    cachedProvider = new ethers.JsonRpcProvider(urls[0], network, {
      staticNetwork: network,
      batchMaxCount: 25,
    });
    return cachedProvider;
  }

  const configs = urls.map((url, idx) => ({
    provider: new ethers.JsonRpcProvider(url, network, {
      staticNetwork: network,
      batchMaxCount: 25,
    }),
    priority: idx + 1,
    stallTimeout: 2500,
    weight: idx === 0 ? 2 : 1,
  }));

  cachedProvider = new ethers.FallbackProvider(configs, network, { quorum: 1 });
  return cachedProvider;
}

export function getSingleJsonRpcProvider(): ethers.JsonRpcProvider {
  const env = getEnv();
  const network = ethers.Network.from(env.CHAIN_ID);
  return new ethers.JsonRpcProvider(env.SEPOLIA_RPC_URL, network, {
    staticNetwork: network,
  });
}

export interface Eip1193Provider {
  request: (args: { method: string; params?: unknown[] | Record<string, unknown> }) => Promise<unknown>;
  on?: (event: string, listener: (...args: unknown[]) => void) => void;
  removeListener?: (event: string, listener: (...args: unknown[]) => void) => void;
  isMetaMask?: boolean;
}

export interface WalletTxReceipt {
  status?: string;
  blockNumber?: string;
  transactionHash?: string;
}

export const SEPOLIA_CHAIN_ID = 11155111;
export const SEPOLIA_CHAIN_ID_HEX = "0xaa36a7";

const SELECTOR_ERC20_APPROVE = "0x095ea7b3";
const SELECTOR_ERC20_ALLOWANCE = "0xdd62ed3e";
const SELECTOR_FUND_INVOICE = "0xc58fa244";

export function getInjectedEthereum(): Eip1193Provider | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as { ethereum?: Eip1193Provider };
  return win.ethereum ?? null;
}

export function isValidAddress(addr?: string | null): addr is string {
  return typeof addr === "string" && /^0x[a-fA-F0-9]{40}$/.test(addr);
}

export function isValidBytes32(val?: string | null): val is string {
  return typeof val === "string" && /^0x[a-fA-F0-9]{64}$/.test(val);
}

function padAddress(addr: string): string {
  if (!isValidAddress(addr)) {
    throw new Error(`Invalid Ethereum address: ${addr}`);
  }
  return addr.slice(2).toLowerCase().padStart(64, "0");
}

function padUint(value: bigint): string {
  if (value < BigInt(0)) {
    throw new Error("ABI uint cannot be negative");
  }
  return value.toString(16).padStart(64, "0");
}

function padBytes32(hex: string): string {
  if (!isValidBytes32(hex)) {
    throw new Error(`Invalid bytes32 value: ${hex}`);
  }
  return hex.slice(2).toLowerCase();
}

export function encodeErc20Approve(spender: string, amount: bigint): string {
  return `${SELECTOR_ERC20_APPROVE}${padAddress(spender)}${padUint(amount)}`;
}

export function encodeErc20Allowance(owner: string, spender: string): string {
  return `${SELECTOR_ERC20_ALLOWANCE}${padAddress(owner)}${padAddress(spender)}`;
}

export function encodeFundInvoice(params: {
  invoiceIdBytes32: string;
  payee: string;
  amount: bigint;
  autoReleaseAt: bigint;
}): string {
  return `${SELECTOR_FUND_INVOICE}${padBytes32(params.invoiceIdBytes32)}${padAddress(
    params.payee
  )}${padUint(params.amount)}${padUint(params.autoReleaseAt)}`;
}

export async function connectWallet(provider: Eip1193Provider): Promise<string> {
  const accounts = (await provider.request({ method: "eth_requestAccounts" })) as string[];
  if (!accounts || accounts.length === 0 || !isValidAddress(accounts[0])) {
    throw new Error("No wallet account authorized.");
  }
  return accounts[0];
}

export async function ensureSepoliaChain(provider: Eip1193Provider): Promise<void> {
  const currentHex = (await provider.request({ method: "eth_chainId" })) as string;
  if (currentHex?.toLowerCase() === SEPOLIA_CHAIN_ID_HEX) return;
  try {
    await provider.request({
      method: "wallet_switchEthereumChain",
      params: [{ chainId: SEPOLIA_CHAIN_ID_HEX }],
    });
  } catch (err: unknown) {
    const code = (err as { code?: number })?.code;
    if (code === 4902) {
      await provider.request({
        method: "wallet_addEthereumChain",
        params: [
          {
            chainId: SEPOLIA_CHAIN_ID_HEX,
            chainName: "Ethereum Sepolia",
            nativeCurrency: { name: "Sepolia ETH", symbol: "ETH", decimals: 18 },
            rpcUrls: ["https://rpc.sepolia.org"],
            blockExplorerUrls: ["https://sepolia.etherscan.io"],
          },
        ],
      });
      return;
    }
    throw new Error("Please switch your wallet network to Ethereum Sepolia to continue.");
  }
}

export async function readErc20Allowance(
  provider: Eip1193Provider,
  tokenAddress: string,
  owner: string,
  spender: string
): Promise<bigint> {
  const result = (await provider.request({
    method: "eth_call",
    params: [
      {
        to: tokenAddress,
        data: encodeErc20Allowance(owner, spender),
      },
      "latest",
    ],
  })) as string;
  if (!result || result === "0x") return BigInt(0);
  return BigInt(result);
}

export async function waitForWalletReceipt(
  provider: Eip1193Provider,
  txHash: string,
  timeoutMs = 120_000
): Promise<WalletTxReceipt> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const receipt = (await provider.request({
      method: "eth_getTransactionReceipt",
      params: [txHash],
    })) as WalletTxReceipt | null;
    if (receipt) {
      if (receipt.status === "0x0") {
        throw new Error("On-chain transaction reverted.");
      }
      return receipt;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error("Timed out waiting for transaction confirmation on Sepolia.");
}

export function formatWalletError(err: unknown): string {
  if (!err) return "Wallet transaction failed.";
  const e = err as { code?: number; message?: string; data?: { message?: string } };
  if (e.code === 4001) return "Transaction rejected in wallet.";
  return e.data?.message || e.message || "Wallet transaction failed.";
}

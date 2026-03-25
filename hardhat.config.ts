import { HardhatUserConfig } from "hardhat/config";
import "@nomicfoundation/hardhat-toolbox";
import * as dotenv from "dotenv";

dotenv.config();

// Placeholder key for compile/test without a real key — never use in production
const PLACEHOLDER_KEY = "0x" + "1".repeat(64);

const DEPLOYER_PRIVATE_KEY = process.env.DEPLOYER_PRIVATE_KEY ?? PLACEHOLDER_KEY;

const config: HardhatUserConfig = {
  solidity: {
    version: "0.8.20",
    settings: {
      optimizer: {
        enabled: true,
        runs: 200,
      },
      // CRITICAL: RSK does not support PUSH0 opcode (EIP-3855, Shanghai).
      // Solidity 0.8.20 defaults to paris/shanghai which emits PUSH0.
      // Setting "london" prevents PUSH0 in compiled bytecode.
      evmVersion: "london",
    },
  },
  networks: {
    hardhat: {
      chainId: 1337,
    },
    localhost: {
      url: "http://127.0.0.1:8545",
      chainId: 1337,
    },
    rskTestnet: {
      // Use the Rootstock RPC API for reliability: https://rpc.rootstock.io/
      //   RSK_TESTNET_RPC_URL=https://rpc.testnet.rootstock.io/<your-api-key>
      // Fallback (may timeout intermittently): https://public-node.testnet.rsk.co
      url: process.env.RSK_TESTNET_RPC_URL ?? "https://public-node.testnet.rsk.co",
      chainId: 31,
      accounts: [DEPLOYER_PRIVATE_KEY],
      // RSK does not support EIP-1559 — must use legacy type-0 tx with explicit gasPrice
      gasPrice: 65000000, // 0.065 Gwei — above RSK minimum of 0.06 Gwei
      gas: 6800000,
      timeout: 120000, // increased: RSK public nodes can be slow
    },
    rskMainnet: {
      url: process.env.RSK_MAINNET_RPC_URL ?? "https://public-node.rsk.co",
      chainId: 30,
      accounts: [DEPLOYER_PRIVATE_KEY],
      gasPrice: 65000000,
      gas: 6800000,
      timeout: 120000,
    },
  },
  etherscan: {
    apiKey: {
      rskTestnet: process.env.RSK_EXPLORER_API_KEY ?? "not-required",
      rskMainnet: process.env.RSK_EXPLORER_API_KEY ?? "not-required",
    },
    customChains: [
      {
        network: "rskTestnet",
        chainId: 31,
        urls: {
          apiURL: "https://rootstock-testnet.blockscout.com/api",
          browserURL: "https://rootstock-testnet.blockscout.com",
        },
      },
      {
        network: "rskMainnet",
        chainId: 30,
        urls: {
          apiURL: "https://rootstock.blockscout.com/api",
          browserURL: "https://rootstock.blockscout.com",
        },
      },
    ],
  },
  gasReporter: {
    enabled: process.env.REPORT_GAS === "true",
    currency: "USD",
  },
  typechain: {
    outDir: "typechain-types",
    target: "ethers-v6",
  },
  mocha: {
    timeout: 60000,
  },
  paths: {
    sources: "./contracts",
    tests: "./test",
    cache: "./cache",
    artifacts: "./artifacts",
  },
};

export default config;

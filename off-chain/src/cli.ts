import { getBundledLottery, hasBundledBlueprint, REFUND_ONLY_NOTICE } from "./lottery.js";
import {
  connectFromEnv,
  createWalletFromEnv,
  DEPLOYMENT_FILE,
  type LotBillEnv,
  loadDeployment,
  loadEnv,
  resolveNetwork,
  saveDeployment,
  topupOnDevnet,
  waitForTx,
  waitUntil,
} from "./node.js";
import { DEFAULT_PARAMS, launchSettings, type LotParams } from "./settings.js";

// Runnable entry point for `just dev` / `npm start` and the Settings commands.
// It submits real transactions when the blueprint is bundled and the required
// environment variables are present, and degrades to guidance otherwise. The
// blueprint is bundled from ../blueprint/plutus.json before this runs (the npm
// "pre" hooks call scripts/bundle-blueprint.mjs).
//
//   npm start                                  # status: blueprint, env, settings, instance
//   npx tsx src/cli.ts settings-init [delayMs] # launch the Settings instance
//   npx tsx src/cli.ts pause | unpause         # propose + apply pause_new_draws

function describeParams(p: LotParams): string {
  return (
    `pause_new_draws = ${p.pauseNewDraws}, sale ${p.minSaleMs}..${p.maxSaleMs} ms, ` +
    `min ticket price ${p.minTicketPrice} lovelace`
  );
}

async function printStatus(): Promise<void> {
  console.log(REFUND_ONLY_NOTICE);
  console.log("");
  if (!hasBundledBlueprint()) {
    console.log("No blueprint bundled.");
    console.log("Build the on-chain component first:  just -f ../on-chain/Justfile build");
    return;
  }

  console.log("Bundled on-chain blueprint:");
  console.log(`  lottery (mint + spend): ${getBundledLottery().length} hex chars`);
  console.log("");

  const env = loadEnv();
  if (!env.ok) {
    console.log("To submit transactions, set the following (see .env.example):");
    for (const key of env.missing) console.log(`  - ${key}`);
    return;
  }

  const deployment = loadDeployment();
  if (deployment === null) {
    console.log("Environment ready. No Settings instance yet; launch one with:");
    console.log("  npx tsx src/cli.ts settings-init");
    return;
  }
  const { settings, lottery } = await connectFromEnv({ env: env.env, deployment });
  console.log("Lottery instance (canonical, 7-day refund delay):");
  console.log(`  policy id: ${lottery.policyId}`);
  console.log(`  address:   ${lottery.address}`);
  console.log(`  network magic: ${lottery.params.networkMagic}`);
  try {
    const state = await settings.read();
    console.log(`Settings: ${describeParams(state.params)}`);
    if (state.pending) {
      const at = new Date(state.pending.applyAfter).toISOString();
      console.log(`  pending: ${describeParams(state.pending.params)} (apply after ${at})`);
    }
  } catch (err) {
    console.log(err instanceof Error ? err.message : String(err));
  }
}

function requireEnv(): LotBillEnv {
  if (!hasBundledBlueprint()) {
    throw new Error("No blueprint bundled. Build on-chain first: just -f ../on-chain/Justfile build");
  }
  const env = loadEnv();
  if (!env.ok) {
    throw new Error(`Missing required configuration: ${env.missing.join(", ")}. See .env.example.`);
  }
  return env.env;
}

async function connect() {
  const env = requireEnv();
  const deployment = loadDeployment();
  if (deployment === null) {
    throw new Error(
      `No Settings instance (${DEPLOYMENT_FILE} missing). Launch one first: ` +
        "npx tsx src/cli.ts settings-init",
    );
  }
  return connectFromEnv({ env, deployment });
}

async function settingsInit(applyDelay: number): Promise<void> {
  const env = requireEnv();
  const { wallet, provider } = await createWalletFromEnv(env);

  // On a local devnet, top the wallet up from the faucet so a fresh wallet has
  // funds + collateral. Amount is in ADA. No-op (and not needed) on Blockfrost.
  const address = await wallet.getChangeAddress();
  if (await topupOnDevnet(provider, address, "10000")) {
    console.log(`Funded ${address.slice(0, 20)}… from the devnet faucet.`);
  }

  const { built, deployment } = await launchSettings({
    provider,
    wallet,
    network: await resolveNetwork(env, provider),
    applyDelay,
    params: DEFAULT_PARAMS,
  });
  await built.sign();
  await built.submit();
  const { txHash } = built;
  await waitForTx(provider, txHash, address);
  saveDeployment(deployment);

  console.log(`Settings launched: ${describeParams(DEFAULT_PARAMS)}.`);
  console.log(`  tx: ${txHash}`);
  console.log(`  saved to ${DEPLOYMENT_FILE}; the lottery instance is bound to it.`);
}

/** Pause or unpause new draws. Existing draws, orders and refunds are unaffected. */
async function setPaused(paused: boolean): Promise<void> {
  const { settings, provider, wallet } = await connect();
  const address = await wallet.getChangeAddress();

  // The settings validator rejects a proposal that doesn't change the value.
  const state = await settings.read();
  if (state.params.pauseNewDraws === paused && state.pending === null) {
    console.log(`Already pause_new_draws = ${paused}; nothing to do.`);
    return;
  }

  let applyAfter: number;
  if (state.pending?.params.pauseNewDraws === paused) {
    applyAfter = state.pending.applyAfter;
    console.log(`pause_new_draws = ${paused} is already proposed; applying it.`);
  } else {
    const proposal = await settings.proposePaused(paused);
    await proposal.built.sign();
    await proposal.built.submit();
    const proposeTx = proposal.built.txHash;
    console.log(`Proposed pause_new_draws = ${paused}.`);
    console.log(`  tx: ${proposeTx}`);
    await waitForTx(provider, proposeTx, address);
    applyAfter = proposal.applyAfter;
  }

  console.log(`Waiting until ${new Date(applyAfter).toISOString()} to apply it…`);
  await waitUntil(provider, applyAfter);

  const apply = await settings.apply();
  await apply.sign();
  await apply.submit();
  const applyTx = apply.txHash;
  await waitForTx(provider, applyTx, address);
  console.log(`Applied: pause_new_draws = ${paused}.`);
  console.log(`  tx: ${applyTx}`);
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);

  switch (command) {
    case undefined:
    case "status":
      await printStatus();
      break;
    case "settings-init": {
      const delay = Number(args[0] ?? "0");
      if (!Number.isSafeInteger(delay) || delay < 0) {
        throw new Error("usage: settings-init [applyDelayMs]");
      }
      await settingsInit(delay);
      break;
    }
    case "pause":
      await setPaused(true);
      break;
    case "unpause":
      await setPaused(false);
      break;
    default:
      throw new Error(`Unknown command "${command}". Use: status | settings-init | pause | unpause`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});

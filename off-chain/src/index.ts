// Library entry point. Re-exports the framework-agnostic core so the package
// can be imported from a backend or a frontend:
//
//   import { GiftCardContract, getGiftCardValidators } from "unrug-off-chain";
//
// Node-only helpers (reading the blueprint from disk, building a wallet from
// environment variables) live behind the "unrug-off-chain/node"
// subpath so they never reach a browser bundle.
export * from "./contract.js";
export * from "./unrug.js";
export {
  decodeUnrugDatum,
  deriveUnrugIdentity,
  encodeUnrugDatum,
  encodeUnrugMintAction,
  encodeUnrugSpendAction,
  vestedPrincipal,
  type CampaignDatum,
  type CampaignStatus,
  type CampaignTerms,
  type PositionDatum,
  type UnrugDatum,
  type UnrugMintAction,
  type UnrugSpendAction,
} from "./unrug-data.js";

import { MemoryGatewayStore } from "../src/index.js";
import { memberStoreConformance } from "./member-store-conformance.js";
memberStoreConformance("memory workspace member store (P15-07)", () =>
  Promise.resolve(new MemoryGatewayStore()),
);

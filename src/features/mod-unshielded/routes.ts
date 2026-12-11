/**
 * The routes of `mod-unshielded` (`../../modules/route.ts`): each an operation with a name, its input and output
 * schemas (`./schemas.ts`) and its handler (`./handlers.ts`), and no transport. The module registers them with the
 * core from `on-start-api` (`api.route`); `http` only says where HTTP serves each, under `/mod-unshielded`.
 */

import { defineRoute } from "../../modules/route.js";
import { selectChanges, selectOutputs } from "./handlers.js";
import { ChangesRequest, OutputsRequest, OutputsResponse } from "./schemas.js";

/** `mod-unshielded.getOutputs`, over HTTP `GET /mod-unshielded/v1/outputs`, its input in the query. */
export const getOutputs = defineRoute({
  name: "getOutputs",
  description: "Every unshielded output of an address, spent or not, in creation order, a page at a time, with the committed height and block hash read.",
  input: OutputsRequest,
  output: OutputsResponse,
  http: { method: "GET", path: "/v1/outputs" },
  handle: (input, context) => selectOutputs(input, context),
});

/** `mod-unshielded.getChanges`, over HTTP `GET /mod-unshielded/v1/changes`, its input in the query. */
export const getChanges = defineRoute({
  name: "getChanges",
  description:
    "The unshielded outputs of an address created above a height or spent above it, a page at a time, with the committed height and block hash read. An output created and spent above the height is given twice, the same row both times.",
  input: ChangesRequest,
  output: OutputsResponse,
  http: { method: "GET", path: "/v1/changes" },
  handle: (input, context) => selectChanges(input, context),
});

/** The module's routes. */
export const ROUTES = [getOutputs, getChanges] as const;

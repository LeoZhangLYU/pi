// p2's plugin API, version 1, for server facets (`@p2/app/v1/server`): the server's locals and registries (routes,
// authenticators, workers), HTTP helpers and pages, and Chord's process lock.

export { processLock } from "@earendil-works/chord/workers";
export { localEndpoint, localRunner } from "../../hosts/local-runner.ts";
export { PROXY_MARKER_HEADER, requestOrigin } from "../../hosts/principals.ts";
export { clearSystemContexts, hasSystemContexts, runSystemJob, snapshotDigest } from "../../hosts/system-runner.ts";
export * from "../../runtime/core-messages.ts";
export * from "../../runtime/http.ts";
export * from "../../runtime/local-owner.ts";
export type { LocalAdmission, LocalGate, LocalProfile } from "../../runtime/local-profile.ts";
export * from "../../runtime/locale.ts";
export * from "../../runtime/login-attempts.ts";
export * from "../../runtime/owner-account.ts";
export * from "../../runtime/page.ts";
export * from "../../runtime/page-messages.ts";
export * from "../../runtime/private-file.ts";
export * from "../../runtime/server.ts";
export { type BoundaryEvidence, WORKSPACE } from "../../runtime/system-execution.ts";

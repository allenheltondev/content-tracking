import { ForbiddenError, UnauthorizedError } from "./errors.mjs";

// Resolves the calling tenant from the authorizer context. The tenantId
// is the Cognito `sub` the Lambda authorizer already verified; it is
// never read from the request body or path, which is what makes the
// tenant-partitioned data model (pk=TENANT#{tenantId}) safe — a caller
// cannot ask for another tenant's data because they cannot choose the
// tenantId.
//
// Blog and tenant management endpoints require dashboard sign-in
// (authSource = "cognito"); extension (HMAC) callers are rejected.
export function requireTenantId(event) {
  const auth = event?.requestContext?.authorizer ?? {};
  if (auth.authSource !== "cognito") {
    throw new UnauthorizedError("This endpoint requires dashboard sign-in.");
  }
  if (!auth.sub) {
    throw new UnauthorizedError("Missing caller identity.");
  }
  return auth.sub;
}

// Resolves the calling tenant for the content catalog reads (GET /content,
// GET /content/{id}), which a dashboard sign-in OR a trusted sibling app
// (authSource="sibling": the same user signed in to another Ready, Set, Cloud
// app, e.g. Audio Enhancer matching a narration to its post) may call. A
// sibling gets these reads only; every other route keeps its own gate, and
// the authorizer's policy denies sibling tokens anything else.
export function requireContentReaderTenantId(event) {
  const auth = event?.requestContext?.authorizer ?? {};
  if (auth.authSource !== "cognito" && auth.authSource !== "sibling") {
    throw new UnauthorizedError("This endpoint requires dashboard sign-in.");
  }
  if (!auth.sub) {
    throw new UnauthorizedError("Missing caller identity.");
  }
  return auth.sub;
}

// Resolves the calling tenant from EITHER auth path — the dashboard (Cognito)
// or the Chrome extension (HMAC pairing token). Both carry the same Cognito
// `sub`, so this is the identity to scope shared data (campaigns/vendors) by on
// endpoints the extension is allowed to hit (e.g. the working-set feeds), where
// requireTenantId's cognito-only gate would wrongly reject the extension.
export function resolveTenantId(event) {
  const auth = event?.requestContext?.authorizer ?? {};
  if (!auth.sub) {
    throw new UnauthorizedError("Missing caller identity.");
  }
  return auth.sub;
}

// Resolves the calling tenant for content *publish* endpoints, which a human
// on the dashboard (authSource="cognito") OR an automation API key
// (authSource="apikey") may call — e.g. a GitHub Actions hook that registers a
// blog on publish. The Chrome extension (authSource="extension") is
// deliberately excluded: its tokens are scoped to the working-set feeds, not
// content creation. Like requireTenantId, the sub is read only from the
// verified authorizer context, so an API key can only ever write into its own
// tenant partition.
//
// Publishing is a write, so a read-only API key is refused with 403.
export function requirePublisherTenantId(event) {
  const auth = event?.requestContext?.authorizer ?? {};
  if (auth.authSource !== "cognito" && auth.authSource !== "apikey") {
    throw new UnauthorizedError("This endpoint requires dashboard sign-in or an API key.");
  }
  if (!auth.sub) {
    throw new UnauthorizedError("Missing caller identity.");
  }
  if (resolveAccess(event) !== "write") {
    throw new ForbiddenError("This API key is read only.");
  }
  return auth.sub;
}

// The caller's access level: "write" for a dashboard sign-in, the key's
// level for an API key. An API key with no level predates levels and keeps
// write access. Any other value fails closed to "read".
export function resolveAccess(event) {
  const auth = event?.requestContext?.authorizer ?? {};
  if (auth.authSource === "cognito") return "write";
  if (auth.authSource === "apikey") {
    if (auth.access === undefined || auth.access === null || auth.access === "write") return "write";
  }
  return "read";
}

// Resolves the calling tenant for the MCP endpoint (POST /mcp), which an
// agent such as Muse reaches with an API key as a bearer token. A dashboard
// Cognito token is also accepted so a signed-in user can exercise the server
// directly. The Chrome extension is excluded for the same reason as
// requirePublisherTenantId: its pairing tokens are scoped to the working-set
// feeds. The sub comes only from the verified authorizer context, so every
// tool call is pinned to the caller's own tenant partition.
export function requireAgentTenantId(event) {
  const auth = event?.requestContext?.authorizer ?? {};
  if (auth.authSource !== "cognito" && auth.authSource !== "apikey") {
    throw new UnauthorizedError("This endpoint requires an API key.");
  }
  if (!auth.sub) {
    throw new UnauthorizedError("Missing caller identity.");
  }
  return auth.sub;
}

// The email the caller signed in to the dashboard with, or undefined for any
// other kind of caller. Only ever the verified token's own claim.
export function callerEmail(event) {
  const auth = event?.requestContext?.authorizer ?? {};
  return auth.authSource === "cognito" && typeof auth.email === "string" && auth.email ? auth.email : undefined;
}

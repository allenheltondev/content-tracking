import { CognitoJwtVerifier } from "aws-jwt-verify";
import { touchPairing } from "./domain/extension-pairing.mjs";
import { getExtensionSigningSecret } from "./services/extension-secret.mjs";
import { verifyToken } from "./services/extension-token.mjs";
import { logger } from "./services/logger.mjs";

// Lambda TOKEN authorizer for the API. Accepts either:
//   - a Cognito id token (dashboard sign-in) — verified via JWKS
//   - an HMAC-SHA256 token (Chrome extension or API key) — verified against
//     the signing secret, then a DynamoDB write confirms the jti hasn't been
//     revoked. The persisted row carries the token's source ("extension" or
//     "apikey"), which becomes context.authSource.
//
// Returns an IAM policy plus a context object the routes read via
// event.requestContext.authorizer to know who the caller is and which
// auth path they came in on. Routes gate on context.authSource — human-only
// endpoints require "cognito"; publish endpoints also accept "apikey".

const USER_POOL_ID = process.env.USER_POOL_ID;
const USER_POOL_CLIENT_ID = process.env.USER_POOL_CLIENT_ID;

if (!USER_POOL_ID || !USER_POOL_CLIENT_ID) {
  throw new Error("USER_POOL_ID and USER_POOL_CLIENT_ID env vars must be set.");
}

// Module-scope so JWKS stays cached across invocations in the same
// execution environment. The verifier holds the JWKS internally.
//
// TRUSTED_CLIENT_IDS (comma-separated; "none" or empty disables it) lists the
// app clients of sibling Ready, Set, Cloud apps on the same user pool. A user
// signed in to one of them may read their own content catalog through that
// app, and nothing else: the token is stamped authSource="sibling" (never
// "cognito") and the returned policy allows only the content read routes, so
// a sibling app cannot mint API keys or reach any other part of the API.
const TRUSTED_CLIENT_IDS = (process.env.TRUSTED_CLIENT_IDS ?? "")
  .split(",")
  .map((id) => id.trim())
  .filter((id) => id && id !== "none" && id !== USER_POOL_CLIENT_ID);

const cognitoVerifier = CognitoJwtVerifier.create({
  userPoolId: USER_POOL_ID,
  tokenUse: "id",
  clientId: [USER_POOL_CLIENT_ID, ...TRUSTED_CLIENT_IDS],
});

export async function handler(event) {
  const raw = event?.authorizationToken ?? "";
  const token = raw.startsWith("Bearer ") ? raw.slice(7).trim() : raw.trim();

  if (!token) {
    logger.info("Authorizer: missing token");
    throw new Error("Unauthorized");
  }

  const methodArn = event.methodArn;

  try {
    if (looksLikeJwt(token, "HS256")) {
      return await authorizeHmacToken(token, methodArn);
    }
    // Default: treat as a Cognito id token. Catches RS256, ES256, or any
    // shape we didn't issue ourselves — let the Cognito verifier reject
    // it if it's not actually a Cognito token.
    return await authorizeCognitoToken(token, methodArn);
  } catch (err) {
    // API Gateway only treats a thrown "Unauthorized" Error as a 401;
    // anything else becomes a 500. Convert all auth failures into the
    // canonical message but log details for ops.
    logger.info("Authorizer: rejecting token", { reason: err?.message });
    throw new Error("Unauthorized", { cause: err });
  }
}

async function authorizeCognitoToken(token, methodArn) {
  const payload = await cognitoVerifier.verify(token);
  // Only a token issued to Booked's own client is a dashboard sign-in. Any
  // other audience the verifier accepted is a trusted sibling app.
  if (payload.aud === USER_POOL_CLIENT_ID) {
    return allow({
      principalId: payload.sub,
      methodArn,
      // The sign-in email rides along so a route can remember where to send
      // the creator's notifications. Context values must be strings.
      context: {
        sub: payload.sub,
        authSource: "cognito",
        ...(typeof payload.email === "string" && payload.email && { email: payload.email }),
      },
    });
  }
  return allow({
    principalId: payload.sub,
    methodArn,
    resources: siblingResources(methodArn),
    context: { sub: payload.sub, authSource: "sibling", clientId: String(payload.aud) },
  });
}

async function authorizeHmacToken(token, methodArn) {
  const secret = getExtensionSigningSecret();
  const { sub, jti } = verifyToken(token, secret);

  // Revocation check + last_used_at bump in a single conditional update.
  // The dashboard's DELETE removes this item, so a revoked token fails
  // the attribute_exists guard here even though its signature still
  // matches. The returned row also tells us the token's source.
  const pairing = await touchPairing({ sub, jti });
  if (!pairing) {
    throw new Error("Token has been revoked.");
  }

  // Source lives on the persisted row, not the token, so the same signed
  // shape covers both flavours. Rows minted before the tag existed are
  // treated as extension tokens.
  const authSource = pairing.source ?? "extension";
  const context = { sub, authSource, jti };
  // API keys carry an access level ("read" | "write"). Keys minted before
  // levels existed have none and keep the write access they always had.
  if (authSource === "apikey") {
    context.access = pairing.access ?? "write";
  }
  return allow({ principalId: sub, methodArn, context });
}

// Decodes only the header — used to dispatch which verification path to
// run. Cheap and safe (we still verify the signature below).
function looksLikeJwt(token, expectedAlg) {
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  try {
    const headerJson = Buffer.from(
      parts[0].replace(/-/g, "+").replace(/_/g, "/") +
        "===".slice((parts[0].length + 3) % 4),
      "base64",
    ).toString("utf8");
    const header = JSON.parse(headerJson);
    return header.alg === expectedAlg;
  } catch {
    return false;
  }
}

function allow({ principalId, methodArn, context, resources }) {
  return {
    principalId,
    // Wildcard so the cached authorizer response works across every
    // method/path the same caller hits within the cache TTL. The
    // cache key is the token itself; the policy resource just needs
    // to permit anything on the API.
    policyDocument: {
      Version: "2012-10-17",
      Statement: [
        {
          Action: "execute-api:Invoke",
          Effect: "Allow",
          Resource: resources ?? methodArnWildcard(methodArn),
        },
      ],
    },
    context,
  };
}

// The only routes a sibling app may call: the content catalog reads
// (GET /content and GET /content/...). Everything else is denied by API
// Gateway before a handler runs. Without a parseable methodArn nothing is
// allowed.
function siblingResources(methodArn) {
  const base = methodArnWildcard(methodArn);
  if (!base.endsWith("/*/*/*")) return [];
  const prefix = base.slice(0, -"/*/*".length);
  return [`${prefix}/GET/content`, `${prefix}/GET/content/*`];
}

// methodArn looks like arn:aws:execute-api:us-east-1:123:abc/v1/GET/foo
// Replace the stage + method + path with /*/*/* so one cached policy
// covers every request that reuses the same authorizer cache entry.
function methodArnWildcard(methodArn) {
  if (!methodArn) return "*";
  const parts = methodArn.split(":");
  if (parts.length < 6) return methodArn;
  const apiAndPath = parts[5];
  const apiId = apiAndPath.split("/")[0];
  parts[5] = `${apiId}/*/*/*`;
  return parts.join(":");
}

/**
 * OAuth 2.1 for the apps a person lets act on their ubercal (an AI agent such as Cora, Claude
 * or ChatGPT reaching /mcp): public clients registered on their own (RFC 7591), the
 * authorization code with PKCE S256 only, short access tokens and rotating refresh tokens,
 * revocation (RFC 7009) and the metadata clients discover (RFC 8414, RFC 9728). Codes and
 * tokens are random and kept only as their SHA-256; a refresh token used twice ends its grant.
 */
import { createHash } from "node:crypto";
import { token } from "./secrets.js";

export const SCOPE = "calendar";
export const CODE_MS = 5 * 60000;
export const ACCESS_MS = 3600000;
export const REFRESH_MS = 90 * 86400000;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

export const digest = (value) => createHash("sha256").update(String(value)).digest("base64url");

export class OAuthError extends Error {
  constructor(code, description, status = 400) {
    super(description);
    this.code = code;
    this.status = status;
  }
}

/** Where an app may receive its code: an https address, or a loopback one for apps on the person's own computer. */
export function redirectAllowed(uri) {
  let url;
  try { url = new URL(String(uri)); } catch { return false; }
  if (url.hash || url.username || url.password || String(uri).length > 500) return false;
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && LOOPBACK.has(url.hostname);
}

function cleanClientName(value) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim().slice(0, 60);
}

export function createOAuth(context, { publicUrl }) {
  const { db, now } = context;
  const issuer = publicUrl;
  const resource = `${publicUrl}/mcp`;

  const metadata = () => ({
    issuer,
    authorization_endpoint: `${publicUrl}/oauth/authorize`,
    token_endpoint: `${publicUrl}/oauth/token`,
    registration_endpoint: `${publicUrl}/oauth/register`,
    revocation_endpoint: `${publicUrl}/oauth/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [SCOPE],
    service_documentation: "https://github.com/turinglabsorg/ubercal",
  });

  const resourceMetadata = () => ({
    resource, authorization_servers: [issuer], scopes_supported: [SCOPE], bearer_methods_supported: ["header"], resource_name: "ubercal",
    resource_documentation: "https://github.com/turinglabsorg/ubercal",
  });

  async function register(body) {
    const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris.map(String) : [];
    if (!uris.length || uris.length > 5 || !uris.every(redirectAllowed)) throw new OAuthError("invalid_redirect_uri", "Give one to five redirect addresses, https or loopback, without a fragment.");
    const method = body.token_endpoint_auth_method ?? "none";
    if (method !== "none") throw new OAuthError("invalid_client_metadata", "ubercal registers public clients only: token_endpoint_auth_method none, with PKCE.");
    const grants = Array.isArray(body.grant_types) ? body.grant_types : ["authorization_code", "refresh_token"];
    if (grants.some((grant) => !["authorization_code", "refresh_token"].includes(grant))) throw new OAuthError("invalid_client_metadata", "Only authorization_code and refresh_token are offered.");
    const at = new Date(now());
    const client = { _id: `uc_${token(18)}`, name: cleanClientName(body.client_name) || "An app", redirectUris: [...new Set(uris)], createdAt: at };
    await db.oauthClients.insertOne(client);
    return {
      client_id: client._id, client_id_issued_at: Math.floor(at.getTime() / 1000), client_name: client.name, redirect_uris: client.redirectUris,
      token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], scope: SCOPE,
    };
  }

  /**
   * The authorization request checked before anything is shown. A wrong client or address is
   * answered on ubercal's own page (never sent to an address the app did not register); every
   * other mistake goes back to the app as an OAuth error.
   */
  async function authorization(params) {
    const client = await db.oauthClients.findOne({ _id: String(params.client_id || "") });
    if (!client) return { page: "This app is not registered with ubercal. Start again from the app." };
    const redirectUri = String(params.redirect_uri || (client.redirectUris.length === 1 ? client.redirectUris[0] : ""));
    if (!client.redirectUris.includes(redirectUri)) return { page: "This app asked to come back to an address it did not register. Start again from the app." };
    const state = params.state === undefined ? undefined : String(params.state).slice(0, 2000);
    const back = (error, description) => ({ redirect: withParams(redirectUri, { error, error_description: description, state, iss: issuer }) });
    if (params.response_type !== "code") return back("unsupported_response_type", "Only response_type=code.");
    if (!/^[A-Za-z0-9_-]{43}$/.test(String(params.code_challenge || "")) || params.code_challenge_method !== "S256") return back("invalid_request", "PKCE with S256 is required.");
    if (params.resource !== undefined && ![resource, publicUrl, `${publicUrl}/`].includes(String(params.resource))) return back("invalid_target", `The resource is ${resource}.`);
    return { request: { clientId: client._id, clientName: client.name, redirectUri, state, challenge: String(params.code_challenge), resource } };
  }

  async function issueCode(user, request) {
    const code = token(32);
    await db.oauthCodes.insertOne({ _id: digest(code), clientId: request.clientId, userId: user._id, redirectUri: request.redirectUri, challenge: request.challenge, scope: SCOPE, expiresAt: new Date(now() + CODE_MS) });
    return withParams(request.redirectUri, { code, state: request.state, iss: issuer });
  }

  async function grantTokens({ clientId, userId, family = token(12) }) {
    const access = token(32), refresh = token(32), at = now();
    await db.oauthTokens.insertMany([
      { _id: digest(access), kind: "access", clientId, userId, scope: SCOPE, family, expiresAt: new Date(at + ACCESS_MS) },
      { _id: digest(refresh), kind: "refresh", clientId, userId, scope: SCOPE, family, expiresAt: new Date(at + REFRESH_MS) },
    ]);
    await db.oauthClients.updateOne({ _id: clientId }, { $set: { usedAt: new Date(at) } });
    return { access_token: access, token_type: "Bearer", expires_in: ACCESS_MS / 1000, refresh_token: refresh, scope: SCOPE };
  }

  async function exchange(form) {
    const grant = form.grant_type;
    const clientId = String(form.client_id || "");
    if (grant === "authorization_code") {
      const found = await db.oauthCodes.findOneAndDelete({ _id: digest(form.code || "") });
      if (!found || found.expiresAt.getTime() < now()) throw new OAuthError("invalid_grant", "The code is unknown, used or expired.");
      if (found.clientId !== clientId || found.redirectUri !== String(form.redirect_uri || found.redirectUri)) throw new OAuthError("invalid_grant", "The code was issued to another app or address.");
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(String(form.code_verifier || "")) || digest(form.code_verifier) !== found.challenge) throw new OAuthError("invalid_grant", "The code_verifier does not match.");
      return grantTokens({ clientId, userId: found.userId });
    }
    if (grant === "refresh_token") {
      const id = digest(form.refresh_token || "");
      const held = await db.oauthTokens.findOne({ _id: id, kind: "refresh" });
      if (!held || held.expiresAt.getTime() < now() || (clientId && held.clientId !== clientId)) throw new OAuthError("invalid_grant", "The refresh token is unknown, revoked or expired.");
      const claimed = await db.oauthTokens.findOneAndUpdate({ _id: id, usedAt: { $exists: false } }, { $set: { usedAt: new Date(now()) } });
      if (!claimed) {
        // A refresh token used twice may have been copied: the whole grant ends.
        await db.oauthTokens.deleteMany({ family: held.family });
        throw new OAuthError("invalid_grant", "The refresh token was already used: the app has to be connected again.");
      }
      if (!(await db.users.findOne({ _id: held.userId }, { projection: { _id: 1 } }))) throw new OAuthError("invalid_grant", "The account no longer exists.");
      await db.oauthTokens.deleteMany({ family: held.family, kind: "access" });
      return grantTokens({ clientId: held.clientId, userId: held.userId, family: held.family });
    }
    throw new OAuthError("unsupported_grant_type", "Use authorization_code or refresh_token.");
  }

  /** Revocation ends the whole grant the token belongs to; an unknown token is not an error (RFC 7009). */
  async function revoke(form) {
    const held = await db.oauthTokens.findOne({ _id: digest(form.token || "") });
    if (held && (!form.client_id || held.clientId === String(form.client_id))) await db.oauthTokens.deleteMany({ family: held.family });
  }

  /** The person behind a bearer access token, or null. */
  async function authenticate(header) {
    const match = /^Bearer\s+([A-Za-z0-9_-]{20,200})$/i.exec(String(header || "").trim());
    if (!match) return null;
    const held = await db.oauthTokens.findOne({ _id: digest(match[1]), kind: "access" });
    if (!held || held.expiresAt.getTime() < now()) return null;
    return db.users.findOne({ _id: held.userId });
  }

  return { metadata, resourceMetadata, register, authorization, issueCode, exchange, revoke, authenticate, resource };
}

function withParams(address, params) {
  const url = new URL(address);
  for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== "") url.searchParams.set(key, value);
  return url.href;
}

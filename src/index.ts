interface Env {
  CACHE_BUCKET: R2Bucket;
  TURBO_TOKEN?: string;
  TURBO_REMOTE_CACHE_SIGNATURE_KEY?: string;
}

type CachingStatus = "enabled" | "disabled" | "over_limit" | "paused";
type ArtifactErrorResult = {
  error: {
    message: string;
  };
};

type ArtifactQueryResult =
  | {
      size: number;
      taskDurationMs: number;
      tag?: string;
    }
  | ArtifactErrorResult
  | null;

type TeamScope =
  | {
      kind: "teamId";
      value: string;
    }
  | {
      kind: "slug";
      value: string;
    };

const HASH_PATTERN = /^[a-f0-9]+$/i;
const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
};
const MAX_TAG_LENGTH = 600;
const PREFLIGHT_HEADERS = {
  allow: "GET,HEAD,PUT,POST,OPTIONS",
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,HEAD,PUT,POST,OPTIONS",
  "access-control-allow-headers":
    "authorization,content-length,content-type,x-artifact-duration,x-artifact-tag,x-artifact-client-ci,x-artifact-client-interactive",
  "access-control-max-age": "86400",
};

const encoder = new TextEncoder();
const signingKeyCache = new Map<string, Promise<CryptoKey>>();

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const method = request.method.toUpperCase();
    const path = normalizePath(url.pathname);

    if (method === "OPTIONS" && path.startsWith("/artifacts")) {
      return new Response(null, {
        status: 204,
        headers: PREFLIGHT_HEADERS,
      });
    }

    if (path === "/health" || path === "/healthz") {
      return new Response("ok", { status: 200 });
    }

    if (!path.startsWith("/artifacts")) {
      return errorResponse(404, "not_found", "Endpoint not found.");
    }

    const authResult = requireAuth(request, env);
    if (!authResult.ok) {
      return authResult.response;
    }

    if (path === "/artifacts/events") {
      if (method !== "POST") {
        return errorResponse(405, "method_not_allowed", "Use POST for /artifacts/events.");
      }

      return ingestArtifactEvents(request);
    }

    if (path === "/artifacts/status") {
      if (method !== "GET") {
        return errorResponse(405, "method_not_allowed", "Use GET for /artifacts/status.");
      }

      return jsonResponse({ status: "enabled" satisfies CachingStatus });
    }

    if (path === "/artifacts") {
      if (method !== "POST") {
        return errorResponse(405, "method_not_allowed", "Use POST for /artifacts.");
      }

      const teamScopeResult = getTeamScope(url);
      if (!teamScopeResult.ok) {
        return teamScopeResult.response;
      }

      const teamScope = teamScopeResult.scope;
      return queryArtifacts(request, env, teamScope);
    }

    const artifactHash = getArtifactHash(path);
    if (!artifactHash) {
      return errorResponse(404, "not_found", "Endpoint not found.");
    }

    const teamScopeResult = getTeamScope(url);
    if (!teamScopeResult.ok) {
      return teamScopeResult.response;
    }

    const teamScope = teamScopeResult.scope;
    const artifactKey = buildArtifactKey(teamScope, artifactHash);

    if (method === "PUT") {
      return uploadArtifact(request, env, artifactKey, artifactHash, teamScope);
    }

    if (method === "HEAD") {
      return headArtifact(request, env, artifactKey);
    }

    if (method === "GET") {
      return downloadArtifact(request, env, artifactKey);
    }

    return errorResponse(405, "method_not_allowed", "Use GET, HEAD, or PUT for an artifact hash endpoint.");
  },
};

function normalizePath(pathname: string): string {
  let path = pathname;
  if (path.startsWith("/v8/")) {
    path = path.slice(3);
  }

  if (path.length > 1 && path.endsWith("/")) {
    path = path.slice(0, -1);
  }

  return path;
}

function getArtifactHash(path: string): string | null {
  const match = path.match(/^\/artifacts\/([a-f0-9]+)$/i);
  if (!match) {
    return null;
  }

  const hash = match[1];
  if (!HASH_PATTERN.test(hash)) {
    return null;
  }

  return hash.toLowerCase();
}

function getTeamScope(url: URL): { ok: true; scope: TeamScope } | { ok: false; response: Response } {
  const teamId = normalizeScopeValue(url.searchParams.get("teamId"));
  const slug = normalizeScopeValue(
    url.searchParams.get("team") ?? url.searchParams.get("slug") ?? url.searchParams.get("teamSlug"),
  );

  if (teamId) {
    return { ok: true, scope: { kind: "teamId", value: teamId } };
  }

  if (slug) {
    return { ok: true, scope: { kind: "slug", value: slug } };
  }

  return {
    ok: false,
    response: errorResponse(400, "invalid_request", "teamId, team, or slug query parameter is required."),
  };
}

function normalizeScopeValue(value: string | null): string | null {
  if (!value) {
    return null;
  }

  const normalized = value.trim();
  return normalized.length > 0 ? normalized : null;
}

function buildArtifactKey(teamScope: TeamScope, artifactHash: string): string {
  return `artifacts/${getScopeKey(teamScope)}/${artifactHash}`;
}

function getScopeKey(teamScope: TeamScope): string {
  const safeValue = sanitizeScopeValue(teamScope.value);
  return teamScope.kind === "teamId" ? `team:${safeValue}` : `slug:${safeValue}`;
}

function sanitizeScopeValue(value: string): string {
  const safe = value.replace(/[^a-z0-9._-]/gi, "_").trim();
  return safe.length > 0 ? safe : "_";
}

async function uploadArtifact(
  request: Request,
  env: Env,
  artifactKey: string,
  artifactHash: string,
  teamScope: TeamScope,
): Promise<Response> {
  const bucket = env.CACHE_BUCKET;

  const durationHeader = request.headers.get("x-artifact-duration");
  const durationResult = parseNonNegativeIntegerHeader(durationHeader);
  if (!durationResult.ok) {
    return errorResponse(400, "invalid_request", "x-artifact-duration must be a non-negative integer.");
  }
  const duration = durationResult.value ?? 0;

  const contentLengthResult = parseNonNegativeIntegerHeader(request.headers.get("content-length"));
  if (!contentLengthResult.ok) {
    return errorResponse(400, "invalid_request", "content-length must be a non-negative integer.");
  }
  const declaredLength = contentLengthResult.value;

  const tagValidation = validateArtifactTag(request.headers.get("x-artifact-tag"));
  if (!tagValidation.ok) {
    return tagValidation.response;
  }

  const bodyBytes = await request.arrayBuffer();

  if (declaredLength !== null && declaredLength !== bodyBytes.byteLength) {
    return errorResponse(400, "invalid_request", "Content-Length does not match request body size.");
  }

  const signatureKey = parseSignatureKey(env);
  let tag = tagValidation.tag;

  if (signatureKey) {
    const signatureTeamId = getSignatureTeamId(teamScope);
    const computedTag = await computeArtifactTag(signatureKey, artifactHash, signatureTeamId, bodyBytes);
    if (tag && !timingSafeEqual(tag, computedTag)) {
      return errorResponse(
        400,
        "invalid_request",
        "x-artifact-tag does not match TURBO_REMOTE_CACHE_SIGNATURE_KEY.",
      );
    }

    tag = computedTag;
  }

  const metadata: Record<string, string> = {
    duration: String(duration),
  };

  if (tag) {
    metadata.tag = tag;
  }

  await bucket.put(artifactKey, bodyBytes, {
    httpMetadata: { contentType: "application/octet-stream" },
    customMetadata: metadata,
  });

  return jsonResponse({ urls: [] }, 202);
}

async function headArtifact(request: Request, env: Env, artifactKey: string): Promise<Response> {
  const bucket = env.CACHE_BUCKET;

  const object = await bucket.head(artifactKey);
  if (!object) {
    return errorResponse(404, "not_found", "Artifact not found.");
  }

  return new Response(null, {
    status: 200,
    headers: buildArtifactHeaders(object.size, object.customMetadata),
  });
}

async function downloadArtifact(request: Request, env: Env, artifactKey: string): Promise<Response> {
  const bucket = env.CACHE_BUCKET;

  const object = await bucket.get(artifactKey);
  if (!object?.body) {
    return errorResponse(404, "not_found", "Artifact not found.");
  }

  return new Response(object.body, {
    status: 200,
    headers: buildArtifactHeaders(object.size, object.customMetadata),
  });
}

function buildArtifactHeaders(size: number, customMetadata: Record<string, string> | undefined): Headers {
  const headers = new Headers();
  headers.set("content-type", "application/octet-stream");
  headers.set("content-length", String(size));

  const duration = customMetadata?.duration;
  if (duration) {
    headers.set("x-artifact-duration", duration);
  }

  const tag = customMetadata?.tag;
  if (tag) {
    headers.set("x-artifact-tag", tag);
  }

  return headers;
}

async function queryArtifacts(request: Request, env: Env, teamScope: TeamScope): Promise<Response> {
  const bucket = env.CACHE_BUCKET;

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return errorResponse(400, "invalid_request", "Request body must be valid JSON.");
  }

  if (!isArtifactQueryPayload(payload)) {
    return errorResponse(400, "invalid_request", "Body must be an object with a hashes string array.");
  }

  const response: Record<string, ArtifactQueryResult> = {};

  await Promise.all(
    payload.hashes.map(async (hash) => {
      if (!HASH_PATTERN.test(hash)) {
        response[hash] = artifactError("Invalid artifact hash format.");
        return;
      }

      const key = buildArtifactKey(teamScope, hash.toLowerCase());
      let object: R2Object | null;
      try {
        object = await bucket.head(key);
      } catch {
        response[hash] = artifactError("Failed to retrieve artifact metadata.");
        return;
      }

      if (!object) {
        response[hash] = null;
        return;
      }

      const durationValue = Number.parseInt(object.customMetadata?.duration ?? "0", 10);
      const tag = object.customMetadata?.tag;

      const value: Exclude<ArtifactQueryResult, null> = {
        size: object.size,
        taskDurationMs: Number.isFinite(durationValue) && durationValue >= 0 ? durationValue : 0,
      };

      if (tag) {
        value.tag = tag;
      }

      response[hash] = value;
    }),
  );

  return jsonResponse(response);
}

async function ingestArtifactEvents(request: Request): Promise<Response> {
  void request;
  return jsonResponse({});
}

function isArtifactQueryPayload(value: unknown): value is { hashes: string[] } {
  if (!value || typeof value !== "object") {
    return false;
  }

  const hashes = (value as { hashes?: unknown }).hashes;
  return Array.isArray(hashes) && hashes.every((item) => typeof item === "string");
}

function parseBearerToken(request: Request): string | null {
  const authHeader = request.headers.get("authorization");
  if (!authHeader) {
    return null;
  }

  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

function parseSignatureKey(env: Env): string | null {
  const value = env.TURBO_REMOTE_CACHE_SIGNATURE_KEY?.trim();
  return value && value.length > 0 ? value : null;
}

async function getSigningKey(rawKey: string): Promise<CryptoKey> {
  let keyPromise = signingKeyCache.get(rawKey);
  if (!keyPromise) {
    keyPromise = crypto.subtle.importKey(
      "raw",
      encoder.encode(rawKey),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    signingKeyCache.set(rawKey, keyPromise);
  }

  return keyPromise;
}

function getSignatureTeamId(teamScope: TeamScope): string {
  return teamScope.kind === "teamId" ? teamScope.value : "";
}

function buildArtifactSignaturePayload(
  artifactHash: string,
  teamId: string,
  payload: ArrayBuffer,
): Uint8Array {
  const hashBytes = encoder.encode(artifactHash);
  const teamIdBytes = encoder.encode(teamId);
  const bodyBytes = new Uint8Array(payload);

  const combined = new Uint8Array(hashBytes.length + teamIdBytes.length + bodyBytes.length);
  combined.set(hashBytes, 0);
  combined.set(teamIdBytes, hashBytes.length);
  combined.set(bodyBytes, hashBytes.length + teamIdBytes.length);

  return combined;
}

async function computeArtifactTag(
  rawKey: string,
  artifactHash: string,
  teamId: string,
  payload: ArrayBuffer,
): Promise<string> {
  const signingKey = await getSigningKey(rawKey);
  const signaturePayload = buildArtifactSignaturePayload(artifactHash, teamId, payload);
  const signature = await crypto.subtle.sign("HMAC", signingKey, signaturePayload);
  return toBase64(new Uint8Array(signature));
}

function toBase64(value: Uint8Array): string {
  let binary = "";
  for (const byte of value) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary);
}

function timingSafeEqual(valueA: string, valueB: string): boolean {
  if (valueA.length !== valueB.length) {
    return false;
  }

  let mismatch = 0;
  for (let index = 0; index < valueA.length; index += 1) {
    mismatch |= valueA.charCodeAt(index) ^ valueB.charCodeAt(index);
  }

  return mismatch === 0;
}

function validateArtifactTag(
  rawTag: string | null,
): { ok: true; tag: string | null } | { ok: false; response: Response } {
  if (rawTag === null) {
    return { ok: true, tag: null };
  }

  const tag = rawTag.trim();
  if (tag.length === 0) {
    return {
      ok: false,
      response: errorResponse(400, "invalid_request", "x-artifact-tag cannot be empty."),
    };
  }

  if (tag.length > MAX_TAG_LENGTH) {
    return {
      ok: false,
      response: errorResponse(400, "invalid_request", "x-artifact-tag exceeds maximum length of 600."),
    };
  }

  return { ok: true, tag };
}

function parseNonNegativeIntegerHeader(
  value: string | null,
): { ok: true; value: number | null } | { ok: false } {
  if (value === null) {
    return { ok: true, value: null };
  }

  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    return { ok: false };
  }

  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return { ok: false };
  }

  return { ok: true, value: parsed };
}

function artifactError(message: string): ArtifactErrorResult {
  return {
    error: {
      message,
    },
  };
}

function requireAuth(
  request: Request,
  env: Env,
): { ok: true } | { ok: false; response: Response } {
  const configuredTokens = parseCommaSeparatedValues(env.TURBO_TOKEN);
  if (configuredTokens.length === 0) {
    return {
      ok: false,
      response: errorResponse(
        500,
        "configuration_error",
        "No TURBO_TOKEN configured.",
      ),
    };
  }

  const token = parseBearerToken(request);
  if (!token || !configuredTokens.includes(token)) {
    return {
      ok: false,
      response: errorResponse(401, "unauthorized", "A valid bearer token is required."),
    };
  }

  return { ok: true };
}

function parseCommaSeparatedValues(value: string | undefined): string[] {
  if (!value) {
    return [];
  }

  return value
    .split(",")
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: JSON_HEADERS,
  });
}

function errorResponse(status: number, code: string, message: string): Response {
  return jsonResponse({ code, message }, status);
}

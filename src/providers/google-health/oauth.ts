import { GOOGLE_TOKEN_URL } from '../../constants';
import type { Env } from '../../types';

export interface GoogleTokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  token_type: string;
  id_token?: string;
  scope?: string;
}

export async function exchangeCodeForTokens(
  code: string,
  redirectUri: string,
  env: Env,
): Promise<GoogleTokenResponse> {
  const response = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    }),
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Google token exchange failed (${response.status}): ${body.slice(0, 300)}`);
  }

  return (await response.json()) as GoogleTokenResponse;
}

/** Google rejected the refresh token itself: only a new user authorization can fix this. */
export class GoogleReauthRequiredError extends Error {}

/** Google could not be reached or is temporarily unable to answer; the grant may be fine. */
export class GoogleUnavailableError extends Error {}

const REFRESH_ATTEMPTS = 3;
const REFRESH_TIMEOUT = 5000;
const REFRESH_RETRY_DELAY = 250;

/**
 * Mints an access token from the refresh token, retrying transient failures.
 *
 * Callers must only answer 401 for GoogleReauthRequiredError. MCP clients treat a
 * 401 as "authorization lost" and disconnect, so a Google outage must not cause one.
 */
export async function refreshAccessToken(refreshToken: string, env: Env): Promise<string> {
  let lastFailure = '';

  for (let attempt = 1; attempt <= REFRESH_ATTEMPTS; attempt++) {
    if (attempt > 1) {
      await new Promise((resolve) => setTimeout(resolve, REFRESH_RETRY_DELAY * (attempt - 1)));
    }

    let status: number;
    let body: string;
    try {
      const response = await fetch(GOOGLE_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          refresh_token: refreshToken,
          client_id: env.GOOGLE_CLIENT_ID,
          client_secret: env.GOOGLE_CLIENT_SECRET,
          grant_type: 'refresh_token',
        }),
        signal: AbortSignal.timeout(REFRESH_TIMEOUT),
      });
      if (response.ok) {
        return ((await response.json()) as { access_token: string }).access_token;
      }
      status = response.status;
      body = await response.text();
    } catch (error) {
      // Network error, timeout, or unreadable response.
      lastFailure = error instanceof Error ? error.message : String(error);
      continue;
    }

    const failure = `Google access token refresh failed (${status}): ${body.slice(0, 300)}`;
    if (status === 429 || status >= 500) {
      lastFailure = failure;
      continue;
    }
    if (isInvalidGrant(body)) {
      throw new GoogleReauthRequiredError(
        `${failure}. The refresh token was revoked or has expired - re-authorize the connector.`,
      );
    }
    // e.g. invalid_client: a deployment problem that re-authorizing cannot fix.
    throw new Error(failure);
  }

  throw new GoogleUnavailableError(
    `Google token endpoint unavailable after ${REFRESH_ATTEMPTS} attempts: ${lastFailure}`,
  );
}

function isInvalidGrant(body: string): boolean {
  try {
    return (JSON.parse(body) as { error?: string } | null)?.error === 'invalid_grant';
  } catch {
    return false;
  }
}

/** Decodes the email claim from an ID token without verifying the signature (display purposes only, not a security boundary). */
export function decodeEmailFromIdToken(idToken: string | undefined): string | undefined {
  if (!idToken) return undefined;
  try {
    const payload = idToken.split('.')[1];
    if (!payload) return undefined;
    const json = atob(payload.replace(/-/g, '+').replace(/_/g, '/'));
    const claims = JSON.parse(json) as { email?: string };
    return claims.email;
  } catch {
    return undefined;
  }
}

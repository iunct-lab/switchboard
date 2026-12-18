import type { RunnerId } from "@switchboard/protocol";

/**
 * A turn that ended on the runner's own "not logged in" error. The runner's status command (`detect()`) only
 * runs every minute and may say "logged in" while the server has revoked the token, so the turn's error text also marks
 * the login expired. Same shape as `LIMIT_TEXT` in ratelimit.ts; the text is the runner's, never a credential.
 */
const AUTH_TEXT: Record<RunnerId, RegExp[]> = {
  // Claude Code prints "Not logged in · Please run /login", "Invalid API key · Please run /login" and
  // "OAuth token has expired. Please obtain a new token or refresh your existing token." (wording only, not recorded).
  claude: [/not logged in/i, /please run \/login/i, /oauth token (?:has )?(?:expired|been revoked)/i, /invalid api key/i],
  // Not recorded: "Not logged in" (`codex login status`), the refresh-token failure asking to sign in again, and 401s.
  // A bare "refresh token" is not enough: "Failed to refresh token: connection timed out" is the network, not the login.
  codex: [/not logged in/i, /login required/i, /\bunauthori[sz]ed\b/i, /\bstatus:? 401\b/i, /\b401 unauthori[sz]ed\b/i, /refresh token (?:has |had )?(?:expired|was already used|is invalid|been revoked)/i, /sign in again/i],
};

/**
 * A Bedrock turn's error text that says the AWS credentials are gone (an SSO session with no valid token, or temporary
 * credentials past their expiry). One list for every runner: the text is the AWS SDK's, whichever CLI loads it. Taken from
 * the runners on Bedrock, run in a fresh empty AWS config with fake values only: a profile with no cached SSO token
 * (Claude Code: "Could not load AWS credentials" then "The SSO session associated with this profile is invalid"; Codex:
 * "failed to load AWS credentials"), and fake temporary credentials (Codex: "The security token included in the request
 * is invalid" under a 401). The expiry texts after them are the SDK's own. Not here, on purpose: "timed out" and
 * "ECONNRESET" (the network), "ThrottlingException" (a limit), "ValidationException" / "model identifier is invalid"
 * (the model), and the usage limits.
 */
export const AWS_AUTH_TEXT: RegExp[] = [
  /could not load aws credentials/i,
  /failed to load aws credentials/i,
  /the sso session associated with this profile (?:is invalid|has expired)/i,
  /token has expired and refresh failed/i,
  /the security token included in the request (?:is expired|is invalid)/i,
  /\bExpiredToken(?:Exception)?\b/i,
];

/** Whether a Bedrock turn's error text says the AWS session is gone (not a network, limit or model failure). */
export function isAwsAuthText(text: string | undefined): boolean {
  if (!text) return false;
  return AWS_AUTH_TEXT.some((re) => re.test(text));
}

/** How old the last status-command answer may be before GET /api/health asks again. */
export const LOGIN_RECHECK_MS = 60_000;
/** The same for the banner's 再確認 (`?recheck=1`): soon enough after a login, not a way to spawn the runners at will. */
export const LOGIN_FORCED_RECHECK_MS = 5_000;

/** Whether a runner's error text says its login is gone (as opposed to any other failure). */
export function isAuthText(runner: RunnerId, text: string | undefined): boolean {
  if (!text) return false;
  return (AUTH_TEXT[runner] ?? []).some((re) => re.test(text));
}

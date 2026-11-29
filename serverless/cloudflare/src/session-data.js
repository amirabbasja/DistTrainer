export const LIGHTNING_ORIGIN = 'https://platform.lightning.ai';

// Shared by the local handoff and the backend. Never include field contents in
// validation errors: both access and refresh tokens are account credentials.
export function validateSession(input, now = Date.now()) {
  if (!input || !/^[A-Za-z0-9_-]{1,64}$/.test(input.id) || !/^[a-f0-9]{32}$/.test(input.importId)) {
    throw new Error('Invalid Lightning login metadata');
  }
  for (const name of ['accessToken', 'refreshToken']) {
    if (typeof input[name] !== 'string' || !input[name].trim() || input[name].length > 16384 || /\s/.test(input[name])) {
      throw new Error('Invalid Lightning login credentials');
    }
  }
  if (![input.accessExpiresAt, input.refreshExpiresAt].every(Number.isSafeInteger) ||
      input.accessExpiresAt <= now + 300000 || input.refreshExpiresAt <= now + 300000) {
    throw new Error('Lightning login expires too soon; log in again');
  }
  return {
    id: input.id, importId: input.importId,
    accessToken: input.accessToken, refreshToken: input.refreshToken,
    accessExpiresAt: input.accessExpiresAt, refreshExpiresAt: input.refreshExpiresAt,
  };
}

export function fromSDKLogin(login, id = 'default', now = Date.now()) {
  if (!login || login.url !== LIGHTNING_ORIGIN || login.storage !== 'file') {
    throw new Error('Use a dedicated Lightning login with --no-keychain');
  }
  return validateSession({
    id, importId: login.version,
    accessToken: login.access_token, refreshToken: login.refresh_token,
    accessExpiresAt: Math.floor(login.access_expires_at * 1000),
    refreshExpiresAt: Math.floor(login.refresh_expires_at * 1000),
  }, now);
}

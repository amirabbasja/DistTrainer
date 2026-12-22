export function loadConfig(input) {
  if (!input || !/^-?\d+$/.test(String(input.chatId))) throw new Error("chatId must be a numeric Telegram chat ID");
  const allowedUsers = Array.isArray(input.allowedUserIds) ? input.allowedUserIds.map(String) : [];
  if (!allowedUsers.length || !allowedUsers.every(id => /^\d+$/.test(id))) throw new Error("allowedUserIds must contain numeric user IDs");
  const studios = input.studios;
  if (!studios || Array.isArray(studios) || typeof studios !== "object" || !Object.keys(studios).length) {
    throw new Error("studios must be a nonempty object");
  }
  if (Object.keys(studios).length > 10) throw new Error("Use at most 10 studios per bot to bound invocation work");
  const identities = new Set();
  for (const [name, studio] of Object.entries(studios)) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) throw new Error("Invalid studio alias");
    const mode = studio?.authMode ?? 'service-account';
    for (const key of [...(mode === 'session' ? [] : ['apiKey']), "teamspaceId", "studioId"]) {
      if (typeof studio?.[key] !== "string" || !studio[key].trim()) throw new Error(`${name}: missing ${key}`);
    }
    if (![studio.teamspaceId, studio.studioId].every(id => /^[A-Za-z0-9_-]+$/.test(id))) throw new Error(`${name}: invalid resource ID`);
    if (!["service-account", "basic", "session"].includes(mode)) {
      throw new Error(`${name}: unknown authMode`);
    }
    if (mode === 'session' && !/^[A-Za-z0-9_-]{1,64}$/.test(studio.sessionId ?? 'default')) {
      throw new Error(`${name}: invalid sessionId`);
    }
    if (studio.authMode === "basic" && !studio.userID) throw new Error(`${name}: basic auth needs userID`);
    if (studio.machine !== undefined && (typeof studio.machine !== "string" || !studio.machine.trim())) throw new Error(`${name}: machine must be a slug`);
    if (studio.interruptible !== undefined && typeof studio.interruptible !== "boolean") throw new Error(`${name}: interruptible must be a boolean`);
    if (studio.commandToRun !== undefined && typeof studio.commandToRun !== "string") {
      throw new Error(`${name}: commandToRun must be a string when provided`);
    }
    if (studio.fileRoot !== undefined && (typeof studio.fileRoot !== 'string' || !studio.fileRoot.startsWith('/') || /[\x00-\x1f]/.test(studio.fileRoot) || studio.fileRoot.length > 1024)) {
      throw new Error(`${name}: fileRoot must be an absolute directory path`);
    }
    const identity = `${studio.teamspaceId}/${studio.studioId}`;
    if (identities.has(identity)) throw new Error("The same Studio has multiple aliases");
    identities.add(identity);
  }
  const normalizedStudios = Object.fromEntries(Object.entries(studios).map(([name, studio]) => {
    const normalized = { ...studio };
    if (typeof normalized.commandToRun === 'string' && !normalized.commandToRun.trim()) delete normalized.commandToRun;
    return [name, normalized];
  }));
  return { studios: normalizedStudios, chatId: String(input.chatId), allowedUsers };
}

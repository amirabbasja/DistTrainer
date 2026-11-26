export function loadConfig(env) {
  for (const key of ["TELEGRAM_BOT_TOKEN", "TELEGRAM_WEBHOOK_SECRET", "CHAT_ID", "TELEGRAM_ALLOWED_USER_IDS", "STUDIOS_JSON"]) {
    if (!env[key]?.trim()) throw new Error(`Missing secret: ${key}`);
  }
  if (!/^[A-Za-z0-9_-]{16,256}$/.test(env.TELEGRAM_WEBHOOK_SECRET)) {
    throw new Error("TELEGRAM_WEBHOOK_SECRET must contain 16–256 letters, numbers, underscores or hyphens");
  }
  if (!/^-?\d+$/.test(env.CHAT_ID)) throw new Error("CHAT_ID must be a numeric Telegram chat ID");
  const allowedUsers = env.TELEGRAM_ALLOWED_USER_IDS.split(",").map(id => id.trim());
  if (!allowedUsers.every(id => /^\d+$/.test(id))) throw new Error("Invalid TELEGRAM_ALLOWED_USER_IDS");
  const studios = JSON.parse(env.STUDIOS_JSON);
  if (!studios || Array.isArray(studios) || typeof studios !== "object" || !Object.keys(studios).length) {
    throw new Error("STUDIOS_JSON must be a nonempty object");
  }
  if (Object.keys(studios).length > 10) throw new Error("Use at most 10 studios per free Worker");
  const identities = new Set();
  for (const [name, studio] of Object.entries(studios)) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) throw new Error("Invalid studio alias");
    for (const key of ["apiKey", "teamspaceId", "studioId"]) {
      if (typeof studio?.[key] !== "string" || !studio[key].trim()) throw new Error(`${name}: missing ${key}`);
    }
    if (![studio.teamspaceId, studio.studioId].every(id => /^[A-Za-z0-9_-]+$/.test(id))) throw new Error(`${name}: invalid resource ID`);
    if (studio.authMode && !["service-account", "basic"].includes(studio.authMode)) {
      throw new Error(`${name}: unknown authMode`);
    }
    if (studio.authMode === "basic" && !studio.userID) throw new Error(`${name}: basic auth needs userID`);
    if (studio.machine !== undefined && (typeof studio.machine !== "string" || !studio.machine.trim())) throw new Error(`${name}: machine must be a slug`);
    if (studio.interruptible !== undefined && typeof studio.interruptible !== "boolean") throw new Error(`${name}: interruptible must be a boolean`);
    if (studio.commandToRun !== undefined && (typeof studio.commandToRun !== "string" || !studio.commandToRun.trim())) {
      throw new Error(`${name}: commandToRun must be a nonempty string`);
    }
    const identity = `${studio.teamspaceId}/${studio.studioId}`;
    if (identities.has(identity)) throw new Error("The same Studio has multiple aliases");
    identities.add(identity);
  }
  return { studios, chatId: env.CHAT_ID, allowedUsers };
}

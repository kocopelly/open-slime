export type Caps = {
  /** Largest quantity one cart line may reach through this service. */
  maxQtyPerLine: number;
  maxLinesPerRequest: number;
  /** Net units added per rolling 24 hours. */
  maxUnitsPerDay: number;
  /** The cart mirror is dropped after this much inactivity. */
  mirrorTtlMs: number;
};

export type Config = {
  clientId: string;
  clientSecret: string;
  locationId: string;
  redirectUri: string;
  apiBase: string;
  tokenFile: string;
  /** How long an issued sign-in link stays usable. */
  signInTtlMs: number;
  port: number;
  caps: Caps;
};

function required(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key]?.trim();
  if (!value) throw new Error(`${key} is required`);
  return value;
}

function positiveInt(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${key} must be a positive integer`);
  return value;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const locationId = required(env, "KROGER_LOCATION_ID");
  if (!/^[A-Za-z0-9]{8}$/.test(locationId)) {
    throw new Error("KROGER_LOCATION_ID must be 8 characters");
  }
  return {
    clientId: required(env, "KROGER_CLIENT_ID"),
    clientSecret: required(env, "KROGER_CLIENT_SECRET"),
    locationId,
    redirectUri: env.KROGER_REDIRECT_URI?.trim() || "http://localhost:8765/callback",
    apiBase: (env.KROGER_API_BASE?.trim() || "https://api.kroger.com").replace(/\/+$/, ""),
    tokenFile: env.KROGER_TOKEN_FILE?.trim() || "/data/token.json",
    signInTtlMs: positiveInt(env, "KROGER_SIGN_IN_TTL_HOURS", 24) * 60 * 60 * 1000,
    port: positiveInt(env, "KROGER_API_PORT", 3002),
    caps: {
      maxQtyPerLine: positiveInt(env, "KROGER_MAX_QTY_PER_LINE", 12),
      maxLinesPerRequest: positiveInt(env, "KROGER_MAX_LINES_PER_REQUEST", 40),
      maxUnitsPerDay: positiveInt(env, "KROGER_MAX_UNITS_PER_DAY", 150),
      mirrorTtlMs: positiveInt(env, "KROGER_MIRROR_TTL_HOURS", 48) * 60 * 60 * 1000,
    },
  };
}

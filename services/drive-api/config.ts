export type Config = {
  clientId: string;
  clientSecret: string;
  /** The only Google account this service may be signed in as. */
  accountEmail: string;
  redirectUri: string;
  tokenFile: string;
  /** How long an issued sign-in link stays usable. */
  signInTtlMs: number;
  port: number;
  maxUploadBytes: number;
};

/** The service starts without credentials so that `/health` can say what is missing. */
export type LoadedConfig =
  | { configured: true; cfg: Config }
  | { configured: false; port: number; missing: string[] };

function positiveInt(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${key} must be a positive integer`);
  return value;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): LoadedConfig {
  const port = positiveInt(env, "DRIVE_API_PORT", 3003);
  const read = (key: string) => env[key]?.trim() ?? "";
  const values = {
    DRIVE_CLIENT_ID: read("DRIVE_CLIENT_ID"),
    DRIVE_CLIENT_SECRET: read("DRIVE_CLIENT_SECRET"),
    DRIVE_ACCOUNT_EMAIL: read("DRIVE_ACCOUNT_EMAIL").toLowerCase(),
  };
  const missing = Object.entries(values)
    .filter(([, value]) => !value)
    .map(([key]) => key);
  if (missing.length > 0) return { configured: false, port, missing };
  if (!/^[^@\s]+@[^@\s]+$/.test(values.DRIVE_ACCOUNT_EMAIL)) {
    throw new Error("DRIVE_ACCOUNT_EMAIL must be an email address");
  }
  return {
    configured: true,
    cfg: {
      clientId: values.DRIVE_CLIENT_ID,
      clientSecret: values.DRIVE_CLIENT_SECRET,
      accountEmail: values.DRIVE_ACCOUNT_EMAIL,
      // Desktop OAuth clients accept any loopback address. Nothing listens there:
      // the person copies the address from the browser and sends it back.
      redirectUri: read("DRIVE_REDIRECT_URI") || "http://127.0.0.1:8766",
      tokenFile: read("DRIVE_TOKEN_FILE") || "/data/token.json",
      signInTtlMs: positiveInt(env, "DRIVE_SIGN_IN_TTL_HOURS", 24) * 60 * 60 * 1000,
      port,
      maxUploadBytes: positiveInt(env, "DRIVE_MAX_UPLOAD_MB", 25) * 1024 * 1024,
    },
  };
}

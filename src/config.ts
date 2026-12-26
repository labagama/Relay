import { randomBytes } from "node:crypto";
import dotenv from "dotenv";

dotenv.config({ quiet: true });

function required(name: "DISCORD_TOKEN" | "DISCORD_CLIENT_ID"): string {
  const value = process.env[name]?.trim();
  if (!value) {
    console.error(`Missing required environment variable ${name}. Check your .env file.`);
    process.exit(1);
  }
  return value;
}

function publicUrl() {
  const value = process.env.PUBLIC_URL?.trim();
  if (!value) return undefined;
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("PUBLIC_URL must be an HTTP(S) base URL without credentials, query or fragment.");
  }
  return url.href.replace(/\/+$/, "");
}

function sessionSecret() {
  const secret = process.env.SESSION_SECRET?.trim();
  if (secret) return secret;
  console.warn("SESSION_SECRET is unset. Using a temporary secret. Sessions will expire on restart.");
  return randomBytes(32).toString("hex");
}

const port = Number(process.env.PORT?.trim() || "3000");
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid PORT.");

const autoRegister = process.env.AUTO_REGISTER_COMMANDS?.trim().toLowerCase() || "true";
if (autoRegister !== "true" && autoRegister !== "false") {
  throw new Error("AUTO_REGISTER_COMMANDS must be true or false.");
}

const ownerIds = process.env.OWNER_IDS?.split(",").map(id => id.trim()).filter(Boolean) ?? [];
if (ownerIds.some(id => !/^\d{17,20}$/.test(id))) throw new Error("OWNER_IDS must be Discord user IDs separated by commas.");

const seconds = Number(process.env.STATUS_POLL_SECONDS);

export const config = {
  token: required("DISCORD_TOKEN"),
  clientId: required("DISCORD_CLIENT_ID"),
  publicUrl: publicUrl(),
  port,
  clientSecret: process.env.DISCORD_CLIENT_SECRET?.trim() || undefined,
  sessionSecret: sessionSecret(),
  autoRegisterCommands: autoRegister === "true",
  devGuildId: process.env.DEV_GUILD_ID?.trim() || undefined,
  ownerIds,
  dataDir: process.env.DATA_DIR?.trim() || "./data",
  statusPollSeconds: Number.isFinite(seconds) ? Math.max(60, Math.floor(seconds)) : 60,
} as const;

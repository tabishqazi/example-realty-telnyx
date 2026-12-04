import { execFileSync } from "node:child_process";

// Use an explicit API credential or the existing native Edge CLI profile.
// Never include credential values or subprocess output in an exception.
export function readTelnyxApiKey() {
  const configured = process.env.TELNYX_API_KEY?.trim();
  if (configured) return configured;
  try {
    const key = execFileSync("python", ["-c",
      "from pathlib import Path; import tomllib; print(tomllib.loads((Path.home()/'.telnyx-edge/config.toml').read_text(encoding='utf-8'))['api_key'])",
    ], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (key) return key;
  } catch { /* Emit a fixed error without exposing profile or process data. */ }
  throw new Error("Set TELNYX_API_KEY or authenticate the native Telnyx Edge CLI");
}

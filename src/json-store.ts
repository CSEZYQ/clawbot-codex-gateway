import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

export async function ensureDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
}

export async function readJson<T>(file: string, fallback: T): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      const raw = await fs.readFile(file, "utf8");
      return JSON.parse(stripBom(raw)) as T;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
      lastError = error;
      if (!isWindowsReplaceRace(error)) throw error;
      await sleep(5 * (attempt + 1));
    }
  }
  throw lastError;
}

function stripBom(value: string): string {
  return value.charCodeAt(0) === 0xfeff ? value.slice(1) : value;
}

export async function writeJson(file: string, value: unknown): Promise<void> {
  await ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  try {
    await replaceFile(tmp, file);
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function appendJsonl(file: string, value: unknown): Promise<void> {
  await ensureDir(path.dirname(file));
  await fs.appendFile(file, `${JSON.stringify(value)}\n`, "utf8");
}

async function replaceFile(tmp: string, file: string): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      await fs.rename(tmp, file);
      return;
    } catch (error) {
      lastError = error;
      if (!isWindowsReplaceRace(error)) throw error;
      await fs.rm(file, { force: true }).catch(() => undefined);
      try {
        await fs.rename(tmp, file);
        return;
      } catch (secondError) {
        lastError = secondError;
        if (!isWindowsReplaceRace(secondError)) throw secondError;
      }
      await sleep(5 * (attempt + 1));
    }
  }
  throw lastError;
}

function isWindowsReplaceRace(error: unknown): boolean {
  if (process.platform !== "win32") return false;
  const code = (error as NodeJS.ErrnoException).code;
  return code === "EPERM" || code === "EACCES";
}

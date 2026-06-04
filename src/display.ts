import type { ModelChoice } from "./types.js";
import { formatModelChoice } from "./menu.js";

export function formatDoctorModelLines(choice: ModelChoice): string[] {
  return [`Default model: ${formatModelChoice(choice)}`, `Model selection: ${choice.source}`];
}

export function formatModelShowLines(choice: ModelChoice): string[] {
  return [`Model: ${formatModelChoice(choice)}`, `Selection: ${choice.source}`];
}

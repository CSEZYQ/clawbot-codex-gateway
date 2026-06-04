import type { GatewayConfig, SessionRecord } from "./types.js";

export type CommandResult =
  | { kind: "reply"; text: string; session?: SessionRecord; config?: GatewayConfig }
  | { kind: "reset"; text: string }
  | { kind: "stop"; text: string };

export async function handleCommand(_input: {
  text: string;
  accountLabel: string;
  config: GatewayConfig;
  session: SessionRecord;
}): Promise<CommandResult | undefined> {
  return undefined;
}

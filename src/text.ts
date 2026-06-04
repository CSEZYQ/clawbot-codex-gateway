export function splitForWeChat(text: string, maxLength = 1800): string[] {
  const normalized = text.trim() || "(empty response)";
  if (normalized.length <= maxLength) return [normalized];
  const chunks: string[] = [];
  let rest = normalized;
  while (rest.length > maxLength) {
    const window = rest.slice(0, maxLength);
    const breakAt = Math.max(window.lastIndexOf("\n\n"), window.lastIndexOf("\n"), window.lastIndexOf("\u3002"), window.lastIndexOf(". "));
    const cut = breakAt > maxLength * 0.5 ? breakAt + 1 : maxLength;
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

export function shortId(id?: string): string {
  if (!id) return "-";
  if (id.length <= 12) return id;
  return `${id.slice(0, 8)}...${id.slice(-4)}`;
}

import QRCode from "qrcode";

const ANSI_BACKGROUND_WHITE = "\x1b[47m";
const ANSI_FOREGROUND_BLACK = "\x1b[30m";
const ANSI_RESET = "\x1b[0m";
const FULL_BLOCK = "\u2588";
const UPPER_HALF_BLOCK = "\u2580";
const LOWER_HALF_BLOCK = "\u2584";

export function renderLoginQr(data: string): string {
  return renderAnsiQr(data);
}

function renderAnsiQr(data: string): string {
  const qr = QRCode.create(data, { errorCorrectionLevel: "L" });
  const margin = 1;
  const size = qr.modules.size;
  const lines: string[] = [];

  for (let row = -margin; row < size + margin; row += 2) {
    let line = `${ANSI_BACKGROUND_WHITE}${ANSI_FOREGROUND_BLACK}`;
    for (let col = -margin; col < size + margin; col += 1) {
      const top = isDark(qr, row, col, size);
      const bottom = isDark(qr, row + 1, col, size);
      line += halfBlock(top, bottom);
    }
    lines.push(`${line}${ANSI_RESET}`);
  }

  return lines.join("\n");
}

function isDark(qr: QRCode.QRCode, row: number, col: number, size: number): boolean {
  return row >= 0 && row < size && col >= 0 && col < size && qr.modules.get(row, col) === 1;
}

function halfBlock(top: boolean, bottom: boolean): string {
  if (top && bottom) return FULL_BLOCK;
  if (top && !bottom) return UPPER_HALF_BLOCK;
  if (!top && bottom) return LOWER_HALF_BLOCK;
  return " ";
}

/** Plain aligned output for interactive CLI lists. Never truncate machine-readable JSON. */
export function printTable(headers: string[], rows: unknown[][]): void {
  const cells = [
    headers,
    ...rows.map((row) => row.map((value) => String(value ?? '—').replace(/\s+/g, ' ')))
  ];
  const widths = headers.map((_, index) => Math.max(...cells.map((row) => row[index].length)));
  for (const row of cells)
    console.log(
      row
        .map((cell, i) => cell.padEnd(widths[i]))
        .join('  ')
        .trimEnd()
    );
}
export function excerpt(text: string | undefined, length = 80): string {
  const value = (text ?? '').replace(/\s+/g, ' ');
  return value.length > length ? value.slice(0, length - 1) + '…' : value;
}

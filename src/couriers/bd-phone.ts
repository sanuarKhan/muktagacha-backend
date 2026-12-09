// Bangladeshi mobile numbers: every courier wants exactly 11 digits,
// 01[3-9]XXXXXXXX. Buyers type them every possible way (+880 17.., 88017..,
// 017-.., with spaces), so normalise first, then validate.
export function normalizeBdPhone(input: string | null | undefined): string | null {
  if (!input) return null;
  let d = String(input).replace(/\D/g, '');
  if (d.startsWith('880')) d = d.slice(2); // 8801XXXXXXXXX -> 01XXXXXXXXX
  else if (d.startsWith('80') && d.length === 12) d = d.slice(1);
  if (d.length === 10 && d.startsWith('1')) d = `0${d}`;
  return /^01[3-9]\d{8}$/.test(d) ? d : null;
}

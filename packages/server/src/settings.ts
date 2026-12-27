/** A limit from the environment. Unset means the default; anything that is not a positive whole number stops the hub. */
export function positiveInt(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!/^\s*[1-9]\d*\s*$/.test(value)) throw new Error(`${name} must be a positive whole number, got "${value}". Unset it to use ${fallback}.`);
  return Number(value);
}

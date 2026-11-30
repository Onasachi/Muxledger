import { type ParseArgsConfig, parseArgs } from 'node:util';

/** A mistake in how the command was used, as opposed to one while running it. */
export class UsageError extends Error {
  override readonly name = 'UsageError';
}

type Spec = Record<string, { multiple?: boolean; optional?: boolean; default?: string }>;

type Values<S extends Spec> = {
  [K in keyof S]: S[K] extends { multiple: true }
    ? string[]
    : S[K] extends { optional: true }
      ? string | undefined
      : string;
};

/** What is said is written down, and sent to the business. */
const LONGEST = 2_000;

/** Parses `--name value` options and exactly `positionals.length` positional arguments. */
export function parse<const S extends Spec, const P extends readonly string[]>(
  argv: string[],
  spec: S,
  positionals: P,
): { options: Values<S>; args: { [K in P[number]]: string } } {
  const options: NonNullable<ParseArgsConfig['options']> = {};
  for (const [name, { multiple }] of Object.entries(spec)) {
    options[name] = { type: 'string', ...(multiple && { multiple: true }) };
  }
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({ args: argv, options, allowPositionals: true, strict: true });
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
  if (parsed.positionals.length !== positionals.length) {
    throw new UsageError(
      `expected: ${positionals.map((p) => `<${p}>`).join(' ') || 'no arguments'}`,
    );
  }
  const values: Record<string, unknown> = {};
  for (const [name, { multiple, optional, default: fallback }] of Object.entries(spec)) {
    const value = parsed.values[name] ?? fallback;
    if ([value].flat().some((v) => typeof v === 'string' && v.length > LONGEST)) {
      throw new UsageError(`--${name} is longer than ${LONGEST} characters`);
    }
    if (value === undefined && multiple) values[name] = [];
    else if (value === undefined && !optional) throw new UsageError(`--${name} is required`);
    else values[name] = value;
  }
  return {
    options: values as Values<S>,
    args: Object.fromEntries(positionals.map((name, i) => [name, parsed.positionals[i]])) as {
      [K in P[number]]: string;
    },
  };
}

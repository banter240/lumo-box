/**
 * Node/CLI stand-in for the ttag interpolation tag used by vendored upstream
 * modules. The box runs unlocalised, so the tagged template returns its
 * English source text with the interpolated values.
 */
type Translate = (
  strings: TemplateStringsArray,
  ...values: unknown[]
) => string;

export const c = (
  _context?: string,
): { t: Translate; jt: Translate; nt: Translate } => {
  const t: Translate = (strings, ...values) =>
    String.raw({ raw: strings }, ...values);
  return { t, jt: t, nt: t };
};

export const t: Translate = (strings, ...values) =>
  String.raw({ raw: strings }, ...values);

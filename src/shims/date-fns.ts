/**
 * Node/CLI stand-in for the date-fns helpers used by vendored upstream
 * modules. Calendar-day arithmetic in local time, matching date-fns defaults.
 */
const MS_PER_DAY = 86_400_000;

const startOfDay = (date: Date | number): Date => {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  return d;
};

const addDays = (date: Date | number, amount: number): Date => {
  const d = new Date(date);
  d.setDate(d.getDate() + amount);
  return d;
};

const subDays = (date: Date | number, amount: number): Date =>
  addDays(date, -amount);

const differenceInCalendarDays = (
  later: Date | number,
  earlier: Date | number,
): number =>
  Math.round(
    (startOfDay(later).getTime() - startOfDay(earlier).getTime()) / MS_PER_DAY,
  );

export { addDays, differenceInCalendarDays, startOfDay, subDays };

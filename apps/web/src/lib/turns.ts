/** Lets only a few things happen at a time. The others wait until it is their turn. */
export function createTurns(most: number) {
  let free = most;
  const waiting: Array<() => void> = [];
  return async function inTurn<Result>(run: () => Promise<Result>): Promise<Result> {
    if (free > 0) free -= 1;
    else await new Promise<void>((begin) => waiting.push(begin));
    try {
      return await run();
    } finally {
      // The next one takes this one's place
      const next = waiting.shift();
      if (next) next();
      else free += 1;
    }
  };
}

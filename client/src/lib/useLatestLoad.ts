"use client";

import { useState } from "react";

/**
 * A screen's reads race each other (poll, alert refresh, own action): a
 * slower, older answer must never overwrite a newer one.
 *   begin()       numbers a request when it leaves
 *   accept(seq)   true if its answer may still be applied
 *   invalidate()  the screen changed its data itself (a card taken off): any
 *                 answer to a request that left before is stale
 */
export type LatestLoad = {
  begin: () => number;
  accept: (seq: number) => boolean;
  invalidate: () => void;
};

function createLatestLoad(): LatestLoad {
  let started = 0;
  let applied = 0;
  return {
    begin: () => ++started,
    accept: (seq) => {
      if (seq < applied) return false;
      applied = seq;
      return true;
    },
    invalidate: () => {
      applied = ++started;
    },
  };
}

export function useLatestLoad(): LatestLoad {
  const [latest] = useState(createLatestLoad);
  return latest;
}

import { AccountChanged, api, userId } from "./lib";
import type { ActivityResponse } from "./types";

// One in-flight read per signed-in account. A mutation supersedes even a slow read.
// On failure the next poll must try again. Each view keeps its own last good answer.
export function sharedActivity(read: () => Promise<ActivityResponse>, owner: () => number) {
  type Entry = { account: number; expires: number; response: Promise<ActivityResponse> };
  let last: Entry | undefined;
  return (force = false) => {
    const account = owner();
    if (!force && last?.account === account && Date.now() < last.expires) return last.response;
    const response: Promise<ActivityResponse> = read().then(
      (answer) => {
        if (account !== owner()) throw new AccountChanged();
        if (last && last.response !== response && last.account === account) return last.response;
        if (last?.response === response) last.expires = Date.now() + 1500;
        return answer;
      },
      (error) => {
        if (account !== owner()) throw new AccountChanged();
        if (last && last.response !== response && last.account === account) return last.response;
        // Keep the rejected promise as a target for superseded reads only.
        if (last?.response === response) last.expires = 0;
        throw error;
      },
    );
    last = { account, expires: Infinity, response };
    return response;
  };
}

export const readActivity = sharedActivity(() => api<ActivityResponse>("/activity"), userId);

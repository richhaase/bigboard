import { machineTimezone } from "../core/calendar";
import type { Clock } from "../core/time";
import {
  collectGitHistory,
  describeRepository,
  discoverRepositories,
  fetchRepository,
  importNativeSources,
  probeRepository,
} from "./git";

export interface Dependencies extends Clock {
  timezone: () => string;
  describeRepository: typeof describeRepository;
  importNativeSources: typeof importNativeSources;
  discoverRepositories: typeof discoverRepositories;
  collectGitHistory: typeof collectGitHistory;
  probeRepository: typeof probeRepository;
  fetchRepository: typeof fetchRepository;
  autoRefresh: () => boolean;
  fetchEnabled: () => boolean;
}

export function withDefaults(overrides: Partial<Dependencies>): Dependencies {
  return {
    now: () => new Date(),
    timezone: machineTimezone,
    describeRepository,
    importNativeSources,
    discoverRepositories,
    collectGitHistory,
    probeRepository,
    fetchRepository,
    autoRefresh: () => process.env.BIGBOARD_AUTO_REFRESH !== "0",
    fetchEnabled: () => process.env.BIGBOARD_FETCH !== "0",
    ...overrides,
  };
}

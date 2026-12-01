import { machineTimezone } from "./calendar";
import {
  collectGitHistory,
  describeRepository,
  discoverRepositories,
  fetchRepository,
  importNativeSources,
  probeRepository,
} from "./sources/git";

export interface Dependencies {
  now: () => Date;
  timezone: () => string;
  describeRepository: typeof describeRepository;
  importNativeSources: typeof importNativeSources;
  discoverRepositories: typeof discoverRepositories;
  collectGitHistory: typeof collectGitHistory;
  probeRepository: typeof probeRepository;
  fetchRepository: typeof fetchRepository;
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
    ...overrides,
  };
}

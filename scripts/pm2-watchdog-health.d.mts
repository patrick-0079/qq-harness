interface PM2Entry {
  name: string;
  pm2_env: {
    pm_exec_path: string;
    pm_cwd: string;
    status: string;
    autostart?: boolean;
  };
}

type ObservedHealth = { pm2: string } & Partial<
  Record<'http' | 'snowluma' | 'qq' | 'onebot' | 'account', string>
>;
type HealthState = Record<string, { confirmed?: string; sample?: string; at?: number }>;

export function sampleHealth(options: {
  listPm2: () => Promise<PM2Entry[]>;
  app: { name: string; cwd: string; script: string };
  readLaunch: () => { baseUrl: string; token?: string };
  readOneBotConfig: () => { httpUrl: string; accessToken?: string; httpAccessToken?: string };
  fetcher?: typeof fetch;
}): Promise<ObservedHealth>;

export function updateHealth(
  previous: HealthState,
  observed: ObservedHealth,
  now: number,
): {
  health: HealthState;
  changes: string[];
};

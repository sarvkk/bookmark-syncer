export interface AppEnv {
  Bindings: {
    DATABASE_URL: string;
    BOOTSTRAP_SECRET?: string;
    PERSONAL_EMAIL?: string;
    localDevelopment?: boolean;
    DISABLE_DEV_AUTH?: string;
  };
  Variables: {
    userId: string;
    deviceId: string;
  };
}

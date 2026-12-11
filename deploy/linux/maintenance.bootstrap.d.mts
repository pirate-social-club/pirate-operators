declare const maintenanceBootstrap: {
  fetch(
    request: Request,
    env: {
      DB: D1Database;
      MEDIA: R2Bucket;
      MIGRATION_PLAN_JSON: string;
      NATIVE_APPLICATION_ORIGINAL_JSON: string;
      NATIVE_APPLICATION_UPGRADE_JSON?: string;
    },
  ): Promise<Response>;
};
export default maintenanceBootstrap;

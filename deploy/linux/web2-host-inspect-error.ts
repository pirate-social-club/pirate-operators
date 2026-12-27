export type InspectErrorCode =
  | "invalid_configuration_path"
  | "invalid_job_id"
  | "insecure_file_or_directory"
  | "configuration_schema_invalid"
  | "signature_verification_failed"
  | "identity_mismatch"
  | "unstable_sqlite_snapshot"
  | "sqlite_snapshot_too_large"
  | "sqlite_integrity_failed"
  | "publication_job_not_found"
  | "continuity_origin_invalid"
  | "continuity_origin_unavailable"
  | "continuity_redirect_refused"
  | "continuity_response_too_large"
  | "continuity_proof_invalid"
  | "continuity_audio_invalid"
  | "continuity_baseline_invalid"
  | "continuity_auth_invalid"
  | "continuity_auth_origin_mismatch"
  | "continuity_private_cors_refused";

export class Web2HostInspectError extends Error {
  readonly code: InspectErrorCode;
  readonly stage: string;
  readonly field: string;
  constructor(code: InspectErrorCode, stage: string, field: string, detail: string) {
    super(detail);
    this.name = "Web2HostInspectError";
    this.code = code;
    this.stage = stage;
    this.field = field;
  }
}

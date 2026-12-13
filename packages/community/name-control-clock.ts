import { CommunityError } from "./common.ts";

// A transport error with a matching code is not evidence of clock skew.
export class NameControlClockSkew extends CommunityError {
  constructor() {
    super("name_control_clock_skew", 503);
  }
}

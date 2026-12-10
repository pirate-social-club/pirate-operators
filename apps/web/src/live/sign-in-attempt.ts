export class SignInCancelledByUser extends Error {
  constructor() {
    super("Sign-in was cancelled.");
    this.name = "SignInCancelledByUser";
  }
}

/**
 * Tracks the active sign-in attempt so a cancelled or superseded MOSS prompt
 * can never advance to /api/auth/verify when its promise resolves late.
 */
export function createSignInAttemptGuard() {
  let current = 0;
  let cancelActiveWait: (() => void) | null = null;

  return {
    start(): number {
      const previousCancel = cancelActiveWait;
      cancelActiveWait = null;
      const attempt = ++current;
      previousCancel?.();
      return attempt;
    },
    cancel(): void {
      current++;
      const cancel = cancelActiveWait;
      cancelActiveWait = null;
      cancel?.();
    },
    isActive(attempt: number): boolean {
      return attempt === current;
    },
    awaitActive<T>(attempt: number, task: Promise<T>): Promise<T> {
      if (attempt !== current)
        return Promise.reject(new SignInCancelledByUser());
      return new Promise<T>((resolve, reject) => {
        const onCancel = () => reject(new SignInCancelledByUser());
        cancelActiveWait = onCancel;
        task.then(
          (value) => {
            if (cancelActiveWait === onCancel) cancelActiveWait = null;
            if (attempt !== current) reject(new SignInCancelledByUser());
            else resolve(value);
          },
          (err) => {
            if (cancelActiveWait === onCancel) cancelActiveWait = null;
            if (attempt !== current) reject(new SignInCancelledByUser());
            else reject(err);
          },
        );
      });
    },
  };
}
